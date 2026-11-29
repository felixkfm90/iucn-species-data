import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fixture } from "./test-fixtures.mjs";
import { editorialIntegrationFixture } from "./editorial-integration-fixtures.mjs";
import { fingerprint } from "../page-authoring/contract.mjs";
import { pageAuthoringTargetPath } from "../page-authoring/model.mjs";
import { importPageAuthoringAsDraft } from "../page-authoring/shared.mjs";
import { speciesPageSourceHash } from "./species-editorial.mjs";
import { validateWebsiteTextReservationInput, validateWebsiteTextReservationRecord, WEBSITE_TEXT_RESERVATION_PREFIX } from "./website-text-reservations.mjs";

const collectionId = "a".repeat(24), otherCollection = "b".repeat(24);
const proofHash = fingerprint("Synthetic verified website receipt");
const changed = { code: "website_text_reservation_changed", status: 409 };
const busy = { code: "website_text_reservation_busy", status: 409 };
const inputError = { code: "invalid_website_text_reservation", status: 400 };
const scope = ({ operationId, collectionId, path }) => ({ operationId, collectionId, path });
const action = (kind, input, extra) => ({ action: kind, ...scope(input), ...extra });
const result = (input, state) => ({ ...scope(input), state });

function preparePage(store, actor, options, { approved = true, storedUrl, omitGenerated = false, publicAssetName } = {}) {
  const seedStore = omitGenerated ? { createObject: (token, input) => store.createObject(token, input.kind === "species"
    ? { ...input, data: { ...input.data, generated: null } } : input) } : store;
  const { speciesObject, pageObject } = editorialIntegrationFixture(seedStore, actor, options);
  const data = structuredClone(pageObject.data);
  if (storedUrl) {
    data.document.sources = [{ id: "public-fn-artseite", label: "Öffentliche Website", url: storedUrl }];
  }
  if (omitGenerated) {
    const hash = speciesPageSourceHash(speciesObject.data);
    data.document.species.dataSha256 = hash;
    data.document.species.revision = `species-${hash}`;
  }
  if (publicAssetName) data.document.species.assetName = publicAssetName;
  if (storedUrl || omitGenerated || publicAssetName) {
    data.contentHash = fingerprint(data.document);
    data.revision = fingerprint([data.revision, data.contentHash]);
  }
  const decision = { revision: data.revision, contentHash: data.contentHash, imagesHash: data.imagesHash,
    reportHash: fingerprint("Synthetic report"), previewHash: fingerprint("Synthetic preview"),
    review: { texts: true, images: true, layout: true }, missingAltAcknowledged: [] };
  const approvalHash = fingerprint(decision);
  const page = approved ? store.submitChange(actor.token, { kind: "page", id: pageObject.id, baseRevision: pageObject.revision,
    changeId: randomUUID(), data: { ...data, approval: { ...decision, approvalHash }, adoptUnlinkedApprovals: true } }).object : pageObject;
  return { page, species: speciesObject, request: { action: "acquire", operationId: randomUUID(), collectionId,
    path: pageAuthoringTargetPath(data.document), approvalId: randomUUID(), pageObjectId: page.id, pageRevision: page.revision, approvalHash,
    speciesId: speciesObject.id, speciesRevision: speciesObject.revision } };
}

async function project(t) {
  const f = fixture();
  t.after(() => f.cleanup());
  let time = 1_795_286_400_000;
  const clock = () => time;
  const { store, a, b } = await f.initialized({ clock });
  return { store, a, b, clock, f, advance(ms) { time += ms; } };
}

