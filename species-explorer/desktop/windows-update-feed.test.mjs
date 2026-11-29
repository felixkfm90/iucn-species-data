import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs, { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { assertTestTempPath, tmpdir } from "../../scripts/test-temp.mjs";
import { WINDOWS_UPDATE_PROJECT_MANIFEST_PATH, WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX, WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH } from "../shared-project/windows-update-paths.mjs";
import { assertVerifiedWindowsUpdateRelease, verifyStagedWindowsUpdatePackage } from "./windows-update-candidate.mjs";
import { checkWindowsUpdate, cleanupInstalledWindowsUpdateStages, stageWindowsUpdate } from "./windows-update-feed.mjs";
import { WINDOWS_UPDATE_STAGE_RECEIPT } from "./windows-update-stage-cleanup.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const metaOrigin = "https://updates.example.invalid", packageOrigin = "https://packages.example.invalid";
const packageUrl = `${packageOrigin}/stable/ArtenExplorer.exe`;
const body = Buffer.from("Synthetic setup bytes. No executable payload.\n");
const sha256 = createHash("sha256").update(body).digest("hex");
const policy = Object.freeze({ manifestUrl: `${metaOrigin}/release.json`, signatureUrl: `${metaOrigin}/release.sig`,
  allowedPackageOrigin: packageOrigin, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }), installedSequence: 8 });
const privateOrigin = "https://nas.example.invalid:55431";
const protectedPolicy = Object.freeze({ ...policy, projectAuthentication: true, allowedPackageOrigin: privateOrigin,
  manifestUrl: privateOrigin + WINDOWS_UPDATE_PROJECT_MANIFEST_PATH, signatureUrl: privateOrigin + WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH });
const protectedSetup = "Arten-Explorer-Setup-0.1.0-aaaaaaaaaaaa-u9-bbbbbbbbbbbbbbbb-x64.exe";
const protectedPackageUrl = privateOrigin + WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX + protectedSetup;

function metadata(sequence = 9, override = {}) {
  const value = { schemaVersion: 1, productId: "FN.ArtenExplorer", platform: "win32-x64", channel: "stable",
    sequence, version: "1.5.0", package: { url: packageUrl, bytes: body.length, sha256 }, ...override };
  const manifest = Buffer.from(JSON.stringify(value));
  return { value, manifest, signature: sign(null, manifest, privateKey) };
}

function fixtureFeed({ manifest, signature } = metadata(), requests = []) {
  return (url, options) => {
    requests.push({ url, options });
    if (url === policy.manifestUrl) return new Response(manifest);
    if (url === policy.signatureUrl) return new Response(signature);
    throw new Error(`Unexpected test address ${url}`);
  };
}

function protectedFixture(requests, url = protectedPackageUrl) {
  const proof = metadata(9, { package: { url, bytes: body.length, sha256 } });
  return (target, options) => {
    requests.push({ url: target, options });
    if (target === protectedPolicy.manifestUrl) return new Response(proof.manifest);
    if (target === protectedPolicy.signatureUrl) return new Response(proof.signature);
    if (target === protectedPackageUrl) return new Response(body);
    throw new Error("Unexpected protected test address");
  };
}

async function tempRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), "update-feed-"));
  t.after(() => rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }));
  return root;
}

function streamed(chunks, headers = {}) {
  return new Response(new ReadableStream({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  } }), { headers });
}

async function verifiedRelease() {
  return checkWindowsUpdate(policy, { fetchImpl: fixtureFeed() });
}

test("startup downloads only signed metadata with pinned addresses and no cache, redirects or credentials", async () => {
  const expected = metadata(), requests = [];
  const release = await checkWindowsUpdate(policy, { fetchImpl: fixtureFeed(expected, requests),
    getProjectAccess() { assert.fail("Public channel requested project credentials"); } });
  assert.deepEqual(release, expected.value);
  assert.doesNotThrow(() => assertVerifiedWindowsUpdateRelease(release));
  assert.deepEqual(requests.map(({ url }) => url), [policy.manifestUrl, policy.signatureUrl]);
  for (const { options } of requests) {
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.deepEqual(options.headers, { "accept-encoding": "identity" });
  }
});

