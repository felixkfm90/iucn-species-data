import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createSharedProjectClient } from "./client.mjs";
import { createSharedProjectHttp } from "./http.mjs";
import { normalMediaBinding } from "./normal-media.mjs";
import { readerEditorialFromProjection } from "./species-editorial-data.mjs";
import { generatedGeneral, validateSpeciesRecord } from "./species-record.mjs";
import { fixture } from "./test-fixtures.mjs";

const speciesId = "testkauz";
function record() {
  const generated = { "Deutscher Name": "Testkauz", "Wissenschaftlicher Name": "Strix fixture", "Englischer Name": "Fixture owl",
    Genus: "Strix", Species: "fixture", URLSlug: "strixfixture", Family: "Strigidae", "Assessment ID": 1234 };
  const block = generatedGeneral(generated);
  return { type: "fn-species-record", schemaVersion: 1, id: speciesId, generated,
    input: { german: "Testkauz", english: "Fixture owl", genus: "Strix", species: "fixture",
      size: "20 cm", weight: "400 g", life_expectancy: "10 Jahre", retained: { field: true } },
    taxonomyOverride: { reason: "Private note", fields: { Family: "Strigidae" } }, assessmentBinding: { id: 1234, taxon: "Strix fixture" },
    assets: { assetName: "Testkauz", files: {
      "map.jpg": { id: "map", bytes: 42, mimeType: "image/jpeg", sha256: "a".repeat(64), url: "https://example.org/Testkauz/map.jpg" },
    }, overrides: { map: { source: "Original source" } }, credits: { german_name: "Testkauz" }, portraitMetadata: { germanName: "Testkauz" } },
    editorial: { websiteUrl: "https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/strixfixture",
      sections: [{ id: "general", title: "Allgemein", text: `Eigener redaktioneller Absatz\n\n${block}`, intentionallyEmpty: false }],
      gallery: [], generalSectionId: "general", embeddedGeneralText: block } };
}
function renameValues(changes = {}) {
  return { germanName: "Korrigierter Kauz", englishName: "Regional owl", scientificName: "Strix revised",
    size: "21 cm", weight: "400 g", lifeExpectancy: "10 Jahre", scientificNameUnlocked: true, ...changes };
}

async function scoped(fn) {
  const f = fixture(), clients = [];
  let http;
  try {
    const { store, a, b } = await f.initialized();
    const original = store.createObject(a.token, { kind: "species", id: speciesId, data: record() });
    async function open(user = a) {
      if (!http) { http = createSharedProjectHttp({ store }); await http.listen(); }
      const client = createSharedProjectClient({ filename: path.join(f.root, `rename-pc-${clients.length}.sqlite`),
        localStorageConfirmed: true, allowLoopbackHttp: true });
      clients.push(client);
      await client.connect({ baseUrl: `http://127.0.0.1:${http.server.address().port}`, username: user.user.username, password: f.password });
      return client;
    }
    await fn({ f, store, a, b, original, open });
  } finally {
    for (const client of clients) await client.close();
    if (http) await http.close();
    f.cleanup();
  }
}

test("a shared rename binds its exact expected revision, preserves media and authored text, and creates an unapproved new version", () =>
  scoped(async ({ f, store, a, b, original }) => {
    await store.createUser(a.token, { username: "fixture-reader", displayName: "Reader", password: f.password, role: "reader" });
    const reader = (await store.login({ username: "fixture-reader", password: f.password })).token;
    store.approveObject(a.token, "species", speciesId, { expectedRevision: original.revision });
    const rename = store.speciesRename;
    assert.throws(() => rename.preview(reader, speciesId, { expectedRevision: original.revision, values: renameValues() }), { code: "forbidden" });
    assert.throws(() => rename.preview(a.token, speciesId, { expectedRevision: original.revision,
      values: renameValues({ scientificNameUnlocked: false }) }), { code: "scientific_name_locked" });
    const review = rename.preview(a.token, speciesId, { expectedRevision: original.revision, values: renameValues() });
    assert.deepEqual(review.bindings, { previousAssetName: "Testkauz", retainedAssetName: "Testkauz", assetName: "Korrigierter Kauz",
      previousSlug: "strixfixture", slug: "strixrevised", websiteUrl: original.data.editorial.websiteUrl });
    assert.equal(store.getObject(a.token, "species", speciesId).revision, original.revision);
    assert.throws(() => rename.apply(b.token, speciesId, { confirmation: review.confirmation }), { code: "review_required" });
    const result = rename.apply(a.token, speciesId, { confirmation: review.confirmation });
    assert.equal(result.applied, true);
    assert.equal(result.id, speciesId);
    const renamed = result.object;
    assert.equal(renamed.parentRevision, original.revision);
    assert.equal(renamed.approvedRevision, original.revision);
    assert.equal(renamed.approval, "draft");
    assert.equal(renamed.data.input.german, "Korrigierter Kauz");
    assert.deepEqual(renamed.data.input.retained, original.data.input.retained);
    assert.equal(renamed.data.generated.URLSlug, "strixrevised");
    assert.equal(renamed.data.generated["Wissenschaftlicher Name"], "Strix revised");
    assert.deepEqual(renamed.data.assessmentBinding, original.data.assessmentBinding);
    assert.deepEqual(renamed.data.taxonomyOverride, original.data.taxonomyOverride);
    assert.deepEqual(renamed.data.assets, original.data.assets);
    assert.deepEqual(normalMediaBinding(renamed.data, { projectId: a.projectId, slot: "map.jpg" }),
      normalMediaBinding(original.data, { projectId: a.projectId, slot: "map.jpg" }));
    assert.equal(renamed.data.editorial.sections[0].text, `Eigener redaktioneller Absatz\n\n${generatedGeneral(renamed.data.generated)}`);
    assert.equal(store.getObject(reader, "species", speciesId).data.input.german, "Testkauz");
    assert.equal(renamed.data.editorial.websiteUrl, original.data.editorial.websiteUrl);
    store.close();
    const resumed = f.open();
    const replayed = resumed.speciesRename.apply(a.token, speciesId, { confirmation: review.confirmation });
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.revision, renamed.revision);
    assert.equal(resumed.getObject(a.token, "species", speciesId).ordinal, 2);
  }));

