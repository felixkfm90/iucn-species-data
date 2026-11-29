import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createLightroomCatalogTransfer } from "../species-explorer/lightroom-catalog-transfer.mjs";
import { fixture } from "../species-explorer/shared-project/test-fixtures.mjs";
import { createLightroomCheckpoint, restoreLightroomCheckpoint, runScheduledLightroomCheckpoint, verifyLightroomCheckpoint } from "./lightroom-checkpoint.mjs";

async function setup(t, { registered = true } = {}) {
  const temp = fixture();
  t.after(() => temp.cleanup());
  const live = path.join(temp.root, "live"), archive = path.join(temp.root, "archive"), target = path.join(temp.root, "target");
  const filename = path.join(live, "project.sqlite"), catalogPath = path.join(temp.root, "FN.lrcat");
  const expectedTargetId = randomUUID(), packageName = "erste-fassung";
  await Promise.all([live, archive, target].map(folder => fs.mkdir(folder)));
  await fs.writeFile(path.join(target, ".arten-explorer-backup-target"), `${expectedTargetId}\n`);
  await fs.writeFile(catalogPath, "Originaler Testkatalog");
  await fs.writeFile(path.join(temp.root, "FN.lrcat-data"), "Erster Begleitstand");
  const transfer = createLightroomCatalogTransfer({ inspectDevice: async () => ({ local: true, lightroomOpen: false }), available: async () => 100000 });
  const first = await transfer.prepare({ catalogPath, packageRoot: path.join(archive, packageName), catalogId: "fn-katalog" });
  const { store, a, b } = await temp.initialized({ filename, lightroomCatalogRoot: archive });
  const admin = account => store.login({ username: `fixture-admin-${account}`, password: temp.password,
    deviceLabel: `PC ${account}`, deviceRenewal: "desktop" });
  const [editor, other] = await Promise.all([admin("a"), admin("b")]);
  if (registered) await store.lightroomHandoff.act(editor.token, { action: "initialize", catalogId: first.catalogId, revision: first.revision, packageName, confirmed: true });
  const options = { filename, sourceArchiveRoot: archive, targetRoot: target, expectedTargetId, expectedProjectId: a.projectId, localStorageConfirmed: true };
  const pool = path.join(target, "lightroom", b.projectId, "packages"), checkpoints = path.join(target, "lightroom", a.projectId, "checkpoints");
  return { temp, archive, target, pool, checkpoints, store, transfer, first, packageName, options, editor, other,
    binding: result => ({ ...options, checkpointId: result.checkpointId, expectedCheckpointSha256: result.checkpointSha256 }) };
}

