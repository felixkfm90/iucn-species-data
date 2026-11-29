import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { assertTestTempPath, tmpdir } from "../scripts/test-temp.mjs";
import { createLocalMutationBarrier } from "../species-explorer/local-mutation-barrier.mjs";
import { checkWindowsUpdate, stageWindowsUpdate } from "../species-explorer/desktop/windows-update-feed.mjs";
import { createWindowsUpdateHandoff } from "../species-explorer/desktop/windows-update-handoff.mjs";
import { readInstalledWindowsUpdatePolicy, WINDOWS_UPDATE_POLICY_PATH } from "../species-explorer/desktop/windows-update-policy.mjs";
import { createWindowsUpdateStartup } from "../species-explorer/desktop/windows-update-startup.mjs";
import { installPackage, PRODUCT_ID } from "./install-engine.mjs";

const origin = "https://updates.example.invalid";
const manifestUrl = `${origin}/release.json`, signatureUrl = `${origin}/release.sig`;
const downloadUrl = `${origin}/Arten-Explorer-Setup-6-x64.exe`;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function makePayload(root, installedSequence, publicKeyPem, { preview = false, variant = "" } = {}) {
  const payload = path.join(root, `payload-${installedSequence}${variant}`);
  const installedPolicy = { schemaVersion: 1, productId: PRODUCT_ID, platform: "win32-x64", channel: "stable",
    installedSequence, manifestUrl, signatureUrl, allowedPackageOrigin: origin, publicKeyPem };
  const payloadFiles = {
    ...(!preview && { [WINDOWS_UPDATE_POLICY_PATH]: JSON.stringify(installedPolicy) }),
    "program/Arten-Explorer.exe": `Inert launcher fixture, sequence ${installedSequence}`,
    "workspace/species_list.json": JSON.stringify([`Initial species ${installedSequence}`]),
  };
  const files = [];
  for (const [relative, value] of Object.entries(payloadFiles)) {
    const file = path.join(payload, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value);
    files.push({ path: relative, kind: relative === "workspace/species_list.json" ? "seed" : "program",
      bytes: Buffer.byteLength(value), sha256: sha256(value) });
  }
  const manifest = { schemaVersion: 1, productId: PRODUCT_ID, packageId: `fixture-release-${installedSequence}${variant}`,
    revision: "d".repeat(40), preview, files };
  await fs.writeFile(path.join(payload, "manifest.json"), JSON.stringify(manifest));
  return payload;
}

async function markFixtureRegistered(base) {
  const receiptPath = assertTestTempPath(path.join(base, "installation.json"));
  const receipt = JSON.parse(await fs.readFile(receiptPath, "utf8"));
  assert.equal(receipt.nativeRegistration, "skipped-test-mode");
  // The installed policy normally reads this status after Windows shell registration.
  // The fixture models just that status change, without touching the registry.
  receipt.nativeRegistration = "registered-current-user";
  await fs.writeFile(receiptPath, JSON.stringify(receipt));
}

async function createWorkstation(root, label, payload) {
  const base = path.join(root, label), downloadRoot = path.join(root, `${label} Downloads`);
  const draftPath = path.join(base, "workspace", "data", "offline-edit.json");
  const speciesPath = path.join(base, "workspace", "species_list.json");
  const draft = Buffer.from(JSON.stringify({ kind: "synthetic-edit", profile: label, pending: true }));
  const localSpecies = Buffer.from(JSON.stringify([`Unpublished species from ${label}`]));
  await installPackage({ packageRoot: payload, base, testMode: true });
  assert.equal(await readInstalledWindowsUpdatePolicy({ installRoot: base }), null);
  await markFixtureRegistered(base);
  await fs.mkdir(path.dirname(draftPath), { recursive: true });
  await fs.writeFile(draftPath, draft);
  await fs.writeFile(speciesPath, localSpecies);
  return { base, downloadRoot, calls: [], requests: [], stage: null, async checkDrafts() {
    assert.deepEqual(await fs.readFile(draftPath), draft);
    assert.deepEqual(await fs.readFile(speciesPath), localSpecies);
  } };
}

