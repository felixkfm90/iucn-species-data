import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { fixture, species as publicSpecies } from "./test-fixtures.mjs";
import { createSharedProjectHttp } from "./http.mjs";
import { createExplorerSharedProjectService } from "./explorer-service.mjs";
import { createInitialProjectImport } from "./initial-import.mjs";
import { createSharedProjectClient } from "./client.mjs";
import { createLocalNormalMediaReader } from "./local-normal-media.mjs";
import { normalMediaBinding } from "./normal-media.mjs";
import { speciesNormalAssetMetadata } from "./species-editorial.mjs";
import { projectSpeciesEnrichment } from "./species-enrichment.mjs";
import { ProjectError } from "./errors.mjs";
import { createTestJpeg, createTestWebp } from "../server-test-fixtures.mjs";
import { writeManagedAssetBackup } from "../asset-backups.mjs";
import { resolveFfmpegPath } from "../../scripts/spectrogram-renderer.mjs";
import { validateImageDecode } from "../../scripts/image-validation.mjs";
import { buildCatalog } from "./catalog.mjs";
import { createWorkingImportSource } from "../species-content/working-import-source.mjs";
import { createLocalWorkingImportSource } from "../species-content/local-working-source.mjs";
import { objectJson } from "./security.mjs";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const denied = (code) => (error) => error.code === code;
async function scoped(fn, { realMedia = false, localOriginals = false, fullImageDecode = false, ...serviceOptions } = {}) {
  const f = fixture(), controllers = []; let remote, service;
  try {
    const imageDecode = fullImageDecode ? validateImageDecode : async () => ({ width: 8, height: 8 });
    const realPortrait = realMedia ? createTestWebp() : null;
    const initialized = await f.initialized(realMedia ? { imageDecode } : {}), assetsRoot = path.join(f.root, "species-assets");
    const input = ["Strix", "Bubo"].map((genus, index) => ({ german: `Testkauz ${index + 1}`, english: `Fixture owl ${index + 1}`, genus,
      species: "fixture", size: "20 cm", weight: "400 g", life_expectancy: "10 Jahre", originalPrivate: { keep: index } }));
    const ids = ["first-owl", "second-owl"];
    const source = { speciesList: input, speciesData: input.map((entry, index) => ({ URLSlug: ids[index], Genus: entry.genus, Species: entry.species,
      "Wissenschaftlicher Name": `${entry.genus} ${entry.species}`, Status: "LC", sourceOnly: "preserve" })),
      catalog: buildCatalog({ revision: "isolated-working-fixture", species: input.map((entry, index) => ({ ...publicSpecies(ids[index]),
        scientificName: `${entry.genus} ${entry.species}`, commonName: entry.german })) }),
      assetOverrides: { version: 1, assets: {} }, taxonomyOverrides: { version: 1, species: {} }, assessmentBindings: {},
      bindings: ids.map((id, index) => ({ id, assetName: localOriginals ? input[index].german : `Testkauz${index + 1}`,
        generalSectionId: null, embeddedGeneralText: null })) };
    for (const binding of source.bindings) {
      await fs.mkdir(path.join(assetsRoot, binding.assetName), { recursive: true });
      if (realMedia) {
        await fs.writeFile(path.join(assetsRoot, binding.assetName, "portrait.webp"), realPortrait);
        await fs.writeFile(path.join(assetsRoot, binding.assetName, "portrait.json"), JSON.stringify({ source: "Synthetic own portrait" }));
      } else await fs.writeFile(path.join(assetsRoot, binding.assetName, "map.jpg"), `Synthetic map ${binding.id}`);
    }
    if (localOriginals) {
      const generated = source.speciesData.map((entry, index) => ({ ...entry, "Deutscher Name": source.speciesList[index].german }));
      const files = { "species_list.json": source.speciesList, "speciesData.json": generated, "lastSavedAssessmentId.json": source.assessmentBindings,
        "species-assets-overrides.json": source.assetOverrides, "species-taxonomy-overrides.json": source.taxonomyOverrides };
      await Promise.all(Object.entries(files).map(([name, value]) => fs.writeFile(path.join(f.root, name), JSON.stringify(value))));
    }
    remote = createSharedProjectHttp({ store: initialized.store }); const address = await remote.listen();
    const reads = [], reader = realMedia ? createLocalNormalMediaReader({ repoRoot: f.root }) : null;
    service = createExplorerSharedProjectService({ filename: path.join(f.root, "client.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true,
      ...(localOriginals ? { repoRoot: f.root } : {}),
      ...(realMedia ? { imageDecode, normalMediaReader: { async read(record, options) { reads.push(record.id); return reader.read(record, options); } } } : {}), ...serviceOptions });
    await service.connect({ baseUrl: address.url, username: initialized.a.user.username, password: f.password });
    const adapter = createWorkingImportSource({ assetsRoot, readSources: async () => structuredClone(source) });
    const filename = path.join(f.root, "initial-import.sqlite");
    function controller(options = {}) {
      const value = createInitialProjectImport({ service, filename, localStorageConfirmed: true, sourceAdapter: adapter, ...options });
      controllers.push(value); return value;
    }
    await fn({ f, ...initialized, service, address, assetsRoot, source, adapter, filename, controller, reads, imageDecode, realPortrait });
  } finally {
    for (const value of controllers) await value.close();
    await service?.close(); await remote?.close(); f.cleanup();
  }
}

async function mediaResult(controller) {
  for (let attempts = 0; attempts < 600; attempts++) {
    const status = controller.status();
    if (!status.busy) return status.plan.media.run;
    await delay(10);
  }
  assert.fail("Die lokale Bereitstellung hat noch keinen Endzustand gemeldet.");
}

test("Bestandsvergleich liest neuen Serverstand, meldet Abweichungen und bewahrt Importjournal und beide Arbeitsstände", () => scoped(async ({
  controller, adapter, source, store, a, assetsRoot,
}) => {
  const importer = controller({ sourceAdapter: { ...adapter, readForComparison: () => adapter.read() } });
  const plan = await importer.prepare();
  await importer.apply({ planId: plan.planId, confirmed: true });
  const same = await importer.compare();
  assert.deepEqual(same, { counts: { local: 2, project: 2, same: 2, localOnly: 0, projectOnly: 0, different: 0, identity: 0, catalogOnly: 0 }, differences: [] });
  const first = store.getObject(a.token, "species", "first-owl"), next = structuredClone(first.data);
  next.input.english = "Private parallel edit";
  store.submitChange(a.token, { changeId: "comparison-parallel-edit", kind: "species", id: first.id, baseRevision: first.revision, data: next });
  source.speciesData[1].Status = "EN";
  const changedPath = path.join(assetsRoot, source.bindings[1].assetName, "map.jpg");
  await fs.writeFile(changedPath, "Changed local map");
  const before = importer.receipts(plan.planId), observed = store.listObjects(a.token), report = await importer.compare();
  assert.equal(report.counts.different, 2);
  assert.deepEqual(report.differences, [
    { id: "first-owl", name: "Testkauz 1", category: "different", fields: ["input"], inputKeys: ["english"] },
    { id: "second-owl", name: "Testkauz 2", category: "different", fields: ["generated", "media"] },
  ]);
  assert.deepEqual(importer.receipts(plan.planId), before);
  assert.deepEqual(store.listObjects(a.token), observed);
  assert.equal(await fs.readFile(changedPath, "utf8"), "Changed local map");
  assert.doesNotMatch(JSON.stringify(report), /Private parallel edit|sourceOnly|Changed local map/);
}));

test("Bestandsvergleich verwirft Ergebnisse bei Wechsel der Projektanmeldung während der lokalen Vorbereitung", () => scoped(async ({
  controller, adapter, service, address, b, f,
}) => {
  const importer = controller({ sourceAdapter: { ...adapter, readForComparison: async () => {
    await service.connect({ baseUrl: address.url, username: b.user.username, password: f.password });
    return adapter.read();
  } } });
  await assert.rejects(importer.compare(), denied("comparison_project_changed"));
  assert.equal(importer.status().plan, null);
}));

test("Der lesende Bestandsvergleich zeigt wartende Projektarbeit und verwendet nur die bestätigte Serverfassung", () => scoped(async ({
  controller, adapter, source, service, store, a, b, address, f,
}) => {
  const importer = controller({ sourceAdapter: { ...adapter, readForComparison: () => adapter.read(),
    readSpeciesForAdoption: async id => ({ record: (await adapter.read()).species.find(record => record.id === id) }) },
    readTransitionStatus: async () => ({ creation: { state: "checked", open: 1 } }) });
  const plan = await importer.prepare();
  await importer.apply({ planId: plan.planId, confirmed: true });
  const id = "first-owl", onDevice = await service.get("species", id), published = store.getObject(a.token, "species", id);
  const waiting = structuredClone(onDevice.data);
  waiting.input.weight = "480 g";
  await service.editExisting("species", id, { expectedEditRevision: onDevice.editRevision, data: waiting });
  source.speciesList[0].english = "Local English name";

  const first = await importer.compare();
  assert.deepEqual(first.projectWork, { queued: 1, conflicts: 0 });
  assert.deepEqual(first.transitionWork, { creation: { state: "checked", open: 1 } });
  assert.deepEqual(first.differences, [{ id, name: "Testkauz 1", category: "different", fields: ["input"], inputKeys: ["english"] }]);
  await assert.rejects(importer.comparePreview({ id, localId: id, revision: published.revision, selected: ["englishName"] }),
    denied("comparison_pending_work"));
  assert.equal((await service.get("species", id)).data.input.weight, "480 g");
  assert.equal(store.getObject(a.token, "species", id).data.input.weight, "400 g");

  const other = structuredClone(published.data);
  other.input.weight = "430 g";
  const changed = store.submitChange(b.token, { changeId: "comparison-conflict-fixture", kind: "species", id, baseRevision: published.revision, data: other }).object;
  await service.sync();
  const conflicted = await importer.compare();
  assert.deepEqual(conflicted.projectWork, { queued: 1, conflicts: 1 });
  assert.deepEqual(conflicted.differences[0].inputKeys, ["english", "weight"]);
  assert.equal(conflicted.differences[0].manualReview, undefined);
  assert.equal((await service.get("species", id)).data.input.weight, "480 g");
  assert.equal(store.getObject(a.token, "species", id).data.input.weight, "430 g");

  const [conflict] = store.listConflicts(b.token);
  const resolved = store.resolveConflict(b.token, conflict.id, { expectedRevision: changed.revision, strategy: "current" }).object;
  const archive = store.speciesLifecycle.preview(b.token, id, { action: "archive", expectedRevision: resolved.revision });
  store.speciesLifecycle.apply(b.token, id, { confirmation: archive.confirmation });
  for (const result of [await importer.compare(), await importer.compare()]) {
    assert.equal(result.counts.localOnly, 1);
    assert.strictEqual(result.differences[0].newDraftReview, undefined);
    assert.deepEqual(result.projectWork, { queued: 1, conflicts: 1 });
  }
  await service.connect({ baseUrl: address.url, username: b.user.username, password: f.password });
  const secondAccount = await importer.compare();
  assert.equal(secondAccount.otherProjectQueued, 1);
  assert.equal(secondAccount.projectWork, undefined);
}));

test("Eine unvollständige lokale Art zeigt separat geprüfte Arbeitsstände ohne Vergleichsergebnis", () => scoped(async ({
  controller, adapter, source, assetsRoot,
}) => {
  let unreadable = false;
  const comparisonSource = createWorkingImportSource({ assetsRoot, readSources: async () => {
    if (unreadable) throw new Error("Fixture: lokale Quellen nicht lesbar");
    return structuredClone(source);
  } });
  const importer = controller({ sourceAdapter: { ...adapter, readForComparison: () => comparisonSource.read() },
    readTransitionStatus: async () => ({ creation: { state: "checked", open: 1 } }) });
  source.speciesData.pop();
  const expected = { localComparisonIncomplete: true, transitionWork: { creation: { state: "checked", open: 1 } } };
  assert.deepEqual(await importer.compare(), expected);
  unreadable = true;
  assert.deepEqual(await importer.compare(), expected);
  assert.equal(importer.status().plan, null);
}));

test("Der Bestandsvergleich gibt nach einem Anmeldewechsel während der Arbeitsprüfung keine lokalen Angaben zurück", () => scoped(async ({
  controller, adapter, service, address, f, b,
}) => {
  const importer = controller({ sourceAdapter: { ...adapter, readForComparison: () => adapter.read() },
    readTransitionStatus: async () => {
      await service.connect({ baseUrl: address.url, username: b.user.username, password: f.password });
      return { localCaptions: { state: "checked", drafts: 2, approved: 1 } };
    } });
  await assert.rejects(importer.compare(), denied("comparison_project_changed"));
}));

test("der Bestandsvergleich übernimmt nur ausdrücklich ausgewählte manuelle Werte in eine neue Arbeitsfassung", () => scoped(async ({
  controller, adapter, source, service, store, a,
}) => {
  const importer = controller({ sourceAdapter: { ...adapter, readForComparison: () => adapter.read(),
    readSpeciesForAdoption: async id => ({ record: (await adapter.read()).species.find(record => record.id === id) }) } });
  const plan = await importer.prepare();
  await importer.apply({ planId: plan.planId, confirmed: true });
  const id = "first-owl", first = store.getObject(a.token, "species", id);
  source.speciesList[0].english = "Local English name";
  source.speciesList[0].weight = "450 g";
  const { differences } = await importer.compare();
  assert.deepEqual(differences[0].manualReview, { revision: first.revision, fields: [
    { key: "englishName", label: "Englischer Name", local: "Local English name", shared: "Fixture owl 1" },
    { key: "weight", label: "Gewicht", local: "450 g", shared: "400 g" },
  ] });
  const selection = { id, localId: id, revision: first.revision, selected: ["weight"] };
  await assert.rejects(importer.comparePreview({ ...selection, selected: ["germanName"] }), denied("comparison_manual_selection"));
  let preview = await importer.comparePreview(selection);
  assert.deepEqual(preview.changes, [{ key: "weight", field: "Gewicht", before: "400 g", after: "450 g" }]);
  await assert.rejects(importer.compareStage({ confirmation: preview.confirmation, confirmed: false }), denied("comparison_manual_review_required"));
  assert.equal((await service.snapshot()).queuedChanges, 0);

  source.speciesList[0].weight = "500 g";
  await assert.rejects(importer.compareStage({ confirmation: preview.confirmation, confirmed: true }), denied("comparison_manual_values_changed"));
  assert.equal((await service.snapshot()).queuedChanges, 0);
  preview = await importer.comparePreview(selection);
  const newer = structuredClone(first.data);
  newer.input.english = "Parallel English name";
  const accepted = store.submitChange(a.token, { changeId: "comparison-parallel-update", kind: "species", id, baseRevision: first.revision, data: newer });
  await assert.rejects(importer.compareStage({ confirmation: preview.confirmation, confirmed: true }), denied("comparison_species_changed"));
  assert.equal((await service.snapshot()).queuedChanges, 0);

  const serverHead = store.getObject(a.token, "species", id);
  assert.notEqual(serverHead.revision, first.revision);
  assert.equal(accepted.status, "applied");
  preview = await importer.comparePreview({ ...selection, revision: serverHead.revision });
  assert.deepEqual(await importer.compareStage({ confirmation: preview.confirmation, confirmed: true }), { queued: true, externalPublication: "not-performed" });
  assert.equal((await service.snapshot()).queuedChanges, 1);
  assert.equal(store.getObject(a.token, "species", id).data.input.weight, "400 g");
  await service.sync();
  const after = store.getObject(a.token, "species", id);
  assert.equal(after.data.input.weight, "500 g");
  assert.equal(after.data.input.english, "Parallel English name");
  assert.deepEqual(after.data.editorial, first.data.editorial);
  assert.deepEqual(after.data.assets, first.data.assets);
  assert.equal(after.approvedRevision, first.approvedRevision);
}));

test("der Bestandsvergleich ergänzt ein fehlendes Artporträt mit exakten Originalbytes ohne andere Dateien oder Fachdaten zu ersetzen", () => scoped(async ({
  controller, adapter, store, f, a, service, realPortrait,
}) => {
  const repoRoot = f.root, working = createLocalWorkingImportSource({ repoRoot });
  const importer = controller({ sourceAdapter: working });
  const [record] = (await adapter.read()).species;
  const { id } = record;
  delete record.assets.files["portrait.webp"];
  delete record.assets.files["portrait.json"];
  record.assets.portraitMetadata = null;
  record.generated.Status = "VU";
  record.assets.files["map.jpg"] = { id: `${id}:asset:map.jpg`, bytes: 420, mimeType: "image/jpeg", sha256: "a".repeat(64) };
  const start = store.createObject(a.token, { kind: "species", id, data: record });
  const result = await importer.compare();
  const media = result.differences.find(row => row.id === id)?.mediaReview;
  assert.equal(media.revision, start.revision);
  assert.deepEqual(media.groups.map(({ key }) => key), ["portrait"]);
  const selection = { id, localId: id, revision: start.revision, mediaGroup: "portrait" };
  await assert.rejects(importer.comparePreview({ ...selection, mediaGroup: "map" }), denied("comparison_manual_review_unavailable"));
  const enrichment = service.speciesEnrichment, localPortrait = path.join(repoRoot, "species-assets", record.assets.assetName, "portrait.webp");
  service.speciesEnrichment = { ...enrichment, async prepareLocal(...args) {
    await fs.writeFile(localPortrait, createTestWebp(75));
    try { return await enrichment.prepareLocal(...args); }
    finally { await fs.writeFile(localPortrait, realPortrait); }
  } };
  await assert.rejects(importer.comparePreview(selection), denied("local_species_adoption_changed"));
  assert.equal((await service.snapshot()).queuedChanges, 0);
  const edit = await service.speciesEditor.get(id);
  assert.equal((await enrichment.status(id, { sourceScope: edit.sourceScope })).candidate, null);
  service.speciesEnrichment = enrichment;
  const preview = await importer.comparePreview(selection);
  assert.equal(preview.media.label, "Artporträt");
  assert.equal((await service.snapshot()).queuedChanges, 0);
  assert.deepEqual(await importer.compareStage({ confirmation: preview.confirmation, confirmed: true }), { queued: true, externalPublication: "not-performed" });
  assert.equal((await service.snapshot()).queuedChanges, 1);
  await service.sync();
  const actual = store.getObject(a.token, "species", id);
  assert.equal(actual.data.generated.Status, "VU", "local LC must not overwrite the shared status");
  assert.deepEqual(actual.data.assets.files["map.jpg"], record.assets.files["map.jpg"]);
  assert.equal(actual.data.assets.files["portrait.webp"].sha256, sha(realPortrait));
  assert.deepEqual(actual.data.assets.portraitMetadata, { source: "Synthetic own portrait" });
  assert.notEqual(actual.revision, start.revision);
  assert.equal(actual.approvedRevision, start.approvedRevision);
  assert.doesNotMatch(JSON.stringify(await importer.compare()), /"groups":\[\{"key":"portrait"/);
}, { realMedia: true, localOriginals: true }));

test("ein vorhandenes lokales Porträt wird nur einzeln und mit gesicherter Projektdatei ausgetauscht", () => scoped(async ({
  controller, adapter, store, f, a, service, realPortrait,
}) => {
  const sourceAdapter = createLocalWorkingImportSource({ repoRoot: f.root });
  const importer = controller({ sourceAdapter });
  const [record] = (await adapter.read()).species;
  const { id } = record, older = createTestWebp(92), priorMetadata = Buffer.from(JSON.stringify({ source: "Shared original" }));
  record.assets.files["portrait.webp"] = { ...record.assets.files["portrait.webp"], bytes: older.length, sha256: sha(older) };
  record.assets.files["portrait.json"] = { ...record.assets.files["portrait.json"], bytes: priorMetadata.length, sha256: sha(priorMetadata) };
  record.assets.portraitMetadata = JSON.parse(priorMetadata);
  record.assets.overrides.portrait = { manual: true, protectFromPipeline: true };
  record.generated.Status = "VU";
  const start = store.createObject(a.token, { kind: "species", id, data: record });
  const groups = (await importer.compare()).differences.find(row => row.id === id).mediaReview.groups;
  assert.deepEqual(groups.map(({ key, replacesExisting }) => [key, replacesExisting]), [["portrait", true]]);
  const selection = { id, localId: id, revision: start.revision, mediaGroup: "portrait" };
  await assert.rejects(importer.comparePreview(selection), denied("comparison_manual_review_unavailable"));
  const preview = await importer.comparePreview({ ...selection, replaceExisting: true });
  assert.equal(preview.media.replacesExisting, true);
  const stage = { confirmation: preview.confirmation, confirmed: true };
  assert.equal((await service.snapshot()).queuedChanges, 0);
  await assert.rejects(importer.compareStage(stage), denied("species_enrichment_original_missing"));
  assert.equal((await service.snapshot()).queuedChanges, 0);
  const expectedBinding = { projectId: a.projectId, userId: a.user.id, role: a.user.role };
  const local = await sourceAdapter.readSpeciesForAdoption(id), newPhoto = local.record.assets.files["portrait.webp"];
  const sourceResult = { generated: null, assessmentBinding: null, credits: null,
    files: { "portrait.webp": { sha256: newPhoto.sha256, bytes: newPhoto.bytes, mimeType: newPhoto.mimeType } },
    localAdoption: { assetName: record.assets.assetName, scientificName: `${record.input.genus} ${record.input.species}`,
      sourceHash: sha(objectJson(local.record)), assessmentBinding: null, overrides: {}, replaceMediaGroup: "portrait",
      portraitDetails: { text: local.metadata["portrait.json"], sha256: local.record.assets.files["portrait.json"].sha256,
        bytes: local.record.assets.files["portrait.json"].bytes } } };
  const projection = projectSpeciesEnrichment({ speciesObject: start, projectId: a.projectId, result: sourceResult });
  assert.throws(() => store.submitChange(a.token, { changeId: "unbacked-single-portrait", kind: "species", id, baseRevision: start.revision,
    enrichment: { schemaVersion: 1, actor: { ...expectedBinding, userVersion: a.user.version }, sourceBindings: projection.sourceBindings,
      result: sourceResult, targetDataHash: sha(objectJson(projection.data)) } }), denied("species_media_backup_unavailable"));
  assert.deepEqual(store.getObject(a.token, "species", id), start);
  const oldImage = store.declareNormalMedia(a.token, { speciesId: id, slot: "portrait.webp", expectedRevision: start.revision,
    asset: speciesNormalAssetMetadata(start.data, a.projectId, "portrait"), expectedBinding });
  await store.putNormalMedia(a.token, oldImage.contentId, older, { expectedBinding, mimeType: "image/webp" });
  assert.equal((await importer.compareStage(stage)).queued, true);
  await service.sync();
  const after = store.getObject(a.token, "species", id);
  assert.deepEqual(after.data.input, start.data.input);
  assert.deepEqual(after.data.generated, start.data.generated);
  assert.deepEqual(after.data.editorial, start.data.editorial);
  assert.equal(after.data.assets.files["portrait.webp"].sha256, sha(realPortrait));
  assert.deepEqual(after.data.assets.portraitMetadata, { source: "Synthetic own portrait" });
  assert.equal(store.getNormalMedia(a.token, oldImage.contentId).complete, true);
  assert.equal(store.getNormalMedia(a.token, normalMediaBinding(after.data,
    { projectId: a.projectId, slot: "portrait.webp" }).contentId).complete, true);
}, { realMedia: true, localOriginals: true }));

test("fehlende Porträtangaben ergänzen das identische gemeinsame Bild und erhalten dessen Herkunft", () => scoped(async ({
  controller, adapter, store, f, a, service, realPortrait,
}) => {
  const importer = controller({ sourceAdapter: createLocalWorkingImportSource({ repoRoot: f.root }) });
  const [record] = (await adapter.read()).species;
  const { id } = record;
  delete record.assets.files["portrait.json"];
  record.assets.portraitMetadata = null;
  delete record.assets.overrides.portrait;
  const care = { manual: true, protectFromPipeline: true, source: "Geprüfte gemeinsame Herkunft" };
  record.assets.overrides.portrait = care;
  record.generated.Status = "VU";
  const start = store.createObject(a.token, { kind: "species", id, data: record });
  const expectedBinding = { projectId: a.projectId, userId: a.user.id, role: a.user.role };
  const original = store.declareNormalMedia(a.token, { speciesId: id, slot: "portrait.webp", expectedRevision: start.revision,
    asset: speciesNormalAssetMetadata(start.data, a.projectId, "portrait"), expectedBinding });
  await store.putNormalMedia(a.token, original.contentId, realPortrait, { expectedBinding, mimeType: "image/webp" });
  const preview = await importer.comparePreview({ id, localId: id, revision: start.revision, mediaGroup: "portrait", replaceExisting: true });
  await importer.compareStage({ confirmation: preview.confirmation, confirmed: true });
  await service.sync();
  const after = store.getObject(a.token, "species", id).data;
  assert.equal(after.assets.files["portrait.webp"].sha256, start.data.assets.files["portrait.webp"].sha256);
  assert.deepEqual(after.assets.portraitMetadata, { source: "Synthetic own portrait" });
  assert.deepEqual(after.assets.overrides.portrait, { ...care, metadataSha256: after.assets.files["portrait.json"].sha256 });
  assert.deepEqual(after.generated, start.data.generated);
  assert.deepEqual(after.assets.credits, start.data.assets.credits);
}, { realMedia: true, localOriginals: true }));

test("eine frühere lokale Porträtsicherung wird gebunden geprüft, getrennt vorgemerkt und bytegenau abgeglichen", () => scoped(async ({
  adapter, store, f, a, service, realPortrait,
}) => {
  const [record] = (await adapter.read()).species, { id } = record;
  const active = store.createObject(a.token, { kind: "species", id, data: record });
  const expectedBinding = { projectId: a.projectId, userId: a.user.id, role: a.user.role };
  const currentBackup = store.declareNormalMedia(a.token, { speciesId: id, slot: "portrait.webp", expectedRevision: active.revision,
    asset: speciesNormalAssetMetadata(active.data, a.projectId, "portrait"), expectedBinding });
  await store.putNormalMedia(a.token, currentBackup.contentId, realPortrait, { expectedBinding, mimeType: "image/webp" });
  const assetBackupRoot = path.join(f.root, "species-explorer", "asset-backups");
  const original = createTestWebp(91), metadata = { source: "Archive fixture", scientific_name: `${record.input.genus} ${record.input.species}` };
  const description = Buffer.from(JSON.stringify(metadata));
  const writeBackup = buffer => writeManagedAssetBackup({ repoRoot: f.root, assetBackupRoot, assetType: "portrait",
    species: { safeName: record.assets.assetName, germanName: record.input.german },
    files: [{ fileName: "portrait.webp", buffer }, { fileName: "portrait.json", buffer: description }],
    metadata: { action: "replace", sha256: sha(Buffer.concat([buffer, description])), override: { manual: true } } });
  const relative = await writeBackup(original);
  await service.refresh();
  const editor = await service.speciesEditor.get(id), enrichment = service.speciesEnrichment;
  const statusInput = { sourceScope: editor.sourceScope, editorModes: ["portrait-file", "local-archive-portrait"] };
  assert.ok((await enrichment.status(id, statusInput)).modes.includes("local-archive-portrait"));
  const input = { sourceScope: editor.sourceScope, expectedRevision: editor.revision, expectedEditRevision: editor.editRevision };
  await assert.rejects(enrichment.prepareLocal(id, { ...input, archiveGroup: "../portrait" }), denied("invalid_species_enrichment"));
  const preview = await enrichment.prepareLocal(id, { ...input, archiveGroup: "portrait" });
  assert.equal(preview.mode, "local-archive-portrait");
  assert.equal(preview.complete, true);
  assert.deepEqual(store.getObject(a.token, "species", id), active);
  assert.equal((await service.snapshot()).queuedChanges, 0);
  const stage = proposal => enrichment.stage(id, { sourceScope: input.sourceScope, candidateId: proposal.candidateId, targetDataHash: proposal.targetDataHash });
  const archived = path.join(f.root, relative, "portrait.webp");
  await fs.writeFile(archived, createTestWebp(90));
  await assert.rejects(stage(preview), denied("local_media_archive_unverified"));
  assert.equal((await service.snapshot()).queuedChanges, 0);
  await fs.writeFile(archived, original);
  const fresh = await enrichment.prepareLocal(id, { ...input, archiveGroup: "portrait" });
  await stage(fresh);
  assert.deepEqual(store.getObject(a.token, "species", id), active);
  assert.equal((await service.snapshot()).queuedChanges, 1);
  await service.sync();
  const after = store.getObject(a.token, "species", id);
  assert.equal(after.data.assets.files["portrait.webp"].sha256, sha(original));
  assert.deepEqual(after.data.assets.portraitMetadata, metadata);
  assert.deepEqual(after.data.input, active.data.input);
  assert.deepEqual(after.data.generated, active.data.generated);
  assert.deepEqual(after.data.editorial, active.data.editorial);
  assert.equal(store.getNormalMedia(a.token, currentBackup.contentId).complete, true);
  assert.equal(store.getNormalMedia(a.token, normalMediaBinding(after.data, { projectId: a.projectId, slot: "portrait.webp" }).contentId).complete, true);
  assert.deepEqual(await fs.readFile(archived), original);
}, { realMedia: true, localOriginals: true }));

test("früherer Soundersatz übernimmt gesicherte Tonbytes und erzeugt ein gebundenes neues Spektrogramm", () => scoped(async ({
  adapter, store, f, a, service,
}) => {
  const [record] = (await adapter.read()).species, { id } = record;
  const active = store.createObject(a.token, { kind: "species", id, data: record });
  await service.refresh();
  const captured = await service.speciesEditor.get(id);
  const result = spawnSync(resolveFfmpegPath(), ["-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "1",
    "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=44100:duration=0.3", "-c:a", "libmp3lame", "-threads", "1",
    "-b:a", "128k", "-id3v2_version", "0", "-write_xing", "0", "-f", "mp3", "pipe:1"], { windowsHide: true, timeout: 15000 });
  assert.equal(result.status, 0, result.stderr?.toString());
  const sound = result.stdout, spectrum = createTestWebp();
  const attribution = { scientific_name: `${record.input.genus} ${record.input.species}`, recordist: "Archivquelle",
    license: "https://creativecommons.org/licenses/by/4.0/", url: "https://example.org/aufnahme" };
  const credits = Buffer.from(`${JSON.stringify(attribution, null, 2)}\n`);
  const archive = await writeManagedAssetBackup({ repoRoot: f.root, assetBackupRoot: path.join(f.root, "species-explorer", "asset-backups"),
    species: { safeName: record.assets.assetName, germanName: record.input.german }, assetType: "sound", files: [
      { fileName: "sound.mp3", buffer: sound }, { fileName: "credits.json", buffer: credits }, { fileName: "spectrogram.webp", buffer: spectrum },
    ], metadata: { action: "replace", sha256: sha(Buffer.concat([sound, credits])), spectrogramOverride: { stale: true } } });
  const { sourceScope, revision: expectedRevision, editRevision: expectedEditRevision } = captured, enrichment = service.speciesEnrichment;
  const preview = await enrichment.prepareLocal(id, { sourceScope, expectedRevision, expectedEditRevision, archiveGroup: "sound" });
  assert.equal(preview.mode, "local-archive-sound");
  assert.equal(preview.complete, true);
  const stage = { sourceScope, candidateId: preview.candidateId, targetDataHash: preview.targetDataHash };
  const archiveFolder = path.join(f.root, archive), creditsPath = path.join(archiveFolder, "credits.json");
  await fs.writeFile(creditsPath, "{}");
  await assert.rejects(enrichment.stage(id, stage), denied("local_media_archive_unverified"));
  assert.equal((await service.snapshot()).queuedChanges, 0);
  await fs.writeFile(creditsPath, credits);
  await fs.writeFile(path.join(archiveFolder, "spectrogram.webp"), "ungebundene Altdaten");
  await enrichment.stage(id, stage);
  assert.deepEqual(store.getObject(a.token, "species", id), active);
  await service.sync();
  const restored = store.getObject(a.token, "species", id).data.assets;
  assert.equal(restored.files["sound.mp3"].sha256, sha(sound));
  assert.equal(restored.files["credits.json"].sha256, sha(credits));
  assert.deepEqual(restored.credits, attribution);
  assert.notEqual(restored.files["spectrogram.webp"].sha256, sha(spectrum));
  assert.equal(restored.overrides.spectrogram.stale, false);
  assert.equal(restored.overrides.spectrogram.soundSha256, sha(sound));
  assert.equal(restored.overrides.spectrogram.spectrogramSha256, restored.files["spectrogram.webp"].sha256);
  assert.equal(await fs.readFile(path.join(archiveFolder, "spectrogram.webp"), "utf8"), "ungebundene Altdaten");
}, { realMedia: true, localOriginals: true, fullImageDecode: true }));

test("eine frühere Kartenfassung behält ihre Herkunft, erhält aber keine ungeprüfte aktuelle IUCN-Bindung", () => scoped(async ({
  adapter, store, f, a, service,
}) => {
  const [record] = (await adapter.read()).species, { id } = record;
  const currentMap = createTestJpeg(), archiveMap = createTestJpeg(6, 4);
  record.generated["Assessment ID"] = 202;
  record.assessmentBinding = { assessmentId: 202 };
  record.assets.files["map.jpg"] = { id: `${id}:asset:map.jpg`, sha256: sha(currentMap), bytes: currentMap.length, mimeType: "image/jpeg" };
  const active = store.createObject(a.token, { kind: "species", id, data: record });
  const expectedBinding = { projectId: a.projectId, userId: a.user.id, role: a.user.role };
  const currentBackup = store.declareNormalMedia(a.token, { speciesId: id, slot: "map.jpg", expectedRevision: active.revision,
    asset: speciesNormalAssetMetadata(active.data, a.projectId, "map"), expectedBinding });
  await store.putNormalMedia(a.token, currentBackup.contentId, currentMap, { expectedBinding, mimeType: "image/jpeg" });
  const override = { manual: true, protectFromPipeline: true, source: "Alte Kartenquelle", reason: "Historischer Beleg" };
  await writeManagedAssetBackup({ repoRoot: f.root, assetBackupRoot: path.join(f.root, "species-explorer", "asset-backups"),
    species: { safeName: record.assets.assetName, germanName: record.input.german }, assetType: "map",
    files: [{ fileName: "map.jpg", buffer: archiveMap }], metadata: { action: "replace", sha256: sha(archiveMap), override } });
  await service.refresh();
  const { sourceScope, revision: expectedRevision, editRevision: expectedEditRevision } = await service.speciesEditor.get(id);
  const preview = await service.speciesEnrichment.prepareLocal(id, { sourceScope, expectedRevision, expectedEditRevision, archiveGroup: "map" });
  assert.equal(preview.mode, "local-archive-map");
  assert.equal(preview.changes.find(({ field }) => field === "assessmentBinding").after, null);
  assert.deepEqual(store.getObject(a.token, "species", id).data.assessmentBinding, { assessmentId: 202 });
  await service.speciesEnrichment.stage(id, { sourceScope, candidateId: preview.candidateId, targetDataHash: preview.targetDataHash });
  await service.sync();
  const restored = store.getObject(a.token, "species", id).data;
  assert.equal(restored.assessmentBinding, null);
  assert.equal(restored.generated["Assessment ID"], 202);
  assert.equal(restored.assets.files["map.jpg"].sha256, sha(archiveMap));
  assert.deepEqual(restored.assets.overrides.map, override);
  assert.equal(store.getNormalMedia(a.token, currentBackup.contentId).complete, true);
}, { realMedia: true, localOriginals: true, fullImageDecode: true }));

test("ein ausschließlich lokaler Datensatz kann als exakter gemeinsamer Entwurf übernommen und danach mit seinem Original ergänzt werden", () => scoped(async ({
  controller, store, f, a, service, realPortrait,
}) => {
  const source = createLocalWorkingImportSource({ repoRoot: f.root });
  const importer = controller({ sourceAdapter: source }), id = "first-owl";
  const before = await importer.compare();
  assert.deepEqual(before.differences.map(({ category, newDraftReview }) => [category, newDraftReview]), [["localOnly", true], ["localOnly", true]]);
  const selection = { id, localId: id, newDraft: true };
  let preview = await importer.comparePreview(selection);
  assert.deepEqual(preview.newDraft, { germanName: "Testkauz 1", scientificName: "Strix fixture", normalFiles: 1 });
  await assert.rejects(importer.compareStage({ confirmation: preview.confirmation, confirmed: false }), denied("comparison_manual_review_required"));
  const inputPath = path.join(f.root, "species_list.json");
  const rows = JSON.parse(await fs.readFile(inputPath, "utf8"));
  rows[0].weight = "525 g";
  await fs.writeFile(inputPath, JSON.stringify(rows));
  await assert.rejects(importer.compareStage({ confirmation: preview.confirmation, confirmed: true }), denied("comparison_manual_values_changed"));
  assert.equal(store.listObjects(a.token).length, 0);
  preview = await importer.comparePreview(selection);
  const create = service.create;
  service.create = async (...args) => { await create(...args); throw new Error("Creation receipt lost after commit"); };
  assert.deepEqual(await importer.compareStage({ confirmation: preview.confirmation, confirmed: true }),
    { created: true, recovered: true, normalFiles: 1, externalPublication: "not-performed" });
  const object = store.getObject(a.token, "species", id);
  assert.equal(object.approvedRevision, null);
  assert.deepEqual(object.data, (await source.readSpeciesForAdoption(id)).record);
  assert.equal(object.data.assets.files["portrait.webp"].sha256, sha(realPortrait));
  await assert.rejects(importer.comparePreview(selection), denied("comparison_local_creation_exists"));
  assert.equal(store.listObjects(a.token).length, 1);
  const current = await service.speciesEditor.get(id);
  const approval = await service.speciesApproval.preview(id, { sourceScope: current.sourceScope, expectedEditRevision: current.editRevision,
    expectedRevision: current.revision, readerCatalogVersion: 2 });
  assert.deepEqual(approval.mediaPreparation.files.map(({ slot }) => slot), ["portrait.webp"]);
  assert.equal((await service.speciesApproval.provideMedia(id, { token: approval.token })).provided, true);
  assert.equal(store.getObject(a.token, "species", id).approvedRevision, null);
  assert.equal((await service.speciesApproval.preview(id, { sourceScope: current.sourceScope, expectedEditRevision: current.editRevision,
    expectedRevision: current.revision, readerCatalogVersion: 2 })).missingMedia.length, 0);
}, { realMedia: true, localOriginals: true }));

test("the journal keeps its editorial provenance and resumes from that release after reopening", () => scoped(async ({ controller, source, assetsRoot, store, a }) => {
  const release = { kind: "bundled-catalog" }, requests = [];
  const adapter = createWorkingImportSource({ assetsRoot, readSources: async ({ editorialRelease } = {}) => {
    requests.push(editorialRelease);
    if (requests.length > 1) assert.deepEqual(editorialRelease, release);
    return { ...structuredClone(source), editorialRelease: release };
  } });
  const first = controller({ sourceAdapter: adapter }), plan = await first.prepare();
  assert.deepEqual(plan.source.editorial, { kind: "bundled-catalog", generatedAt: "2026-10-31T08:16:40.720Z", speciesCount: 63 });
  assert.equal(store.listObjects(a.token).length, 0);
  await first.close();
  const reopened = controller({ sourceAdapter: adapter });
  assert.deepEqual(reopened.status().plan.source.editorial, plan.source.editorial);
  const complete = await reopened.apply({ planId: plan.planId, confirmed: true });
  assert.equal(complete.counts.created, 2);
  assert.ok(requests.length > 2);
}));

test("explicit initial media reaches an independent second PC and an uncertain result can be rechecked without another file read", () => scoped(async ({ controller, service, store, a, b, f, address, reads, imageDecode, realPortrait }) => {
  const importer = controller(), plan = await importer.prepare();
  assert.equal(plan.media, null);
  await importer.apply({ planId: plan.planId, confirmed: true });
  assert.deepEqual(importer.status().plan.media, { species: 2, files: 2, bytes: 2 * realPortrait.length, run: null });
  assert.throws(() => importer.startMedia({ planId: plan.planId, confirmed: false }), denied("import_confirmation_required"));
  const capabilities = service.capabilities;
  service.capabilities = async () => ({ ...await capabilities(), normalMedia: undefined });
  importer.startMedia({ planId: plan.planId, confirmed: true });
  assert.equal((await mediaResult(importer)).error, "normal_media_server_required");
  assert.deepEqual(reads, []);
  service.capabilities = capabilities;
  const provide = service.initialImportMedia;
  service.initialImportMedia = async (...args) => {
    const value = await provide(...args);
    throw new ProjectError(503, "normal_media_uncertain", `Synthetic loss after ${value.available}`);
  };
  importer.startMedia({ planId: plan.planId, confirmed: true });
  const uncertain = await mediaResult(importer);
  assert.equal(uncertain.state, "stopped"); assert.equal(uncertain.confirmedFiles, 0);
  assert.deepEqual(reads, ["first-owl"], JSON.stringify(uncertain));
  await importer.close();
  service.initialImportMedia = provide;
  const reopened = controller(); reopened.startMedia({ planId: plan.planId, confirmed: true });
  const finished = await mediaResult(reopened);
  assert.equal(finished.state, "complete"); assert.equal(finished.confirmedFiles, 2);
  assert.deepEqual(reads, ["first-owl", "second-owl"]);
  const secondPc = createSharedProjectClient({ filename: path.join(f.root, "second-pc.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true, imageDecode });
  try {
    await secondPc.connect({ baseUrl: address.url, username: b.user.username, password: f.password });
    const status = await secondPc.status(), species = await secondPc.getObject("species", "first-owl");
    const result = await secondPc.normalMedia.read({ speciesId: species.id, slot: "portrait.webp", expectedRevision: species.revision,
      expectedDataHash: sha(objectJson(species.data)), requiredBinding: { baseUrl: address.url, projectId: status.projectId, userId: b.user.id, role: "admin" } });
    assert.deepEqual(result.buffer, realPortrait);
    assert.equal(store.listObjects(a.token).every(item => item.ordinal === 1 && item.approvedRevision === null), true);
    assert.equal(store.catalog(a.token).species.length, 0);
  } finally { await secondPc.close(); }
}, { realMedia: true }));

test("an alternate account cannot send initial media and edited art is skipped without using its old file", () => scoped(async ({ controller, service, store, a, b, f, address, reads }) => {
  const importer = controller(), plan = await importer.prepare();
  await importer.apply({ planId: plan.planId, confirmed: true });
  await service.connect({ baseUrl: address.url, username: b.user.username, password: f.password });
  importer.startMedia({ planId: plan.planId, confirmed: true });
  assert.equal((await mediaResult(importer)).error, "import_person_changed"); assert.deepEqual(reads, []);
  const original = store.getObject(b.token, "species", "first-owl"), edited = structuredClone(original.data);
  edited.input.english = "Parallel human edit";
  store.submitChange(b.token, { changeId: "media-parallel-edit", kind: "species", id: original.id, baseRevision: original.revision, data: edited });
  await service.connect({ baseUrl: address.url, username: a.user.username, password: f.password });
  importer.startMedia({ planId: plan.planId, confirmed: true });
  const finished = await mediaResult(importer);
  assert.equal(finished.state, "complete", JSON.stringify(finished)); assert.equal(finished.changedFiles, 1); assert.equal(finished.confirmedFiles, 1);
  assert.deepEqual(finished.changedSpecies, ["first-owl"]);
  assert.deepEqual(reads, ["second-owl"]);
  assert.equal(store.getObject(a.token, "species", "first-owl").data.input.english, "Parallel human edit");
}, { realMedia: true }));

test("an edit from a second client after media preparation skips only that species", () => scoped(async ({ controller, service, store, a, b, f, address, imageDecode }) => {
  const importer = controller(), plan = await importer.prepare();
  await importer.apply({ planId: plan.planId, confirmed: true });
  const second = createSharedProjectClient({ filename: path.join(f.root, "parallel-edit.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true, imageDecode });
  try {
    await second.connect({ baseUrl: address.url, username: b.user.username, password: f.password });
    const provide = service.initialImportMedia, requests = [];
    service.initialImportMedia = async (input, options) => {
      requests.push(input.speciesId);
      if (input.speciesId === "first-owl") {
        const before = await second.getObject("species", input.speciesId), edited = structuredClone(before.data);
        edited.input.english = "Edited on the second PC";
        await second.editExistingObject("species", before.id, edited, { baseRevision: before.revision });
        await second.sync({ kind: "species", id: before.id });
      }
      return provide(input, options);
    };
    importer.startMedia({ planId: plan.planId, confirmed: true });
    const finished = await mediaResult(importer);
    assert.equal(finished.state, "complete", JSON.stringify(finished));
    assert.deepEqual([finished.confirmedFiles, finished.changedFiles], [1, 1]);
    assert.deepEqual(finished.changedSpecies, ["first-owl"]);
    assert.deepEqual(requests, ["first-owl", "second-owl"]);
    const first = store.getObject(a.token, "species", "first-owl"), last = store.getObject(a.token, "species", "second-owl");
    assert.equal(first.data.input.english, "Edited on the second PC");
    const projectId = (await second.status()).projectId;
    const portrait = record => normalMediaBinding(record.data, { projectId, slot: "portrait.webp" }).contentId;
    assert.throws(() => store.getNormalMedia(a.token, portrait(first)), denied("normal_media_not_found"));
    assert.equal(store.getNormalMedia(a.token, portrait(last)).complete, true);
  } finally { await second.close(); }
}, { realMedia: true }));

test("a media conflict without a confirmed new revision still stops the run", () => scoped(async ({ controller, service }) => {
  const importer = controller(), plan = await importer.prepare();
  await importer.apply({ planId: plan.planId, confirmed: true });
  const requests = [];
  service.initialImportMedia = async input => {
    requests.push(input.speciesId);
    throw new ProjectError(409, "object_changed", "Synthetic conflict without a changed server revision");
  };
  importer.startMedia({ planId: plan.planId, confirmed: true });
  const result = await mediaResult(importer);
  assert.equal(result.state, "stopped");
  assert.equal(result.error, "object_changed");
  assert.deepEqual(result.changedSpecies, []);
  assert.deepEqual(requests, ["first-owl"]);
}, { realMedia: true }));

test("closing the import owner cancels its active media request and waits before closing the journal", () => scoped(async ({ controller, service, store, a }) => {
  const importer = controller(), plan = await importer.prepare();
  await importer.apply({ planId: plan.planId, confirmed: true });
  let reached;
  const entered = new Promise(resolve => { reached = resolve; });
  service.initialImportMedia = async (_input, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }); reached();
  });
  importer.startMedia({ planId: plan.planId, confirmed: true });
  await entered; assert.equal(importer.status().busy, true);
  await importer.close();
  const status = importer.status();
  assert.equal(status.busy, false); assert.equal(status.closed, true);
  assert.equal(status.plan.media.run.error, "import_stopped");
  assert.equal(store.listObjects(a.token).every(item => item.approvedRevision === null), true);
}, { realMedia: true }));

test("complete working records use the existing explicit importer and remain full drafts with original metadata and files", () => scoped(async ({ controller, adapter, store, a, assetsRoot, filename, service }) => {
  const expected = await adapter.read(), value = controller(), plan = await value.prepare();
  assert.equal(plan.source.kind, "working-records"); assert.equal(plan.counts.willCreate, 2); assert.equal(store.listObjects(a.token).length, 0);
  assert.ok(!JSON.stringify(plan).includes("originalPrivate"));
  await assert.rejects(value.apply({ planId: plan.planId }), denied("import_confirmation_required"));
  const done = await value.apply({ planId: plan.planId, confirmed: true });
  assert.equal(done.state, "complete"); assert.equal(done.counts.created, 2); assert.equal(done.counts.approved, 0);
  for (const record of expected.species) {
    const actual = store.getObject(a.token, "species", record.id);
    assert.deepEqual(actual.data, record); assert.equal(actual.approvedRevision, null);
    assert.equal(await fs.readFile(path.join(assetsRoot, record.assets.assetName, "map.jpg"), "utf8"), `Synthetic map ${record.id}`);
  }
  assert.equal(store.catalog(a.token).species.length, 0);
  const workspace = await service.speciesWorkspace.read(); assert.equal(workspace.species.length, 2); assert.equal(workspace.species[0].source, "shared-project");
  const db = new DatabaseSync(filename, { readOnly: true });
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 2);
  assert.equal(db.prepare("SELECT kind FROM source_bindings").get().kind, "working-records"); db.close();
}));

test("a lost creation acknowledgement resumes full working import without duplicate versions and requires separate reader release", () => scoped(async ({ controller, service, store, a }) => {
  const create = service.create; let lost = false;
  service.create = async (input) => { const result = await create(input); if (!lost) { lost = true; throw new Error("Synthetic lost acknowledgement"); } return result; };
  const value = controller(), plan = await value.prepare({ releaseForReaders: true });
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true }), denied("import_release_confirmation_required"));
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true, confirmInternalRelease: true }), denied("import_not_confirmed"));
  assert.equal(store.listObjects(a.token).length, 1); await value.close();
  const resumed = controller(), done = await resumed.apply({ planId: plan.planId, confirmed: true, confirmInternalRelease: true });
  assert.equal(done.counts.approved, 2); assert.equal(store.catalog(a.token).species.length, 2);
  assert.equal(store.getObject(a.token, "species", "first-owl").ordinal, 1);
  assert.ok(resumed.receipts(plan.planId).some((item) => item.phase === "recovered-confirmed"));
}));

