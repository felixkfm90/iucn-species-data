import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { readFile } from "node:fs/promises";

import { activateExplorerWindow, installExplorerRendererRecovery, isExplorerMainPage } from "./window-activation.mjs";
import { isBackupBlockingShutdown, isPipelineBlockingShutdown } from "./server-lifecycle.mjs";

test("erneuter Start stellt das vorhandene Fenster wieder her und aktiviert es", () => {
  const calls = [];
  const window = {
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: () => calls.push("restore"),
    isVisible: () => false,
    show: () => calls.push("show"),
    focus: () => calls.push("focus"),
    moveTop: () => calls.push("moveTop"),
  };
  assert.equal(activateExplorerWindow(window), true);
  assert.deepEqual(calls, ["restore", "show", "focus", "moveTop"]);
});

test("zerstörte oder noch nicht erzeugte Fenster werden sicher ignoriert", () => {
  assert.equal(activateExplorerWindow(null), false);
  assert.equal(activateExplorerWindow({ isDestroyed: () => true }), false);
});

test("Explorer-Hauptseite akzeptiert genau die eigene Startadresse mit optionaler Artauswahl", () => {
  const base = "http://127.0.0.1:4177";
  assert.equal(isExplorerMainPage(`${base}/`, base), true);
  assert.equal(isExplorerMainPage(`${base}/?species=calidrisalpina`, base), true);
  for (const address of [`${base}/api/species`, `${base}/?species=`, `${base}/?species=a&species=b`,
    `${base}/?other=a`, `${base}/#other`, "http://localhost:4177/?species=a", "http://127.0.0.1:9000/?species=a"]) {
    assert.equal(isExplorerMainPage(address, base), false, address);
  }
  assert.equal(isExplorerMainPage("https://example.invalid/?species=a", "https://example.invalid"), false);
});

const mainSource = await readFile(new URL("./main.mjs", import.meta.url), "utf8");

function rendererFixture(t, reloadView = async () => {}) {
  const window = Object.assign(new EventEmitter(), { webContents: new EventEmitter() });
  let ready = true, active = true, reloads = 0;
  const prompts = [], incidents = [];
  const dispose = installExplorerRendererRecovery({ window,
    dialog: { showMessageBox: (_window, options) => new Promise(resolve => {
      options.signal?.addEventListener("abort", () => resolve({ response: options.cancelId }), { once: true });
      prompts.push({ ...options, answer: response => resolve({ response }) });
    }) },
    isActive: () => active, isReady: () => ready, markLost() { ready = false; },
    async reload() { reloads++; await reloadView(); ready = true; }, onIncident: observation => incidents.push(observation),
  });
  t.after(dispose);
  return { window, prompts, incidents, dispose, get ready() { return ready; }, get reloads() { return reloads; },
    setActive: value => { active = value; }, setReady: value => { ready = value; },
    shortcut(input = { code: "KeyR", shift: true }) {
      let prevented = false;
      window.webContents.emit("before-input-event", { preventDefault() { prevented = true; } },
        { type: "keyDown", control: true, ...input });
      return prevented;
    } };
}

const settled = () => new Promise(setImmediate);

test("Renderer-Ausfall belässt das Fenster offen und lädt erst nach ausdrücklicher Wahl", async t => {
  const f = rendererFixture(t);
  f.window.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 42, privateUrl: "secret" });
  assert.equal(f.ready, false);
  assert.equal(f.reloads, 0);
  assert.deepEqual(f.incidents, [{ type: "renderer-gone", reason: "oom", exitCode: 42 }]);
  assert.equal(f.prompts[0].defaultId, f.prompts[0].cancelId);
  assert.match(f.prompts[0].detail, /ungespeicherte Eingaben/);
  f.prompts[0].answer(f.prompts[0].defaultId);
  await settled();
  assert.equal(f.reloads, 0);
  assert.ok(f.shortcut());
  f.prompts[1].answer(0);
  await settled();
  assert.equal(f.reloads, 1);
  assert.equal(f.ready, true);
});

