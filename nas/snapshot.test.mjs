import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createSharedProjectStore } from "../species-explorer/shared-project/store.mjs";
import { createSpeciesIssueReports } from "../species-explorer/shared-project/species-issue-reports.mjs";
import { fingerprint } from "../species-explorer/page-authoring/contract.mjs";
import { initialDocument, normalizeSpeciesSnapshot } from "../species-explorer/page-authoring/model.mjs";
import { encodePageAuthoringDraft, pageAuthoringObjectId, pageImagesHash } from "../species-explorer/page-authoring/shared.mjs";
import { CURRENT_PAGE_TEMPLATE_ID } from "../species-explorer/page-authoring/templates.mjs";
import { speciesPageSourceHash } from "../species-explorer/shared-project/species-editorial.mjs";
import { WEBSITE_TEXT_RESERVATION_PREFIX as reservationPrefix } from "../species-explorer/shared-project/website-text-reservations.mjs";
import { species } from "../species-explorer/shared-project/test-fixtures.mjs";
import { assertProjectMediaSchema } from "../species-explorer/shared-project/image-media.mjs";
import { assertNormalMediaSchema, enableSpeciesEnrichmentSchema } from "../species-explorer/shared-project/normal-media-schema.mjs";
import { normalMediaBinding } from "../species-explorer/shared-project/normal-media.mjs";
import { digest } from "../species-explorer/shared-project/security.mjs";
import { createTestJpeg, createTestPng } from "../species-explorer/server-test-fixtures.mjs";
import { tmpdir, assertTestTempPath } from "../scripts/test-temp.mjs";
import { createNasServiceConfiguration, writeNasServiceConfiguration } from "./configure.mjs";
import { createSharedProjectSnapshot, exportSharedProjectSnapshot, inspectSharedProjectDatabase, runScheduledProjectBackup, validateAndRestoreSharedProjectSnapshot, verifySharedProjectSnapshot } from "./snapshot.mjs";
import { verifyProjectSnapshotUpgrade } from "./upgrade-rehearsal.mjs";
import { stageSharedProjectUpgrade } from "./stage-upgrade.mjs";

const projectId = "11111111-1111-4111-8111-111111111111";
function previousFive(db) {
  db.exec("DROP TABLE normal_media_assets; DROP TABLE normal_media_blobs; DELETE FROM meta WHERE key='reader_media_generation'; PRAGMA user_version=5;");
}
async function originalBytes(filename) {
  return Promise.all(["", "-wal"].map(async (suffix) => ({ suffix, bytes: await fs.readFile(filename + suffix).catch((error) => { if (error.code === "ENOENT") return null; throw error; }) })));
}
async function fixture(t, { users = null, separateDatabaseDirectory = false } = {}) {
  const root = await fs.mkdtemp(path.join(tmpdir(), "nas-snapshot-"));
  const dataRoot = separateDatabaseDirectory ? path.join(root, "active") : root;
  if (separateDatabaseDirectory) await fs.mkdir(dataRoot);
  const filename = path.join(dataRoot, "live.sqlite");
  const store = createSharedProjectStore({ filename, localStorageConfirmed: true });
  const writer = new DatabaseSync(filename);
  writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
  t.after(async () => { writer.close(); store.close(); await fs.rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); });
  if (users) await store.bootstrap({ confirmed: true, users });
  else {
    writer.prepare("INSERT INTO meta VALUES ('project_id',?)").run(projectId);
    writer.prepare("INSERT INTO users VALUES (?,?,?,?,?,0,1,?)").run("author", "synthetic", "Synthetic person", "synthetic-nonlogin", "admin", new Date().toISOString());
  }
  const author = writer.prepare("SELECT id FROM users ORDER BY username LIMIT 1").get().id;
  const insert = writer.prepare("INSERT INTO audit(actor_id,action,target,created_at) VALUES (?,?,?,?)");
  writer.exec("BEGIN");
  for (let i = 0; i < 100; i++) insert.run(author, "synthetic-write", `row-${i}-${"x".repeat(1500)}`, "2026-10-31");
  writer.exec("COMMIT");
  return { root, filename, writer, store };
}

test("NAS-Sicherung enthält echte noch nicht eingecheckte WAL-Daten und wird getrennt bytegleich wiederhergestellt", async (t) => {
  const f = await fixture(t), destination = path.join(f.root, "snapshot");
  const revision = "22222222-2222-4222-8222-222222222222", receiptBodies = ['{"fixture":"Bildtextbeleg"}', '{"fixture":"Artseitenbeleg"}'];
  f.writer.prepare("INSERT INTO versions VALUES ('page','fixture-page',?,1,NULL,?,'author','2026-10-31')").run(revision, '{"title":"Fixture page"}');
  f.writer.prepare("INSERT INTO objects VALUES ('page','fixture-page',?,NULL)").run(revision);
  for (const [index, table] of ["website_alt_receipts", "page_authoring_receipts"].entries()) {
    f.writer.prepare(`INSERT INTO ${table} VALUES (?,'fixture-page',?,?)`).run(`receipt-${index}`, revision, receiptBodies[index]);
  }
  assert.ok((await fs.stat(`${f.filename}-wal`)).size > 0);
  const original = await fs.readFile(f.filename);
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination, localStorageConfirmed: true });
  assert.equal(manifest.projectId, projectId); assert.equal(manifest.counts.audit, 100);
  assert.equal(manifest.databaseSchema, 6); assert.equal(manifest.counts.website_alt_receipts, 1); assert.equal(manifest.counts.page_authoring_receipts, 1);
  assert.equal(manifest.counts.normal_media_assets, 0); assert.equal(manifest.counts.normal_media_blobs, 0);
  assert.deepEqual(await fs.readFile(f.filename), original);
  assert.equal(f.writer.prepare("SELECT count(*) AS n FROM audit").get().n, 100);
  f.writer.prepare("INSERT INTO audit(action,created_at) VALUES (?,?)").run("after-backup", "2026-10-31");
  const target = path.join(f.root, "restored.sqlite");
  const result = await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory: destination, destination: target, localStorageConfirmed: true });
  assert.equal(result.verified, true); assert.equal(result.existingProjectReplaced, false);
  const probe = new DatabaseSync(target, { readOnly: true });
  try {
    assert.equal(probe.prepare("SELECT count(*) AS n FROM audit").get().n, 100);
    assert.equal(probe.prepare("PRAGMA user_version").get().user_version, 6);
    assert.deepEqual(["website_alt_receipts", "page_authoring_receipts"].map((table) => probe.prepare(`SELECT body FROM ${table}`).get().body), receiptBodies);
  } finally { probe.close(); }
  assert.equal(f.writer.prepare("SELECT count(*) AS n FROM audit").get().n, 101);
});

const reservationRows = db => db.prepare("SELECT key,value FROM meta WHERE key GLOB ? ORDER BY key").all(`${reservationPrefix}*`);