test("another administrator on the same device cannot apply or replace the first person's prepared import", () => scoped(async ({ controller, service, store, a, b, address, f }) => {
  const value = controller(), plan = await value.prepare();
  assert.equal(plan.preparedByUserId, a.user.id);
  await service.connect({ baseUrl: address.url, username: b.user.username, password: f.password });
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true }), denied("import_person_changed"));
  await assert.rejects(value.prepare({ replaceUnstartedPlanId: plan.planId }), denied("import_person_changed"));
  assert.equal(value.status().plan.state, "planned");
  assert.equal(store.listObjects(b.token).length, 0);
  assert.deepEqual(value.receipts(plan.planId).map(item => item.actorId), [a.user.id]);
}));

test("switching the local administrator while reading the import sources creates no plan for the replacement login", () => scoped(async ({ controller, adapter, service, store, b, address, f }) => {
  const sourceAdapter = { ...adapter, async read() {
    const result = await adapter.read();
    await service.connect({ baseUrl: address.url, username: b.user.username, password: f.password });
    return result;
  } };
  const value = controller({ sourceAdapter });
  await assert.rejects(value.prepare(), denied("import_person_changed"));
  assert.equal(value.status().plan, null);
  assert.equal(store.listObjects(b.token).length, 0);
}));

test("switching administrators after creation pauses the import before approval and the original person can resume", () => scoped(async ({ controller, service, store, a, b, address, f }) => {
  const value = controller(), plan = await value.prepare({ releaseForReaders: true }), create = service.create;
  service.create = async input => {
    const created = await create(input);
    if (input.id === "first-owl") await service.connect({ baseUrl: address.url, username: b.user.username, password: f.password });
    return created;
  };
  const input = { planId: plan.planId, confirmed: true, confirmInternalRelease: true };
  await assert.rejects(value.apply(input), denied("import_person_changed"));
  const [first] = store.listObjects(b.token);
  assert.equal(first.authorId, a.user.id);
  assert.equal(first.approvedRevision, null);
  assert.equal(store.listObjects(b.token).length, 1);
  assert.equal(value.status().plan.state, "stopped");
  await service.connect({ baseUrl: address.url, username: a.user.username, password: f.password });
  service.create = create;
  assert.equal((await value.apply(input)).counts.approved, 2);
  assert.equal(store.getObject(a.token, "species", first.id).ordinal, 1);
  assert.ok(value.receipts(plan.planId).every(item => item.actorId === a.user.id));
}));

