import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fixture, species } from "./test-fixtures.mjs";
import { createSharedProjectHttp } from "./http.mjs";
import { createExplorerSharedProjectService } from "./explorer-service.mjs";
import { createExplorerSpeciesEditor } from "./explorer-species-editor.mjs";

function record() {
  return { type: "fn-species-record", schemaVersion: 1, id: "fixture-owl",
    input: { german: "Testkauz", english: "Synthetic owl", genus: "Strix", species: "fixture", size: "20 cm", weight: "400 g", life_expectancy: "10 Jahre", ownField: { keep: true } },
    generated: { URLSlug: "fixture-owl", "Deutscher Name": "Testkauz", "Assessment ID": 123, Subphylum: "Vertebrata" },
    taxonomyOverride: { reason: "Preserve original override" }, assessmentBinding: 123,
    assets: { assetName: "Testkauz", files: {}, overrides: { map: { protectedFromPipeline: true } }, credits: null, portraitMetadata: { prompt: "Private synthetic prompt" } },
    editorial: { websiteUrl: null, sections: [{ id: "appearance", title: "Aussehen", text: "Synthetic article", intentionallyEmpty: false }], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
}
const values = { germanName: "Testkauz", englishName: "Synthetic owl", scientificName: "Strix fixture", size: "21 cm", weight: "400 g", lifeExpectancy: "10 Jahre" };
async function scoped(fn, speciesData = record()) {
  const f = fixture(), clients = []; let http;
  try {
    const initialized = await f.initialized(), { store, a } = initialized;
    store.createObject(a.token, { kind: "species", id: "fixture-owl", data: speciesData });
    store.createObject(a.token, { kind: "species", id: "legacy-owl", data: species("legacy-owl") });
    http = createSharedProjectHttp({ store }); const address = await http.listen();
    async function open(username = a.user.username, options = {}) {
      const service = createExplorerSharedProjectService({ filename: path.join(f.root, `normal-editor-${clients.length}.sqlite`),
        localStorageConfirmed: true, allowLoopbackHttp: true, ...options }); clients.push(service);
      await service.connect({ baseUrl: address.url, username, password: f.password }); return service;
    }
    await fn({ ...initialized, f, address, open });
  } finally { for (const client of clients) await client.close(); if (http) await http.close(); f.cleanup(); }
}

test("normal basic-data projection uses the existing cache without exposing private records or converting legacy objects", () => scoped(async ({ open }) => {
  let calls = 0;
  const service = await open(undefined, { fetchImpl: (...args) => { calls++; return fetch(...args); } });
  const before = calls, list = await service.speciesEditor.list(), current = await service.speciesEditor.get("fixture-owl");
  assert.equal(calls, before); assert.equal(list.species.length, 1); assert.equal(list.legacySpecies.length, 1);
  assert.equal(current.manual.size, "20 cm"); assert.equal(current.source, "shared-project");
  assert.ok(!JSON.stringify(list).includes("Private synthetic prompt")); assert.ok(!JSON.stringify(list).includes("ownField"));
  await assert.rejects(service.speciesEditor.get("legacy-owl"), { code: "species_record_required" });
}));

test("normal preview/save queues only the reviewed manual fields, with no network, approval or source materialization", () => scoped(async ({ store, a, open }) => {
  let calls = 0;
  const service = await open(undefined, { fetchImpl: (...args) => { calls++; return fetch(...args); } });
  const shown = await service.speciesEditor.get("fixture-owl"), before = calls;
  const lifeExpectancy = "Männchen: ca. 1 Jahr; Weibchen: ca. 18 Monate";
  const preview = await service.speciesEditor.preview(shown.id, { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision,
    values: { ...values, lifeExpectancy } });
  assert.deepEqual(preview.changes, [{ key: "size", field: "Größe", before: "20 cm", after: "21 cm" },
    { key: "lifeExpectancy", field: "Lebenserwartung", before: "10 Jahre", after: lifeExpectancy }]);
  assert.equal((await service.snapshot()).queuedChanges, 0);
  const result = await service.speciesEditor.save(shown.id, { token: preview.token });
  assert.equal(result.queued, true); assert.equal(result.species.localPending, true); assert.equal(result.externalPublication, "not-performed");
  assert.equal(calls, before); assert.equal((await service.snapshot()).queuedChanges, 1);
  assert.equal(store.getObject(a.token, "species", shown.id).data.input.size, "20 cm");
  const cached = await service.get("species", shown.id), expected = record();
  expected.input.size = "21 cm"; expected.input.life_expectancy = lifeExpectancy;
  assert.deepEqual(cached.data, expected);
  await service.sync();
  assert.deepEqual(store.getObject(a.token, "species", shown.id).data, expected);
  assert.equal((await service.speciesEditor.get(shown.id)).manual.lifeExpectancy, lifeExpectancy);
  assert.equal(store.getObject(a.token, "species", shown.id).approval, "draft");
  await assert.rejects(service.speciesEditor.save(shown.id, { token: preview.token }), { code: "review_required" });
}));

test("scoped sync transmits only the bound pending species and safely rereads a completed attempt", () => scoped(async ({ store, a, open }) => {
  const other = record();
  other.id = "fixture-pipit";
  Object.assign(other.input, { german: "Testpieper", genus: "Anthus" });
  other.generated.URLSlug = other.id;
  other.assets.assetName = other.input.german;
  store.createObject(a.token, { kind: "species", id: other.id, data: other });
  const writes = [];
  const service = await open(undefined, { fetchImpl: (url, options) => {
    if (options?.method === "POST" && String(url).endsWith("/changes")) writes.push(JSON.parse(options.body).id);
    return fetch(url, options);
  } });
  const shown = await service.speciesEditor.get("fixture-owl");
  async function save(base, input) {
    const preview = await service.speciesEditor.preview(base.id, { sourceScope: base.sourceScope, expectedEditRevision: base.editRevision, values: input });
    return (await service.speciesEditor.save(base.id, { token: preview.token })).species;
  }
  const queued = await save(shown, values);
  await save(await service.speciesEditor.get(other.id), { ...values, germanName: other.input.german, scientificName: "Anthus fixture" });
  const request = { sourceScope: queued.sourceScope, expectedEditRevision: queued.editRevision };
  await assert.rejects(service.speciesEditor.sync(shown.id, { ...request, expectedEditRevision: shown.editRevision }), { code: "local_object_changed" });
  await assert.rejects(service.speciesEditor.sync(shown.id, { ...request, sourceScope: "f".repeat(64) }), { code: "project_changed" });
  assert.deepEqual(writes, []);

  const { species: confirmed, externalPublication } = await service.speciesEditor.sync(shown.id, request);
  assert.equal(confirmed.id, shown.id); assert.equal(confirmed.sourceScope, queued.sourceScope);
  assert.equal(confirmed.localPending, false); assert.equal(confirmed.localConflict, false);
  assert.equal(confirmed.manual.size, values.size); assert.equal(externalPublication, "not-performed");
  assert.deepEqual((await service.speciesEditor.sync(shown.id, request)).species, confirmed);
  assert.deepEqual(writes, [shown.id]);
  assert.equal((await service.speciesEditor.get(other.id)).localPending, true);
  assert.equal(store.getObject(a.token, "species", other.id).data.input.size, "20 cm");

  const competing = await save(confirmed, { ...values, size: "22 cm" });
  const serverHead = store.getObject(a.token, "species", shown.id);
  store.submitChange(a.token, { changeId: "scoped-sync-conflict-fixture", kind: "species", id: shown.id, baseRevision: serverHead.revision,
    data: { ...serverHead.data, input: { ...serverHead.data.input, size: "23 cm" } } });
  const conflictRetry = { sourceScope: competing.sourceScope, expectedEditRevision: competing.editRevision };
  await assert.rejects(service.speciesEditor.sync(shown.id, conflictRetry), { code: "species_sync_conflict" });
  await assert.rejects(service.speciesEditor.sync(shown.id, conflictRetry), { code: "species_sync_conflict" });
  assert.deepEqual(writes, [shown.id, shown.id]);
  assert.equal((await service.speciesEditor.get(shown.id)).manual.size, "22 cm");
  assert.equal(store.getObject(a.token, "species", shown.id).data.input.size, "23 cm");
}));

test("taxonomy edits and automatic restoration sync as reviewed drafts while preserving species identity, media and assessment", () => {
  const original = record();
  Object.assign(original.generated, { Kingdom: "Animalia", Phylum: "Chordata", Class: "Aves", Order: "Strigiformes", Family: "Strigidae" });
  original.taxonomyOverride = null;
  return scoped(async ({ store, a, open }) => {
    const editor = await open(), reviewer = await open();
    const taxonomy = { Kingdom: "animalia", Phylum: "chordata", Subphylum: "", Class: "aves", Order: "strigiformes", Family: "tytonidae" };
    const shown = await editor.speciesEditor.get(original.id), binding = { mode: "taxonomy", sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision };
    const preview = await editor.speciesEditor.preview(shown.id, { ...binding, fields: taxonomy, reason: "Geprüfte Anpassung" });
    assert.equal(preview.source, "shared-project");
    assert.equal(preview.restoreAutomatic, false);
    assert.deepEqual(preview.changes.find(({ key }) => key === "Family"), { key: "Family", label: "Familie", before: "Strigidae", after: "Tytonidae" });
    await assert.rejects(editor.speciesEditor.save(shown.id, { token: preview.token }), { code: "review_required" });
    await editor.speciesEditor.save(shown.id, { token: preview.token, mode: "taxonomy" });
    assert.deepEqual(store.getObject(a.token, "species", shown.id).data, original);
    await editor.sync();
    const edited = store.getObject(a.token, "species", shown.id);
    assert.equal(edited.approval, "draft");
    assert.equal(edited.data.generated.Family, "Tytonidae");
    assert.equal(Object.hasOwn(edited.data.generated, "Subphylum"), false);
    assert.equal(edited.data.taxonomyOverride.automaticFields.Subphylum, "Vertebrata");
    assert.equal(edited.data.taxonomyOverride.automaticFields.Family, "Strigidae");
    for (const key of ["input", "assets", "assessmentBinding", "editorial"]) assert.deepEqual(edited.data[key], original[key]);

    await reviewer.refresh();
    const fresh = await reviewer.speciesEditor.get(shown.id);
    await assert.rejects(reviewer.speciesEditor.preview(shown.id, { ...binding, restoreAutomatic: true }), { code: "local_object_changed" });
    assert.equal((await reviewer.speciesWorkspace.read()).species.find(({ id }) => id === shown.id).taxonomy.canRestoreAutomatic, true);
    const restore = await reviewer.speciesEditor.preview(shown.id, { ...binding, expectedEditRevision: fresh.editRevision, restoreAutomatic: true });
    assert.equal(restore.restoreAutomatic, true);
    assert.equal((await reviewer.speciesEditor.save(shown.id, { token: restore.token, mode: "taxonomy" })).restoredAutomatic, true);
    await reviewer.sync();
    assert.deepEqual(store.getObject(a.token, "species", shown.id).data, original);
  }, original);
});

test("a second normal editor and a later project/person switch cannot consume a stale preview", () => scoped(async ({ a, b, f, address, open }) => {
  const service = await open(), shown = await service.speciesEditor.get("fixture-owl");
  const input = { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision, values };
  const first = await service.speciesEditor.preview(shown.id, input), second = await service.speciesEditor.preview(shown.id, { ...input, values: { ...values, size: "22 cm" } });
  await service.speciesEditor.save(shown.id, { token: second.token });
  await assert.rejects(service.speciesEditor.save(shown.id, { token: first.token }), { code: "local_object_changed" });
  const latest = await service.speciesEditor.get(shown.id);
  const personal = await service.speciesEditor.preview(shown.id, { sourceScope: latest.sourceScope, expectedEditRevision: latest.editRevision, values });
  await service.connect({ baseUrl: address.url, username: b.user.username, password: f.password });
  await assert.rejects(service.speciesEditor.save(shown.id, { token: personal.token }), { code: "project_changed" });
  const other = await service.speciesEditor.get(shown.id);
  await assert.rejects(service.speciesEditor.preview(shown.id, { ...input, expectedEditRevision: other.editRevision }), { code: "local_object_changed" });
  await service.connect({ baseUrl: address.url, username: a.user.username, password: f.password });
  assert.equal((await service.speciesEditor.get(shown.id)).manual.size, "22 cm");
}));

test("normal editing preserves an actual second-client conflict and supports cached offline changes", () => scoped(async ({ open }) => {
  let offline = false;
  const one = await open(undefined, { fetchImpl: (...args) => offline ? Promise.reject(new Error("Synthetic offline")) : fetch(...args) }), two = await open();
  const a = await one.speciesEditor.get("fixture-owl"), b = await two.speciesEditor.get("fixture-owl");
  const previewA = await one.speciesEditor.preview(a.id, { sourceScope: a.sourceScope, expectedEditRevision: a.editRevision, values });
  const previewB = await two.speciesEditor.preview(b.id, { sourceScope: b.sourceScope, expectedEditRevision: b.editRevision, values: { ...values, size: "22 cm" } });
  await two.speciesEditor.save(b.id, { token: previewB.token }); await two.sync();
  offline = true; await assert.rejects(one.refresh(), { code: "offline" });
  assert.equal((await one.snapshot()).status.connection, "offline");
  await one.speciesEditor.save(a.id, { token: previewA.token });
  offline = false; await one.sync();
  const conflicts = await one.conflicts(); assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].current.input.size, "22 cm"); assert.equal(conflicts[0].proposed.input.size, "21 cm");
}));