test("two SQLite connections and accounts cannot acquire the same path or collection; independent pages can proceed", async t => {
  const { store, a, b, f, clock } = await project(t);
  const follower = f.open({ clock });
  assert.equal(store.websiteTextReservations, 1);
  const { request } = preparePage(store, a);
  const second = preparePage(store, b, { id: "fixture-eagle", pageId: "fixture-eagle-page", epithet: "eagle", commonName: "Testadler" }).request;
  assert.deepEqual(store.websiteTextReservation(a.token, request), result(request, "reserved"));
  assert.deepEqual(follower.websiteTextReservation(a.token, request), result(request, "reserved"));
  const samePath = { ...request, operationId: randomUUID(), approvalId: randomUUID(), collectionId: otherCollection };
  assert.throws(() => follower.websiteTextReservation(b.token, samePath), busy);
  assert.throws(() => follower.websiteTextReservation(b.token, second), busy);
  assert.throws(() => follower.websiteTextReservation(b.token, action("mark", request)), changed);
  const independent = { ...second, collectionId: otherCollection };
  assert.deepEqual(follower.websiteTextReservation(b.token, independent), result(independent, "reserved"));
  assert.deepEqual(store.websiteTextReservation(a.token, action("mark", request)), result(request, "writing"));
  assert.deepEqual(follower.websiteTextReservation(a.token, action("assert", request)), result(request, "writing"));
  assert.throws(() => follower.websiteTextReservation(a.token, action("mark", request)), changed);
  assert.throws(() => store.websiteTextReservation(a.token, action("cancel", request)), changed);
  assert.throws(() => store.websiteTextReservation(b.token, action("finish", request, { outcome: "published", proofHash })), changed);
});

test("a writing lock survives expiry and a service restart, and only the exact owned proof releases it", async t => {
  const { store, a, b, clock, advance, f } = await project(t);
  const { request } = preparePage(store, a);
  store.websiteTextReservation(a.token, request);
  store.websiteTextReservation(a.token, action("mark", request));
  store.close();
  advance(30 * 60_000);
  const reopened = f.open({ clock });
  const competitor = { ...request, operationId: randomUUID(), approvalId: randomUUID() };
  assert.throws(() => reopened.websiteTextReservation(b.token, competitor), busy);
  assert.throws(() => reopened.websiteTextReservation(a.token, action("cancel", request)), changed);
  assert.throws(() => reopened.websiteTextReservation(a.token, action("finish", request, { outcome: "published" })), inputError);
  assert.throws(() => reopened.websiteTextReservation(b.token, competitor), busy);
  const finish = action("finish", request, { outcome: "published", proofHash });
  assert.deepEqual(reopened.websiteTextReservation(a.token, finish), result(request, "published"));
  assert.deepEqual(reopened.websiteTextReservation(a.token, finish), result(request, "published"));
  assert.throws(() => reopened.websiteTextReservation(a.token, { ...finish, proofHash: fingerprint("Competing receipt") }), changed);
  assert.throws(() => reopened.websiteTextReservation(a.token, { ...finish, outcome: "unchanged" }), changed);
  assert.throws(() => reopened.websiteTextReservation(a.token, request), changed);
  assert.deepEqual(reopened.websiteTextReservation(b.token, competitor), result(competitor, "reserved"));

  const db = new DatabaseSync(f.filename, { readOnly: true });
  try {
    const stored = db.prepare("SELECT value FROM meta WHERE key=?").get(`${WEBSITE_TEXT_RESERVATION_PREFIX}operation:${request.operationId}`);
    const record = validateWebsiteTextReservationRecord(JSON.parse(stored.value));
    assert.equal(record.actorId, a.user.id);
    assert.equal(record.state, "published");
    assert.equal(record.proofHash, proofHash);
    assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
  } finally { db.close(); }
});