test("existing narrow catalog entries and different working records keep their current content, version and approval", () => scoped(async ({ controller, adapter, store, a }) => {
  const full = await adapter.read(), first = full.species[0];
  const legacy = store.createObject(a.token, { kind: "species", id: first.id, data: { ...publicSpecies(first.id, "Human description"), scientificName: "Strix fixture" } });
  store.approveObject(a.token, "species", first.id, { expectedRevision: legacy.revision });
  const second = structuredClone(full.species[1]); second.input.english = "Newer human working text";
  const existing = store.createObject(a.token, { kind: "species", id: second.id, data: second });
  const before = store.getObject(a.token, "species", first.id), value = controller(), plan = await value.prepare({ releaseForReaders: true });
  assert.equal(plan.counts.skippedExisting, 2); assert.equal(plan.counts.existingDifferent, 2);
  await value.apply({ planId: plan.planId, confirmed: true, confirmInternalRelease: true });
  assert.deepEqual(store.getObject(a.token, "species", first.id), before);
  assert.deepEqual(store.getObject(a.token, "species", second.id), existing);
}));

test("scientific identity under another ID blocks the displayed plan, persists in status and never creates a duplicate", () => scoped(async ({ controller, store, a }) => {
  store.createObject(a.token, { kind: "species", id: "other-id", data: { ...publicSpecies("other-id"), scientificName: "  STRIX   fixture  " } });
  const value = controller(), plan = await value.prepare();
  assert.equal(plan.canApply, false); assert.equal(value.status().plan.canApply, false);
  assert.equal(plan.drift[0].reason, "scientific-identity-under-other-id");
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true }), denied("import_drift"));
  assert.equal(store.listObjects(a.token).length, 1);
}));