test("protected metadata and confirmed package use the fresh project credential only at the expected addresses", async t => {
  const root = await tempRoot(t), requests = [], access = [];
  const getProjectAccess = async (origin, { signal }) => {
    assert.equal(origin, privateOrigin);
    assert.equal(signal.aborted, false);
    access.push(origin);
    return `fixture-token-${access.length}`;
  };
  const fetchImpl = protectedFixture(requests);
  const release = await checkWindowsUpdate(protectedPolicy, { fetchImpl, getProjectAccess });
  assert.equal(release.package.url, protectedPackageUrl);
  assert.doesNotMatch(JSON.stringify(release), /fixture-token/);
  assert.deepEqual(requests.map(({ url }) => url), [protectedPolicy.manifestUrl, protectedPolicy.signatureUrl]);

  await assert.rejects(stageWindowsUpdate(release, { downloadRoot: root, fetchImpl }), { code: "WINDOWS_UPDATE_PROJECT_AUTH" });
  assert.equal(requests.length, 2, "Consent after logout cannot issue an unauthenticated package request");
  assert.deepEqual(await readdir(root), []);

  const staged = await stageWindowsUpdate(release, { downloadRoot: root, fetchImpl, getProjectAccess });
  assert.deepEqual(await readFile(staged.packagePath), body);
  assert.equal(requests[2].url, protectedPackageUrl);
  assert.deepEqual(requests.map(({ options }) => options.headers.authorization), ["Bearer fixture-token-1", "Bearer fixture-token-2", "Bearer fixture-token-3"]);
  for (const { options } of requests) {
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
  }
  await staged.dispose();
});

test("protected checks fail closed without a valid current project token and after denial", async () => {
  let requested = 0;
  const fetchImpl = (_url, options) => {
    requested++;
    assert.equal(options.headers.authorization, "Bearer valid-fixture-token");
    return new Response(null, { status: 401 });
  };
  for (const getProjectAccess of [undefined, () => null, () => "fixture-token\n", () => "spaced token"]) {
    assert.equal(await checkWindowsUpdate(protectedPolicy, { fetchImpl, getProjectAccess }), null);
  }
  assert.equal(requested, 0);
  assert.equal(await checkWindowsUpdate(protectedPolicy, { fetchImpl, getProjectAccess: () => "valid-fixture-token" }), null);
  assert.equal(requested, 2, "Denied metadata is never requested again without authorization");
});

test("protected release neither asks for nor sends credentials to an unexpected origin or route", async () => {
  for (const manifestUrl of [policy.manifestUrl, privateOrigin + "/wrong/manifest.json",
    protectedPolicy.manifestUrl.replace("/manifest", "/%6danifest")]) {
    await assert.rejects(checkWindowsUpdate({ ...protectedPolicy, manifestUrl }, {
      getProjectAccess() { assert.fail("Unexpected credential lookup"); },
      fetchImpl() { assert.fail("Unexpected network request"); },
    }), /festen Pfade/);
  }
  const requests = [];
  const redirect = new URL("https://other.example.invalid/collect");
  await assert.rejects(checkWindowsUpdate(protectedPolicy, { getProjectAccess: () => "fixture-token",
    fetchImpl(url, options) {
      requests.push(url);
      assert.equal(options.redirect, "error");
      return new Response(null, { status: 302, headers: { location: redirect.href } });
    } }), /gültige Antwort/);
  assert.deepEqual(requests, [protectedPolicy.manifestUrl, protectedPolicy.signatureUrl]);
  for (const url of [packageUrl, privateOrigin + "/unrelated/" + protectedSetup,
    privateOrigin + WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX + "nested/" + protectedSetup,
    protectedPackageUrl.replace("Arten-", "%41rten-")]) {
    const requests = [];
    await assert.rejects(checkWindowsUpdate(protectedPolicy, {
      getProjectAccess: () => "fixture-token",
      fetchImpl: protectedFixture(requests, url),
    }), /außerhalb/);
    assert.deepEqual(requests.map(({ url: target }) => target), [protectedPolicy.manifestUrl, protectedPolicy.signatureUrl]);
  }
});

test("a timed out token lookup cannot eventually send project credentials", async () => {
  const access = Promise.withResolvers();
  let requested = 0;
  const waiting = checkWindowsUpdate(protectedPolicy, { timeoutMs: 20, getProjectAccess: () => access.promise,
    fetchImpl() { requested++; } });
  await assert.rejects(waiting, /nicht rechtzeitig/);
  access.resolve("fixture-token");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requested, 0);
});

