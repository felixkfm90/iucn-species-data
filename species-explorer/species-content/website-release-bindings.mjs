import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { childProcessEnvironment } from "../child-process-environment.mjs";
import { check } from "../shared-project/errors.mjs";
import { digest } from "../shared-project/security.mjs";
import { PUBLIC_SPECIES_ALIASES_FILE, safePublicAssetFolder } from "./public-identity.mjs";

const MAX_JOURNAL = 2 * 1024 * 1024;
const MAX_FILE = 64 * 1024 * 1024;
const MAX_BINDINGS = 1024;
const MAX_ORIGINAL_FILES = 4096;
const MAX_PATCH_FILES = 32;
const hex = /^[a-f0-9]{64}$/u;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const gitRef = /^refs\/heads\/[A-Za-z0-9_./-]{1,200}$/u;
const tracked = new Set(["species_list.json", "speciesData.json", "fehlende_elemente_report.json", "lastSavedAssessmentId.json",
  "species-assets-overrides.json", "species-taxonomy-overrides.json", PUBLIC_SPECIES_ALIASES_FILE,
  "docs/manual-map-overrides.md", "docs/project-status.md"]);
const mediaSlots = new Set(["map.jpg", "portrait.webp", "portrait.json", "sound.mp3", "credits.json", "spectrogram.webp"]);
const run = promisify(execFile);
const operations = new Map();
const activeIntents = new Map();

const badJournal = "Der private Freigabenachweis ist nicht lesbar oder gehört zu einem anderen Arbeitsordner.";
const badPath = "Der Freigabenachweis und die geprüften FN-Dateien müssen in regulären Verzeichnissen liegen.";
const needsRecovery = "Die FN-Übernahme wurde unterbrochen. Bitte die betroffenen Dateien und das private Übergabepaket prüfen.";
const busy = "Eine FN-Übernahme wird gerade abgeschlossen. Bitte erneut prüfen.";
const publicationPending = "Eine Website-Übertragung wartet auf Bestätigung. Bitte zuerst die Website-Übernahme prüfen.";
const publicationChanged = "Der Nachweis der Website-Übertragung passt nicht zur geprüften Fassung.";

function record(value, keys) {
  return Boolean(value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key)));
}

function validPath(path) {
  if (typeof path !== "string") return false;
  if (tracked.has(path)) return true;
  const [base, folder, slot, extra] = path.split("/");
  return base === "species-assets" && extra === undefined && safePublicAssetFolder(folder) && mediaSlots.has(slot);
}

function validBinding(value) {
  return record(value, ["speciesId", "revision", "sourceDataHash", "projectBinding"])
    && typeof value.speciesId === "string" && value.speciesId.length <= 120 && slug.test(value.speciesId)
    && typeof value.revision === "string" && value.revision.trim().length > 0 && value.revision.length <= 120
    && !/[\u0000-\u001f\u007f]/u.test(value.revision)
    && isHash(value.sourceDataHash) && isHash(value.projectBinding);
}

const isHash = value => typeof value === "string" && hex.test(value);
const isUuid = value => typeof value === "string" && uuid.test(value);
const validHash = value => value === null || isHash(value);
const pathKey = path => path.normalize("NFC").toLocaleLowerCase("de");
const uniquePaths = values => new Set(values.map(entry => pathKey(entry.path))).size === values.length;

const gitStateKeys = ["checkoutParent", "parent", "remote", "remoteUrlHash", "ref", "branchRef"];

function validBranchRef(ref) {
  return typeof ref === "string" && ref.length <= 211 && ref.startsWith("refs/heads/")
    && !/[\x00-\x20\x7f~^:?*[\]\\]/u.test(ref) && !ref.includes("..") && !ref.includes("@{") && !ref.endsWith(".")
    && ref.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock"));
}

function validPublication(value, journal) {
  if (!record(value, ["fingerprint", "state", "commit"]) || value.fingerprint !== bindingFingerprint(journal)) return false;
  const { state, commit } = value;
  return record(state, gitStateKeys) && typeof commit === "string"
    && [state.checkoutParent, state.parent, commit].every(hash => typeof hash === "string" && oid.test(hash) && hash.length === commit.length)
    && commit !== state.checkoutParent && commit !== state.parent
    && typeof state.remote === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/u.test(state.remote)
    && isHash(state.remoteUrlHash) && validBranchRef(state.ref) && validBranchRef(state.branchRef);
}

