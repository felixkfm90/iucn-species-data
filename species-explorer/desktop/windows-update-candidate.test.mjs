import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs, { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { assertTestTempPath, tmpdir } from "../../scripts/test-temp.mjs";
import { verifyStagedWindowsUpdatePackage, verifyWindowsUpdateManifest } from "./windows-update-candidate.mjs";

const releasesOrigin = "https://releases.example.invalid";
const fixtureBytes = Buffer.from("Synthetic Windows setup bytes for verification only\n");
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function record() {
  return {
    schemaVersion: 1, productId: "FN.ArtenExplorer", platform: "win32-x64", channel: "stable", sequence: 3,
    version: "0.2.0",
    package: { url: `${releasesOrigin}/windows/arten-explorer-0.2.0.exe`, bytes: fixtureBytes.length, sha256: digest(fixtureBytes) },
  };
}

function verified(overrides = {}, input = record()) {
  const manifestBytes = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
  return verifyWindowsUpdateManifest({ manifestBytes, signature: sign(null, manifestBytes, privateKey), publicKey,
    installedSequence: 2, allowedPackageOrigin: releasesOrigin, ...overrides });
}

async function ownedStage(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "update-candidate-"));
  const stagingRoot = path.join(directory, "Eigene Dateien ü"), packagePath = path.join(stagingRoot, "Setup.exe");
  t.after(() => rm(assertTestTempPath(directory), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  await mkdir(stagingRoot);
  await writeFile(packagePath, fixtureBytes, { flag: "wx" });
  return { directory, stagingRoot, packagePath };
}

function observeFixtureLstat(t, filename, inspect) {
  const original = fs.lstat;
  const stub = t.mock.method(fs, "lstat", (target, options) => target === filename
    ? inspect(options, () => original(target, options)) : original(target, options));
  syncBuiltinESMExports();
  return () => { stub.mock.restore(); syncBuiltinESMExports(); };
}

test("validates signed Windows release metadata and checks the exact staged file without executing it", async t => {
  const release = verified({ publicKey: publicKey.export({ type: "spki", format: "pem" }) });
  assert.deepEqual(release, record());
  assert.ok(Object.isFrozen(release) && Object.isFrozen(release.package));
  const stage = await ownedStage(t);
  const receipt = await verifyStagedWindowsUpdatePackage(release, stage);
  assert.deepEqual(receipt, { packagePath: stage.packagePath, sequence: 3, bytes: fixtureBytes.length, sha256: digest(fixtureBytes) });
  assert.ok(Object.isFrozen(receipt));
  await assert.rejects(verifyStagedWindowsUpdatePackage(structuredClone(release), stage), /Signatur.*zuerst/);
});

test("rejects tampering with the signed bytes, a foreign key and malformed signature inputs", () => {
  const manifestBytes = Buffer.from(JSON.stringify(record())), signature = sign(null, manifestBytes, privateKey);
  const changed = Buffer.from(manifestBytes.toString().replace('"sequence":3', '"sequence":4'));
  assert.throws(() => verified({ manifestBytes: changed, signature }), /Signatur.*stimmt nicht/);
  const otherKey = generateKeyPairSync("ed25519").publicKey;
  assert.throws(() => verified({ publicKey: otherKey }), /Signatur.*stimmt nicht/);
  assert.throws(() => verified({ publicKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey }), /Signaturschlüssel.*ungültig/);
  assert.throws(() => verified({ signature: signature.subarray(1) }), /unvollständig/);
  assert.throws(() => verified({ manifestBytes: Buffer.alloc(4097) }), /unvollständig/);
});

test("a valid publisher signature cannot bypass newer sequence, edition or canonical schema checks", () => {
  assert.throws(() => verified({ installedSequence: 3 }), /nicht neuer/);
  assert.throws(() => verified({ installedSequence: 4 }), /nicht neuer/);
  assert.throws(() => verified({ installedSequence: undefined }), /installierte Veröffentlichungsstand/);
  assert.throws(() => verified({}, { ...record(), channel: "preview" }), /regulären Windows-Ausgabe/);
  assert.throws(() => verified({}, { ...record(), platform: "win32-arm64" }), /regulären Windows-Ausgabe/);
  assert.throws(() => verified({}, { ...record(), productId: "other-product" }), /regulären Windows-Ausgabe/);
  assert.throws(() => verified({}, { ...record(), version: "0\nnext" }), /Versionsanzeige/);
  assert.throws(() => verified({}, { ...record(), unknown: 1 }), /eindeutiges Format/);
  const canonical = JSON.stringify(record());
  assert.throws(() => verified({}, Buffer.from(canonical + "\n")), /eindeutiges Format/);
  assert.throws(() => verified({}, Buffer.from(canonical.replace('"sequence":3', '"sequence":2,"sequence":3'))), /eindeutiges Format/);
  const withoutDisplayVersion = record();
  delete withoutDisplayVersion.version;
  assert.equal(verified({}, withoutDisplayVersion).sequence, 3);
});

test("requires one canonical HTTPS origin, no URL credentials or mutable URI query, and bounded package identity", () => {
  for (const url of ["http://releases.example.invalid/x", `${releasesOrigin}/x?redirect=outside`, `${releasesOrigin}/x?`,
    `${releasesOrigin}/x#`, "https://user@releases.example.invalid/x", `${releasesOrigin}/x/../y`, `${releasesOrigin}/x\\y`]) {
    const input = record();
    input.package.url = url;
    assert.throws(() => verified({}, input), /Update.*ungültig/, url);
  }
  for (const url of [`${releasesOrigin}.other.invalid/x`, "https://releases.example.invalid:444/x", `${releasesOrigin}/`]) {
    const input = record();
    input.package.url = url;
    assert.throws(() => verified({}, input), /außerhalb der freigegebenen Updatequelle/, url);
  }
  assert.throws(() => verified({ allowedPackageOrigin: `${releasesOrigin}/nested` }), /freigegebene Updatequelle fehlt/);
  assert.throws(() => verified({}, { ...record(), package: { ...record().package, bytes: 4 * 1024 ** 3 + 1 } }), /Dateibindung/);
  assert.throws(() => verified({}, { ...record(), package: { ...record().package, sha256: "a" } }), /Dateibindung/);
});

test("rejects same-length tampering, incomplete packages and packages outside the staging directory", async t => {
  const stage = await ownedStage(t), release = verified();
  await writeFile(stage.packagePath, Buffer.alloc(fixtureBytes.length));
  await assert.rejects(verifyStagedWindowsUpdatePackage(release, stage), /stimmt nicht mit dem signierten/);
  await writeFile(stage.packagePath, fixtureBytes.subarray(1));
  await assert.rejects(verifyStagedWindowsUpdatePackage(release, stage), /Dateigröße/);
  const packagePath = path.join(stage.directory, "Outside.exe");
  await writeFile(packagePath, fixtureBytes, { flag: "wx" });
  await assert.rejects(verifyStagedWindowsUpdatePackage(release, { ...stage, packagePath }), /außerhalb seines eigenen/);
});

test("rejects a package hard-linked outside the owned stage", async t => {
  const stage = await ownedStage(t), release = verified();
  let restore = () => {};
  try { await link(stage.packagePath, path.join(stage.directory, "another.exe")); }
  catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) throw error;
    t.diagnostic("Der Testkontext erlaubt keinen Hardlink. Nur der Verknüpfungszähler der eigenen Datei wird ersetzt.");
    restore = observeFixtureLstat(t, stage.packagePath, async (options, read) => {
      const stat = await read();
      if (options?.bigint) stat.nlink = 2n;
      return stat;
    });
  }
  try { await assert.rejects(verifyStagedWindowsUpdatePackage(release, stage), /Dateityp/); }
  finally { restore(); }
});

