import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createTestJpeg, createTestMp3, createTestWebp } from "../server-test-fixtures.mjs";
import { writeManagedAssetBackup } from "../asset-backups.mjs";
import { createLocalMediaArchive } from "./local-media-archive.mjs";
import { digest } from "./security.mjs";
import { fixture } from "./test-fixtures.mjs";

const record = { id: "test-owl", input: { german: "Testkauz", genus: "Strix", species: "fixture" }, assets: { assetName: "Testkauz" } };
const notVerified = error => error.code === "local_media_archive_unverified";

function setup(t) {
  const { root, cleanup } = fixture();
  t.after(cleanup);
  const assetBackupRoot = path.join(root, "species-explorer", "asset-backups");
  return { root, archive: createLocalMediaArchive({ repoRoot: root }), async save(assetType, entries, metadata = {}) {
    const files = Object.entries(entries).map(([fileName, buffer]) => ({ fileName, buffer }));
    return path.join(root, await writeManagedAssetBackup({ repoRoot: root, assetBackupRoot,
      species: { safeName: record.assets.assetName, germanName: record.input.german }, assetType, files,
      metadata: { sha256: digest(Buffer.concat(files.map(({ buffer }) => buffer))), ...metadata } }));
  } };
}

test("Kartensicherung braucht den exakten Dateihash, die Art und den vorgesehenen Sicherungsslot", async t => {
  const { archive, save } = setup(t), map = createTestJpeg();
  const directory = await save("map", { "map.jpg": map }, { override: { manual: true, reason: "Archiv" } });
  assert.equal((await archive.describe(record, "map")).group, "map");
  assert.equal(await archive.describe(record, "portrait"), null);
  assert.equal(await archive.describe({ ...record, input: { ...record.input, german: "Andere Art" } }, "map"), null);
  const source = await archive.read(record, "map");
  assert.deepEqual(source.media[0].buffer, map);
  assert.deepEqual(source.overrides, { map: { manual: true, reason: "Archiv" } });
  assert.equal((await archive.read(record, "map")).sourceHash, source.sourceHash);
  const changed = createTestJpeg(6, 2);
  assert.equal(changed.length, map.length);
  await fs.writeFile(path.join(directory, "map.jpg"), changed);
  await assert.rejects(archive.read(record, "map"), notVerified);
});

test("Tonsicherung bewahrt Original, Spektrogramm und Quellen zusammen und sperrt falsche Artangaben", async t => {
  const { archive, save } = setup(t), sound = createTestMp3(), spectrum = createTestWebp();
  const credits = Buffer.from(JSON.stringify({ scientific_name: "Strix fixture", recordist: "Archiv", license: "https://creativecommons.org/licenses/by/4.0/" }));
  await save("sound", { "sound.mp3": sound, "credits.json": credits, "spectrogram.webp": spectrum },
    { action: "replace", override: { manual: true }, spectrogramOverride: { sourceSoundSha256: digest(sound) } });
  const archived = await archive.read(record, "sound");
  assert.equal(archived.rebuildSpectrogram, false);
  assert.deepEqual(archived.media.map(({ slot, buffer }) => [slot, buffer]), [
    ["sound.mp3", sound], ["credits.json", credits], ["spectrogram.webp", spectrum],
  ]);
  assert.equal(archived.metadata["credits.json"].text, credits.toString());
  assert.deepEqual(archived.overrides, { sound: { manual: true }, spectrogram: { sourceSoundSha256: digest(sound) } });
  const wrong = { ...record, input: { ...record.input, genus: "Bubo" } };
  await assert.rejects(archive.read(wrong, "sound"), notVerified);
  await save("sound", { "sound.mp3": sound, "credits.json": credits });
  assert.equal(await archive.describe(record, "sound"), null);
  await assert.rejects(archive.read(record, "sound"), notVerified);
});

test("historischer Soundersatz bindet nur MP3 und Credits und vertraut dem alten Spektrogramm nicht", async t => {
  const { archive, save } = setup(t), sound = createTestMp3(), credits = Buffer.from('{"scientific_name":"Strix fixture"}');
  const directory = await save("sound", { "sound.mp3": sound, "credits.json": credits, "spectrogram.webp": Buffer.from("ungebunden") },
    { action: "replace", sha256: digest(Buffer.concat([sound, credits])), spectrogramOverride: { stale: true } });
  const original = await archive.read(record, "sound");
  assert.equal(original.rebuildSpectrogram, true);
  assert.deepEqual(original.media.map(({ slot, buffer }) => [slot, buffer]), [["sound.mp3", sound], ["credits.json", credits]]);
  assert.equal(original.overrides.spectrogram, undefined);
  await fs.writeFile(path.join(directory, "spectrogram.webp"), createTestWebp());
  assert.equal((await archive.read(record, "sound")).sourceHash, original.sourceHash);
  await fs.writeFile(path.join(directory, "credits.json"), Buffer.from('{"scientific_name":"Bubo fixture"}'));
  await assert.rejects(archive.read(record, "sound"), notVerified);
});