test("ein reagierendes Fenster beendet die Hänger-Rückfrage ohne Neuladen", async t => {
  const f = rendererFixture(t);
  f.window.emit("unresponsive");
  f.window.emit("unresponsive");
  assert.equal(f.prompts.length, 1);
  f.window.emit("responsive");
  await settled();
  assert.equal(f.prompts[0].signal.aborted, true);
  assert.equal(f.reloads, 0);
  assert.equal(f.ready, true);
});

test("ein fehlgeschlagener Neuversuch kann erneut gewählt werden und beendet den Dienst nicht", async t => {
  const f = rendererFixture(t, async () => { throw new Error("simulierter Fehler mit interner URL"); });
  assert.ok(f.shortcut());
  f.prompts[0].answer(0);
  await settled();
  assert.match(f.prompts[1].message, /konnte nicht geladen werden/);
  assert.equal(f.prompts[1].detail.includes("interner URL"), false);
  assert.deepEqual(f.incidents, [{ type: "reload-failed" }]);
  f.prompts[1].answer(0);
  await settled();
  assert.ok(f.shortcut());
  f.setActive(false);
  f.prompts[2].answer(0);
  await settled();
  assert.equal(f.reloads, 1);
});

test("Start- oder Schließphase lässt die Schutzhinweise des Hauptfensters ungestört", t => {
  const f = rendererFixture(t);
  f.setReady(false);
  f.window.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  f.window.emit("unresponsive");
  assert.equal(f.shortcut(), true);
  f.setReady(true); f.setActive(false);
  f.window.emit("unresponsive");
  assert.equal(f.shortcut(), true);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.incidents, []);
});

test("Windows-Reloadtasten verlangen auch ohne physische Tastenkennung eine Rückfrage", async t => {
  const f = rendererFixture(t);
  assert.match(mainSource, /mainWindow\.removeMenu\(\)/);
  assert.equal(f.shortcut({ key: "R" }), true);
  assert.equal(f.shortcut({ key: "R", shift: true, isAutoRepeat: true }), true);
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0].message, /Ansicht des Arten-Explorers neu laden/);
  assert.equal(f.reloads, 0);
  f.prompts[0].answer(f.prompts[0].cancelId);
  await settled();
  assert.equal(f.reloads, 0);
});
test("Die installierte Ordner-Vorgabe bleibt auch ohne Markierung des Lightroom-Plug-ins verfügbar", async () => {
  const source = mainSource.slice(mainSource.indexOf("async function installedExplorerPolicies()"),
    mainSource.indexOf("async function restartServerAndLoad()"));
  const projectPolicy = { lightroomCatalogArchive: { uncPath: "fixture" } };
  const paths = { join: (...parts) => parts.join("/"), relative: (left, right) => left === right ? "" : right };
  const getPolicies = (workspace, marker) => new Function("deps", `
    const { installedRoot, join, relative, fileURLToPath, lstat, readFile, readInstalledWindowsUpdatePolicy, moduleUrl } = deps;
    ${source.replace("import.meta.url", "moduleUrl")}
    return installedExplorerPolicies;
  `)({ ...paths, installedRoot: () => "/installation", fileURLToPath: () => workspace,
    moduleUrl: "file:///installation/workspace/species-explorer/desktop/main.mjs",
    async lstat() { if (!marker) throw new Error("missing"); return { isFile: () => true, isSymbolicLink: () => false, size: 200 }; },
    async readFile() { return JSON.stringify(marker); }, async readInstalledWindowsUpdatePolicy() { return projectPolicy; } })();
  assert.deepEqual(await getPolicies("/installation/workspace"), { projectPolicy });
  assert.deepEqual(await getPolicies("/somewhere-else"), {});
  assert.deepEqual(await getPolicies("/installation/workspace", { schemaVersion: 1, productId: "FN.ArtenExplorer", workspaceRoot: "/installation/workspace" }),
    { projectPolicy, taxonomyBootstrapPolicy: projectPolicy });
});
test("Die native Lightroom-Brücke erkennt das Hauptfenster nach der Artauswahl", async () => {
  const source = mainSource.slice(mainSource.indexOf("const lightroomBridge ="), mainSource.indexOf("\nfunction deliverPendingCorrectionRequests"));
  const baseUrl = "http://127.0.0.1:4177";
  const mainFrame = { url: `${baseUrl}/?species=aixsponsa` };
  const contents = { mainFrame };
  const window = { isDestroyed: () => false, webContents: contents };
  const workflow = {};
  const getTrustedContext = new Function("isExplorerMainPage", "mainWindow", "managedServer", `
    const createDesktopLightroomWorkflowBridge = options => options;
    const quitting = false, closeCheckInProgress = false, explorerPageReady = true;
    ${source}
    return lightroomBridge.trustedContext;
  `)(isExplorerMainPage, window, { baseUrl, server: { getLightroomWorkflow: () => workflow } });
  assert.deepEqual(getTrustedContext({ sender: contents, senderFrame: mainFrame }), { window, workflow });
  assert.equal(getTrustedContext({ sender: contents, senderFrame: { ...mainFrame } }), null);
  assert.equal(getTrustedContext({ sender: {}, senderFrame: mainFrame }), null);
  mainFrame.url = `${baseUrl}/api/species?species=aixsponsa`;
  assert.equal(getTrustedContext({ sender: contents, senderFrame: mainFrame }), null);
});
const closeSource = mainSource.slice(mainSource.indexOf("async function handleWindowClose("),
  mainSource.indexOf("\nasync function boot()"));

