import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createWindowsUpdateStartup } from "./windows-update-startup.mjs";

const installRoot = path.resolve("Installed Arten-Explorer fixture"), downloadRoot = path.resolve("Private update fixture");
const policy = Object.freeze({ installationSha256: "a".repeat(64), installedSequence: 11 });
const release = Object.freeze({ sequence: 12 });

function fixture(overrides = {}) {
  const calls = [], progress = [], visibleProgress = [], failures = [];
  const window = { setProgressBar: fraction => progress.push(fraction) };
  const state = { window };
  const stageResult = { stagingRoot: path.join(downloadRoot, "own-update"), packagePath: path.join(downloadRoot, "own-update", "setup.exe"),
    async dispose() { calls.push("dispose"); } };
  const options = { platform: "win32", arch: "x64", env: { FN_EXPLORER_INSTALLED: "1", FN_EXPLORER_INSTALL_ROOT: installRoot },
    getReadyWindow: () => state.window, downloadRoot,
    async readPolicy(input) { assert.deepEqual(input, { installRoot }); calls.push("policy"); return policy; },
    async cleanup(details) {
      assert.equal(details.downloadRoot, downloadRoot); assert.equal(details.installRoot, installRoot);
      assert.equal(details.installedSequence, policy.installedSequence); assert.equal(details.signal.aborted, false);
    },
    async check(value, { signal }) { assert.equal(value, policy); assert.equal(signal.aborted, false); calls.push("metadata"); return release; },
    async stage(value, details) {
      assert.equal(value, release); assert.equal(details.downloadRoot, downloadRoot); assert.equal(details.signal.aborted, false);
      assert.equal(details.installRoot, installRoot); assert.equal(details.installedSequence, policy.installedSequence);
      calls.push("stage");
      details.onProgress({ receivedBytes: 3, totalBytes: 4 });
      details.onProgress({ receivedBytes: 4, totalBytes: 4 });
      return stageResult;
    },
    async handoff(input) {
      assert.equal(input.release, release); assert.equal(input.installRoot, installRoot);
      assert.equal(input.expectedInstallationSha256, policy.installationSha256); assert.equal(input.signal.aborted, false);
      calls.push("offer"); return { status: "deferred" };
    },
    onProgress(owner, state) { visibleProgress.push({ owner, state }); },
    async onFailure(error, owner, { signal }) { failures.push({ error, owner, signal }); },
    ...overrides };
  return { options, calls, progress, visibleProgress, failures, window, state, stageResult };
}

test("Startup prüft nur ein installiertes Windows-x64-Fenster und respektiert die Abwahl vor dem Download", async t => {
  for (const [name, overrides] of [
    ["Linux", { platform: "linux" }], ["ARM", { arch: "arm64" }], ["source checkout", { env: {} }],
    ["unbound installer root", { env: { FN_EXPLORER_INSTALLED: "1", FN_EXPLORER_INSTALL_ROOT: "relative" } }],
    ["no ready owned window", { getReadyWindow: () => null }],
  ]) await t.test(name, async sub => {
    const f = fixture(overrides);
    assert.equal((await createWindowsUpdateStartup(f.options).start()).status, "unavailable");
    assert.deepEqual(f.calls, []);
  });
  const f = fixture(), startup = createWindowsUpdateStartup(f.options), first = startup.start();
  assert.equal(startup.start(), first);
  assert.deepEqual(await first, { status: "deferred" });
  assert.equal(startup.start(), first);
  assert.deepEqual(f.calls, ["policy", "metadata", "offer"]);
  assert.deepEqual(f.progress, []);
  assert.deepEqual(f.visibleProgress, []);
  assert.deepEqual(f.failures, []);
});

test("fehlende Vorgaben, unveränderter Stand und Offlinebetrieb bleiben ohne Rückfrage", async t => {
  for (const [name, overrides] of [
    ["no policy", { readPolicy: async () => null }], ["no newer signed release", { check: async () => null }],
    ["unreachable source", { check: async () => { throw new Error("network fixture"); } }],
  ]) await t.test(name, async sub => {
    const f = fixture(overrides), startup = createWindowsUpdateStartup(f.options);
    assert.equal((await startup.start()).status, "unavailable");
    assert.ok(!f.calls.includes("offer") && !f.calls.includes("stage"));
    assert.deepEqual(f.failures, []);
  });
});