test("an open basic-data preview expires when a known server revision becomes an unresolved conflict", () => scoped(async ({ a, b, open }) => {
  const first = await open(a.user.username), second = await open(b.user.username);
  const preview = (service, shown, size) => service.speciesEditor.preview(shown.id, {
    sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision, values: { ...values, size },
  });
  const id = "fixture-owl";
  await first.speciesEditor.save(id, { token: (await preview(first, await first.speciesEditor.get(id), "21 cm")).token });
  await second.speciesEditor.save(id, { token: (await preview(second, await second.speciesEditor.get(id), "22 cm")).token });
  await second.sync();
  await first.refresh();
  const before = await first.speciesEditor.get(id);
  assert.equal(before.localConflict, false);
  assert.equal(before.manual.size, "21 cm");
  const olderPreview = await preview(first, before, "23 cm");
  await first.sync();
  const after = await first.speciesEditor.get(id);
  assert.equal(after.revision, before.revision);
  assert.equal(after.manual.size, before.manual.size);
  assert.equal(after.localConflict, true);
  await assert.rejects(first.speciesEditor.save(id, { token: olderPreview.token }), { code: "local_object_changed" });
  assert.equal((await first.snapshot()).queuedChanges, 1);
  assert.equal((await first.conflicts())[0].proposed.input.size, "21 cm");
  const fresh = await preview(first, after, "23 cm");
  const saved = await first.speciesEditor.save(id, { token: fresh.token });
  assert.equal(saved.species.manual.size, "23 cm");
  assert.equal(saved.species.localConflict, true);
  assert.equal((await first.snapshot()).queuedChanges, 2);
  assert.equal((await first.conflicts())[0].proposed.input.size, "21 cm");
}));