function validateJournal(value, checkout) {
  const fields = ["schemaVersion", "checkout", "generation", "git", "originals", "bindings", "intent"];
  if (value && Object.hasOwn(value, "publication")) fields.push("publication");
  const validFields = record(value, fields)
    && value.schemaVersion === 1 && value.checkout === checkout && (value.generation === null || isUuid(value.generation))
    && (value.git === null || record(value.git, ["head", "branch"]) && typeof value.git.head === "string" && oid.test(value.git.head)
      && typeof value.git.branch === "string" && gitRef.test(value.git.branch))
    && Array.isArray(value.originals) && value.originals.length <= MAX_ORIGINAL_FILES
    && value.originals.every(entry => record(entry, ["path", "hash"]) && validPath(entry.path) && validHash(entry.hash))
    && uniquePaths(value.originals)
    && Array.isArray(value.bindings) && value.bindings.length <= MAX_BINDINGS && value.bindings.every(validBinding)
    && new Set(value.bindings.map(binding => binding.speciesId)).size === value.bindings.length
    && value.bindings.every(binding => binding.projectBinding === value.bindings[0].projectBinding)
    && Boolean(value.generation) === Boolean(value.bindings.length) && Boolean(value.bindings.length) === Boolean(value.originals.length);
  check(validFields, 409, "website_release_binding_journal", badJournal);
  if (Object.hasOwn(value, "publication")) {
    check(value.intent === null && validPublication(value.publication, value), 409, "website_release_binding_journal", badJournal);
  }
  const { intent } = value;
  if (!intent) {
    check(intent === null, 409, "website_release_binding_journal", badJournal);
    return;
  }
  check(record(intent, ["id", "binding", "files"]) && isUuid(intent.id) && validBinding(intent.binding)
    && (!value.bindings.length || intent.binding.projectBinding === value.bindings[0].projectBinding)
    && Array.isArray(intent.files) && intent.files.length <= MAX_PATCH_FILES && uniquePathsAfterValidation(intent.files)
    && (intent.files.length > 0 || value.bindings.some(item => item.speciesId === intent.binding.speciesId)),
  409, "website_release_binding_journal", badJournal);
}

function uniquePathsAfterValidation(files) {
  return files.every(entry => record(entry, ["path", "before", "after"]) && validPath(entry.path)
    && validHash(entry.before) && validHash(entry.after) && entry.before !== entry.after) && uniquePaths(files);
}

async function statIfPresent(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function plainDirectory(path, create = false) {
  const parent = dirname(path);
  if (parent !== path && !await plainDirectory(parent, create)) return false;
  let stat = await statIfPresent(path);
  if (!stat && create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    stat = await statIfPresent(path);
  }
  if (!stat) return false;
  check(stat.isDirectory(), 409, "website_release_binding_path", badPath);
  return true;
}

async function inspectFile(path, limit, journal = false) {
  if (!await plainDirectory(dirname(path))) return null;
  const stat = await statIfPresent(path);
  if (!stat) return null;
  check(stat.isFile() && stat.size <= limit && (!journal || stat.nlink === 1), 409, "website_release_binding_path", badPath);
  return stat;
}

async function withRegularFile(path, limit, journal, read) {
  const stat = await inspectFile(path, limit, journal);
  if (!stat) return null;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    check(opened.isFile() && (!journal || opened.nlink === 1) && opened.dev === stat.dev && opened.ino === stat.ino
      && opened.size === stat.size && opened.mtimeMs === stat.mtimeMs && opened.ctimeMs === stat.ctimeMs,
    409, "website_release_binding_path", badPath);
    const result = await read(handle, opened.size);
    const after = await handle.stat();
    check(after.size === opened.size && after.mtimeMs === opened.mtimeMs && after.ctimeMs === opened.ctimeMs,
      409, "website_release_binding_recovery", needsRecovery);
    return result;
  } finally { await handle.close(); }
}

async function hashFile(path) {
  return withRegularFile(path, MAX_FILE, false, async (handle, bytes) => {
    const hash = createHash("sha256");
    if (bytes > 0) for await (const chunk of handle.createReadStream({ end: bytes - 1, autoClose: false })) hash.update(chunk);
    return hash.digest("hex");
  });
}