test("a proven partial checkpoint releases both locks and consumes the approval even after a service restart", async t => {
  const { store, a, b, f, clock, advance } = await project(t);
  const { request } = preparePage(store, a);
  const partial = action("finish", request, { outcome: "partial", proofHash });
  const copy = { ...request, operationId: randomUUID() };
  const next = { ...copy, approvalId: randomUUID() };
  assert.equal(store.websiteGalleryPartialReorder, 1);
  store.websiteTextReservation(a.token, request);
  assert.throws(() => store.websiteTextReservation(a.token, partial), changed);
  store.websiteTextReservation(a.token, action("mark", request));
  assert.throws(() => store.websiteTextReservation(b.token, partial), changed);
  assert.throws(() => store.websiteTextReservation(a.token, { ...partial, path: `/wildlife/afrika/${request.speciesId}` }), changed);
  assert.throws(() => store.websiteTextReservation(a.token, { ...partial, proofHash: null }), inputError);
  assert.throws(() => store.websiteTextReservation(b.token, next), busy);
  assert.deepEqual(store.websiteTextReservation(a.token, partial), result(request, "partial"));
  store.close();
  advance(30 * 60_000);
  const reopened = f.open({ clock });
  assert.throws(() => reopened.websiteTextReservation(a.token, request), changed);
  assert.throws(() => reopened.websiteTextReservation(a.token, copy), changed);
  assert.throws(() => reopened.websiteTextReservation(a.token, action("mark", request)), changed);
  assert.throws(() => reopened.websiteTextReservation(a.token, action("assert", request)), changed);
  assert.throws(() => reopened.websiteTextReservation(a.token, { ...partial, proofHash: fingerprint("another checkpoint") }), changed);
  assert.throws(() => reopened.websiteTextReservation(a.token, { ...partial, outcome: "published" }), changed);
  assert.deepEqual(reopened.websiteTextReservation(b.token, next), result(next, "reserved"));
  assert.deepEqual(reopened.websiteTextReservation(a.token, partial), result(request, "partial"));
  assert.deepEqual(reopened.websiteTextReservation(b.token, action("mark", next)), result(next, "writing"));

  const reader = new DatabaseSync(f.filename, { readOnly: true });
  try {
    const row = reader.prepare("SELECT value FROM meta WHERE key=?").get(`${WEBSITE_TEXT_RESERVATION_PREFIX}operation:${request.operationId}`);
    const record = validateWebsiteTextReservationRecord(JSON.parse(row.value));
    assert.equal(record.state, "partial");
    assert.equal(record.proofHash, proofHash);
    assert.throws(() => validateWebsiteTextReservationRecord({ ...record, proofHash: null }), changed);
  } finally { reader.close(); }
});

test("only pre-write reservations expire and old unchanged recovery leaves a newer lock in place", async t => {
  const { store, a, b, advance } = await project(t);
  const { request } = preparePage(store, a);
  store.websiteTextReservation(a.token, request);
  assert.throws(() => store.websiteTextReservation(a.token, action("finish", request, { outcome: "published", proofHash })), changed);
  assert.throws(() => store.websiteTextReservation(a.token, action("assert", request)), changed);
  advance(10 * 60_000);
  assert.throws(() => store.websiteTextReservation(a.token, action("mark", request)), changed);
  const next = { ...request, operationId: randomUUID(), approvalId: randomUUID() };
  assert.deepEqual(store.websiteTextReservation(b.token, next), result(next, "reserved"));
  assert.deepEqual(store.websiteTextReservation(a.token, action("cancel", request)), result(request, "cancelled"));
  const unchanged = action("finish", request, { outcome: "unchanged", proofHash });
  assert.deepEqual(store.websiteTextReservation(a.token, unchanged), result(request, "unchanged"));
  assert.deepEqual(store.websiteTextReservation(a.token, unchanged), result(request, "unchanged"));
  assert.throws(() => store.websiteTextReservation(a.token, { ...request, operationId: randomUUID(), approvalId: randomUUID() }), busy);
  assert.deepEqual(store.websiteTextReservation(b.token, action("finish", next, { outcome: "unchanged", proofHash })), result(next, "unchanged"));

  const cancelled = { ...request, operationId: randomUUID(), approvalId: randomUUID() };
  store.websiteTextReservation(a.token, cancelled);
  const cancel = action("cancel", cancelled);
  assert.deepEqual(store.websiteTextReservation(a.token, cancel), result(cancelled, "cancelled"));
  assert.deepEqual(store.websiteTextReservation(a.token, cancel), result(cancelled, "cancelled"));
  assert.throws(() => store.websiteTextReservation(a.token, action("mark", cancelled)), changed);
  assert.throws(() => store.websiteTextReservation(a.token, action("finish", cancelled, { outcome: "partial", proofHash })), changed);
});

