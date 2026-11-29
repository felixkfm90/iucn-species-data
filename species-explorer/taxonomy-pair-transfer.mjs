import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { withTaxonomyCorrectionLock } from "./taxonomy-correction-lock.mjs";
import { assertClassificationRetentionMaster, assertClassificationRetentionUsage } from "./taxonomy-classification-retention-usage.mjs";
import { masterReferenceRelease, readVersionJson } from "./taxonomy-data-versions.mjs";
import { activateTaxonomyCorrectionReleaseUnlocked, prepareTaxonomyCorrectionRelease, readActiveTaxonomyCorrectionPointer, readActiveTaxonomyCorrectionRelease,
  taxonomyCorrectionActivePointerPath, taxonomyCorrectionReleasePath, taxonomyCorrectionsMatchActive } from "./taxonomy-correction-release.mjs";
import { openLightroomSearchStore } from "./lightroom-search-store.mjs";
import { verifyLightroomSearchPackage } from "./lightroom-search-package.mjs";
import { lightroomSearchDatabasePath, sha256File } from "./lightroom-search-storage.mjs";
import { acquireMasterJobLock } from "./taxonomy-master-job.mjs";
import { taxonomyCorrectionsRevision } from "./taxonomy-master-candidate.mjs";
import { assertMasterTaxonIdsRetained } from "./taxonomy-master-continuity.mjs";
import { taxonomyMasterDatabasePath } from "./taxonomy-master-storage.mjs";
import { openTaxonomyMasterStore } from "./taxonomy-master-store.mjs";
import { validateTaxonomyMasterDatabase } from "./taxonomy-master-schema.mjs";
import { loadNodeSqlite } from "./taxonomy-storage.mjs";
import { writeTaxonomyPublication } from "./taxonomy-publication.mjs";
import { readTaxonomyPublication, taxonomyPublicationPath } from "./taxonomy-publication-storage.mjs";
import { assertTaxonomySpace, availableTaxonomySpace } from "./taxonomy-space-budget.mjs";

import { TAXONOMY_PAIR_FILES, TAXONOMY_PUBLICATION_ID, TAXONOMY_CORRECTION_ID,
  taxonomyPairFileKeys, validateTaxonomyPairDescriptor } from "./taxonomy-pair-descriptor.mjs";

const DESCRIPTOR = "taxonomy-pair.json";
const MAX_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_PACKAGE_JSON_BYTES = 64 * 1024 * 1024;
const filename = TAXONOMY_PAIR_FILES;
const rootsFor = (base) => ({ taxonomyRoot: path.join(base, "taxonomy"), searchRoot: path.join(base, "lightroom") });
const json = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
const checksum = async (file) => `sha256:${await sha256File(file)}`;
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const requireAbsolute = (name) => {
  if (typeof name !== "string" || !path.isAbsolute(name)) throw new Error("Der Taxonomietransfer benötigt einen absoluten Pfad.");
  return path.resolve(name);
};

async function nonLinkedDirectory(directory) {
  if (path.relative(directory, await fs.realpath(directory)) || !(await fs.lstat(directory)).isDirectory()) {
    throw new Error("Verknüpfte Ordner sind beim Taxonomietransfer nicht zulässig.");
  }
}

function separate(left, right) {
  const within = (base, target) => {
    const relative = path.relative(base, target);
    return !relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
  };
  if (within(left, right) || within(right, left)) throw new Error("Datenordner und Taxonomiepaket müssen getrennt liegen.");
}

async function fileStat(file) {
  await nonLinkedDirectory(path.dirname(file));
  const stat = await fs.lstat(file);
  if (!stat.isFile() || !stat.size) throw new Error("Das Taxonomiepaket enthält eine fehlende oder ungültige Datei.");
  return stat;
}

const optionalStat = (filename) => fs.lstat(filename).catch(error => {
  if (error.code === "ENOENT") return null;
  throw error;
});

async function describeFile(file) {
  return { bytes: (await fileStat(file)).size, checksum: await checksum(file) };
}