test("Eine Sicherung mit hart verknüpfter Originaldatei wird nie als Quelle anerkannt", async t => {
  const { root, archive, save } = setup(t), map = createTestJpeg();
  const directory = await save("map", { "map.jpg": map });
  try { await fs.link(path.join(directory, "map.jpg"), path.join(root, "second-link.jpg")); }
  catch (error) {
    if (!["EPERM", "ENOTSUP", "EACCES"].includes(error.code)) throw error;
    t.skip("Diese Laufumgebung lässt keine Hardlinks anlegen.");
    return;
  }
  assert.equal(await archive.describe(record, "map"), null);
  await assert.rejects(archive.read(record, "map"), notVerified);
});

test("Die externe Kopie bindet den Paketnachweis und liest nur darin gelistete unveränderte Medien", async t => {
  const { root, archive, save } = setup(t), localMap = createTestJpeg(6, 2), externalMap = createTestJpeg(7, 2);
  const externalPackage = await save("map", { "map.jpg": externalMap });
  const externalRoot = path.join(root, "verified-copy"), relativePackage = "asset-backups/Testkauz/map";
  const destination = path.join(externalRoot, relativePackage);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.cp(externalPackage, destination, { recursive: true });
  const manifestPath = path.join(externalRoot, "archiv-manifest.json");
  const files = await Promise.all(["map.jpg", "backup.json"].map(async name => {
    const bytes = await fs.readFile(path.join(destination, name));
    return { path: `${relativePackage}/${name}`, bytes: bytes.length, sha256: digest(bytes) };
  }));
  const manifest = JSON.stringify({ schemaVersion: 1, kind: "Arten-Explorer local editorial archive copy", files });
  await fs.writeFile(manifestPath, manifest);
  const identity = JSON.stringify({ schemaVersion: 1, archiveManifestSha256: digest(manifest),
    species: [{ id: record.id, assetName: record.assets.assetName, ...record.input }] });
  await fs.writeFile(path.join(externalRoot, "art-identitaeten.json"), identity);
  await save("map", { "map.jpg": localMap });

  const reader = createLocalMediaArchive({ repoRoot: root, archiveRoot: externalRoot, identitySha256: digest(identity) });
  const external = await reader.read(record, "map"), local = await archive.read(record, "map");
  assert.deepEqual(external.media[0].buffer, externalMap);
  assert.deepEqual(local.media[0].buffer, localMap);
  assert.notEqual(external.sourceHash, local.sourceHash);
  assert.equal(JSON.stringify(await reader.describe(record, "map")).includes(externalRoot), false);
  const wrongSpecies = { ...record, input: { ...record.input, genus: "Bubo" } };
  assert.equal(await reader.describe(wrongSpecies, "map"), null);
  await assert.rejects(reader.read(wrongSpecies, "map"), notVerified);
  const wrongIdentity = createLocalMediaArchive({ repoRoot: root, archiveRoot: externalRoot, identitySha256: "0".repeat(64) });
  await assert.rejects(wrongIdentity.read(record, "map"), notVerified);

  await fs.writeFile(path.join(destination, "map.jpg"), localMap);
  await assert.rejects(reader.read(record, "map"), notVerified);
  await fs.writeFile(path.join(destination, "map.jpg"), externalMap);
  await fs.writeFile(manifestPath, JSON.stringify({ schemaVersion: 1, kind: "Arten-Explorer local editorial archive copy", files: files.slice(0, 1) }));
  assert.equal(await reader.describe(record, "map"), null);
  await assert.rejects(reader.read(record, "map"), notVerified);
  assert.deepEqual((await archive.read(record, "map")).media[0].buffer, localMap);
});

test("Eine fehlende oder ungültige externe Einstellung wechselt nicht zum lokalen Archiv", async t => {
  const { root, archive, save } = setup(t);
  await save("map", { "map.jpg": createTestJpeg() });
  assert.ok(await archive.describe(record, "map"));
  for (const archiveRoot of ["relative/path", null, path.join(root, "missing-archive"), "\\\\remote\\share"]) {
    const reader = createLocalMediaArchive({ repoRoot: root, archiveRoot });
    assert.equal(await reader.describe(record, "map"), null);
    await assert.rejects(reader.read(record, "map"), notVerified);
  }
});
