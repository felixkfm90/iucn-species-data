import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assertTestTempPath, tmpdir } from "../scripts/test-temp.mjs";
import { createLightroomSearchRequestHandler } from "./lightroom-search-helper.mjs";
import { activateTaxonomyCorrectionRelease } from "./taxonomy-correction-release.mjs";
import { buildTaxonomyMasterCandidate } from "./taxonomy-master-candidate.mjs";
import { openTaxonomyMasterStore } from "./taxonomy-master-store.mjs";
import { publishTaxonomyPair, rollbackTaxonomyPair } from "./taxonomy-publication.mjs";
import { readTaxonomyPublication } from "./taxonomy-publication-storage.mjs";
import { exportTaxonomyPair, importTaxonomyPair, inspectTaxonomyPair, planTaxonomyPairExport, refreshTaxonomyPair } from "./taxonomy-pair-transfer.mjs";
import { createProjectTaxonomyBootstrap } from "./taxonomy-project-bootstrap.mjs";
import { createSharedProjectHttp } from "./shared-project/http.mjs";
import { check } from "./shared-project/errors.mjs";

const timestamp = new Date("2026-11-15T12:00:00Z");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), "pair-"));
  t.after(() => fs.rm(assertTestTempPath(root), { recursive: true, force: true }));
  const source = path.join(root, "source"), target = path.join(root, "target"), packageRoot = path.join(root, "portable");
  await fs.mkdir(target);
  const taxonomyRoot = path.join(source, "taxonomy"), searchRoot = path.join(source, "lightroom");
  const candidate = (now, englishName = "Dunlin") => buildTaxonomyMasterCandidate({ taxonomyRoot, now,
    colRelease: { releaseId: "col-fixture", providerVersion: "2026-fixture", recordCount: 1, importedAt: timestamp.toISOString(),
      sourceUrl: "https://fixture.invalid/catalogue" },
    colRecords: [{ providerRecordId: "col-calidris-alpina", scientificName: "Calidris alpina", rank: "species", kingdom: "Animalia",
      hierarchy: { kingdom: "Animalia", phylum: "Chordata", class: "Aves", order: "Charadriiformes", family: "Scolopacidae",
        genus: "Calidris", species: "Calidris alpina" } }],
    projectTaxa: [{ projectTaxonKey: "calidrisalpina", projectSlug: "calidrisalpina", scientificName: "Calidris alpina", rank: "species",
      kingdom: "Animalia", germanName: "Alpenstrandläufer", englishName }] });
  await candidate(() => timestamp);
  await publishTaxonomyPair({ taxonomyRoot, searchRoot, confirmed: true, now: () => timestamp,
    corrections: [{ scientificName: "Calidris alpina", germanName: "Früherer Name" }] });
  const corrections = [{ scientificName: "Calidris alpina", germanName: "Test-Strandläufer" }];
  await activateTaxonomyCorrectionRelease({ taxonomyRoot, searchRoot, now: () => timestamp, corrections });
  const descriptor = await exportTaxonomyPair({ dataRoot: source, packageRoot });
  async function next(nextCorrections = corrections) {
    const now = () => new Date("2026-11-16T12:00:00Z"), nextRoot = path.join(root, "portable-next");
    await candidate(now, "Dunlin (updated fixture)");
    await publishTaxonomyPair({ taxonomyRoot, searchRoot, confirmed: true, now, corrections: nextCorrections });
    await exportTaxonomyPair({ dataRoot: source, packageRoot: nextRoot });
    return nextRoot;
  }
  return { root, source, target, packageRoot, descriptor, taxonomyRoot, searchRoot, corrections, next };
}