test("distinct arts can be edited in separate personal profiles while one is offline", () => scoped(async ({ a, b, store, open }) => {
  const recordB = record();
  recordB.id = "fixture-eagle-owl";
  Object.assign(recordB.input, { german: "Testuhu", english: "Synthetic eagle-owl", genus: "Bubo" });
  Object.assign(recordB.generated, { URLSlug: recordB.id, "Deutscher Name": recordB.input.german });
  recordB.assets.assetName = recordB.input.german;
  store.createObject(b.token, { kind: "species", id: recordB.id, data: recordB });
  let offline = false;
  const first = await open(a.user.username, { fetchImpl: (...args) => offline ? Promise.reject(new Error("Synthetic offline")) : fetch(...args) });
  const second = await open(b.user.username), shownA = await first.speciesEditor.get("fixture-owl"), shownB = await second.speciesEditor.get(recordB.id);
  offline = true; await assert.rejects(first.refresh(), { code: "offline" });
  async function save(client, shown, input) {
    const plan = await client.speciesEditor.preview(shown.id, { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision, values: input });
    return client.speciesEditor.save(shown.id, { token: plan.token });
  }
  await Promise.all([save(first, shownA, { ...values, size: "23 cm" }), save(second, shownB, { ...values, germanName: "Testuhu",
    englishName: "Synthetic eagle-owl", scientificName: "Bubo fixture", size: "50 cm" })]);
  await second.sync();
  assert.equal(store.getObject(b.token, "species", recordB.id).data.input.size, "50 cm");
  assert.equal(store.getObject(b.token, "species", shownA.id).data.input.size, "20 cm");
  offline = false; await first.sync();
  assert.equal(store.getObject(a.token, "species", shownA.id).data.input.size, "23 cm");
  assert.equal(store.getObject(a.token, "species", recordB.id).data.input.size, "50 cm");
  assert.deepEqual(await first.conflicts(), []); assert.deepEqual(await second.conflicts(), []);
}));

