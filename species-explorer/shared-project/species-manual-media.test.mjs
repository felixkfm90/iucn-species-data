import assert from "node:assert/strict";
import test from "node:test";
import { mapCareState } from "../../scripts/map-provenance.mjs";
import { buildPortraitPrompt, portraitPromptSha256, PORTRAIT_STANDARD, validatePortraitOptions } from "../../scripts/portrait-generator.mjs";
import { normalMediaBinding, NORMAL_MEDIA_LIMITS } from "./normal-media.mjs";
import { projectSpeciesRecordToReader } from "./reader-projection.mjs";
import { digest, objectJson } from "./security.mjs";
import { speciesNormalAssets } from "./species-editorial.mjs";
import { speciesEnrichmentSourceBindings } from "./species-enrichment.mjs";
import { buildManualSpeciesSoundCredits, manualSpeciesSoundCreditsText, normalizeManualSpeciesAsset, projectManualSpeciesMedia,
  PROTECTED_MAP_REVIEW_REASON } from "./species-manual-media.mjs";

const projectId = "fixture-project";
const objectRevision = "11111111-1111-4111-8111-111111111111";
const importedAt = "2026-11-15T12:00:00.000Z";
const portrait = { slot: "portrait.webp", source: "Eigene Illustration", importedAt };
const map = { slot: "map.jpg", source: "Eigene Karte", importedAt, reason: "Genauere Abgrenzung" };
const sound = { slot: "sound.mp3", source: "Eigenes Tonarchiv", importedAt, reason: "Neue saubere Aufnahme", originalName: "Aufnahme.mp3" };
const recording = { recordist: "Eigene Aufnahme", license: "https://creativecommons.org/licenses/by-nc/4.0/",
  url: "https://example.org/recording", country: "Deutschland", notes: "Erste Beobachtung\nAus der Feldarbeit" };
const mimeTypes = { "map.jpg": "image/jpeg", "sound.mp3": "audio/mpeg", "credits.json": "application/json" };
const file = (name, content) => ({ sha256: digest(content), bytes: Buffer.byteLength(content), mimeType: mimeTypes[name] ?? "image/webp" });
const denied = code => error => error.code === code;