async function readPackageDescriptor(packageRoot) {
  const marker = path.join(packageRoot, DESCRIPTOR);
  if ((await fileStat(marker)).size > MAX_DESCRIPTOR_BYTES) throw new Error("Das Taxonomiepaketmanifest ist zu groß.");
  return validateTaxonomyPairDescriptor(await json(marker));
}

async function copyBound(source, target, binding) {
  if ((await fileStat(source)).size !== binding.bytes) throw new Error("Die Dateigröße des Taxonomiepakets stimmt nicht.");
  await fs.copyFile(source, target, constants.COPYFILE_EXCL);
  try {
    const copied = await describeFile(target);
    if (copied.bytes !== binding.bytes || copied.checksum !== binding.checksum) throw new Error("Die Prüfsumme des Taxonomiepakets stimmt nicht.");
  } catch (error) {
    await fs.unlink(target).catch(() => {});
    throw error;
  }
}

function pairPaths(roots, id, correction) {
  const master = path.join(roots.taxonomyRoot, "master", "releases", id);
  const search = path.join(roots.searchRoot, "releases", id);
  return { master: path.join(master, filename.master), masterManifest: path.join(master, "manifest.json"),
    search: path.join(search, filename.search), searchManifest: path.join(search, "manifest.json"),
    ...(correction && { correction: taxonomyCorrectionReleasePath(roots.taxonomyRoot, correction.activeRelease) }) };
}

async function readTransferPublication(roots) {
  const marker = taxonomyPublicationPath(roots.taxonomyRoot);
  if (await optionalStat(marker)) await fileStat(marker);
  return readTaxonomyPublication(roots.taxonomyRoot);
}

async function sourcePair(roots) {
  const active = (await readTransferPublication(roots))?.active;
  if (!active || active.legacy || !TAXONOMY_PUBLICATION_ID.test(active.id)) throw new Error("Kein gemeinsam aktiviertes Taxonomiepaar für den Transfer vorhanden.");
  const correction = await readActiveTaxonomyCorrectionPointer(roots.taxonomyRoot,
    { expectedMasterVersion: active.masterVersion, expectedPackageId: active.packageId });
  return { id: active.id, masterVersion: active.masterVersion, packageId: active.packageId,
    masterChecksum: active.masterChecksum, packageChecksum: active.packageChecksum,
    correctionPointer: correction ? { ...correction, previousRelease: null } : null };
}

async function taxonomyExportSource({ dataRoot, packageRoot } = {}) {
  dataRoot = requireAbsolute(dataRoot);
  packageRoot = requireAbsolute(packageRoot);
  separate(dataRoot, packageRoot);
  await Promise.all([nonLinkedDirectory(dataRoot), nonLinkedDirectory(path.dirname(packageRoot))]);
  if (await optionalStat(packageRoot)) throw new Error("Der Zielordner für den Taxonomietransfer ist bereits vorhanden. Bitte einen neuen Ordner wählen.");
  const roots = rootsFor(dataRoot), pair = await sourcePair(roots);
  const inputs = pairPaths(roots, pair.id, pair.correctionPointer);
  const keys = taxonomyPairFileKeys(pair);
  const files = await Promise.all(keys.map(async key => ({ name: filename[key], bytes: (await fileStat(inputs[key])).size })));
  return { roots, pair, inputs, keys, files, packageRoot, payloadBytes: files.reduce((sum, file) => sum + file.bytes, 0) };
}

/** Estimate the real payload and available space without reading the database bytes or creating a destination. */
export async function planTaxonomyPairExport(options) {
  const { pair, files, packageRoot, payloadBytes } = await taxonomyExportSource(options);
  const freeBytes = await availableTaxonomySpace(path.dirname(packageRoot));
  return { publicationId: pair.id, masterVersion: pair.masterVersion, packageId: pair.packageId,
    files, payloadBytes, freeBytes, hasPayloadSpace: freeBytes > payloadBytes };
}