test("an identity collision appearing during source verification is rejected atomically by the server", () => scoped(async ({ controller, adapter, store, a }) => {
  let inserted = false;
  const sourceAdapter = { ...adapter, async verifySpecies(...args) {
    await adapter.verifySpecies(...args);
    if (!inserted) { inserted = true; store.createObject(a.token, { kind: "species", id: "other-id", data: { ...publicSpecies("other-id"), scientificName: "Strix fixture" } }); }
  } };
  const value = controller({ sourceAdapter }), plan = await value.prepare();
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true }), denied("species_identity_exists"));
  assert.equal(store.listObjects(a.token).length, 1);
  assert.equal(store.listObjects(a.token)[0].id, "other-id");
}));

test("global source and asset drift after planning stop before a working record is created", () => scoped(async ({ controller, source, assetsRoot, store, a }) => {
  const value = controller(), plan = await value.prepare(); source.speciesList[0].english = "Changed after review";
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true }), denied("import_journal_drift"));
  source.speciesList[0].english = "Fixture owl 1";
  await fs.writeFile(path.join(assetsRoot, "Testkauz1", "map.jpg"), "Changed map");
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true }), denied("import_journal_drift"));
  assert.equal(store.listObjects(a.token).length, 0);
}));

test("file drift after one creation preserves that receipt and stops before the affected next species", () => scoped(async ({ controller, service, assetsRoot, store, a }) => {
  const create = service.create; service.create = async (input) => { const result = await create(input);
    if (input.id === "first-owl") await fs.writeFile(path.join(assetsRoot, "Testkauz2", "map.jpg"), "Changed during import"); return result; };
  const value = controller(), plan = await value.prepare();
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true }), denied("working_species_changed"));
  assert.equal(store.listObjects(a.token).length, 1); assert.equal(store.listObjects(a.token)[0].id, "first-owl");
  assert.equal(value.status().plan.counts.created, 1);
}));