function addWebsiteTextWritingLock(db) {
  const pageId = "fixture-website-page", parentPath = "/wildlife/afrika", speciesId = "pantheraleo";
  const path = `${parentPath}/${speciesId}`, publishedUrl = `https://www.fnwildlifetravel.de${path}`;
  const createdAt = Date.parse("2026-11-21T12:00:00.000Z");
  const speciesRevision = "ffffffff-ffff-4fff-8fff-ffffffffffff", pageRevision = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const speciesRecord = { type: "fn-species-record", schemaVersion: 1, id: speciesId,
    input: { german: "Löwe", english: "Lion", genus: "Panthera", species: "leo" }, generated: null, taxonomyOverride: null,
    assessmentBinding: null, assets: { assetName: "Löwe", files: {}, overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: publishedUrl, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  const speciesSource = normalizeSpeciesSnapshot({ slug: speciesId, scientificName: "Panthera leo", commonName: "Löwe", assetName: "Löwe",
    taxonomy: [], general: [], status: "", revision: speciesRevision, dataSha256: speciesPageSourceHash(speciesRecord),
    runtimeReady: true, normalAssets: {} }, projectId, speciesId);
  const document = initialDocument({ templateId: CURRENT_PAGE_TEMPLATE_ID, species: speciesSource, parentPath });
  const revision = fingerprint("ältere Artseitenfassung");
  const decision = { revision, contentHash: fingerprint(document), imagesHash: pageImagesHash(document), reportHash: fingerprint("Prüfbericht"),
    previewHash: fingerprint("Vorschau"), review: { texts: true, images: true, layout: true }, missingAltAcknowledged: [] };
  const approval = { ...decision, approvalHash: fingerprint(decision) };
  const lock = { schemaVersion: 1, operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", collectionId: "a1".repeat(12),
    path, approvalId: "bbbbbbbb-cccc-4bbb-8bbb-bbbbbbbbbbbb", pageObjectId: pageAuthoringObjectId(pageId), pageRevision,
    approvalHash: approval.approvalHash, speciesId, speciesRevision,
    projectId, actorId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", actorRole: "publisher", actorVersion: 2,
    createdAt, updatedAt: createdAt + 1200, expiresAt: createdAt + 600000, state: "writing", proofHash: null };
  db.prepare("INSERT INTO users VALUES (?,?,?,?,?,0,3,?)").run(lock.actorId, "fixture-publisher", "Synthetic publisher",
    "synthetic-nonlogin", "contributor", "2026-11-20T12:00:00.000Z");
  const version = db.prepare("INSERT INTO versions (kind,id,revision,ordinal,parent_revision,data,author_id,created_at) VALUES (?,?,?,?,?,?,?,?)");
  const body = encodePageAuthoringDraft({ id: pageId, revision, document }, { approval, adoptUnlinkedApprovals: true });
  version.run("page", lock.pageObjectId, lock.pageRevision, 1, null, JSON.stringify(body), lock.actorId, "2026-11-20T12:00:00.000Z");
  const receipt = { id: "abababab-abab-4bab-8bab-abababababab", objectId: lock.pageObjectId, objectRevision: lock.pageRevision, objectOrdinal: 1,
    kind: "approval", actorRole: lock.actorRole, actorId: lock.actorId, revision, contentHash: approval.contentHash,
    imagesHash: approval.imagesHash, reportHash: approval.reportHash, approvalHash: approval.approvalHash };
  db.prepare("INSERT INTO page_authoring_receipts VALUES (?,?,?,?)").run(receipt.id, lock.pageObjectId, lock.pageRevision, JSON.stringify(receipt));
  const laterRevision = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const moved = encodePageAuthoringDraft({ id: pageId, revision: fingerprint("neuere Artseitenfassung"),
    document: { ...document, parentPath: "/wildlife/heimische-tierwelt" } });
  version.run("page", lock.pageObjectId, laterRevision, 2, lock.pageRevision, JSON.stringify(moved), lock.actorId, "2026-11-22T12:00:00.000Z");
  version.run("species", lock.speciesId, lock.speciesRevision, 1, null, JSON.stringify(speciesRecord), lock.actorId, "2026-11-20T12:00:00.000Z");
  db.prepare("INSERT INTO objects VALUES ('page',?,?,?)").run(lock.pageObjectId, laterRevision, laterRevision);
  db.prepare("INSERT INTO objects VALUES ('species',?,?,?)").run(lock.speciesId, lock.speciesRevision, lock.speciesRevision);
  const operationKey = `${reservationPrefix}operation:${lock.operationId}`;
  const collectionKey = `${reservationPrefix}collection:${lock.collectionId}`;
  const pathKey = `${reservationPrefix}path:${lock.path}`;
  const insert = db.prepare("INSERT INTO meta VALUES (?,?)");
  insert.run(operationKey, JSON.stringify(lock));
  insert.run(collectionKey, lock.operationId);
  insert.run(pathKey, lock.operationId);
  return { lock, operationKey, collectionKey, pathKey };
}

test("NAS-Sicherung erhält eine gestartete Website-Sperre samt Index und historischer Freigabe", async t => {
  const f = await fixture(t), snapshotDirectory = path.join(f.root, "site-snapshot"), destination = path.join(f.root, "site-restore.sqlite");
  const { lock, operationKey } = addWebsiteTextWritingLock(f.writer);
  const expected = reservationRows(f.writer);
  assert.equal(expected.length, 3);
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  assert.equal(manifest.databaseSchema, 6);
  assert.doesNotMatch(JSON.stringify(manifest), /website_text_reservation|pantheraleo/u);
  await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination, expectedProjectId: projectId,
    expectedSha256: manifest.sha256, localStorageConfirmed: true });
  const copy = new DatabaseSync(destination, { readOnly: true });
  try {
    assert.deepEqual(reservationRows(copy), expected);
    assert.deepEqual(JSON.parse(copy.prepare("SELECT value FROM meta WHERE key=?").get(operationKey).value), lock);
  } finally { copy.close(); }
  await verifyProjectSnapshotUpgrade({ snapshotDirectory, scratchParent: f.root, expectedSha256: manifest.sha256,
    expectedProjectId: projectId, targetSchema: 6 });
  assert.deepEqual(reservationRows(f.writer), expected);
});

test("NAS-Sicherung bewahrt den bestätigten Galerie-Zwischenstand samt Prüfsumme ohne aktive Sperre", async t => {
  const f = await fixture(t), snapshotDirectory = path.join(f.root, "gallery-snapshot"), destination = path.join(f.root, "gallery-restore.sqlite");
  const { lock, operationKey, collectionKey, pathKey } = addWebsiteTextWritingLock(f.writer);
  const partial = { ...lock, state: "partial", proofHash: fingerprint("geprüfte Zwischenreihenfolge") };
  const remove = f.writer.prepare("DELETE FROM meta WHERE key=?");
  remove.run(collectionKey); remove.run(pathKey);
  f.writer.prepare("UPDATE meta SET value=? WHERE key=?").run(JSON.stringify(partial), operationKey);
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination, expectedProjectId: projectId,
    expectedSha256: manifest.sha256, localStorageConfirmed: true });
  const copy = new DatabaseSync(destination, { readOnly: true });
  try {
    assert.deepEqual(reservationRows(copy).map(row => ({ ...row })), [{ key: operationKey, value: JSON.stringify(partial) }]);
  } finally { copy.close(); }
});

test("NAS-Sicherungsprüfung verweigert widersprüchliche Website-Sperren und fremde Bezüge", async t => {
  const f = await fixture(t);
  const { lock, operationKey, collectionKey, pathKey } = addWebsiteTextWritingLock(f.writer);
  const original = reservationRows(f.writer);
  const update = f.writer.prepare("UPDATE meta SET value=? WHERE key=?"), remove = f.writer.prepare("DELETE FROM meta WHERE key=?");
  const replace = f.writer.prepare("INSERT INTO meta VALUES (?,?)");
  const malformed = /Website-Textreservierungen/;
  for (const damage of [
    () => remove.run(pathKey),
    () => update.run("11111111-1111-4111-8111-111111111111", collectionKey),
    () => replace.run(`${reservationPrefix}path:/wildlife/island/pantheraleo`, lock.operationId),
    () => update.run(JSON.stringify({ ...lock, projectId: "99999999-9999-4999-8999-999999999999" }), operationKey),
    () => update.run(JSON.stringify({ ...lock, actorVersion: 3 }), operationKey),
    () => update.run(JSON.stringify({ ...lock, speciesRevision: lock.pageRevision }), operationKey),
    () => update.run(JSON.stringify({ ...lock, approvalHash: "f".repeat(64) }), operationKey),
    () => update.run("{", operationKey),
    () => update.run(JSON.stringify({ ...lock, state: "published", proofHash: "d".repeat(64) }), operationKey),
  ]) {
    damage();
    assert.throws(() => inspectSharedProjectDatabase(f.writer), malformed);
    f.writer.prepare("DELETE FROM meta WHERE key GLOB ?").run(`${reservationPrefix}*`);
    for (const { key, value } of original) replace.run(key, value);
  }
  assert.equal(inspectSharedProjectDatabase(f.writer).projectId, projectId);
  remove.run(pathKey);
  const destination = path.join(f.root, "invalid-site-snapshot");
  await assert.rejects(createSharedProjectSnapshot({ filename: f.filename, destination, localStorageConfirmed: true }), malformed);
  await assert.rejects(fs.stat(destination), { code: "ENOENT" });
});

test("NAS-Sicherungsprüfung erlaubt abgebrochene Reservierungen und schützt die einmalige Nutzung jeder Website-Freigabe", async t => {
  const f = await fixture(t);
  const { lock, operationKey, collectionKey, pathKey } = addWebsiteTextWritingLock(f.writer);
  const insert = f.writer.prepare("INSERT INTO meta VALUES (?,?)");
  const update = f.writer.prepare("UPDATE meta SET value=? WHERE key=?");
  const remove = f.writer.prepare("DELETE FROM meta WHERE key=?");
  const cancelled = { ...lock, operationId: "aaaaaaaa-bbbb-4aaa-8aaa-aaaaaaaaaaaa", state: "cancelled" };
  const secondCancelled = { ...cancelled, operationId: "ffffffff-eeee-4fff-8fff-ffffffffffff", actorVersion: 1 };
  const cancelledKey = `${reservationPrefix}operation:${cancelled.operationId}`;
  const secondKey = `${reservationPrefix}operation:${secondCancelled.operationId}`;
  insert.run(cancelledKey, JSON.stringify(cancelled));
  insert.run(secondKey, JSON.stringify(secondCancelled));
  assert.equal(inspectSharedProjectDatabase(f.writer).projectId, projectId);
  update.run(JSON.stringify({ ...cancelled, collectionId: "a2".repeat(12) }), cancelledKey);
  assert.throws(() => inspectSharedProjectDatabase(f.writer), /Website-Textreservierungen/);
  update.run(JSON.stringify(cancelled), cancelledKey);
  remove.run(collectionKey);
  remove.run(pathKey);
  const completed = { ...lock, state: "published", proofHash: "b".repeat(64) };
  update.run(JSON.stringify(completed), operationKey);
  assert.equal(inspectSharedProjectDatabase(f.writer).projectId, projectId);
  update.run(JSON.stringify({ ...secondCancelled, state: "unchanged", proofHash: "c".repeat(64) }), secondKey);
  assert.throws(() => inspectSharedProjectDatabase(f.writer), /Website-Textreservierungen/);
});

test("NAS-Sicherung erhält private Artfehlermeldungen einschließlich Kontakt in der geprüften Datenbank", async t => {
  const f = await fixture(t), destination = path.join(f.root, "issue-snapshot"), restore = path.join(f.root, "issue-restore.sqlite");
  const speciesId = "fixture-species", revision = "44444444-4444-4444-8444-444444444444";
  const input = { requestId: "55555555-5555-4555-8555-555555555555", expectedRevision: revision,
    contactEmail: "redaktion@example.invalid", message: "Prüfhinweis zur Karte" };
  f.writer.prepare("INSERT INTO versions VALUES ('species',?,?,1,NULL,?,'author','2026-11-20')").run(speciesId, revision, '{}');
  f.writer.prepare("INSERT INTO objects VALUES ('species',?,?,?)").run(speciesId, revision, revision);
  const original = createSpeciesIssueReports({ db: f.writer });
  f.writer.exec("BEGIN IMMEDIATE");
  original.submit("33333333-3333-4333-8333-333333333333", speciesId, input);
  f.writer.exec("COMMIT");
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination, localStorageConfirmed: true });
  assert.doesNotMatch(JSON.stringify(manifest), /redaktion@example\.invalid|Prüfhinweis/u);
  await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory: destination, destination: restore, localStorageConfirmed: true });
  const copy = new DatabaseSync(restore, { readOnly: true });
  try { assert.deepEqual(createSpeciesIssueReports({ db: copy }).list(), original.list()); }
  finally { copy.close(); }
});