test("Programmprüfung startet einmal mit geladener Seite und sichtbarem Hauptfenster", async t => {
  const bootSource = mainSource.slice(mainSource.indexOf("async function boot()"), mainSource.indexOf("\nconst gotSingleInstanceLock"));
  const createBoot = new Function("window", "calls", `
    const mainWindow = window, quitting = false;
    let personalProjectProfile;
    const safeStorage = {}, app = { getPath: () => "fixture" };
    const join = (...parts) => parts.join("/");
    const loadLocalDeviceProfile = async () => ({});
    const createSharedProjectCredentialStore = () => ({}), createLightroomRecoveryStore = () => ({});
    const createWindow = () => {}, queueCorrectionRequests = async () => {};
    const restartServerAndLoad = async () => { calls.push("loaded"); };
    const getProgramUpdateWindow = () => window.isVisible() ? window : null;
    const startProgramUpdateCheck = () => { calls.push("update"); };
    ${bootSource}
    return boot;
  `);
  for (const event of [null, "show", "restore"]) {
    await t.test(event ?? "bereits sichtbar", async () => {
      const calls = [];
      let visible = event === null;
      const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, isVisible: () => visible });
      await createBoot(window, calls)();
      if (event) {
        assert.deepEqual(calls, ["loaded"]);
        visible = true;
        window.emit(event);
      }
      window.emit("show");
      window.emit("restore");
      assert.deepEqual(calls, ["loaded", "update"]);
      assert.equal(window.listenerCount("show"), 0);
      assert.equal(window.listenerCount("restore"), 0);
    });
  }
});

function createCloseHarness({ statuses = {}, answers = [], messageHook = null, presentation = null,
  lightroomBusy = false } = {}) {
  const calls = [];
  const dialogs = [];
  const read = (name, fallback) => async () => {
    calls.push(name);
    if (Object.hasOwn(statuses, name)) {
      if (statuses[name] instanceof Error) throw statuses[name];
      return await statuses[name];
    }
    return fallback;
  };
  const dependencies = {
    managedServer: { baseUrl: "http://fixture.invalid" },
    lightroomBridge: { busy: () => lightroomBusy },
    mainWindow: { destroy: () => calls.push("destroy"), ...(presentation ? { webContents: {} } : {}) },
    app: { quit: () => calls.push("quit") },
    dialog: {
      showMessageBox: async (_window, options) => {
        dialogs.push(options);
        if (messageHook) return messageHook(options);
        return { response: answers.shift() ?? 0 };
      },
      showErrorBox: (...args) => calls.push(["error", ...args]),
    },
    getExplorerPipelineStatus: read("pipeline", { status: "idle" }),
    getExplorerBackupStatus: read("backup", { status: "idle" }),
    getExplorerPendingChanges: read("pending", { hasPendingChanges: false }),
    getExplorerWebsiteAltTransferStatus: read("website-transfer", { running: false }),
    readTrustedCompletionPresentation: async () => { calls.push("ui-drafts"); return presentation; },
    stopManagedExplorerServer: async () => calls.push("stop"),
    isBackupBlockingShutdown,
    isPipelineBlockingShutdown,
  };
  // Execute the actual main-module close handler with inert Electron dependencies.
  const close = new Function("deps", `
    const {managedServer,mainWindow,app,dialog,lightroomBridge,getExplorerPipelineStatus,
      getExplorerBackupStatus,getExplorerPendingChanges,getExplorerWebsiteAltTransferStatus,stopManagedExplorerServer,
      isBackupBlockingShutdown,isPipelineBlockingShutdown,readTrustedCompletionPresentation}=deps;
    let quitting=false;
    let closeCheckInProgress=false;
    let windowsUpdateStartup=null;
    ${closeSource}
    return handleWindowClose;
  `)(dependencies);
  return { calls, dialogs, close: () => close({ preventDefault: () => calls.push("prevent") }) };
}

