import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { validateSpeciesDataSchema, validateSpeciesListSchema } from "../../scripts/data-schema.mjs";
import { syncProjectStatus } from "../../scripts/project-status.mjs";
import { assertTestTempPath } from "../../scripts/test-temp.mjs";
import { normalizeTaxonomyFields } from "../../scripts/taxonomy-overrides.mjs";
import { validateRepositoryMedia } from "../../scripts/validate-media-assets.mjs";
import { createEditableFixture, createTestJpeg, createTestMp3, createTestWebp } from "../server-test-fixtures.mjs";
import { createSharedProjectClient } from "../shared-project/client.mjs";
import { createSharedProjectHttp } from "../shared-project/http.mjs";
import { digest, objectJson, transportJson } from "../shared-project/security.mjs";
import { fixture } from "../shared-project/test-fixtures.mjs";
import { buildSharedSpeciesPublicPreview } from "./shared-public-preview.mjs";
import { buildSharedSpeciesPublicTransfer, createSharedSpeciesPublicTransfer } from "./shared-public-transfer.mjs";
import { PUBLIC_SPECIES_ALIASES_FILE } from "./public-identity.mjs";

const selected = { speciesId: "pantheraleo", revision: "revision-one" };
const privateMarker = "unpublished-fixture-value";

function approvedSpecies() {
  const data = {
    type: "fn-species-record", schemaVersion: 1, id: selected.speciesId,
    input: { german: "Löwe", english: "Lion", genus: "Panthera", species: "leo", size: "2 m", weight: "200 kg", life_expectancy: 15,
      privateOriginal: privateMarker },
    generated: { URLSlug: selected.speciesId, Genus: "Panthera", Species: "leo", "Deutscher Name": "Voriger Anzeigename", "Gewicht": "190 kg",
      Kingdom: "Animalia", Phylum: "Chordata", Class: "Mammalia", Order: "Carnivora", Family: "Felidae", "Assessment ID": 10, "Taxon ID": "15",
      Status: "VU", Trend: "Abnehmend", Kategorie: "Gefährdet", "Populationgröße": "Unbekannt", "IUCN-Zuordnung": { raw: privateMarker } },
    taxonomyOverride: { notes: privateMarker }, assessmentBinding: { privateFile: privateMarker },
    assets: { assetName: "Loewe", files: { "map.jpg": { id: "private-map", bytes: 10, sha256: "a".repeat(64), mimeType: "image/jpeg" } },
      overrides: { map: { originalFileName: privateMarker } }, credits: { notes: privateMarker }, portraitMetadata: { prompt: privateMarker } },
    editorial: { websiteUrl: null, sections: [{ id: "draft", title: "Intern", text: privateMarker, intentionallyEmpty: false }],
      gallery: [], generalSectionId: null, embeddedGeneralText: null },
  };
  return { kind: "species", id: data.id, revision: selected.revision, approvedRevision: selected.revision,
    approval: "approved", localPending: false, localConflict: false, data };
}

test("public transfer preserves exact program-retrieved IUCN map provenance and keeps other source URLs private", async () => {
  const object = approvedSpecies(), image = createTestJpeg(640, 480), sha256 = digest(image);
  const source = "https://www.iucnredlist.org/api/v4/assessments/10/distribution_map/jpg";
  object.data.assets.credits = null;
  object.data.assets.files["map.jpg"] = { id: "private-map", bytes: image.length, mimeType: "image/jpeg", sha256 };
  const provenance = { provider: "iucn", acquisition: "pipeline", assurance: "program-retrieved", assessmentId: "10", canonicalUrl: source };
  const map = { manual: true, protectFromPipeline: true, careMode: "manual", sha256, source, provenance };
  object.data.assets.overrides.map = { ...map, originalFileName: privateMarker, reason: privateMarker };
  const build = () => buildSharedSpeciesPublicTransfer(object, selected, { projectId: "test-project",
    readMedia(binding) { assert.equal(binding.slot, "map.jpg"); return image; } });
  const transferred = await build();
  assert.deepEqual(JSON.parse(transferred.files.get("species-assets-overrides.json")).assets.Loewe.map, map);
  assert.deepEqual(JSON.parse(transferred.files.get("lastSavedAssessmentId.json")), {});
  for (const wrong of [
    { provenance: { ...provenance, assessmentId: "11" } }, { provenance: { ...provenance, provider: "unspecified" } },
    { provenance: { ...provenance, assurance: "unverified" } }, { provenance: { ...provenance, canonicalUrl: `${source}?other=true` } },
    { sha256: "f".repeat(64) }, { source: "https://maps.example/private.jpg" },
  ]) {
    object.data.assets.overrides.map = { ...map, ...wrong };
    await assert.rejects(build(), { code: "public_transfer_map" });
  }
  object.data.assets.overrides.map = { ...map, source: "https://maps.example/private.jpg", provenance: {
    provider: "unspecified", acquisition: "url", assurance: "unverified",
  } };
  assert.deepEqual(JSON.parse((await build()).files.get("species-assets-overrides.json")).assets.Loewe.map,
    { manual: true, protectFromPipeline: true, careMode: "manual", sha256 });
});

