import { validateSpeciesDataSchema, validateSpeciesListSchema } from "../../scripts/data-schema.mjs";
import { check } from "../shared-project/errors.mjs";
import { digest, objectJson } from "../shared-project/security.mjs";
import { validateSpeciesRecord } from "../shared-project/species-record.mjs";
import { normalizeScientificName, sanitizeAssetName } from "../species-model.mjs";
import { safePublicAssetFolder } from "./public-identity.mjs";

const manualKeys = ["german", "english", "genus", "species", "size", "weight", "life_expectancy"];
const generatedKeys = ["Kingdom", "Phylum", "Subphylum", "Class", "Order", "Family", "Assessment ID", "Taxon ID",
  "Kategorie", "Status", "Trend", "Populationgröße", "Generationsdauer", "Letztes IUCN Update", "Daten abgerufen"];
const privateLiteral = /(?:\b(?:https?|file):\/\/|\b[A-Z]:[\\/]|\\\\|(?:^|\s)\/(?:volume\d+|home|root|Users|var|tmp|app|project)(?:\/|$)|[^\s@]+@[^\s@]+\.[^\s@]+)/iu;
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

function previousIdentities(history, speciesId, revision) {
  if (history == null) return [];
  check(history.id === speciesId && history.revision === revision && Array.isArray(history.previous) && history.previous.length <= 64,
    409, "public_identity_history_changed", "Die Namenshistorie passt nicht zur geprüften Artfassung. Bitte die Vorschau neu laden.");
  for (const value of history.previous) {
    check(typeof value?.slug === "string" && value.slug.length <= 120 && slugPattern.test(value.slug)
      && safePublicAssetFolder(value.assetFolder) && typeof value.germanName === "string"
      && value.assetFolder === sanitizeAssetName(value.germanName)
      && typeof value.scientificName === "string" && !normalizeScientificName(value.scientificName).errors?.length
      && (value.websiteUrl === null || typeof value.websiteUrl === "string"),
    409, "public_identity_history_incomplete", "Eine frühere Namensfassung ist nicht vollständig überprüfbar.");
  }
  return history.previous;
}

export function publicScalar(value) {
  return typeof value === "string" ? value.length <= 8000 && !/[\x00-\x1f\x7f]/u.test(value) && !privateLiteral.test(value)
    : typeof value === "number" && Number.isFinite(value);
}

/** Projects one trusted editor snapshot. The caller verifies the current project and person separately. */
export function buildSharedSpeciesPublicPreview(object, { speciesId, revision } = {}, { identityHistory } = {}) {
  check(typeof speciesId === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(speciesId) && speciesId.length <= 120
    && typeof revision === "string" && revision.trim() && revision.length <= 120,
  400, "public_preview_selection_required", "Die Vorschau benötigt genau eine gewählte Art und die geprüfte Artfassung.");
  check(object?.kind === "species" && object.id === speciesId && object.revision === revision,
    409, "public_preview_revision_changed", "Die gewählte Artfassung wurde geändert. Bitte die Vorschau neu prüfen.");
  check(object.localPending === false && object.localConflict === false,
    409, "public_preview_pending", "Bitte wartende Änderungen und Konflikte dieser Art zuerst prüfen.");
  check(object.approval === "approved" && object.approvedRevision === revision,
    409, "public_preview_approval_required", "Für die Vorschau wird die aktuelle intern freigegebene Artfassung benötigt.");

  const record = validateSpeciesRecord(object.data, speciesId), generated = record.generated;
  const scientificSlug = normalizeScientificName(`${record.input.genus} ${record.input.species}`).slug;
  const publicSlug = generated?.URLSlug;
  check(generated && (publicSlug === speciesId || publicSlug === scientificSlug && slugPattern.test(publicSlug))
    && generated.Genus === record.input.genus && generated.Species === record.input.species,
    409, "public_preview_generated_required", "Die Fachdaten müssen eindeutig zur gewählten Art gehören.");
  const previous = previousIdentities(identityHistory, speciesId, revision);
  check(publicSlug === speciesId || previous.length > 0, 409, "public_species_address_migration_required",
    "Der wissenschaftliche Name wurde geändert. Für den öffentlichen Abgleich wird die bestätigte gemeinsame Namenshistorie benötigt.");
  const speciesListEntry = Object.fromEntries(manualKeys.filter((key) => Object.hasOwn(record.input, key)).map((key) => [key, String(record.input[key])]));
  const speciesDataEntry = {
    URLSlug: publicSlug,
    "Wissenschaftlicher Name": `${speciesListEntry.genus} ${speciesListEntry.species}`,
    "Deutscher Name": speciesListEntry.german,
    "Englischer Name": speciesListEntry.english,
    "Gewicht": speciesListEntry.weight,
    "Größe": speciesListEntry.size,
    "Lebenserwartung": speciesListEntry.life_expectancy,
    Genus: speciesListEntry.genus,
    Species: speciesListEntry.species,
    ...Object.fromEntries(generatedKeys.filter((key) => Object.hasOwn(generated, key)).map((key) => [key, generated[key]])),
  };
  check(validateSpeciesListSchema([speciesListEntry]).length === 0 && validateSpeciesDataSchema([speciesDataEntry]).length === 0,
    409, "public_preview_incomplete", "Für die öffentliche Vorschau fehlen Artgrunddaten oder Fachdaten im erwarteten Format.");
  check([...Object.values(speciesListEntry), ...Object.values(speciesDataEntry)].every(publicScalar),
    409, "public_preview_field_unsafe", "Ein öffentliches Artfeld enthält eine private Angabe oder ein ungeeignetes Datenformat.");

  return Object.freeze({ speciesId, revision, sourceDataHash: digest(objectJson(object.data)),
    speciesListEntry: Object.freeze(speciesListEntry), speciesDataEntry: Object.freeze(speciesDataEntry) });
}
