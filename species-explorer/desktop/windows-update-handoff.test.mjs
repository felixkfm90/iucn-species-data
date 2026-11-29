import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { assertTestTempPath, tmpdir } from "../../scripts/test-temp.mjs";
import { createLocalMutationBarrier } from "../local-mutation-barrier.mjs";
import { assertCompletionCloseReady } from "../update-completion/close-guard.mjs";
import { verifyWindowsUpdateManifest } from "./windows-update-candidate.mjs";
import { createWindowsUpdateHandoff } from "./windows-update-handoff.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const baseUrl = "http://127.0.0.1:4317";

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "win-handoff-"));
  t.after(() => rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }));
  const installRoot = path.join(root, "Niko ü"), stagingRoot = path.join(root, "stage"), packagePath = path.join(stagingRoot, "fixture.exe");
  await mkdir(installRoot); await mkdir(stagingRoot);
  const receiptPath = path.join(installRoot, "installation.json"), draftPath = path.join(root, "saved-draft.txt");
  const receipt = JSON.stringify({ schemaVersion: 1, productId: "FN.ArtenExplorer", base: installRoot,
    status: "installed", nativeRegistration: "registered-current-user", preview: false });
  const draft = Buffer.from("Offline saved in a previous Explorer session.\n");
  const binary = Buffer.from("Synthetic signed setup bytes. No executable code.");
  await writeFile(receiptPath, receipt); await writeFile(draftPath, draft); await writeFile(packagePath, binary);
  const keys = generateKeyPairSync("ed25519"), origin = "https://updates.example.invalid";
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, productId: "FN.ArtenExplorer", platform: "win32-x64",
    channel: "stable", sequence: 8, version: "1.4.3", package: { url: `${origin}/setup.exe`, bytes: binary.length, sha256: digest(binary) } }));
  const release = verifyWindowsUpdateManifest({ manifestBytes, signature: sign(null, manifestBytes, keys.privateKey),
    publicKey: keys.publicKey, installedSequence: 7, allowedPackageOrigin: origin });
  const calls = [], barrier = createLocalMutationBarrier(), contents = new EventEmitter();
  const state = { enabled: true, visible: true, url: `${baseUrl}/`, drafts: false, dialog: false,
    choice: { action: "install", openAfterInstall: true }, work: { known: true, writersActive: false, jobsActive: false,
      pipeline: { status: "idle" }, backup: { status: "idle" }, websiteTransfer: { running: false }, pendingChanges: { hasPendingChanges: true } } };
  Object.assign(contents, { isDestroyed: () => false, getURL: () => state.url,
    async executeJavaScript(source) {
      assert.match(source, /SpeciesExplorerCompletionPresentation/);
      assert.match(source, /dialog\[open\]/);
      assert.equal(state.enabled, false); assert.equal(barrier.closing, true); calls.push("drafts");
      return { uiDrafts: state.drafts, dialogOpen: state.dialog };
    } });
  const window = { isDestroyed: () => false, isVisible: () => state.visible, isMinimized: () => false,
    isEnabled: () => state.enabled, setEnabled: value => { state.enabled = value; calls.push(value ? "unfreeze" : "freeze"); }, webContents: contents };
  const managed = { baseUrl, server: {
    async quiesceForCompletion() {
      calls.push("barrier"); const releaseBarrier = await barrier.acquire();
      return () => { calls.push("unbarrier"); releaseBarrier(); };
    },
    async readLocalWorkState() { calls.push("work"); return state.work; },
    async close() { calls.push("close"); assert.throws(() => barrier.enter(), /schließt/); },
  } };
  const deps = { getWindow: () => window, getManagedServer: () => managed,
    acquireDesktopClose() { calls.push("own"); return () => calls.push("release"); },
    async confirmUpdate(display) {
      assert.deepEqual(display, { sequence: 8, version: "1.4.3", downloadBytes: binary.length });
      calls.push("confirm"); return state.choice;
    },
    async armSetupAfterExit({ candidate, args }) {
      calls.push("arm"); state.args = args;
      assert.equal(candidate.packagePath, packagePath); assert.equal(candidate.sha256, digest(binary));
      return { async commit() { calls.push("commit"); }, async cancel() { calls.push("cancel"); } };
    },
    async finishExplorerExit() { calls.push("exit"); },
    async restoreServer() { calls.push("restore"); },
  };
  return { state, window, contents, managed, calls, deps, barrier, receiptPath, receipt, draftPath, draft,
    options: { installRoot, release, expectedInstallationSha256: digest(receipt), async preparePackage() {
      calls.push("prepare-package"); return { stagingRoot, packagePath };
    } }, start() { return createWindowsUpdateHandoff({ busyTimeoutMs: 0, ...deps })(this.options); } };
}

