import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createExplorerSharedProjectService } from "./explorer-service.mjs";
import { createSharedProjectHttp } from "./http.mjs";
import { fixture } from "./test-fixtures.mjs";

const automatic = { Kingdom: "Animalia", Phylum: "Chordata", Subphylum: "", Class: "Aves", Order: "Strigiformes", Family: "Strigidae" };
function record() {
  return { type: "fn-species-record", schemaVersion: 1, id: "fixture-owl",
    input: { german: "Testkäuzchen", english: "Synthetic owl", genus: "Strix", species: "fixture",
      size: "20 cm", weight: "400 g", life_expectancy: "1 Jahr" },
    generated: { ...automatic, URLSlug: "fixture-owl", "Assessment ID": 123 },
    taxonomyOverride: null, assessmentBinding: 123,
    assets: { assetName: "Testkaeuzchen", files: {}, overrides: {}, credits: null, portraitMetadata: { prompt: "Private synthetic" } },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
}

async function scoped(fn, { boundSpeciesCreation = false } = {}) {
  const f = fixture(), clients = [];
  let http;
  try {
    const { store, a, b } = await f.initialized();
    const original = store.createObject(a.token, { kind: "species", id: "fixture-owl", data: record(), boundSpeciesCreation,
      expectedProjectId: a.projectId, expectedUserId: a.user.id, expectedRole: a.user.role, expectedUserVersion: a.user.version });
    async function open(username = a.user.username) {
      if (!http) { http = createSharedProjectHttp({ store }); await http.listen(); }
      const service = createExplorerSharedProjectService({ filename: path.join(f.root, `lifecycle-${clients.length}.sqlite`),
        localStorageConfirmed: true, allowLoopbackHttp: true });
      clients.push(service);
      await service.connect({ baseUrl: `http://127.0.0.1:${http.server.address().port}`, username, password: f.password });
      return service;
    }
    function change(data, base = original.revision) {
      return store.submitChange(a.token, { changeId: randomUUID(), kind: "species", id: original.id, baseRevision: base, data }).object;
    }
    await fn({ f, store, a, b, original, change, open });
  } finally {
    for (const service of clients) await service.close();
    if (http) await http.close();
    f.cleanup();
  }
}

test("a historical manual restore compares only its own art fields and saves a new draft above the present state", () => scoped(({ store, a, b, original, change }) => {
  const nextData = record();
  nextData.input.size = "21 cm";
  nextData.editorialRubrics = { appearance: { state: "active", text: "Current appearance" } };
  const next = change(nextData);
  store.approveObject(a.token, "species", next.id, { expectedRevision: next.revision });
  const lifetime = store.speciesLifecycle;
  assert.deepEqual(lifetime.history(a.token, original.id).backups.map(({ revision, kind }) => [revision, kind]), [[original.revision, "species"]]);
  const input = { action: "restore-version", kind: "species", revision: original.revision, expectedRevision: next.revision };
  const preview = lifetime.preview(a.token, original.id, input);
  assert.deepEqual(preview.changes, [{ key: "size", label: "Größe", before: "21 cm", after: "20 cm" }]);
  assert.throws(() => lifetime.apply(b.token, original.id, { confirmation: preview.confirmation }), { code: "review_required" });
  const saved = lifetime.apply(a.token, original.id, { confirmation: preview.confirmation }).object;
  assert.equal(saved.parentRevision, next.revision);
  assert.equal(saved.approval, "draft");
  assert.equal(saved.approvedRevision, next.revision);
  assert.deepEqual(saved.data, { ...next.data, input: { ...next.data.input, size: "20 cm" } });
  assert.throws(() => lifetime.apply(a.token, original.id, { confirmation: preview.confirmation }), { code: "review_required" });
  assert.throws(() => lifetime.preview(a.token, original.id, input), { code: "object_changed" });
}));

test("archive removes active and reader projections, reserves the identity, survives restart and restores only as draft", () => scoped(async ({ f, store, a, original }) => {
  await store.createUser(a.token, { username: "fixture-reader", displayName: "Reader", password: f.password, role: "reader" });
  const reader = (await store.login({ username: "fixture-reader", password: f.password })).token;
  store.approveObject(a.token, "species", original.id, { expectedRevision: original.revision });
  const lifetime = store.speciesLifecycle;
  assert.equal(store.readerCatalog(reader).species.length, 1);
  assert.throws(() => lifetime.history(reader, original.id), { code: "forbidden" });
  assert.throws(() => lifetime.archives(reader), { code: "forbidden" });
  const preview = lifetime.preview(a.token, original.id, { action: "archive", expectedRevision: original.revision });
  assert.equal(store.readerCatalog(reader).species.length, 1);
  assert.throws(() => lifetime.apply(reader, original.id, { confirmation: preview.confirmation }), { code: "forbidden" });
  const archived = lifetime.apply(a.token, original.id, { confirmation: preview.confirmation });
  assert.equal(archived.archived.revision, original.revision);
  assert.deepEqual(store.readerCatalog(reader).species, []);
  assert.equal(store.listObjects(a.token).length, 0);
  assert.throws(() => store.getObject(a.token, "species", original.id), { code: "species_archived" });
  assert.throws(() => store.getObject(reader, "species", original.id), { code: "object_not_found" });
  assert.throws(() => store.createObject(a.token, { kind: "species", id: original.id, data: original.data }), { code: "object_exists" });
  const otherData = { ...original.data, id: "another-owl" };
  assert.throws(() => store.createObject(a.token, { kind: "species", id: otherData.id, data: otherData }), { code: "species_identity_exists" });
  store.close();
  const reopened = f.open();
  assert.equal(reopened.speciesLifecycle.archives(a.token).archives[0].germanName, "Testkäuzchen");
  const restore = reopened.speciesLifecycle.preview(a.token, original.id, { action: "restore-archive", expectedRevision: original.revision });
  const restored = reopened.speciesLifecycle.apply(a.token, original.id, { confirmation: restore.confirmation }).object;
  assert.deepEqual(restored.data, original.data);
  assert.equal(restored.parentRevision, original.revision);
  assert.equal(restored.approval, "draft");
  assert.deepEqual(reopened.readerCatalog(reader).species, []);
  assert.deepEqual(reopened.speciesLifecycle.archives(a.token).archives, []);
}));

test("history restores today's automatic taxonomy and leaves current assessment data and media in place", () => scoped(({ f, store, a, original }) => {
  const nextData = record(), overrideData = { ...automatic, Family: "Synthetic" };
  nextData.taxonomyOverride = { fields: overrideData, automaticFields: { ...automatic, Family: "Updated" }, reason: "Synthetic override", updatedAt: new Date().toISOString() };
  nextData.generated = { ...nextData.generated, ...overrideData, "Assessment ID": 789 };
  nextData.assets.overrides = { map: { protectedFromPipeline: true } };
  const nextRevision = randomUUID();
  const db = new DatabaseSync(f.filename);
  try {
    db.prepare("INSERT INTO versions VALUES ('species',?,?,?,?,?,?,?)")
      .run(original.id, nextRevision, 2, original.revision, JSON.stringify(nextData), a.user.id, new Date().toISOString());
    db.prepare("UPDATE objects SET current_revision=? WHERE id=?").run(nextRevision, original.id);
  } finally { db.close(); }
  const life = store.speciesLifecycle;
  const preview = life.preview(a.token, original.id, { action: "restore-version", kind: "taxonomy", revision: original.revision, expectedRevision: nextRevision });
  assert.deepEqual(preview.changes.filter(entry => entry.key === "Family"), [{ key: "Family", label: "Familie", before: "Synthetic", after: "Updated" }]);
  const result = life.apply(a.token, original.id, { confirmation: preview.confirmation }).object.data;
  assert.equal(result.taxonomyOverride, null);
  assert.equal(result.generated.Family, "Updated");
  assert.equal(result.generated["Assessment ID"], 789);
  assert.deepEqual(result.assets, nextData.assets);
}));

test("desktop and real project HTTP keep an offline local edit and reject cross-account review", () => scoped(async ({ store, a, b, original, open }) => {
  const service = await open();
  assert.equal((await service.capabilities()).speciesLifecycle, 1);
  const shown = await service.speciesEditor.get(original.id);
  const preview = await service.speciesLifecycle.preview(original.id, { action: "archive", expectedRevision: original.revision, sourceScope: shown.sourceScope });
  const other = await open(b.user.username);
  await assert.rejects(other.speciesLifecycle.apply(original.id, { token: preview.token }), { code: "review_required" });
  const pending = record();
  pending.input.size = "99 cm";
  await service.editExisting("species", original.id, { expectedEditRevision: shown.editRevision, data: pending });
  await assert.rejects(service.speciesLifecycle.apply(original.id, { token: preview.token }), { code: "species_lifecycle_pending" });
  assert.equal((await service.snapshot()).queuedChanges, 1);
  assert.equal(store.getObject(a.token, "species", original.id).data.input.size, "20 cm");
  await service.sync();
  const latest = await service.speciesEditor.get(original.id);
  const accepted = await service.speciesLifecycle.preview(original.id, { action: "archive", expectedRevision: latest.revision, sourceScope: latest.sourceScope });
  const earlier = await other.speciesEditor.get(original.id), offlineEdit = record();
  offlineEdit.input.english = "Offline edit from the other PC";
  await other.editExisting("species", original.id, { expectedEditRevision: earlier.editRevision, data: offlineEdit });
  const archived = await service.speciesLifecycle.apply(original.id, { token: accepted.token });
  assert.equal(archived.refreshConfirmed, true);
  assert.deepEqual((await service.snapshot()).objects, []);
  const blocked = await other.sync();
  assert.equal(blocked.queuedChanges, 1);
  assert.equal(blocked.status.lastError, "species_archived");
  const entries = await service.speciesLifecycle.archives();
  assert.equal(entries.archives[0].id, original.id);
  const recover = await service.speciesLifecycle.preview(original.id, { action: "restore-archive", expectedRevision: latest.revision, sourceScope: latest.sourceScope });
  assert.equal((await service.speciesLifecycle.apply(original.id, { token: recover.token })).refreshConfirmed, true);
  assert.equal((await service.speciesEditor.get(original.id)).manual.size, "99 cm");
  assert.equal((await other.sync()).conflictCount, 1);
}));

test("current own creation cancellation works through real Explorer and HTTP and retains the archived draft", () => scoped(async ({ store, a, b, original, open }) => {
  const service = await open(), other = await open(b.user.username);
  assert.equal((await service.capabilities()).speciesCreationCancellation, 1);
  const shown = await service.speciesEditor.get(original.id), foreign = await other.speciesEditor.get(original.id);
  const action = { action: "abort-creation", expectedRevision: original.revision };
  await assert.rejects(other.speciesLifecycle.preview(original.id, { ...action, sourceScope: foreign.sourceScope }), { code: "species_creation_not_abortable" });
  const review = await service.speciesLifecycle.preview(original.id, { ...action, sourceScope: shown.sourceScope });
  assert.equal(store.getObject(a.token, "species", original.id).revision, original.revision);
  const result = await service.speciesLifecycle.apply(original.id, { token: review.token });
  assert.equal(result.action, action.action);
  assert.equal(result.refreshConfirmed, true);
  assert.throws(() => store.getObject(a.token, "species", original.id), { code: "species_archived" });
  const [archived] = (await service.speciesLifecycle.archives()).archives;
  assert.equal(archived.id, original.id);
  const restore = await service.speciesLifecycle.preview(original.id, { action: "restore-archive",
    expectedRevision: archived.revision, sourceScope: shown.sourceScope });
  await service.speciesLifecycle.apply(original.id, { token: restore.token });
  assert.deepEqual(store.getObject(a.token, "species", original.id).data, original.data);
  assert.throws(() => store.speciesLifecycle.preview(a.token, original.id, { ...action,
    expectedRevision: store.getObject(a.token, "species", original.id).revision }), { code: "species_creation_not_abortable" });
}, { boundSpeciesCreation: true }));

test("approval at the same revision and later edits both block a pending creation abort", async () => {
  await scoped(({ store, a, b, original }) => {
    const life = store.speciesLifecycle, action = { action: "abort-creation", expectedRevision: original.revision };
    const review = life.preview(a.token, original.id, action);
    store.approveObject(b.token, "species", original.id, { expectedRevision: original.revision });
    assert.throws(() => life.apply(a.token, original.id, { confirmation: review.confirmation }), { code: "species_creation_not_abortable" });
    assert.equal(store.getObject(a.token, "species", original.id).approvedRevision, original.revision);
  }, { boundSpeciesCreation: true });
  await scoped(({ store, a, b, original }) => {
    const life = store.speciesLifecycle, action = { action: "abort-creation", expectedRevision: original.revision };
    const review = life.preview(a.token, original.id, action), data = structuredClone(original.data);
    data.input.size = "21 cm";
    const update = store.submitChange(b.token, { changeId: randomUUID(), kind: "species", id: original.id,
      baseRevision: original.revision, data }).object;
    assert.throws(() => life.apply(a.token, original.id, { confirmation: review.confirmation }), { code: "object_changed" });
    assert.throws(() => life.preview(a.token, original.id, { ...action, expectedRevision: update.revision }), { code: "species_creation_not_abortable" });
    assert.equal(store.getObject(a.token, "species", original.id).revision, update.revision);
  }, { boundSpeciesCreation: true });
});