test("der fertige Sicherungsnachweis ist während eines Teilschreibvorgangs noch nicht sichtbar", async (t) => {
  const f = await fixture(t), destination = path.join(f.root, "snapshot"), manifestFile = path.join(destination, "snapshot.json");
  const write = fs.writeFile;
  let visibleDuringWrite;
  t.mock.method(fs, "writeFile", async (filename, data, options) => {
    if (path.dirname(filename) !== destination || !filename.endsWith(".json")) return write(filename, data, options);
    const cut = Math.floor(data.length / 2);
    await write(filename, data.slice(0, cut), options);
    visibleDuringWrite = await fs.stat(manifestFile).then(() => true, error => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
    if (!visibleDuringWrite) await assert.rejects(verifySharedProjectSnapshot({ snapshotDirectory: destination, localStorageConfirmed: true }), { code: "ENOENT" });
    await fs.appendFile(filename, data.slice(cut));
  });
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination, localStorageConfirmed: true });
  assert.equal(visibleDuringWrite, false);
  assert.deepEqual(JSON.parse(await fs.readFile(manifestFile, "utf8")), manifest);
  assert.deepEqual((await fs.readdir(destination)).sort(), ["project.sqlite", "snapshot.json"]);
});

test("der Sicherungsauftrag kann die fertige Datenbank und den Nachweis schreibgeschützt prüfen", async (t) => {
  const f = await fixture(t), snapshotDirectory = path.join(f.root, "snapshot");
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  const options = { snapshotDirectory, localStorageConfirmed: true };
  const target = path.join(snapshotDirectory, "project.sqlite"), manifestFile = path.join(snapshotDirectory, "snapshot.json");
  const before = await Promise.all([fs.readFile(target), fs.readFile(manifestFile)]);
  const result = { verified: true, projectId, counts: manifest.counts, sha256: manifest.sha256 };
  assert.deepEqual(await verifySharedProjectSnapshot(options), result);
  const script = fileURLToPath(new URL("./snapshot.mjs", import.meta.url));
  const command = spawnSync(process.execPath, ["--no-warnings", script, "verify", snapshotDirectory, "--confirm-local-storage"],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(command.status, 0, command.stderr || command.error?.message);
  assert.deepEqual(JSON.parse(command.stdout), result);
  assert.deepEqual(await Promise.all([fs.readFile(target), fs.readFile(manifestFile)]), before);
  assert.deepEqual((await fs.readdir(snapshotDirectory)).sort(), ["project.sqlite", "snapshot.json"]);

  await fs.writeFile(`${target}-wal`, "Synthetische Begleitdatei");
  await assert.rejects(verifySharedProjectSnapshot(options), /SQLite-Begleitdateien/);
  await fs.unlink(`${target}-wal`);
  await fs.writeFile(manifestFile, JSON.stringify({ ...manifest, counts: { ...manifest.counts, audit: 99 } }));
  await assert.rejects(verifySharedProjectSnapshot(options), /Projektinhalt passt nicht/);
  await fs.writeFile(manifestFile, before[1]);
  await fs.appendFile(target, "Synthetisch veränderte Bytes");
  await assert.rejects(verifySharedProjectSnapshot(options), /Sicherungsbytes/);
});

test("der NAS-Export kopiert die geprüfte Sicherung bytegleich und lässt sich am Ziel separat wiederherstellen", async (t) => {
  const f = await fixture(t), snapshotDirectory = path.join(f.root, "staging"), destination = path.join(f.root, "separater-export");
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  const original = await originalBytes(f.filename);
  const script = fileURLToPath(new URL("./snapshot.mjs", import.meta.url));
  const command = spawnSync(process.execPath, ["--no-warnings", script, "export-copy", snapshotDirectory, destination, "--confirm-local-storage"],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(command.status, 0, command.stderr || command.error?.message);
  assert.deepEqual(JSON.parse(command.stdout), { verified: true, projectId, counts: manifest.counts, sha256: manifest.sha256, existingProjectReplaced: false, exported: true });
  assert.deepEqual((await fs.readdir(destination)).sort(), ["project.sqlite", "snapshot.json"]);
  for (const name of ["project.sqlite", "snapshot.json"]) {
    assert.deepEqual(await fs.readFile(path.join(destination, name)), await fs.readFile(path.join(snapshotDirectory, name)));
  }
  const target = path.join(f.root, "export-restore.sqlite");
  assert.equal((await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory: destination, destination: target, localStorageConfirmed: true })).sha256, manifest.sha256);
  assert.deepEqual(await originalBytes(f.filename), original);
});

test("die gebundene Wiederherstellung akzeptiert ausschließlich das geprüfte Projekt und die gemeldete Prüfsumme", async (t) => {
  const f = await scheduledFixture(t);
  await fs.writeFile(f.marker, targetId);
  const saved = await runScheduledProjectBackup({ ...f, expectedProjectId: projectId });
  const snapshotDirectory = path.join(f.targetRoot, saved.runId), target = path.join(f.root, "restore-bound.sqlite");
  const script = fileURLToPath(new URL("./snapshot.mjs", import.meta.url));
  const restore = (expectedProjectId, expectedSha256) => spawnSync(process.execPath,
    ["--no-warnings", script, "restore-copy", snapshotDirectory, target, "--expect-project", expectedProjectId,
      "--expect-sha256", expectedSha256, "--confirm-local-storage"], { encoding: "utf8", timeout: 10000, windowsHide: true });
  const wrongProject = restore(targetId, saved.sha256);
  assert.equal(wrongProject.status, 1);
  assert.match(wrongProject.stderr, /erwarteten Projekt/);
  await assert.rejects(fs.lstat(target), { code: "ENOENT" });
  const wrongHash = restore(projectId, "0".repeat(64));
  assert.equal(wrongHash.status, 1);
  assert.match(wrongHash.stderr, /erwarteten Prüfsumme/);
  await assert.rejects(fs.lstat(target), { code: "ENOENT" });
  const withinSource = path.join(snapshotDirectory, "restore-within-source.sqlite");
  await assert.rejects(validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: withinSource,
    expectedProjectId: projectId, expectedSha256: saved.sha256, localStorageConfirmed: true }), /außerhalb/);
  await assert.rejects(fs.lstat(withinSource), { code: "ENOENT" });
  const success = restore(projectId, saved.sha256);
  assert.equal(success.status, 0, success.stderr || success.error?.message);
  assert.equal(JSON.parse(success.stdout).sha256, saved.sha256);
  assert.deepEqual(await fs.readFile(target), await fs.readFile(path.join(snapshotDirectory, "project.sqlite")));
});

test("der NAS-Export lässt vorhandene Ziele und unvollständige Quellsicherungen unangetastet", async (t) => {
  const f = await fixture(t), snapshotDirectory = path.join(f.root, "staging"), destination = path.join(f.root, "vorhandenes-ziel");
  await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  await fs.mkdir(destination); await fs.writeFile(path.join(destination, "behalten.txt"), "Eigene Testdatei");
  const options = { snapshotDirectory, localStorageConfirmed: true };
  await assert.rejects(exportSharedProjectSnapshot({ ...options, destination }), { code: "EEXIST" });
  assert.deepEqual(await fs.readdir(destination), ["behalten.txt"]);
  await assert.rejects(exportSharedProjectSnapshot({ ...options, destination: path.join(snapshotDirectory, "inneres-ziel") }), /außerhalb/);
  const sidecar = path.join(snapshotDirectory, "project.sqlite-wal"), unused = path.join(f.root, "unbenutztes-ziel");
  await fs.writeFile(sidecar, "Unvollständiger Prüfstand");
  await assert.rejects(exportSharedProjectSnapshot({ ...options, destination: unused }), /SQLite-Begleitdateien/);
  await assert.rejects(fs.stat(unused), { code: "ENOENT" });
  assert.equal(await fs.readFile(sidecar, "utf8"), "Unvollständiger Prüfstand");
});

test("ein abgebrochener NAS-Export bleibt ohne fertigen Nachweis und verlangt beim Wiederholen einen neuen Zielordner", async (t) => {
  const f = await fixture(t), snapshotDirectory = path.join(f.root, "staging"), destination = path.join(f.root, "abgebrochener-export");
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  const write = fs.writeFile;
  t.mock.method(fs, "writeFile", async (filename, data, options) => {
    if (filename !== path.join(destination, "snapshot.partial.json")) return write(filename, data, options);
    await write(filename, data.slice(0, 10), options);
    assert.deepEqual(await fs.readFile(path.join(destination, "project.sqlite")), await fs.readFile(path.join(snapshotDirectory, "project.sqlite")));
    await assert.rejects(verifySharedProjectSnapshot({ snapshotDirectory: destination, localStorageConfirmed: true }), { code: "ENOENT" });
    throw new Error("Synthetische Schreibunterbrechung");
  });
  await assert.rejects(exportSharedProjectSnapshot({ snapshotDirectory, destination, localStorageConfirmed: true }), /Synthetische Schreibunterbrechung/);
  await assert.rejects(verifySharedProjectSnapshot({ snapshotDirectory: destination, localStorageConfirmed: true }), { code: "ENOENT" });
  await assert.rejects(exportSharedProjectSnapshot({ snapshotDirectory, destination, localStorageConfirmed: true }), { code: "EEXIST" });
  assert.equal((await verifySharedProjectSnapshot({ snapshotDirectory, localStorageConfirmed: true })).sha256, manifest.sha256);
});