test("observed role loss and locked scientific names block normal saves without losing existing content", () => scoped(async ({ store, a, b, open }) => {
  const service = await open(), shown = await service.speciesEditor.get("fixture-owl"), base = { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision };
  await assert.rejects(service.speciesEditor.preview(shown.id, { ...base, values: { ...values, scientificName: "Strix changed" } }),
    { code: "species_identity_adapter_required" });
  const preview = await service.speciesEditor.preview(shown.id, { ...base, values });
  await store.updateUser(b.token, a.user.id, { expectedVersion: a.user.version, role: "reader" });
  await service.refresh();
  await assert.rejects(service.speciesEditor.save(shown.id, { token: preview.token }), { code: "forbidden" });
  assert.equal(store.getObject(b.token, "species", shown.id).data.input.size, "20 cm");
}));

test("a scientific name and public media-folder change are previewed and confirmed through the bound server without exposing its proof", async () => {
  const original = record(), id = original.id, oldRevision = "11111111-1111-4111-8111-111111111111";
  const newRevision = "22222222-2222-4222-8222-222222222222", confirmation = "33333333-3333-4333-8333-333333333333";
  const state = { status: { baseUrl: "https://fixture.example.org", projectId: "fixture", connection: "online",
    user: { id: "person", role: "publisher", version: 3 } }, permissions: { canRead: true, canEdit: true } };
  const binding = { baseUrl: state.status.baseUrl, projectId: "fixture", userId: "person", role: "publisher" }, calls = [];
  let object = { kind: "species", id, revision: oldRevision, data: original };
  const proposedValues = { ...values, germanName: "Anderer Testkauz", scientificName: "Strix changed", scientificNameUnlocked: true };
  const client = {
    getObject: async () => object,
    async previewSpeciesRename(speciesId, input, options) {
      calls.push(["preview", speciesId, input, options]);
      return { confirmation, species: { id, revision: oldRevision }, changes: [
        { key: "scientificName", field: "Wissenschaftlicher Name", before: "Strix fixture", after: "Strix changed" },
      ], effects: ["IUCN-Zuordnung erneut prüfen."], bindings: { previousAssetName: "Testkauz", assetName: "Anderer Testkauz",
        retainedAssetName: "Testkauz", previousSlug: "strixfixture", slug: "strixchanged", websiteUrl: null } };
    },
    async applySpeciesRename(speciesId, proof, options) {
      calls.push(["save", speciesId, proof, options]);
      object = { ...object, revision: newRevision, data: { ...original, input: { ...original.input, german: "Anderer Testkauz", species: "changed" } } };
      return { applied: true, id, revision: newRevision, refreshConfirmed: true };
    },
  };
  const editor = createExplorerSpeciesEditor({ withClient: (fn) => fn(client, state) }), shown = await editor.get(id);
  const command = { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision, values: proposedValues };
  await assert.rejects(editor.preview(id, { ...command, values: { ...proposedValues, scientificNameUnlocked: false } }), { code: "species_identity_adapter_required" });
  state.status.connection = "offline";
  await assert.rejects(editor.preview(id, command), { code: "online_required" });
  state.status.connection = "online";
  assert.deepEqual(calls, []);
  const preview = await editor.preview(id, command);
  assert.deepEqual(calls, [["preview", id, { expectedRevision: oldRevision, values: proposedValues }, { requiredBinding: binding }]]);
  assert.ok(preview.rename); assert.ok(!JSON.stringify(preview).includes(confirmation));
  assert.deepEqual(preview.changes.map(change => change.key), ["scientificName", "assetName", "slug"]);
  assert.ok(preview.warnings.some(text => text.includes("IUCN-Zuordnung erneut prüfen")));
  assert.ok(preview.warnings.some(text => text.includes("intern unter „Testkauz“")));
  object.localPending = true;
  await assert.rejects(editor.save(id, { token: preview.token }), { code: "species_rename_pending" });
  object.localPending = false;
  const saved = await editor.save(id, { token: preview.token });
  assert.deepEqual(calls.at(-1), ["save", id, confirmation, { requiredBinding: binding }]);
  assert.equal(saved.renameApplied, true); assert.equal(saved.queued, false); assert.equal(saved.species.revision, newRevision);
  assert.equal(saved.species.id, id); assert.equal(saved.species.germanName, proposedValues.germanName);
  assert.equal(saved.externalPublication, "not-performed");
  await assert.rejects(editor.save(id, { token: preview.token }), { code: "review_required" });
  editor.close();
});