test("same or older signed releases are unavailable and still require a valid signature and schema", async () => {
  for (const sequence of [7, 8]) {
    const release = metadata(sequence);
    assert.equal(await checkWindowsUpdate(policy, { fetchImpl: fixtureFeed(release) }), null);
    const signature = Buffer.from(release.signature); signature[0] ^= 0xff;
    await assert.rejects(checkWindowsUpdate(policy, { fetchImpl: fixtureFeed({ ...release, signature }) }), /Signatur.*stimmt nicht/);
    await assert.rejects(checkWindowsUpdate(policy, { fetchImpl: fixtureFeed(metadata(sequence, { unknown: true })) }), /eindeutiges Format/);
  }
});

test("rejects unsafe metadata URLs, redirects, changed response address, bad encoding and oversized files", async t => {
  for (const manifestUrl of ["http://updates.example.invalid/release.json", "https://user@updates.example.invalid/release.json", `${policy.manifestUrl}?query=1`]) {
    let called = false;
    await assert.rejects(checkWindowsUpdate({ ...policy, manifestUrl }, { fetchImpl() { called = true; } }), /Updatequelle.*ungültig/);
    assert.equal(called, false);
  }
  const wrongAddress = new Response(metadata().manifest);
  Object.defineProperty(wrongAddress, "url", { value: "https://other.example.invalid/release.json" });
  for (const [name, response, error] of [
    ["redirect", new Response(null, { status: 302, headers: { location: "https://other.example.invalid" } }), /gültige Antwort/],
    ["other-address", wrongAddress, /gültige Antwort/],
    ["compressed", streamed([metadata().manifest], { "content-encoding": "gzip" }), /Übertragungskodierung/],
    ["length", new Response(Buffer.alloc(4_097)), /bestätigte Grenze/],
  ]) await t.test(name, async () => {
    const fetchImpl = (url) => url === policy.manifestUrl ? response : fixtureFeed()(url);
    await assert.rejects(checkWindowsUpdate(policy, { fetchImpl }), error);
  });
  await assert.rejects(checkWindowsUpdate(policy, { fetchImpl: fixtureFeed({ ...metadata(), signature: Buffer.alloc(63) }) }), /unvollständig/);
});

test("manifest checks can be cancelled or time out even without response headers", async () => {
  let observed;
  const fetchImpl = (_url, options) => { observed = options.signal; return new Promise(() => {}); };
  await assert.rejects(checkWindowsUpdate(policy, { fetchImpl, timeoutMs: 20 }), /nicht rechtzeitig/);
  assert.equal(observed.aborted, true);
  const controller = new AbortController(), reason = new Error("Synthetic cancellation");
  controller.abort(reason);
  let requested = false;
  const pending = checkWindowsUpdate(policy, { signal: controller.signal, fetchImpl() { requested = true; } });
  await assert.rejects(pending, reason);
  assert.equal(requested, false);
});

test("streams a confirmed package using a unique owned stage and preserves it until disposal", async t => {
  const root = await tempRoot(t), downloadRoot = path.join(root, "Eigene Updates ü"), received = [];
  const release = await verifiedRelease();
  const fetchImpl = (url, options) => {
    assert.equal(url, packageUrl);
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    return streamed([body.subarray(0, 7), body.subarray(7)], { "content-length": String(body.length) });
  };
  const stage = await stageWindowsUpdate(release, { downloadRoot, fetchImpl,
    getProjectAccess() { assert.fail("Public package requested project credentials"); },
    onProgress: update => received.push(update) });
  const independent = await stageWindowsUpdate(release, { downloadRoot, fetchImpl });
  assert.notEqual(stage.stagingRoot, independent.stagingRoot);
  assert.equal(path.dirname(stage.stagingRoot), downloadRoot);
  assert.equal(path.dirname(stage.packagePath), stage.stagingRoot);
  assert.deepEqual(received, [0, 7, body.length].map(receivedBytes => ({ receivedBytes, totalBytes: body.length })));
  assert.deepEqual(await readFile(stage.packagePath), body);
  assert.equal((await verifyStagedWindowsUpdatePackage(release, stage)).sha256, sha256);
  await stage.dispose(); await stage.dispose();
  assert.deepEqual(await readFile(independent.packagePath), body);
  await independent.dispose();
  assert.deepEqual(await readdir(downloadRoot), []);
});

test("rejects forged release and noncanonical staging locations before any package request", async t => {
  const root = await tempRoot(t), release = await verifiedRelease();
  let requested = false;
  const fetchImpl = () => { requested = true; };
  await assert.rejects(stageWindowsUpdate(structuredClone(release), { downloadRoot: root, fetchImpl }), /Signatur.*zuerst/);
  await assert.rejects(stageWindowsUpdate(release, { downloadRoot: "relative", fetchImpl }), /Ablageort.*ungültig/);
  assert.equal(requested, false);
  assert.deepEqual(await readdir(root), []);
});

