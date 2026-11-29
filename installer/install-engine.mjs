import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PRODUCT_ID = "FN.ArtenExplorer";
const STATE_FILE = "installation.json";
const NATIVE_INSTALLATION_GATE = ".fn-explorer-installation-gate";
const WINDOWS_UPDATE_POLICY_PATH = "program/windows-update-policy.json";
const HASH = /^[a-f0-9]{64}$/;
const GIT_REVISION = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const GIT_CONFIG = "workspace/.git/config";
const GIT_HEAD = "workspace/.git/HEAD";
const GIT_MAIN = "workspace/.git/refs/heads/main";
const CATALOG_DIR = "workspace/mobile/catalog";
const CATALOG_MANIFEST = CATALOG_DIR + "/manifest.json";
const CATALOG_BYTES_MAX = 16 * 1024 * 1024;
const CONFIG_MAIN_TRACKING = '[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n';
const GENERATED_ORIGIN = '[remote "origin"]\n\turl = https://github.com/felixkfm90/iucn-species-data.git\n'
  + '\tfetch = +refs/heads/*:refs/remotes/origin/*\n';
const OPEN_TRANSACTION = /^\.installer-transaction-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const installerBusy = () => new Error("Eine weitere Einrichtung läuft oder ihr Abschluss ist ungeklärt.");

export function safeRelative(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.includes(":")) throw new Error("Ungültiger Paketpfad.");
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[\x00-\x1f<>"|?*]/.test(part)
    || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error("Ungültiger Paketpfad.");
  return value;
}

