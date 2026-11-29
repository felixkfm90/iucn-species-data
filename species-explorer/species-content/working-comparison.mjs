import { validateCatalogSpecies } from "../shared-project/catalog.mjs";
import { check } from "../shared-project/errors.mjs";
import { canonicalJson } from "../shared-project/security.mjs";
import { SPECIES_RECORD_TYPE, sharedSpeciesCollisionKeys, validateSpeciesRecord } from "../shared-project/species-record.mjs";

const json = (value) => canonicalJson(value, { maxBytes: 4 * 1024 * 1024, maxNodes: 300000 });
const manualFields = [
  ["english", "englishName", "Englischer Name"],
  ["size", "size", "Größe"],
  ["weight", "weight", "Gewicht"],
  ["life_expectancy", "lifeExpectancy", "Lebenserwartung"],
];
const taxonomyReferenceFields = ["masterTaxonId", "taxonomyReference", "taxonomyBinding"];
export const localMediaGroups = Object.freeze({
  portrait: { label: "Artporträt", slots: ["portrait.webp", "portrait.json"] },
  map: { label: "Verbreitungskarte", slots: ["map.jpg"] },
  sound: { label: "Tonaufnahme mit Spektrogramm und Quellenangaben", slots: ["sound.mp3", "spectrogram.webp", "credits.json"] },
});

export function reviewableLocalMediaGroups(local, shared, { allowReplacement = false } = {}) {
  if (!local || !shared || local.id !== shared.id || local.assets.assetName !== shared.assets.assetName) return [];
  const a = local.assets.files, b = shared.assets.files;
  const configuration = {
    portrait: [local.assets.portraitMetadata, shared.assets.portraitMetadata, ["portrait"]],
    map: [local.assessmentBinding, shared.assessmentBinding, ["map"]],
    sound: [local.assets.credits, shared.assets.credits, ["sound", "spectrogram"]],
  };
  const groups = [];
  for (const [key, { label, slots }] of Object.entries(localMediaGroups)) {
    if (!slots.every(slot => Number.isSafeInteger(a[slot]?.bytes) && a[slot].bytes > 0)) continue;
    const [localMetadata, projectMetadata, roles] = configuration[key];
    const hasProjectData = slots.some(slot => Boolean(b[slot])) || Boolean(projectMetadata && key !== "map")
      || roles.some(role => Boolean(shared.assets.overrides[role]));
    const different = slots.some(slot => !b[slot] || a[slot].sha256 !== b[slot].sha256 || a[slot].bytes !== b[slot].bytes
      || a[slot].mimeType !== b[slot].mimeType) || json(localMetadata) !== json(projectMetadata)
      || roles.some(role => json(local.assets.overrides[role] ?? null) !== json(shared.assets.overrides[role] ?? null));
    if (!different || hasProjectData && !allowReplacement) continue;
    groups.push({ key, label, bytes: slots.reduce((size, slot) => size + a[slot].bytes, 0),
      ...(hasProjectData && { replacesExisting: true, previousBytes: slots.reduce((size, slot) => size + (b[slot]?.bytes ?? 0), 0) }) });
  }
  return groups;
}

/** Names that determine identity keep their dedicated rename and collision checks. */
function compareManualWorkingFields(local, shared) {
  return manualFields.filter(([field]) => typeof local.input[field] === "string" && local.input[field].trim()
    && local.input[field] !== (shared.input[field] ?? ""))
    .map(([field, key, label]) => ({ key, label, local: local.input[field], shared: shared.input[field] ?? "" }));
}

function hasSupplementaryMasterReference(local, shared) {
  if (taxonomyReferenceFields.some(key => Object.hasOwn(local, key))) return false;
  const { taxonomyReference, masterTaxonId, taxonomyBinding } = shared;
  return typeof taxonomyReference === "string" && /^mtx_[a-f0-9]{32}$/.test(taxonomyReference)
    && (!Object.hasOwn(shared, "masterTaxonId") || masterTaxonId === taxonomyReference)
    && Boolean(taxonomyBinding && typeof taxonomyBinding === "object" && Object.keys(taxonomyBinding).length === 2
      && taxonomyBinding.reference === taxonomyReference && Array.isArray(taxonomyBinding.providerRecords)
      && taxonomyBinding.providerRecords.length === 0);
}

function files(record) {
  return Object.fromEntries(Object.entries(record.assets.files).map(([slot, { bytes, mimeType, sha256 }]) => [slot, { bytes, mimeType, sha256 }]));
}

function comparableFields(record) {
  return {
    input: record.input,
    generated: record.generated,
    taxonomy: record.taxonomyOverride,
    assessment: record.assessmentBinding,
    media: { assetName: record.assets.assetName, files: files(record), overrides: record.assets.overrides,
      credits: record.assets.credits, portraitMetadata: record.assets.portraitMetadata },
  };
}

function indexed(records) {
  const byId = new Map(), byScientificName = new Map();
  for (const record of records) {
    const { id } = record;
    check(!byId.has(id), 409, "comparison_source_ambiguous", "Eine Artkennung ist im Vergleich mehrfach vorhanden.");
    byId.set(id, record);
    const { scientific } = sharedSpeciesCollisionKeys(record);
    if (scientific) {
      const ids = byScientificName.get(scientific) ?? [];
      ids.push(id);
      byScientificName.set(scientific, ids);
    }
  }
  return { byId, byScientificName };
}

