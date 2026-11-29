import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertTestTempPath, tmpdir } from "../scripts/test-temp.mjs";
import { verifyStagedWindowsUpdatePackage, verifyWindowsUpdateManifest } from "../species-explorer/desktop/windows-update-candidate.mjs";
import { WINDOWS_UPDATE_POLICY_PATH } from "../species-explorer/desktop/windows-update-policy.mjs";
import { WINDOWS_UPDATE_PROJECT_MANIFEST_PATH, WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX,
  WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH } from "../species-explorer/shared-project/windows-update-paths.mjs";
import { createSignedWindowsUpdateRelease } from "./windows-update-release.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const encode = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const productId = "FN.ArtenExplorer";
const origin = "https://updates.example.invalid";
const packageUrl = `${origin}/setup.exe`;

async function fixture(t, { projectAuthentication = false } = {}) {
  const root = await fs.mkdtemp(path.join(tmpdir(), "windows-release-"));
  t.after(() => fs.rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }));
  const keys = generateKeyPairSync("ed25519");
  const policy = { schemaVersion: 1, productId, platform: "win32-x64", channel: "stable", installedSequence: 37,
    manifestUrl: origin + (projectAuthentication ? WINDOWS_UPDATE_PROJECT_MANIFEST_PATH : "/windows/latest.json"),
    signatureUrl: origin + (projectAuthentication ? WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH : "/windows/latest.sig"),
    ...(projectAuthentication && { projectAuthentication: true }),
    allowedPackageOrigin: origin, publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }) };
  const revision = "a".repeat(40), sourceSnapshotSha256 = digest("fixture source");
  const packageId = `0.1.0-${revision.slice(0, 12)}-u${policy.installedSequence}-${sourceSnapshotSha256.slice(0, 16)}`;
  const executable = path.join(root, `Arten-Explorer-Setup-${packageId}-x64.exe`);
  const executableBytes = Buffer.from("Synthetic setup bytes for the signing test. This is not executable code.");
  const output = path.join(root, "authoring"), manifestPath = path.join(root, "package.json");
  const buildReportPath = path.join(root, "build.json"), policyPath = path.join(root, "policy.json"), qualificationPath = path.join(root, "qualification.json");
  const encodedPolicy = encode(policy), hostDigest = digest("fixture update host");
  const manifest = { schemaVersion: 1, productId, packageId, revision, preview: false, architecture: "win32-x64",
    privateDataIncluded: false, credentialsIncluded: false, files: [
      { path: WINDOWS_UPDATE_POLICY_PATH, kind: "program", bytes: encodedPolicy.length, sha256: digest(encodedPolicy) },
      { path: "program/ArtenExplorerUpdateHost.exe", kind: "program", bytes: 100, sha256: hostDigest },
    ] };
  const manifestBytes = encode(manifest);
  const build = { schemaVersion: 1, productId, preview: false, passed: true, packageId, revision, sourceSnapshotSha256,
    changedSourceDuringBuild: [], executable: { path: executable, bytes: executableBytes.length, sha256: digest(executableBytes) },
    windowsUpdatePolicy: { path: WINDOWS_UPDATE_POLICY_PATH, installedSequence: 37, sha256: digest(encodedPolicy) },
    manifest: { files: manifest.files.length, bytes: manifest.files.reduce((total, file) => total + file.bytes, 0), sha256: digest(manifestBytes) } };
  const qualification = { schemaVersion: 1, executable, passed: true, executableSha256: build.executable.sha256,
    executableBytes: build.executable.bytes, packageManifestSha256: build.manifest.sha256, fixtureRemoved: true,
    ownSessionRemoved: true, tests: [
      { name: "Compiled setup extracts its entire bound payload without opening UI", files: 2, passed: true },
      { name: "Installed Windows update host waits on actual bound test processes and checks the next setup",
        sha256: hostDigest, checks: 3, productionUiOpened: false, passed: true },
    ] };
  const options = { executable, buildReportPath, manifestPath, policyPath, qualificationPath,
    packageUrl: projectAuthentication ? origin + WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX + path.basename(executable) : packageUrl,
    privateKey: keys.privateKey, output };
  const writeEvidence = () => Promise.all([fs.writeFile(buildReportPath, encode(build)), fs.writeFile(manifestPath, encode(manifest)),
    fs.writeFile(policyPath, encode(policy)), fs.writeFile(qualificationPath, encode(qualification))]);
  await Promise.all([writeEvidence(), fs.writeFile(executable, executableBytes)]);
  const bindManifest = () => {
    build.manifest.files = manifest.files.length;
    build.manifest.bytes = manifest.files.reduce((total, file) => total + file.bytes, 0);
    build.manifest.sha256 = digest(encode(manifest));
    qualification.packageManifestSha256 = build.manifest.sha256;
    qualification.tests[0].files = manifest.files.length;
  };
  return { root, output, options, keys, executableBytes, policy, manifest, build, qualification, writeEvidence, bindManifest };
}