test("a short, oversized, forged or interrupted transfer removes only its own staged files", async t => {
  const root = await tempRoot(t), sentinel = path.join(root, "private.txt"), release = await verifiedRelease();
  await writeFile(sentinel, "retain this");
  for (const [name, fetchImpl, error] of [
    ["incomplete", () => streamed([body.subarray(1)]), /unvollständig/],
    ["oversized", () => streamed([body, Buffer.from("extra")]), /bestätigte Grenze/],
    ["wrong-digest", () => streamed([Buffer.alloc(body.length)]), /stimmt nicht mit dem signierten/],
    ["wrong-length", () => streamed([body], { "content-length": String(body.length - 1) }), /Dateigröße/],
    ["network", () => { throw new Error("Synthetic connection failure"); }, /Synthetic connection failure/],
  ]) await t.test(name, async () => {
    await assert.rejects(stageWindowsUpdate(release, { downloadRoot: root, fetchImpl }), error);
    assert.deepEqual(await readdir(root), ["private.txt"]);
    assert.equal(await readFile(sentinel, "utf8"), "retain this");
  });
});

test("cancellation during a transfer and a stalled package body clean both owned stages", async t => {
  const root = await tempRoot(t), release = await verifiedRelease();
  const controller = new AbortController(), reason = new Error("Cancelled during download");
  await assert.rejects(stageWindowsUpdate(release, {
    downloadRoot: root, signal: controller.signal, fetchImpl: () => streamed([body.subarray(0, 7), body.subarray(7)]),
    onProgress({ receivedBytes }) { if (receivedBytes > 0) controller.abort(reason); },
  }), reason);
  let cancelled = false;
  const fetchImpl = () => new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  await assert.rejects(stageWindowsUpdate(release, { downloadRoot: root, fetchImpl, timeoutMs: 250 }), /nicht rechtzeitig/);
  assert.equal(cancelled, true);
  assert.deepEqual(await readdir(root), []);
});

test("disposal refuses swapped package files and preserves foreign entries in the stage", async t => {
  const root = await tempRoot(t), release = await verifiedRelease(), fetchImpl = () => streamed([body]);
  const stage = await stageWindowsUpdate(release, { downloadRoot: root, fetchImpl });
  const original = path.join(stage.stagingRoot, "owned-original.exe"), foreign = path.join(stage.stagingRoot, "foreign.txt");
  await rename(stage.packagePath, original);
  await writeFile(stage.packagePath, body, { flag: "wx" });
  await assert.rejects(stage.dispose(), /Setup-Datei.*geändert/);
  assert.deepEqual(await readFile(stage.packagePath), body);
  await unlink(stage.packagePath);
  await rename(original, stage.packagePath);
  await writeFile(foreign, "untouched");
  await assert.rejects(stage.dispose(), { code: "ENOTEMPTY" });
  assert.equal(await readFile(foreign, "utf8"), "untouched");
  await unlink(foreign);
  await stage.dispose();
  assert.deepEqual(await readdir(root), []);
});

test("proven installation reclaims only the matching stage at or below its release", async t => {
  const root = await tempRoot(t), downloadRoot = path.join(root, "updates"), installRoot = path.join(root, "Niko ü");
  const staged = async (sequence, owner = installRoot) => stageWindowsUpdate(
    await checkWindowsUpdate(policy, { fetchImpl: fixtureFeed(metadata(sequence)) }),
    { installRoot: owner, installedSequence: 8, downloadRoot, fetchImpl: () => streamed([body]) });
  const completed = await staged(9), future = await staged(10), foreign = await staged(9, path.join(root, "Felix"));
  const marker = JSON.parse(await readFile(path.join(completed.stagingRoot, WINDOWS_UPDATE_STAGE_RECEIPT), "utf8"));
  assert.equal(marker.installedBefore, 8); assert.equal(marker.sequence, 9); assert.equal(marker.sha256, sha256);
  assert.deepEqual(await cleanupInstalledWindowsUpdateStages({ downloadRoot, installRoot, installedSequence: 8 }),
    { removedStages: 0, removedBytes: 0, skippedStages: 3 });
  assert.deepEqual(await cleanupInstalledWindowsUpdateStages({ downloadRoot, installRoot, installedSequence: 9 }),
    { removedStages: 1, removedBytes: body.length, skippedStages: 2 });
  await assert.rejects(readFile(completed.packagePath), { code: "ENOENT" });
  assert.deepEqual(await readFile(future.packagePath), body);
  assert.deepEqual(await readFile(foreign.packagePath), body);
  await future.dispose(); await foreign.dispose();
  assert.deepEqual(await readdir(downloadRoot), []);
});

