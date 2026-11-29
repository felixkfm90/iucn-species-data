import { isProxy } from "node:util/types";
import { IMAGE_DECODE_LIMITS } from "../../scripts/image-validation.mjs";
import { createMapImportCare, isMapProtected } from "../../scripts/map-provenance.mjs";
import { buildPortraitPrompt, MAX_PORTRAIT_INSTRUCTIONS_LENGTH, PORTRAIT_STANDARD, portraitPromptSha256,
  validatePortraitOptions } from "../../scripts/portrait-generator.mjs";
import { isNcLicense } from "../../scripts/sound-source-license.mjs";
import { normalizeSoundSegments } from "../../scripts/sound-segment-editor.mjs";
import { validatePublicCatalogUrl } from "./catalog.mjs";
import { check } from "./errors.mjs";
import { NORMAL_MEDIA_LIMITS, NORMAL_MEDIA_MIMES } from "./normal-media.mjs";
import { canonicalJson, digest, objectJson } from "./security.mjs";
import { speciesNormalAssetMetadata } from "./species-editorial.mjs";
import { projectSpeciesRecordToExplorer } from "./species-view.mjs";
import { validateSpeciesRecord } from "./species-record.mjs";

const roles = Object.freeze({ "portrait.webp": "portrait", "map.jpg": "map", "sound.mp3": "sound",
  "spectrogram.webp": "spectrogram", "credits.json": "credits" });
const acceptedSlots = Object.freeze(["portrait.webp", "map.jpg", "sound.mp3"]);
const soundSlots = ["sound.mp3", "spectrogram.webp", "credits.json"];
const creditLimits = { recordist: 500, license: 2000, url: 2000, country: 240, location: 500, quality: 120, notes: 2000 };
const requiredCredits = ["recordist", "license", "url"];
const editableCredits = Object.keys(creditLimits);
const recordingCreditKeys = [...editableCredits, "german_name", "scientific_name", "source", "rejectionKey"];
export const SPECIES_SOUND_TRIM_REASON = "Sound zugeschnitten. Quellen- und Lizenzdaten unverändert übernommen.";
export const PROTECTED_MAP_REVIEW_REASON = "IUCN-Kartenvorschlag geprüft. Die Karte bleibt vor automatischem Ersatz geschützt.";
const invalid = condition => check(condition, 400, "invalid_species_manual_media",
  "Eine manuelle Artdatei benötigt eine gültige Dateibindung und eindeutige Quellenangaben.");
const json = value => canonicalJson(value ?? null, { maxBytes: 4 * 1024 * 1024, maxNodes: 300000 });
const same = (left, right) => json(left) === json(right);

function fields(value, required, optional = []) {
  invalid(value && typeof value === "object" && !isProxy(value) && Object.getPrototypeOf(value) === Object.prototype);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  invalid(required.every(key => Object.hasOwn(descriptors, key))
    && Reflect.ownKeys(descriptors).every(key => (required.includes(key) || optional.includes(key))
      && descriptors[key].enumerable && Object.hasOwn(descriptors[key], "value")));
}

function text(value, max, { allowEmpty = false, multiline = false } = {}) {
  const controls = multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  invalid(typeof value === "string" && value.length <= max && (allowEmpty || value.trim().length > 0) && !controls.test(value));
  return value.trim();
}

function portraitOptionFields(value, withClassOptions = false) {
  if (!value || typeof value !== "object" || isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).every(key => {
    const descriptor = descriptors[key];
    return typeof key === "string" && descriptor.enumerable && Object.hasOwn(descriptor, "value")
      && (withClassOptions && key === "classOptions" ? portraitOptionFields(descriptor.value) : typeof descriptor.value === "string");
  });
}