test("one selected approved art produces schema-valid legacy entries with only allowlisted values", () => {
  const input = approvedSpecies(), before = structuredClone(input);
  const preview = buildSharedSpeciesPublicPreview(input, selected);
  assert.deepEqual(input, before);
  assert.equal(preview.speciesId, selected.speciesId);
  assert.equal(preview.revision, selected.revision);
  assert.match(preview.sourceDataHash, /^[a-f0-9]{64}$/u);
  assert.deepEqual(preview.speciesListEntry, {
    german: "Löwe", english: "Lion", genus: "Panthera", species: "leo", size: "2 m", weight: "200 kg", life_expectancy: "15",
  });
  assert.deepEqual(preview.speciesDataEntry, {
    URLSlug: "pantheraleo", "Wissenschaftlicher Name": "Panthera leo", "Deutscher Name": "Löwe", "Englischer Name": "Lion", Gewicht: "200 kg",
    Größe: "2 m", Lebenserwartung: "15", Genus: "Panthera", Species: "leo", Kingdom: "Animalia", Phylum: "Chordata", Class: "Mammalia",
    Order: "Carnivora", Family: "Felidae", "Assessment ID": 10, "Taxon ID": "15", Kategorie: "Gefährdet", Status: "VU", Trend: "Abnehmend",
    "Populationgröße": "Unbekannt",
  });
  assert.deepEqual(validateSpeciesListSchema([preview.speciesListEntry]), []);
  assert.deepEqual(validateSpeciesDataSchema([preview.speciesDataEntry]), []);
  assert.doesNotMatch(JSON.stringify(preview), /private-map|unpublished-fixture-value|IUCN-Zuordnung|credits|editorial|approved/);
  input.data.assets.credits.notes = "different private note";
  const next = buildSharedSpeciesPublicPreview(input, selected);
  assert.deepEqual(next.speciesListEntry, preview.speciesListEntry);
  assert.deepEqual(next.speciesDataEntry, preview.speciesDataEntry);
  assert.notEqual(next.sourceDataHash, preview.sourceDataHash);
});

test("website transfer marks a verified recording and spectrogram pair as current in the public registry", async () => {
  const object = approvedSpecies();
  const credits = { recordist: "Test Author", source: "xeno-canto.org",
    url: "https://xeno-canto.org/1", license: "https://creativecommons.org/licenses/by/4.0/" };
  const media = {
    "map.jpg": [createTestJpeg(640, 480), "image/jpeg"],
    "sound.mp3": [createTestMp3(), "audio/mpeg"],
    "spectrogram.webp": [createTestWebp(), "image/webp"],
    "credits.json": [Buffer.from(JSON.stringify(credits)), "application/json"],
  };
  const assets = object.data.assets;
  assets.credits = credits;
  for (const [name, [bytes, mimeType]] of Object.entries(media)) {
    assets.files[name] = { id: name, sha256: digest(bytes), bytes: bytes.length, mimeType };
  }
  const pair = { soundSha256: assets.files["sound.mp3"].sha256, spectrogramSha256: assets.files["spectrogram.webp"].sha256 };
  assets.overrides.spectrogram = pair;
  const transfer = () => buildSharedSpeciesPublicTransfer(object, selected, { projectId: "test-project", readMedia: binding => media[binding.slot][0] });
  const result = await transfer();
  assert.deepEqual(JSON.parse(result.files.get("species-assets-overrides.json")).assets.Loewe.spectrogram, { stale: false, ...pair });
  assets.overrides.spectrogram = { ...pair, stale: true };
  await assert.rejects(transfer(), { code: "public_transfer_spectrogram" });
});