async function gitBaseline(root) {
  const marker = await statIfPresent(join(root, ".git"));
  if (!marker?.isDirectory() && !marker?.isFile()) return null;
  const args = { cwd: root, env: childProcessEnvironment("git", { env: { GIT_OPTIONAL_LOCKS: "0" } }),
    windowsHide: true, timeout: 5000, maxBuffer: 8192 };
  try {
    const [head, branch] = await Promise.all([
      run("git", ["rev-parse", "--verify", "HEAD^{commit}"], args), run("git", ["symbolic-ref", "HEAD"], args),
      run("git", ["diff", "--cached", "--quiet", "--"], args),
    ]);
    const result = { head: head.stdout.trim(), branch: branch.stdout.trim() };
    return oid.test(result.head) && gitRef.test(result.branch) ? result : null;
  } catch { return null; }
}

function promoted(journal) {
  const { intent: { id, binding, files } } = journal;
  const originals = new Map(journal.originals.map(file => [pathKey(file.path), file]));
  for (const { path, before } of files) {
    if (!originals.has(pathKey(path))) originals.set(pathKey(path), { path, hash: before });
  }
  const bindings = [...journal.bindings.filter(item => item.speciesId !== binding.speciesId), binding];
  bindings.sort((left, right) => left.speciesId.localeCompare(right.speciesId));
  return { ...journal, generation: id, originals: [...originals.values()], bindings, intent: null };
}

function bindingFingerprint(journal) {
  return digest(JSON.stringify([journal.checkout, journal.generation, journal.bindings]));
}

function stamp(journal) {
  return { bindings: journal.bindings, fingerprint: bindingFingerprint(journal), publicationPending: Boolean(journal.publication) };
}

