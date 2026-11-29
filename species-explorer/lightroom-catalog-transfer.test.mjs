import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assertTestTempPath, tmpdir } from "../scripts/test-temp.mjs";
import { createLightroomCatalogTransfer } from "./lightroom-catalog-transfer.mjs";

const device = async () => ({ local: true, lightroomOpen: false });
const available = async () => 100000;
const manifestPath = root => path.join(root, "catalog", "fn-catalog-transfer.json");

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(tmpdir(), "lr-transfer-"));
  t.after(() => fs.rm(assertTestTempPath(root), { recursive: true, force: true }));
  const origin = path.join(root, "local"), catalogPath = path.join(origin, "FN Katalog.lrcat");
  const sidecar = path.join(origin, "FN Katalog.lrcat-data", "ai", "leveldb");
  await fs.mkdir(sidecar, { recursive: true });
  await fs.writeFile(catalogPath, "Synthetischer Lightroom-Katalog");
  await fs.writeFile(path.join(sidecar, "LOCK"), "");
  await fs.writeFile(path.join(sidecar, "011.ldb"), "Synthetische KI-Bearbeitung");
  await fs.mkdir(path.join(sidecar, "empty"));
  await fs.writeFile(path.join(origin, "Originalfoto.nrw"), "Unbeteiligtes Original");
  const transfer = createLightroomCatalogTransfer({ inspectDevice: device, available, ...options });
  return { root, catalogPath, sidecar, transfer, packageRoot: path.join(root, "stand-a"), catalogId: "fn-katalog" };
}

test("Zwei Lightroom-Revisionen behalten den geschlossenen Katalog samt vollständigem Begleitbaum", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.transfer.inspectSource(f), { catalogName: "FN Katalog.lrcat", companion: "directory", files: 3, bytes: 58 });
  const first = await f.transfer.prepare(f);
  assert.deepEqual(await f.transfer.verify(f), first);
  const destination = path.join(f.root, "PC B");
  const opened = await f.transfer.restore({ ...f, destination, expectedRevision: first.revision });
  assert.equal(await fs.readFile(opened.catalogPath, "utf8"), "Synthetischer Lightroom-Katalog");
  const targetSidecar = path.join(path.dirname(opened.catalogPath), "FN Katalog.lrcat-data", "ai", "leveldb");
  assert.equal((await fs.stat(path.join(targetSidecar, "LOCK"))).size, 0);
  assert.deepEqual(await fs.readdir(path.join(targetSidecar, "empty")), []);
  assert.equal(await fs.readFile(path.join(targetSidecar, "011.ldb"), "utf8"), "Synthetische KI-Bearbeitung");
  await assert.rejects(fs.access(path.join(path.dirname(opened.catalogPath), "Originalfoto.nrw")), { code: "ENOENT" });
  assert.equal((await f.transfer.inspectSource({ catalogPath: opened.catalogPath })).baseRevision, first.revision);
  await assert.rejects(f.transfer.prepare({ catalogPath: opened.catalogPath,
    packageRoot: path.join(f.root, "falscher Stand"), baseRevision: "0".repeat(64) }), /Herkunftsquittung/);
  await assert.rejects(f.transfer.prepare({ catalogPath: path.join(f.packageRoot, "catalog", "FN Katalog.lrcat"),
    packageRoot: path.join(f.root, "Archiv-als-Quelle"), catalogId: f.catalogId }), /lokale Arbeitskopie/);

  await fs.writeFile(opened.catalogPath, "Änderung am zweiten PC");
  const second = await f.transfer.prepare({ catalogPath: opened.catalogPath, packageRoot: path.join(f.root, "stand-b") });
  assert.notEqual(first.revision, second.revision);
  assert.equal(second.baseRevision, first.revision);
  assert.equal(second.catalogId, first.catalogId);
  assert.deepEqual(await f.transfer.verify(f), first);
  assert.equal(await fs.readFile(f.catalogPath, "utf8"), "Synthetischer Lightroom-Katalog");
  const returned = await f.transfer.restore({ packageRoot: path.join(f.root, "stand-b"),
    destination: path.join(f.root, "PC A neu"), expectedRevision: second.revision });
  assert.equal(await fs.readFile(returned.catalogPath, "utf8"), "Änderung am zweiten PC");
  await assert.rejects(f.transfer.restore({ ...f, destination, expectedRevision: first.revision }), { code: "EEXIST" });
  assert.equal(await fs.readFile(opened.catalogPath, "utf8"), "Änderung am zweiten PC");
  const confirmedCompanion = path.join(path.dirname(opened.catalogPath), "FN Katalog.lrcat-data");
  await fs.rename(confirmedCompanion, path.join(destination, "companion-kept"));
  await assert.rejects(f.transfer.prepare({ catalogPath: opened.catalogPath, packageRoot: path.join(f.root, "ohne-begleiter"),
    allowMissingCompanion: true }), /Begleitstand fehlt/);
});

