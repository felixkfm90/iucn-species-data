import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { assertTestTempPath, tmpdir } from "../../scripts/test-temp.mjs";
import { createWindowsUpdateHost } from "./windows-update-host.mjs";

const launcherPid = 17381, explorerPid = 17382, launcherStartTicks = "639000000000000001";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function fakeChild({ response = '{"state":"ready"}\r\n', acknowledgeCommit = true, stopOnCancel = true } = {}) {
  const child = new EventEmitter(), lines = [], refsReleased = [];
  child.stdout = new PassThrough();
  child.stdin = new Writable({ write(chunk, _encoding, done) {
    const line = chunk.toString("utf8");
    lines.push(line);
    done();
    if (line.startsWith("{") && response !== null) queueMicrotask(() => {
      for (const part of [].concat(response)) child.stdout.write(part);
    });
    if (line === "commit\n" && acknowledgeCommit) queueMicrotask(() => child.stdout.write('{"state":"committed"}\n'));
    if (line === "cancel\n" && stopOnCancel) queueMicrotask(() => child.emit("exit", 0));
  } });
  child.unref = () => refsReleased.push("child");
  child.stdin.unref = () => refsReleased.push("stdin");
  child.stdout.unref = () => refsReleased.push("stdout");
  return { child, lines, refsReleased };
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "update-host-"));
  t.after(() => rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }));
  const base = path.join(root, "Niko und Jörg"), program = path.join(base, "program"), stagingRoot = path.join(root, "Update Daten");
  await mkdir(program, { recursive: true }); await mkdir(stagingRoot);
  const helper = path.join(program, "ArtenExplorerUpdateHost.exe"), receiptPath = path.join(base, "installation.json");
  const helperBytes = Buffer.from("Temporary native waiter fixture. No executable code.\n");
  const packagePath = path.join(stagingRoot, "signed package.exe"), packageBytes = Buffer.from("Temporary signed-package fixture bytes.\n");
  await writeFile(helper, helperBytes); await writeFile(packagePath, packageBytes);
  const state = { schemaVersion: 1, productId: "FN.ArtenExplorer", base, status: "installed",
    nativeRegistration: "registered-current-user", preview: false, files: [{ path: "program/ArtenExplorerUpdateHost.exe",
      kind: "program", bytes: helperBytes.length, sha256: digest(helperBytes) }] };
  const candidate = { packagePath, bytes: packageBytes.length, sha256: digest(packageBytes), sequence: 11 };
  const release = { productId: "FN.ArtenExplorer", platform: "win32-x64", channel: "stable", package: {
    url: "https://updates.example.invalid/signed.exe", bytes: candidate.bytes, sha256: candidate.sha256 }, sequence: candidate.sequence };
  const input = { candidate, release, stagingRoot, args: ["--update-existing", base, "--expected-installation-sha256", null,
    "--expected-release-sequence", String(candidate.sequence), "--open-explorer"] };
  async function saveState() {
    const bytes = Buffer.from(JSON.stringify(state));
    await writeFile(receiptPath, bytes);
    input.args[3] = digest(bytes);
  }
  await saveState();
  const invocations = [], fake = fakeChild(options), env = { FN_EXPLORER_INSTALLED: "1", FN_EXPLORER_INSTALL_ROOT: base,
    FN_EXPLORER_LAUNCHER_PID: String(launcherPid), FN_EXPLORER_LAUNCHER_START_TICKS: launcherStartTicks };
  const arm = createWindowsUpdateHost({ platform: "win32", arch: "x64", explorerPid, env,
    timeoutMs: options.timeoutMs ?? 500, spawnHost: (...parameters) => { invocations.push(parameters); return fake.child; } });
  return { input, helper, receiptPath, helperBytes, invocations, fake, arm, env, state, saveState };
}

test("startet nur den gebundenen Helfer und wartet auf seine genaue Bereitschaftsmeldung", async t => {
  const f = await fixture(t, { response: ['{"state":', '"ready"}\r', '\n'] });
  const waiter = await f.arm(f.input);
  assert.deepEqual(f.invocations, [[f.helper, [], { cwd: path.dirname(f.helper), detached: true, windowsHide: true,
    shell: false, stdio: ["pipe", "pipe", "ignore"] }]]);
  const request = JSON.parse(f.fake.lines[0]);
  assert.deepEqual(request, { launcherPid, launcherStartTicks, explorerPid, packagePath: f.input.candidate.packagePath,
    stagingRoot: f.input.stagingRoot, bytes: f.input.candidate.bytes, sha256: f.input.candidate.sha256,
    expectedInstallationSha256: f.input.args[3], releaseSequence: 11, openAfterInstall: true });
  assert.equal(f.fake.lines.length, 1);
  await waiter.commit();
  assert.deepEqual(f.fake.lines.slice(1), ["commit\n"]);
  assert.deepEqual(f.fake.refsReleased, ["stdin", "stdout", "child"]);
  assert.equal(f.fake.child.stdin.writableEnded, false);
  await assert.rejects(waiter.commit(), /nicht eindeutig/);
  await assert.rejects(f.arm(f.input), /bereits offen/);
  await waiter.cancel();
  assert.deepEqual(f.fake.lines.slice(1), ["commit\n", "cancel\n"]);
  assert.equal(f.fake.child.stdin.writableEnded, true);
});