test("Windows-Programmwechsel erhält gespeicherten Entwurf und bindet das Setup an das geprüfte Ziel", async t => {
  const f = await fixture(t);
  f.state.url = `${baseUrl}/?species=calidrisalpina`;
  f.options.onClosing = () => f.calls.push("show-closing");
  assert.throws(() => assertCompletionCloseReady({ ...f.state.work, known: true, uiDrafts: false, deviceId: "database" }, "database",
    { requireVisibleCountdown: false }), { code: "UPDATE_COMPLETION_DRAFTS" });
  assert.deepEqual(await f.start(), { status: "setup-scheduled", sequence: 8 });
  assert.deepEqual(f.calls, ["confirm", "prepare-package", "own", "freeze", "barrier", "work", "drafts", "show-closing", "close", "arm", "commit", "exit"]);
  assert.deepEqual(f.state.args, ["--update-existing", f.options.installRoot, "--expected-installation-sha256", digest(f.receipt),
    "--expected-release-sequence", "8", "--open-explorer"]);
  assert.deepEqual(await readFile(f.draftPath), f.draft);
});

test("Später lässt Fenster, Entwurf und Server unverändert", async t => {
  const f = await fixture(t); f.state.choice = { action: "later" };
  assert.deepEqual(await f.start(), { status: "deferred" });
  assert.deepEqual(f.calls, ["confirm"]);
  assert.equal(f.state.enabled, true);
  assert.deepEqual(await readFile(f.draftPath), f.draft);
});

test("Windows-Update wartet nach dem Download auf einen kurz beschäftigten gemeinsamen Bestand", async t => {
  const f = await fixture(t);
  f.deps.busyTimeoutMs = 5000;
  let reads = 0;
  f.managed.server.readLocalWorkState = async options => {
    assert.deepEqual(options, { forProgramUpdate: true });
    assert.equal(f.barrier.closing, true);
    assert.equal(f.state.enabled, false);
    return { ...f.state.work, writersActive: ++reads === 1, updateBlocker: "shared-project" };
  };
  assert.deepEqual(await f.start(), { status: "setup-scheduled", sequence: 8 });
  assert.equal(reads, 2);
  assert.equal(f.calls.filter(call => call === "prepare-package").length, 1);
  assert.ok(f.calls.includes("close"));
});

test("nur eine native Updatebestätigung und Übergabe pro Explorer laufen gleichzeitig", async t => {
  const f = await fixture(t), promptOpened = Promise.withResolvers(), answer = Promise.withResolvers();
  let firstPrompt = true;
  f.deps.confirmUpdate = () => {
    if (!firstPrompt) return f.state.choice;
    firstPrompt = false;
    promptOpened.resolve();
    return answer.promise;
  };
  const handoff = createWindowsUpdateHandoff(f.deps), first = handoff(f.options);
  await promptOpened.promise;
  await assert.rejects(handoff(f.options), /bereits vorbereitet/);
  answer.resolve({ action: "later" });
  assert.deepEqual(await first, { status: "deferred" });
  f.state.choice = { action: "install", openAfterInstall: false };
  assert.equal((await handoff(f.options)).status, "setup-scheduled");
  assert.ok(!f.state.args.includes("--open-explorer"));
  await assert.rejects(handoff(f.options), /bereits vorbereitet/);
});