test("Regulärer Konsolenaufruf prüft einen vorbereiteten Stand und meldet die gewählte Revision", async t => {
  const f = await fixture(t), expected = await f.transfer.prepare(f);
  const cli = fileURLToPath(new URL("../scripts/lightroom-catalog-transfer.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "verify", `--package-root=${f.packageRoot}`], { windowsHide: true });
  assert.deepEqual(JSON.parse(stdout), expected);
});

test("Fortschritt meldet Kopie plus Rücklesen und die abschließende Prüfung anhand der verarbeiteten Bytes", async t => {
  const f = await fixture(t, { available: async () => 1024 ** 2 });
  const catalogBytes = Buffer.alloc(512 * 1024, 7);
  await fs.writeFile(f.catalogPath, catalogBytes);
  const { bytes } = await f.transfer.inspectSource(f);

  const events = [];
  const onProgress = progress => events.push(progress);
  const prepared = await f.transfer.prepare({ ...f, onProgress });
  assert.deepEqual(await f.transfer.verify({ ...f, onProgress }), prepared);

  assert.equal(events[0].phase, "copy");
  const firstVerify = events.findIndex(event => event.phase === "verify");
  for (const [phase, total, reports] of [["copy", 2 * bytes, events.slice(0, firstVerify)], ["verify", bytes, events.slice(firstVerify)]]) {
    assert.deepEqual(reports[0], { phase, bytes: 0, total });
    assert.ok(reports[1].bytes < catalogBytes.length, "Fortschritt innerhalb der großen Katalogdatei");
    assert.deepEqual(reports.at(-1), { phase, bytes: total, total });
    assert.ok(reports.every((entry, index) => entry.phase === phase && entry.total === total
      && (index === 0 || entry.bytes > reports[index - 1].bytes)));
  }

  catalogBytes[0] ^= 1;
  await fs.writeFile(path.join(f.packageRoot, "catalog", path.basename(f.catalogPath)), catalogBytes);
  events.length = 0;
  await assert.rejects(f.transfer.verify({ ...f, onProgress }), /Prüfsumme/);
  assert.ok(events.at(-1).bytes < bytes, "Eine fehlgeschlagene Prüfung meldet keinen Abschluss");
});

test("Offener Lightroom-Prozess, Netz-Arbeitslaufwerk und jede Katalog-Arbeitsdatei sperren die Kopie", async t => {
  const f = await fixture(t);
  for (const state of [{ local: false, lightroomOpen: false }, { local: true }, { local: true, lightroomOpen: true }]) {
    const transfer = createLightroomCatalogTransfer({ inspectDevice: async () => state, available });
    await assert.rejects(transfer.prepare(f), /lokales Laufwerk|normal schließen/);
  }
  for (const suffix of [".lock", "-wal", "-shm", "-journal"]) {
    const filename = f.catalogPath + suffix;
    await fs.writeFile(filename, "");
    await assert.rejects(f.transfer.prepare(f), /Arbeitsdateien/);
    await fs.unlink(filename);
  }
  await assert.rejects(fs.access(f.packageRoot), { code: "ENOENT" });
});

test("Ein geänderter Quellstand bleibt ohne fertige Katalogfassung", async t => {
  const f = await fixture(t);
  let checks = 0;
  const transfer = createLightroomCatalogTransfer({ available, inspectDevice: async () => {
    if (++checks === 2) await fs.writeFile(f.catalogPath, "Parallel geänderte Quelldatei");
    return device();
  } });
  await assert.rejects(transfer.prepare(f), /während der Kopie geändert/);
  await assert.rejects(fs.access(manifestPath(f.packageRoot)), { code: "ENOENT" });
  assert.equal(await fs.readFile(f.catalogPath, "utf8"), "Parallel geänderte Quelldatei");
});

test("Falsche Revision, veränderte Bytes oder fehlender Speicher können keine Arbeitskopie aktivieren", async t => {
  const f = await fixture(t);
  const insufficient = createLightroomCatalogTransfer({ inspectDevice: device, available: async () => 1 });
  await assert.rejects(insufficient.prepare(f), /Zu wenig freier Speicher/);
  const first = await f.transfer.prepare(f), destination = path.join(f.root, "Ziel");
  await assert.rejects(f.transfer.restore({ ...f, destination, expectedRevision: "0".repeat(64) }), /gewählten Revision/);
  await assert.rejects(fs.access(destination), { code: "ENOENT" });
  const catalog = path.join(f.packageRoot, "catalog", "FN Katalog.lrcat");
  const damaged = await fs.readFile(catalog);
  damaged[0] ^= 1;
  await fs.writeFile(catalog, damaged);
  await assert.rejects(f.transfer.verify(f), /Prüfsumme/);
  await assert.rejects(f.transfer.restore({ ...f, destination, expectedRevision: first.revision }), /Prüfsumme/);
  await assert.rejects(fs.access(manifestPath(destination)), { code: "ENOENT" });
});

test("Fehlende oder leere Begleitdatei wird sichtbar und begrenzte Pfade bleiben erzwungen", async t => {
  const f = await fixture(t);
  await assert.rejects(f.transfer.prepare({ ...f, packageRoot: path.join(f.sidecar, "Paket") }), /außerhalb/);
  const catalogPath = path.join(f.root, "Klein.lrcat"), sidecar = path.join(f.root, "Klein.lrcat-data");
  await fs.writeFile(catalogPath, "Synthetischer Katalog");
  assert.equal((await f.transfer.inspectSource({ catalogPath })).companion, "absent");
  await assert.rejects(f.transfer.prepare({ ...f, catalogPath }), /Begleitstand fehlt/);
  const legacyRoot = path.join(f.root, "alter-stand");
  const legacy = await f.transfer.prepare({ ...f, catalogPath, packageRoot: legacyRoot, allowMissingCompanion: true });
  assert.equal(legacy.companion, "absent");
  const oldCopy = await f.transfer.restore({ packageRoot: legacyRoot, destination: path.join(f.root, "alter-lokal"), expectedRevision: legacy.revision });
  const legacyReturn = await f.transfer.prepare({ catalogPath: oldCopy.catalogPath, packageRoot: path.join(f.root, "alter-zurück") });
  assert.equal(legacyReturn.companion, "absent");
  assert.equal(legacyReturn.baseRevision, legacy.revision);
  await fs.writeFile(sidecar, "");
  assert.equal((await f.transfer.inspectSource({ catalogPath })).companion, "file");
  await f.transfer.prepare({ ...f, catalogPath });
  const filename = manifestPath(f.packageRoot);
  const { revision: _revision, ...bad } = JSON.parse(await fs.readFile(filename, "utf8"));
  bad.entries[0].path = "../Fremd.lrcat";
  await fs.writeFile(filename, JSON.stringify({ ...bad, revision: createHash("sha256").update(JSON.stringify(bad)).digest("hex") }));
  await assert.rejects(f.transfer.verify(f), /ungültige Dateieinträge/);
});

test("Archivkopien behalten Nachweisbytes sowie Begleitordner und Begleitdateien ohne Desktop-Prüfung", async t => {
  const f = await fixture(t);
  const first = await f.transfer.prepare(f);
  const singleCatalog = path.join(f.root, "Einzeldatei.lrcat"), singlePackage = path.join(f.root, "einzelpaket");
  await fs.writeFile(singleCatalog, "Archiv mit einzelner Begleitdatei");
  await fs.writeFile(path.join(f.root, "Einzeldatei.lrcat-data"), "Synthetische Begleitdatei");
  const second = await f.transfer.prepare({ catalogPath: singleCatalog, packageRoot: singlePackage, catalogId: f.catalogId });
  assert.equal(first.companion, "directory");
  assert.equal(second.companion, "file");

  const portable = createLightroomCatalogTransfer({ inspectDevice: () => assert.fail("Archivkopieren fragt keinen Lightroom-Prozess ab"), available });
  for (const [packageRoot, expected] of [[f.packageRoot, first], [singlePackage, second]]) {
    const filename = manifestPath(packageRoot);
    const pretty = Buffer.from(`${JSON.stringify(JSON.parse(await fs.readFile(filename, "utf8")), null, 2)}\r\n`);
    await fs.writeFile(filename, pretty);
    const destination = path.join(f.root, `kopie-${expected.companion}`);
    assert.deepEqual(await portable.copyArchivePackage({ packageRoot, destination, expectedRevision: expected.revision }), expected);
    assert.deepEqual(await fs.readFile(manifestPath(destination)), pretty);
    assert.deepEqual(await fs.readFile(filename), pretty);
    assert.deepEqual(await portable.inspectPackage({ packageRoot: destination }), expected);
    assert.deepEqual(await portable.verify({ packageRoot: destination }), expected);
  }
  const retainedSidecar = path.join(f.root, "kopie-directory", "catalog", "FN Katalog.lrcat-data", "ai", "leveldb");
  assert.deepEqual(await fs.readdir(path.join(retainedSidecar, "empty")), []);
  assert.equal((await fs.stat(path.join(retainedSidecar, "LOCK"))).size, 0);
  assert.equal(await fs.readFile(path.join(f.root, "kopie-file", "catalog", "Einzeldatei.lrcat-data"), "utf8"), "Synthetische Begleitdatei");
});

test("Archivkopieren verlangt die gebundene Revision und eigene Ordner mit unveränderten Bytes", async t => {
  const f = await fixture(t), expected = await f.transfer.prepare(f);
  const target = path.join(f.root, "ziel"), request = { packageRoot: f.packageRoot, destination: target, expectedRevision: expected.revision };
  await assert.rejects(f.transfer.copyArchivePackage({ ...request, expectedRevision: "0".repeat(64) }), /gewählten Revision/);
  await assert.rejects(fs.access(target), { code: "ENOENT" });
  for (const destination of [f.root, f.packageRoot, path.join(f.packageRoot, "unterordner")]) {
    await assert.rejects(f.transfer.copyArchivePackage({ ...request, destination }), /getrennte Ordner/);
  }
  const existing = path.join(f.root, "fremdes-ziel");
  await fs.mkdir(existing);
  await fs.writeFile(path.join(existing, "Original"), "Bestehendes Ziel");
  await assert.rejects(f.transfer.copyArchivePackage({ ...request, destination: existing }), { code: "EEXIST" });
  assert.deepEqual(await fs.readdir(existing), ["Original"]);
  assert.equal(await fs.readFile(path.join(existing, "Original"), "utf8"), "Bestehendes Ziel");

  const catalog = path.join(f.packageRoot, "catalog", "FN Katalog.lrcat");
  const corrupted = await fs.readFile(catalog);
  corrupted[0] ^= 1;
  await fs.writeFile(catalog, corrupted);
  assert.deepEqual(await f.transfer.inspectPackage(f), expected);
  await assert.rejects(f.transfer.copyArchivePackage(request), /Prüfsumme/);
  await assert.rejects(f.transfer.verify({ packageRoot: target }), /vorhandener Ordner/);
  assert.deepEqual(await fs.readFile(catalog), corrupted);
});

test("Ein während der Archivkopie geänderter Katalognachweis bleibt ohne veröffentlichtes Paket", async t => {
  const f = await fixture(t), expected = await f.transfer.prepare(f);
  const destination = path.join(f.root, "unsauberer-stand"), filename = manifestPath(f.packageRoot);
  const original = await fs.readFile(filename);
  const transfer = createLightroomCatalogTransfer({ available: async () => {
    await fs.appendFile(filename, "\n");
    return available();
  } });
  await assert.rejects(transfer.copyArchivePackage({ packageRoot: f.packageRoot, destination, expectedRevision: expected.revision }),
    /während des Lesens geändert/);
  await assert.rejects(fs.access(manifestPath(destination)), { code: "ENOENT" });
  assert.deepEqual(await fs.readFile(filename), Buffer.concat([original, Buffer.from("\n")]));
  assert.deepEqual(await f.transfer.verify(f), expected);
});

test("Archivkopien lehnen verknüpfte Quell- und Zielpfade ab", async t => {
  const f = await fixture(t), expected = await f.transfer.prepare(f);
  const alias = path.join(f.root, "archiv-link"), destination = path.join(f.root, "kopie");
  try { await fs.symlink(f.packageRoot, alias, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if (["EACCES", "EPERM", "ENOSYS"].includes(error.code)) return t.skip("Testumgebung erlaubt keine Ordnerverknüpfungen.");
    throw error;
  }
  await assert.rejects(f.transfer.copyArchivePackage({ packageRoot: alias, destination, expectedRevision: expected.revision }), /ohne Verknüpfung/);
  await assert.rejects(f.transfer.copyArchivePackage({ packageRoot: f.packageRoot, destination: path.join(alias, "kopie"),
    expectedRevision: expected.revision }), /ohne Verknüpfung/);
  await assert.rejects(fs.access(destination), { code: "ENOENT" });
  assert.deepEqual(await fs.readdir(f.packageRoot), ["catalog"]);
  assert.deepEqual(await f.transfer.verify(f), expected);
});
