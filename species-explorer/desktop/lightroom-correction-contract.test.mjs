import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { LIGHTROOM_WORKFLOW_CHANNEL } from "./lightroom-workflow-bridge.mjs";

test("Desktop-Verknüpfung verwendet den Installationsordner statt eines festen Programmnamens", async () => {
  const installer = await readFile(new URL("./install-shortcut.ps1", import.meta.url), "utf8");
  assert.match(installer, /\$scriptDir = Split-Path -Parent \$MyInvocation\.MyCommand\.Path/);
  assert.match(installer, /\$repoRoot = \(Resolve-Path \(Join-Path \$scriptDir "\.\.\\\.\."\)\)\.Path/);
  assert.match(installer, /\$shortcut\.Arguments = .*\$launcher/);
  assert.match(installer, /\$shortcut\.WorkingDirectory = \$repoRoot/);
  assert.match(installer, /\$appIcon = Join-Path \$scriptDir "assets\\arten-explorer-transparent\.ico"/);
  assert.match(installer, /Test-Path -LiteralPath \$appIcon -PathType Leaf/);
  assert.match(installer, /\$shortcut\.IconLocation = "\$appIcon,0"/);
  assert.doesNotMatch(installer, /[A-Z]:\\(?:IUCN_Datenbank|Arten-Explorer)\b/i);
});

test("alle Explorerfenster und Verknüpfung verwenden das eigene vollständige Mehrgrößensymbol", async () => {
  const [main, browser, branding, bytes] = await Promise.all([
    readFile(new URL("./main.mjs", import.meta.url), "utf8"),
    readFile(new URL("./squarespace-browser.mjs", import.meta.url), "utf8"),
    readFile(new URL("./window-branding.mjs", import.meta.url), "utf8"),
    readFile(new URL("./assets/arten-explorer-transparent.ico", import.meta.url)),
  ]);
  assert.match(branding, /process\.platform === "win32" \? "\.\/assets\/arten-explorer-transparent\.ico" : "\.\/assets\/arten-explorer\.png"/);
  for (const source of [main, browser]) {
    assert.match(source, /import \{ EXPLORER_WINDOW_ICON \} from "\.\/window-branding\.mjs"/);
    assert.match(source, /new BrowserWindow\(\{[\s\S]*?icon: EXPLORER_WINDOW_ICON/);
  }
  assert.equal(bytes.readUInt16LE(0), 0);
  assert.equal(bytes.readUInt16LE(2), 1);
  assert.equal(bytes.readUInt16LE(4), 7);
  const sizes = [];
  for (let index = 0; index < 7; index += 1) {
    const entry = 6 + index * 16;
    const width = bytes[entry] || 256;
    const height = bytes[entry + 1] || 256;
    const length = bytes.readUInt32LE(entry + 8);
    const offset = bytes.readUInt32LE(entry + 12);
    assert.equal(width, height);
    assert.equal(bytes[entry + 3], 0);
    assert.equal(bytes.readUInt16LE(entry + 6), 32);
    assert.ok(offset >= 118 && offset + length <= bytes.length);
    assert.deepEqual(bytes.subarray(offset, offset + 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(bytes.readUInt32BE(offset + 16), width);
    assert.equal(bytes.readUInt32BE(offset + 20), height);
    sizes.push(width);
  }
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 128, 256]);
});

test("Desktop-Start bleibt nach gemeinsamem Umbenennen des Programmordners relativ auflösbar", async () => {
  const [launcher, restore] = await Promise.all([
    readFile(new URL("./start-explorer.vbs", import.meta.url), "utf8"),
    readFile(new URL("../../restore-start.cmd", import.meta.url), "utf8"),
  ]);
  assert.match(launcher, /scriptDir = fso\.GetParentFolderName\(WScript\.ScriptFullName\)/);
  assert.match(launcher, /repoRoot = fso\.GetParentFolderName\(fso\.GetParentFolderName\(scriptDir\)\)/);
  assert.match(launcher, /shell\.CurrentDirectory = repoRoot/);
  assert.match(restore, /cd \/d "%~dp0"/);
  assert.doesNotMatch(`${launcher}\n${restore}`, /[A-Z]:\\(?:IUCN_Datenbank|Arten-Explorer)\b/i);
});

test("Desktop-Hülle übergibt nur validierte Lightroom-Korrekturanfragen an eine isolierte Preload-Brücke", async () => {
  const [main, preload, launcher] = await Promise.all([
    readFile(new URL("./main.mjs", import.meta.url), "utf8"),
    readFile(new URL("./preload.cjs", import.meta.url), "utf8"),
    readFile(new URL("./start-explorer.vbs", import.meta.url), "utf8"),
  ]);
  assert.match(main, /consumeLightroomCorrectionHandoff/);
  assert.match(main, /parseLightroomCorrectionRequestIds/);
  assert.match(main, /preload: fileURLToPath/);
  assert.match(main, /webContents\.send\("taxonomy-correction-request"/);
  assert.match(launcher, /--taxonomy-correction-request=/);
  assert.match(launcher, /\[0-9a-fA-F\]\{8\}/);

  let exposedBridge;
  const listeners = new Map();
  const calls = [];
  const electron = {
    contextBridge: { exposeInMainWorld(name, bridge) {
      assert.equal(name, "speciesExplorerDesktop");
      exposedBridge = bridge;
    } },
    ipcRenderer: {
      on(channel, receive) {
        assert.ok(["taxonomy-correction-request", "program-update-progress"].includes(channel));
        listeners.set(channel, receive);
      },
      invoke: (...args) => calls.push(args),
    },
  };
  runInNewContext(preload, { require(name) {
    assert.equal(name, "electron");
    return electron;
  } });
  assert.deepEqual(Object.keys(exposedBridge).sort(), ["lightroomWorkflow", "onProgramUpdateProgress", "onTaxonomyCorrectionRequest"]);

  const correction = { id: "fixture-correction" };
  listeners.get("taxonomy-correction-request")({}, correction);
  const received = [];
  const unsubscribe = exposedBridge.onTaxonomyCorrectionRequest((...args) => received.push(args));
  assert.deepEqual(received, [[correction]]);
  unsubscribe();
  assert.deepEqual(calls, []);

  const progress = { phase: "closing" }, updateNotices = [];
  exposedBridge.onProgramUpdateProgress((...args) => updateNotices.push(args));
  listeners.get("program-update-progress")({ sender: "must not cross the bridge" }, progress);
  assert.deepEqual(updateNotices, [[progress]]);
  assert.deepEqual(calls, []);

  const request = { action: "select" };
  await exposedBridge.lightroomWorkflow(request, "unrelated-channel");
  assert.deepEqual(calls, [[LIGHTROOM_WORKFLOW_CHANNEL, request]]);
});
