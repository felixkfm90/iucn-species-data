import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { createSharedProjectSnapshot, validateAndRestoreSharedProjectSnapshot } from "./snapshot.mjs";

const sidecars = ["-wal", "-shm", "-journal"];
const defaultColdBytes = 32 * 1024 * 1024;
const upperColdBytes = 1024 * 1024 * 1024;
const projectIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const openReadFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

async function requireAbsent(filenames, message) {
  for (const filename of filenames) {
    const exists = await fs.lstat(filename).then(() => true, error => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
    if (exists) throw new Error(message);
  }
}

async function hashFile(filename, limit) {
  const hash = createHash("sha256");
  let count = 0;
  for await (const bytes of createReadStream(filename, { flags: openReadFlags, start: 0, end: limit })) {
    count += bytes.length;
    if (count > limit) throw new Error("Die überprüfte Datenbank überschreitet die bestätigte Größenobergrenze.");
    hash.update(bytes);
  }
  if (count !== limit) throw new Error("Die überprüfte Datenbank hat sich während des Lesens verändert.");
  return hash.digest("hex");
}

async function inspectColdSource(filename, maximumColdBytes) {
  await requireAbsent(sidecars.map(suffix => filename + suffix), "Die alte Datenbank besitzt noch SQLite-Begleitdateien.");
  const stat = await fs.lstat(filename, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size <= 0n || stat.size > BigInt(maximumColdBytes)) {
    throw new Error("Die alte Datenbank fehlt, ist verknüpft oder passt nicht in das begrenzte Prüfvolumen.");
  }
  return stat;
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function checkedDirectory(directory) {
  const absolute = path.resolve(directory);
  let current = path.parse(absolute).root;
  for (const segment of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const info = await fs.lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Die Wechselordner müssen echte unverknüpfte Verzeichnisse sein.");
  }
  return fs.realpath(absolute);
}

/** The stopped project directory is bound read-only in the staging job. */
export async function stageSharedProjectUpgrade({
  sourceDirectory, scratchParent, backupParent, candidateDirectory, sourceStoppedConfirmed,
  expectedSourceSchema = 4, expectedProjectId, expectedSourceSha256, maximumColdBytes = defaultColdBytes,
}) {
  const paths = [sourceDirectory, scratchParent, backupParent, candidateDirectory];
  if (sourceStoppedConfirmed !== true || !paths.every(dir => typeof dir === "string" && path.isAbsolute(dir)
    && !dir.includes("\0") && !/^(?:\\\\|\/\/|file:)/i.test(dir))) throw new Error("Die angehaltene Quelle und getrennte lokale Ziele müssen bestätigt sein.");
  if (![4, 5, 6, 7].includes(expectedSourceSchema)
    || (expectedSourceSchema !== 4 || expectedProjectId !== undefined) && !projectIdPattern.test(expectedProjectId || "")
    || expectedSourceSha256 !== undefined && (typeof expectedSourceSha256 !== "string" || !sha256Pattern.test(expectedSourceSha256))
    || !Number.isSafeInteger(maximumColdBytes) || maximumColdBytes < 1 || maximumColdBytes > upperColdBytes) {
    throw new Error("Quellformat, erwartete Projektkennung, Quellprüfsumme und Größenobergrenze der Wechselkopie müssen gültig sein.");
  }
  const [source, scratch, backupRoot, candidate] = await Promise.all(paths.map(checkedDirectory));
  const roots = [source, scratch, backupRoot, candidate];
  if (roots.some((root, index) => roots.some((other, otherIndex) => index !== otherIndex && contains(root, other)))) {
    throw new Error("Quelle, Sicherungsziel, Prüfbereich und Kandidat müssen getrennte Ordner sein.");
  }

  const filename = path.join(source, "project.sqlite"), backup = path.join(backupRoot, "cutover-snapshot"),
    target = path.join(candidate, "project.sqlite");
  await requireAbsent([backup, target, ...sidecars.map(suffix => target + suffix)], "Das Sicherungs- oder Kandidatenziel ist bereits belegt.");
  const original = await inspectColdSource(filename, maximumColdBytes), originalSize = Number(original.size);
  const originalHash = await hashFile(filename, originalSize);
  if (expectedSourceSha256 !== undefined && originalHash !== expectedSourceSha256) {
    throw new Error("Die angehaltene Datenbank entspricht nicht der bestätigten Prüfsumme. Der Wechsel wurde vor dem Kopieren gestoppt.");
  }
  const unchangedSource = async () => {
    const stat = await inspectColdSource(filename, maximumColdBytes);
    if (["dev", "ino", "size", "mtimeNs", "ctimeNs"].some(key => original[key] !== stat[key]) || await hashFile(filename, originalSize) !== originalHash) {
      throw new Error("Der alte Datenbestand hat sich während der Vorbereitung verändert.");
    }
  };
  const own = await fs.mkdtemp(path.join(scratch, "arten-cutover-")), coldCopy = path.join(own, "cold.sqlite");
  try {
    await pipeline(createReadStream(filename, { flags: openReadFlags, start: 0, end: originalSize - 1 }), createWriteStream(coldCopy, { flags: "wx", mode: 0o600 }));
    if (await hashFile(coldCopy, originalSize) !== originalHash) throw new Error("Die getrennte Kopie stimmt nicht mit dem Ausgangsbestand überein.");
    await unchangedSource();
    // After a clean stop, the WAL header can remain even though both sidecars
    // are absent. Only this private copy may create sidecars for a writable open.
    const scratchDatabase = new DatabaseSync(coldCopy);
    try {
      if (scratchDatabase.prepare("PRAGMA user_version").get().user_version !== expectedSourceSchema) {
        throw new Error(`Für diesen Wechsel wird Schema ${expectedSourceSchema} erwartet.`);
      }
      if (expectedProjectId !== undefined && scratchDatabase.prepare("SELECT value FROM meta WHERE key='project_id'").get()?.value !== expectedProjectId) {
        throw new Error("Die Quellkopie gehört nicht zum erwarteten gemeinsamen Projekt.");
      }
      if (scratchDatabase.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete") {
        throw new Error("Die getrennte Wechselkopie konnte SQLite-Begleitdateien nicht zuverlässig abschließen.");
      }
    } finally { scratchDatabase.close(); }
    await requireAbsent(sidecars.map(suffix => coldCopy + suffix), "Die temporäre Wechselkopie besitzt noch SQLite-Begleitdateien.");

    const manifest = await createSharedProjectSnapshot({ filename: coldCopy, destination: backup, expectedProjectId, localStorageConfirmed: true });
    const restored = await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory: backup, destination: target,
      expectedProjectId: manifest.projectId, expectedSha256: manifest.sha256, localStorageConfirmed: true });
    await unchangedSource();
    return { passed: true, sourceSchema: manifest.databaseSchema, projectId: restored.projectId, sourceSha256: originalHash,
      snapshotSha256: restored.sha256, sourceUnchanged: true, candidateVerified: restored.verified, users: restored.counts.users,
      objects: restored.counts.objects };
  } finally {
    if (own !== scratch && contains(scratch, own) && (await fs.lstat(own)).isDirectory()) await fs.rm(own, { recursive: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== "--confirmed-stopped-source") throw new Error("Ungültiger Prüfauftrag.");
    const schema = process.env.FNAE_COLD_SOURCE_SCHEMA, bytes = process.env.FNAE_COLD_MAX_BYTES;
    const result = await stageSharedProjectUpgrade({ sourceDirectory: "/stopped", scratchParent: "/tmp", backupParent: "/evidence",
      candidateDirectory: "/candidate", sourceStoppedConfirmed: true,
      expectedSourceSchema: schema === undefined ? undefined : Number(schema), expectedProjectId: process.env.FNAE_COLD_PROJECT_ID,
      expectedSourceSha256: process.env.FNAE_COLD_SOURCE_SHA256,
      maximumColdBytes: bytes === undefined ? undefined : Number(bytes) });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stderr.write("Die getrennte Wechselkopie ist nicht bestätigt. Dienststatus, SQLite-Dateien, Quellprüfsumme und neue Ziele prüfen.\n");
    process.exitCode = 1;
  }
}
