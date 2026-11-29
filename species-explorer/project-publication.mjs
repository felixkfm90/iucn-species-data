import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { sanitizeAssetName } from "./species-model.mjs";
import { childProcessEnvironment } from "./child-process-environment.mjs";
import { checkProjectPublicationSources } from "./project-publication-check.mjs";
import { PUBLIC_SPECIES_ALIASES_FILE } from "./species-content/public-identity.mjs";
import { decodePublicAppCatalogManifest, decodePublicAppCatalogPayload, PUBLIC_APP_CATALOG_MANIFEST_MAX_BYTES } from "./species-content/public-app-catalog.mjs";

const catalogRoot = "mobile/catalog";
const catalogPath = /^mobile\/catalog\/(?:manifest|[a-f0-9]{64})\.json$/u;
const gitOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const remoteName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u;

const TRACKED_PROJECT_PATHS = Object.freeze([
  "species_list.json",
  "speciesData.json",
  "fehlende_elemente_report.json",
  "lastSavedAssessmentId.json",
  "species-assets-overrides.json",
  "species-taxonomy-overrides.json",
  PUBLIC_SPECIES_ALIASES_FILE,
  "docs/manual-map-overrides.md",
  "species-assets",
]);

function normalizePendingPath(pathValue) {
  let normalized = String(pathValue ?? "").trim();
  if (normalized.includes(" -> ")) normalized = normalized.split(" -> ").pop().trim();
  normalized = normalized.replace(/^"|"$/g, "");
  return normalized.replace(/\\/g, "/");
}