test("Abbruch bleibt auch ohne Commit möglich und wartet auf das Ende desselben Helfers", async t => {
  const f = await fixture(t, { stopOnCancel: false });
  f.input.args.pop();
  const waiter = await f.arm(f.input);
  assert.equal(JSON.parse(f.fake.lines[0]).openAfterInstall, false);
  let returned = false;
  const cancelled = waiter.cancel().then(() => { returned = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(returned, false);
  assert.deepEqual(f.fake.lines.slice(1), ["cancel\n"]);
  await assert.rejects(f.arm(f.input), /bereits offen/);
  f.fake.child.emit("exit", 0);
  await cancelled;
  assert.equal(returned, true);
  await waiter.cancel();
  assert.equal(f.fake.lines.length, 2);
});

test("widersprüchliche Installationsdaten oder Startparameter werden vor jedem Prozessstart gestoppt", async t => {
  for (const [name, change, message] of [
    ["receipt-bytes", async f => writeFile(f.receiptPath, "verändert"), /Installationsnachweis hat sich/],
    ["helper-bytes", async f => writeFile(f.helper, Buffer.alloc(f.helperBytes.length, 42)), /Helfer stimmt nicht/],
    ["helper-absent", async f => { f.state.files = []; await f.saveState(); }, /Helfer fehlt/],
    ["helper-duplicate", async f => { f.state.files.push({ ...f.state.files[0] }); await f.saveState(); }, /Helfer fehlt/],
    ["preview", async f => { f.state.preview = true; await f.saveState(); }, /reguläre registrierte Installation/],
    ["extra-argument", f => f.input.args.push("--anything"), /Zielinstallation/],
    ["other-release", f => { f.input.args[5] = "12"; }, /Zielinstallation/],
    ["same-pid", f => { f.env.FN_EXPLORER_LAUNCHER_PID = String(explorerPid); }, /nicht eindeutig gebunden/],
    ["malformed-ticks", f => { f.env.FN_EXPLORER_LAUNCHER_START_TICKS = "9999999999999999999"; }, /nicht eindeutig gebunden/],
    ["package-hash", f => { f.input.candidate.sha256 = "0".repeat(64); }, /nicht zur bestätigten Ausgabe/],
    ["outside-stage", f => { f.input.candidate.packagePath = f.helper; }, /nicht zur bestätigten Ausgabe/],
  ]) await t.test(name, async sub => {
    const f = await fixture(sub); await change(f);
    await assert.rejects(f.arm(f.input), message);
    assert.equal(f.invocations.length, 0);
  });
});

test("unerwartete Ausgaben oder ein Zeitablauf lösen weder Commit noch Wiederholung aus", async t => {
  for (const [name, response] of [
    ["two-ready-lines", '{"state":"ready"}\n{"state":"ready"}\n'],
    ["wrong-state", '{"state":"launched"}\n'],
    ["unexpected-fragment", '{"state":"ready"}\n{'],
    ["oversize", "0".repeat(129)],
    ["timeout", null],
  ]) await t.test(name, async sub => {
    const f = await fixture(sub, { response, timeoutMs: 40 });
    await assert.rejects(f.arm(f.input), /nicht eindeutig/);
    assert.equal(f.fake.child.stdin.destroyed, true);
    assert.equal(f.fake.lines.length, 1);
    await assert.rejects(f.arm(f.input), /bereits offen/);
    assert.equal(f.invocations.length, 1);
    f.fake.child.emit("exit", 0);
  });
});

test("Tod des Helfers nach Bereitschaft unterbindet ein nachlaufendes Commit", async t => {
  const f = await fixture(t), waiter = await f.arm(f.input);
  f.fake.child.emit("exit", 8);
  await assert.rejects(waiter.commit(), /nicht eindeutig/);
  assert.equal(f.fake.lines.length, 1);
  await waiter.cancel();
});

test("erst eine native Bestätigung gibt den Explorer zum Beenden frei", async t => {
  const f = await fixture(t, { acknowledgeCommit: false, timeoutMs: 40 }), waiter = await f.arm(f.input);
  await assert.rejects(waiter.commit(), /nicht eindeutig/);
  assert.deepEqual(f.fake.refsReleased, []);
  assert.equal(f.fake.child.stdin.writableEnded, false);
  await waiter.cancel();
  assert.deepEqual(f.fake.lines.slice(1), ["commit\n", "cancel\n"]);
});

test("unbestätigter Abbruch nach Commit schließt den Kanal nicht als normalen Explorer-Ausstieg", async t => {
  const f = await fixture(t), waiter = await f.arm(f.input);
  await waiter.commit();
  f.fake.child.stdin.write = (_value, callback) => callback(new Error("fixture pipe failure"));
  await assert.rejects(waiter.cancel(), /nicht eindeutig/);
  assert.equal(f.fake.child.stdin.writableEnded, false);
  await assert.rejects(f.arm(f.input), /bereits offen/);
  f.fake.child.emit("exit", 8);
});