test("portable Taxonomie aktiviert auf einem neuen PC dasselbe gebundene Paar samt Namenswahl", async t => {
  const f = await fixture(t);
  const published = readTaxonomyPublication(f.taxonomyRoot);
  const taxonomyRoot = path.join(f.target, "taxonomy"), searchRoot = path.join(f.target, "lightroom");
  assert.deepEqual(await fs.readdir(f.packageRoot), ["correction.json", "master-manifest.json", "search-manifest.json", "taxonomy-master.sqlite",
    "taxonomy-pair.json", "taxonomy-search.sqlite"]);
  assert.equal(JSON.stringify(f.descriptor).includes(f.source), false);
  const imported = await importTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot, confirmed: true });
  assert.equal(imported.publicationId, published.active.id);
  const pointer = readTaxonomyPublication(taxonomyRoot);
  assert.equal(pointer.taxonomyRoot, taxonomyRoot);
  assert.equal(pointer.searchRoot, searchRoot);
  assert.deepEqual(pointer.active, f.descriptor.pair);
  assert.notEqual(pointer.active.correctionPointer.activeRelease, published.active.correctionPointer.activeRelease);
  assert.equal(pointer.previous, null);

  const master = await openTaxonomyMasterStore({ taxonomyRoot });
  const helper = await createLightroomSearchRequestHandler({ searchRoot });
  try {
    const found = master.findTaxonByScientificName("Calidris alpina", { rank: "species", kingdom: "Animalia" });
    assert.equal(found.currentGermanName || found.germanName, "Test-Strandläufer");
    const result = await helper.handle({ command: "search", query: "Test-Strandläufer" });
    assert.equal(result.ok, true);
    assert.equal(result.result[0]?.acceptedScientificName, "Calidris alpina");
  } finally { master.close(); await helper.close(); }

  await assert.rejects(importTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot, confirmed: true }), /bestehender Taxonomiestand/);
  assert.deepEqual(readTaxonomyPublication(taxonomyRoot), pointer);
  assert.deepEqual(readTaxonomyPublication(f.taxonomyRoot), published);
});