export function createProjectPublicationService({ repoRoot }) {
  function runCommandCapture(command, args, { raw = false, bytes = false, env } = {}) {
    return new Promise((resolveRun) => {
      const child = spawn(command, args, {
        cwd: repoRoot,
        env: childProcessEnvironment(command, { env }),
        windowsHide: true,
      });
      const stdout = [];
      const stderr = [];
      child.stdout.on("data", (chunk) => stdout.push(chunk));
      child.stderr.on("data", (chunk) => stderr.push(chunk));
      child.on("error", (error) => {
        resolveRun({ code: 1, stdout: "", stderr: error.message });
      });
      child.on("close", (code) => {
        const output = Buffer.concat(stdout);
        const text = bytes ? null : output.toString("utf8");
        resolveRun({
          code: Number.isInteger(code) ? code : 1,
          stdout: bytes ? output : raw ? text : text.trim(),
          stderr: Buffer.concat(stderr).toString("utf8").trim(),
        });
      });
    });
  }

  async function synchronizeProjectStatusForPublication() {
    const preflight = checkProjectPublicationSources(repoRoot);
    if (!preflight.ok) throw new Error(preflight.message);
    const result = await runCommandCapture(
      process.execPath,
      [join(repoRoot, "scripts", "project-status.mjs")],
    );
    if (result.code !== 0) {
      throw new Error(`Projektstatus konnte nicht synchronisiert werden: ${result.stderr || result.stdout}`);
    }
  }

  async function readPendingProjectChanges() {
    const result = await runCommandCapture("git", [
      "--no-optional-locks",
      "-c",
      "core.quotepath=false",
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--",
      ...TRACKED_PROJECT_PATHS,
    ]);
    if (result.code !== 0) {
      return {
        files: [],
        count: 0,
        error: result.stderr || result.stdout || "Git-Status konnte nicht gelesen werden",
      };
    }
    const files = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .map((line) => {
        const match = line.match(/^(.{1,2})\s+(.*)$/);
        return {
          status: (match?.[1] ?? line.slice(0, 2)).trim() || "??",
          path: (match?.[2] ?? line.slice(2)).trim(),
        };
      })
      .filter((entry) => entry.path);
    return { files, count: files.length, error: "" };
  }

  function releaseGitRunner(overrides = {}) {
    const env = { ...process.env };
    for (const name of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
    Object.assign(env, overrides, { GIT_LITERAL_PATHSPECS: "1", GIT_OPTIONAL_LOCKS: "0" });
    return async (...args) => {
      const result = await runCommandCapture("git", args, { raw: args.includes("-z"), bytes: args[0] === "cat-file" && args[1] === "blob", env });
      if (result.code !== 0) throw Object.assign(new Error("Die Git-Grundlage der Website-Übertragung konnte nicht sicher geprüft werden."), { statusCode: 409 });
      return result.stdout;
    };
  }
  const releaseGit = releaseGitRunner();

  async function reviewedFileHash(root, file) {
    const absolute = resolve(root, file);
    const info = await lstat(absolute, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (!info) return null;
    if (!info.isFile() || info.isSymbolicLink() || await realpath(absolute) !== absolute) {
      throw Object.assign(new Error("Die zu prüfenden Artdateien müssen direkt im Arbeitsordner liegen."), { statusCode: 409 });
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(absolute)) hash.update(chunk);
    const after = await lstat(absolute, { bigint: true });
    if (["ino", "dev", "size", "ctimeNs", "mtimeNs"].some(key => after[key] !== info[key])) {
      throw Object.assign(new Error("Eine Artdatei wurde während der Sichtung geändert. Bitte die Vorschau erneuern."), { statusCode: 409 });
    }
    return hash.digest("hex");
  }

  async function readCommittedCatalog(commit, { allowMissing = false } = {}) {
    const records = (await releaseGit("ls-tree", "-r", "-z", commit, "--", catalogRoot)).split("\0").filter(Boolean);
    if (allowMissing && records.length === 0) return null;
    const entries = new Map(records.map(record => {
      const row = /^100644 blob ([a-f0-9]+)\t(.+)$/u.exec(record);
      if (!row || !gitOid.test(row[1]) || !catalogPath.test(row[2])) throw new Error("Unzulässiger Katalogpfad");
      return [row[2], row[1]];
    }));
    if (entries.size !== 2) throw new Error("Unvollständige Katalogfassung");
    const read = async (path, maximum) => {
      const blob = entries.get(path);
      if (!blob || Number(await releaseGit("cat-file", "-s", blob)) > maximum) throw new Error("Ungültige Katalogdatei");
      return releaseGit("cat-file", "blob", blob);
    };
    const manifestBytes = await read(`${catalogRoot}/manifest.json`, PUBLIC_APP_CATALOG_MANIFEST_MAX_BYTES);
    const manifest = decodePublicAppCatalogManifest(manifestBytes);
    const filename = `${manifest.catalogSha256}.json`;
    const payload = await read(`${catalogRoot}/${filename}`, manifest.catalogBytes);
    decodePublicAppCatalogPayload(payload, manifest);
    return { manifest, files: new Map([["manifest.json", manifestBytes], [filename, payload]]) };
  }

  async function assertCatalogDirectory(root, expected) {
    const stat = await lstat(root).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (!expected && !stat) return;
    if (!stat?.isDirectory() || await realpath(root) !== root || !expected) throw new Error("Lokaler App-Katalog wurde geändert");
    const names = await readdir(root);
    if (names.length !== expected.files.size || names.some(name => !expected.files.has(name))) throw new Error("Lokaler App-Katalog wurde geändert");
    for (const [name, bytes] of expected.files) {
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (await reviewedFileHash(root, name) !== hash) throw new Error("Lokaler App-Katalog wurde geändert");
    }
  }

  async function validateRemoteCatalogAdvance(checkoutParent, parent, remote, { localCatalogCommit = checkoutParent, fetch = true } = {}) {
    try {
      if (fetch) await releaseGit("fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance", "--refmap=", remote, parent);
      const chain = (await releaseGit("rev-list", "--first-parent", "--reverse", "--max-count=65", `${checkoutParent}..${parent}`)).split(/\r?\n/u);
      if (!chain[0] || chain.length > 64) throw new Error("Abweichende Git-Folge");
      let previous = checkoutParent;
      const current = await readCommittedCatalog(checkoutParent, { allowMissing: true });
      await assertCatalogDirectory(join(await realpath(repoRoot), catalogRoot), localCatalogCommit === checkoutParent
        ? current : await readCommittedCatalog(localCatalogCommit, { allowMissing: true }));
      let last = current?.manifest.generatedAt;
      for (const commit of chain) {
        const line = await releaseGit("rev-list", "--parents", "-n", "1", commit);
        const paths = (await releaseGit("diff-tree", "-r", "--no-commit-id", "--no-renames", "--name-only", "-z", previous, commit)).split("\0").filter(Boolean);
        if (line !== `${commit} ${previous}` || !paths.includes(`${catalogRoot}/manifest.json`) || paths.some(path => !catalogPath.test(path))) {
          throw new Error("Abweichende Git-Dateien");
        }
        const release = await readCommittedCatalog(commit);
        if (last && release.manifest.generatedAt <= last) throw new Error("Nicht fortgeschriebene Katalogfassung");
        last = release.manifest.generatedAt;
        previous = commit;
      }
      if (previous !== parent) throw new Error("Abweichendes Git-Ziel");
    } catch (cause) {
      throw Object.assign(new Error("Der GitHub-Stand weicht ab. Automatisch übernommen werden nur geprüfte App-Katalog-Commits ohne lokale Änderungen am App-Katalog."), { statusCode: 409, cause });
    }
  }

  function websiteReleaseConflict(message) {
    return Object.assign(new Error(message), { statusCode: 409 });
  }

  async function readWebsiteReleaseDestination() {
    const branchRef = await releaseGit("symbolic-ref", "HEAD");
    const branch = branchRef.startsWith("refs/heads/") ? branchRef.slice("refs/heads/".length) : "";
    if (!branch) throw websiteReleaseConflict("Für die Website-Übertragung muss ein lokaler Git-Branch aktiv sein.");
    const remote = await releaseGit("config", "--get", `branch.${branch}.remote`);
    const ref = await releaseGit("config", "--get", `branch.${branch}.merge`);
    if (!remoteName.test(remote) || !ref.startsWith("refs/heads/")) {
      throw websiteReleaseConflict("Das Git-Ziel für die Website-Übertragung ist nicht eindeutig eingerichtet.");
    }
    const fetchUrl = await releaseGit("remote", "get-url", "--all", remote);
    const pushUrl = await releaseGit("remote", "get-url", "--push", "--all", remote);
    if (!fetchUrl || fetchUrl.includes("\n") || pushUrl !== fetchUrl) {
      throw websiteReleaseConflict("Abruf und Übertragung müssen auf dasselbe eindeutige Git-Ziel zeigen.");
    }
    return { remote, ref, branchRef, remoteUrlHash: createHash("sha256").update(fetchUrl).digest("hex") };
  }

  async function assertReviewedWebsiteDestination(state) {
    const destination = await readWebsiteReleaseDestination();
    if (Object.keys(destination).some(key => state[key] !== destination[key])) {
      throw websiteReleaseConflict("Der lokale Git-Branch oder das Git-Ziel wurde seit der Website-Prüfung geändert. Bitte die ursprüngliche Zuordnung wiederherstellen.");
    }
  }

  /** Bind a reviewed website transfer to the managed working files and the exact remote parent. */
  async function sharedWebsiteReleaseState() {
    const git = releaseGit;
    const destination = await readWebsiteReleaseDestination();
    const { remote, ref } = destination;
    const checkoutParent = await git("rev-parse", "HEAD");
    if (await git("diff", "--cached", "--name-only")) {
      throw Object.assign(new Error("Die Website-Übertragung setzt einen unveränderten Git-Ausgangspunkt ohne vorgemerkte Dateien oder unveröffentlichte Commits voraus."), { statusCode: 409 });
    }
    const [parent, target] = (await git("ls-remote", "--exit-code", "--refs", remote, ref)).split("\t");
    if (!gitOid.test(parent) || target !== ref) throw Object.assign(new Error("Die GitHub-Zieladresse der Veröffentlichung ist nicht eindeutig."), { statusCode: 409 });
    if (parent !== checkoutParent) await validateRemoteCatalogAdvance(checkoutParent, parent, remote);
    const status = await git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", ...TRACKED_PROJECT_PATHS);
    const root = await realpath(repoRoot), files = [];
    for (const entry of status.split("\0").filter(Boolean)) {
      const file = entry.slice(3);
      if (!TRACKED_PROJECT_PATHS.some(path => file === path || path === "species-assets" && file.startsWith(`${path}/`))
          || file.split("/").some(part => !part || part === ".." || part === ".") || file.includes("\\")) {
        throw Object.assign(new Error("Die Website-Übertragung enthält einen nicht bestätigten Artdateipfad."), { statusCode: 409 });
      }
      const hash = await reviewedFileHash(root, file);
      files.push(hash === null ? { path: file, hash } : { path: file, hash, gitBlob: await git("hash-object", "--", file) });
    }
    return { ...destination, checkoutParent, parent, files };
  }

  async function verifyStagedWebsiteRelease({ parent, files }, git = releaseGit) {
    const root = await realpath(repoRoot);
    const tree = await git("write-tree");
    const staged = (await git("diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD")).split("\0").filter(Boolean);
    const allowed = new Set(files.map(entry => entry.path));
    if (await git("rev-parse", "HEAD") !== parent || files.some(entry => !staged.includes(entry.path))
        || staged.some(path => path !== "docs/project-status.md" && !allowed.has(path))) {
      throw Object.assign(new Error("Die vorgemerkten Git-Dateien stimmen nicht mit dem geprüften Website-Umfang überein."), { statusCode: 409 });
    }
    for (const { path, hash, gitBlob } of files) {
      const sameWorktree = await reviewedFileHash(root, path) === hash;
      const indexEntries = (await git("ls-files", "--stage", "-z", "--", path)).split("\0").filter(Boolean);
      const [stagedFile] = indexEntries;
      const blob = indexEntries.length === 1 && /^100(?:644|755) ([a-f0-9]{40,64}) 0\t/u.exec(stagedFile)?.[1];
      const sameGit = hash === null ? indexEntries.length === 0 : blob === gitBlob && blob === await git("hash-object", "--", path);
      if (!sameWorktree || !sameGit) throw Object.assign(new Error("Eine vorgemerkte Website-Datei hat sich nach der Prüfung geändert."), { statusCode: 409 });
    }
    if (await git("write-tree") !== tree) {
      throw Object.assign(new Error("Die vorgemerkten Dateien wurden während der Prüfung geändert."), { statusCode: 409 });
    }
    return tree;
  }

  async function verifiedWebsiteCommit(state, tree, commit) {
    const { parent, remote, ref } = state;
    await assertReviewedWebsiteDestination(state);
    commit ??= await releaseGit("rev-parse", "HEAD");
    if (await releaseGit("rev-list", "--parents", "-n", "1", commit) !== `${commit} ${parent}`
        || await releaseGit("rev-parse", `${commit}^{tree}`) !== tree
        || await releaseGit("ls-remote", "--exit-code", "--refs", remote, ref) !== `${parent}\t${ref}`) {
      throw Object.assign(new Error("Der Website-Commit oder der öffentliche Ausgangsstand stimmt nicht mit der Prüfung überein."), { statusCode: 409 });
    }
    return commit;
  }

  async function prepareReviewedWebsiteCommit(state) {
    const root = await realpath(repoRoot);
    const common = await realpath(await releaseGit("rev-parse", "--path-format=absolute", "--git-common-dir"));
    const isolated = await mkdtemp(join(common, "fn-website-"));
    const git = releaseGitRunner({ GIT_DIR: isolated, GIT_COMMON_DIR: common, GIT_WORK_TREE: root, GIT_INDEX_FILE: join(isolated, "index") });
    try {
      await writeFile(join(isolated, "HEAD"), `${state.parent}\n`, { flag: "wx" });
      await git("read-tree", state.parent);
      await git("add", "-A", "--", ...state.files.map(entry => entry.path), "docs/project-status.md");
      const tree = await verifyStagedWebsiteRelease(state, git);
      await git("commit", "-m", "Transfer reviewed Explorer website changes");
      return { tree, commit: await git("rev-parse", "HEAD") };
    } finally {
      if (dirname(isolated) === common) await rm(isolated, { recursive: true, force: true });
    }
  }

  async function stageCatalogDirectory(checkoutParent, parent) {
    const root = join(await realpath(repoRoot), catalogRoot), directory = dirname(root);
    if (await realpath(directory) !== directory) throw new Error("Verknüpfter lokaler Katalogordner");
    const before = await readCommittedCatalog(checkoutParent, { allowMissing: true });
    const after = await readCommittedCatalog(parent);
    await assertCatalogDirectory(root, before);
    const scratch = await mkdtemp(join(directory, ".fn-catalog-"));
    const incoming = join(scratch, "incoming"), preserved = join(scratch, "before");
    let namesMoved = false, incomingInstalled = false;
    const cleanup = () => { if (dirname(scratch) === directory) return rm(scratch, { recursive: true, force: true }); };
    try {
      await mkdir(incoming);
      for (const [name, bytes] of after.files) await writeFile(join(incoming, name), bytes, { flag: "wx" });
    } catch (error) { await cleanup(); throw error; }
    return {
      async install() {
        await assertCatalogDirectory(root, before);
        if (before) {
          await rename(root, preserved);
          namesMoved = true;
          await assertCatalogDirectory(preserved, before);
        }
        await rename(incoming, root);
        incomingInstalled = true;
      },
      async rollback() {
        // Keep backups if a non-Git writer changed the directory after it was moved.
        if (incomingInstalled) {
          await assertCatalogDirectory(root, after);
          await rename(root, incoming);
        }
        if (namesMoved) await rename(preserved, root);
      },
      cleanup,
    };
  }

  async function alignReviewedWebsiteCommit({ checkoutParent, parent, branchRef }, commit) {
    const git = releaseGit;
    const index = resolve(await git("rev-parse", "--path-format=absolute", "--git-path", "index"));
    if ((await realpath(index)) !== index || !(await lstat(index)).isFile()) throw new Error("Ungültiger lokaler Git-Index");
    const indexLock = `${index}.lock`;
    const lock = await open(indexLock, "wx");
    let scratch, catalog, refMoved = false, indexInstalled = false, catalogRestored = true;
    try {
      await lock.close();
      if (await git("symbolic-ref", "HEAD") !== branchRef || await git("rev-parse", "HEAD") !== checkoutParent) throw new Error("Lokaler Git-Stand geändert");
      scratch = await mkdtemp(join(dirname(index), "fn-website-index-"));
      const candidate = join(scratch, "index");
      await copyFile(index, candidate);
      await releaseGitRunner({ GIT_INDEX_FILE: candidate })("read-tree", "-i", "-m", checkoutParent, commit);
      await copyFile(candidate, indexLock);
      if (checkoutParent !== parent) catalog = await stageCatalogDirectory(checkoutParent, parent);
      // Publish our index only after the guarded ref update has acquired its own Git lock and succeeded.
      await git("update-ref", "--no-deref", branchRef, commit, checkoutParent);
      refMoved = true;
      if (catalog) await catalog.install();
      await rename(indexLock, index);
      indexInstalled = true;
    } catch (cause) {
      if (catalog) {
        try { await catalog.rollback(); } catch { catalogRestored = false; }
      }
      if (refMoved) await git("update-ref", "--no-deref", branchRef, checkoutParent, commit).catch(() => {});
      throw cause;
    } finally {
      if (!indexInstalled) await unlink(indexLock).catch(() => {});
      if (catalog && (indexInstalled || catalogRestored)) await catalog.cleanup().catch(() => {});
      if (scratch && dirname(scratch) === dirname(index)) await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function alignConfirmedWebsiteCommit(state, commit) {
    try {
      await alignReviewedWebsiteCommit(state, commit);
    } catch (cause) {
      throw Object.assign(new Error("Die Website-Übertragung ist veröffentlicht. Der lokale Git-Stand wurde wegen einer Sperre oder gleichzeitigen Änderung nicht automatisch angeglichen."), { statusCode: 409, websitePublished: true, cause });
    }
  }

  async function finalizeReviewedWebsiteCommit(state, commit) {
    const { remote, ref } = state;
    await assertReviewedWebsiteDestination(state);
    if (await releaseGit("ls-remote", "--exit-code", "--refs", remote, ref) !== `${commit}\t${ref}`) return false;
    await alignConfirmedWebsiteCommit(state, commit);
    return true;
  }

  async function assertRecoveredWebsiteIndex(state, commit) {
    const index = resolve(await releaseGit("rev-parse", "--path-format=absolute", "--git-path", "index"));
    const readIndex = path => lstat(path, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    const conflict = () => websiteReleaseConflict("Die Website-Übertragung ist veröffentlicht. Bitte den lokalen Git-Index und offene Sperren prüfen.");
    const before = await readIndex(index);
    if (!before?.isFile() || await realpath(index) !== index || await readIndex(`${index}.lock`)) throw conflict();
    const paths = new Set((await releaseGit("diff-tree", "-r", "--no-commit-id", "--no-renames", "--name-only", "-z",
      state.checkoutParent, commit)).split("\0").filter(Boolean));
    const staged = (await releaseGit("diff", "--cached", "--no-renames", "--name-only", "-z", commit, "--")).split("\0");
    const after = await readIndex(index);
    if (staged.some(path => paths.has(path)) || ["ino", "dev", "size", "ctimeNs", "mtimeNs"].some(key => before[key] !== after?.[key])
        || await readIndex(`${index}.lock`) || await releaseGit("rev-parse", "HEAD") !== commit) throw conflict();
  }

  /** Reconcile a sealed transfer using the actual Git target. This method never pushes. */
  async function resumeReviewedWebsiteCommit(state, commit) {
    const { parent, checkoutParent, remote, ref } = state;
    if (![commit, parent, checkoutParent].every(id => typeof id === "string" && gitOid.test(id))
        || await releaseGit("rev-list", "--parents", "-n", "1", commit) !== `${commit} ${parent}`) {
      throw websiteReleaseConflict("Der gespeicherte Website-Commit gehört nicht zum geprüften Git-Ausgangspunkt.");
    }
    await assertReviewedWebsiteDestination(state);
    const localHead = await releaseGit("rev-parse", "HEAD");
    if (localHead !== checkoutParent && localHead !== commit) {
      throw websiteReleaseConflict("Der lokale Git-Stand wurde seit der Website-Übertragung geändert. Bitte die offene Übertragung prüfen.");
    }
    const [remoteHead, target] = (await releaseGit("ls-remote", "--exit-code", "--refs", remote, ref)).split("\t");
    if (!gitOid.test(remoteHead) || target !== ref) throw websiteReleaseConflict("Das gespeicherte Git-Ziel konnte nicht eindeutig bestätigt werden.");
    if (remoteHead === parent) {
      await assertReviewedWebsiteDestination(state);
      if (localHead === checkoutParent && await releaseGit("rev-parse", "HEAD") === checkoutParent) return "not-published";
      throw websiteReleaseConflict("Der lokale Stand weicht vom öffentlichen Git-Ziel ab. Bitte die offene Website-Übertragung prüfen.");
    }
    if (remoteHead !== commit) {
      await validateRemoteCatalogAdvance(commit, remoteHead, remote, { localCatalogCommit: localHead });
    }
    if (checkoutParent !== parent && localHead === checkoutParent) {
      await validateRemoteCatalogAdvance(checkoutParent, parent, remote, { fetch: false });
    }
    await assertReviewedWebsiteDestination(state);
    if (localHead === commit) {
      await assertRecoveredWebsiteIndex(state, commit);
      if (checkoutParent !== parent) {
        await assertCatalogDirectory(join(await realpath(repoRoot), catalogRoot), await readCommittedCatalog(parent));
      }
    } else {
      await alignConfirmedWebsiteCommit(state, commit);
    }
    return "confirmed";
  }

  function pendingAssetSpeciesFromFiles(files, speciesList) {
    const bySafeName = new Map(
      speciesList.map((entry) => {
        const safeName = sanitizeAssetName(entry.german);
        const scientificName = `${entry.genus ?? ""} ${entry.species ?? ""}`.trim();
        return [safeName.toLocaleLowerCase("de"), {
          slug: `${entry.genus ?? ""}${entry.species ?? ""}`.toLocaleLowerCase("de"),
          safeName,
          germanName: entry.german,
          scientificName,
        }];
      }),
    );
    const affected = new Map();
    for (const file of files ?? []) {
      const match = normalizePendingPath(file.path).match(/^species-assets\/([^/]+)\//);
      if (!match) continue;
      const safeName = match[1];
      const species = bySafeName.get(safeName.toLocaleLowerCase("de")) ?? {
        slug: "",
        safeName,
        germanName: safeName,
        scientificName: "",
      };
      affected.set(safeName.toLocaleLowerCase("de"), species);
    }
    return [...affected.values()].sort((a, b) => a.germanName.localeCompare(b.germanName, "de"));
  }

  return {
    runCommandCapture,
    synchronizeProjectStatusForPublication,
    readPendingProjectChanges,
    sharedWebsiteReleaseState,
    prepareReviewedWebsiteCommit,
    finalizeReviewedWebsiteCommit,
    resumeReviewedWebsiteCommit,
    assertReviewedWebsiteDestination,
    verifyStagedWebsiteRelease,
    verifiedWebsiteCommit,
    pendingAssetSpeciesFromFiles,
  };
}
