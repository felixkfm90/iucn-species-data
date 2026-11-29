import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createSharedProjectStore } from "../species-explorer/shared-project/store.mjs";
import { inspectSharedProjectDatabase, validateAndRestoreSharedProjectSnapshot } from "./snapshot.mjs";

const transitions = new Map([[4, [4, 6]], [5, [5, 6]], [6, [6, 7]], [7, [7]]]);
const projectId = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

function updateFieldHash(hash, value) {
  if (value instanceof Uint8Array) {
    hash.update(`blob:${value.byteLength}:`).update(value);
    return;
  }
  const scalar = JSON.stringify(typeof value === "bigint" ? { integer: value.toString() } : value);
  hash.update(`scalar:${Buffer.byteLength(scalar)}:`).update(scalar);
}

function inspectCopy(filename, schema, sourceState = null) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const state = inspectSharedProjectDatabase(db);
    if (state.databaseSchema !== schema || (sourceState && state.projectId !== sourceState.projectId)) {
      throw new Error("Die Prüfkopie hat ein unerwartetes Datenbankformat oder ist nicht konsistent.");
    }
    const tables = Object.keys(sourceState?.counts ?? state.counts);
    const addedReaderGeneration = sourceState && sourceState.databaseSchema < 6 && schema >= 6;
    const addedMetaKeys = [
      ...(addedReaderGeneration ? ["reader_media_generation"] : []),
      ...(sourceState?.databaseSchema === 6 && schema === 7 ? ["species_enrichment_format"] : []),
    ];
    if (addedReaderGeneration && db.prepare("SELECT value FROM meta WHERE key='reader_media_generation'").get()?.value !== "0"
      || Object.entries(state.counts).some(([table, count]) => !tables.includes(table) && count !== 0)) {
      throw new Error("Die neuen Medientabellen haben einen unerwarteten Anfangsstand.");
    }

    const fingerprints = tables.map(table => {
      const skippedKeys = table === "meta" ? addedMetaKeys : [];
      const where = skippedKeys.length ? ` WHERE key NOT IN (${skippedKeys.map(() => "?").join(",")})` : "";
      const rows = db.prepare(`SELECT * FROM ${table}${where} ORDER BY rowid`);
      rows.setReadBigInts(true);
      const hash = createHash("sha256");
      for (const row of rows.iterate(...skippedKeys)) {
        for (const value of Object.values(row)) updateFieldHash(hash, value);
      }
      return hash.digest("hex");
    });
    return {
      state, fingerprints,
      users: db.prepare("SELECT count(*) AS n FROM users").get().n,
      enabledAdmins: db.prepare("SELECT count(*) AS n FROM users WHERE role='admin' AND blocked=0").get().n,
      approvedSpecies: db.prepare("SELECT count(*) AS n FROM objects WHERE kind='species' AND approved_revision IS NOT NULL").get().n,
      openConflicts: db.prepare("SELECT count(*) AS n FROM conflicts WHERE resolved_at IS NULL").get().n,
    };
  } finally { db.close(); }
}

async function hashFile(filename) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(filename)) hash.update(bytes);
  return hash.digest("hex");
}

/** Run with a read-only snapshot mount and a disposable scratch directory. */
export async function verifyProjectSnapshotUpgrade({ snapshotDirectory, scratchParent, expectedSha256, expectedProjectId, targetSchema }) {
  if (typeof snapshotDirectory !== "string" || !path.isAbsolute(snapshotDirectory)
    || typeof scratchParent !== "string" || !path.isAbsolute(scratchParent) || !/^[a-f0-9]{64}$/.test(expectedSha256)
    || ![4, 5, 6, 7].includes(targetSchema) || expectedProjectId !== undefined && !projectId.test(expectedProjectId)) {
    throw new Error("Die Prüfquelle, Zielversion, erwartete Projektkennung oder Prüfsumme fehlt.");
  }
  const scratch = await fs.realpath(scratchParent);
  const source = await fs.realpath(snapshotDirectory);
  if (source !== path.resolve(snapshotDirectory) || scratch !== path.resolve(scratchParent)) {
    throw new Error("Die Prüfpfade dürfen keine Verknüpfungen enthalten.");
  }
  const relative = path.relative(source, scratch);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("Der temporäre Arbeitsordner muss außerhalb der Sicherung liegen.");
  }
  const manifest = path.join(snapshotDirectory, "snapshot.json");
  const manifestStat = await fs.lstat(manifest);
  if (!manifestStat.isFile() || manifestStat.size > 65536) throw new Error("Der Sicherungsnachweis ist ungültig.");
  const manifestBytes = await fs.readFile(manifest);
  const manifestValue = JSON.parse(manifestBytes);
  const sourceSchema = manifestValue?.databaseSchema;
  if (manifestValue?.sha256 !== expectedSha256 || !transitions.get(sourceSchema)?.includes(targetSchema)
    || expectedProjectId !== undefined && manifestValue.projectId !== expectedProjectId) {
    throw new Error("Die Sicherung gehört nicht zu dieser Prüfprobe.");
  }
  if (sourceSchema >= 5 && expectedProjectId === undefined) throw new Error("Für dieses Quellformat ist die erwartete Projektkennung erforderlich.");
  const manifestHash = createHash("sha256").update(manifestBytes).digest("hex");
  const directory = await fs.mkdtemp(path.join(scratch, "arten-upgrade-"));
  const filename = path.join(directory, "copy.sqlite");
  const owned = await fs.lstat(directory, { bigint: true });
  try {
    await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: filename,
      expectedProjectId: expectedProjectId ?? manifestValue.projectId, expectedSha256, localStorageConfirmed: true });
    const before = inspectCopy(filename, sourceSchema);
    const store = createSharedProjectStore({ filename, localStorageConfirmed: true });
    store.close();
    const { state, fingerprints, ...counts } = inspectCopy(filename, targetSchema, before.state);
    if (fingerprints.some((hash, index) => hash !== before.fingerprints[index])) {
      throw new Error("Bestehende Projektdaten wurden beim Öffnen der Prüfkopie verändert.");
    }
    if (await hashFile(manifest) !== manifestHash || await hashFile(path.join(snapshotDirectory, "project.sqlite")) !== expectedSha256) {
      throw new Error("Die Sicherungsquelle hat sich während der Probe verändert.");
    }
    return { passed: true, sourceSchema, targetSchema, snapshotSha256: expectedSha256,
      originalTablesPreserved: fingerprints.length, snapshotUnchanged: true, ...counts,
      ...(sourceSchema >= 5 ? { projectId: state.projectId, galleryMediaFiles: state.counts.image_media_assets,
        normalMediaFiles: state.counts.normal_media_assets ?? 0 } : {}) };
  } finally {
    const current = await fs.lstat(directory, { bigint: true });
    if (path.dirname(directory) === scratch && current.isDirectory() && current.dev === owned.dev && current.ino === owned.ino) {
      await fs.rm(directory, { recursive: true, maxRetries: 3, retryDelay: 25 });
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [snapshotDirectory, expectedSha256, target, expectedProjectId, ...extra] = process.argv.slice(2);
  try {
    if (!snapshotDirectory || !expectedSha256 || !/^[4-7]$/.test(target) || extra.length) throw new Error("Ungültiger Prüfauftrag.");
    const result = await verifyProjectSnapshotUpgrade({ snapshotDirectory, scratchParent: "/tmp", expectedSha256,
      expectedProjectId, targetSchema: Number(target) });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stderr.write("Die Upgradeprobe konnte nicht bestätigt werden. Sicherung, Laufzeit und Prüfkonfiguration prüfen.\n");
    process.exitCode = 1;
  }
}