/** Stage only the active, immutable search pair. The marker is written last. */
export async function exportTaxonomyPair(options) {
  const { roots, pair, inputs, keys, packageRoot, payloadBytes } = await taxonomyExportSource(options);
  await assertTaxonomySpace(path.dirname(packageRoot), payloadBytes, { reserveBytes: 0 });
  const bindings = {};
  for (const key of keys) bindings[key] = await describeFile(inputs[key]);
  const descriptor = validateTaxonomyPairDescriptor({ schemaVersion: 1, pair, files: bindings });
  await assertTaxonomySpace(packageRoot, keys.reduce((sum, key) => sum + bindings[key].bytes, 0), { reserveBytes: 0 });
  await fs.mkdir(packageRoot);
  const copied = [];
  try {
    for (const key of keys) {
      const output = path.join(packageRoot, filename[key]);
      await copyBound(inputs[key], output, bindings[key]);
      copied.push(output);
    }
    if (JSON.stringify(await sourcePair(roots)) !== JSON.stringify(pair)) throw new Error("Das aktive Taxonomiepaar wurde beim Export geändert.");
    const marker = path.join(packageRoot, DESCRIPTOR), handle = await fs.open(marker, "wx");
    copied.push(marker);
    try { await handle.writeFile(`${JSON.stringify(descriptor, null, 2)}\n`); }
    finally { await handle.close(); }
  } catch (error) {
    await Promise.allSettled(copied.map(file => fs.unlink(file)));
    await fs.rmdir(packageRoot).catch(() => {});
    throw error;
  }
  return descriptor;
}

async function hasExistingPairFiles(roots) {
  const paths = [taxonomyPublicationPath(roots.taxonomyRoot), taxonomyCorrectionActivePointerPath(roots.taxonomyRoot),
    ...["active", "previous", "staging"].flatMap(slot => [path.dirname(taxonomyMasterDatabasePath(roots.taxonomyRoot, slot)),
      path.dirname(lightroomSearchDatabasePath(roots.searchRoot, slot))])];
  return (await Promise.all(paths.map(optionalStat))).some(Boolean);
}

async function assertFresh(roots) {
  await readTransferPublication(roots);
  if (await hasExistingPairFiles(roots)) {
    throw new Error("Ein bestehender Taxonomiestand kann durch diese Ersteinrichtung nicht ersetzt werden.");
  }
}

async function assertUsable(roots, pair) {
  const master = await openTaxonomyMasterStore({ taxonomyRoot: roots.taxonomyRoot });
  try {
    const search = await openLightroomSearchStore({ searchRoot: roots.searchRoot });
    try {
      const masterStatus = master.status?.(), searchStatus = search.status?.();
      if (!masterStatus?.available || !searchStatus?.available || masterStatus.candidateId !== pair.masterVersion
        || searchStatus.masterVersion !== pair.masterVersion || searchStatus.packageId !== pair.packageId
        || search.manifest.sourceChecksum !== pair.masterChecksum || search.manifest.checksum !== pair.packageChecksum) {
        throw new Error("Master und Lightroom-Suchpaket stimmen nicht überein.");
      }
      if (pair.correctionPointer && !(await readActiveTaxonomyCorrectionRelease(roots.taxonomyRoot,
        { expectedMasterVersion: pair.masterVersion, expectedPackageId: pair.packageId }))) {
        throw new Error("Die Namenskorrekturen konnten nicht bestätigt werden.");
      }
    } finally { search.close(); }
  } finally { master.close(); }
}

function pairIdentity(pair, correctionRevision, correctionChecksum) {
  return { publicationId: pair.id, masterVersion: pair.masterVersion, packageId: pair.packageId,
    masterChecksum: pair.masterChecksum, packageChecksum: pair.packageChecksum, correctionRevision, correctionChecksum };
}

async function readCorrectionInput(file) {
  if (!file) return null;
  const name = requireAbsolute(file), stat = await optionalStat(name);
  if (!stat) return null;
  if ((await fileStat(name)).size > MAX_PACKAGE_JSON_BYTES) throw new Error("Die Datei mit bearbeitbaren Namenskorrekturen ist zu groß.");
  const document = await json(name);
  if (document.schemaVersion !== 1 || !Array.isArray(document.entries)) throw new Error("Die bearbeitbaren Namenskorrekturen sind nicht lesbar.");
  return document;
}