test("Lightroom-Sicherung führt abgeschlossene und aktive Stände zusammen und kopiert jede Archivfassung nur einmal", async t => {
  const f = await setup(t), assignmentId = randomUUID();
  await f.store.lightroomHandoff.act(f.editor.token, { action: "checkout", assignmentId, revision: f.first.revision });
  const firstCheckpoint = await createLightroomCheckpoint(f.options);
  assert.deepEqual([firstCheckpoint.packages, firstCheckpoint.copied, firstCheckpoint.reused], [1, 1, 0]);
  const existing = path.join(f.pool, f.first.revision, "catalog", "FN.lrcat"), firstIdentity = await fs.stat(existing, { bigint: true });
  const work = await f.transfer.restore({ packageRoot: path.join(f.archive, f.packageName), destination: path.join(f.temp.root, "work"),
    expectedRevision: f.first.revision });
  await fs.writeFile(work.catalogPath, "Neue Testbearbeitung");
  const packageName = "zweite-fassung";
  const next = await f.transfer.prepare({ catalogPath: work.catalogPath, packageRoot: path.join(f.archive, packageName) });
  await f.store.lightroomHandoff.act(f.editor.token, { action: "return", assignmentId, revision: next.revision, packageName, confirmed: true });
  const nextId = randomUUID();
  await f.store.lightroomHandoff.act(f.other.token, { action: "checkout", assignmentId: nextId, revision: next.revision });
  await fs.mkdir(path.join(f.archive, "offener-arbeitsrest"));

  const secondCheckpoint = await createLightroomCheckpoint(f.options);
  assert.deepEqual([secondCheckpoint.packages, secondCheckpoint.copied, secondCheckpoint.reused], [2, 1, 1]);
  assert.equal((await fs.stat(existing, { bigint: true })).ino, firstIdentity.ino);
  assert.equal((await fs.stat(existing, { bigint: true })).mtimeNs, firstIdentity.mtimeNs);
  const repeated = await createLightroomCheckpoint(f.options);
  assert.deepEqual([repeated.packages, repeated.copied, repeated.reused], [2, 0, 2]);
  const indexFile = path.join(f.checkpoints, secondCheckpoint.checkpointId, "checkpoint.json");
  const index = JSON.parse(await fs.readFile(indexFile, "utf8"));
  assert.deepEqual(index.packages.map(item => item.packageName), [f.packageName, packageName]);
  assert.equal((await verifyLightroomCheckpoint(f.binding(firstCheckpoint))).packages, 1);
  assert.equal((await verifyLightroomCheckpoint(f.binding(secondCheckpoint))).packages, 2);

  const destination = path.join(f.temp.root, "restore");
  const restored = await restoreLightroomCheckpoint({ ...f.binding(secondCheckpoint), destination });
  assert.equal(restored.databaseSha256, secondCheckpoint.databaseSha256);
  assert.equal(await fs.readFile(path.join(destination, "archive", f.packageName, "catalog", "FN.lrcat"), "utf8"), "Originaler Testkatalog");
  assert.equal(await fs.readFile(path.join(destination, "archive", packageName, "catalog", "FN.lrcat"), "utf8"), "Neue Testbearbeitung");
  assert.equal(await fs.readFile(path.join(destination, "archive", packageName, "catalog", "FN.lrcat-data"), "utf8"), "Erster Begleitstand");
  await assert.rejects(restoreLightroomCheckpoint({ ...f.binding(secondCheckpoint), destination }), /already exists|EEXIST/);
  const restoredStore = f.temp.open({ filename: path.join(destination, "project.sqlite"), lightroomCatalogRoot: path.join(destination, "archive") });
  assert.equal(restoredStore.lightroomHandoff.status(f.other.token).assignment.id, nextId);
  assert.equal(restoredStore.lightroomHandoff.status(f.other.token).head.revision, next.revision);
  assert.equal(f.store.lightroomHandoff.status(f.other.token).assignment.id, nextId);
});

test("Falsches Ziel, abweichende Prüfsumme und beschädigte Archivbytes erzeugen keinen Abschlussnachweis", async t => {
  const f = await setup(t);
  await assert.rejects(createLightroomCheckpoint({ ...f.options, expectedTargetId: randomUUID() }), /Kennung/);
  await assert.rejects(createLightroomCheckpoint({ ...f.options, targetRoot: f.archive }), /getrennte Pfade/);
  assert.deepEqual(await fs.readdir(f.target), [".arten-explorer-backup-target"]);
  const source = path.join(f.archive, f.packageName, "catalog", "FN.lrcat");
  const original = await fs.readFile(source);
  const wrong = Buffer.alloc(original.length, 0x4e);
  await fs.writeFile(source, wrong);
  await assert.rejects(runScheduledLightroomCheckpoint(f.options), /Prüfsumme|Katalogkopie|Datei/);
  assert.deepEqual(await fs.readdir(path.join(path.dirname(f.checkpoints), "scheduled")), []);
  await assert.rejects(createLightroomCheckpoint(f.options), /Prüfsumme|Katalogkopie|Datei/);
  const [interrupted] = await fs.readdir(f.checkpoints);
  await assert.rejects(fs.access(path.join(f.checkpoints, interrupted, "checkpoint.json")), { code: "ENOENT" });
  await fs.writeFile(source, original);

  const saved = await createLightroomCheckpoint(f.options), missing = path.join(f.temp.root, "wrong-bind");
  await assert.rejects(restoreLightroomCheckpoint({ ...f.binding(saved), expectedCheckpointSha256: "0".repeat(64), destination: missing }), /Prüfsumme/);
  await assert.rejects(fs.access(missing), { code: "ENOENT" });
  await fs.writeFile(path.join(f.pool, f.first.revision, "catalog", "FN.lrcat"), wrong);
  await assert.rejects(verifyLightroomCheckpoint(f.binding(saved)), /Prüfsumme/);
  const destination = path.join(f.temp.root, "broken-restore");
  await assert.rejects(restoreLightroomCheckpoint({ ...f.binding(saved), destination }), /Prüfsumme/);
  await assert.rejects(fs.access(path.join(destination, "restored.json")), { code: "ENOENT" });
  assert.deepEqual(await fs.readFile(source), original);
});

