import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { assertTestTempPath, tmpdir } from "../scripts/test-temp.mjs";
import { createLightroomCatalogTransfer } from "../species-explorer/lightroom-catalog-transfer.mjs";
import { createLightroomArchivePool } from "./lightroom-archive-pool.mjs";

async function fixture(t) {
  const root = assertTestTempPath(await fs.mkdtemp(path.join(tmpdir(), "lr-archive-pool-")));
  t.after(() => fs.rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const local = path.join(root, "working"), archive = path.join(root, "archive"), pool = path.join(root, "pool");
  await Promise.all([local, archive, pool].map(directory => fs.mkdir(directory)));
  const catalogPath = path.join(local, "FN.lrcat"), sidecar = path.join(local, "FN.lrcat-data"), packageName = "first";
  const packageRoot = path.join(archive, packageName);
  await fs.writeFile(catalogPath, "Synthetischer Katalog");
  await fs.mkdir(sidecar);
  await fs.writeFile(path.join(sidecar, "011.ldb"), "Synthetische Begleitdaten");
  const seedTransfer = createLightroomCatalogTransfer({ inspectDevice: async () => ({ local: true, lightroomOpen: false }) });
  const summary = await seedTransfer.prepare({ catalogPath, packageRoot, catalogId: "fn-katalog" });
  const descriptor = { ...summary, packageName };
  const transfer = createLightroomCatalogTransfer({ inspectDevice() { throw new Error("Der Pool öffnet keine Lightroom-Arbeitsdatei."); } });
  return { root, archive, pool, packageRoot, descriptor, summary, transfer };
}

test("Zwei Sicherungsläufe veröffentlichen eine Katalogrevision einmal und stellen die Archivbytes getrennt wieder her", async t => {
  const f = await fixture(t);
  const pool = createLightroomArchivePool({ root: f.pool, transfer: f.transfer });
  const peer = createLightroomArchivePool({ root: f.pool, transfer: f.transfer });
  const args = { descriptor: f.descriptor, sourceArchiveRoot: f.archive };
  const created = await Promise.all([pool.ensure(args), peer.ensure(args), pool.ensure(args)]);
  assert.equal(created.filter(result => result.copied).length, 1);
  assert.deepEqual(await fs.readdir(f.pool), [f.descriptor.revision]);
  assert.deepEqual(await pool.verify({ descriptor: f.descriptor }), f.summary);
  const copied = path.join(f.pool, f.descriptor.revision), destination = path.join(f.root, "restored-package");
  const manifest = folder => path.join(folder, "catalog", "fn-catalog-transfer.json");
  const backupManifest = await fs.readFile(manifest(copied));
  assert.deepEqual(backupManifest, await fs.readFile(manifest(f.packageRoot)));
  const restoreArgs = { descriptor: f.descriptor, destination };
  assert.deepEqual(await pool.restore(restoreArgs), f.summary);
  assert.deepEqual(await f.transfer.verify({ packageRoot: destination }), f.summary);
  assert.deepEqual(await fs.readFile(manifest(destination)), backupManifest);
  await assert.rejects(pool.restore(restoreArgs), { code: "EEXIST" });
  await assert.rejects(pool.restore({ ...restoreArgs, destination: path.join(f.pool, "other") }), /müssen getrennt sein/);
  const oldName = path.join(f.archive, "unavailable-first");
  await fs.rename(f.packageRoot, oldName);
  assert.deepEqual(await pool.ensure(args), { copied: false });
  assert.deepEqual(await fs.readFile(manifest(copied)), backupManifest);
});

test("Gleich große Archivschäden werden von der Vollprüfung erkannt und nicht vom Wiederanlauf überschrieben", async t => {
  const f = await fixture(t), pool = createLightroomArchivePool({ root: f.pool, transfer: f.transfer });
  const args = { descriptor: f.descriptor, sourceArchiveRoot: f.archive };
  await pool.ensure(args);
  const filename = path.join(f.pool, f.descriptor.revision, "catalog", "FN.lrcat");
  const original = await fs.readFile(filename), damaged = Buffer.alloc(original.length, 0x58);
  await fs.writeFile(filename, damaged);
  // A structural reuse check avoids rereading all already copied catalog bytes;
  // an explicit integrity check and the restore path still hash them.
  assert.deepEqual(await pool.ensure(args), { copied: false });
  await assert.rejects(pool.verify({ descriptor: f.descriptor }), /Prüfsumme/);
  await assert.rejects(pool.restore({ descriptor: f.descriptor, destination: path.join(f.root, "restore-invalid") }), /Prüfsumme/);
  assert.deepEqual(await fs.readFile(filename), damaged);
});

test("Eine fehlgeschlagene Kopie veröffentlicht keinen Revisionsordner und der nächste Lauf kann fortsetzen", async t => {
  const f = await fixture(t), stranger = path.join(f.pool, "fremd");
  await fs.mkdir(stranger);
  const copyArchivePackage = async ({ destination }) => {
    await fs.mkdir(destination);
    await fs.writeFile(path.join(destination, "Teildatei"), "eigene Teildaten");
    throw new Error("Synthetischer Kopierabbruch");
  };
  const args = { descriptor: f.descriptor, sourceArchiveRoot: f.archive };
  const failing = createLightroomArchivePool({ root: f.pool, transfer: { ...f.transfer, copyArchivePackage } });
  await assert.rejects(failing.ensure(args), /Kopierabbruch/);
  assert.deepEqual(await fs.readdir(f.pool), ["fremd"]);
  const pool = createLightroomArchivePool({ root: f.pool, transfer: f.transfer });
  assert.deepEqual(await pool.ensure(args), { copied: true });
  assert.deepEqual(await pool.verify({ descriptor: f.descriptor }), f.summary);
  assert.ok((await fs.stat(stranger)).isDirectory());
});

test("Archivnachweise binden Revision, Herkunft und Paketnamen und bewahren fremde Revisionsordner", async t => {
  const f = await fixture(t), pool = createLightroomArchivePool({ root: f.pool, transfer: f.transfer });
  const args = { descriptor: f.descriptor, sourceArchiveRoot: f.archive };
  await assert.rejects(pool.ensure({ ...args, sourceArchiveRoot: f.pool }), /müssen getrennt sein/);
  await assert.rejects(pool.ensure({ ...args, descriptor: { ...f.descriptor, packageName: "../pool" } }), /ungültig/);
  await assert.rejects(pool.ensure({ ...args, descriptor: { ...f.descriptor, bytes: f.descriptor.bytes + 1 } }), /stimmt nicht/);
  const occupied = path.join(f.pool, f.descriptor.revision);
  await fs.mkdir(occupied);
  await fs.writeFile(path.join(occupied, "fremder-inhalt"), "erhalten");
  await assert.rejects(pool.ensure(args));
  assert.deepEqual(await fs.readdir(occupied), ["fremder-inhalt"]);
  assert.equal(await fs.readFile(path.join(occupied, "fremder-inhalt"), "utf8"), "erhalten");
});