async function verifyPackageFiles(packageRoot, { pair, files }) {
  const documents = {};
  for (const key of taxonomyPairFileKeys(pair)) {
    const file = path.join(packageRoot, filename[key]), binding = files[key];
    if (key === "master" || key === "search") {
      const actual = await describeFile(file);
      if (actual.bytes === binding.bytes && actual.checksum === binding.checksum) continue;
    } else {
      if (binding.bytes > MAX_PACKAGE_JSON_BYTES) throw new Error("Eine JSON-Datei des Taxonomiepakets ist zu groß.");
      if ((await fileStat(file)).size === binding.bytes) {
        const bytes = await fs.readFile(file);
        if (bytes.length === binding.bytes && `sha256:${createHash("sha256").update(bytes).digest("hex")}` === binding.checksum) {
          documents[key] = JSON.parse(bytes.toString("utf8"));
          continue;
        }
      }
    }
    throw new Error("Die Prüfsumme des Taxonomiepakets stimmt nicht.");
  }
  return documents;
}

async function updateTarget(roots, correctionsPath) {
  const publication = await readTransferPublication(roots);
  if (!publication || publication.active.legacy) throw new Error("Kein gebundenes aktives Taxonomiepaar vorhanden.");
  if (path.relative(roots.taxonomyRoot, publication.taxonomyRoot) || path.relative(roots.searchRoot, publication.searchRoot)) {
    throw new Error("Der aktive Taxonomiestand verwendet andere Master- oder Lightroom-Ordner.");
  }
  const active = await sourcePair(roots), files = pairPaths(roots, active.id, active.correctionPointer);
  const correctionPointerPath = taxonomyCorrectionActivePointerPath(roots.taxonomyRoot);
  const referencePath = path.join(roots.taxonomyRoot, "active.json");
  const [input, reference, separateCorrection, evidence] = await Promise.all([
    readCorrectionInput(correctionsPath),
    readTargetReference(referencePath),
    readSeparateCorrection(correctionPointerPath),
    Promise.all(Object.values(files).map(async file => {
      await fileStat(file);
      const stat = await fs.lstat(file, { bigint: true });
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
    })),
  ]);
  const binding = digest({ publication, active, input, reference, separateCorrection, evidence });
  return { publication, active, files, input, reference, separateCorrection, binding };
}

async function readSeparateCorrection(pointerPath) {
  if (!await optionalStat(pointerPath)) return null;
  await fileStat(pointerPath);
  const pointer = await readVersionJson(pointerPath);
  if (pointer?.schemaVersion !== 1 || !TAXONOMY_CORRECTION_ID.test(pointer.activeRelease ?? "") || !pointer.revision || !pointer.baseMasterVersion || !pointer.basePackageId) {
    throw new Error("Der lokale Namenszeiger ist nicht eindeutig lesbar.");
  }
  return pointer;
}

async function readTargetReference(referencePath) {
  if (!await optionalStat(referencePath)) return null;
  await fileStat(referencePath);
  const reference = await readVersionJson(referencePath);
  if (reference?.schemaVersion !== 1 || typeof reference.activeRelease !== "string" || !reference.activeRelease.trim()) {
    throw new Error("Die lokale CoL-Referenz ist nicht eindeutig lesbar.");
  }
  return reference;
}

function entriesAtRevision(entries, revision) {
  if (taxonomyCorrectionsRevision(entries) === revision) return entries;
  const legacy = entries.map(({ namePreference: _preference, ...entry }) => entry);
  return taxonomyCorrectionsRevision(legacy) === revision ? legacy : null;
}