function createProcess(workstation, { responseBodies, choice }) {
  const { base, downloadRoot, calls, requests } = workstation;
  const barrier = createLocalMutationBarrier(), content = new EventEmitter(), baseUrl = "http://127.0.0.1:4317";
  let enabled = true, closed = false;
  Object.assign(content, {
    isDestroyed: () => false,
    getURL: () => `${baseUrl}/`,
    executeJavaScript: async () => {
      assert.equal(barrier.closing, true);
      assert.equal(enabled, false);
      return { uiDrafts: false, dialogOpen: false };
    },
  });
  const window = { webContents: content, isVisible: () => true, isMinimized: () => false, isDestroyed: () => closed,
    isEnabled: () => enabled, setEnabled: value => { enabled = value; } };
  const managed = { baseUrl, server: {
    quiesceForCompletion: () => barrier.acquire(),
    readLocalWorkState: async () => ({ known: true, writersActive: false, jobsActive: false,
      pipeline: { status: "idle" }, backup: { status: "idle" }, websiteTransfer: { running: false },
      pendingChanges: { hasPendingChanges: true } }),
    async close() { assert.equal(barrier.closing, true); calls.push("server-close"); },
  } };
  const handoff = createWindowsUpdateHandoff({
    getWindow: () => window,
    getManagedServer: () => managed,
    acquireDesktopClose() { return () => {}; },
    async confirmUpdate(display) {
      calls.push("offer");
      assert.deepEqual(display, { sequence: 6, version: "0.1.0", downloadBytes: responseBodies.get(downloadUrl).length });
      return choice;
    },
    async armSetupAfterExit({ candidate, args }) {
      calls.push("arm");
      assert.equal(candidate.sha256, sha256(responseBodies.get(downloadUrl)));
      assert.deepEqual(await fs.readFile(candidate.packagePath), responseBodies.get(downloadUrl));
      workstation.stage = { packagePath: candidate.packagePath, args };
      return { async commit() { calls.push("commit"); }, async cancel() { calls.push("cancel"); } };
    },
    async finishExplorerExit() { calls.push("exit"); closed = true; },
    async restoreServer() { calls.push("restore"); },
  });
  async function fetchImpl(url) {
    requests.push(url);
    assert.ok(responseBodies.has(url), `Unbekannte Anfrage in der Testquelle: ${url}`);
    return new Response(responseBodies.get(url));
  }
  const failures = [];
  const startup = createWindowsUpdateStartup({ platform: "win32", arch: "x64", getReadyWindow: () => window,
    env: { FN_EXPLORER_INSTALLED: "1", FN_EXPLORER_INSTALL_ROOT: base }, downloadRoot, handoff,
    check: (policy, options) => checkWindowsUpdate(policy, { ...options, fetchImpl }),
    stage: (release, options) => stageWindowsUpdate(release, { ...options, fetchImpl }),
    onFailure: error => failures.push(error.message),
  });
  return { startup, failures };
}