test("private Lightroom-Ersteinrichtung läuft nach der Anmeldung mit gepinntem Schlüssel und ohne Dateiauswahl", async t => {
  const f = await fixture(t);
  const feed = path.join(f.root, "feed"), bootstrapRoot = path.join(feed, "taxonomy-bootstrap");
  const bundle = path.join(bootstrapRoot, f.descriptor.pair.id);
  await fs.mkdir(bootstrapRoot, { recursive: true });
  await fs.rename(f.packageRoot, bundle);
  await fs.writeFile(path.join(bootstrapRoot, "active.json"), JSON.stringify({ publicationId: f.descriptor.pair.id }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  await fs.writeFile(path.join(feed, "public-key.pem"), publicKeyPem);
  await fs.writeFile(path.join(bundle, "taxonomy-pair.sig"), sign(null, await fs.readFile(path.join(bundle, "taxonomy-pair.json")), privateKey));
  const access = `s_${"a".repeat(64)}`;
  const server = createSharedProjectHttp({ windowsUpdateReleaseRoot: feed, store: {
    me(token) { check(token === access, 401, "authentication_required", "Anmeldung erforderlich."); },
  } });
  const { url } = await server.listen();
  try {
    const origin = "https://project.test", tax = path.join(f.target, "taxonomy");
    const suffix = "/api/v1/taxonomy-bootstrap/";
    assert.equal((await fetch(url + suffix + "manifest")).status, 401);
    const requests = [];
    let loggedIn = false;
    const createBootstrap = (dataRoot, key = publicKeyPem) => createProjectTaxonomyBootstrap({ dataRoot, policy: {
      projectAuthentication: true, allowedPackageOrigin: origin, publicKeyPem: key,
    }, getProjectAccess: async expected => {
      assert.equal(expected, origin);
      return loggedIn ? access : null;
    }, fetchImpl: async (target, options) => {
      const next = new URL(target);
      assert.equal(next.origin, origin);
      assert.equal(options.redirect, "error");
      requests.push(next.pathname);
      return fetch(url + next.pathname, options);
    } });
    const bootstrap = createBootstrap(f.target);
    try {
      await bootstrap.start();
      assert.equal(bootstrap.status().status, "waiting");
      assert.equal(requests.length, 0);
      loggedIn = true;
      await bootstrap.start({ afterSignIn: true });
      assert.deepEqual(bootstrap.status(), { status: "ready", packageId: f.descriptor.pair.packageId });
      assert.deepEqual(readTaxonomyPublication(tax).active, f.descriptor.pair);
      const helper = await createLightroomSearchRequestHandler({ searchRoot: path.join(f.target, "lightroom") });
      try {
        const found = await helper.handle({ command: "search", query: "Test-Strandläufer" });
        assert.equal(found.result[0]?.acceptedScientificName, "Calidris alpina");
      } finally { await helper.close(); }
    } finally { await bootstrap.close(); }
    const existing = createBootstrap(f.target);
    const lastCount = requests.length;
    await existing.start();
    assert.equal(existing.status().status, "existing");
    assert.equal(requests.length, lastCount);
    await existing.close();
    const badRoot = path.join(f.root, "signature-check");
    await fs.mkdir(badRoot);
    const bad = createBootstrap(badRoot, generateKeyPairSync("ed25519").publicKey);
    await bad.start();
    assert.match(bad.status().message, /Signatur/);
    assert.equal(readTaxonomyPublication(path.join(badRoot, "taxonomy")), null);
    await bad.close();
    const corruptRoot = path.join(f.root, "content-check");
    await fs.mkdir(corruptRoot);
    const corrupt = await fs.readFile(path.join(bundle, "taxonomy-search.sqlite"));
    corrupt[0] ^= 1;
    await fs.writeFile(path.join(bundle, "taxonomy-search.sqlite"), corrupt);
    const mismatch = createBootstrap(corruptRoot);
    await mismatch.start();
    assert.match(mismatch.status().message, /Prüfsumme/);
    assert.equal(readTaxonomyPublication(path.join(corruptRoot, "taxonomy")), null);
    assert.ok((await fs.readdir(corruptRoot)).every(name => !name.startsWith(".taxonomy-transfer-")));
    await mismatch.close();
  } finally { await server.close(); }
});

test("Exportvorschau misst die aktuelle Fassung und den Zielplatz, ohne eine Kopie anzulegen", async t => {
  const f = await fixture(t);
  const nextPackage = path.join(f.root, "planned-export");
  const before = await fs.readdir(f.root);
  const preview = await planTaxonomyPairExport({ dataRoot: f.source, packageRoot: nextPackage });
  assert.equal(preview.publicationId, f.descriptor.pair.id);
  assert.equal(preview.packageId, f.descriptor.pair.packageId);
  assert.equal(preview.payloadBytes, Object.values(f.descriptor.files).reduce((sum, file) => sum + file.bytes, 0));
  assert.equal(preview.hasPayloadSpace, preview.freeBytes > preview.payloadBytes);
  assert.deepEqual(preview.files.map(file => file.name).sort(), ["correction.json", "master-manifest.json", "search-manifest.json",
    "taxonomy-master.sqlite", "taxonomy-search.sqlite"]);
  assert.deepEqual(await fs.readdir(f.root), before);
  await assert.rejects(planTaxonomyPairExport({ dataRoot: f.source, packageRoot: f.packageRoot }), /bereits vorhanden/);
  await assert.rejects(planTaxonomyPairExport({ dataRoot: f.source, packageRoot: path.join(f.source, "inside") }), /getrennt liegen/);
});

test("Manipulation und unpassende Bindung verhindern die Aktivierung und lassen einen erneuten Import zu", async t => {
  const f = await fixture(t), taxonomyRoot = path.join(f.target, "taxonomy");
  const marker = path.join(f.packageRoot, "taxonomy-pair.json"), payload = path.join(f.packageRoot, "taxonomy-search.sqlite");
  const valid = await fs.readFile(payload);
  const damaged = Buffer.from(valid); damaged[damaged.length - 1] ^= 255;
  await fs.writeFile(payload, damaged);
  await assert.rejects(inspectTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot }), /Prüfsumme/);
  await assert.rejects(importTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot, confirmed: true }), /Prüfsumme/);
  assert.equal(readTaxonomyPublication(taxonomyRoot), null);
  assert.deepEqual(await fs.readdir(f.target), []);
  await fs.writeFile(payload, valid);

  const correctionPath = path.join(f.packageRoot, "correction.json"), originalCorrection = await fs.readFile(correctionPath);
  const invalidCorrection = Buffer.from("null");
  const invalidDescriptor = structuredClone(f.descriptor);
  invalidDescriptor.files.correction = { bytes: invalidCorrection.length,
    checksum: `sha256:${createHash("sha256").update(invalidCorrection).digest("hex")}` };
  await fs.writeFile(correctionPath, invalidCorrection);
  await fs.writeFile(marker, JSON.stringify(invalidDescriptor));
  await assert.rejects(inspectTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot }), /nicht eindeutig gebunden/);
  await fs.writeFile(correctionPath, originalCorrection);

  const oversizedDescriptor = structuredClone(f.descriptor);
  oversizedDescriptor.files.masterManifest.bytes = 1024 ** 3;
  await fs.writeFile(marker, JSON.stringify(oversizedDescriptor));
  await assert.rejects(inspectTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot }), /JSON-Datei.*zu groß/);

  await fs.writeFile(marker, JSON.stringify({ ...f.descriptor, pair: { ...f.descriptor.pair, packageId: "foreign" } }));
  await assert.rejects(importTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot, confirmed: true }), /Namenskorrekturen/);
  await fs.writeFile(marker, JSON.stringify(f.descriptor));
  await assert.rejects(importTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot }), /ausdrückliche Auswahl/);
  await importTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot, confirmed: true });
  assert.ok(readTaxonomyPublication(taxonomyRoot));
});