test("DSM-Serie bewahrt drei gemeinsame Sicherungspunkte auf und erhält manuelle Stände sowie Katalogarchive", async t => {
  const f = await setup(t);
  const manual = await createLightroomCheckpoint(f.options);
  const first = await runScheduledLightroomCheckpoint(f.options);
  const scheduled = path.join(path.dirname(f.checkpoints), "scheduled");
  const foreign = randomUUID(), untouched = path.join(scheduled, foreign);
  await fs.mkdir(untouched);
  await fs.writeFile(path.join(untouched, "fremd.txt"), "unverändert");
  const next = [];
  for (let index = 0; index < 3; index++) next.push(await runScheduledLightroomCheckpoint(f.options));
  const last = next.at(-1);
  assert.deepEqual(new Set(last.retention.retained), new Set(next.map(value => value.checkpointId)));
  assert.deepEqual(last.retention.removed, [first.checkpointId]);
  assert.deepEqual(last.retention.unmanaged, [foreign]);
  assert.deepEqual(await fs.readdir(f.pool), [f.first.revision]);
  assert.ok(next.every(value => value.copied === 0 && value.reused === 1));
  assert.deepEqual((await fs.readdir(scheduled)).sort(), [...last.retention.retained, foreign].sort());
  assert.equal(await fs.readFile(path.join(untouched, "fremd.txt"), "utf8"), "unverändert");
  assert.equal((await verifyLightroomCheckpoint(f.binding(manual))).verified, true);
  const destination = path.join(f.temp.root, "scheduled-restore");
  assert.equal((await restoreLightroomCheckpoint({ ...f.binding(last), scheduled: true, destination })).restored, true);
  assert.equal(await fs.readFile(path.join(destination, "archive", f.packageName, "catalog", "FN.lrcat-data"), "utf8"), "Erster Begleitstand");
});

test("DSM-Sicherung läuft vor der ersten Katalogübergabe und hält einen parallelen Auftrag vor der Kopie an", async t => {
  const f = await setup(t, { registered: false });
  const result = await runScheduledLightroomCheckpoint(f.options);
  assert.equal(result.packages, 0);
  const binding = { ...f.binding(result), scheduled: true };
  assert.equal((await verifyLightroomCheckpoint(binding)).verified, true);
  const destination = path.join(f.temp.root, "before-first-handoff");
  const restored = await restoreLightroomCheckpoint({ ...binding, destination });
  assert.equal(restored.databaseSha256, result.databaseSha256);
  assert.deepEqual(await fs.readdir(path.join(destination, "archive")), []);
  const scheduled = path.join(path.dirname(f.checkpoints), "scheduled");
  const lock = path.join(scheduled, ".scheduled-lock");
  await fs.mkdir(lock);
  await assert.rejects(runScheduledLightroomCheckpoint(f.options), { code: "EEXIST" });
  assert.deepEqual((await fs.readdir(scheduled)).sort(), [".scheduled-lock", result.checkpointId].sort());
});