test("Programmangebot nutzt den eigenen Explorer und lässt eine Lightroom-Korrektur den laufenden Übergang abbrechen", async () => {
  const calls = [];
  const server = { baseUrl: "http://127.0.0.1:4177" };
  const window = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isEnabled: () => true,
    webContents: { isDestroyed: () => false, getURL: () => `${server.baseUrl}/?species=calidrisalpina`, send: (event, value) => calls.push([event, value]) },
    destroy: () => calls.push("destroy") };
  const correctionSource = mainSource.slice(mainSource.indexOf("function deliverPendingCorrectionRequests()"), mainSource.indexOf("function createWindow()"));
  const updateSource = mainSource.slice(mainSource.indexOf("function acquireDesktopClose()"), mainSource.indexOf("async function installedExplorerPolicies()"));
  const dependencies = { server, window, calls, isExplorerMainPage, app: { getPath: () => "fixture", quit: () => calls.push("quit") },
    BrowserWindow: { getAllWindows: () => [window] }, dialog: { async showMessageBox(owner, options) {
      assert.equal(owner, window); assert.deepEqual(options.buttons, ["Jetzt aktualisieren", "Später"]);
      assert.equal(options.message, "Arten-Explorer v0.1.0 · Build 6 ist verfügbar.");
      assert.match(options.detail, /schließt sich der Arten-Explorer automatisch/);
      assert.match(options.detail, /das Setup startet/i);
      assert.equal(options.defaultId, 1); assert.equal(options.checkboxChecked, false);
      return { response: 1, checkboxChecked: true };
    } } };
  const setup = new Function("deps", `
    const {server,window,calls,isExplorerMainPage,app,BrowserWindow,dialog}=deps;
    const mainWindow=window, managedServer=server, explorerPageReady=true;
    let quitting=false, closeCheckInProgress=false, windowsUpdateStartup=null,
      programUpdateClosing=false, programUpdateExitAuthorized=false, lightroomCorrectionRequested=false;
    const pendingCorrectionRequests=[], handledCorrectionRequestIds=new Set(), deferredCorrectionRequestIds=new Set();
    const join=(...parts)=>parts.join('/'), parseLightroomCorrectionRequestIds=args=>args.map(arg=>arg.split('=')[1]);
    const consumeLightroomCorrectionHandoff=async id=>{ calls.push(['consume',id]); return {id}; };
    const createWindowsUpdateHost=()=>()=>{}, createWindowsUpdateHandoff=options=>options;
    let startupInput;
    const createWindowsUpdateStartup=options=>{ startupInput=options; return {start:()=>calls.push('start'),cancel:()=>calls.push('cancel')}; };
    const readTrustedCompletionPresentation=async()=>({known:true,uiDrafts:false}), restartServerAndLoad=async()=>{};
    ${correctionSource}
    ${updateSource}
    startProgramUpdateCheck();
    return {getProgramUpdateWindow,queueCorrectionRequests,startupInput};
  `)(dependencies);
  assert.equal(setup.getProgramUpdateWindow(), window);
  assert.deepEqual(calls, ["start"]);
  assert.deepEqual(await setup.startupInput.handoff.confirmUpdate({
    version: "0.1.0-55fea414017e-u6-849c86becf498ab8", sequence: 6, downloadBytes: 1_000_000,
  }), { action: "later" });
  const release = setup.startupInput.handoff.acquireDesktopClose();
  await setup.queueCorrectionRequests(["--taxonomy-correction-request=fixture-id"]);
  assert.deepEqual(calls, ["start", "cancel"]);
  await assert.rejects(setup.startupInput.handoff.finishExplorerExit(), /Lightroom-Korrekturanfrage/);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["start", "cancel", "cancel", ["consume", "fixture-id"], ["taxonomy-correction-request", { id: "fixture-id" }]]);
  assert.equal(setup.getProgramUpdateWindow(), null);
});