test("two real Explorer clients see the reviewed rename as a new revision of the same art", () => {
  const original = record();
  delete original.input.english;
  original.input.german = "Prüfkauz";
  original.assets.assetName = "Pruefkauz";
  original.editorial.websiteUrl = "https://www.fnwildlifetravel.de/wildlife/voegel/fixture-owl";
  return scoped(async ({ store, a, open }) => {
    const first = await open(), second = await open();
    const shown = await first.speciesEditor.get(original.id);
    const proposal = await first.speciesEditor.preview(shown.id, { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision,
      values: { ...values, germanName: "Korrektur-Testkauz", scientificName: "Strix correcta", scientificNameUnlocked: true } });
    assert.equal(proposal.rename, true);
    assert.deepEqual(proposal.changes.find(change => change.key === "englishName"), {
      key: "englishName", field: "Englischer Name", before: "Nicht erfasst", after: values.englishName,
    });
    assert.deepEqual(proposal.changes.find(change => change.key === "assetName"), {
      key: "assetName", field: "Medienordner für die Website", before: "Pruefkauz", after: "Korrektur-Testkauz",
    });
    assert.equal(proposal.changes.find(change => change.key === "slug").after, "strixcorrecta");
    assert.deepEqual(store.getObject(a.token, "species", shown.id).data, original);
    assert.equal((await second.speciesEditor.get(shown.id)).scientificName, shown.scientificName);

    const receipt = await first.speciesEditor.save(shown.id, { token: proposal.token });
    assert.equal(receipt.renameApplied, true); assert.equal(receipt.refreshConfirmed, true); assert.equal(receipt.queued, false);
    assert.equal(receipt.species.id, shown.id); assert.equal(receipt.species.scientificName, "Strix correcta");
    await second.refresh();
    const model = (await second.speciesWorkspace.read()).species.find(item => item.id === shown.id);
    assert.equal(model.germanName, "Korrektur-Testkauz");
    assert.equal(model.slug, "strixcorrecta");
    assert.equal(model.safeName, "Pruefkauz");
    const saved = store.getObject(a.token, "species", shown.id);
    assert.equal(saved.parentRevision, shown.revision);
    assert.equal(saved.data.editorial.websiteUrl, original.editorial.websiteUrl);
    assert.equal(saved.data.assessmentBinding, original.assessmentBinding);
    assert.deepEqual(saved.data.assets, original.assets);
    assert.equal(saved.approval, "draft");
    assert.equal(receipt.externalPublication, "not-performed");
  }, original);
});