test("signed metadata verifies in the installed explorer and binds the exact positively qualified setup", async t => {
  const f = await fixture(t);
  const signed = await createSignedWindowsUpdateRelease(f.options);
  assert.deepEqual(await fs.readdir(f.output), ["files"]);
  assert.deepEqual((await fs.readdir(path.dirname(signed.manifestPath))).sort(), ["manifest.json", "manifest.sig"]);
  const manifestBytes = await fs.readFile(signed.manifestPath), signature = await fs.readFile(signed.signaturePath);
  assert.equal(signature.length, 64);
  const release = verifyWindowsUpdateManifest({ manifestBytes, signature, publicKey: f.keys.publicKey,
    installedSequence: 36, allowedPackageOrigin: origin });
  assert.deepEqual(release.package, { url: packageUrl, bytes: f.executableBytes.length, sha256: digest(f.executableBytes) });
  assert.equal(release.version, f.build.packageId);
  assert.equal(release.sequence, 37);
  assert.deepEqual(await verifyStagedWindowsUpdatePackage(release, { stagingRoot: f.root, packagePath: f.options.executable }), {
    packagePath: f.options.executable, sequence: 37, bytes: signed.setupBytes, sha256: signed.setupSha256,
  });
  assert.equal(manifestBytes.includes("PRIVATE KEY"), false);
  assert.deepEqual(await fs.readFile(f.options.executable), f.executableBytes);
});

test("private release stages only its signed metadata and unchanged positively qualified setup", async t => {
  const f = await fixture(t, { projectAuthentication: true });
  const release = await createSignedWindowsUpdateRelease(f.options);
  const ready = path.join(f.output, "files");
  const packageName = path.basename(f.options.executable);
  assert.deepEqual(await fs.readdir(f.output), ["files"]);
  assert.deepEqual((await fs.readdir(ready)).sort(), ["manifest.json", "manifest.sig", "packages"]);
  assert.deepEqual(await fs.readdir(path.join(ready, "packages")), [packageName]);
  assert.equal(release.packagePath, path.join(ready, "packages", packageName));
  const [manifestBytes, signature, staged] = await Promise.all([
    fs.readFile(release.manifestPath), fs.readFile(release.signaturePath), fs.readFile(release.packagePath),
  ]);
  const verified = verifyWindowsUpdateManifest({ manifestBytes, signature, publicKey: f.keys.publicKey,
    installedSequence: 36, allowedPackageOrigin: origin });
  assert.equal(verified.package.url, f.options.packageUrl);
  assert.equal(verified.package.sha256, digest(staged));
  assert.deepEqual(staged, f.executableBytes);
  assert.deepEqual(await fs.readFile(f.options.executable), staged);
});

test("private release rejects substituted package paths even if under the same origin", async t => {
  const f = await fixture(t, { projectAuthentication: true });
  const basename = path.basename(f.options.executable);
  for (const packageUrl of [packageUrlFor(basename.replace("-u37-", "-u38-")),
    packageUrlFor(encodeURIComponent(basename).replaceAll("-", "%2D")),
    packageUrlFor(`extra/${basename}`), `${f.options.packageUrl}?different=true`, `${origin}/other/${basename}`]) {
    await assert.rejects(createSignedWindowsUpdateRelease({ ...f.options, packageUrl }), /privaten Update-Kanal/);
    await assert.rejects(fs.lstat(f.output), { code: "ENOENT" });
  }
  function packageUrlFor(name) { return origin + WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX + name; }
});