/** A local provenance journal. Git confirmation and current project authorization are owned by the caller. */
export function createWebsiteReleaseBindings({ repoRoot, storageRoot }) {
  const root = resolve(repoRoot);
  const checkout = digest(process.platform === "win32" ? root.toLowerCase() : root);
  const directory = join(resolve(storageRoot), "website-transfer");
  const journalPath = join(directory, `release-bindings-${checkout}.json`);
  const empty = () => ({ schemaVersion: 1, checkout, generation: null, git: null, originals: [], bindings: [], intent: null });

  function serial(operation) {
    const result = (operations.get(journalPath) ?? Promise.resolve()).then(operation);
    const marker = result.catch(() => {});
    operations.set(journalPath, marker);
    return result.finally(() => { if (operations.get(journalPath) === marker) operations.delete(journalPath); });
  }

  async function load() {
    const bytes = await withRegularFile(journalPath, MAX_JOURNAL, true, async (handle, size) => {
      const result = Buffer.alloc(size);
      const { bytesRead } = await handle.read(result);
      check(bytesRead === size, 409, "website_release_binding_journal", badJournal);
      return result;
    });
    if (!bytes) return empty();
    let value;
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { check(false, 409, "website_release_binding_journal", badJournal); }
    validateJournal(value, checkout);
    return value;
  }

  async function save(journal, { completedIntent = false } = {}) {
    validateJournal(journal, checkout);
    const data = `${JSON.stringify(journal)}\n`;
    check(Buffer.byteLength(data) <= MAX_JOURNAL, 409, "website_release_binding_journal", badJournal);
    await plainDirectory(directory, true);
    const temporary = join(directory, `release-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, data, { flag: "wx", mode: 0o600, flush: true });
      await inspectFile(journalPath, MAX_JOURNAL, true);
      await rename(temporary, journalPath);
      if (process.platform !== "win32") {
        async function syncDirectory() {
          const owner = await open(directory, constants.O_RDONLY);
          try { await owner.sync(); } finally { await owner.close(); }
        }
        // The previous intent is durable and can recover the already verified file result.
        // A directory-sync error after replacing it must not request a rollback of those files.
        if (completedIntent) await syncDirectory().catch(() => {});
        else await syncDirectory();
      }
    } finally { await unlink(temporary).catch(() => {}); }
  }

  async function matches(files, field) {
    for (const entry of files) {
      if (await hashFile(join(root, entry.path)) !== entry[field]) return false;
    }
    return true;
  }

  async function recover(journal) {
    if (!journal.intent) return journal;
    const { files } = journal.intent;
    if (await matches(files, "before")) {
      if (files.length && journal.git) {
        const current = await gitBaseline(root);
        check(current?.head === journal.git.head && current.branch === journal.git.branch,
          409, "website_release_binding_recovery", needsRecovery);
      }
      return { ...journal, git: journal.bindings.length ? journal.git : null, intent: null };
    }
    check(await matches(files, "after"), 409, "website_release_binding_recovery", needsRecovery);
    return promoted(journal);
  }

  async function settled() {
    check(!activeIntents.has(journalPath), 409, "website_release_binding_busy", busy);
    const prior = await load();
    let journal = await recover(prior);
    if (!journal.publication && journal.git && journal.bindings.length && await matches(journal.originals, "hash")) {
      const current = await gitBaseline(root);
      if (current?.head === journal.git.head && current.branch === journal.git.branch) journal = empty();
    }
    if (journal !== prior) await save(journal);
    return journal;
  }

  async function finish(id, method) {
    check(isUuid(id) && activeIntents.get(journalPath) === id, 409, "website_release_binding_intent", busy);
    let settledIntent = false;
    try {
      const journal = await load();
      check(journal.intent?.id === id, 409, "website_release_binding_intent", busy);
      if (method === "complete") {
        check(await matches(journal.intent.files, "after"), 409, "website_release_binding_recovery", needsRecovery);
        await save(promoted(journal), { completedIntent: true });
      } else {
        await save(await recover(journal));
      }
      settledIntent = true;
    } finally {
      if (settledIntent || method === "cancel") activeIntents.delete(journalPath);
    }
  }

  return {
    read: () => serial(async () => stamp(await settled())),
    begin: ({ binding, originals, changed }) => serial(async () => {
      const invalid = "Die geprüften Dateien gehören nicht vollständig zum Freigabenachweis.";
      check(validBinding(binding) && originals instanceof Map && Array.isArray(changed) && changed.length <= MAX_PATCH_FILES,
        409, "website_release_binding_input", invalid);
      const journal = await settled();
      check(!journal.publication, 409, "website_release_publication_pending", publicationPending);
      check(!journal.bindings.length || journal.bindings[0].projectBinding === binding.projectBinding,
        409, "website_release_binding_project", "Im FN-Arbeitsordner liegen übernommene Änderungen eines anderen Projekts.");
      check(changed.length || journal.bindings.some(item => item.speciesId === binding.speciesId),
        409, "website_release_binding_input", invalid);
      const files = changed.map(pair => {
        check(Array.isArray(pair) && pair.length === 2, 409, "website_release_binding_input", invalid);
        const [path, after] = pair;
        const before = originals.get(path);
        check(validPath(path) && [before, after].every(bytes => bytes === null || Buffer.isBuffer(bytes) && bytes.length <= MAX_FILE),
          409, "website_release_binding_input", invalid);
        return { path, before: before === null ? null : digest(before), after: after === null ? null : digest(after) };
      });
      check(uniquePathsAfterValidation(files) && await matches(files, "before"), 409, "website_release_binding_input", invalid);
      const id = randomUUID();
      const staged = { ...journal, git: journal.bindings.length ? journal.git : await gitBaseline(root), intent: { id, binding, files } };
      validateJournal(promoted(staged), checkout);
      await save(staged);
      activeIntents.set(journalPath, id);
      return id;
    }),
    complete: id => serial(() => finish(id, "complete")),
    cancel: id => serial(() => finish(id, "cancel")),
    confirm: fingerprint => serial(async () => {
      const journal = await settled();
      check(!journal.publication, 409, "website_release_publication_pending", publicationPending);
      check(isHash(fingerprint) && bindingFingerprint(journal) === fingerprint,
        409, "website_release_binding_changed", "Der Freigabenachweis hat sich seit der Prüfung geändert.");
      if (journal.bindings.length) await save(empty());
    }),
    recordPublication: (fingerprint, gitState, commit) => serial(async () => {
      const journal = await settled();
      check(!journal.publication, 409, "website_release_publication_pending", publicationPending);
      const state = Object.fromEntries(gitStateKeys.map(key => [key, gitState?.[key]]));
      const publication = { fingerprint, state, commit };
      check(validPublication(publication, journal), 409, "website_release_publication_changed", publicationChanged);
      await save({ ...journal, publication });
      return publication;
    }),
    readPublication: () => serial(async () => (await settled()).publication ?? null),
    finishPublication: (fingerprint, commit, { published } = {}) => serial(async () => {
      const { publication, ...journal } = await settled();
      check(publication && publication.fingerprint === fingerprint && publication.commit === commit && typeof published === "boolean",
        409, "website_release_publication_changed", publicationChanged);
      await save(published ? empty() : journal, { completedIntent: true });
    }),
  };
}