test("Ersteinrichtung erhält vorhandene Arbeitsdaten", async t => {
  const f = await fixture(t);
  const targetStage = path.join(f.target, "taxonomy", "master", "staging");
  await fs.mkdir(targetStage, { recursive: true });
  await fs.writeFile(path.join(targetStage, "working-data"), "behalten");
  assert.equal((await inspectTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot })).state, "unbound-existing");
  await assert.rejects(importTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot, confirmed: true }), /bestehender Taxonomiestand/);
  assert.equal(await fs.readFile(path.join(targetStage, "working-data"), "utf8"), "behalten");
});

test("Paarvergleich unterscheidet Inhalt und lokale Namenspflege ohne Dateien zu übernehmen", async t => {
  const f = await fixture(t), targetRoots = { taxonomyRoot: path.join(f.target, "taxonomy"), searchRoot: path.join(f.target, "lightroom") };
  const correctionsPath = path.join(f.root, "editable-corrections.json");
  const options = { dataRoot: f.target, packageRoot: f.packageRoot, correctionsPath };
  assert.equal((await inspectTaxonomyPair(options)).state, "fresh");
  assert.deepEqual(await fs.readdir(f.target), []);
  await importTaxonomyPair({ ...options, confirmed: true });
  assert.equal((await inspectTaxonomyPair(options)).localCorrections, "missing");
  await fs.writeFile(correctionsPath, JSON.stringify({ schemaVersion: 1, entries: f.corrections }));
  const equal = await inspectTaxonomyPair(options);
  assert.equal(equal.state, "same");
  assert.equal(equal.localCorrections, "active");
  await activateTaxonomyCorrectionRelease({ ...targetRoots, now: () => new Date("2026-11-14T12:00:00Z"),
    corrections: [{ scientificName: "Calidris alpina", germanName: "Lokaler anderer Name" }] });
  const before = readTaxonomyPublication(targetRoots.taxonomyRoot), original = await fs.readFile(correctionsPath);
  const different = await inspectTaxonomyPair(options);
  assert.equal(different.state, "different");
  assert.equal(different.update.kind, "corrections");
  assert.equal(different.active.masterChecksum, different.incoming.masterChecksum);
  assert.notEqual(different.active.correctionRevision, different.incoming.correctionRevision);
  assert.equal(different.localCorrections, "different");
  assert.deepEqual(readTaxonomyPublication(targetRoots.taxonomyRoot), before);
  assert.deepEqual(await fs.readFile(correctionsPath), original);

  const targetDatabase = path.join(targetRoots.taxonomyRoot, "master", "releases", before.active.id, "taxonomy-master.sqlite");
  const unchangedDatabase = await fs.readFile(targetDatabase);
  await fs.appendFile(targetDatabase, Buffer.from("synthetic changed bytes"));
  await assert.rejects(inspectTaxonomyPair(options), /Prüfsummen des aktiven Taxonomiepaars/);
  await fs.writeFile(targetDatabase, unchangedDatabase);

  const corrected = await inspectTaxonomyPair(options), oldCorrectionPath = path.join(f.target, "corrections", "active.json");
  const oldCorrection = JSON.parse(await fs.readFile(oldCorrectionPath, "utf8"));
  await refreshTaxonomyPair({ ...options, review: corrected.update.review });
  assert.deepEqual(readTaxonomyPublication(targetRoots.taxonomyRoot), before);
  const newCorrection = JSON.parse(await fs.readFile(oldCorrectionPath, "utf8"));
  assert.equal(newCorrection.previousRelease, oldCorrection.activeRelease);
  const same = await inspectTaxonomyPair(options);
  assert.equal(same.state, "same");
  assert.equal(same.localCorrections, "active");
  assert.deepEqual(await fs.readFile(correctionsPath), original);
  const master = await openTaxonomyMasterStore(targetRoots), helper = await createLightroomSearchRequestHandler(targetRoots);
  try {
    const found = master.findTaxonByScientificName("Calidris alpina", { rank: "species", kingdom: "Animalia" });
    assert.equal(found.currentGermanName || found.germanName, "Test-Strandläufer");
    const search = await helper.handle({ command: "search", query: "Test-Strandläufer", kingdom: "Animalia" });
    assert.equal(search.result[0]?.masterTaxonId, found.masterTaxonId);
  } finally { master.close(); await helper.close(); }
});