test("preview requires exact selection, current internal approval and a settled art revision", () => {
  assert.throws(() => buildSharedSpeciesPublicPreview(approvedSpecies()), { code: "public_preview_selection_required" });
  assert.throws(() => buildSharedSpeciesPublicPreview(approvedSpecies(), { ...selected, speciesId: "other-species" }), { code: "public_preview_revision_changed" });
  assert.throws(() => buildSharedSpeciesPublicPreview(approvedSpecies(), { ...selected, revision: "outdated-revision" }), { code: "public_preview_revision_changed" });
  for (const update of [{ approval: "draft" }, { approvedRevision: undefined }, { approvedRevision: "an-older-approval" }]) {
    assert.throws(() => buildSharedSpeciesPublicPreview({ ...approvedSpecies(), ...update }, selected), { code: "public_preview_approval_required" });
  }
  for (const update of [{ localPending: true }, { localConflict: true }, { localPending: undefined }]) {
    assert.throws(() => buildSharedSpeciesPublicPreview({ ...approvedSpecies(), ...update }, selected), { code: "public_preview_pending" });
  }
});

test("missing data and mismatched generated identity prevent a preview", () => {
  for (const update of [{ URLSlug: "different" }, { Genus: "Different" }, { Species: "different" }, null]) {
    const value = approvedSpecies();
    value.data.generated = update === null ? null : { ...value.data.generated, ...update };
    assert.throws(() => buildSharedSpeciesPublicPreview(value, selected), { code: "public_preview_generated_required" });
  }
  for (const [scope, key] of [["input", "english"], ["input", "size"], ["generated", "Status"], ["generated", "Assessment ID"]]) {
    const value = approvedSpecies();
    delete value.data[scope][key];
    assert.throws(() => buildSharedSpeciesPublicPreview(value, selected), { code: "public_preview_incomplete" });
  }
});

test("a reviewed scientific rename needs a separate public address migration", () => {
  const value = approvedSpecies();
  value.data.input.species = "renamed";
  Object.assign(value.data.generated, { URLSlug: "pantherarenamed", Species: "renamed" });
  assert.throws(() => buildSharedSpeciesPublicPreview(value, selected), { code: "public_species_address_migration_required" });
  const identityHistory = { id: selected.speciesId, revision: selected.revision, previous: [
    { slug: "pantheraleo", assetFolder: "Loewe", germanName: "Löwe", scientificName: "Panthera leo", websiteUrl: null },
  ] };
  assert.equal(buildSharedSpeciesPublicPreview(value, selected, { identityHistory }).speciesDataEntry.URLSlug, "pantherarenamed");
  assert.throws(() => buildSharedSpeciesPublicPreview(value, selected, { identityHistory: { ...identityHistory, revision: "old" } }),
    { code: "public_identity_history_changed" });
});

test("known private values and nonscalar payloads cannot pass through a public field", () => {
  for (const unsafe of ["D:\\Private\\Population.txt", "https://internal.invalid/?token=fixture", "reporter@example.invalid", "\\\\nas\\private",
    { otherwisePrivate: privateMarker }, "a".repeat(8001)]) {
    const value = approvedSpecies(); value.data.generated["Populationgröße"] = unsafe;
    assert.throws(() => buildSharedSpeciesPublicPreview(value, selected), { code: "public_preview_field_unsafe" });
  }
});