async function noLinks(filename) {
  for (let current = path.resolve(filename);;) {
    const stat = await fs.lstat(current).catch((error) => { if (error.code !== "ENOENT") throw error; return null; });
    if (stat?.isSymbolicLink()) throw new Error(`Verzeichnisverknüpfungen werden nicht verändert: ${current}`);
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

async function hashFile(filename) {
  const hash = crypto.createHash("sha256");
  const file = await fs.open(filename, "r");
  try { for await (const chunk of file.createReadStream()) hash.update(chunk); }
  finally { await file.close(); }
  return hash.digest("hex");
}

async function existingHash(filename) {
  try { return await hashFile(filename); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function readState(base) {
  const filename = path.join(base, STATE_FILE);
  await noLinks(filename);
  let bytes, value;
  try { bytes = await fs.readFile(filename); value = JSON.parse(bytes.toString("utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw new Error("Installationsnachweis ist beschädigt; vorhandene Dateien bleiben erhalten.", { cause: error }); }
  const sameBase = typeof value?.base === "string" && (process.platform === "win32" ? value.base.toLowerCase() === base.toLowerCase() : value.base === base);
  if (value?.schemaVersion !== 1 || value.productId !== PRODUCT_ID || !sameBase || !Array.isArray(value.files)
    || value.files.some((entry) => !HASH.test(entry.sha256 || "") || !["program", "seed"].includes(entry.kind))) {
    throw new Error("Vorhandener Ordner ist keine gebundene Arten-Explorer-Installation.");
  }
  for (const entry of value.files) safeRelative(entry.path);
  return { value, hash: crypto.createHash("sha256").update(bytes).digest("hex") };
}

async function assertNotRunning(base) {
  const filename = path.join(base, "app-running.json");
  let record;
  try { record = JSON.parse(await fs.readFile(filename, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return; throw new Error("Der Programmabschluss kann nicht bestätigt werden."); }
  if (!Number.isSafeInteger(record.pid) || record.pid <= 0) throw new Error("Ungültiger Laufnachweis; Programmabschluss zuerst prüfen.");
  try { process.kill(record.pid, 0); }
  catch (error) { if (error.code === "ESRCH") return; throw new Error("Der Programmabschluss kann nicht bestätigt werden."); }
  throw new Error("Bitte den Arten-Explorer vor Installation, Reparatur oder Deinstallation schließen.");
}

async function readInstallDirectory(base) {
  const names = await fs.readdir(base).catch((error) => { if (error.code !== "ENOENT") throw error; return []; });
  if (names.some((name) => OPEN_TRANSACTION.test(name))) {
    throw new Error("Die Rücknahme einer früheren Einrichtung muss zuerst geprüft werden. Die Sicherung bleibt erhalten.");
  }
  return names;
}

async function assertNativeInstallationGate(base, entries) {
  const gate = await fs.lstat(path.join(base, NATIVE_INSTALLATION_GATE));
  if (!entries.includes(NATIVE_INSTALLATION_GATE) || !gate.isFile() || gate.size !== 0 || gate.nlink !== 1) {
    throw new Error("Die native Installationssperre ist nicht eindeutig.");
  }
}

function inCatalog(entry) {
  const relative = entry.path.toLowerCase();
  return relative === CATALOG_DIR || relative.startsWith(CATALOG_DIR + "/");
}

async function validateCatalogSeeds(root, entries) {
  const pair = entries.filter(inCatalog);
  if (!pair.length) return;
  const manifest = pair.find(entry => entry.path === CATALOG_MANIFEST);
  if (pair.length !== 2 || !manifest || manifest.bytes > 4096 || pair.some(entry => entry.kind !== "seed")) {
    throw new Error("Der öffentliche Startkatalog benötigt ein vollständiges Paar gebundener Ausgangsdateien.");
  }
  const { schemaVersion, kind, catalogSha256, catalogBytes } = JSON.parse(await fs.readFile(path.join(root, manifest.path), "utf8"));
  if (schemaVersion !== 1 || kind !== "fn-public-catalog" || !HASH.test(catalogSha256 || "")
    || !Number.isSafeInteger(catalogBytes) || catalogBytes < 1 || catalogBytes > CATALOG_BYTES_MAX
    || !pair.some(entry => entry.path === CATALOG_DIR + "/" + catalogSha256 + ".json"
      && entry.sha256 === catalogSha256 && entry.bytes === catalogBytes)) {
    throw new Error("Der öffentliche Startkatalog stimmt nicht mit seiner Freigabedatei überein.");
  }
}

async function readSmallSeed(root, relative) {
  const filename = path.join(root, relative);
  await noLinks(filename);
  const info = await fs.lstat(filename).catch(error => { if (error.code !== "ENOENT") throw error; return null; });
  return info?.isFile() && info.size <= 4096 ? fs.readFile(filename, "utf8") : null;
}

async function publicationSeedMigration({ root, base, manifest, state, previous }) {
  const migrations = new Set();
  if (!state || state.packageId === manifest.packageId || state.revision !== manifest.revision
    || !GIT_REVISION.test(manifest.revision || "")) return migrations;
  const incoming = new Map(manifest.files.map(entry => [entry.path, entry]));
  const revisionText = manifest.revision + "\n";
  for (const [relative, text] of [[GIT_HEAD, "ref: refs/heads/main\n"], [GIT_MAIN, revisionText]]) {
    const old = previous.get(relative.toLowerCase());
    if (old?.kind !== "seed" || old.sha256 !== crypto.createHash("sha256").update(text).digest("hex")
      || incoming.get(relative)?.kind !== "seed" || await readSmallSeed(root, relative) !== text
      || await readSmallSeed(base, relative) !== text) return migrations;
  }
  const oldConfig = previous.get(GIT_CONFIG.toLowerCase());
  if (oldConfig?.kind === "seed" && incoming.get(GIT_CONFIG)?.kind === "seed") {
    const local = await readSmallSeed(base, GIT_CONFIG);
    const replacement = await readSmallSeed(root, GIT_CONFIG);
    // The only admitted change is a tracking stanza added to the old, exact
    // seed. Never replace a user's Git settings or an alternative origin.
    const core = local?.slice(0, -GENERATED_ORIGIN.length);
    if (/^\[core\]\n(?:\t[a-z]+ = [a-z0-9]+\n)+$/.test(core || "") && local.endsWith(GENERATED_ORIGIN)
      && crypto.createHash("sha256").update(local).digest("hex") === oldConfig.sha256
      && replacement === local + CONFIG_MAIN_TRACKING) migrations.add(GIT_CONFIG);
  }
  const pair = manifest.files.filter(inCatalog);
  if (pair.length && !state.files.some(inCatalog)) {
    const catalog = path.join(base, CATALOG_DIR);
    await noLinks(catalog);
    const directory = await fs.lstat(catalog).catch(error => { if (error.code !== "ENOENT") throw error; return null; });
    if (!directory || directory.isDirectory() && (await fs.readdir(catalog)).length === 0) {
      for (const entry of pair) migrations.add(entry.path);
    }
  }
  return migrations;
}

function hasWindowsUpdatePolicy(manifest) {
  return manifest?.files.some(entry => entry.path.toLowerCase() === WINDOWS_UPDATE_POLICY_PATH);
}

async function readWindowsUpdatePolicy(root, manifest) {
  if (!hasWindowsUpdatePolicy(manifest)) return null;
  // The bundled engine is copied to program/ and the decoder remains in the
  // same package's workspace. Repository validation uses the same decoder.
  const engineDirectory = path.basename(path.dirname(fileURLToPath(import.meta.url)));
  const loader = engineDirectory === "program" ? "../workspace/species-explorer/desktop/windows-update-policy.mjs"
    : "../species-explorer/desktop/windows-update-policy.mjs";
  const { readManifestWindowsUpdatePolicy } = await import(new URL(loader, import.meta.url));
  return readManifestWindowsUpdatePolicy({ root, manifest });
}

async function assertReleaseSequence({ base, state, packageRoot, manifest, expectedReleaseSequence }) {
  const previous = state.nativeRegistration === "registered-current-user" && await readWindowsUpdatePolicy(base, state);
  const next = await readWindowsUpdatePolicy(path.resolve(packageRoot), manifest);
  if (!previous || !next || next.installedSequence !== expectedReleaseSequence || next.installedSequence <= previous.installedSequence) {
    throw new Error("Das Setup gehört nicht zur bestätigten neueren Windows-Ausgabe.");
  }
}

async function assertManualReleaseProgress({ base, state, packageRoot, manifest, packageSha256 }) {
  if (state?.status !== "installed" || !hasWindowsUpdatePolicy(state)) return;
  const previous = await readWindowsUpdatePolicy(base, state);
  const next = await readWindowsUpdatePolicy(path.resolve(packageRoot), manifest);
  if (!next || next.installedSequence < previous.installedSequence
      || next.installedSequence === previous.installedSequence && state.packageSha256 !== packageSha256) {
    throw new Error("Diese Installation empfängt reguläre Programmupdates. Verwende dasselbe Setup oder eine neuere reguläre Ausgabe.");
  }
}

export async function readPackage(packageRoot) {
  const root = path.resolve(packageRoot);
  const manifestPath = path.join(root, "manifest.json");
  await noLinks(manifestPath);
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  if (manifest.schemaVersion !== 1 || manifest.productId !== PRODUCT_ID || !/^[a-z0-9._-]{1,100}$/i.test(manifest.packageId || "")
    || !Array.isArray(manifest.files) || !manifest.files.length) throw new Error("Ungültiger Paketnachweis.");
  const seen = new Set();
  for (const entry of manifest.files) {
    safeRelative(entry.path);
    const key = entry.path.toLowerCase();
    if (seen.has(key) || !/^(workspace|program)\//.test(entry.path) || !["program", "seed"].includes(entry.kind)
      || !HASH.test(entry.sha256 || "") || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) throw new Error("Ungültiger oder doppelter Paketpfad.");
    if (/(^|\/)(data|Daten|temp|taxonomy-data|\.env(?:\.[^/]*)?|storage-path\.json|local-settings\.json)(\/|$)/i.test(entry.path)
      || /\.(?:sqlite|db)(?:[-.]|$)/i.test(entry.path)) throw new Error("Private Laufzeitdatei im Installationspaket.");
    seen.add(key);
    const filename = path.join(root, entry.path);
    await noLinks(filename);
    const stat = await fs.stat(filename);
    if (!stat.isFile() || stat.size !== entry.bytes || await hashFile(filename) !== entry.sha256) throw new Error(`Paketdatei beschädigt: ${entry.path}`);
  }
  await validateCatalogSeeds(root, manifest.files);
  await readWindowsUpdatePolicy(root, manifest);
  return manifest;
}

// This engine performs real file operations in both modes. Test mode only omits
// native shell registration, which the setup host performs after a successful run.
export async function installPackage({ packageRoot, base, operation = "install", testMode = false, failAfterWrites = null,
  expectedInstallationSha256 = null, expectedReleaseSequence = null, nativeInstallationGate = false } = {}) {
  if (!["install", "repair", "uninstall"].includes(operation)) throw new Error("Unbekannte Installationsaktion.");
  if (typeof nativeInstallationGate !== "boolean") throw new Error("Ungültige Bindung der nativen Installationssperre.");
  if (expectedInstallationSha256 !== null && (operation !== "install" || typeof expectedInstallationSha256 !== "string"
    || !HASH.test(expectedInstallationSha256))) throw new Error("Ungültige Bindung der vorbereiteten Aktualisierung.");
  if (expectedReleaseSequence !== null && (expectedInstallationSha256 === null
    || !Number.isSafeInteger(expectedReleaseSequence) || expectedReleaseSequence < 1)) {
    throw new Error("Ungültige Versionsbindung der vorbereiteten Windows-Aktualisierung.");
  }
  if (!path.isAbsolute(base || "")) throw new Error("Installationsziel muss absolut sein.");
  base = path.resolve(base);
  if (base === path.parse(base).root) throw new Error("Ein Laufwerksstamm ist kein Installationsziel.");
  await noLinks(base);
  const names = await readInstallDirectory(base);
  if (names.some((name) => name.toLowerCase() === ".installer.lock")) throw installerBusy();
  if (nativeInstallationGate) await assertNativeInstallationGate(base, names);
  const { value: state = null, hash: stateHash = null } = await readState(base) ?? {};
  if (expectedInstallationSha256 !== null && (state?.status !== "installed" || stateHash !== expectedInstallationSha256)) {
    throw new Error("Die zuvor geprüfte Installation ist nicht mehr am gewählten Ort vorhanden. Bitte den aktuellen Stand erneut prüfen.");
  }
  if (!state) {
    if (operation !== "install") throw new Error("Keine gebundene Installation vorhanden.");
    if (names.some((name) => !nativeInstallationGate || name !== NATIVE_INSTALLATION_GATE)) {
      throw new Error("Der Zielordner enthält bereits Dateien. Bitte einen neuen leeren Ordner wählen; vorhandene Bestände werden nicht übernommen.");
    }
  }
  await assertNotRunning(base);
  const manifest = operation === "uninstall" ? null : await readPackage(packageRoot);
  const releaseBinding = { base, state, packageRoot, manifest, expectedReleaseSequence };
  if (expectedReleaseSequence !== null) await assertReleaseSequence(releaseBinding);
  else if (expectedInstallationSha256 !== null && (hasWindowsUpdatePolicy(state) || hasWindowsUpdatePolicy(manifest))) {
    throw new Error("Für die vorbereitete Windows-Aktualisierung fehlt die bestätigte Ausgabenummer.");
  }
  const packageSha256 = manifest ? await hashFile(path.join(path.resolve(packageRoot), "manifest.json")) : state?.packageSha256;
  const manualInstall = operation === "install" && expectedReleaseSequence === null;
  if (manualInstall) await assertManualReleaseProgress({ ...releaseBinding, packageSha256 });
  if (operation === "repair" && (state.packageId !== manifest.packageId || state.packageSha256 !== packageSha256)) throw new Error("Reparatur benötigt genau das installierte Paket; für eine neue Version Aktualisieren wählen.");
  const previous = new Map((state?.files || []).map((entry) => [entry.path.toLowerCase(), entry]));
  const migrationContext = { root: manifest && path.resolve(packageRoot), base, manifest, state, previous };
  const migrations = operation === "install" ? await publicationSeedMigration(migrationContext) : new Set();
  const changes = [], preserved = [], retainedObsolete = [];
  if (operation !== "uninstall") {
    for (const entry of manifest.files) {
      const target = path.join(base, entry.path);
      await noLinks(target);
      const currentHash = await existingHash(target), old = previous.get(entry.path.toLowerCase());
      const migrate = migrations.has(entry.path);
      if (state && entry.kind === "seed" && !migrate) { preserved.push(entry.path); continue; }
      if (currentHash === entry.sha256) continue;
      if (currentHash && (!old || old.kind === "seed" && !migrate || currentHash !== old.sha256)) {
        throw new Error(`Vorhandene Änderung bleibt erhalten: ${entry.path}. Installation wurde vor dem Kopieren gestoppt.`);
      }
      changes.push({ entry, target, source: path.join(path.resolve(packageRoot), entry.path), oldHash: currentHash });
    }
    const nextPaths = new Set(manifest.files.map((entry) => entry.path.toLowerCase()));
    for (const entry of state?.files || []) {
      if (nextPaths.has(entry.path.toLowerCase())) continue;
      if (entry.kind === "seed") {
        // Retain the last known catalog binding if a later installer has
        // no catalog, so an explicit deletion never looks like a prior omission.
        if (!nextPaths.has(CATALOG_MANIFEST) && inCatalog(entry)) retainedObsolete.push(entry);
        continue;
      }
      const target = path.join(base, entry.path);
      await noLinks(target);
      const currentHash = await existingHash(target);
      if (currentHash === entry.sha256) changes.push({ entry, target, source: null, oldHash: currentHash });
      else if (currentHash) { preserved.push(entry.path); retainedObsolete.push(entry); }
    }
  } else {
    // The complete writable repository, its databases, settings, runtimes and
    // plug-in remain available for recovery. Only unchanged setup-owned launchers go.
    for (const entry of state.files) {
      if (!entry.path.startsWith("program/")) { preserved.push(entry.path); continue; }
      const target = path.join(base, entry.path);
      await noLinks(target);
      const currentHash = await existingHash(target);
      if (currentHash === entry.sha256) changes.push({ entry, target, source: null, oldHash: currentHash });
      else if (currentHash) preserved.push(entry.path);
    }
  }
  await fs.mkdir(base, { recursive: true });
  const lockPath = path.join(base, ".installer.lock");
  const lock = await fs.open(lockPath, "wx").catch(() => { throw installerBusy(); });
  const transaction = path.join(base, `.installer-transaction-${crypto.randomUUID()}`);
  const journal = [];
  let writes = 0, ownsTransaction = false, retainTransaction = false;
  try {
    const lockedNames = await readInstallDirectory(base);
    if (nativeInstallationGate) {
      await assertNativeInstallationGate(base, lockedNames);
      if (!state && lockedNames.some((name) => ![NATIVE_INSTALLATION_GATE, ".installer.lock"].includes(name))) {
        throw new Error("Der Zielordner enthält inzwischen vorhandene Dateien. Bitte erneut prüfen.");
      }
    }
    await noLinks(path.join(base, STATE_FILE));
    if (await existingHash(path.join(base, STATE_FILE)) !== stateHash) throw new Error("Installationsstand wurde zwischenzeitlich verändert; bitte erneut prüfen.");
    if (expectedReleaseSequence !== null) await assertReleaseSequence(releaseBinding);
    if (manualInstall) await assertManualReleaseProgress({ ...releaseBinding, packageSha256 });
    await assertNotRunning(base);
    if (migrations.size) {
      const currentMigrations = await publicationSeedMigration(migrationContext);
      if ([...migrations].some(relative => !currentMigrations.has(relative))) {
        throw new Error("Git-Bindung oder Startkatalog wurde während der Vorbereitung geändert; bitte erneut prüfen.");
      }
      // Migrate the guarded seeds first, while the checked checkout is still
      // the one found under the setup lock.
      changes.sort((left, right) => Number(migrations.has(right.entry.path)) - Number(migrations.has(left.entry.path)));
    }
    await fs.mkdir(transaction);
    ownsTransaction = true;
    for (const change of changes) {
      await noLinks(change.target);
      if (await existingHash(change.target) !== change.oldHash) throw new Error(`Datei wurde während der Vorbereitung verändert: ${change.entry.path}`);
      const staged = path.join(transaction, "new", change.entry.path);
      const backup = path.join(transaction, "old", change.entry.path);
      if (change.source) {
        await fs.mkdir(path.dirname(staged), { recursive: true });
        await fs.copyFile(change.source, staged, fs.constants.COPYFILE_EXCL);
        if (await hashFile(staged) !== change.entry.sha256) throw new Error("Kopierprüfung fehlgeschlagen.");
      }
      await fs.mkdir(path.dirname(change.target), { recursive: true });
      if (change.oldHash) {
        await fs.mkdir(path.dirname(backup), { recursive: true });
        await fs.rename(change.target, backup);
      }
      journal.push({ target: change.target, backup: change.oldHash ? backup : null });
      if (change.source) await fs.rename(staged, change.target);
      writes += 1;
      if (failAfterWrites !== null && writes >= failAfterWrites) throw new Error("Injizierter Kopierabbruch");
    }
    const runtimeFile = path.join(base, "workspace", "installer-runtime.json");
    const runtime = { schemaVersion: 1, productId: PRODUCT_ID, workspaceRoot: path.join(base, "workspace"),
      nodePath: path.join(base, "workspace", "runtime", "node", "node.exe"),
      gitPath: path.join(base, "workspace", "runtime", "git", "cmd", "git.exe"),
      launcherPath: path.join(base, "program", "Arten-Explorer.exe"),
      dataInitialization: "shared-service-required", credentialsIncluded: false };
    if (operation !== "uninstall" && !await existingHash(runtimeFile)) {
      await fs.writeFile(runtimeFile, `${JSON.stringify(runtime, null, 2)}\n`, { flag: "wx" });
      journal.push({ target: runtimeFile, backup: null });
    }
    const next = { schemaVersion: 1, productId: PRODUCT_ID, base, packageId: manifest?.packageId || state.packageId,
      revision: manifest?.revision || state.revision, preview: manifest?.preview ?? state.preview,
      status: operation === "uninstall" ? "uninstalled-data-retained" : "installed",
      nativeRegistration: testMode ? "skipped-test-mode" : "pending-setup-host",
      installedAt: state?.installedAt || new Date().toISOString(), changedAt: new Date().toISOString(),
      files: manifest ? [...manifest.files, ...retainedObsolete] : state.files,
      packageSha256,
      notices: ["Private Projektdaten werden erst mit dem gemeinsamen Dienst verbunden.",
        "Squarespace-, Git- und Dienstanmeldungen sind nicht im Paket enthalten.",
        "Das Lightroom-Plug-in ist bereitgestellt; im Lightroom-Zusatzmodulmanager hinzufügen.",
        "Programmaktualisierung erhält den bisherigen Git-Arbeitsstand; dessen Projektabgleich erfolgt gesondert."] };
    const stateTarget = path.join(base, STATE_FILE), stateBackup = path.join(transaction, "old-state.json");
    if (state) await fs.copyFile(stateTarget, stateBackup);
    journal.push({ target: stateTarget, backup: state ? stateBackup : null });
    await fs.writeFile(stateTarget, `${JSON.stringify(next, null, 2)}\n`);
    return { operation, packageId: next.packageId, status: next.status, writes, preserved, base,
      workspace: path.join(base, "workspace"), testMode, notices: next.notices };
  } catch (error) {
    const rollbackErrors = [];
    for (const entry of journal.reverse()) {
      try {
        await noLinks(entry.target);
        await fs.rm(entry.target, { force: true });
        if (entry.backup) await fs.rename(entry.backup, entry.target);
      } catch (rollbackError) { rollbackErrors.push(rollbackError.message); }
    }
    if (rollbackErrors.length) {
      retainTransaction = true;
      error.message += ` Rücknahme benötigt Prüfung; Sicherungen bleiben in ${transaction}: ${rollbackErrors.join("; ")}`;
      error.retainTransaction = true;
    }
    throw error;
  } finally {
    try {
      // Clear the lock only after this run's backup directory is gone.
      if (ownsTransaction && !retainTransaction) {
        await noLinks(transaction);
        await fs.rm(transaction, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
      }
    } finally { await lock.close(); }
    if (!retainTransaction) await fs.rm(lockPath, { force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = JSON.parse((await fs.readFile(process.argv[2], "utf8")).replace(/^\uFEFF/, ""));
    const result = await installPackage(options);
    if (options.resultPath) await fs.writeFile(options.resultPath, `${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
