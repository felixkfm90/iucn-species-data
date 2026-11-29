const HASH = /^sha256:[a-f0-9]{64}$/u;
export const TAXONOMY_PUBLICATION_ID = /^publication-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
export const TAXONOMY_CORRECTION_ID = /^corrections-[a-f0-9]{20}$/u;
export const TAXONOMY_PAIR_FILES = Object.freeze({
  master: "taxonomy-master.sqlite", masterManifest: "master-manifest.json",
  search: "taxonomy-search.sqlite", searchManifest: "search-manifest.json", correction: "correction.json",
});

export function taxonomyPairFileKeys(pair) {
  return Object.keys(TAXONOMY_PAIR_FILES).filter(key => key !== "correction" || pair.correctionPointer);
}

export function validateTaxonomyPairDescriptor(value) {
  const pair = value?.pair;
  if (value?.schemaVersion !== 1 || !pair || !TAXONOMY_PUBLICATION_ID.test(pair.id) || typeof pair.masterVersion !== "string" || !pair.masterVersion
    || typeof pair.packageId !== "string" || !pair.packageId || !HASH.test(pair.masterChecksum) || !HASH.test(pair.packageChecksum)) {
    throw new Error("Das portable Taxonomiepaar ist unvollständig oder ungültig.");
  }
  const correction = pair.correctionPointer;
  if (correction !== null && (correction?.schemaVersion !== 1 || typeof correction.activeRelease !== "string" || !TAXONOMY_CORRECTION_ID.test(correction.activeRelease)
    || correction.previousRelease !== null || typeof correction.revision !== "string" || !correction.revision
    || correction.baseMasterVersion !== pair.masterVersion || correction.basePackageId !== pair.packageId)) {
    throw new Error("Die Namenskorrekturen gehören nicht zum portablen Taxonomiepaar.");
  }
  const keys = taxonomyPairFileKeys(pair), files = value.files;
  if (!files || Object.keys(files).length !== keys.length || keys.some(key => !Object.hasOwn(files, key)
    || !Number.isSafeInteger(files[key]?.bytes) || files[key].bytes < 1 || !HASH.test(files[key].checksum))
    || files.master.checksum !== pair.masterChecksum || files.search.checksum !== pair.packageChecksum) {
    throw new Error("Der Dateinachweis des Taxonomiepakets ist ungültig.");
  }
  // Keep the permitted publication fields only. A portable descriptor contains no target paths.
  const correctionPointer = correction && { schemaVersion: 1, activeRelease: correction.activeRelease, previousRelease: null,
    revision: correction.revision, baseMasterVersion: correction.baseMasterVersion, basePackageId: correction.basePackageId,
    updatedAt: correction.updatedAt };
  return { schemaVersion: 1, pair: { id: pair.id, masterVersion: pair.masterVersion, packageId: pair.packageId,
    masterChecksum: pair.masterChecksum, packageChecksum: pair.packageChecksum, correctionPointer }, files };
}