const targetId = "33333333-3333-4333-8333-333333333333";
async function scheduledFixture(t) {
  const f = await fixture(t, { separateDatabaseDirectory: true });
  const stagingRoot = path.join(path.dirname(f.filename), "staging"), targetRoot = path.join(f.root, "backup-target");
  await fs.mkdir(stagingRoot); await fs.mkdir(targetRoot);
  return { ...f, stagingRoot, targetRoot, marker: path.join(targetRoot, ".arten-explorer-backup-target"), expectedTargetId: targetId, localStorageConfirmed: true };
}

test("der geplante NAS-Lauf sichert, exportiert und prüft im Ziel, bevor er seine Zwischenkopie entfernt", async (t) => {
  const f = await scheduledFixture(t), before = await originalBytes(f.filename);
  await fs.writeFile(f.marker, `${targetId}\n`);
  const script = fileURLToPath(new URL("./snapshot.mjs", import.meta.url));
  const command = spawnSync(process.execPath, ["--no-warnings", script, "run-backup", f.filename, f.stagingRoot, f.targetRoot, targetId, "--confirm-local-storage"],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(command.status, 0, command.stderr || command.error?.message);
  const result = JSON.parse(command.stdout);
  assert.match(result.runId, /^snapshot-[a-f0-9-]{36}$/);
  assert.equal(result.stagingRemoved, true);
  assert.deepEqual(await fs.readdir(f.stagingRoot), []);
  const snapshotDirectory = path.join(f.targetRoot, result.runId);
  const restored = await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: path.join(f.root, "restore-check.sqlite"), localStorageConfirmed: true });
  assert.equal(result.verified, true); assert.equal(result.projectId, projectId); assert.equal(result.sha256, restored.sha256);
  assert.equal(result.counts.audit, 100);
  assert.deepEqual(await originalBytes(f.filename), before);
});

test("der geplante NAS-Lauf exportiert nur das erwartete Projekt", async (t) => {
  const f = await scheduledFixture(t), before = await originalBytes(f.filename);
  await fs.writeFile(f.marker, `${targetId}\n`);
  await assert.rejects(runScheduledProjectBackup({ ...f, expectedProjectId: targetId }), { code: "BACKUP_SOURCE_PROJECT_MISMATCH" });

  const script = fileURLToPath(new URL("./snapshot.mjs", import.meta.url));
  const run = (expectedProjectId) => spawnSync(process.execPath, ["--no-warnings", script, "run-backup", f.filename, f.stagingRoot,
    f.targetRoot, targetId, "--expect-project", expectedProjectId, "--confirm-local-storage"],
  { encoding: "utf8", timeout: 10000, windowsHide: true });
  const rejected = run(targetId);
  assert.equal(rejected.status, 1, rejected.error?.message);
  assert.match(rejected.stderr, /Projektdatenbank gehört nicht zum erwarteten Projekt/);
  assert.equal(rejected.stdout, "");
  assert.deepEqual(await fs.readdir(f.stagingRoot), []);
  assert.deepEqual(await fs.readdir(f.targetRoot), [".arten-explorer-backup-target"]);

  const accepted = run(projectId);
  assert.equal(accepted.status, 0, accepted.stderr || accepted.error?.message);
  const result = JSON.parse(accepted.stdout);
  const verified = await verifySharedProjectSnapshot({ snapshotDirectory: path.join(f.targetRoot, result.runId), localStorageConfirmed: true });
  assert.equal(result.verified, true);
  assert.equal(result.projectId, projectId);
  assert.equal(verified.projectId, projectId);
  assert.equal(verified.sha256, result.sha256);
  assert.deepEqual(await fs.readdir(f.stagingRoot), []);
  assert.deepEqual(await originalBytes(f.filename), before);
});

test("die Aufbewahrung hält die drei neuesten geprüften Projektstände und erhält fremde Ordner", async (t) => {
  const f = await scheduledFixture(t);
  await fs.writeFile(f.marker, `${targetId}\n`);
  const backup = () => runScheduledProjectBackup({ ...f, expectedProjectId: projectId, keep: 3 });
  const older = await backup();
  const incomplete = path.join(f.targetRoot, "snapshot-44444444-4444-4444-8444-444444444444");
  await fs.mkdir(incomplete);
  await fs.writeFile(path.join(incomplete, "project.sqlite"), "Unvollständige Datei");
  const foreign = path.join(f.targetRoot, "eigene-archive");
  await fs.mkdir(foreign);
  await fs.writeFile(path.join(foreign, "behalten.txt"), "Eigene Datei");
  const archiveCopy = path.join(f.targetRoot, "snapshot-55555555-5555-4555-8555-555555555555");
  await exportSharedProjectSnapshot({ snapshotDirectory: path.join(f.targetRoot, older.runId), destination: archiveCopy, localStorageConfirmed: true });
  const newer = [];
  for (let i = 0; i < 3; i++) newer.push(await backup());

  const latest = newer.at(-1);
  assert.deepEqual(latest.retention.removed, [older.runId]);
  assert.deepEqual(latest.retention.retained, newer.map(value => value.runId).reverse());
  assert.deepEqual(latest.retention.unmanaged, [path.basename(incomplete), path.basename(archiveCopy)]);
  const actual = await fs.readdir(f.targetRoot);
  assert.deepEqual(actual.sort(), [path.basename(f.marker), path.basename(foreign), path.basename(incomplete), path.basename(archiveCopy),
    ...newer.map(value => value.runId)].sort());
  assert.equal(await fs.readFile(path.join(foreign, "behalten.txt"), "utf8"), "Eigene Datei");
  const restored = await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory: path.join(f.targetRoot, latest.runId),
    destination: path.join(f.root, "latest.sqlite"), localStorageConfirmed: true });
  assert.equal(restored.sha256, latest.sha256);
});

test("der NAS-Aufruf verlangt eine explizite Aufbewahrungszahl samt Projektbindung", async (t) => {
  const f = await scheduledFixture(t);
  await fs.writeFile(f.marker, `${targetId}\n`);
  const script = fileURLToPath(new URL("./snapshot.mjs", import.meta.url));
  const run = (...options) => spawnSync(process.execPath,
    ["--no-warnings", script, "run-backup", f.filename, f.stagingRoot, f.targetRoot, targetId, ...options, "--confirm-local-storage"],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(run("--keep", "2").status, 1);
  assert.equal(run("--expect-project", projectId, "--keep", "1").status, 1);
  assert.deepEqual(await fs.readdir(f.targetRoot), [path.basename(f.marker)]);
  const options = ["--expect-project", projectId, "--keep", "2"];
  const results = [run(...options), run(...options), run(...options)];
  for (const result of results) assert.equal(result.status, 0, result.stderr || result.error?.message);
  const [first, second, third] = results.map(result => JSON.parse(result.stdout));
  assert.deepEqual(third.retention.removed, [first.runId]);
  assert.deepEqual(third.retention.retained, [third.runId, second.runId]);
});

test("eine laufende Aufbewahrung lässt alle vorhandenen Stände bestehen", async (t) => {
  const f = await scheduledFixture(t);
  await fs.writeFile(f.marker, `${targetId}\n`);
  const options = { ...f, expectedProjectId: projectId, keep: 2 };
  const first = await runScheduledProjectBackup(options);
  const second = await runScheduledProjectBackup(options);
  const lock = path.join(f.targetRoot, ".arten-explorer-backup-rotation");
  await fs.mkdir(lock);
  await assert.rejects(runScheduledProjectBackup(options), { code: "EEXIST" });
  const entries = await fs.readdir(f.targetRoot);
  assert.equal(entries.filter(name => name.startsWith("snapshot-")).length, 3);
  assert.ok([first.runId, second.runId, path.basename(lock)].every(name => entries.includes(name)));
  assert.deepEqual(await fs.readdir(lock), []);
});

test("die Aufbewahrung erhält ältere Sicherungen, wenn ein jüngerer Prüfstand beschädigt wurde", async (t) => {
  const f = await scheduledFixture(t);
  await fs.writeFile(f.marker, `${targetId}\n`);
  const options = { ...f, expectedProjectId: projectId, keep: 2 };
  const first = await runScheduledProjectBackup(options);
  const second = await runScheduledProjectBackup(options);
  const broken = path.join(f.targetRoot, second.runId, "project.sqlite");
  await fs.appendFile(broken, "beschädigt");
  const latest = await runScheduledProjectBackup(options);
  assert.deepEqual(latest.retention, { retained: [latest.runId, first.runId], removed: [], unmanaged: [second.runId] });
  assert.equal(await fs.readFile(broken, "utf8").then(value => value.endsWith("beschädigt")), true);
});

test("der geplante NAS-Lauf hält bei fehlender, fremder oder falsch platzierter Zielkennung vor dem Snapshot an", async (t) => {
  const f = await scheduledFixture(t);
  await assert.rejects(runScheduledProjectBackup(f), { code: "ENOENT" });
  await fs.writeFile(f.marker, `${projectId}\n`);
  await assert.rejects(runScheduledProjectBackup(f), /Kennung.*stimmt nicht/);
  await assert.rejects(runScheduledProjectBackup({ ...f, targetRoot: path.dirname(f.filename) }), /getrennte Zielpfade/);
  assert.deepEqual(await fs.readdir(f.stagingRoot), []);
  assert.deepEqual(await fs.readdir(f.targetRoot), [".arten-explorer-backup-target"]);
});

test("der geplante NAS-Lauf erkennt ein nach dem Snapshot ausgetauschtes Ziel trotz gleicher Kennung", async (t) => {
  const f = await scheduledFixture(t), displaced = path.join(f.root, "ursprüngliches-ziel");
  await fs.writeFile(f.marker, `${targetId}\n`);
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (source, destination) => {
    await rename(source, destination);
    if (path.basename(destination) !== "snapshot.json" || path.dirname(path.dirname(destination)) !== f.stagingRoot) return;
    await rename(assertTestTempPath(f.targetRoot), assertTestTempPath(displaced));
    await fs.mkdir(f.targetRoot); await fs.writeFile(f.marker, `${targetId}\n`);
  });
  await assert.rejects(runScheduledProjectBackup(f), /nicht mehr eingebunden/);
  assert.deepEqual(await fs.readdir(f.targetRoot), [".arten-explorer-backup-target"]);
  const [runId] = await fs.readdir(f.stagingRoot);
  assert.ok(runId);
  assert.equal((await verifySharedProjectSnapshot({ snapshotDirectory: path.join(f.stagingRoot, runId), localStorageConfirmed: true })).verified, true);
});