test("rejects a linked staging parent even if its destination has the exact signed bytes", async t => {
  const stage = await ownedStage(t), release = verified();
  const linkedParent = path.join(stage.directory, "linked-stage");
  let checkedRoot = linkedParent, restore = () => {};
  try { await symlink(stage.stagingRoot, linkedParent, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) throw error;
    t.diagnostic("Der Testkontext erlaubt keine Verzeichnisverknüpfung. Nur das Attribut des eigenen Ordners wird ersetzt.");
    checkedRoot = stage.stagingRoot;
    restore = observeFixtureLstat(t, checkedRoot, async (_options, read) => {
      const stat = await read();
      stat.isSymbolicLink = () => true;
      return stat;
    });
  }
  // Remove the one fixture link itself before the bounded recursive cleanup.
  try {
    await assert.rejects(verifyStagedWindowsUpdatePackage(release, { stagingRoot: checkedRoot, packagePath: path.join(checkedRoot, "Setup.exe") }), /link|umgeleitet/i);
  } finally {
    restore();
    if (checkedRoot === linkedParent) await rm(linkedParent, { force: true });
  }
});

test("rejects a same-byte replacement after hashing the original open file", async t => {
  const stage = await ownedStage(t), release = verified();
  let identityReads = 0;
  const restore = observeFixtureLstat(t, stage.packagePath, async (options, read) => {
    if (options?.bigint && ++identityReads === 2) {
      await rename(stage.packagePath, path.join(stage.stagingRoot, "original.exe"));
      await writeFile(stage.packagePath, fixtureBytes, { flag: "wx" });
    }
    return read();
  });
  try { await assert.rejects(verifyStagedWindowsUpdatePackage(release, stage), /während der Prüfung geändert/); }
  finally { restore(); }
  assert.equal(identityReads, 2);
});