test("old or mismatched server capabilities stop the full import before any creation", () => scoped(async ({ controller, service, store, a }) => {
  const capabilities = service.capabilities;
  service.capabilities = async () => ({ schemaVersion: 1, speciesRecordVersion: 0 });
  const value = controller(); await assert.rejects(value.prepare(), denied("species_record_server_required"));
  service.capabilities = async () => ({ ...await capabilities(), adminBoundImport: false });
  await assert.rejects(value.prepare(), denied("species_record_server_required"));
  assert.equal(store.listObjects(a.token).length, 0);
}));

test("admin role loss during source verification cannot fall back to a contributor creation", () => scoped(async ({ controller, adapter, store, a, b }) => {
  const sourceAdapter = { ...adapter, async verifySpecies(...args) {
    await adapter.verifySpecies(...args); store.updateUser(b.token, a.user.id, { role: "contributor", expectedVersion: store.me(a.token).version });
  } };
  const value = controller({ sourceAdapter }), plan = await value.prepare();
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true }), denied("forbidden"));
  assert.equal(store.listObjects(b.token).length, 0);
}));

test("journal v1 migration preserves public plans; changing source requires naming the unstarted plan", () => scoped(async ({ controller, source, filename, store, a }) => {
  const bytes = Buffer.from(JSON.stringify(source.catalog));
  const old = controller({ sourceAdapter: null, readCatalog: async () => bytes, expectedSha256: sha(bytes), expectedSpeciesCount: 2 });
  const plan = await old.prepare(); await old.close();
  let db = new DatabaseSync(filename); db.exec("DROP TABLE source_bindings; PRAGMA user_version=1;");
  const before = db.prepare("SELECT * FROM plans").all(), beforeItems = db.prepare("SELECT * FROM items").all(); db.close();
  const value = controller();
  db = new DatabaseSync(filename, { readOnly: true }); assert.deepEqual(db.prepare("SELECT * FROM plans").all(), before);
  assert.deepEqual(db.prepare("SELECT * FROM items").all(), beforeItems); assert.equal(db.prepare("PRAGMA user_version").get().user_version, 2); db.close();
  assert.equal(value.status().plan.source.kind, "public-catalog");
  await assert.rejects(value.prepare(), denied("bound_source_changed"));
  assert.equal(value.status().plan.planId, plan.planId); assert.equal(store.listObjects(a.token).length, 0);
  const replacement = await value.prepare({ replaceUnstartedPlanId: plan.planId }); assert.notEqual(replacement.planId, plan.planId);
  db = new DatabaseSync(filename, { readOnly: true }); assert.equal(db.prepare("SELECT state FROM plans WHERE id=?").get(plan.planId).state, "superseded"); db.close();
}));