test("approved shared rename applies the exact repository migration after direct redirects and public target readback", async t => {
  const project = fixture(), repoRoot = await createEditableFixture(), pathAt = relative => path.join(repoRoot, relative);
  let http, client;
  t.after(async () => {
    await client?.close(); await http?.close(); project.cleanup();
    await rm(assertTestTempPath(repoRoot), { recursive: true, force: true });
  });
  const oldSlug = "turdusmerula", newSlug = "turduscorrecta";
  const oldUrl = `https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/${oldSlug}`;
  const newUrl = `https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/${newSlug}`;
  const readJson = async file => JSON.parse(await readFile(pathAt(file), "utf8"));
  const saveJson = (file, value) => writeFile(pathAt(file), `${JSON.stringify(value)}\n`);
  const [input] = await readJson("species_list.json"), [generated] = await readJson("speciesData.json");
  const oldAsset = name => pathAt(`species-assets/Amsel/${name}`);
  const targetAsset = name => pathAt(`species-assets/Waldamsel/${name}`);
  const bytes = { "map.jpg": createTestJpeg(6, 4), "portrait.webp": createTestWebp(7) };
  for (const name of ["sound.mp3", "credits.json", "spectrogram.webp"]) await rm(oldAsset(name));
  for (const [name, value] of Object.entries(bytes)) await writeFile(oldAsset(name), value);
  await saveJson("species-assets-overrides.json", { version: 1, assets: { Amsel: {
    map: { manual: true, protectFromPipeline: true, germanName: "Amsel", reason: "Historische Begründung" },
  } } });
  await saveJson("lastSavedAssessmentId.json", {});
  const fields = normalizeTaxonomyFields(generated);
  await saveJson("species-taxonomy-overrides.json", { version: 1, species: { [oldSlug]: {
    fields, automaticFields: fields, reason: "Geprüfte Zuordnung", updatedAt: "2026-11-01T00:00:00.000Z",
  } } });
  await writeFile(pathAt("docs/manual-map-overrides.md"),
    "| Amsel | Amsel | `species-assets/Amsel/map.jpg` | Historische Begründung |\n");

  const { store, a } = await project.initialized();
  const files = Object.fromEntries(Object.entries(bytes).map(([name, value]) => [name,
    { id: name, bytes: value.length, sha256: digest(value), mimeType: name.endsWith(".jpg") ? "image/jpeg" : "image/webp" }]));
  const data = { type: "fn-species-record", schemaVersion: 1, id: oldSlug, input, generated,
    taxonomyOverride: null, assessmentBinding: 1,
    assets: { assetName: "Amsel", files, overrides: { map: { manual: true } }, credits: null, portraitMetadata: { type: "Foto" } },
    editorial: { websiteUrl: oldUrl, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  const initial = store.createObject(a.token, { kind: "species", id: oldSlug, data });
  const preview = store.speciesRename.preview(a.token, oldSlug, { expectedRevision: initial.revision, values: {
    germanName: "Waldamsel", englishName: input.english, scientificName: "Turdus correcta", scientificNameUnlocked: true,
    size: input.size, weight: input.weight, lifeExpectancy: input.life_expectancy,
  } });
  const renamed = store.speciesRename.apply(a.token, oldSlug, { confirmation: preview.confirmation }).object;
  assert.throws(() => store.speciesRename.publicLineage(a.token, oldSlug), { code: "public_preview_approval_required" });
  http = createSharedProjectHttp({ store });
  const address = await http.listen();
  client = createSharedProjectClient({ filename: path.join(project.root, "rename-transfer-client.sqlite"),
    localStorageConfirmed: true, allowLoopbackHttp: true });
  await client.connect({ baseUrl: address.url, username: a.user.username, password: project.password });
  const binding = { baseUrl: address.url, projectId: a.projectId, userId: a.user.id, role: "admin" };
  for (const [slot, buffer] of Object.entries(bytes)) await client.normalMedia.upload({
    speciesId: oldSlug, slot, expectedRevision: renamed.revision, expectedDataHash: digest(objectJson(renamed.data)), requiredBinding: binding, buffer,
  });
  store.approveObject(a.token, "species", oldSlug, { expectedRevision: renamed.revision });
  assert.deepEqual(await client.readSpeciesPublicLineage(oldSlug, { requiredBinding: binding }), {
    id: oldSlug, revision: renamed.revision, previous: [
      { slug: oldSlug, assetFolder: "Amsel", germanName: "Amsel", scientificName: "Turdus merula", websiteUrl: oldUrl },
    ],
  });
  let redirectStatus = 302, targetStatus = 200, canonicalOverride;
  const redirects = new Map([[oldUrl, newUrl]]);
  const bridge = createSharedSpeciesPublicTransfer({
    repoRoot, storageRoot: pathAt("private"),
    withClient: async operation => operation(client, { status: await client.status(), permissions: { canApprove: true } }),
    fetchImpl: async (address, options) => {
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "manual");
      if (redirects.has(address)) return new Response(null, { status: redirectStatus, headers: { Location: redirects.get(address) } });
      assert.ok([...redirects.values()].includes(address));
      assert.equal(options.cache, "no-store");
      const html = `<html><head><title>Artseite</title><link rel="canonical" href="${canonicalOverride || address}"></head><body>
        <main><section data-section-id="art"><div class="sqs-block sqs-block-html" id="text"><h2>Aussehen</h2><p>Arttext.</p></div></section></main>
        </body></html>`;
      return new Response(html, { status: targetStatus, headers: { "Content-Type": "text/html; charset=utf-8" } });
    },
  });
  const selection = { sourceScope: digest(transportJson([address.url, a.projectId, a.user.id])), expectedRevision: renamed.revision };
  await mkdir(path.dirname(targetAsset("map.jpg")));
  await writeFile(targetAsset("unrelated.jpg"), "Fremde Datei");
  await assert.rejects(bridge.prepare(oldSlug, selection), { code: "website_repository_media_collision" });
  await rm(targetAsset("unrelated.jpg"));
  await writeFile(oldAsset("sound.mp3"), "Vorher veröffentlichte Aufnahme fehlt im Projekt");
  await assert.rejects(bridge.prepare(oldSlug, selection), { code: "website_repository_media_missing" });
  await rm(oldAsset("sound.mp3"));
  const unavailable = await bridge.prepare(oldSlug, selection);
  assert.deepEqual(unavailable.repository.transition, { previousSlug: oldSlug, previousAssetFolder: "Amsel", slug: newSlug, assetFolder: "Waldamsel",
    previousUrl: oldUrl, url: newUrl, catalogUrl: oldUrl, catalogId: oldSlug, redirectVerified: false });
  assert.equal(unavailable.repository.token, undefined);
  assert.equal((await readJson("speciesData.json"))[0].URLSlug, oldSlug);
  await assert.rejects(readFile(targetAsset("map.jpg")), { code: "ENOENT" });
  redirectStatus = 301;
  targetStatus = 404;
  const missingTarget = await bridge.prepare(oldSlug, selection);
  assert.equal(missingTarget.repository.transition.redirectVerified, false);
  assert.equal(missingTarget.repository.token, undefined);
  targetStatus = 200;
  canonicalOverride = oldUrl;
  const wrongCanonical = await bridge.prepare(oldSlug, selection);
  assert.equal(wrongCanonical.repository.transition.redirectVerified, false);
  assert.equal(wrongCanonical.repository.token, undefined);
  assert.equal((await readJson("speciesData.json"))[0].URLSlug, oldSlug);
  canonicalOverride = undefined;
  const available = await bridge.prepare(oldSlug, selection);
  assert.equal(available.repository.transition.redirectVerified, true);
  assert.equal(available.repository.operation, "rename");
  assert.ok(available.repository.files.includes("docs/project-status.md"));
  await assert.rejects(readFile(pathAt("docs/project-status.md")), { code: "ENOENT" });
  redirectStatus = 302;
  await assert.rejects(bridge.apply(oldSlug, { token: available.repository.token }), { code: "public_species_redirect_changed" });
  redirectStatus = 308;
  targetStatus = 404;
  await assert.rejects(bridge.apply(oldSlug, { token: available.repository.token }), { code: "public_species_redirect_changed" });
  targetStatus = 200;
  await writeFile(oldAsset("map.jpg"), "Lokal parallel geändert");
  await assert.rejects(bridge.apply(oldSlug, { token: available.repository.token }), { code: "website_repository_changed" });
  await writeFile(oldAsset("map.jpg"), bytes["map.jpg"]);
  const restored = await bridge.prepare(oldSlug, selection);
  const changed = await bridge.apply(oldSlug, { token: restored.repository.token });
  assert.equal(changed.sha256, restored.repository.sha256);
  assert.ok(changed.files.includes("docs/project-status.md"));
  assert.equal((await syncProjectStatus({ repoRoot, check: true })).status.counts.active, 1);
  assert.equal((await readJson("speciesData.json"))[0].URLSlug, newSlug);
  assert.equal((await readJson("species_list.json"))[0].species, "correcta");
  const care = (await readJson("species-assets-overrides.json")).assets;
  assert.deepEqual(Object.keys(care), ["Waldamsel"]);
  assert.equal(care.Waldamsel.map.reason, "Historische Begründung");
  assert.equal(care.Waldamsel.map.germanName, "Waldamsel");
  assert.deepEqual(Object.keys((await readJson("species-taxonomy-overrides.json")).species), [newSlug]);
  assert.match(await readFile(pathAt("docs/manual-map-overrides.md"), "utf8"), /species-assets\/Waldamsel\/map\.jpg/u);
  for (const [name, value] of Object.entries(bytes)) {
    assert.deepEqual(await readFile(oldAsset(name)), value);
    assert.deepEqual(await readFile(targetAsset(name)), value);
  }
  assert.deepEqual(await readJson(PUBLIC_SPECIES_ALIASES_FILE), {
    version: 1, species: { [oldSlug]: { slug: newSlug, aliases: [], url: newUrl, catalogUrl: oldUrl } },
    media: { Amsel: { folder: "Waldamsel", files: Object.fromEntries(Object.entries(bytes).map(([slot, value]) =>
      [slot, { bytes: value.length, sha256: digest(value) }])) } },
  });
  const audit = await validateRepositoryMedia(repoRoot);
  assert.equal(audit.ok, true, audit.errors.join(" · "));
  await writeFile(oldAsset("map.jpg"), Buffer.alloc(bytes["map.jpg"].length));
  assert.match((await validateRepositoryMedia(repoRoot)).errors.join(" · "), /Frühere Artdatei stimmt nicht/u);
  await writeFile(oldAsset("map.jpg"), bytes["map.jpg"]);
  assert.equal((await bridge.prepare(oldSlug, selection)).repository.operation, "unchanged");

  const returning = store.speciesRename.preview(a.token, oldSlug, { expectedRevision: renamed.revision, values: {
    germanName: "Amsel", englishName: input.english, scientificName: "Turdus merula", scientificNameUnlocked: true,
    size: input.size, weight: input.weight, lifeExpectancy: input.life_expectancy,
  } });
  const restoredArt = store.speciesRename.apply(a.token, oldSlug, { confirmation: returning.confirmation }).object;
  store.approveObject(a.token, "species", oldSlug, { expectedRevision: restoredArt.revision });
  redirects.delete(oldUrl);
  redirects.set(newUrl, oldUrl);
  const returnSelection = { ...selection, expectedRevision: restoredArt.revision };
  const planBack = await bridge.prepare(oldSlug, returnSelection);
  assert.equal(planBack.repository.transition.redirectVerified, true);
  await bridge.apply(oldSlug, { token: planBack.repository.token });
  const aliasesBack = await readJson(PUBLIC_SPECIES_ALIASES_FILE);
  assert.deepEqual(aliasesBack.species[oldSlug], { slug: oldSlug, aliases: [newSlug], url: oldUrl, catalogUrl: oldUrl });
  assert.deepEqual(Object.keys(aliasesBack.media), ["Waldamsel"]);
  assert.equal(aliasesBack.media.Waldamsel.folder, "Amsel");
  assert.equal((await validateRepositoryMedia(repoRoot)).ok, true);
});