test("regular build, exact package contents and successful isolated qualification are all required", async t => {
  for (const [name, alter, expected] of [
    ["preview", f => { f.build.preview = true; }, /regulären Setup-Bau/],
    ["changed sources", f => { f.build.changedSourceDuringBuild = ["test"]; }, /regulären Setup-Bau/],
    ["sequence", f => { f.build.windowsUpdatePolicy.installedSequence++; }, /Update-Richtlinie stimmt/],
    ["tampered policy", f => { f.policy.signatureUrl = `${origin}/altered.sig`; }, /Update-Richtlinie stimmt/],
    ["duplicate policy entry", f => { f.manifest.files.push({ ...f.manifest.files[0] }); f.bindManifest(); }, /Update-Dateibindung/],
    ["changed executable", f => fs.writeFile(f.options.executable, Buffer.alloc(f.executableBytes.length, 65)), /Prüfsumme der Setup-Datei/],
    ["wrong length", f => fs.appendFile(f.options.executable, "extra"), /Setup-Größe/],
    ["known file not checked", f => { delete f.qualification.executableSha256; }, /Paketprüfbericht/],
    ["wrong extracted manifest", f => { f.qualification.packageManifestSha256 = "b".repeat(64); }, /Paketprüfbericht/],
    ["unremoved fixture", f => { f.qualification.fixtureRemoved = false; }, /Paketprüfbericht/],
    ["unremoved session", f => { f.qualification.ownSessionRemoved = false; }, /Paketprüfbericht/],
    ["unqualified update host", f => { f.qualification.tests.pop(); }, /Windows-Updatehelfer/],
    ["different update host", f => { f.qualification.tests[1].sha256 = "f".repeat(64); }, /Windows-Updatehelfer/],
    ["failed probe", f => { f.qualification.tests[1].passed = false; }, /Paketprüfbericht/],
  ]) await t.test(name, async sub => {
    const f = await fixture(sub);
    await alter(f); await f.writeEvidence();
    await assert.rejects(createSignedWindowsUpdateRelease(f.options), expected);
    await assert.rejects(fs.lstat(f.output), { code: "ENOENT" });
  });
});

test("untrusted signing keys and package addresses fail before publishing the pair", async t => {
  const f = await fixture(t);
  const other = generateKeyPairSync("ed25519");
  for (const privateKey of [other.privateKey, f.keys.publicKey, Buffer.from("not a private key")]) {
    await assert.rejects(createSignedWindowsUpdateRelease({ ...f.options, privateKey }), /private Ed25519-Schlüssel/);
  }
  for (const packageUrl of [f.policy.manifestUrl, f.policy.signatureUrl, "https://foreign.example.invalid/setup.exe",
    `${origin}/setup.exe?moving=true`, `${origin}/`]) {
    await assert.rejects(createSignedWindowsUpdateRelease({ ...f.options, packageUrl }), /Paketadresse|Adresse des Windows-Updates|freigegebenen Updatequelle/);
  }
  await assert.rejects(fs.lstat(f.output), { code: "ENOENT" });
});

test("a fresh output is reserved once and a competing author leaves the existing pair byte-identical", async t => {
  const f = await fixture(t);
  const authored = await Promise.allSettled([createSignedWindowsUpdateRelease(f.options), createSignedWindowsUpdateRelease(f.options)]);
  const results = authored.filter(item => item.status === "fulfilled");
  assert.equal(results.length, 1);
  assert.equal(authored.find(item => item.status === "rejected").reason.code, "EEXIST");
  const { manifestPath, signaturePath } = results[0].value;
  const pair = await Promise.all([fs.readFile(manifestPath), fs.readFile(signaturePath)]);
  await assert.rejects(createSignedWindowsUpdateRelease(f.options), { code: "EEXIST" });
  assert.deepEqual(await Promise.all([fs.readFile(manifestPath), fs.readFile(signaturePath)]), pair);
});

test("CLI rejects project-local keys without displaying key material", async t => {
  const f = await fixture(t);
  const privateKeyPath = path.join(f.root, "synthetic.pem");
  await fs.writeFile(privateKeyPath, f.keys.privateKey.export({ format: "pem", type: "pkcs8" }));
  const script = fileURLToPath(new URL("./windows-update-release.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, `--exe=${f.options.executable}`, `--build-report=${f.options.buildReportPath}`,
    `--manifest=${f.options.manifestPath}`, `--policy=${f.options.policyPath}`, `--qualification=${f.options.qualificationPath}`,
    `--package-url=${packageUrl}`, `--private-key=${privateKeyPath}`, `--output=${f.output}`], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /außerhalb des Projektordners/);
  assert.doesNotMatch(result.stderr, /BEGIN PRIVATE KEY/);
  await assert.rejects(fs.lstat(f.output), { code: "ENOENT" });
});