test("die zweite Windows-Arbeitskopie wechselt vom Prüfpaket zum signierten Updateablauf und behält lokale Entwürfe", async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "stable-update-flow-"));
  t.after(() => fs.rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  const keys = generateKeyPairSync("ed25519"), publicKeyPem = keys.publicKey.export({ format: "pem", type: "spki" });
  const preview = await makePayload(root, 4, publicKeyPem, { preview: true });
  const priorPayload = await makePayload(root, 5, publicKeyPem), nextPayload = await makePayload(root, 6, publicKeyPem);
  const manifestPayload = await fs.readFile(path.join(nextPayload, "manifest.json"));
  const inertPackage = Buffer.concat([Buffer.from("Inert setup fixture\n"), manifestPayload]);
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 1, productId: PRODUCT_ID, platform: "win32-x64", channel: "stable",
    sequence: 6, version: "0.1.0", package: { url: downloadUrl, bytes: inertPackage.length, sha256: sha256(inertPackage) } }));
  const responseBodies = new Map([[manifestUrl, manifest], [signatureUrl, sign(null, manifest, keys.privateKey)], [downloadUrl, inertPackage]]);
  const felix = await createWorkstation(root, "Erste Arbeitskopie", priorPayload);
  const niko = await createWorkstation(root, "Zweite Arbeitskopie", preview);
  const previewProcess = createProcess(niko, { responseBodies, choice: { action: "later" } });
  assert.deepEqual(await previewProcess.startup.start(), { status: "unavailable" });
  assert.deepEqual(niko.requests, []);
  assert.deepEqual(niko.calls, []);

  // The first stable setup updates the existing location without a feed command.
  const bootstrap = await installPackage({ packageRoot: priorPayload, base: niko.base, testMode: true });
  assert.equal(bootstrap.packageId, "fixture-release-5");
  await markFixtureRegistered(niko.base);
  assert.equal((await readInstalledWindowsUpdatePolicy({ installRoot: niko.base })).installedSequence, 5);
  await niko.checkDrafts();
  const felixProcess = createProcess(felix, { responseBodies, choice: { action: "later" } });
  const nikoProcess = createProcess(niko, { responseBodies, choice: { action: "install", openAfterInstall: true } });

  assert.deepEqual(await felixProcess.startup.start(), { status: "deferred" });
  assert.deepEqual(felix.requests, [manifestUrl, signatureUrl]);
  assert.deepEqual(felix.calls, ["offer"]);
  await assert.rejects(fs.lstat(felix.downloadRoot), { code: "ENOENT" });

  assert.deepEqual(await nikoProcess.startup.start(), { status: "setup-scheduled", sequence: 6 });
  assert.deepEqual(niko.requests, [manifestUrl, signatureUrl, downloadUrl]);
  assert.deepEqual(niko.calls, ["offer", "server-close", "arm", "commit", "exit"]);
  const before = await readInstalledWindowsUpdatePolicy({ installRoot: niko.base });
  assert.equal(before.installedSequence, 5);
  const args = ["--update-existing", niko.base, "--expected-installation-sha256", before.installationSha256,
    "--expected-release-sequence", "6", "--open-explorer"];
  assert.deepEqual(niko.stage.args, args);
  assert.deepEqual(await fs.readFile(niko.stage.packagePath), inertPackage);
  assert.deepEqual(inertPackage.subarray(Buffer.byteLength("Inert setup fixture\n")), manifestPayload);

  const unrelatedFile = path.join(niko.downloadRoot, "Persönliche Notiz.txt");
  await fs.writeFile(unrelatedFile, "Persönlicher Inhalt");

  // Simulate the launcher transition from the signed download to the package payload.
  const updated = await installPackage({ packageRoot: nextPayload, base: args[1], testMode: true,
    expectedInstallationSha256: args[3], expectedReleaseSequence: Number(args[5]) });
  assert.equal(updated.packageId, "fixture-release-6");
  assert.equal(await readInstalledWindowsUpdatePolicy({ installRoot: niko.base }), null);
  const beforeRegistration = createProcess(niko, { responseBodies, choice: { action: "later" } });
  assert.deepEqual(await beforeRegistration.startup.start(), { status: "unavailable" });
  assert.deepEqual(niko.requests, [manifestUrl, signatureUrl, downloadUrl]);
  assert.deepEqual(await fs.readFile(niko.stage.packagePath), inertPackage);

  await markFixtureRegistered(niko.base);
  assert.equal((await readInstalledWindowsUpdatePolicy({ installRoot: niko.base })).installedSequence, 6);
  assert.equal((await readInstalledWindowsUpdatePolicy({ installRoot: felix.base })).installedSequence, 5);
  await Promise.all([felix.checkDrafts(), niko.checkDrafts()]);

  const restarted = createProcess(niko, { responseBodies, choice: { action: "later" } });
  assert.deepEqual(await restarted.startup.start(), { status: "unavailable" });
  assert.deepEqual(niko.requests, [manifestUrl, signatureUrl, downloadUrl, manifestUrl, signatureUrl]);
  assert.deepEqual(niko.calls, ["offer", "server-close", "arm", "commit", "exit"]);
  await assert.rejects(fs.lstat(path.dirname(niko.stage.packagePath)), { code: "ENOENT" });
  assert.equal(await fs.readFile(unrelatedFile, "utf8"), "Persönlicher Inhalt");
  assert.deepEqual([...previewProcess.failures, ...felixProcess.failures, ...nikoProcess.failures, ...beforeRegistration.failures, ...restarted.failures], []);
  await Promise.all([felix.checkDrafts(), niko.checkDrafts()]);
});

test("manuelle Aktualisierung einer regulären Installation behält einen gültigen Updatekanal", async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "stable-update-guard-"));
  t.after(() => fs.rm(assertTestTempPath(root), { recursive: true, force: true }));
  const { publicKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ format: "pem", type: "spki" });
  const stable = await makePayload(root, 5, pem);
  const workstation = await createWorkstation(root, "Arbeitskopie", stable);
  const install = packageRoot => installPackage({ packageRoot, base: workstation.base, testMode: true });
  for (const packageRoot of [
    await makePayload(root, 4, pem),
    await makePayload(root, 5, pem, { variant: "-nicht-identisch" }),
    await makePayload(root, 6, pem, { preview: true }),
  ]) {
    await assert.rejects(install(packageRoot), /reguläre Programmupdates/);
    assert.equal((await readInstalledWindowsUpdatePolicy({ installRoot: workstation.base })).installedSequence, 5);
    await workstation.checkDrafts();
  }
  await install(stable);
  await markFixtureRegistered(workstation.base);
  await install(await makePayload(root, 7, pem));
  await markFixtureRegistered(workstation.base);
  assert.equal((await readInstalledWindowsUpdatePolicy({ installRoot: workstation.base })).installedSequence, 7);
  await workstation.checkDrafts();
});