test("later startup skips changed, substituted, unowned, and occupied stages", async t => {
  const root = await tempRoot(t), release = await verifiedRelease();
  const options = { downloadRoot: path.join(root, "updates"), installRoot: path.join(root, "Niko"), installedSequence: 8,
    fetchImpl: () => streamed([body]) };
  const edited = await stageWindowsUpdate(release, options);
  await writeFile(edited.packagePath, Buffer.alloc(body.length, 42));
  const replaced = await stageWindowsUpdate(release, options);
  const hold = path.join(root, "replaced.exe");
  await rename(replaced.packagePath, hold);
  await writeFile(replaced.packagePath, body, { flag: "wx" });
  const unbound = await stageWindowsUpdate(release, { downloadRoot: options.downloadRoot, fetchImpl: options.fetchImpl });
  const occupied = await stageWindowsUpdate(release, options);
  await writeFile(path.join(occupied.stagingRoot, "private.txt"), "leave untouched");
  const forged = await stageWindowsUpdate(release, options);
  const marker = path.join(forged.stagingRoot, WINDOWS_UPDATE_STAGE_RECEIPT);
  const fields = JSON.parse(await readFile(marker, "utf8"));
  await writeFile(marker, `${JSON.stringify({ ...fields, sha256: "0".repeat(64) })}\n`);
  assert.deepEqual(await cleanupInstalledWindowsUpdateStages({ ...options, installedSequence: 9 }),
    { removedStages: 0, removedBytes: 0, skippedStages: 5 });
  assert.deepEqual(await readFile(edited.packagePath), Buffer.alloc(body.length, 42));
  assert.deepEqual(await readFile(replaced.packagePath), body);
  assert.deepEqual(await readFile(unbound.packagePath), body);
  assert.deepEqual(await readFile(forged.packagePath), body);
  assert.equal(await readFile(path.join(occupied.stagingRoot, "private.txt"), "utf8"), "leave untouched");
});

test("a busy setup retains its file and receipt and is reclaimed by a later startup", async t => {
  const root = await tempRoot(t), release = await verifiedRelease(), options = { downloadRoot: path.join(root, "updates"),
    installRoot: path.join(root, "Niko"), installedSequence: 8, fetchImpl: () => streamed([body]) };
  const stage = await stageWindowsUpdate(release, options);
  const remove = fs.unlink;
  const busy = t.mock.method(fs, "unlink", async filename => {
    if (filename === stage.packagePath) throw Object.assign(new Error("Fixture is in use"), { code: "EBUSY" });
    return remove(filename);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await cleanupInstalledWindowsUpdateStages({ ...options, installedSequence: 9 }),
      { removedStages: 0, removedBytes: 0, skippedStages: 1 });
    assert.equal((await readdir(stage.stagingRoot)).length, 2);
  } finally { busy.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(await cleanupInstalledWindowsUpdateStages({ ...options, installedSequence: 9 }),
    { removedStages: 1, removedBytes: body.length, skippedStages: 0 });
});

test("a linked stage root is rejected before any download or writes", async t => {
  const root = await tempRoot(t), release = await verifiedRelease();
  const own = path.join(root, "ordinary"), linked = path.join(root, "linked");
  await mkdir(own);
  let downloadRoot = linked, restore = () => {};
  try { await symlink(own, linked, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) throw error;
    t.diagnostic("Native Verzeichnisverknüpfungen sind in dieser Umgebung gesperrt. Nur das Attribut des eigenen Testordners wird ersetzt.");
    downloadRoot = own;
    const lstat = fs.lstat;
    const mock = t.mock.method(fs, "lstat", async (target, options) => {
      const attributes = await lstat(target, options);
      if (target === own) attributes.isSymbolicLink = () => true;
      return attributes;
    });
    syncBuiltinESMExports();
    restore = () => { mock.mock.restore(); syncBuiltinESMExports(); };
  }
  let requested = false;
  const fetchImpl = () => { requested = true; };
  try { await assert.rejects(stageWindowsUpdate(release, { downloadRoot, fetchImpl }), /link|Umgeleitet/i); }
  finally { restore(); if (downloadRoot === linked) await rm(linked, { force: true }); }
  assert.equal(requested, false);
  assert.deepEqual(await readdir(own), []);
});