function updateAvailability(status, target, incomingMaster, incomingPair) {
  const incomingReference = masterReferenceRelease(incomingMaster);
  const localReference = target.reference?.activeRelease ?? null;
  const reference = { local: localReference, incoming: incomingReference || null };
  const sameBase = ["masterVersion", "packageId"].every(key => status.active[key] === status.incoming[key]);
  const sameDatabases = ["masterChecksum", "packageChecksum"].every(key => status.active[key] === status.incoming[key]);
  if (!incomingReference || target.reference && localReference !== incomingReference) return { state: "reference-conflict", reference };
  if (status.state === "same") return { state: "already-current", reference };
  if (sameBase && (!sameDatabases || !status.incoming.correctionChecksum)
    || !sameBase && status.active.publicationId === status.incoming.publicationId) return { state: "same-base", reference };
  if (!target.input) return { state: "corrections-unavailable", reference };
  const separate = target.separateCorrection;
  if (!sameBase && separate?.baseMasterVersion === incomingPair.masterVersion && separate.basePackageId === incomingPair.packageId
    && (separate.activeRelease !== incomingPair.correctionPointer?.activeRelease || separate.revision !== incomingPair.correctionPointer?.revision)) {
    return { state: "preserved-corrections-conflict", reference };
  }
  if (!entriesAtRevision(target.input.entries, status.incoming.correctionRevision)) {
    return { state: "corrections-conflict", reference };
  }
  return { state: "reviewable", kind: sameBase ? "corrections" : "pair", reference };
}

function correctionContents(release) {
  if (!release) return null;
  const { schemaVersion, releaseId, revision, baseMasterVersion, basePackageId, entries } = release;
  return { schemaVersion, releaseId, revision, baseMasterVersion, basePackageId, entries };
}

/** Read a private transfer package and compare it with the target without activating it. */
async function inspectPair({ dataRoot, packageRoot, correctionsPath } = {}) {
  dataRoot = requireAbsolute(dataRoot);
  packageRoot = requireAbsolute(packageRoot);
  separate(dataRoot, packageRoot);
  const dataExists = Boolean(await optionalStat(dataRoot));
  await Promise.all([nonLinkedDirectory(dataExists ? dataRoot : path.dirname(dataRoot)), nonLinkedDirectory(packageRoot)]);
  const descriptor = await readPackageDescriptor(packageRoot), { pair, files } = descriptor;
  const { masterManifest: master, searchManifest: search, correction } = await verifyPackageFiles(packageRoot, descriptor);
  if (master?.candidateId !== pair.masterVersion || search?.masterVersion !== pair.masterVersion || search.packageId !== pair.packageId
    || search.sourceChecksum !== pair.masterChecksum || search.checksum !== pair.packageChecksum
    || pair.correctionPointer && (correction?.schemaVersion !== 1 || !Array.isArray(correction.entries)
      || correction.releaseId !== pair.correctionPointer.activeRelease || correction.revision !== pair.correctionPointer.revision
      || correction.baseMasterVersion !== pair.masterVersion || correction.basePackageId !== pair.packageId)) {
    throw new Error("Master, Lightroom-Suchpaket und Namensstand sind nicht eindeutig gebunden.");
  }
  const incoming = pairIdentity(pair, correction?.revision ?? master.inputRevisions?.corrections ?? null, files.correction?.checksum ?? null);
  const roots = rootsFor(dataRoot);
  const current = (await readTransferPublication(roots))?.active;
  const status = { incoming, active: null, state: "fresh", localCorrections: "not-checked" };
  let target = null;
  if (current?.legacy || !current && await hasExistingPairFiles(roots)) status.state = "unbound-existing";
  if (current && !current.legacy) {
    target = await updateTarget(roots, correctionsPath);
    const { active, files: activeFiles } = target;
    const currentMaster = await describeFile(activeFiles.master), currentSearch = await describeFile(activeFiles.search);
    if (currentMaster.checksum !== active.masterChecksum || currentSearch.checksum !== active.packageChecksum) {
      throw new Error("Die Prüfsummen des aktiven Taxonomiepaars stimmen nicht.");
    }
    await assertUsable(roots, active);
    const activeManifest = await json(activeFiles.masterManifest);
    const activeCorrection = activeFiles.correction ? await describeFile(activeFiles.correction) : null;
    status.active = pairIdentity(active, active.correctionPointer?.revision ?? activeManifest.inputRevisions?.corrections ?? null,
      activeCorrection?.checksum ?? null);
    const activeRelease = await readActiveTaxonomyCorrectionRelease(roots.taxonomyRoot,
      { expectedMasterVersion: active.masterVersion, expectedPackageId: active.packageId });
    const sameVersions = ["masterVersion", "packageId", "masterChecksum", "packageChecksum", "correctionRevision"]
      .every(key => incoming[key] === status.active[key]);
    status.state = sameVersions && digest(correctionContents(correction)) === digest(correctionContents(activeRelease)) ? "same" : "different";
    if (correctionsPath) {
      const { input } = target;
      const matches = input && await taxonomyCorrectionsMatchActive({ ...roots, corrections: input.entries, activeRevision: status.active.correctionRevision });
      status.localCorrections = input ? matches ? "active" : "different" : "missing";
    }
    status.update = updateAvailability(status, target, master, pair);
    if (status.update.state === "reviewable") status.update.review = digest({ descriptor, target: target.binding });
    if ((await updateTarget(roots, correctionsPath)).binding !== target.binding) {
      throw new Error("Der aktive Taxonomiestand oder seine Namenskorrekturen wurden während der Prüfung geändert.");
    }
  }
  if (JSON.stringify(await readPackageDescriptor(packageRoot)) !== JSON.stringify(descriptor)) {
    throw new Error("Das Taxonomiepaket wurde während der Prüfung geändert.");
  }
  return { status, descriptor, target, master, correction };
}