test("Folgepaket erhält Namen, Lightroom-Identität und den bisherigen Stand für die Wiederherstellung", async t => {
  const f = await fixture(t), taxonomyRoot = path.join(f.target, "taxonomy"), searchRoot = path.join(f.target, "lightroom");
  await importTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot, confirmed: true });
  const before = readTaxonomyPublication(taxonomyRoot), oldMaster = await openTaxonomyMasterStore({ taxonomyRoot });
  let originalId;
  try { originalId = oldMaster.findTaxonByScientificName("Calidris alpina", { rank: "species", kingdom: "Animalia" }).masterTaxonId; }
  finally { oldMaster.close(); }
  const packageRoot = await f.next();
  const correctionsPath = path.join(f.root, "target-corrections.json"), editable = JSON.stringify({ schemaVersion: 1, entries: f.corrections });
  await fs.writeFile(correctionsPath, editable);
  const referencePath = path.join(taxonomyRoot, "active.json");
  const options = { dataRoot: f.target, packageRoot, correctionsPath };
  await fs.writeFile(referencePath, "null");
  await assert.rejects(inspectTaxonomyPair(options), /CoL-Referenz ist nicht eindeutig/);
  await fs.writeFile(referencePath, JSON.stringify({ schemaVersion: 1, activeRelease: "other-release" }));
  assert.equal((await inspectTaxonomyPair(options)).update.state, "reference-conflict");
  assert.equal((await inspectTaxonomyPair({ ...options, packageRoot: f.packageRoot })).update.state, "reference-conflict");
  const reference = JSON.stringify({ schemaVersion: 1, activeRelease: "2026-fixture" });
  await fs.writeFile(referencePath, reference);
  const compare = await inspectTaxonomyPair(options);
  assert.equal(compare.update.state, "reviewable");
  assert.match(compare.update.review, /^[a-f0-9]{64}$/u);
  await fs.writeFile(correctionsPath, JSON.stringify({ schemaVersion: 1, entries: [{ ...f.corrections[0], germanName: "Anderer Prüfstand" }] }));
  assert.equal((await inspectTaxonomyPair(options)).update.state, "corrections-conflict");
  await assert.rejects(refreshTaxonomyPair({ ...options, review: compare.update.review }), /Zielstand passt nicht mehr/);
  assert.deepEqual(readTaxonomyPublication(taxonomyRoot), before);
  await fs.writeFile(correctionsPath, editable);

  const result = await refreshTaxonomyPair({ ...options, review: compare.update.review });
  const after = readTaxonomyPublication(taxonomyRoot);
  assert.equal(after.active.id, result.publicationId);
  assert.notEqual(after.active.id, before.active.id);
  assert.deepEqual(after.previous, before.active);
  assert.equal(await fs.readFile(correctionsPath, "utf8"), editable);
  assert.equal(await fs.readFile(referencePath, "utf8"), reference);
  async function checkConsumers(pair) {
    const master = await openTaxonomyMasterStore({ taxonomyRoot }), helper = await createLightroomSearchRequestHandler({ searchRoot });
    try {
      assert.equal(master.status().candidateId, pair.masterVersion);
      assert.equal((await helper.handle({ command: "status" })).result.packageId, pair.packageId);
      const result = await helper.handle({ command: "search", query: "Test-Strandläufer", kingdom: "Animalia" });
      assert.equal(result.result[0]?.masterTaxonId, originalId);
    } finally { master.close(); await helper.close(); }
  }
  await checkConsumers(after.active);
  await assert.rejects(refreshTaxonomyPair({ ...options, review: compare.update.review }), /Zielstand passt nicht mehr/);
  await rollbackTaxonomyPair({ taxonomyRoot, searchRoot, confirmed: true, corrections: f.corrections });
  assert.equal(readTaxonomyPublication(taxonomyRoot).active.id, before.active.id);
  await checkConsumers(before.active);
  const retry = await inspectTaxonomyPair(options);
  await refreshTaxonomyPair({ ...options, review: retry.update.review });
  await checkConsumers(after.active);

  await activateTaxonomyCorrectionRelease({ taxonomyRoot, searchRoot, corrections: [{ ...f.corrections[0], germanName: "Verbliebener Name für B" }] });
  await rollbackTaxonomyPair({ taxonomyRoot, searchRoot, confirmed: true, corrections: f.corrections });
  const withDetachedCorrection = readTaxonomyPublication(taxonomyRoot);
  assert.equal(withDetachedCorrection.active.id, before.active.id);
  assert.equal((await inspectTaxonomyPair(options)).update.state, "preserved-corrections-conflict");
  await assert.rejects(refreshTaxonomyPair({ ...options, review: retry.update.review }), /Zielstand passt nicht mehr/);
  assert.deepEqual(readTaxonomyPublication(taxonomyRoot), withDetachedCorrection);
});

