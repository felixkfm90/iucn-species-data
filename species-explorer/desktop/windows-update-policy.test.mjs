import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { lstat, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { assertTestTempPath, tmpdir } from "../../scripts/test-temp.mjs";
import { WINDOWS_UPDATE_PROJECT_MANIFEST_PATH, WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH } from "../shared-project/windows-update-paths.mjs";
import { decodeWindowsUpdatePolicy, readInstalledWindowsUpdatePolicy, WINDOWS_UPDATE_POLICY_PATH } from "./windows-update-policy.mjs";

const key = generateKeyPairSync("ed25519");
const publicKeyPem = key.publicKey.export({ format: "pem", type: "spki" });
const approved = { schemaVersion: 1, productId: "FN.ArtenExplorer", platform: "win32-x64", channel: "stable", installedSequence: 7,
  manifestUrl: "https://updates.example.invalid/release.json", signatureUrl: "https://updates.example.invalid/release.sig",
  allowedPackageOrigin: "https://updates.example.invalid", publicKeyPem };
const encode = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "wu-policy-"));
  t.after(() => rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  const base = path.join(root, "Niko Ä"), filename = path.join(base, WINDOWS_UPDATE_POLICY_PATH);
  await mkdir(path.dirname(filename), { recursive: true });
  const policyBytes = encode(approved);
  const entry = { kind: "program", path: WINDOWS_UPDATE_POLICY_PATH, bytes: policyBytes.length, sha256: sha(policyBytes) };
  const receipt = { schemaVersion: 1, productId: approved.productId, base, status: "installed", nativeRegistration: "registered-current-user",
    preview: false, files: [entry] };
  const saveReceipt = async value => {
    const bytes = encode(value);
    await writeFile(path.join(base, "installation.json"), bytes);
    return sha(bytes);
  };
  await writeFile(filename, policyBytes);
  const receiptSha256 = await saveReceipt(receipt);
  return { root, base, filename, policyBytes, receipt, entry, receiptSha256, saveReceipt };
}

test("nur vollständige eindeutige Windows-Update-Richtlinie mit öffentlichem Ed25519-Schlüssel", () => {
  const decoded = decodeWindowsUpdatePolicy(encode(approved));
  assert.deepEqual(decoded, approved);
  assert.equal(Object.isFrozen(decoded), true);
  assert.throws(() => decodeWindowsUpdatePolicy(Buffer.alloc(8193)), /Größe/);
  assert.throws(() => decodeWindowsUpdatePolicy(Buffer.from([0xff])));
  for (const variant of [{ extra: true }, { platform: "win32-arm64" }, { channel: "preview" }, { installedSequence: 0 },
    { installedSequence: Number.MAX_SAFE_INTEGER + 1 }, { installedSequence: "7" }]) {
    assert.throws(() => decodeWindowsUpdatePolicy(encode({ ...approved, ...variant })), /regulären/);
  }
  const duplicate = Buffer.from(`{"installedSequence":5,${JSON.stringify(approved).slice(1)}`);
  assert.throws(() => decodeWindowsUpdatePolicy(duplicate), /mehrdeutig/);
  const privateKey = key.privateKey.export({ format: "pem", type: "pkcs8" });
  assert.throws(() => decodeWindowsUpdatePolicy(encode({ ...approved, publicKeyPem: privateKey })), /öffentlichen Ed25519/);
  const wrongAlgorithm = generateKeyPairSync("x25519").publicKey.export({ format: "pem", type: "spki" });
  assert.throws(() => decodeWindowsUpdatePolicy(encode({ ...approved, publicKeyPem: wrongAlgorithm })), /Ed25519/);
});

test("Windows-Update-Metadaten bleiben am selben expliziten HTTPS-Ursprung", () => {
  for (const variant of [{ manifestUrl: "https://other.example.invalid/release.json" }, { allowedPackageOrigin: approved.allowedPackageOrigin + "/" },
    { manifestUrl: approved.signatureUrl }, { signatureUrl: `${approved.allowedPackageOrigin}/` },
    { manifestUrl: "http://updates.example.invalid/release.json" }, { manifestUrl: "https://name@updates.example.invalid/release.json" },
    { manifestUrl: approved.manifestUrl + "?secret=fixture" }, { manifestUrl: approved.manifestUrl + "#" },
    { manifestUrl: "https://updates.example.invalid:443/release.json" }]) {
    assert.throws(() => decodeWindowsUpdatePolicy(encode({ ...approved, ...variant })));
  }
});