test("der geplante NAS-Lauf erhält zusätzliche Dateien in der Zwischenablage", async (t) => {
  const f = await scheduledFixture(t);
  await fs.writeFile(f.marker, `${targetId}\n`);
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (source, destination) => {
    await rename(source, destination);
    const directory = path.dirname(destination);
    if (path.basename(destination) !== "snapshot.json" || path.dirname(directory) !== f.targetRoot) return;
    await fs.writeFile(path.join(f.stagingRoot, path.basename(directory), "behalten.txt"), "Zusätzliche Testdatei");
  });
  const result = await runScheduledProjectBackup(f);
  assert.equal(result.verified, true);
  assert.equal(result.stagingRemoved, false);
  const staging = path.join(f.stagingRoot, result.runId);
  assert.deepEqual((await fs.readdir(staging)).sort(), ["behalten.txt", "project.sqlite", "snapshot.json"]);
  assert.equal(await fs.readFile(path.join(staging, "behalten.txt"), "utf8"), "Zusätzliche Testdatei");
});

test("bekanntes Schema 1 bleibt ohne Migration bytegleich sicherbar und getrennt wiederherstellbar", async (t) => {
  const f = await fixture(t), snapshotDirectory = path.join(f.root, "snapshot"), target = path.join(f.root, "restore.sqlite");
  previousFive(f.writer);
  f.writer.exec("DROP TABLE image_media_assets; DROP TABLE image_media_blobs; DROP TABLE page_authoring_receipts; DROP TABLE website_alt_receipts; DROP TRIGGER objects_insert_generation; DROP TRIGGER objects_update_generation; DELETE FROM meta WHERE key='objects_generation'; PRAGMA user_version=1;");
  const before = await fs.readFile(f.filename), manifest = await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  assert.equal(manifest.databaseSchema, 1); assert.equal(manifest.counts.audit, 100);
  assert.equal(Object.hasOwn(manifest.counts, "website_alt_receipts"), false); assert.equal(Object.hasOwn(manifest.counts, "page_authoring_receipts"), false);
  const result = await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: target, localStorageConfirmed: true });
  assert.equal(result.verified, true); assert.deepEqual(await fs.readFile(f.filename), before);
  const probe = new DatabaseSync(target, { readOnly: true });
  try { assert.equal(probe.prepare("PRAGMA user_version").get().user_version, 1); } finally { probe.close(); }
  assert.equal(f.writer.prepare("PRAGMA user_version").get().user_version, 1, "die aktive Quelle wird nicht migriert");
});

test("Restorekopie lehnt vorhandene SQLite-Begleitdateien am neuen Ziel ab", async (t) => {
  const f = await fixture(t), directory = path.join(f.root, "snapshot");
  await createSharedProjectSnapshot({ filename: f.filename, destination: directory, localStorageConfirmed: true });
  for (const [index, suffix] of ["-wal", "-shm", "-journal"].entries()) {
    const target = path.join(f.root, `restore-${index}.sqlite`), sidecar = target + suffix;
    await fs.writeFile(sidecar, "Fremder vorhandener SQLite-Bestand");
    await assert.rejects(validateAndRestoreSharedProjectSnapshot({ snapshotDirectory: directory, destination: target, localStorageConfirmed: true }), /SQLite-Begleitdatei/);
    await assert.rejects(fs.access(target), { code: "ENOENT" });
    assert.equal(await fs.readFile(sidecar, "utf8"), "Fremder vorhandener SQLite-Bestand");
  }
});

test("Restorekopie entfernt nur die eigene Datenbank, wenn nach dem Kopieren eine Begleitdatei auftaucht", async (t) => {
  const f = await fixture(t), directory = path.join(f.root, "snapshot"), target = path.join(f.root, "restore.sqlite");
  const sidecar = target + "-wal", copyFile = fs.copyFile;
  await createSharedProjectSnapshot({ filename: f.filename, destination: directory, localStorageConfirmed: true });
  t.mock.method(fs, "copyFile", async (source, destination, flags) => {
    await copyFile(source, destination, flags);
    if (destination === target) await fs.writeFile(sidecar, "Anderer Schreiber", { flag: "wx" });
  });
  await assert.rejects(validateAndRestoreSharedProjectSnapshot({ snapshotDirectory: directory, destination: target, localStorageConfirmed: true }), /SQLite-Begleitdatei/);
  await assert.rejects(fs.access(target), { code: "ENOENT" });
  assert.equal(await fs.readFile(sidecar, "utf8"), "Anderer Schreiber");
});

test("Restorekopie lässt eine nach dem Kopieren veränderte Zieldatei zur Prüfung liegen", async (t) => {
  const f = await fixture(t), directory = path.join(f.root, "snapshot"), target = path.join(f.root, "restore.sqlite");
  const copyFile = fs.copyFile;
  await createSharedProjectSnapshot({ filename: f.filename, destination: directory, localStorageConfirmed: true });
  t.mock.method(fs, "copyFile", async (source, destination, flags) => {
    await copyFile(source, destination, flags);
    if (destination === target) await fs.writeFile(target, "Fremde Fassung");
  });
  await assert.rejects(validateAndRestoreSharedProjectSnapshot({ snapshotDirectory: directory, destination: target, localStorageConfirmed: true }), /Zieldatei hat sich verändert und bleibt/);
  assert.equal(await fs.readFile(target, "utf8"), "Fremde Fassung");
});

test("historisches genaues Schema 4 bleibt ohne neue Bildtabellen sicherbar und wird nicht migriert", async (t) => {
  const f = await fixture(t); previousFive(f.writer); f.writer.exec("DROP TABLE image_media_assets; DROP TABLE image_media_blobs; PRAGMA user_version=4;");
  const before = await fs.readFile(f.filename), snapshotDirectory = path.join(f.root, "old-four"), target = path.join(f.root, "four-copy.sqlite");
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  assert.equal(manifest.databaseSchema, 4); assert.equal(Object.hasOwn(manifest.counts, "image_media_blobs"), false);
  await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: target, localStorageConfirmed: true });
  assert.deepEqual(await fs.readFile(f.filename), before);
  const probe = new DatabaseSync(target, { readOnly: true });
  try { assert.equal(probe.prepare("PRAGMA user_version").get().user_version, 4); } finally { probe.close(); }
});