export function normalizeManualPortraitPrompt({ additionalInstructions, portraitOptions } = {}) {
  check(portraitOptionFields(portraitOptions ?? {}, true), 400, "invalid_portrait_prompt", "Die Bildvorgaben sind ungültig.");
  const { options, errors } = validatePortraitOptions(portraitOptions);
  check(typeof additionalInstructions === "string" && additionalInstructions.length <= MAX_PORTRAIT_INSTRUCTIONS_LENGTH
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(additionalInstructions) && !errors.length, 400, "invalid_portrait_prompt",
  errors.join(" · ") || `Zusätzliche Hinweise dürfen höchstens ${MAX_PORTRAIT_INSTRUCTIONS_LENGTH} Zeichen und keine Steuerzeichen enthalten.`);
  return { additionalInstructions: additionalInstructions.trim(), portraitOptions: options };
}

export function buildManualPortraitPrompt(species, { additionalInstructions, portraitOptions }) {
  const { germanName, scientificName, taxonomy } = species;
  const taxonomyClass = taxonomy.className;
  const prompt = buildPortraitPrompt({ germanName, scientificName, taxonomyClass, additionalInstructions, portraitOptions });
  return { prompt, promptVersion: PORTRAIT_STANDARD.promptVersion, promptSha256: portraitPromptSha256(prompt), taxonomyClass };
}