test("unsicherer Schließstatus lässt das Setup und alle Eingaben unangetastet", async t => {
  for (const [name, change, expected] of [
    ["form", f => { f.state.drafts = true; }, /Offene Eingaben/],
    ["dialog", f => { f.state.dialog = true; }, /Offene Eingaben/],
    ["unknown", f => { f.state.work.known = false; }, /nicht vollständig geprüft/],
    ["busy", f => { f.state.work.backup.status = "running"; }, /Sicherung/],
    ["foreign", f => { f.state.url = "https://example.invalid/"; }, /nicht eindeutig geöffnet/],
    ["other local route", f => { f.state.url = `${baseUrl}/api/species`; }, /nicht eindeutig geöffnet/],
    ["navigated", f => {
      f.contents.executeJavaScript = async () => {
        f.contents.emit("did-start-navigation");
        return { uiDrafts: false, dialogOpen: false };
      };
    }, /nicht eindeutig geöffnet/],
  ]) await t.test(name, async sub => {
    const f = await fixture(sub); change(f);
    await assert.rejects(f.start(), expected);
    assert.equal(f.state.enabled, true); assert.equal(f.barrier.closing, false);
    assert.ok(!f.calls.some(call => ["close", "arm", "exit"].includes(call)));
    assert.deepEqual(await readFile(f.draftPath), f.draft);
  });
});

test("geänderter Installationsnachweis stoppt den Übergang auch nach der Bestätigung", async t => {
  const f = await fixture(t);
  f.deps.confirmUpdate = async () => {
    await writeFile(f.receiptPath, `${f.receipt}\n`);
    return f.state.choice;
  };
  await assert.rejects(f.start(), /seit der Updateprüfung geändert/);
  assert.equal(f.calls.includes("close"), false);
  assert.equal(f.state.enabled, true);
});

test("eine zwischen Prüfung und Angebot geänderte Installation löst keinen Download aus", async t => {
  const f = await fixture(t);
  await writeFile(f.receiptPath, `${f.receipt}\n`);
  await assert.rejects(f.start(), /seit der Updateprüfung geändert/);
  assert.deepEqual(f.calls, []);
});

test("Unterbrechung nach Helfer-Bestätigung bricht die Übergabe ab und öffnet den Server wieder", async t => {
  const f = await fixture(t), interruption = new AbortController();
  const arm = f.deps.armSetupAfterExit;
  f.options.signal = interruption.signal;
  f.deps.armSetupAfterExit = async opts => ({ ...await arm(opts), async commit() { interruption.abort(); } });
  await assert.rejects(f.start(), { name: "AbortError" });
  assert.equal(f.calls.includes("exit"), false);
  assert.deepEqual(f.calls.slice(-5), ["cancel", "unbarrier", "restore", "unfreeze", "release"]);
});

test("nach abgebrochenem Schließen oder Setup-Start wird der Explorer wieder geöffnet", async t => {
  for (const phase of ["close", "arm", "commit", "exit"]) await t.test(phase, async sub => {
    const f = await fixture(sub);
    const fail = async () => { throw new Error("Injected stop"); };
    if (phase === "close") f.managed.server.close = fail;
    if (phase === "arm") f.deps.armSetupAfterExit = fail;
    if (phase === "commit") {
      const arm = f.deps.armSetupAfterExit;
      f.deps.armSetupAfterExit = async opts => ({ ...await arm(opts), commit: fail });
    }
    if (phase === "exit") f.deps.finishExplorerExit = fail;
    await assert.rejects(f.start(), /Injected stop/);
    assert.equal(f.calls.includes("cancel"), phase === "commit" || phase === "exit");
    assert.deepEqual(f.calls.slice(-4), ["unbarrier", "restore", "unfreeze", "release"]);
    assert.equal(f.state.enabled, true); assert.equal(f.barrier.closing, false);
    assert.deepEqual(await readFile(f.draftPath), f.draft);
  });
});