export async function inspectTaxonomyPair(options) {
  return (await inspectPair(options)).status;
}

async function activatePair(target, stagePaths, descriptor, readPointer) {
  return withTaxonomyCorrectionLock(target.taxonomyRoot, async () => {
    const pointer = await readPointer();
    const { pair, files } = descriptor;
    const outputs = pairPaths(target, pair.id, pair.correctionPointer);
    const releaseDirectories = [path.dirname(outputs.master), path.dirname(outputs.search)], created = [];
    let publicationAttempted = false;
    try {
      for (const directory of releaseDirectories) {
        const parent = path.dirname(directory);
        await fs.mkdir(parent, { recursive: true });
        await nonLinkedDirectory(parent);
        if (await optionalStat(directory)) await nonLinkedDirectory(directory);
        else { await fs.mkdir(directory); created.push(directory); }
      }
      for (const key of taxonomyPairFileKeys(pair)) {
        const recorded = !created.includes(path.dirname(outputs[key]));
        if (recorded && (key !== "correction" || await optionalStat(outputs[key]))) {
          const existing = await describeFile(outputs[key]);
          if (existing.bytes !== files[key].bytes || existing.checksum !== files[key].checksum) {
            throw new Error("Ein vorhandener Taxonomiestand mit derselben Kennung besitzt abweichende Dateien.");
          }
          continue;
        }
        if (key === "correction") {
          const folder = path.dirname(outputs.correction);
          await fs.mkdir(folder, { recursive: true });
          await nonLinkedDirectory(folder);
          await fs.copyFile(stagePaths[key], outputs[key], constants.COPYFILE_EXCL);
        } else {
          // The two new release directories are still unreferenced and on the same volume as staging.
          await fs.rename(stagePaths[key], outputs[key]);
        }
        created.push(outputs[key]);
      }
      await readPointer();
      publicationAttempted = true;
      await writeTaxonomyPublication(target.taxonomyRoot, pointer);
    } finally {
      // A pointer write may have succeeded despite an I/O error. Keep all its release files in that case.
      if (!publicationAttempted) {
        for (const entry of created.reverse()) {
          await (releaseDirectories.includes(entry) ? fs.rmdir(entry) : fs.unlink(entry)).catch(() => {});
        }
      }
    }
  });
}

async function prepareTransferLocks(dataRoot, target) {
  for (const directory of [target.taxonomyRoot, target.searchRoot, path.join(dataRoot, "corrections"), path.join(dataRoot, "taxonomy-publication"),
    path.join(target.taxonomyRoot, "master"), path.join(target.taxonomyRoot, "master", "build-jobs")]) {
    await fs.mkdir(directory, { recursive: true });
    await nonLinkedDirectory(directory);
  }
  for (const file of [path.join(target.taxonomyRoot, "master", "build-jobs", "execution-lock.sqlite"),
    path.join(dataRoot, "corrections", "edit-lock.sqlite")]) {
    const stat = await optionalStat(file);
    if (stat && !stat.isFile()) throw new Error("Die Taxonomie-Sperrdatei darf keine Verknüpfung sein.");
  }
}