test("Folgeimport prüft Namenseinträge und die interne Suchpaketkennung auch bei passenden Dateiprüfsummen", async t => {
  const f = await fixture(t), taxonomyRoot = path.join(f.target, "taxonomy");
  await importTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot, confirmed: true });
  const before = readTaxonomyPublication(taxonomyRoot), packageRoot = await f.next();
  const correctionsPath = path.join(f.root, "verified-corrections.json");
  await fs.writeFile(correctionsPath, JSON.stringify({ schemaVersion: 1, entries: f.corrections }));
  const options = { dataRoot: f.target, packageRoot, correctionsPath }, marker = path.join(packageRoot, "taxonomy-pair.json");
  const descriptor = JSON.parse(await fs.readFile(marker, "utf8"));
  const bind = async name => {
    const bytes = await fs.readFile(path.join(packageRoot, name));
    return { bytes: bytes.length, checksum: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
  };

  const releasePath = path.join(packageRoot, "correction.json"), originalRelease = await fs.readFile(releasePath);
  const changedRelease = JSON.parse(originalRelease);
  changedRelease.entries[0].germanName = "Anderer wirksamer Name";
  await fs.writeFile(releasePath, JSON.stringify(changedRelease));
  const renamed = structuredClone(descriptor);
  renamed.files.correction = await bind("correction.json");
  await fs.writeFile(marker, JSON.stringify(renamed));
  const review = (await inspectTaxonomyPair(options)).update.review;
  await assert.rejects(refreshTaxonomyPair({ ...options, review }), /abweichenden Inhalt|erwarteten Taxonomieeinträgen/);
  assert.deepEqual(readTaxonomyPublication(taxonomyRoot), before);
  await fs.writeFile(releasePath, originalRelease);

  const searchPath = path.join(packageRoot, "taxonomy-search.sqlite"), database = new DatabaseSync(searchPath);
  try { database.prepare("UPDATE package_info SET value = ? WHERE key = 'packageId'").run("lightroom-different"); }
  finally { database.close(); }
  const mismatched = structuredClone(descriptor);
  mismatched.files.search = await bind("taxonomy-search.sqlite");
  mismatched.pair.packageChecksum = mismatched.files.search.checksum;
  const searchManifestPath = path.join(packageRoot, "search-manifest.json"), searchManifest = JSON.parse(await fs.readFile(searchManifestPath, "utf8"));
  searchManifest.checksum = mismatched.pair.packageChecksum;
  await fs.writeFile(searchManifestPath, JSON.stringify(searchManifest));
  mismatched.files.searchManifest = await bind("search-manifest.json");
  await fs.writeFile(marker, JSON.stringify(mismatched));
  const invalidReview = (await inspectTaxonomyPair(options)).update.review;
  await assert.rejects(refreshTaxonomyPair({ ...options, review: invalidReview }), /Provenienz packageId/);
  assert.deepEqual(readTaxonomyPublication(taxonomyRoot), before);
});