function fixture({ rich = false, usesPortrait = false } = {}) {
  const id = "striixtest";
  const data = { type: "fn-species-record", schemaVersion: 1, id,
    input: { german: "Testkauz", genus: "Strix", species: "fixture", extra: { keep: true } },
    generated: { "Assessment ID": 202, "Taxon ID": "101", Class: "Aves", unknownField: "retain" },
    taxonomyOverride: { reason: "Vorhandene Taxonomie" }, assessmentBinding: { id: 155, retained: true },
    assets: { assetName: "Bestehender Testkauz", files: { "map.jpg": { id: "old-map", ...file("map.jpg", "old map"), url: "https://example.org/map.jpg" },
      "portrait.webp": { id: "old-portrait", ...file("portrait.webp", "old portrait"), url: "https://example.org/portrait.webp" },
      "sound.mp3": { id: "old-sound", sha256: digest("sound"), bytes: 5, mimeType: "audio/mpeg" } },
    overrides: { map: { manual: true, protectFromPipeline: true, source: "Alte Karte" }, sound: { manual: true, reason: "Vorhandene Aufnahme",
      rejectedSources: [{ key: "xeno-canto:11", reason: "Bereits geprüft" }] } },
    credits: { recordist: "Synthetische Quelle", license: "CC BY", retainedCredit: { internalReference: "Aufbewahren" }, rejectionKey: "xeno-canto:12" },
    portraitMetadata: { type: "Alte Illustration", prompt: "Historischer Vorschlag" } },
    editorial: { websiteUrl: null, sections: [{ id: "habitat", title: "Lebensraum", text: "Bestehender eigener Text", intentionallyEmpty: false }],
      gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  if (rich) {
    const normalAssets = speciesNormalAssets(data, projectId);
    data.schemaVersion = 2;
    data.editorial = { websiteUrl: null, title: "Vorhandener Titel", introduction: [{ type: "paragraph", text: "Bestehende Einleitung" }],
      sections: [
        { id: "general", kind: "general-module", title: "Allgemein", requested: true, blocks: [], sources: [], emptyDecision: null },
        { id: "habitat", kind: "editorial", title: "Lebensraum", requested: true,
          blocks: [{ type: "paragraph", text: "Bestehender eigener Text" }], sources: [], emptyDecision: null },
        { id: "map", kind: "map-module", title: "Verbreitung", requested: true, blocks: [], sources: [], emptyDecision: null },
      ], sources: [], galleryRequested: true,
      gallery: [{ id: "existing-use", asset: usesPortrait ? normalAssets.portrait : {
        id: "image-11111111-1111-4111-8111-111111111111", projectId, ...file("portrait.webp", "other photo"), attribution: "Eigenes Foto" },
      alt: "Alternativtext", caption: "Bildtext", decorative: false, order: 0 }], normalAssets,
      sourceBindings: { projectId, page: { objectId: `fn-species-page-${digest("page")}`, objectRevision, dataRevision: digest("page-revision"),
        contentHash: digest("page-content"), imagesHash: digest("page-images"), dataHash: digest("page-data") },
      species: { id, objectRevision, dataHash: digest("old-data"), sourceHash: digest("old-source") } } };
  }
  return { kind: "species", id, revision: objectRevision, data };
}

function project(object, manualAsset = portrait, bytes = file(manualAsset.slot, "new bytes"), oldBinding = speciesEnrichmentSourceBindings(object, projectId)) {
  return projectManualSpeciesMedia({ before: object.data, projectId, sourceBindings: oldBinding, manualAsset, file: bytes });
}

test("manual portrait replacement binds the uploaded image, preserves the stable slot ID and leaves unrelated fields byte-equivalent", () => {
  const object = fixture(), before = structuredClone(object), result = project(object);
  assert.equal(result.complete, true); assert.deepEqual(result.issues, []);
  const output = result.data, metadata = file("portrait.webp", "new bytes");
  assert.deepEqual(output.assets.files["portrait.webp"], { id: "old-portrait", ...metadata });
  assert.equal(output.assets.overrides.portrait.protectFromPipeline, true);
  assert.deepEqual(output.assets.portraitMetadata, { version: 1, german_name: "Testkauz", scientific_name: "Strix fixture", type: "Artporträt",
    source: portrait.source, generation_method: "Manuell importiert", imported_at: importedAt, sha256: metadata.sha256 });
  assert.equal(result.targetDataHash, digest(objectJson(output)));
  const restored = structuredClone(output);
  delete restored.assets.overrides.portrait;
  restored.assets.files["portrait.webp"] = before.data.assets.files["portrait.webp"];
  restored.assets.portraitMetadata = before.data.assets.portraitMetadata;
  assert.deepEqual(restored, before.data); assert.deepEqual(object, before);
  assert.ok(!JSON.stringify(output.assets.portraitMetadata).includes("Historischer Vorschlag"));
});

test("private portrait provenance retains the exact prompt and checked dimensions without joining reader data", () => {
  const object = fixture({ rich: true });
  const additionalInstructions = "Synthetischer privater Porträthinweis", portraitOptions = { motif: "single", gender: "female" };
  const options = validatePortraitOptions(portraitOptions).options;
  const expectedPrompt = buildPortraitPrompt({ germanName: "Testkauz", scientificName: "Strix fixture", taxonomyClass: "Aves",
    portraitOptions: options, additionalInstructions });
  const details = { originalName: "test-portrait.png", originalFormat: "png", originalWidth: 1800, originalHeight: 2200,
    productWidth: 1280, productHeight: 1600, additionalInstructions: ` ${additionalInstructions} `, portraitOptions };
  const manualAsset = { ...portrait, portraitDetails: details }, output = project(object, manualAsset);
  assert.deepEqual(output.data.assets.portraitMetadata, { version: 1, german_name: "Testkauz", scientific_name: "Strix fixture", type: "Artporträt",
    source: portrait.source, generation_method: "Manuell importiert", imported_at: importedAt, sha256: file("portrait.webp", "new bytes").sha256,
    prompt_version: PORTRAIT_STANDARD.promptVersion, prompt_sha256: portraitPromptSha256(expectedPrompt), prompt: expectedPrompt,
    original_file_name: details.originalName, original_format: "png", original_width: 1800, original_height: 2200, product_width: 1280,
    product_height: 1600, product_format: "webp", additional_instructions: additionalInstructions, portrait_options: options, taxonomy_class: "Aves" });
  const external = JSON.stringify(projectSpeciesRecordToReader(output.data, { projectId }));
  assert.ok(!external.includes(additionalInstructions) && !external.includes(details.originalName) && !external.includes("prompt_sha256"));
  assert.ok(!JSON.stringify(output.changes).includes(additionalInstructions));
  assert.throws(() => normalizeManualSpeciesAsset({ ...map, portraitDetails: details }), denied("invalid_species_manual_media"));
  for (const change of [{ originalName: "../portrait.png" }, { originalWidth: 1e9 }, { productWidth: 100 }, { originalFormat: "gif" }]) {
    assert.throws(() => project(object, { ...portrait, portraitDetails: { ...details, ...change } }), denied("invalid_species_manual_media"));
  }
  assert.throws(() => project(object, { ...portrait, portraitDetails: { ...details, portraitOptions: { crop: "detail" } } }),
    denied("invalid_portrait_prompt"));
  const unexpectedOptions = { classOptions: { get birdContext() { throw new Error("getter executed"); } } };
  assert.throws(() => project(object, { ...portrait, portraitDetails: { ...details, portraitOptions: unexpectedOptions } }),
    denied("invalid_portrait_prompt"));
});

test("manual map import keeps the automatic assessment binding and records declared care and IUCN source evidence", () => {
  const object = fixture(), upload = { ...map, careMode: "iucn-browser",
    source: "https://www.iucnredlist.org/species/101/202/distribution_map", originalName: "T101A202.jpg" };
  const first = project(object, map), imported = project(object, upload);
  assert.equal(mapCareState(first.data.assets.overrides.map).ownCare, true);
  assert.equal(mapCareState(imported.data.assets.overrides.map).browserImported, true);
  assert.equal(mapCareState(imported.data.assets.overrides.map).protectedFromPipeline, true);
  assert.deepEqual(imported.data.assets.overrides.map.provenance, { provider: "iucn", acquisition: "browser-file", assurance: "user-declared",
    assessmentId: "202", canonicalUrl: upload.source, taxonId: "101" });
  assert.deepEqual(imported.data.generated, object.data.generated);
  assert.deepEqual(imported.data.assessmentBinding, object.data.assessmentBinding);
  assert.deepEqual(imported.data.assets.portraitMetadata, object.data.assets.portraitMetadata);
  for (const change of [{ source: upload.source.replace("/202/", "/155/") }, { originalName: "T101A155.jpg" }, { originalName: "T102A202.jpg" }]) {
    assert.throws(() => project(object, { ...upload, ...change }), denied("species_manual_map_assessment_changed"));
  }
});

test("direct JPEG import records URL provenance and cannot claim a browser file", () => {
  const object = fixture(), linked = { ...map, source: "https://maps.example/public/map.jpg", acquisition: "url" };
  const result = project(object, linked);
  assert.deepEqual(result.data.assets.overrides.map.provenance, { provider: "unspecified", acquisition: "url", assurance: "unverified" });
  assert.equal(result.data.assets.overrides.map.protectFromPipeline, true);
  assert.equal(result.data.assets.overrides.map.source, linked.source);
  for (const override of [{ careMode: "iucn-browser" }, { source: "file:///map.jpg" },
    { source: "https://test:password@maps.example/map.jpg" }, { reason: "abc" }, { acquisition: "browser-file" }]) {
    assert.throws(() => project(object, { ...linked, ...override }), denied("invalid_species_manual_media"));
  }
});

test("a protected IUCN suggestion is tied to the exact current assessment and keeps its protection", () => {
  const before = fixture(), source = "https://www.iucnredlist.org/api/v4/assessments/202/distribution_map/jpg";
  const proposed = { ...map, source, reason: PROTECTED_MAP_REVIEW_REASON, acquisition: "pipeline" };
  const guarded = project(before, proposed).data;
  assert.equal(guarded.assets.overrides.map.protectFromPipeline, true);
  assert.deepEqual(guarded.assets.overrides.map.provenance,
    { provider: "iucn", acquisition: "pipeline", assurance: "program-retrieved", assessmentId: "202", canonicalUrl: source });
  assert.deepEqual(guarded.assessmentBinding, before.data.assessmentBinding);
  assert.throws(() => project(before, { ...proposed, source: source.replace("/202/", "/155/") }), denied("species_manual_map_assessment_changed"));
  delete before.data.assets.overrides.map;
  assert.throws(() => project(before, proposed), denied("species_manual_map_assessment_changed"));
});

test("normal metadata is rebound for record 2 and gallery uses and human sections stay intact", () => {
  for (const media of [portrait, map]) {
    const role = media === portrait ? "portrait" : "map", source = fixture({ rich: true }), result = project(source, media);
    const binding = normalMediaBinding(result.data, { projectId, slot: media.slot });
    assert.deepEqual(result.data.editorial.normalAssets[role], binding.asset);
    assert.notEqual(binding.contentId, normalMediaBinding(source.data, { projectId, slot: media.slot }).contentId);
    assert.deepEqual({ ...result.data.editorial, normalAssets: { ...result.data.editorial.normalAssets, [role]: source.data.editorial.normalAssets[role] } }, source.data.editorial);
  }
  const source = fixture({ rich: true, usesPortrait: true }), old = structuredClone(source);
  assert.throws(() => project(source), denied("species_manual_media_gallery_review"));
  assert.deepEqual(source, old);
});

test("unchanged imported data can be compared without creating apparent changes and stale record bindings are denied", () => {
  const source = fixture(), prepared = project(source);
  assert.deepEqual(project({ ...source, data: prepared.data }).changes, []);
  assert.ok(project({ ...source, data: prepared.data }, { ...portrait, importedAt: "2026-11-15T12:01:00.000Z" }).changes.length > 0);
  assert.throws(() => project({ ...source, data: prepared.data }, portrait, undefined, prepared.sourceBindings), denied("species_enrichment_changed"));
});

test("foreign slots, extra details, getters, invalid timestamps and unbound file formats are rejected", () => {
  for (const change of [{ slot: "spectrogram.webp" }, { slot: "toString" }, { url: "https://example.org/new.webp" }, { reason: "unneeded" },
    { source: "bad\nsource" }, { importedAt: "2026-02-30T12:00:00.000Z" }]) {
    assert.throws(() => normalizeManualSpeciesAsset({ ...portrait, ...change }), denied("invalid_species_manual_media"));
  }
  assert.throws(() => normalizeManualSpeciesAsset({ ...map, originalName: "C:\\Private\\map.jpg" }), denied("invalid_species_manual_media"));
  const accessor = { ...portrait }; Object.defineProperty(accessor, "source", { get() { throw Error("getter executed"); } });
  assert.throws(() => normalizeManualSpeciesAsset(accessor), denied("invalid_species_manual_media"));
  const object = fixture(), valid = file("portrait.webp", "new bytes");
  for (const change of [{ url: "https://example.org/new.webp" }, { bytes: NORMAL_MEDIA_LIMITS.imageBytes + 1 }, { bytes: 0 }, { mimeType: "image/jpeg" }, { sha256: "bad" }]) {
    assert.throws(() => project(object, portrait, { ...valid, ...change }), denied("invalid_species_manual_media"));
  }
});

function soundCandidate(object, input = recording) {
  const credits = buildManualSpeciesSoundCredits(object.data, sound, input), text = manualSpeciesSoundCreditsText(credits);
  return { before: object.data, projectId, sourceBindings: speciesEnrichmentSourceBindings(object, projectId), manualAsset: sound, credits,
    files: { "sound.mp3": file("sound.mp3", "replacement mp3"), "spectrogram.webp": file("spectrogram.webp", "new spectrum"), "credits.json": file("credits.json", text) } };
}

test("sound replacement locks the exact credits and paired spectrogram to the new original and carries rejection history forward", () => {
  const object = fixture(), old = structuredClone(object), candidate = soundCandidate(object), result = projectManualSpeciesMedia(candidate);
  const { assets } = result.data;
  assert.equal(assets.files["sound.mp3"].id, "old-sound");
  assert.equal(assets.files["spectrogram.webp"].id, "striixtest:asset:spectrogram.webp");
  assert.equal(assets.files["credits.json"].id, "striixtest:asset:credits.json");
  assert.ok(Object.keys(candidate.files).every(name => !Object.hasOwn(assets.files[name], "url")));
  assert.equal(assets.overrides.sound.protectFromPipeline, true);
  assert.equal(assets.overrides.sound.isNc, true);
  assert.equal(assets.overrides.sound.sha256, assets.files["sound.mp3"].sha256);
  assert.equal(assets.overrides.sound.creditsSha256, assets.files["credits.json"].sha256);
  assert.deepEqual(assets.overrides.sound.rejectedSources, old.data.assets.overrides.sound.rejectedSources);
  assert.deepEqual(assets.overrides.spectrogram, { stale: false, soundSha256: assets.files["sound.mp3"].sha256,
    spectrogramSha256: assets.files["spectrogram.webp"].sha256, generatedAt: importedAt });
  assert.equal(assets.credits.german_name, "Testkauz");
  assert.equal(assets.credits.scientific_name, "Strix fixture");
  assert.equal(assets.credits.source, sound.source);
  assert.equal(assets.credits.notes, recording.notes);
  assert.deepEqual(assets.credits.retainedCredit, old.data.assets.credits.retainedCredit);
  assert.equal(assets.credits.rejectionKey, undefined);
  assert.deepEqual(result.data.generated, old.data.generated);
  assert.deepEqual(result.data.editorial, old.data.editorial);
  assert.deepEqual(object, old);
});

test("rich sound, spectrum and credits metadata update together while unrelated normal assets and human content are retained", () => {
  const object = fixture({ rich: true });
  const { data } = projectManualSpeciesMedia(soundCandidate(object));
  const expected = speciesNormalAssets(data, projectId);
  assert.deepEqual(data.editorial.normalAssets, expected);
  for (const role of ["sound", "spectrogram", "credits"]) assert.match(expected[role].attribution, /Eigenes Tonarchiv/);
  for (const slot of ["sound.mp3", "spectrogram.webp"]) assert.ok(normalMediaBinding(data, { projectId, slot }));
  assert.deepEqual({ ...data.editorial, normalAssets: object.data.editorial.normalAssets }, object.data.editorial);
});

test("manual sound projection refuses incomplete pairs, substituted credit bytes, unrelated fields and unsafe credit links", () => {
  const object = fixture(), candidate = soundCandidate(object);
  for (const filename of Object.keys(candidate.files)) {
    const changed = structuredClone(candidate); delete changed.files[filename];
    assert.throws(() => projectManualSpeciesMedia(changed), denied("invalid_species_manual_media"));
  }
  for (const replacement of [
    { files: { ...candidate.files, "credits.json": file("credits.json", "different credit bytes") } },
    { files: { ...candidate.files, "map.jpg": file("map.jpg", "unrelated") } },
    { credits: { ...candidate.credits, scientific_name: "Strix foreign" } },
    { credits: { ...candidate.credits, retainedCredit: { internalReference: "Replaced" } } },
    { credits: { ...candidate.credits, source: "Andere Aufnahme" } },
  ]) assert.throws(() => projectManualSpeciesMedia({ ...candidate, ...replacement }), denied("invalid_species_manual_media"));
  for (const url of ["https://example.org/private?token=foo", "https://username:password@example.org/", "http://example.org/", "https://127.0.0.1/"])
    assert.throws(() => soundCandidate(object, { ...recording, url }), denied("invalid_catalog"));
  assert.throws(() => soundCandidate(object, { ...recording, recordist: "" }), denied("invalid_species_manual_media"));
  assert.throws(() => normalizeManualSpeciesAsset({ ...sound, originalName: "Aufnahme.wav" }), denied("invalid_species_manual_media"));
});