test("nach bestätigter Installation räumt der nächste Start unabhängig vom Netzwerk auf", async () => {
  const f = fixture();
  f.options.cleanup = async ({ installRoot: current, installedSequence, signal }) => {
    assert.equal(current, installRoot); assert.equal(installedSequence, 11); assert.equal(signal.aborted, false);
    f.calls.push("cleanup");
  };
  f.options.check = async () => { f.calls.push("offline"); throw new Error("network fixture"); };
  assert.deepEqual(await createWindowsUpdateStartup(f.options).start(), { status: "unavailable" });
  assert.deepEqual(f.calls, ["policy", "cleanup", "offline"]);
});

test("nach der Zustimmung zeigt der Download Fortschritt und lässt das Paket beim bestätigten Setup", async () => {
  const f = fixture();
  f.options.handoff = async ({ preparePackage, onClosing }) => {
    f.calls.push("offer", "confirmed");
    assert.deepEqual(await preparePackage(), { stagingRoot: f.stageResult.stagingRoot, packagePath: f.stageResult.packagePath });
    await assert.rejects(preparePackage(), /bereits zum Download/);
    onClosing();
    f.calls.push("handoff"); return { status: "setup-scheduled", sequence: release.sequence };
  };
  const startup = createWindowsUpdateStartup(f.options);
  assert.deepEqual(await startup.start(), { status: "setup-scheduled", sequence: release.sequence });
  startup.cancel();
  assert.deepEqual(f.calls, ["policy", "metadata", "offer", "confirmed", "stage", "handoff"]);
  assert.deepEqual(f.progress, [0, 0.75, 1, -1]);
  assert.deepEqual(f.visibleProgress, [
    { phase: "download", percent: 0 }, { phase: "download", percent: 75 },
    { phase: "verify", percent: 100 }, { phase: "handoff" }, { phase: "closing" },
  ].map(state => ({ owner: f.window, state })));
  assert.deepEqual(f.failures, []);
});

test("Startup übergibt die Projektanmeldung nur an Abruf und bestätigten Download", async () => {
  const getProjectAccess = () => { assert.fail("Nur der konkrete Abruf sollte Zugangsdaten anfordern"); };
  const f = fixture({ getProjectAccess,
    async check(value, options) {
      assert.equal(value, policy);
      assert.equal(options.getProjectAccess, getProjectAccess);
      f.calls.push("metadata"); return release;
    },
    async stage(value, options) {
      assert.equal(value, release);
      assert.equal(options.getProjectAccess, getProjectAccess);
      f.calls.push("stage"); return f.stageResult;
    },
    async handoff(input) {
      assert.equal(Object.hasOwn(input, "getProjectAccess"), false);
      f.calls.push("offer");
      await input.preparePackage();
      return { status: "setup-scheduled", sequence: release.sequence };
    } });
  assert.deepEqual(await createWindowsUpdateStartup(f.options).start(), { status: "setup-scheduled", sequence: release.sequence });
  assert.deepEqual(f.calls, ["policy", "metadata", "offer", "stage"]);
});

test("Abbruch des Explorers erreicht den laufenden Download und startet keinen späteren Versuch", async () => {
  const f = fixture(), downloading = Promise.withResolvers();
  f.options.handoff = async ({ preparePackage }) => { await preparePackage(); f.calls.push("handoff"); };
  f.options.stage = (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    downloading.resolve();
  });
  const startup = createWindowsUpdateStartup(f.options), first = startup.start();
  await downloading.promise;
  assert.equal(startup.cancel(), first);
  assert.equal((await first).status, "cancelled");
  assert.equal(startup.start(), first);
  assert.deepEqual(f.calls, ["policy", "metadata"]);
  assert.deepEqual(f.progress, [0, -1]);
  assert.deepEqual(f.visibleProgress.map(entry => entry.state), [{ phase: "download", percent: 0 }, { phase: "idle" }]);
  assert.deepEqual(f.failures, []);
});

