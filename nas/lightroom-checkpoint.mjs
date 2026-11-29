import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createLightroomArchivePool } from "./lightroom-archive-pool.mjs";
import {
  bindSharedProjectBackupTarget,
  createSharedProjectSnapshot,
  inspectSharedProjectSnapshotArchive,
  resolveLocalProjectPath,
  validateAndRestoreSharedProjectSnapshot,
} from "./snapshot.mjs";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const sha256 = /^[a-f0-9]{64}$/u;
const indexName = "checkpoint.json";
const indexLimit = 4 * 1024 * 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const bytesOf = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

function within(parent, child) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function apart(left, right) {
  if (within(left, right) || within(right, left)) {
    throw new Error("Laufender Bestand, Lightroom-Archiv und Sicherungsziel benötigen getrennte Pfade.");
  }
}

async function directory(filename, { create = false } = {}) {
  const absolute = await resolveLocalProjectPath(filename);
  if (create) {
    try { await fs.mkdir(absolute, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  if (!(await fs.lstat(absolute)).isDirectory() || path.relative(absolute, await fs.realpath(absolute))) {
    throw new Error("Der bestätigte lokale Ordner ist nicht verfügbar.");
  }
  return absolute;
}

async function checkpointRoot(options, create = false) {
  const { localStorageConfirmed, targetRoot, expectedTargetId, expectedProjectId } = options;
  if (localStorageConfirmed !== true || !matches(uuid, expectedProjectId)) {
    throw new Error("Projektkennung und lokale Speicherung müssen bestätigt sein.");
  }
  const target = await bindSharedProjectBackupTarget(targetRoot, expectedTargetId);
  const archive = await directory(path.join(target.root, "lightroom"), { create });
  const project = await directory(path.join(archive, expectedProjectId), { create });
  const entries = await directory(path.join(project, options.scheduled === true ? "scheduled" : "checkpoints"), { create });
  const pool = createLightroomArchivePool({ root: await directory(path.join(project, "packages"), { create }) });
  await target.check();
  return { target, entries, pool };
}

function checkpoint(snapshot, { expectedProjectId, checkpointId, scheduled }) {
  if (snapshot.projectId !== expectedProjectId || snapshot.snapshotId !== checkpointId
    || (!snapshot.catalogId || !snapshot.packages.length) && scheduled !== true) {
    throw new Error("Die Projektsicherung enthält keinen bestätigten Lightroom-Katalog für diesen Sicherungspunkt.");
  }
  return { schemaVersion: 1, productId: "FN.ArtenExplorer.LightroomCheckpoint", checkpointId, projectId: snapshot.projectId,
    createdAt: snapshot.createdAt, databaseSha256: snapshot.sha256, catalogId: snapshot.catalogId, packages: snapshot.packages };
}

async function boundedIndex(root) {
  const file = await resolveLocalProjectPath(path.join(root, indexName), { existing: true });
  const stat = await fs.lstat(file);
  if (stat.size < 1 || stat.size > indexLimit) throw new Error("Der Nachweis für den Lightroom-Sicherungspunkt ist ungültig.");
  const bytes = await fs.readFile(file);
  if (bytes.length !== stat.size) throw new Error("Der Lightroom-Sicherungsnachweis wurde während der Prüfung verändert.");
  return bytes;
}

async function finishedIndex(root, name, content) {
  const temporary = path.join(root, `${name}.partial`);
  await fs.writeFile(temporary, content, { mode: 0o600, flag: "wx", flush: true });
  await fs.rename(temporary, path.join(root, name));
}

async function checkpointSource({ filename, sourceArchiveRoot, targetRoot }) {
  const source = await resolveLocalProjectPath(filename, { existing: true });
  const sourceArchive = await directory(sourceArchiveRoot);
  const targetPath = await resolveLocalProjectPath(targetRoot);
  apart(path.dirname(source), sourceArchive);
  apart(path.dirname(source), targetPath);
  apart(sourceArchive, targetPath);
  return { source, sourceArchive };
}

async function writeCheckpoint(options, { source, sourceArchive }, { target, entries, pool }, destination, checkpointId) {
  const { expectedProjectId, localStorageConfirmed } = options;
  const databaseRoot = path.join(destination, "database");
  await createSharedProjectSnapshot({ filename: source, destination: databaseRoot, expectedProjectId,
    snapshotId: checkpointId, localStorageConfirmed });
  const snapshot = await inspectSharedProjectSnapshotArchive({ snapshotDirectory: databaseRoot, localStorageConfirmed });
  const binding = { ...options, checkpointId };
  const manifest = checkpoint(snapshot, binding);
  const index = bytesOf(manifest);
  if (index.length > indexLimit) throw new Error("Der Lightroom-Sicherungsnachweis ist zu groß.");
  let copied = 0;
  for (const descriptor of manifest.packages) {
    await target.check();
    const result = await pool.ensure({ descriptor, sourceArchiveRoot: sourceArchive });
    if (result.copied) copied++;
  }
  await target.check();
  const stillVerified = await inspectSharedProjectSnapshotArchive({ snapshotDirectory: databaseRoot, localStorageConfirmed });
  if (!index.equals(bytesOf(checkpoint(stillVerified, binding)))) {
    throw new Error("Die Projektsicherung wurde beim Übernehmen der Archivpakete verändert.");
  }
  await target.check();
  await finishedIndex(destination, indexName, index);
  await target.check();
  if (options.scheduled === true) await fs.rename(destination, path.join(entries, checkpointId));
  return { checkpointId, projectId: expectedProjectId, checkpointSha256: digest(index), databaseSha256: manifest.databaseSha256,
    packages: manifest.packages.length, copied, reused: manifest.packages.length - copied };
}

/** The outer marker is published only after every SQLite-referenced package is present. */
async function createCheckpointInRoot(options, source, root) {
  const checkpointId = randomUUID();
  if (options.scheduled !== true) {
    const destination = path.join(root.entries, checkpointId);
    await fs.mkdir(destination, { mode: 0o700 });
    return writeCheckpoint(options, source, root, destination, checkpointId);
  }
  // A failed scheduled archive copy must not accumulate another database copy every night.
  const destination = await fs.mkdtemp(path.join(root.entries, ".pending-"));
  const owned = await fs.lstat(destination, { bigint: true });
  try {
    return await writeCheckpoint(options, source, root, destination, checkpointId);
  } catch (error) {
    await root.target.check();
    const safe = await resolveLocalProjectPath(destination);
    const current = await fs.lstat(safe, { bigint: true });
    if (path.dirname(safe) === root.entries && current.isDirectory() && current.dev === owned.dev && current.ino === owned.ino) {
      await fs.rm(safe, { recursive: true, maxRetries: 3, retryDelay: 25 });
    }
    throw error;
  }
}

export async function createLightroomCheckpoint(options = {}) {
  const source = await checkpointSource(options);
  return createCheckpointInRoot(options, source, await checkpointRoot(options, true));
}

async function readCheckpoint(options) {
  const { checkpointId, expectedCheckpointSha256, expectedProjectId, localStorageConfirmed } = options;
  if (!matches(uuid, checkpointId) || !matches(sha256, expectedCheckpointSha256)) throw new Error("Sicherungspunkt und Prüfsumme müssen bestätigt sein.");
  const { target, entries, pool } = await checkpointRoot(options);
  const source = await directory(path.join(entries, checkpointId));
  const recorded = await boundedIndex(source);
  if (digest(recorded) !== expectedCheckpointSha256) throw new Error("Der Lightroom-Sicherungsnachweis hat eine andere Prüfsumme.");
  const databaseRoot = path.join(source, "database");
  const snapshot = await inspectSharedProjectSnapshotArchive({ snapshotDirectory: databaseRoot, localStorageConfirmed });
  const manifest = checkpoint(snapshot, options);
  if (!recorded.equals(bytesOf(manifest))) throw new Error("Die Lightroom-Pakete stimmen nicht mit der Projektsicherung überein.");
  return { manifest, pool, target, databaseRoot, async check() {
    await target.check();
    if (!(await boundedIndex(source)).equals(recorded)) throw new Error("Der Lightroom-Sicherungsnachweis wurde verändert.");
  } };
}

async function scheduledEntry(options, entries, checkpointId) {
  const source = await directory(path.join(entries, checkpointId));
  const databaseRoot = await directory(path.join(source, "database"));
  const expected = [[source, ["checkpoint.json", "database"]], [databaseRoot, ["project.sqlite", "snapshot.json"]]];
  for (const [root, names] of expected) {
    if ((await fs.readdir(root)).sort().join(",") !== names.join(",")) {
      throw new Error("Der Sicherungspunkt enthält fremde oder unvollständige Dateien.");
    }
  }
  for (const file of [path.join(source, indexName), path.join(databaseRoot, "project.sqlite"), path.join(databaseRoot, "snapshot.json")]) {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Der Sicherungspunkt enthält eine verknüpfte Datei.");
  }
  const expectedCheckpointSha256 = digest(await boundedIndex(source));
  const opened = await readCheckpoint({ ...options, checkpointId, expectedCheckpointSha256 });
  await opened.check();
  const createdAt = Date.parse(opened.manifest.createdAt);
  if (!Number.isFinite(createdAt) || new Date(createdAt).toISOString() !== opened.manifest.createdAt) {
    throw new Error("Der Sicherungszeitpunkt ist ungültig.");
  }
  return { checkpointId, expectedCheckpointSha256, createdAt };
}

async function retainScheduledCheckpoints(options, current, { target, entries }) {
  const completed = [], unmanaged = [];
  for (const entry of await fs.readdir(entries, { withFileTypes: true })) {
    if (!entry.isDirectory() || !matches(uuid, entry.name)) continue;
    try { completed.push(await scheduledEntry(options, entries, entry.name)); }
    catch { unmanaged.push(entry.name); }
  }
  completed.sort((left, right) => right.createdAt - left.createdAt
    || Number(right.checkpointId === current.checkpointId) - Number(left.checkpointId === current.checkpointId)
    || right.checkpointId.localeCompare(left.checkpointId));
  const retained = completed.slice(0, 3), removed = [];
  if (!retained.some(item => item.checkpointId === current.checkpointId && item.expectedCheckpointSha256 === current.checkpointSha256)) {
    throw new Error("Der aktuelle Lightroom-Sicherungspunkt konnte für die Aufbewahrung nicht bestätigt werden.");
  }
  for (const entry of completed.slice(3)) {
    for (const item of [...retained, entry]) {
      const checked = await scheduledEntry(options, entries, item.checkpointId);
      if (checked.expectedCheckpointSha256 !== item.expectedCheckpointSha256) {
        throw new Error("Ein Lightroom-Sicherungspunkt hat sich während der Aufbewahrung geändert.");
      }
    }
    await target.check();
    const retired = path.join(entries, `retired-${randomUUID()}`);
    await fs.rename(path.join(entries, entry.checkpointId), retired);
    const database = path.join(retired, "database");
    await fs.unlink(path.join(retired, indexName));
    await fs.unlink(path.join(database, "snapshot.json"));
    await fs.unlink(path.join(database, "project.sqlite"));
    await fs.rmdir(database);
    await fs.rmdir(retired);
    removed.push(entry.checkpointId);
  }
  await target.check();
  return { ...current, retention: { retained: retained.map(item => item.checkpointId), removed, unmanaged: unmanaged.sort() } };
}

/** The scheduled series keeps three checked database copies. Shared catalog packages are retained. */
export async function runScheduledLightroomCheckpoint(input) {
  const options = { ...input, scheduled: true };
  const source = await checkpointSource(options);
  const root = await checkpointRoot(options, true);
  const lock = path.join(root.entries, ".scheduled-lock");
  await fs.mkdir(lock, { mode: 0o700 });
  const owned = await fs.lstat(lock, { bigint: true });
  try {
    await root.target.check();
    return await retainScheduledCheckpoints(options, await createCheckpointInRoot(options, source, root), root);
  } finally {
    await root.target.check();
    const current = await fs.lstat(lock, { bigint: true });
    if (!current.isDirectory() || current.dev !== owned.dev || current.ino !== owned.ino) {
      throw new Error("Die Sperre der Lightroom-Sicherung wurde ausgetauscht.");
    }
    await fs.rmdir(lock);
  }
}

export async function verifyLightroomCheckpoint(options = {}) {
  const opened = await readCheckpoint(options);
  for (const descriptor of opened.manifest.packages) {
    await opened.target.check();
    await opened.pool.verify({ descriptor });
  }
  const { manifest } = await readCheckpoint(options);
  await opened.check();
  return { verified: true, checkpointId: manifest.checkpointId, projectId: manifest.projectId,
    databaseSha256: manifest.databaseSha256, packages: manifest.packages.length };
}

/** Creates a separate handoff archive and a byte-exact SQLite database. No live file is overwritten. */
export async function restoreLightroomCheckpoint(options = {}) {
  const { destination, expectedCheckpointSha256, expectedProjectId, localStorageConfirmed } = options;
  const opened = await readCheckpoint(options);
  const restoreRoot = await resolveLocalProjectPath(destination);
  apart(opened.target.root, restoreRoot);
  await directory(path.dirname(restoreRoot));
  await fs.mkdir(restoreRoot, { mode: 0o700 });
  const archive = path.join(restoreRoot, "archive");
  await fs.mkdir(archive, { mode: 0o700 });
  for (const descriptor of opened.manifest.packages) {
    await opened.target.check();
    await opened.pool.restore({ descriptor, destination: path.join(archive, descriptor.packageName) });
  }
  const restored = await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory: opened.databaseRoot,
    destination: path.join(restoreRoot, "project.sqlite"), expectedProjectId, expectedSha256: opened.manifest.databaseSha256, localStorageConfirmed });
  await opened.check();
  const result = { restored: true, projectId: restored.projectId, databaseSha256: restored.sha256, checkpointId: opened.manifest.checkpointId,
    checkpointSha256: expectedCheckpointSha256, packages: opened.manifest.packages.length };
  await finishedIndex(restoreRoot, "restored.json", bytesOf(result));
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [command, targetRoot, expectedTargetId, expectedProjectId, first, second, third, flag, ...extra] = process.argv.slice(2);
  try {
    const binding = { targetRoot, expectedTargetId, expectedProjectId, localStorageConfirmed: true,
      scheduled: ["verify-scheduled", "restore-scheduled"].includes(command) };
    let result;
    if (command === "create" && third === "--confirm-local-storage" && flag === undefined) {
      result = await createLightroomCheckpoint({ ...binding, filename: first, sourceArchiveRoot: second });
    } else if (["verify", "verify-scheduled"].includes(command) && third === "--confirm-local-storage" && flag === undefined) {
      result = await verifyLightroomCheckpoint({ ...binding, checkpointId: first, expectedCheckpointSha256: second });
    } else if (["restore", "restore-scheduled"].includes(command) && flag === "--confirm-local-storage" && !extra.length) {
      result = await restoreLightroomCheckpoint({ ...binding, checkpointId: first, expectedCheckpointSha256: second, destination: third });
    } else throw new Error("Ungültiger Lightroom-Sicherungsauftrag.");
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stderr.write("Lightroom-Sicherungsauftrag nicht bestätigt. Projektkennung, Zielkennung, lokale Pfade und Prüfsummen kontrollieren.\n");
    process.exitCode = 1;
  }
}