test("Schema-4-WAL-Snapshot wird getrennt auf Schema 6 migriert und erhält Konten, Geräte, Fassungen, Freigaben und historische Belegbytes", async (t) => {
  const password = "Synthetic migration password 2026!", users = ["alpha", "beta"].map(name => ({
    username: `upgrade-${name}`, displayName: `Synthetic ${name}`, password,
  })), f = await fixture(t, { users }), sessions = [];
  const admin = await f.store.login({ username: users[0].username, password }); sessions.push(admin);
  sessions.push(await f.store.login({ username: users[1].username, password }));
  for (const role of ["publisher", "contributor", "reader"]) {
    const username = `upgrade-${role}`;
    await f.store.createUser(admin.token, { username, displayName: `Synthetic ${role}`, password, role });
    sessions.push(await f.store.login({ username, password, ...(role === "reader" ? { deviceLabel: "Synthetic reader device", scope: "read" } : {}) }));
  }
  const publisher = sessions.find(value => value.user.role === "publisher"), contributor = sessions.find(value => value.user.role === "contributor"),
    reader = sessions.find(value => value.user.role === "reader"), approvedData = species("upgrade-owl", "Vor dem Upgrade freigegebener Fachtext");
  const created = f.store.createObject(contributor.token, { kind: "species", id: approvedData.id, data: approvedData });
  f.store.approveObject(publisher.token, "species", created.id, { expectedRevision: created.revision,
    expectedReview: { projectId: admin.projectId, userId: publisher.user.id, role: publisher.user.role } });
  const changed = f.store.submitChange(contributor.token, { changeId: "upgrade-open-draft", kind: "species", id: created.id,
    baseRevision: created.revision, data: species(created.id, "Noch nicht freigegebener neuer Entwurf") });
  assert.equal(changed.status, "applied");
  const conflict = f.store.submitChange(contributor.token, { changeId: "upgrade-open-conflict", kind: "species", id: created.id,
    baseRevision: created.revision, data: species(created.id, "Abweichender Entwurf vom zweiten Rechner") });
  assert.equal(conflict.status, "conflict");
  const page = f.store.createObject(admin.token, { kind: "page", id: "upgrade-historical-page", data: { title: "Synthetic historical page" } });
  // Historical receipt payloads are opaque fixture bytes, not invented CMS/publication success.
  // Their actual version/author/project links are retained; this case tests preservation only.
  for (const [index, table] of ["website_alt_receipts", "page_authoring_receipts"].entries()) {
    f.writer.prepare(`INSERT INTO ${table} VALUES (?,?,?,?)`).run(`upgrade-receipt-${index}`, page.id, page.revision,
      JSON.stringify({ fixture: "historical-preservation-only", objectId: page.id, objectRevision: page.revision,
        actorId: admin.user.id, actorRole: "admin", projectId: admin.projectId, text: `Beleg ${index} mit Umlauten und &` }));
  }
  // Only this new fixture is rebuilt into the full historical layout; the version alone is insufficient.
  previousFive(f.writer); f.writer.exec("DROP TABLE image_media_assets; DROP TABLE image_media_blobs; PRAGMA user_version=4;");
  assertProjectMediaSchema(f.writer, 4);
  const tables = ["meta", "users", "devices", "sessions", "login_attempts", "objects", "versions", "conflicts", "changes", "audit", "website_alt_receipts", "page_authoring_receipts"];
  const rows = db => Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
    .filter(row => table !== "meta" || row.key !== "reader_media_generation")]));
  const beforeRows = rows(f.writer), before = await originalBytes(f.filename);
  assert.ok(before.find(value => value.suffix === "-wal").bytes?.length > 0);
  const mainOnly = path.join(f.root, "main-without-wal.sqlite"); await fs.copyFile(f.filename, mainOnly);
  const mainProbe = new DatabaseSync(mainOnly, { readOnly: true });
  try {
    const hasAudit = mainProbe.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='audit'").get();
    assert.ok(!hasAudit || mainProbe.prepare("SELECT count(*) AS n FROM audit").get().n < beforeRows.audit.length,
      "Die Ausgangsdatei allein enthält noch nicht alle bestätigten WAL-Daten.");
  } finally { mainProbe.close(); }
  const snapshotDirectory = path.join(f.root, "upgrade-snapshot"), target = path.join(f.root, "upgrade-copy.sqlite");
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  assert.equal(manifest.databaseSchema, 4); assert.equal(manifest.projectId, admin.projectId);
  for (const table of tables) assert.equal(manifest.counts[table], beforeRows[table].length);
  const snapshotFile = path.join(snapshotDirectory, "project.sqlite"), manifestFile = path.join(snapshotDirectory, "snapshot.json"),
    snapshotBytes = await fs.readFile(snapshotFile), manifestBytes = await fs.readFile(manifestFile);
  assert.deepEqual(await originalBytes(f.filename), before);
  const restored = await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: target, localStorageConfirmed: true });
  assert.equal(restored.verified, true); assert.equal(restored.existingProjectReplaced, false);
  assert.deepEqual(await fs.readFile(target), snapshotBytes);
  const restoredProbe = new DatabaseSync(target, { readOnly: true });
  try { assert.equal(restoredProbe.prepare("PRAGMA user_version").get().user_version, 4); assert.deepEqual(rows(restoredProbe), beforeRows); }
  finally { restoredProbe.close(); }
  let upgraded;
  try {
    upgraded = createSharedProjectStore({ filename: target, localStorageConfirmed: true });
    const probe = new DatabaseSync(target, { readOnly: true });
    try {
      assertNormalMediaSchema(probe); assert.equal(probe.prepare("PRAGMA user_version").get().user_version, 6);
      assert.deepEqual(rows(probe), beforeRows, "Die Migration erhält alle historischen Daten einschließlich Hash-/Tokenbindungen und Belegen.");
      for (const table of ["image_media_assets", "image_media_blobs", "normal_media_assets", "normal_media_blobs"]) {
        assert.equal(probe.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
      }
      assert.equal(probe.prepare("SELECT value FROM meta WHERE key='reader_media_generation'").get().value, "0");
    } finally { probe.close(); }
    for (const session of sessions) assert.deepEqual(upgraded.me(session.token), f.store.me(session.token), "Vorhandene Sitzungen und Rollen bleiben gebunden.");
    assert.deepEqual(upgraded.listUsers(admin.token), f.store.listUsers(admin.token));
    assert.deepEqual(upgraded.devices(reader.token), f.store.devices(reader.token));
    const readerObject = upgraded.getObject(reader.token, "species", created.id), draftObject = upgraded.getObject(contributor.token, "species", created.id);
    assert.equal(readerObject.revision, created.revision); assert.equal(readerObject.approvedRevision, created.revision);
    assert.deepEqual(readerObject.data, created.data); assert.equal(draftObject.revision, changed.object.revision);
    assert.equal(draftObject.approvedRevision, created.revision); assert.deepEqual(draftObject.data, changed.object.data);
    assert.deepEqual(upgraded.catalog(reader.token).species, f.store.catalog(reader.token).species);
    assert.equal(upgraded.readerCatalogPage(reader.token).species[0].content.sections[0].text, approvedData.sections[0].text);
    const fresh = await upgraded.login({ username: publisher.user.username, password }); assert.equal(fresh.user.id, publisher.user.id);
    const refreshed = upgraded.refresh(reader.device.token); assert.equal(refreshed.user.id, reader.user.id);
    assert.equal(upgraded.me(refreshed.token).role, "reader");
    assert.throws(() => upgraded.createObject(refreshed.token, { kind: "page", id: "forbidden-reader-write", data: { title: "Forbidden" } }), { code: "forbidden" });
  } finally { upgraded?.close(); }
  const options = { snapshotDirectory, scratchParent: f.root, expectedSha256: manifest.sha256, targetSchema: 6 };
  await assert.rejects(verifyProjectSnapshotUpgrade({ ...options, expectedSha256: "0".repeat(64) }), /gehört nicht zu dieser Prüfprobe/);
  await assert.rejects(verifyProjectSnapshotUpgrade({ ...options, scratchParent: snapshotDirectory }), /außerhalb der Sicherung/);
  const rehearsal = await verifyProjectSnapshotUpgrade(options);
  assert.deepEqual(rehearsal, { passed: true, sourceSchema: 4, targetSchema: 6, snapshotSha256: manifest.sha256,
    originalTablesPreserved: 12, snapshotUnchanged: true, users: 5, enabledAdmins: 2, approvedSpecies: 1, openConflicts: 1 });
  assert.equal(f.writer.prepare("PRAGMA user_version").get().user_version, 4);
  assert.deepEqual(rows(f.writer), beforeRows); assert.deepEqual(await originalBytes(f.filename), before);
  assert.deepEqual(await fs.readFile(snapshotFile), snapshotBytes); assert.deepEqual(await fs.readFile(manifestFile), manifestBytes);
});