test("a begun public plan keeps its original source even when an explicit replacement is requested", () => scoped(async ({ controller, source, service }) => {
  const bytes = Buffer.from(JSON.stringify(source.catalog)); service.create = async () => { throw new Error("Synthetic unconfirmed creation"); };
  const old = controller({ sourceAdapter: null, readCatalog: async () => bytes, expectedSha256: sha(bytes), expectedSpeciesCount: 2 });
  const plan = await old.prepare(); await assert.rejects(old.apply({ planId: plan.planId, confirmed: true })); await old.close();
  const value = controller(); await assert.rejects(value.prepare({ replaceUnstartedPlanId: plan.planId }), denied("import_options_changed"));
  assert.equal(value.status().plan.planId, plan.planId); assert.equal(value.status().plan.source.kind, "public-catalog");
}));

test("unknown journal structures are rejected before any migration changes their bytes", () => scoped(async ({ controller, filename }) => {
  const value = controller(); await value.close();
  const db = new DatabaseSync(filename); db.exec("CREATE TABLE unexpected(value TEXT); PRAGMA journal_mode=DELETE;"); db.close();
  const before = await fs.readFile(filename); assert.throws(() => controller(), denied("unsupported_schema"));
  assert.deepEqual(await fs.readFile(filename), before);
}));