test("Schließen während der Aufräumphase wartet auf die eigene Ablage und verhindert einen späteren Hinweis", async () => {
  const f = fixture(), disposing = Promise.withResolvers(), disposed = Promise.withResolvers();
  f.stageResult.dispose = async () => { disposing.resolve(); await disposed.promise; f.calls.push("dispose"); };
  f.options.handoff = async ({ preparePackage }) => { await preparePackage(); throw new Error("fixture handoff failure"); };
  const startup = createWindowsUpdateStartup(f.options), first = startup.start();
  await disposing.promise;
  const close = startup.cancel();
  assert.equal(close, first);
  assert.deepEqual(f.calls, ["policy", "metadata", "stage"]);
  disposed.resolve();
  await close;
  assert.deepEqual(f.calls, ["policy", "metadata", "stage", "dispose"]);
  assert.deepEqual(f.failures, []);
});

test("verlorene oder gewechselte Fenster verlieren die Freigabe in jeder Abrufphase", async t => {
  await t.test("change during metadata suppresses the offer", async () => {
    const f = fixture({ check: async () => { f.state.window = {}; return release; } });
    assert.equal((await createWindowsUpdateStartup(f.options).start()).status, "unavailable");
    assert.deepEqual(f.calls, ["policy"]);
  });
  await t.test("hidden after consent suppresses the download", async () => {
    const f = fixture({ handoff: async ({ preparePackage }) => { f.state.window = null; await preparePackage(); } });
    assert.equal((await createWindowsUpdateStartup(f.options).start()).status, "failed");
    assert.deepEqual(f.calls, ["policy", "metadata"]);
    assert.deepEqual(f.failures, []);
  });
  await t.test("download completes for obsolete window and disposes its own stage", async () => {
    const f = fixture({ handoff: async ({ preparePackage }) => { await preparePackage(); f.calls.push("handoff"); },
      stage: async () => { f.state.window = {}; return f.stageResult; } });
    assert.equal((await createWindowsUpdateStartup(f.options).start()).status, "failed");
    assert.deepEqual(f.calls, ["policy", "metadata", "dispose"]);
    assert.deepEqual(f.progress, [0, -1]);
    assert.deepEqual(f.failures, []);
  });
});

test("Fehler nach Zustimmung werden am eigenen Fenster angezeigt und die Ablage wird bereinigt", async t => {
  await t.test("aborted handoff reasons are safe and actionable", async () => {
    const f = fixture({ async handoff({ preparePackage }) {
      await preparePackage();
      throw Object.assign(new Error("internal fixture detail"), { code: "UPDATE_COMPLETION_DRAFTS" });
    } });
    assert.equal((await createWindowsUpdateStartup(f.options).start()).status, "failed");
    assert.deepEqual(f.calls, ["policy", "metadata", "stage", "dispose"]);
    assert.equal(f.failures.length, 1);
    assert.equal(f.failures[0].owner, f.window);
    assert.equal(f.failures[0].signal.aborted, false);
    assert.match(f.failures[0].error.message, /offene Eingaben/);
    assert.doesNotMatch(f.failures[0].error.message, /internal fixture/);
  });
  await t.test("sensitive source errors are not echoed", async () => {
    const f = fixture({ handoff: async ({ preparePackage }) => { await preparePackage(); },
      stage: async () => { throw new Error("sensitive fixture internal URL"); } });
    assert.equal((await createWindowsUpdateStartup(f.options).start()).status, "failed");
    assert.equal(f.failures.length, 1);
    assert.match(f.failures[0].error.message, /heruntergeladen/);
    assert.doesNotMatch(f.failures[0].error.message, /sensitive fixture/);
  });
  await t.test("laufende Sicherung wird als konkreter Grund angezeigt", async () => {
    const f = fixture({ async handoff({ preparePackage }) {
      await preparePackage();
      throw Object.assign(new Error("interne Sicherungspfade"), { code: "UPDATE_COMPLETION_BUSY", updateBlocker: "backup" });
    } });
    assert.equal((await createWindowsUpdateStartup(f.options).start()).status, "failed");
    assert.match(f.failures[0].error.message, /läuft noch eine Sicherung/);
    assert.doesNotMatch(f.failures[0].error.message, /Sicherungspfade/);
  });
});