test("Upgradeprobe erhält einen befüllten Bestand in Schema 6 und 7 mit gebundenen Medienbytes", async (t) => {
  const password = "Synthetisches Pruefkennwort!161";
  const f = await fixture(t, { users: [
    { username: "archive-test", displayName: "Archivprobe", password },
    { username: "rollback-test", displayName: "Rückwegprobe", password },
  ] });
  const session = await f.store.login({ username: "archive-test", password });
  const expectedBinding = { projectId: session.projectId, userId: session.user.id, role: session.user.role };
  const png = createTestPng(8, 8), jpeg = createTestJpeg(8, 8), mimeType = "image/jpeg";
  const gallery = { id: "image-55555555-5555-4555-8555-555555555555", bytes: png.length, sha256: digest(png), mimeType: "image/png",
    attribution: "Synthetische Prüfung", expectedBinding };
  f.store.declareImageMedia(session.token, gallery);
  await f.store.putImageMedia(session.token, gallery.id, png, { expectedBinding, mimeType: gallery.mimeType });

  const id = "rehearsal-owl", slot = "map.jpg";
  const data = { type: "fn-species-record", schemaVersion: 1, id,
    input: { german: "Prüfkauz", english: "Test owl", genus: "Strix", species: "fixture" },
    generated: null, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: "Prüfkauz", files: { [slot]: { id: "rehearsal-map", bytes: jpeg.length, sha256: digest(jpeg), mimeType } },
      overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  const object = f.store.createObject(session.token, { kind: "species", id, data });
  const media = normalMediaBinding(object.data, { projectId: session.projectId, slot });
  const declared = f.store.declareNormalMedia(session.token,
    { speciesId: id, slot, expectedRevision: object.revision, asset: media.asset, expectedBinding });
  await f.store.putNormalMedia(session.token, declared.contentId, jpeg, { expectedBinding, mimeType });

  for (const schema of [6, 7]) {
    if (schema === 7) {
      f.writer.exec("BEGIN IMMEDIATE");
      try { enableSpeciesEnrichmentSchema(f.writer); f.writer.exec("COMMIT"); }
      catch (error) { f.writer.exec("ROLLBACK"); throw error; }
    }
    const snapshotDirectory = path.join(f.root, `rehearsal-schema-${schema}`);
    const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
    assert.equal(manifest.databaseSchema, schema);
    assert.equal(manifest.counts.normal_media_blobs, 1);
    assert.equal(manifest.counts.image_media_blobs, 1);
    const options = { snapshotDirectory, scratchParent: f.root, expectedSha256: manifest.sha256, targetSchema: schema };
    await assert.rejects(verifyProjectSnapshotUpgrade(options), /erwartete Projektkennung/);
    await assert.rejects(verifyProjectSnapshotUpgrade({ ...options, expectedProjectId: projectId }), /gehört nicht zu dieser Prüfprobe/);
    const before = await originalBytes(f.filename);
    const report = await verifyProjectSnapshotUpgrade({ ...options, expectedProjectId: session.projectId });
    assert.deepEqual(report, { passed: true, sourceSchema: schema, targetSchema: schema, snapshotSha256: manifest.sha256,
      originalTablesPreserved: 16, snapshotUnchanged: true, users: 2, enabledAdmins: 2, approvedSpecies: 0, openConflicts: 0,
      projectId: session.projectId, galleryMediaFiles: 1, normalMediaFiles: 1 });
    assert.deepEqual(await originalBytes(f.filename), before);
    assert.deepEqual((await fs.readdir(f.root)).filter(entry => entry.startsWith("arten-upgrade-")), []);
    if (schema === 6) {
      await assert.rejects(verifyProjectSnapshotUpgrade({ ...options, targetSchema: 7, expectedProjectId: session.projectId }), /unerwartetes Datenbankformat/);
      f.writer.prepare("INSERT INTO meta VALUES (?,'1')").run(`species_enrichment_media:${id}:${slot}:${digest(jpeg)}`);
      const bridge = path.join(f.root, "historical-enrichment-marker");
      const bridged = await createSharedProjectSnapshot({ filename: f.filename, destination: bridge, localStorageConfirmed: true });
      assert.equal(bridged.databaseSchema, 6);
      assert.deepEqual(await verifyProjectSnapshotUpgrade({ ...options, snapshotDirectory: bridge,
        expectedSha256: bridged.sha256, expectedProjectId: session.projectId, targetSchema: 7 }),
      { ...report, targetSchema: 7, snapshotSha256: bridged.sha256 });
    }
  }
});

test("Dienstwechsel bereitet ausschließlich aus einem angehaltenen Schema-4-Bestand eine eigene Startkopie vor", async (t) => {
  const f = await fixture(t);
  previousFive(f.writer);
  f.writer.exec("DROP TABLE image_media_assets; DROP TABLE image_media_blobs; PRAGMA user_version=4;");
  const sourceDirectory = path.join(f.root, "stopped"), candidateDirectory = path.join(f.root, "candidate"),
    backupParent = path.join(f.root, "evidence"), scratchParent = path.join(f.root, "scratch");
  const source = path.join(sourceDirectory, "project.sqlite"), target = path.join(candidateDirectory, "project.sqlite");
  await createSharedProjectSnapshot({ filename: f.filename, destination: sourceDirectory, localStorageConfirmed: true });
  await Promise.all([candidateDirectory, backupParent, scratchParent].map(directory => fs.mkdir(directory)));
  const input = { sourceDirectory, candidateDirectory, backupParent, scratchParent, sourceStoppedConfirmed: true };
  const before = await originalBytes(source);
  await assert.rejects(stageSharedProjectUpgrade({ ...input, sourceStoppedConfirmed: false }), /angehaltene Quelle/);
  await assert.rejects(stageSharedProjectUpgrade({ ...input, candidateDirectory: sourceDirectory }), /getrennte Ordner/);
  await fs.writeFile(`${source}-wal`, "unexpected fixture sidecar", { flag: "wx" });
  await assert.rejects(stageSharedProjectUpgrade(input), /SQLite-Begleitdateien/);
  await fs.unlink(`${source}-wal`);
  assert.deepEqual(await fs.readdir(candidateDirectory), []);
  assert.deepEqual(await fs.readdir(backupParent), []);

  const result = await stageSharedProjectUpgrade(input);
  assert.equal(result.passed, true);
  assert.equal(result.sourceSchema, 4);
  assert.equal(result.users, 1);
  assert.deepEqual(await fs.readFile(target), await fs.readFile(path.join(backupParent, "cutover-snapshot", "project.sqlite")));
  await assert.rejects(stageSharedProjectUpgrade(input), /bereits belegt/);
  createSharedProjectStore({ filename: target, localStorageConfirmed: true }).close();
  const db = new DatabaseSync(target, { readOnly: true });
  try { assert.equal(db.prepare("PRAGMA user_version").get().user_version, 6); }
  finally { db.close(); }
  assert.deepEqual(await originalBytes(source), before);
});

test("Dienstwechsel prüft eine geschlossene WAL-Quelle im aktuellen Format ohne Seitendateien oder Änderungen am Original", async (t) => {
  const f = await fixture(t);
  const sourceDirectory = path.join(f.root, "cold-wal"), candidateDirectory = path.join(f.root, "candidate"),
    backupParent = path.join(f.root, "evidence"), scratchParent = path.join(f.root, "scratch");
  await createSharedProjectSnapshot({ filename: f.filename, destination: sourceDirectory, localStorageConfirmed: true });
  await Promise.all([candidateDirectory, backupParent, scratchParent].map(directory => fs.mkdir(directory)));
  const source = path.join(sourceDirectory, "project.sqlite");
  const previousSourceHash = digest(await fs.readFile(source));
  const sourceWriter = new DatabaseSync(source);
  try {
    assert.equal(sourceWriter.prepare("PRAGMA journal_mode=WAL").get().journal_mode, "wal");
    sourceWriter.prepare("INSERT INTO audit (action, created_at) VALUES (?,?)").run("cold-fixture", "2026-11-20");
  } finally { sourceWriter.close(); }
  const before = await originalBytes(source);
  assert.equal(before[0].bytes[18], 2, "der gestoppte Bestand hat weiterhin einen WAL-Header");
  assert.equal(before[1].bytes, null);
  await assert.rejects(fs.stat(`${source}-shm`), { code: "ENOENT" });
  const input = { sourceDirectory, candidateDirectory, backupParent, scratchParent, sourceStoppedConfirmed: true,
    expectedSourceSchema: 6, expectedProjectId: projectId, maximumColdBytes: 2 * 1024 * 1024 };
  const expectedSourceSha256 = digest(before[0].bytes);
  assert.notEqual(expectedSourceSha256, previousSourceHash);
  await assert.rejects(stageSharedProjectUpgrade({ ...input, expectedProjectId: undefined }), /erwartete Projektkennung/);
  await assert.rejects(stageSharedProjectUpgrade({ ...input, expectedProjectId: "22222222-2222-4222-8222-222222222222" }), /nicht zum erwarteten/);
  await assert.rejects(stageSharedProjectUpgrade({ ...input, expectedSourceSchema: 7 }), /Schema 7/);
  await assert.rejects(stageSharedProjectUpgrade({ ...input, maximumColdBytes: 100 }), /begrenzte Prüfvolumen/);
  await assert.rejects(stageSharedProjectUpgrade({ ...input, expectedSourceSha256: "ungültig" }), /Quellprüfsumme/);
  await assert.rejects(stageSharedProjectUpgrade({ ...input, expectedSourceSha256: previousSourceHash }), /bestätigten Prüfsumme/);
  assert.deepEqual(await fs.readdir(candidateDirectory), []);
  assert.deepEqual(await fs.readdir(scratchParent), []);
  assert.deepEqual(await fs.readdir(backupParent), []);
  const result = await stageSharedProjectUpgrade({ ...input, expectedSourceSha256 });
  assert.equal(result.sourceSchema, 6);
  assert.equal(result.sourceSha256, expectedSourceSha256);
  assert.equal(result.sourceUnchanged, true);
  assert.equal(result.candidateVerified, true);
  assert.deepEqual(await originalBytes(source), before);
  await assert.rejects(fs.stat(`${source}-shm`), { code: "ENOENT" });
  assert.deepEqual(await fs.readdir(scratchParent), []);
  const candidate = new DatabaseSync(path.join(candidateDirectory, "project.sqlite"), { readOnly: true });
  try {
    assert.equal(candidate.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
    assert.equal(candidate.prepare("SELECT count(*) AS n FROM audit WHERE action='cold-fixture'").get().n, 1);
  } finally { candidate.close(); }
});

test("historisches genaues Schema 5 bleibt ohne Normaldateitabellen bytegleich sicherbar", async (t) => {
  const f = await fixture(t); previousFive(f.writer);
  const before = await originalBytes(f.filename), snapshotDirectory = path.join(f.root, "old-five"), destination = path.join(f.root, "five-copy.sqlite");
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  assert.equal(manifest.databaseSchema, 5); assert.equal(Object.hasOwn(manifest.counts, "normal_media_blobs"), false);
  await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination, localStorageConfirmed: true });
  assert.deepEqual(await originalBytes(f.filename), before);
  const probe = new DatabaseSync(destination, { readOnly: true });
  try { assert.equal(probe.prepare("PRAGMA user_version").get().user_version, 5); } finally { probe.close(); }
});