test("authorization uses the current account role, version and a full session at each operation", async t => {
  const { store, a, b, f } = await project(t);
  const { request } = preparePage(store, a);
  const activePublisher = store.updateUser(a.token, b.user.id, { expectedVersion: b.user.version, role: "publisher" });
  const phone = await store.login({ username: "fixture-admin-b", password: f.password, deviceLabel: "Synthetic phone" });
  const readSession = store.refresh(phone.device.token);
  assert.throws(() => store.websiteTextReservation(readSession.token, request), { code: "forbidden", status: 403 });
  store.websiteTextReservation(b.token, request);
  store.websiteTextReservation(b.token, action("mark", request));
  const contributor = store.updateUser(a.token, b.user.id, { expectedVersion: activePublisher.version, role: "contributor" });
  assert.throws(() => store.websiteTextReservation(b.token, action("assert", request)), { code: "forbidden", status: 403 });
  assert.throws(() => store.websiteTextReservation(a.token, { ...request, operationId: randomUUID(), approvalId: randomUUID() }), busy);
  store.updateUser(a.token, b.user.id, { expectedVersion: contributor.version, role: "publisher" });
  assert.throws(() => store.websiteTextReservation(b.token, action("assert", request)), changed);
  store.logout(b.token);
  const finish = action("finish", request, { outcome: "unchanged", proofHash });
  assert.throws(() => store.websiteTextReservation(b.token, finish), { code: "authentication_required", status: 401 });
  const renewed = await store.login({ username: "fixture-admin-b", password: f.password });
  assert.equal(renewed.user.id, b.user.id);
  assert.deepEqual(store.websiteTextReservation(renewed.token, finish), result(request, "unchanged"));
});

test("acquire, mark and assert enforce current authoritative approval, target path and species revisions", async t => {
  const { store, a, b } = await project(t);
  const { request, species, page } = preparePage(store, a);
  const missing = preparePage(store, a, { id: "fixture-other", pageId: "fixture-other-page", epithet: "other", commonName: "Testreiher" }, { approved: false });
  const wrongLink = preparePage(store, a, { id: "fixture-link", pageId: "fixture-link-page", epithet: "link", commonName: "Testfalke" },
    { storedUrl: "https://www.fnwildlifetravel.de/wildlife/afrika/fixture-link" });
  for (const input of [missing.request, wrongLink.request, { ...request, pageRevision: randomUUID() }, { ...request, approvalHash: "f".repeat(64) },
    { ...request, path: `/wildlife/afrika/${request.speciesId}` }, { ...request, speciesId: missing.species.id, speciesRevision: missing.species.revision }]) {
    assert.throws(() => store.websiteTextReservation(a.token, input), changed);
  }
  store.websiteTextReservation(a.token, request);
  const newer = store.submitChange(b.token, { changeId: randomUUID(), kind: "page", id: page.id,
    baseRevision: page.revision, data: importPageAuthoringAsDraft(page.data) }).object;
  assert.notEqual(newer.revision, page.revision);
  assert.throws(() => store.websiteTextReservation(a.token, action("mark", request)), changed);
  assert.deepEqual(store.websiteTextReservation(a.token, action("finish", request, { outcome: "unchanged", proofHash })), result(request, "unchanged"));

  const second = wrongLink.request;
  const source = preparePage(store, a, { id: "fixture-assert", pageId: "fixture-assert-page", epithet: "assert", commonName: "Testhabicht" });
  const started = { ...source.request, collectionId: second.collectionId };
  store.websiteTextReservation(a.token, started);
  store.websiteTextReservation(a.token, action("mark", started));
  store.submitChange(b.token, { changeId: randomUUID(), kind: "species", id: source.species.id, baseRevision: source.species.revision,
    data: { ...source.species.data, input: { ...source.species.data.input, size: "28 cm" } } });
  assert.throws(() => store.websiteTextReservation(a.token, action("assert", started)), changed);
  assert.throws(() => store.websiteTextReservation(a.token, action("cancel", started)), changed);
  assert.deepEqual(store.websiteTextReservation(a.token, action("finish", started, { outcome: "unchanged", proofHash })), result(started, "unchanged"));
  assert.deepEqual(store.getObject(a.token, "species", species.id), species);
});

test("the shared input contract rejects extra data, malformed identities and noncanonical paths", () => {
  const input = { action: "mark", operationId: randomUUID(), collectionId, path: "/wildlife/afrika/test-art" };
  assert.deepEqual(validateWebsiteTextReservationInput(input), input);
  for (const mutated of [{ ...input, token: "secret" }, { ...input, collectionId: collectionId.toUpperCase() },
    { ...input, operationId: "undefined" }, { ...input, path: `${input.path}/` }, { ...input, path: `${input.path}?preview=1` },
    { ...input, path: "/wildlife/afrika/%74est-art" }, { ...input, path: "/wildlife//test-art" }]) {
    assert.throws(() => validateWebsiteTextReservationInput(mutated), inputError);
  }
});