test("Ersteinrichtung lehnt einen verknüpften Zielordner ab", async t => {
  const f = await fixture(t);
  const secondTarget = path.join(f.root, "second"); await fs.mkdir(secondTarget);
  const linked = path.join(secondTarget, "lightroom"), real = path.join(f.root, "outside");
  await fs.mkdir(real);
  try { await fs.symlink(real, linked, "junction"); }
  catch (error) {
    if (error.code !== "EPERM") throw error;
    t.skip("Die isolierte Windows-Umgebung erlaubt keine Testverknüpfung.");
    return;
  }
  await assert.rejects(importTaxonomyPair({ dataRoot: secondTarget, packageRoot: f.packageRoot, confirmed: true }), /Verknüpfte Ordner/);
  assert.equal(readTaxonomyPublication(path.join(secondTarget, "taxonomy")), null);
  assert.deepEqual(await fs.readdir(real), []);
});

test("Operator-Aufruf verwendet den konfigurierten Datenpfad und zeigt nur die Versionsbindung", async t => {
  const f = await fixture(t), cli = fileURLToPath(new URL("../scripts/taxonomy-pair-transfer.mjs", import.meta.url));
  const run = (dataRoot, ...arguments_) => promisify(execFile)(process.execPath, ["--no-warnings", cli, ...arguments_],
    { env: { ...process.env, FN_EXPLORER_DATA_ROOT: dataRoot }, windowsHide: true });
  const exportRoot = path.join(f.root, "separate-export"), target = path.join(f.root, "not-yet-created"), packageArgument = `--package-root=${exportRoot}`;
  await assert.rejects(run(f.source, "export", "--package-root=relative"), /absoluter Ordner/);
  const output = await run(f.source, "export", packageArgument);
  assert.deepEqual(JSON.parse(output.stdout), { status: "exported", publicationId: f.descriptor.pair.id,
    masterVersion: f.descriptor.pair.masterVersion, packageId: f.descriptor.pair.packageId });
  await assert.rejects(run(target, "import", packageArgument), /--confirm-fresh-device/);
  assert.equal(JSON.parse((await run(target, "compare", packageArgument)).stdout).state, "fresh");
  await assert.rejects(fs.lstat(target), { code: "ENOENT" });
  const imported = await run(target, "import", packageArgument, "--confirm-fresh-device");
  assert.deepEqual(JSON.parse(imported.stdout), { ...JSON.parse(output.stdout), status: "imported" });
  await assert.rejects(run(target, "refresh", packageArgument), /--review/);
  assert.equal(readTaxonomyPublication(path.join(target, "taxonomy")).active.id, f.descriptor.pair.id);
});