test("Desktop-Schließen beendet nach vier lesbaren unkritischen Statuswerten", async () => {
  const harness = createCloseHarness();
  await harness.close();
  assert.deepEqual(harness.calls, ["prevent", "pipeline", "backup", "website-transfer", "pending", "stop", "destroy", "quit"]);
  assert.equal(harness.dialogs.length, 0);
});

test("Der gemeinsame Bestand kann trotz gespeicherter Änderungen im lokalen Bestand schließen", async () => {
  const harness = createCloseHarness({
    presentation: { known: true, uiDrafts: false, workspace: "shared-project" },
    statuses: { pending: { hasPendingChanges: true } },
  });
  await harness.close();
  assert.equal(harness.calls.includes("pending"), false);
  assert.deepEqual(harness.calls.slice(-3), ["stop", "destroy", "quit"]);
  assert.equal(harness.dialogs.length, 0);
});

test("Im lokalen Bestand bleiben ausstehende Übertragungen beim Schließen sichtbar", async () => {
  const harness = createCloseHarness({
    presentation: { known: true, uiDrafts: false, workspace: "local" },
    statuses: { pending: { hasPendingChanges: true } },
  });
  await harness.close();
  assert.equal(harness.dialogs[0].title, "Offene Änderungen");
  assert.equal(harness.calls.includes("stop"), false);
});

test("Desktop-Schließen hält das Fenster während der Lightroom-Katalogübergabe offen", async () => {
  const harness = createCloseHarness({ lightroomBusy: true });
  await harness.close();
  assert.equal(harness.dialogs[0].title, "Lightroom-Übergabe läuft");
  assert.deepEqual(harness.dialogs[0].buttons, ["Zur App"]);
  assert.deepEqual(harness.calls, ["prevent"]);
});

test("Desktop-Schließen erhält noch nicht gespeicherte gemeinsame Formulare standardmäßig", async () => {
  const harness = createCloseHarness({
    presentation: { known: true, uiDrafts: true, workspace: "shared-project" },
    statuses: { pending: { hasPendingChanges: true } },
  });
  await harness.close();
  assert.equal(harness.dialogs[0].title, "Noch nicht gespeicherte Eingaben");
  assert.equal(harness.calls.includes("stop"), false);
  assert.equal(harness.calls.includes("destroy"), false);
});

test("Desktop-Schließen benennt auch unbekannte Formulare als offene Prüfung", async () => {
  const harness = createCloseHarness({ presentation: { known: false }, answers: [0] });
  await harness.close();
  assert.equal(harness.dialogs[0].title, "Status nicht vollständig geprüft");
  assert.match(harness.dialogs[0].detail, /Offene Formulare/);
  assert.equal(harness.calls.includes("stop"), false);
});

test("Desktop-Schließen wartet eine laufende Website-Übernahme ab und bietet kein erzwungenes Schließen an", async () => {
  const harness = createCloseHarness({ presentation: { known: true, uiDrafts: false, workspace: "shared-project" },
    statuses: { "website-transfer": { running: true } }, answers: [1] });
  await harness.close();
  assert.equal(harness.dialogs[0].title, "Website-Texte werden noch übertragen");
  assert.deepEqual(harness.dialogs[0].buttons, ["App offen lassen"]);
  assert.equal(harness.calls.includes("stop"), false);
  assert.equal(harness.calls.includes("destroy"), false);
});