test("rename confirms its committed revision even when refreshing the local cache fails", () => scoped(async ({ store, a, open }) => {
  let failPull = false, renamePosts = 0;
  const service = await open(undefined, { fetchImpl: async (url, options) => {
    if (failPull) throw new Error("Synthetic connection failure after rename");
    const response = await fetch(url, options);
    if (options?.method === "POST" && String(url).endsWith("/rename/apply")) {
      failPull = true;
      renamePosts++;
    }
    return response;
  } });
  const shown = await service.speciesEditor.get("fixture-owl");
  const plan = await service.speciesEditor.preview(shown.id, { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision,
    values: { ...values, germanName: "Korrektur-Testkauz", scientificName: "Strix correcta", scientificNameUnlocked: true } });
  const receipt = await service.speciesEditor.save(shown.id, { token: plan.token });
  const serverHead = store.getObject(a.token, "species", shown.id);
  assert.equal(receipt.renameApplied, true); assert.equal(receipt.refreshConfirmed, false); assert.equal(receipt.queued, false);
  assert.equal(receipt.species, null); assert.equal(receipt.revision, serverHead.revision);
  assert.equal(serverHead.data.input.species, "correcta");
  await assert.rejects(service.speciesEditor.save(shown.id, { token: plan.token }), { code: "review_required" });
  failPull = false;
  await service.refresh();
  assert.equal((await service.speciesEditor.get(shown.id)).revision, receipt.revision);
  assert.equal(renamePosts, 1);
}, { ...record(), input: { ...record().input, german: "Eulenprobe" }, assets: { ...record().assets, assetName: "Eulenprobe" } }));