function normalizePortraitDetails(value) {
  fields(value, ["originalName", "originalFormat", "originalWidth", "originalHeight", "productWidth", "productHeight",
    "additionalInstructions", "portraitOptions"]);
  const originalName = text(value.originalName, 255);
  const { originalFormat, originalWidth, originalHeight, productWidth, productHeight } = value;
  const [width, height] = PORTRAIT_STANDARD.size.split("x").map(Number);
  invalid(!/[\\/:*?"<>|]/.test(originalName) && ![".", ".."].includes(originalName)
    && ["jpeg", "png", "webp"].includes(originalFormat) && Number.isSafeInteger(originalWidth) && originalWidth > 0
    && Number.isSafeInteger(originalHeight) && originalHeight > 0 && originalWidth * originalHeight <= IMAGE_DECODE_LIMITS.pixels
    && productWidth === width && productHeight === height);
  return { originalName, originalFormat, originalWidth, originalHeight, productWidth, productHeight, ...normalizeManualPortraitPrompt(value) };
}

/** Exact reviewed import facts. The source is an attribution, never a file URL to load. */
export function normalizeManualSpeciesAsset(value) {
  const common = ["slot", "source", "importedAt"];
  fields(value, common, ["reason", "careMode", "originalName", "edit", "acquisition", "portraitDetails"]);
  const { slot, importedAt } = value;
  invalid(acceptedSlots.includes(slot) && typeof importedAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(importedAt)
    && Number.isFinite(Date.parse(importedAt)) && new Date(importedAt).toISOString() === importedAt);
  const source = text(value.source, slot === "sound.mp3" ? 500 : 2000);
  const result = { slot, source, importedAt };
  if (slot === "portrait.webp") {
    fields(value, common, ["portraitDetails"]);
    return Object.hasOwn(value, "portraitDetails") ? { ...result, portraitDetails: normalizePortraitDetails(value.portraitDetails) } : result;
  }
  fields(value, [...common, "reason"], slot === "map.jpg" ? ["careMode", "originalName", "acquisition"] : ["originalName", "edit"]);
  const originalName = Object.hasOwn(value, "originalName") ? text(value.originalName, 255) : null;
  invalid(originalName === null || !/[\\/:*?"<>|]/.test(originalName) && ![".", ".."].includes(originalName));
  const details = { ...result, reason: text(value.reason, slot === "sound.mp3" ? 500 : 2000), ...(originalName ? { originalName } : {}) };
  if (slot === "sound.mp3") {
    invalid(details.reason.length >= 5 && (originalName === null || /\.mp3$/i.test(originalName)));
    if (!Object.hasOwn(value, "edit")) return details;
    const { edit } = value;
    fields(edit, ["sourceSha256", "originalDuration", "outputDuration", "segments"]);
    invalid(details.reason === SPECIES_SOUND_TRIM_REASON && typeof edit.sourceSha256 === "string" && /^[a-f0-9]{64}$/.test(edit.sourceSha256)
      && Number.isFinite(edit.originalDuration) && Number.isFinite(edit.outputDuration) && Array.isArray(edit.segments));
    for (const segment of edit.segments) fields(segment, ["start", "end", "duration"]);
    let checked;
    try { checked = normalizeSoundSegments(edit.segments, edit.originalDuration); }
    catch { invalid(false); }
    invalid(edit.outputDuration === checked.outputDuration && same(edit.segments, checked.segments));
    return { ...details, edit: { sourceSha256: edit.sourceSha256, originalDuration: checked.duration,
      outputDuration: checked.outputDuration, segments: checked.segments } };
  }
  const careMode = Object.hasOwn(value, "careMode") ? value.careMode : "manual";
  invalid(["manual", "iucn-browser"].includes(careMode));
  if (!Object.hasOwn(value, "acquisition")) return { ...details, careMode };
  const url = URL.canParse(source) ? new URL(source) : null;
  invalid(["url", "pipeline"].includes(value.acquisition) && careMode === "manual" && details.reason.length >= 5 && details.reason.length <= 500
    && url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password);
  if (value.acquisition === "pipeline") {
    invalid(details.reason === PROTECTED_MAP_REVIEW_REASON && /^https:\/\/www\.iucnredlist\.org\/api\/v4\/assessments\/[1-9]\d*\/distribution_map\/jpg$/u.test(source));
  }
  return { ...details, careMode, acquisition: value.acquisition };
}

export function protectedIucnMapSource(data) {
  const assessmentId = String(data.generated?.["Assessment ID"] ?? "").trim();
  return isMapProtected(data.assets.overrides.map) && /^[1-9]\d*$/u.test(assessmentId)
    ? { assessmentId, canonicalUrl: `https://www.iucnredlist.org/api/v4/assessments/${assessmentId}/distribution_map/jpg` } : null;
}

function mapOverride(data, media, sha256) {
  let care;
  if (media.acquisition === "pipeline") {
    const source = protectedIucnMapSource(data);
    check(source && media.source === source.canonicalUrl, 409, "species_manual_map_assessment_changed",
      "Der IUCN-Kartenvorschlag gehört nicht zur aktuellen Bewertung einer geschützten Karte.");
    care = { careMode: "manual", provenance: { provider: "iucn", acquisition: "pipeline", assurance: "program-retrieved", ...source } };
  } else {
    const { iucn } = projectSpeciesRecordToExplorer({ id: data.id, data });
    try {
      care = createMapImportCare({ ...media, imageBase64: media.acquisition !== "url" }, { iucn });
    } catch (error) {
      check(false, 409, "species_manual_map_assessment_changed", error.message);
    }
  }
  return { manual: true, protectFromPipeline: true, careMode: care.careMode, provenance: care.provenance,
    source: media.source, reason: media.reason, ...(media.originalName ? { originalFileName: media.originalName } : {}),
    importedAt: media.importedAt, sha256 };
}

/** Build the source-bound credits used during the local preview and the server's reviewed projection. */
export function buildManualSpeciesSoundCredits(before, manualAsset, input) {
  const media = normalizeManualSpeciesAsset(manualAsset), data = validateSpeciesRecord(before);
  invalid(media.slot === "sound.mp3");
  fields(input, requiredCredits, editableCredits);
  const credits = Object.fromEntries(Object.entries(data.assets.credits ?? {}).filter(([key]) => !recordingCreditKeys.includes(key)));
  for (const key of editableCredits) {
    const value = Object.hasOwn(input, key) ? input[key] : "";
    credits[key] = text(value, creditLimits[key], { allowEmpty: !requiredCredits.includes(key), multiline: key === "notes" });
  }
  validatePublicCatalogUrl(credits.url); validatePublicCatalogUrl(credits.license);
  return { ...credits, source: media.source, german_name: data.input.german, scientific_name: `${data.input.genus} ${data.input.species}` };
}

export function manualSpeciesSoundCreditsText(credits) { return `${JSON.stringify(JSON.parse(json(credits)), null, 2)}\n`; }

export function boundSpeciesSoundTrimSource(data) {
  const source = data.assets.credits?.source;
  return typeof source === "string" && source.trim() && source.length <= 500 && !/[\x00-\x1f\x7f]/.test(source)
    ? source.trim() : "Vorhandene Aufnahme";
}

function applySound(data, media, files, credits) {
  const previous = data.assets.overrides.sound;
  let checked;
  if (media.edit) {
    check(data.assets.files["sound.mp3"]?.sha256 === media.edit.sourceSha256 && data.assets.credits
      && media.source === boundSpeciesSoundTrimSource(data) && same(credits, data.assets.credits),
    409, "species_sound_trim_source_changed", "Originalaufnahme, Quellen- oder Lizenzangaben haben sich seit dem Schnitt geändert.");
    checked = data.assets.credits;
  } else {
    checked = buildManualSpeciesSoundCredits(data, media, Object.fromEntries(editableCredits.filter(key => Object.hasOwn(credits, key))
      .map(key => [key, credits[key]])));
  }
  const creditsFile = files["credits.json"], creditsText = manualSpeciesSoundCreditsText(checked);
  invalid(same(credits, checked) && Buffer.byteLength(creditsText) === creditsFile.bytes && digest(creditsText) === creditsFile.sha256);
  const previousRejections = previous?.rejectedSources;
  data.assets.credits = checked;
  data.assets.overrides.sound = { ...(media.edit && previous ? previous : {}), manual: true, protectFromPipeline: true, reason: media.reason, source: media.source,
    ...(checked.url === undefined ? {} : { originalUrl: checked.url }), ...(checked.license === undefined ? {} : { license: checked.license }),
    isNc: isNcLicense(checked.license), importedAt: media.importedAt,
    sha256: files["sound.mp3"].sha256, creditsSha256: creditsFile.sha256,
    ...(media.originalName ? { originalFileName: media.originalName } : {}),
    ...(media.edit ? { edit: media.edit } : {}),
    ...(previousRejections === undefined ? {} : { rejectedSources: previousRejections }) };
  data.assets.overrides.spectrogram = { stale: false, soundSha256: files["sound.mp3"].sha256,
    spectrogramSha256: files["spectrogram.webp"].sha256, generatedAt: media.importedAt };
}

function portraitMetadata(data, media, sha256) {
  const { source, importedAt, portraitDetails: details } = media;
  const metadata = { version: 1, german_name: data.input.german, scientific_name: `${data.input.genus} ${data.input.species}`,
    type: "Artporträt", source, generation_method: "Manuell importiert", imported_at: importedAt, sha256 };
  if (!details) return metadata;
  const species = projectSpeciesRecordToExplorer({ id: data.id, data });
  const { prompt, promptVersion, promptSha256, taxonomyClass } = buildManualPortraitPrompt(species, details);
  return { ...metadata, prompt_version: promptVersion, prompt_sha256: promptSha256, prompt,
    original_file_name: details.originalName, original_format: details.originalFormat, original_width: details.originalWidth,
    original_height: details.originalHeight, product_width: details.productWidth, product_height: details.productHeight,
    product_format: PORTRAIT_STANDARD.outputFormat, additional_instructions: details.additionalInstructions,
    portrait_options: details.portraitOptions, taxonomy_class: taxonomyClass };
}

/** Project the reviewed media replacement from a source already authenticated by the caller. */
export function projectManualSpeciesMedia({ before, projectId, sourceBindings, manualAsset, file, files, credits } = {}) {
  const media = normalizeManualSpeciesAsset(manualAsset), { slot, source, importedAt } = media;
  const role = roles[slot], data = validateSpeciesRecord(before, sourceBindings?.speciesId);
  check(sourceBindings && sourceBindings.projectId === projectId && sourceBindings.speciesId === data.id && sourceBindings.dataHash === digest(objectJson(data)),
    409, "species_enrichment_changed", "Die Artgrundlage wurde seit der Vorbereitung geändert. Bitte erneut prüfen.");
  invalid(data.schemaVersion !== 2 || data.editorial.sourceBindings.projectId === projectId);
  const sound = role === "sound", slots = sound ? soundSlots : [slot], selected = files ?? { [slot]: file };
  fields(selected, slots);
  const boundFiles = {};
  for (const name of slots) {
    const next = selected[name];
    fields(next, ["sha256", "bytes", "mimeType"]);
    const { sha256, bytes, mimeType } = next;
    const limit = name === "sound.mp3" ? NORMAL_MEDIA_LIMITS.soundBytes : name === "credits.json" ? 256 * 1024 : NORMAL_MEDIA_LIMITS.imageBytes;
    invalid(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256) && Number.isSafeInteger(bytes)
      && bytes > 0 && bytes <= limit && mimeType === (name === "credits.json" ? "application/json" : NORMAL_MEDIA_MIMES[name]));
    const id = data.assets.files[name]?.id ?? `${data.id}:asset:${name}`;
    boundFiles[name] = { id, sha256, bytes, mimeType };
  }

  const { sha256 } = selected[slot];
  if (sound) {
    fields(credits, [], Object.keys(before.assets.credits ?? {}).concat(recordingCreditKeys));
    applySound(data, media, selected, credits);
  } else {
    invalid(credits === undefined || credits === null);
    data.assets.overrides[role] = role === "map" ? mapOverride(data, media, sha256)
      : { manual: true, protectFromPipeline: true, source, importedAt, sha256 };
    if (role === "portrait") data.assets.portraitMetadata = portraitMetadata(data, media, sha256);
  }
  Object.assign(data.assets.files, boundFiles);

  if (data.schemaVersion === 2) {
    const metadataSource = { ...data, schemaVersion: 1, editorial: { websiteUrl: data.editorial.websiteUrl, sections: [],
      gallery: [], generalSectionId: null, embeddedGeneralText: null } };
    for (const name of slots) {
      const nextRole = roles[name], next = speciesNormalAssetMetadata(metadataSource, projectId, nextRole);
      check(!data.editorial.gallery.some(usage => usage.asset.id === next.id && !same(usage.asset, next)),
        409, "species_manual_media_gallery_review", "Diese Artdatei wird auch in der Galerie verwendet. Bitte die Verwendung vor dem Austausch gesondert prüfen.");
      data.editorial.normalAssets[nextRole] = next;
    }
  }

  const output = validateSpeciesRecord(data, data.id), changes = [];
  const note = (field, left, right) => {
    if (!same(left, right)) changes.push({ field, before: left ?? null, after: right ?? null });
  };
  for (const name of slots) note(`assets.files.${name}`, before.assets.files[name], output.assets.files[name]);
  if (sound) for (const key of [...editableCredits, "source"]) note(`assets.credits.${key}`, before.assets.credits?.[key], output.assets.credits[key]);
  else note(`assets.overrides.${role}.source`, before.assets.overrides[role]?.source, source);
  if (sound) note("assets.overrides.sound.reason", before.assets.overrides.sound?.reason, output.assets.overrides.sound.reason);
  if (sound && media.edit) note("assets.overrides.sound.edit.outputDuration", before.assets.overrides.sound?.edit?.outputDuration, media.edit.outputDuration);
  if (role === "map") {
    note("assets.overrides.map.reason", before.assets.overrides.map?.reason, output.assets.overrides.map.reason);
    note("assets.overrides.map.careMode", before.assets.overrides.map?.careMode, output.assets.overrides.map.careMode);
  }
  // A renewed import may certify identical bytes with new manual protection and acquisition metadata.
  if (!changes.length) note(`assets.overrides.${role}`, before.assets.overrides[role], output.assets.overrides[role]);
  if (sound && !changes.length) note("assets.overrides.spectrogram", before.assets.overrides.spectrogram, output.assets.overrides.spectrogram);
  return { sourceBindings: { ...sourceBindings }, data: output, changes, issues: [], complete: true, targetDataHash: digest(objectJson(output)) };
}