test("a canonically linked art draft can use its stable species ID without generated fields and a separate public asset folder", async t => {
  const { store, a } = await project(t);
  const { request, species, page } = preparePage(store, a, {}, { omitGenerated: true, publicAssetName: "Öffentlicher Testkauz",
    storedUrl: "https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/fixture-owl" });
  assert.equal(species.data.generated, null);
  assert.notEqual(page.data.document.species.assetName, species.data.assets.assetName);
  assert.deepEqual(store.websiteTextReservation(a.token, request), result(request, "reserved"));
  assert.deepEqual(store.websiteTextReservation(a.token, action("mark", request)), result(request, "writing"));
});

test("a copied approval cannot start a second write after a confirmed unchanged result, even with a different workflow ID", async t => {
  const { store, a, b, clock, f, advance } = await project(t);
  const { request } = preparePage(store, a);
  const copy = { ...request, operationId: randomUUID() };
  assert.throws(() => store.websiteTextReservation(a.token, { ...request, approvalId: "invalid original approval" }), inputError);
  assert.deepEqual(store.websiteTextReservation(a.token, request), result(request, "reserved"));
  assert.throws(() => store.websiteTextReservation(a.token, copy), busy);
  assert.throws(() => store.websiteTextReservation(b.token, copy), changed);
  assert.deepEqual(store.websiteTextReservation(a.token, action("cancel", request)), result(request, "cancelled"));
  assert.throws(() => store.websiteTextReservation(a.token, { ...copy, collectionId: otherCollection }), changed);
  assert.deepEqual(store.websiteTextReservation(a.token, copy), result(copy, "reserved"));
  assert.throws(() => store.websiteTextReservation(a.token, action("finish", request, { outcome: "unchanged", proofHash })), busy);
  assert.deepEqual(store.websiteTextReservation(a.token, action("mark", copy)), result(copy, "writing"));
  const third = { ...request, operationId: randomUUID() };
  assert.throws(() => store.websiteTextReservation(a.token, third), changed);
  assert.deepEqual(store.websiteTextReservation(a.token, action("finish", copy, { outcome: "unchanged", proofHash })), result(copy, "unchanged"));
  store.close();
  advance(16 * 60_000);
  const reopened = f.open({ clock });
  assert.throws(() => reopened.websiteTextReservation(a.token, third), changed);
  assert.throws(() => reopened.websiteTextReservation(b.token, third), changed);
  const newlyApproved = { ...third, approvalId: randomUUID() };
  assert.deepEqual(reopened.websiteTextReservation(a.token, newlyApproved), result(newlyApproved, "reserved"));
  advance(10 * 60_000);
  const afterExpiry = { ...newlyApproved, operationId: randomUUID() };
  assert.deepEqual(reopened.websiteTextReservation(a.token, afterExpiry), result(afterExpiry, "reserved"));
  assert.deepEqual(reopened.websiteTextReservation(a.token, action("cancel", newlyApproved)), result(newlyApproved, "cancelled"));
});

test("an unreadable record in the operation namespace blocks acquisition while unrelated meta values are ignored", async t => {
  const { store, a, f } = await project(t);
  const { request } = preparePage(store, a);
  const db = new DatabaseSync(f.filename);
  try {
    const insert = db.prepare("INSERT INTO meta (key,value) VALUES (?,?)");
    insert.run("unrelated_project_note", "plaintext does not need to be JSON");
    const bad = `${WEBSITE_TEXT_RESERVATION_PREFIX}operation:${randomUUID()}`;
    insert.run(bad, "unreadable reservation");
    assert.throws(() => store.websiteTextReservation(a.token, request), changed);
    db.prepare("DELETE FROM meta WHERE key=?").run(bad);
    assert.deepEqual(store.websiteTextReservation(a.token, request), result(request, "reserved"));
  } finally { db.close(); }
});