test("an old plan cannot be reactivated after a new reader-release decision supersedes it", () => scoped(async ({ controller, store, a, filename }) => {
  const value = controller(), old = await value.prepare({ releaseForReaders: true });
  const current = await value.prepare({ releaseForReaders: false }); assert.notEqual(current.planId, old.planId);
  await assert.rejects(value.apply({ planId: old.planId, confirmed: true, confirmInternalRelease: true }), denied("import_plan_inactive"));
  assert.equal(store.listObjects(a.token).length, 0); assert.equal(value.status().plan.planId, current.planId);
  const db = new DatabaseSync(filename, { readOnly: true }); assert.equal(db.prepare("SELECT state FROM plans WHERE id=?").get(old.planId).state, "superseded"); db.close();
}));

test("a server without a capabilities endpoint is rejected by the real client without an import request", () => scoped(async ({ controller, store, a }) => {
  await assert.rejects(controller().prepare(), denied("species_record_server_required"));
  assert.equal(store.listObjects(a.token).length, 0);
}, { fetchImpl: (url, options) => String(url).endsWith("/capabilities")
  ? Promise.resolve(new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 })) : fetch(url, options) }));

test("the server advertises import capabilities only to authenticated callers and enforces admin and actor bindings atomically", () => scoped(async ({ address, store, a, f, adapter }) => {
  const response = await fetch(`${address.url}/api/v1/capabilities`); assert.equal(response.status, 401); await response.json();
  const authenticated = await fetch(`${address.url}/api/v1/capabilities`, { headers: { authorization: `Bearer ${a.token}` } });
  const capabilities = await authenticated.json(); assert.equal(capabilities.adminBoundImport, true); assert.equal(capabilities.user.id, a.user.id);
  const user = await store.createUser(a.token, { username: "fixture-publisher", displayName: "Synthetic publisher", role: "publisher", password: f.password });
  const publisher = await store.login({ username: user.username, password: f.password });
  const record = (await adapter.read()).species[0], binding = { requireAdmin: true, expectedProjectId: capabilities.projectId, expectedUserId: a.user.id };
  assert.throws(() => store.createObject(publisher.token, { kind: "species", id: record.id, data: record, ...binding }), denied("forbidden"));
  assert.throws(() => store.createObject(a.token, { kind: "species", id: record.id, data: record, ...binding, expectedUserId: publisher.user.id }), denied("import_project_changed"));
  const created = store.createObject(a.token, { kind: "species", id: record.id, data: record, ...binding });
  assert.throws(() => store.approveObject(publisher.token, "species", record.id, { expectedRevision: created.revision, ...binding }), denied("forbidden"));
  assert.throws(() => store.approveObject(a.token, "species", record.id, { expectedRevision: created.revision, ...binding, expectedProjectId: "other-project" }), denied("import_project_changed"));
  assert.equal(store.getObject(a.token, "species", record.id).approvedRevision, null);
}));