function renamedPairs(local, project) {
  const targets = new Map();
  for (const record of project.byId.values()) {
    if (record.type !== SPECIES_RECORD_TYPE || !record.generated?.URLSlug) continue;
    const slug = record.generated.URLSlug;
    targets.set(slug, (targets.get(slug) ?? 0) + 1);
  }
  const pairs = new Map();
  for (const record of project.byId.values()) {
    const slug = record.generated?.URLSlug;
    if (record.type !== SPECIES_RECORD_TYPE || slug === record.id || local.byId.has(record.id) || project.byId.has(slug)
      || targets.get(slug) !== 1) continue;
    const candidate = local.byId.get(slug);
    if (!candidate) continue;
    const name = sharedSpeciesCollisionKeys(record).scientific;
    if (sharedSpeciesCollisionKeys(candidate).scientific === name
      && local.byScientificName.get(name)?.length === 1 && project.byScientificName.get(name)?.length === 1) pairs.set(record.id, slug);
  }
  return pairs;
}

/** Compare stored content. Reviewable differences can be exposed without merging data or treating editorial content as local. */
export function compareSpeciesWorkingRecords(localRecords, projectObjects, {
  offerManualReview = false, offerMediaReview = false, offerMediaReplacement = false,
} = {}) {
  check(Array.isArray(localRecords) && Array.isArray(projectObjects) && localRecords.length <= 10000 && projectObjects.length <= 20000,
    409, "comparison_source_unavailable", "Die beiden Artbestände sind noch nicht vollständig lesbar.");
  const local = indexed(localRecords.map((record) => validateSpeciesRecord(record, record?.id)));
  const project = indexed(projectObjects.filter((entry) => entry?.kind === "species").map(({ id, data }) => data?.type === SPECIES_RECORD_TYPE
    ? validateSpeciesRecord(data, id) : validateCatalogSpecies(data, id)));
  const paired = renamedPairs(local, project), pairedLocalIds = new Set(paired.values());
  const revisions = new Map(projectObjects.filter(entry => entry?.kind === "species").map(({ id, revision }) => [id, revision]));
  const differences = [], sharedTaxonomyReferences = [], counts = { local: local.byId.size, project: project.byId.size, same: 0, localOnly: 0, projectOnly: 0,
    different: 0, identity: 0, catalogOnly: 0 };
  const ids = [...new Set([...local.byId.keys(), ...project.byId.keys()])].sort();
  for (const id of ids) {
    if (pairedLocalIds.has(id)) continue;
    const localId = paired.get(id) ?? id, left = local.byId.get(localId), right = project.byId.get(id);
    const leftName = left ? sharedSpeciesCollisionKeys(left).scientific : "";
    const rightName = right ? sharedSpeciesCollisionKeys(right).scientific : "";
    const relatedIds = [...new Set([...(local.byScientificName.get(leftName || rightName) ?? []),
      ...(project.byScientificName.get(rightName || leftName) ?? [])].filter((other) => other !== id && other !== localId))].sort();
    let category, fields, inputKeys;
    if (relatedIds.length || left && right && leftName !== rightName) category = "identity";
    else if (!right) category = "localOnly";
    else if (right.type !== SPECIES_RECORD_TYPE) category = "catalogOnly";
    else if (!left) category = "projectOnly";
    else {
      const fromLocal = comparableFields(left), fromProject = comparableFields(right);
      if (hasSupplementaryMasterReference(fromLocal.input, fromProject.input)) {
        // Shared creation stores the selected master reference. Local creation saves only its art data.
        fromProject.input = Object.fromEntries(Object.entries(fromProject.input).filter(([key]) => !taxonomyReferenceFields.includes(key)));
        sharedTaxonomyReferences.push({ id, name: right.input.german });
      }
      fields = Object.keys(fromLocal).filter((key) => json(fromLocal[key]) !== json(fromProject[key]));
      if (fields.includes("input")) inputKeys = [...new Set([...Object.keys(fromLocal.input), ...Object.keys(fromProject.input)])].sort()
        .filter(key => Object.hasOwn(fromLocal.input, key) !== Object.hasOwn(fromProject.input, key)
          || json(fromLocal.input[key] ?? null) !== json(fromProject.input[key] ?? null));
      category = fields.length ? "different" : "same";
    }
    counts[category]++;
    if (category !== "same") {
      const manual = offerManualReview && category === "different" && fields.includes("input")
        ? compareManualWorkingFields(left, right) : [];
      const media = offerMediaReview && category === "different" && (fields.includes("media") || fields.includes("assessment"))
        ? reviewableLocalMediaGroups(left, right, { allowReplacement: offerMediaReplacement }) : [];
      differences.push({ id, name: left?.input.german || right?.input?.german || right?.commonName || id,
        category, ...(category === "different" && { fields }), ...(localId !== id && { localId }), ...(relatedIds.length && { relatedIds }),
        ...(inputKeys?.length && { inputKeys }),
        ...(manual.length > 0 && { manualReview: { fields: manual, revision: revisions.get(id) } }),
        ...(media.length > 0 && { mediaReview: { groups: media, revision: revisions.get(id) } }) });
    }
  }
  return { counts, differences, ...(sharedTaxonomyReferences.length && { sharedTaxonomyReferences }) };
}