test("Dienstwechsel akzeptiert keine zwischen Sicherung und Wiederherstellung ersetzte Kopie", async (t) => {
  const f = await fixture(t);
  const sourceDirectory = path.join(f.root, "stopped"), alternateDirectory = path.join(f.root, "alternate");
  const scratchParent = path.join(f.root, "scratch"), backupParent = path.join(f.root, "backup"), candidateDirectory = path.join(f.root, "candidate");
  const snapshot = await createSharedProjectSnapshot({ filename: f.filename, destination: sourceDirectory, localStorageConfirmed: true });
  f.writer.prepare("INSERT INTO audit(action,created_at) VALUES (?,?)").run("alternate-snapshot", "2026-11-21");
  const alternate = await createSharedProjectSnapshot({ filename: f.filename, destination: alternateDirectory, localStorageConfirmed: true });
  assert.equal(alternate.projectId, snapshot.projectId);
  assert.notEqual(alternate.sha256, snapshot.sha256);
  await Promise.all([scratchParent, backupParent, candidateDirectory].map(directory => fs.mkdir(directory)));
  const backup = path.join(backupParent, "cutover-snapshot"), rename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    await rename(from, to);
    if (to === path.join(backup, "snapshot.json")) {
      for (const name of ["project.sqlite", "snapshot.json"]) await fs.copyFile(path.join(alternateDirectory, name), path.join(backup, name));
    }
  });
  await assert.rejects(stageSharedProjectUpgrade({ sourceDirectory, scratchParent, backupParent, candidateDirectory,
    sourceStoppedConfirmed: true, expectedSourceSchema: snapshot.databaseSchema, expectedProjectId: snapshot.projectId }),
  { code: "BACKUP_SOURCE_CHECKSUM_MISMATCH" });
  assert.deepEqual(await fs.readdir(candidateDirectory), []);
  assert.equal((await verifySharedProjectSnapshot({ snapshotDirectory: sourceDirectory, localStorageConfirmed: true })).sha256, snapshot.sha256);
});

test("unbekannte Versionen, unpassende Tabellen und veränderte Spalten ergeben keinen Sicherungsnachweis", async (t) => {
  for (const sql of ["PRAGMA user_version=0", "PRAGMA user_version=2", "PRAGMA user_version=3", "PRAGMA user_version=7", "PRAGMA user_version=8",
    "DROP TABLE page_authoring_receipts", "CREATE TABLE unexpected(value TEXT)", "ALTER TABLE website_alt_receipts ADD COLUMN unexpected TEXT", "PRAGMA user_version=1"]) {
    await t.test(sql, async (t) => {
      const f = await fixture(t), destination = path.join(f.root, "snapshot"); f.writer.exec(sql);
      const requestedVersion = /^PRAGMA user_version=(\d+)$/.exec(sql)?.[1];
      if (requestedVersion !== undefined) assert.equal(f.writer.prepare("PRAGMA user_version").get().user_version,
        Number(requestedVersion), "Die negative Probe muss ihre abweichende Quellversion tatsächlich gesetzt haben.");
      if (sql === "CREATE TABLE unexpected(value TEXT)") assert.equal(f.writer.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name='unexpected'").get().n,
        1, "Die Gegenprobe muss tatsächlich eine zusätzliche Quelltabelle besitzen.");
      const before = await originalBytes(f.filename);
      let unexpectedManifest;
      try {
        await assert.rejects(async () => {
          unexpectedManifest = await createSharedProjectSnapshot({ filename: f.filename, destination, localStorageConfirmed: true });
        }, sql === "PRAGMA user_version=7" ? /Artvorschlagsgrenze/ : /unbekanntes Format|unterstützten Format/);
      } catch (error) {
        if (unexpectedManifest) {
          let sourceProbe, copyProbe;
          try {
            sourceProbe = new DatabaseSync(f.filename, { readOnly: true });
            copyProbe = new DatabaseSync(path.join(destination, "project.sqlite"), { readOnly: true });
            error.message += ` · Synthetische Diagnose: ${JSON.stringify({ sql,
              writerVersion: f.writer.prepare("PRAGMA user_version").get().user_version,
              freshSourceVersion: sourceProbe.prepare("PRAGMA user_version").get().user_version,
              copyVersion: copyProbe.prepare("PRAGMA user_version").get().user_version,
              manifestVersion: unexpectedManifest.databaseSchema })}`;
          } catch { error.message += " · Zusätzliche synthetische Versionsdiagnose nicht verfügbar."; }
          finally { sourceProbe?.close(); copyProbe?.close(); }
        }
        throw error;
      }
      assert.deepEqual(await originalBytes(f.filename), before);
      await assert.rejects(fs.stat(path.join(destination, "snapshot.json")), { code: "ENOENT" });
      await assert.rejects(fs.stat(destination), { code: "ENOENT" });
    });
  }
});

test("abgewiesenes Schema räumt ein kurzzeitig gesperrtes eigenes Sicherungsziel erneut auf und erzeugt keinen Nachweis", async (t) => {
  const f = await fixture(t), destination = path.join(f.root, "busy-own-snapshot"); f.writer.exec("CREATE TABLE unexpected(value TEXT)");
  const before = await originalBytes(f.filename), remove = fs.rm; let attempts = 0;
  fs.rm = async (target, options) => {
    if (target === destination && attempts++ === 0) throw Object.assign(new Error("Synthetic transient Windows removal lock"), { code: "EBUSY" });
    return remove(target, options);
  };
  try {
    await assert.rejects(createSharedProjectSnapshot({ filename: f.filename, destination, localStorageConfirmed: true }), /unterstützten Format/);
    assert.ok(attempts > 1, "Ein kurzzeitiger Windows-Löschfehler darf nicht still verschluckt werden.");
    assert.deepEqual(await originalBytes(f.filename), before); await assert.rejects(fs.stat(destination), { code: "ENOENT" });
    await assert.rejects(fs.stat(path.join(destination, "snapshot.json")), { code: "ENOENT" });
    assert.equal(f.writer.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='unexpected'").get().n, 1);
  } finally { fs.rm = remove; }
});

test("dauerhaft gesperrtes eigenes Ziel meldet Aufräumfehler zusammen mit der Schemaablehnung und bleibt ohne Manifest", async (t) => {
  const f = await fixture(t), destination = path.join(f.root, "permanently-busy-snapshot"); f.writer.exec("CREATE TABLE unexpected(value TEXT)");
  const before = await originalBytes(f.filename), remove = fs.rm;
  fs.rm = async (target, options) => {
    if (target === destination) throw Object.assign(new Error("Synthetic persistent removal lock"), { code: "EBUSY" });
    return remove(target, options);
  };
  try {
    await assert.rejects(createSharedProjectSnapshot({ filename: f.filename, destination, localStorageConfirmed: true }),
      (error) => error instanceof AggregateError && /unterstützten Format/.test(error.errors[0].message) && error.errors[1].code === "EBUSY" && /nicht entfernt/.test(error.message));
    assert.deepEqual(await originalBytes(f.filename), before); await assert.rejects(fs.stat(path.join(destination, "snapshot.json")), { code: "ENOENT" });
  } finally { fs.rm = remove; }
});

test("Restore bindet die Schemanummer an die geprüften Bytes und entfernt eine abgewiesene eigene Kopie", async (t) => {
  const f = await fixture(t), snapshotDirectory = path.join(f.root, "snapshot"), target = path.join(f.root, "restore.sqlite");
  const manifest = await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  const manifestFile = path.join(snapshotDirectory, "snapshot.json");
  await fs.writeFile(manifestFile, JSON.stringify({ ...manifest, databaseSchema: 8 }));
  await assert.rejects(validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: target, localStorageConfirmed: true }), /Ungültiger Sicherungsnachweis/);
  await assert.rejects(fs.stat(target), { code: "ENOENT" });
  for (const databaseSchema of [1, 7]) {
    await fs.writeFile(manifestFile, JSON.stringify({ ...manifest, databaseSchema }));
    await assert.rejects(validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: target, localStorageConfirmed: true }), /passt nicht zum Sicherungsnachweis/);
    await assert.rejects(fs.stat(target), { code: "ENOENT" });
  }
});

test("NAS-Sicherung überschreibt weder vorhandene Sicherung noch ein bestehendes Restoreziel", async (t) => {
  const f = await fixture(t), snapshotDirectory = path.join(f.root, "snapshot");
  await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  await assert.rejects(createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true }), { code: "EEXIST" });
  const bytes = await fs.readFile(f.filename);
  await assert.rejects(validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: f.filename, localStorageConfirmed: true }), { code: "EEXIST" });
  assert.deepEqual(await fs.readFile(f.filename), bytes);
});

test("veränderte Sicherungsbytes und fehlende lokale Bestätigung stoppen vor Restoreanlage", async (t) => {
  const f = await fixture(t), snapshotDirectory = path.join(f.root, "snapshot"), target = path.join(f.root, "restore.sqlite");
  await assert.rejects(createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory }), /bestätigt/);
  await createSharedProjectSnapshot({ filename: f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  await fs.appendFile(path.join(snapshotDirectory, "project.sqlite"), "corrupted");
  await assert.rejects(validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: target, localStorageConfirmed: true }), /Sicherungsbytes/);
  await assert.rejects(fs.stat(target), { code: "ENOENT" });
});

test("Konfiguration erlaubt nur explizite HTTPS-Adresse, keinen fremden Browserursprung und kein Überschreiben", async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "nas-config-"));
  t.after(() => fs.rm(assertTestTempPath(root), { recursive: true, force: true }));
  const configuration = createNasServiceConfiguration("https://project.example.org");
  assert.equal(configuration.host, "0.0.0.0"); assert.deepEqual(configuration.allowedOrigins, []);
  assert.ok(configuration.allowedHosts.includes("project.example.org"));
  for (const input of ["http://project.example.org", "https://a:b@project.example.org", "https://project.example.org/path", "https://localhost", "https://127.0.0.1"]) {
    assert.throws(() => createNasServiceConfiguration(input));
  }
  const filename = path.join(root, "service.json");
  await writeNasServiceConfiguration(filename, "https://project.example.org");
  await assert.rejects(writeNasServiceConfiguration(filename, "https://other.example.org"), { code: "EEXIST" });
  assert.deepEqual(JSON.parse(await fs.readFile(filename, "utf8")), configuration);
});