test("reserved older and proposed identities prevent accidental takeover of public paths and active or archived records", () =>
  scoped(({ store, a, original }) => {
    const preview = store.speciesRename.preview(a.token, speciesId, { expectedRevision: original.revision, values: renameValues() });
    const saved = store.speciesRename.apply(a.token, speciesId, { confirmation: preview.confirmation }).object;
    function duplicate({ id, german, genus, species, slug, assetName = german }) {
      const candidate = record();
      candidate.id = id;
      Object.assign(candidate.input, { german, genus, species });
      candidate.assets.assetName = assetName;
      Object.assign(candidate.generated, { "Deutscher Name": german, "Wissenschaftlicher Name": `${genus} ${species}`, URLSlug: slug, Genus: genus, Species: species });
      candidate.editorial = { ...candidate.editorial, websiteUrl: null, sections: [], generalSectionId: null, embeddedGeneralText: null };
      return store.createObject(a.token, { kind: "species", id, data: candidate });
    }
    assert.throws(() => duplicate({ id: "other-test", german: "Neuer Kauz", genus: "Strix", species: "fixture", slug: "othertest" }), { code: "species_identity_exists" });
    assert.throws(() => duplicate({ id: "other-test", german: "Neuer Kauz", genus: "Strix", species: "other", slug: "strixfixture" }), { code: "species_slug_exists" });
    assert.throws(() => duplicate({ id: "other-test", german: "Testkauz", genus: "Strix", species: "other", slug: "strixother" }), { code: "species_asset_exists" });
    assert.throws(() => duplicate({ id: "other-test", german: "Korrigierter Kauz.", genus: "Strix", species: "other",
      slug: "strixother", assetName: "Anderer Ordner" }), { code: "species_asset_exists" });
    const alternate = duplicate({ id: "other-test", german: "Neuer Kauz", genus: "Strix", species: "other", slug: "strixother" });
    const archive = store.speciesLifecycle.preview(a.token, alternate.id, { action: "archive", expectedRevision: alternate.revision });
    store.speciesLifecycle.apply(a.token, alternate.id, { confirmation: archive.confirmation });
    assert.throws(() => store.speciesRename.preview(a.token, speciesId, { expectedRevision: saved.revision,
      values: renameValues({ germanName: "Neuer Kauz" }) }), { code: "species_name_exists" });
    const restoreName = store.speciesRename.preview(a.token, speciesId, { expectedRevision: saved.revision,
      values: renameValues({ germanName: "Testkauz", scientificName: "Strix fixture" }) });
    const reverted = store.speciesRename.apply(a.token, speciesId, { confirmation: restoreName.confirmation }).object;
    assert.equal(reverted.data.input.german, "Testkauz");
    const removal = store.speciesLifecycle.preview(a.token, speciesId, { action: "archive", expectedRevision: reverted.revision });
    store.speciesLifecycle.apply(a.token, speciesId, { confirmation: removal.confirmation });
    const recovery = store.speciesLifecycle.preview(a.token, speciesId, { action: "restore-archive", expectedRevision: reverted.revision });
    const restored = store.speciesLifecycle.apply(a.token, speciesId, { confirmation: recovery.confirmation }).object;
    assert.deepEqual(restored.data, reverted.data);
    assert.equal(restored.parentRevision, reverted.revision);
  }));