test("Operator-Aufruf übernimmt das Folgepaket mit dem Prüfwert aus derselben Zielinstallation", async t => {
  const f = await fixture(t), workspace = path.join(f.root, "operator-workspace");
  const scripts = path.join(workspace, "scripts"), cli = path.join(scripts, "taxonomy-pair-transfer.mjs");
  await fs.mkdir(scripts, { recursive: true });
  await fs.copyFile(fileURLToPath(new URL("../scripts/taxonomy-pair-transfer.mjs", import.meta.url)), cli);
  try {
    await fs.symlink(fileURLToPath(new URL("./", import.meta.url)), path.join(workspace, "species-explorer"), "junction");
  } catch (error) {
    if (error.code !== "EPERM") throw error;
    t.skip("Die isolierte Windows-Umgebung erlaubt keine Testverknüpfung.");
    return;
  }
  await fs.writeFile(path.join(workspace, "taxonomy-reference-corrections.json"), JSON.stringify({ schemaVersion: 1, entries: f.corrections }));
  const run = async (...arguments_) => {
    const result = await promisify(execFile)(process.execPath, ["--no-warnings", cli, ...arguments_], { cwd: workspace,
      env: { ...process.env, PATH: "", FN_EXPLORER_DATA_ROOT: f.target, IUCN_TAXONOMY_DIR: "", FN_LIGHTROOM_SEARCH_ROOT: "" }, windowsHide: true });
    return JSON.parse(result.stdout);
  };
  await run("import", `--package-root=${f.packageRoot}`, "--confirm-fresh-device");
  const packageRoot = await f.next(), packageArgument = `--package-root=${packageRoot}`;
  const review = await run("compare", packageArgument);
  assert.equal(review.update.kind, "pair");
  const updated = await run("refresh", packageArgument, `--review=${review.update.review}`);
  assert.equal(updated.status, "refreshed");
  assert.equal(updated.packageId, review.incoming.packageId);
  assert.equal((await run("compare", packageArgument)).update.state, "already-current");
});

test("gleichzeitige Ersteinrichtungen können nur ein gemeinsames Paar aktivieren", async t => {
  const f = await fixture(t);
  const install = () => importTaxonomyPair({ dataRoot: f.target, packageRoot: f.packageRoot, confirmed: true });
  const results = await Promise.allSettled([install(), install()]);
  assert.deepEqual(results.map(e => e.status).sort(), ["fulfilled", "rejected"]);
  const pointer = readTaxonomyPublication(path.join(f.target, "taxonomy"));
  assert.equal(pointer.active.id, f.descriptor.pair.id);
  assert.equal((await fs.readdir(f.target)).some(name => name.startsWith(".taxonomy-transfer-")), false);
});