test("geschützte Updates akzeptieren nur die beiden festen Projektadressen", () => {
  const protectedPolicy = { ...approved, projectAuthentication: true,
    manifestUrl: approved.allowedPackageOrigin + WINDOWS_UPDATE_PROJECT_MANIFEST_PATH,
    signatureUrl: approved.allowedPackageOrigin + WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH };
  assert.deepEqual(decodeWindowsUpdatePolicy(encode(protectedPolicy)), protectedPolicy);
  for (const override of [{ projectAuthentication: false }, { projectAuthentication: "true" }, { token: "fixture-token" },
    { manifestUrl: approved.manifestUrl }, { signatureUrl: approved.signatureUrl }, { manifestUrl: protectedPolicy.manifestUrl + "?filter=1" },
    { manifestUrl: protectedPolicy.manifestUrl.replace("/manifest", "/%6danifest") }]) {
    assert.throws(() => decodeWindowsUpdatePolicy(encode({ ...protectedPolicy, ...override })));
  }
});

test("Lightroom-Vorgaben gehören nur zu einem geschützten Projektkanal und einem konkreten NAS-Ordner", () => {
  const protectedPolicy = { ...approved, projectAuthentication: true,
    manifestUrl: approved.allowedPackageOrigin + WINDOWS_UPDATE_PROJECT_MANIFEST_PATH,
    signatureUrl: approved.allowedPackageOrigin + WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH };
  const archive = { projectId: "94403f2b-6dee-4f16-b99d-c18a0606c5fa", uncPath: "\\\\nas\\Projekte\\FN\\LR-Archiv" };
  const next = { ...protectedPolicy, lightroomCatalogArchive: archive };
  assert.deepEqual(decodeWindowsUpdatePolicy(encode(next)), next);
  assert.throws(() => decodeWindowsUpdatePolicy(encode({ ...approved, lightroomCatalogArchive: archive })), /Lightroom/);
  for (const change of [{ extra: true }, { projectId: "other" }, { uncPath: "D:\\Lightroom" },
    { uncPath: "\\\\nas\\Projekte\\..\\Archiv" }, { uncPath: "\\\\?\\UNC\\nas\\Projekte\\Archiv" },
    { uncPath: "\\\\nas\\Projekte" }, { uncPath: "\\\\nas\\Projekte\\Archiv:stream" }]) {
    assert.throws(() => decodeWindowsUpdatePolicy(encode({ ...next, lightroomCatalogArchive: { ...archive, ...change } })), /Lightroom/);
  }
});

test("Windows-Update aktiviert nur exakt quittierte, regulär installierte Programmdateien", async t => {
  const f = await fixture(t);
  const installed = () => readInstalledWindowsUpdatePolicy({ installRoot: f.base });
  const accepted = await installed();
  assert.deepEqual(accepted, approved);
  assert.equal(accepted.installationSha256, f.receiptSha256);
  assert.equal(JSON.stringify(accepted).includes("installationSha256"), false);
  assert.equal(await readInstalledWindowsUpdatePolicy({ installRoot: `${f.base}${path.sep}` }), null);
  for (const variant of [{ preview: true }, { nativeRegistration: "pending-setup-host" }, { status: "uninstalled-data-retained" },
    { base: f.root }, { files: [] }, { files: [f.entry, { ...f.entry, path: f.entry.path.toUpperCase() }] },
    { files: [{ ...f.entry, kind: "seed" }] }, { files: [{ ...f.entry, bytes: f.entry.bytes + 1 }] }]) {
    await f.saveReceipt({ ...f.receipt, ...variant });
    assert.equal(await installed(), null);
  }
  await f.saveReceipt(f.receipt);
  await writeFile(f.filename, encode({ ...approved, installedSequence: 8 }));
  assert.equal(await installed(), null);
  await writeFile(f.filename, f.policyBytes);
  assert.ok(await installed());
});

test("Windows-Update-Richtlinie verweigert Datei- und Ordnerumleitungen", async t => {
  const f = await fixture(t);
  const other = path.join(f.root, "alternate-policy.json");
  await writeFile(other, f.policyBytes);
  await rm(f.filename);
  try { await link(other, f.filename); }
  catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS", "UNKNOWN"].includes(error.code)) throw error;
    t.diagnostic("Der Testkontext erlaubt keine Hardlinks.");
  }
  assert.equal(await readInstalledWindowsUpdatePolicy({ installRoot: f.base }), null);
  await rm(f.filename, { force: true });
  await writeFile(f.filename, f.policyBytes);
  const redirected = path.join(f.root, "redirected");
  try { await symlink(f.base, redirected, "junction"); }
  catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS", "UNKNOWN"].includes(error.code)) throw error;
    t.diagnostic("Der Testkontext erlaubt keine Ordnerverknüpfungen.");
  }
  const linked = await lstat(redirected).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (linked) await f.saveReceipt({ ...f.receipt, base: redirected });
  assert.equal(await readInstalledWindowsUpdatePolicy({ installRoot: redirected }), null);
});