test("Unlesbarer Website-Übernahmestatus hält die App offen und benennt genau diese Grenze", async () => {
  const harness = createCloseHarness({ statuses: { "website-transfer": new Error("timeout") } });
  await harness.close();
  assert.match(harness.dialogs[0].detail, /Website-Textübernahme/);
  assert.equal(harness.calls.includes("destroy"), false);
});

test("Desktop-Schließen erhält bekannte Warnungen trotz eines anderen Lesefehlers", async () => {
  const harness = createCloseHarness({
    statuses: { pipeline: new Error("unreadable"), backup: { status: "running" },
      pending: { hasPendingChanges: true } },
    answers: [1, 1, 0],
  });
  await harness.close();
  assert.deepEqual(harness.dialogs.map((value) => value.title), [
    "Backup läuft noch", "Offene Änderungen", "Status nicht vollständig geprüft",
  ]);
  assert.match(harness.dialogs[2].detail, /Pipeline/);
  assert.doesNotMatch(harness.dialogs[2].detail, /Sicherungsstatus|Änderungsstatus/);
  assert.equal(harness.calls.includes("destroy"), false);
});

test("Desktop-Schließen lässt die App bei unbekanntem Status standardmäßig offen", async () => {
  const harness = createCloseHarness({ statuses: { backup: new Error("timeout") } });
  await harness.close();
  assert.equal(harness.dialogs.length, 1);
  assert.deepEqual(harness.dialogs[0].buttons, ["App offen lassen", "Trotzdem schließen"]);
  assert.equal(harness.dialogs[0].defaultId, 0);
  assert.equal(harness.dialogs[0].cancelId, 0);
  assert.equal(harness.calls.includes("stop"), false);
});

test("Desktop-Schließen erfordert für einen unbekannten Status eine ausdrückliche Bestätigung", async () => {
  const harness = createCloseHarness({ statuses: { pending: null }, answers: [1] });
  await harness.close();
  assert.equal(harness.dialogs.length, 1);
  assert.deepEqual(harness.calls.slice(-3), ["stop", "destroy", "quit"]);
});

test("Desktop-Schließen behandelt ungültige Statusformen als unbekannt", async () => {
  const harness = createCloseHarness({
    statuses: { pipeline: { status: "unrecognized" }, backup: {}, pending: { hasPendingChanges: "false" } },
  });
  await harness.close();
  assert.equal(harness.dialogs.length, 1);
  assert.equal(harness.calls.includes("destroy"), false);
});

test("Desktop-Schließen startet während laufender Statuslesung keine zweite Prüfung", async () => {
  let resolve;
  const waiting = new Promise((done) => { resolve = done; });
  const harness = createCloseHarness({ statuses: { pipeline: waiting } });
  const first = harness.close();
  const second = harness.close();
  resolve({ status: "idle" });
  await Promise.all([first, second]);
  assert.equal(harness.calls.filter((value) => value === "pipeline").length, 1);
  assert.equal(harness.calls.filter((value) => value === "destroy").length, 1);
});

test("Desktop-Schließen dupliziert offene Dialoge nicht und erlaubt nach Abbruch einen neuen Versuch", async () => {
  let resolve;
  let firstDialog;
  let dialogCalls = 0;
  const opened = new Promise((done) => { firstDialog = done; });
  const harness = createCloseHarness({
    statuses: { pending: { hasPendingChanges: true } },
    messageHook: () => {
      dialogCalls += 1;
      if (dialogCalls === 2) return { response: 0 };
      firstDialog();
      return new Promise((done) => { resolve = done; });
    },
  });
  const first = harness.close();
  await opened;
  await harness.close();
  assert.equal(harness.dialogs.length, 1);
  resolve({ response: 0 });
  await first;
  const retried = harness.close();
  await Promise.resolve();
  await new Promise((done) => setImmediate(done));
  assert.equal(harness.dialogs.length, 2);
  resolve({ response: 0 });
  await retried;
  assert.equal(harness.calls.includes("destroy"), false);
});