test("German spelling correction keeps object, asset, website, generated source and assessment bindings", () => {
  const original = record();
  original.input.german = "Grosskauz";
  original.generated["Deutscher Name"] = "Grosskauz";
  original.assets.assetName = "Grosskauz";
  original.editorial.websiteUrl = "https://www.fnwildlifetravel.de/wildlife/voegel/fixture-owl";
  return scoped(async ({ store, a, open }) => {
    const service = await open(), shown = await service.speciesEditor.get(original.id);
    const proposal = await service.speciesEditor.preview(shown.id, { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision,
      values: { ...values, germanName: "Großkauz", size: original.input.size } });
    assert.deepEqual(proposal.changes, [{ key: "germanName", field: "Deutscher Name", before: "Grosskauz", after: "Großkauz" }]);
    assert.ok(proposal.warnings.some((item) => item.includes("Medienordner, Artkennung und Website-Adresse")));
    await service.speciesEditor.save(shown.id, { token: proposal.token });
    await service.sync();
    const latest = store.getObject(a.token, "species", shown.id);
    assert.deepEqual(latest.data, { ...original, input: { ...original.input, german: "Großkauz" } });
    assert.equal(latest.approval, "draft");
    const model = (await service.speciesWorkspace.read()).species.find(({ id }) => id === original.id);
    assert.equal(model.germanName, "Großkauz");
    assert.equal(model.assets.map.assetName, "Grosskauz");
    assert.ok(!model.fieldMismatches.some(({ field }) => field === "Deutscher Name"));
  }, original);
});

test("server transaction rechecks both the unchanged art identity and a newly colliding German display name", () => {
  const original = record();
  original.input.german = "Grosskauz"; original.assets.assetName = "Grosskauz";
  return scoped(async ({ store, a, open }) => {
    const service = await open(), shown = await service.speciesEditor.get(original.id);
    const proposal = await service.speciesEditor.preview(shown.id, { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision,
      values: { ...values, germanName: "Großkauz", size: original.input.size } });
    const other = record();
    const sameName = { ...other, id: "other-owl", input: { ...other.input, genus: "Athene", german: "GROẞKAUZ" },
      assets: { ...other.assets, assetName: "Andere Art" }, generated: { ...other.generated, URLSlug: "other-owl" } };
    store.createObject(a.token, { kind: "species", id: sameName.id, data: sameName });
    const baseRevision = store.getObject(a.token, "species", shown.id).revision;
    for (const [change, code] of [[{ german: "Großkauz" }, "species_name_exists"],
      [{ german: "Anderer Kauz" }, "species_identity_adapter_required"], [{ species: "other" }, "species_identity_adapter_required"]]) {
      assert.throws(() => store.submitChange(a.token, { changeId: "typed-rename-fixture", kind: "species", id: shown.id,
        baseRevision, data: { ...original, input: { ...original.input, ...change } } }), { code });
    }
    assert.equal(store.getObject(a.token, "species", shown.id).revision, baseRevision);
    await service.refresh();
    const latest = await service.speciesEditor.get(shown.id);
    await assert.rejects(service.speciesEditor.preview(shown.id, { sourceScope: latest.sourceScope, expectedEditRevision: latest.editRevision,
      values: { ...values, germanName: "Großkauz", size: original.input.size } }), { code: "species_name_exists" });
    await service.speciesEditor.save(shown.id, { token: proposal.token });
    await assert.rejects(service.sync(), { code: "species_name_exists" });
    assert.equal((await service.snapshot()).queuedChanges, 1);
    assert.equal(store.getObject(a.token, "species", shown.id).revision, baseRevision);
  }, original);
});

test("expired and closed preview capabilities cannot schedule later writes", async () => {
  let now = 0, writes = 0; const object = { kind: "species", id: "fixture-owl", revision: "version", data: record() };
  const client = { getObject: async () => object, editExistingObject: async () => { writes++; return object; } };
  const state = { status: { baseUrl: "https://fixture.example.org", projectId: "fixture", user: { id: "person" } }, permissions: { canRead: true, canEdit: true } };
  const editor = createExplorerSpeciesEditor({ withClient: (fn) => fn(client, state), clock: () => now, ttlMs: 10 });
  const shown = await editor.get(object.id), preview = await editor.preview(object.id, { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision, values });
  now = 10; await assert.rejects(editor.save(object.id, { token: preview.token }), { code: "review_required" });
  editor.close(); await assert.rejects(editor.get(object.id), { code: "client_closed" }); assert.equal(writes, 0);
});