test("changing project during file verification cannot redirect a queued import write", () => scoped(async ({ controller, adapter, service, store, a }) => {
  const other = fixture(); let remote;
  try {
    const initialized = await other.initialized(); remote = createSharedProjectHttp({ store: initialized.store }); const address = await remote.listen();
    const sourceAdapter = { ...adapter, async verifySpecies(...args) {
      await adapter.verifySpecies(...args); await service.connect({ baseUrl: address.url, username: initialized.a.user.username, password: other.password });
    } };
    const value = controller({ sourceAdapter }), plan = await value.prepare();
    await assert.rejects(value.apply({ planId: plan.planId, confirmed: true }), denied("import_project_changed"));
    assert.equal(store.listObjects(a.token).length, 0); assert.equal(initialized.store.listObjects(initialized.a.token).length, 0);
  } finally { await remote?.close(); other.cleanup(); }
}));

test("changing person during file verification cannot silently adopt that person's import authority", () => scoped(async ({ controller, adapter, service, store, a, b, address, f }) => {
  const sourceAdapter = { ...adapter, async verifySpecies(...args) {
    await adapter.verifySpecies(...args); await service.connect({ baseUrl: address.url, username: b.user.username, password: f.password });
  } };
  const value = controller({ sourceAdapter }), plan = await value.prepare();
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true }), denied("import_project_changed"));
  assert.equal(store.listObjects(a.token).length, 0);
}));

test("role loss before reader approval leaves the already created working record as an unapproved draft", () => scoped(async ({ controller, adapter, store, a, b }) => {
  let checks = 0; const sourceAdapter = { ...adapter, async verifySpecies(...args) {
    await adapter.verifySpecies(...args);
    if (++checks === 2) store.updateUser(b.token, a.user.id, { role: "publisher", expectedVersion: store.me(a.token).version });
  } };
  const value = controller({ sourceAdapter }), plan = await value.prepare({ releaseForReaders: true });
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true, confirmInternalRelease: true }), denied("forbidden"));
  assert.equal(store.listObjects(b.token).length, 1); assert.equal(store.getObject(b.token, "species", "first-owl").approvedRevision, null);
}));

test("v1 migration cannot change the schema of a journal held by a live importer", () => scoped(async ({ controller, filename }) => {
  const value = controller(); await value.close();
  let db = new DatabaseSync(filename); db.exec("DROP TABLE source_bindings; PRAGMA user_version=1;");
  db.prepare("INSERT INTO lease VALUES (1,?,?)").run("another-live-importer", process.pid); db.close();
  assert.throws(() => controller(), denied("import_in_use"));
  db = new DatabaseSync(filename, { readOnly: true }); assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='source_bindings'").get().n, 0); db.close();
}));

test("the explicit replan refreshes a changed unstarted target even with unchanged source and reader options", () => scoped(async ({ controller, store, a }) => {
  const value = controller(), old = await value.prepare();
  store.createObject(a.token, { kind: "species", id: "first-owl", data: { ...publicSpecies("first-owl", "New human text"), scientificName: "Strix fixture" } });
  const stale = await value.prepare(); assert.equal(stale.canApply, false); assert.equal(stale.planId, old.planId);
  const current = await value.prepare({ replaceUnstartedPlanId: old.planId });
  assert.notEqual(current.planId, old.planId); assert.equal(current.counts.skippedExisting, 1); assert.equal(current.canApply, true);
  await value.apply({ planId: current.planId, confirmed: true });
  assert.equal(store.getObject(a.token, "species", "first-owl").data.sections[0].text, "New human text");
}));

test("changing an existing skipped item into created cannot release a preexisting exact record without creation evidence", () => scoped(async ({ controller, adapter, store, a, filename }) => {
  const record = (await adapter.read()).species[0]; const before = store.createObject(a.token, { kind: "species", id: record.id, data: record });
  const value = controller(), plan = await value.prepare({ releaseForReaders: true });
  const db = new DatabaseSync(filename); db.prepare("UPDATE items SET state='created' WHERE plan_id=? AND id=?").run(plan.planId, record.id); db.close();
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true, confirmInternalRelease: true }), denied("import_journal_drift"));
  assert.deepEqual(store.getObject(a.token, "species", record.id), before); assert.equal(store.listObjects(a.token).length, 1);
}));

test("a valid working record at the full 256 KiB bound fits its authenticated request envelope without enlarging object limits", () => scoped(async ({ controller, adapter, source, store, a }) => {
  source.speciesList[0].padding = "";
  const first = (await adapter.read()).species[0];
  source.speciesList[0].padding = "z".repeat(256 * 1024 - Buffer.byteLength(objectJson(first)));
  const expected = (await adapter.read()).species[0]; assert.equal(Buffer.byteLength(objectJson(expected)), 256 * 1024);
  const value = controller(), plan = await value.prepare(); await value.apply({ planId: plan.planId, confirmed: true });
  assert.deepEqual(store.getObject(a.token, "species", expected.id).data, expected);
  assert.throws(() => objectJson({ ...expected, input: { ...expected.input, padding: `${expected.input.padding}x` } }), denied("data_too_large"));
}));

test("the species names shown in a plan cannot be changed independently of its bound target records", () => scoped(async ({ controller, filename, store, a }) => {
  const value = controller(), plan = await value.prepare();
  const db = new DatabaseSync(filename); db.prepare("UPDATE items SET name='Other human-facing species name' WHERE plan_id=? AND id='first-owl'").run(plan.planId); db.close();
  await assert.rejects(value.apply({ planId: plan.planId, confirmed: true }), denied("import_journal_drift"));
  assert.equal(store.listObjects(a.token).length, 0);
}));