test("real HTTP requires exact case-specific review and treats unseen offline edits as a conflict rather than overwriting renamed identity", () =>
  scoped(async ({ store, a, b, original, open }) => {
    const editor = await open(a), remote = await open(b);
    assert.equal((await editor.capabilities()).speciesRename, 1);
    const oldEdit = { ...original.data, input: { ...original.data.input, size: "99 cm" } };
    await remote.editExistingObject("species", speciesId, oldEdit);
    const preview = await editor.previewSpeciesRename(speciesId, { expectedRevision: original.revision, values: renameValues() });
    assert.equal(preview.species.id, speciesId);
    assert.equal((await editor.applySpeciesRename(speciesId, preview.confirmation)).refreshConfirmed, true);
    assert.equal((await editor.getObject("species", speciesId)).data.input.german, "Korrigierter Kauz");
    await assert.rejects(editor.previewSpeciesRename(speciesId, { expectedRevision: original.revision, values: renameValues() }), { code: "object_changed" });
    const synchronized = await remote.sync();
    assert.equal(synchronized.conflicts, 1);
    assert.equal(store.getObject(a.token, "species", speciesId).data.input.german, "Korrigierter Kauz");
    const current = store.getObject(a.token, "species", speciesId);
    assert.throws(() => store.speciesRename.preview(a.token, speciesId, { expectedRevision: current.revision,
      values: renameValues({ germanName: "Noch ein Name" }) }), { code: "species_lifecycle_conflict" });
  }));

test("a concurrent change invalidates an open rename plan and persists with no alias or rename receipt", () =>
  scoped(({ store, a, original }) => {
    const preview = store.speciesRename.preview(a.token, speciesId, { expectedRevision: original.revision, values: renameValues() });
    const edit = store.submitChange(a.token, { changeId: randomUUID(), kind: "species", id: speciesId,
      baseRevision: original.revision, data: { ...original.data, input: { ...original.data.input, weight: "444 g" } } });
    assert.throws(() => store.speciesRename.apply(a.token, speciesId, { confirmation: preview.confirmation }), { code: "object_changed" });
    assert.equal(store.getObject(a.token, "species", speciesId).revision, edit.object.revision);
    assert.deepEqual(store.speciesRename.reservations(null), []);
  }));

test("schema-2 editorial sources, original normal bytes metadata, and the exact published page binding survive rename", () =>
  scoped(({ f, store, a, original }) => {
    const data = original.data, hash = "a".repeat(64), revision = randomUUID();
    const editorial = readerEditorialFromProjection({ kind: "page-editorial-projection", schemaVersion: 1, websiteUrl: data.editorial.websiteUrl,
      title: "Geprüfte Fachseite", introduction: [{ type: "paragraph", text: "Unveränderte Einleitung" }],
      sections: [{ id: "general", kind: "general-module", title: "Allgemein", requested: false, blocks: [], sources: [], emptyDecision: null },
        { id: "habitat", kind: "editorial", title: "Lebensraum", requested: true,
          blocks: [{ type: "numbered-list", items: ["Ausgangstext"] }], sources: [], emptyDecision: null },
        { id: "map", kind: "map-module", title: "Verbreitungskarte", requested: false, blocks: [], sources: [], emptyDecision: null }],
      sources: [{ id: "same-source", label: "Gemeinsame Fachquelle", sha256: hash }], galleryRequested: false, gallery: [],
      normalAssets: { portrait: null, credits: null, spectrogram: null, sound: null,
        map: { id: "map", projectId: a.projectId, sha256: hash, bytes: 42, mimeType: "image/jpeg", attribution: "Original map receipt" } },
      sourceBindings: { projectId: a.projectId,
        page: { objectId: `fn-species-page-${hash}`, objectRevision: randomUUID(), dataRevision: hash, contentHash: hash, imagesHash: hash, dataHash: hash },
        species: { id: speciesId, objectRevision: original.revision, dataHash: hash, sourceHash: hash } },
      readerApproved: false, externalPublication: "not-performed" });
    const rich = validateSpeciesRecord({ ...data, schemaVersion: 2, editorial }, speciesId);
    store.approveObject(a.token, "species", speciesId, { expectedRevision: original.revision });
    const db = new DatabaseSync(f.filename);
    try {
      db.prepare("INSERT INTO versions VALUES ('species',?,?,?,?,?,?,?)")
        .run(speciesId, revision, 2, original.revision, JSON.stringify(rich), a.user.id, new Date().toISOString());
      db.prepare("UPDATE objects SET current_revision=? WHERE id=?").run(revision, speciesId);
    } finally { db.close(); }
    const review = store.speciesRename.preview(a.token, speciesId, { expectedRevision: revision, values: renameValues() });
    const renamed = store.speciesRename.apply(a.token, speciesId, { confirmation: review.confirmation }).object;
    assert.equal(renamed.approvedRevision, original.revision);
    assert.deepEqual(renamed.data.editorial, editorial);
    assert.deepEqual(renamed.data.assets, data.assets);
  }));