test("rubric preview distinguishes additions, updates, removals and missing entries while drafts stay in the local queue", () => scoped(async ({ store, a, f, open }) => {
  const id = "fixture-owl";
  const original = store.getObject(a.token, "species", id);
  store.approveObject(a.token, "species", id, { expectedRevision: original.revision });
  await store.createUser(a.token, { username: "rubrics-reader", displayName: "Leser", password: f.password, role: "reader" });
  const reader = await store.login({ username: "rubrics-reader", password: f.password });
  const service = await open();
  const shown = await service.speciesEditor.get(id);
  assert.equal(shown.rubrics.length, 10);
  assert.deepEqual(shown.rubrics.find(({ id }) => id === "appearance"), { id: "appearance", title: "Aussehen", state: "active", text: "Synthetic article" });
  const base = { mode: "rubrics", sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision };
  const privateText = "Interne Recherche zum späteren Text";
  const updates = {
    appearance: { state: "in-preparation", text: privateText },
    migration: { state: "missing", text: "Noch keine Erkenntnisse" },
    habitat: { state: "active", text: "Alter, baumreicher Wald" },
    reproduction: { state: "not-relevant", text: "" },
  };
  const preview = await service.speciesEditor.preview(id, { ...base, values: updates });
  assert.equal(preview.mode, "rubrics");
  assert.equal(preview.missingCount, 7);
  assert.match(preview.warnings[0], /7 Rubriken fehlen/);
  assert.deepEqual(preview.changes.map(({ key, publicationChange, before, after }) => ({ key, publicationChange, before, after })), [
    { key: "appearance", publicationChange: "removed", before: "Synthetic article", after: null },
    { key: "habitat", publicationChange: "added", before: null, after: "Alter, baumreicher Wald" },
    { key: "migration", publicationChange: "unchanged", before: null, after: null },
    { key: "reproduction", publicationChange: "unchanged", before: null, after: null },
  ]);
  assert.ok(!JSON.stringify(preview).includes(privateText));
  assert.equal((await service.snapshot()).queuedChanges, 0);
  await assert.rejects(service.speciesEditor.save(id, { token: preview.token }), { code: "review_required" });
  const saved = await service.speciesEditor.save(id, { mode: "rubrics", token: preview.token });
  assert.equal(saved.queued, true); assert.equal(saved.mode, "rubrics"); assert.equal(saved.externalPublication, "not-performed");
  assert.deepEqual(saved.species.rubrics.find(({ id }) => id === "appearance")?.text, privateText);
  assert.equal(store.getObject(a.token, "species", id).data.editorialRubrics, undefined);
  const local = await service.get("species", id);
  assert.deepEqual(local.data.editorialRubrics, updates);
  assert.deepEqual(local.data.editorial, original.data.editorial);
  assert.deepEqual(local.data.assets, original.data.assets);
  await service.sync();
  const synced = store.getObject(a.token, "species", id);
  assert.deepEqual(synced.data.editorialRubrics, updates);
  const readerSection = () => store.catalog(reader.token).species.find(item => item.id === id)?.sections;
  assert.ok(readerSection().some(item => item.text === "Synthetic article"));
  assert.ok(!JSON.stringify(readerSection()).includes(privateText));
  const fresh = await service.speciesEditor.get(id);
  const revised = await service.speciesEditor.preview(id, { ...base, expectedEditRevision: fresh.editRevision,
    values: { habitat: { state: "active", text: "Junge Laubwälder" } } });
  assert.deepEqual(revised.changes, [{ key: "habitat", field: "Lebensraum", before: "Alter, baumreicher Wald", after: "Junge Laubwälder",
    beforeState: "active", afterState: "active", publicationChange: "updated" }]);
  const readerService = await open("rubrics-reader");
  assert.equal((await readerService.speciesEditor.get(id)).rubrics, undefined);
  await assert.rejects(readerService.speciesEditor.preview(id, { ...base, values: updates }), { code: "forbidden" });
}));

test("rubric preview rejects empty active text and does not turn an unchanged imported heading into an override", async () => {
  const object = { kind: "species", id: "fixture-owl", revision: "version", data: record() };
  const client = { getObject: async () => object };
  const state = { status: { baseUrl: "https://fixture.example.org", projectId: "fixture", user: { id: "person", role: "contributor", version: 1 } },
    permissions: { canRead: true, canEdit: true } };
  const editor = createExplorerSpeciesEditor({ withClient: (fn) => fn(client, state) });
  const shown = await editor.get(object.id), input = { mode: "rubrics", sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision };
  const preview = (values) => editor.preview(object.id, { ...input, values });
  await assert.rejects(preview({ habitat: { state: "active", text: " \n " } }), { code: "invalid_species_rubrics" });
  await assert.rejects(preview({ appearance: { state: "active", text: "Synthetic article" } }), { code: "no_changes" });
  const pending = await preview({ habitat: { state: "in-preparation", text: "Noch zu prüfen" } });
  state.status.user.version++;
  await assert.rejects(editor.save(object.id, { mode: "rubrics", token: pending.token }), { code: "project_changed" });
  assert.equal(object.data.editorialRubrics, undefined);
});