async function transferTaxonomyPair({ dataRoot, packageRoot, descriptor, receiveFile, prepareTarget, readPointer }) {
  dataRoot = requireAbsolute(dataRoot);
  const initialDataRoot = await optionalStat(dataRoot);
  await nonLinkedDirectory(initialDataRoot ? dataRoot : path.dirname(dataRoot));
  if (!receiveFile) {
    packageRoot = requireAbsolute(packageRoot);
    separate(dataRoot, packageRoot);
    await nonLinkedDirectory(packageRoot);
    descriptor ??= await readPackageDescriptor(packageRoot);
  }
  const { pair, files } = descriptor, keys = taxonomyPairFileKeys(pair);
  const target = rootsFor(dataRoot);
  await assertTaxonomySpace(dataRoot, keys.reduce((sum, key) => sum + files[key].bytes, 0), { reserveBytes: 0 });
  if (!initialDataRoot) await fs.mkdir(dataRoot);
  await nonLinkedDirectory(dataRoot);
  const stageRoot = await fs.mkdtemp(path.join(dataRoot, ".taxonomy-transfer-"));
  const stage = rootsFor(stageRoot), stagePaths = pairPaths(stage, pair.id, pair.correctionPointer);
  const pointer = (roots) => ({ schemaVersion: 1, ...roots, active: pair, previous: null, consumedCandidateId: null,
    updatedAt: new Date().toISOString() });
  try {
    for (const key of keys) {
      const destination = stagePaths[key];
      await fs.mkdir(path.dirname(destination), { recursive: true });
      if (receiveFile) {
        await receiveFile(filename[key], destination, files[key]);
        const actual = await describeFile(destination);
        if (actual.bytes !== files[key].bytes || actual.checksum !== files[key].checksum) {
          throw new Error("Die Prüfsumme des Taxonomiepakets stimmt nicht.");
        }
      } else await copyBound(path.join(packageRoot, filename[key]), destination, files[key]);
    }
    await writeTaxonomyPublication(stage.taxonomyRoot, pointer(stage));
    await assertUsable(stage, pair);
    await prepareTarget?.(stage, stagePaths);
    await prepareTransferLocks(dataRoot, target);
    const unlock = await acquireMasterJobLock(target.taxonomyRoot);
    try { await activatePair(target, stagePaths, descriptor, () => readPointer(target, pointer(target))); }
    finally { unlock(); }
    return { publicationId: pair.id, masterVersion: pair.masterVersion, packageId: pair.packageId };
  } finally {
    // The only recursive removal is the fresh directory we created under the verified data root.
    if (path.dirname(stageRoot) !== dataRoot || !path.basename(stageRoot).startsWith(".taxonomy-transfer-")) {
      throw new Error("Unerwarteter temporärer Taxonomiepfad.");
    }
    await nonLinkedDirectory(stageRoot);
    await fs.rm(stageRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
}

/** Bootstrap a fresh device, keeping the normal publication pointer as the only active authority. */
export async function importTaxonomyPair({ dataRoot, packageRoot, confirmed = false } = {}) {
  if (confirmed !== true) throw new Error("Die Taxonomie-Ersteinrichtung erfordert eine ausdrückliche Auswahl.");
  await assertFresh(rootsFor(requireAbsolute(dataRoot)));
  return transferTaxonomyPair({ dataRoot, packageRoot, async readPointer(target, pointer) {
    await assertFresh(target);
    return pointer;
  } });
}

export async function isFreshTaxonomyPairTarget(dataRoot) {
  const roots = rootsFor(requireAbsolute(dataRoot));
  await readTransferPublication(roots);
  return !await hasExistingPairFiles(roots);
}

/** Install a verified private release directly into the normal, isolated import staging area. */
export async function importTaxonomyPairFromProject({ dataRoot, descriptor, receiveFile, beforeActivation } = {}) {
  if (typeof receiveFile !== "function" || typeof beforeActivation !== "function") throw new TypeError("Die Projektquelle muss gebunden sein.");
  await assertFresh(rootsFor(requireAbsolute(dataRoot)));
  return transferTaxonomyPair({ dataRoot, descriptor: validateTaxonomyPairDescriptor(descriptor), receiveFile,
    async readPointer(target, pointer) {
      await beforeActivation();
      await assertFresh(target);
      return pointer;
    } });
}

/** An explicitly reviewed follow-up release. Keeps the old pair and the editable corrections file. */
export async function refreshTaxonomyPair({ dataRoot, packageRoot, correctionsPath, review } = {}) {
  if (!/^[a-f0-9]{64}$/u.test(review ?? "")) throw new Error("Bitte zuerst das Folgepaket vergleichen und die angezeigte Prüfung bestätigen.");
  const { status, descriptor, target, master, correction } = await inspectPair({ dataRoot, packageRoot, correctionsPath });
  if (status.update?.state !== "reviewable" || status.update.review !== review) {
    throw new Error("Das Folgepaket oder der Zielstand passt nicht mehr zur bestätigten Prüfung. Bitte erneut vergleichen.");
  }
  async function assertTarget(roots) {
    if ((await updateTarget(roots, correctionsPath)).binding !== target.binding) {
      throw new Error("Master, Suchpaket, Namenskorrekturen oder CoL-Referenz wurden seit der Prüfung geändert.");
    }
  }
  const roots = rootsFor(path.resolve(dataRoot));
  if (status.update.kind === "corrections") {
    await prepareTransferLocks(path.resolve(dataRoot), roots);
    const unlock = await acquireMasterJobLock(roots.taxonomyRoot);
    try {
      await withTaxonomyCorrectionLock(roots.taxonomyRoot, async () => {
        await assertTarget(roots);
        await activateTaxonomyCorrectionReleaseUnlocked({ ...roots, corrections: target.input.entries, async verifyPrepared(release) {
          if (digest(correctionContents(release)) !== digest(correctionContents(correction))) {
            throw new Error("Das vorbereitete Namenspaket stimmt nicht mit dem ausgewählten Paket überein.");
          }
          await assertTarget(roots);
        } });
      });
    } finally { unlock(); }
    return { publicationId: target.active.id, masterVersion: target.active.masterVersion, packageId: target.active.packageId };
  }
  return transferTaxonomyPair({ dataRoot, packageRoot, descriptor,
    async prepareTarget(stage, stagePaths) {
      if (!await taxonomyCorrectionsMatchActive({ ...stage, corrections: target.input.entries, activeRevision: status.incoming.correctionRevision })) {
        throw new Error("Die bearbeitbaren Namenskorrekturen passen nicht zum Folgepaket. Bitte die Namensstände abgleichen.");
      }
      if (correction) {
        const corrections = entriesAtRevision(target.input.entries, status.incoming.correctionRevision);
        const rebuilt = await prepareTaxonomyCorrectionRelease({ ...stage, corrections });
        if (digest(correctionContents(rebuilt)) !== digest(correctionContents(correction))) {
          throw new Error("Die Namenskorrekturen im Folgepaket passen nicht zu den erwarteten Taxonomieeinträgen.");
        }
      }
      const { DatabaseSync } = await loadNodeSqlite();
      const masterDatabase = new DatabaseSync(stagePaths.master, { readOnly: true });
      try { validateTaxonomyMasterDatabase(masterDatabase); }
      finally { masterDatabase.close(); }
      await verifyLightroomSearchPackage({ searchRoot: stage.searchRoot });
      assertMasterTaxonIdsRetained({ previousPath: target.files.master, currentPath: stagePaths.master, DatabaseSync });
      await assertClassificationRetentionMaster(stagePaths.master, master);
      await assertClassificationRetentionUsage(roots.taxonomyRoot, master.classificationRetentions);
    },
    async readPointer(destination, pointer) {
      await assertTarget(destination);
      await assertClassificationRetentionUsage(destination.taxonomyRoot, master.classificationRetentions, { full: false });
      return { ...pointer, previous: target.active, consumedCandidateId: target.publication.consumedCandidateId ?? null };
    },
  });
}
