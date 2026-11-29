import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { lstatSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertTestTempPath, tmpdir } from "../scripts/test-temp.mjs";

const gateName = ".fn-explorer-installation-gate";
const gateSource = new URL("./InstallationGate.cs", import.meta.url);
const compiler = path.join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

test("gestarteter Explorer und Setup halten dieselbe Windows-Installationssperre über den gesamten Lauf", async () => {
  const [launcher, setup] = await Promise.all([
    fs.readFile(new URL("./Launcher.cs", import.meta.url), "utf8"),
    fs.readFile(new URL("./Setup.cs", import.meta.url), "utf8"),
  ]);
  assert.match(launcher, /using \(InstallationGate\.AcquireForLaunch\(basis\)\)\s*\{\s*return StartInstalledExplorer\(basis, args\);/);
  assert.match(launcher, /FN_EXPLORER_LAUNCHER_PID"\] = launcherPid\.ToString/);
  assert.match(launcher, /FN_EXPLORER_LAUNCHER_START_TICKS"\] = current\.StartTime\.ToUniversalTime\(\)\.Ticks\.ToString/);
  assert.match(launcher, /AssertLegacySetupNotRunning\(basis\);\s*using \(var child = Process\.Start\(info\)\) \{ child\.WaitForExit\(\);/);
  assert.match(setup, /using \(InstallationGate\.AcquireForSetup\(updateTarget, false\)\)[\s\S]*CheckExistingInstallation\(updateTarget, expectedInstallationSha256\);/);
  assert.match(setup, /using \(InstallationGate\.AcquireForSetup\(basis, !updating\)\)[\s\S]*\{ "nativeInstallationGate", true \}[\s\S]*Run\(node,[\s\S]*Run\(powershell, integrationCommand \+ "Install" \+ integrationTarget\);\s*\}\s*\} finally \{ lease\.ReleaseMutex\(\); \}\s*\}\s*\}\);/);
  const release = setup.indexOf("lease.ReleaseMutex();");
  const reopen = setup.indexOf("await OpenInstalledExplorer(basis, stage);");
  assert.ok(release >= 0 && reopen > release, "Das Setup öffnet den Explorer erst nach Freigabe der Installationssperren.");
});

test("Windows-Dateifreigaben erlauben mehrere Explorer und verhindern gleichzeitig jeden Setup-Zugriff", { skip: process.platform !== "win32" }, async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "install-gate-"));
  const active = new Set();
  t.after(async () => {
    await Promise.all([...active].map(async child => {
      child.stdin.end("stop\n"); await child.closed;
    }));
    await fs.rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });

  const checker = path.join(root, "InstallationGateProbe.cs"), exe = path.join(root, "InstallationGateProbe.exe");
  await fs.writeFile(checker, `
using System;
using System.IO;
static class InstallationGateProbe {
    static int Main(string[] args) {
        try {
            string basis = args[1];
            IDisposable lease;
            if (args[0] == "maintenance") {
                lease = File.Open(Path.Combine(basis, InstallationGate.FileName), FileMode.OpenOrCreate, FileAccess.Read, FileShare.None);
            } else if (args[0] == "launch") {
                lease = InstallationGate.AcquireForLaunch(basis);
            } else {
                lease = InstallationGate.AcquireForSetup(basis, args[0] == "fresh");
            }
            Console.WriteLine("held");
            if (args.Length > 2 && args[2] == "hold") Console.ReadLine();
            if (args.Length < 3 || args[2] != "abandon") lease.Dispose();
            GC.KeepAlive(lease);
            return 0;
        } catch (Exception error) { Console.Error.WriteLine(error.Message); return 2; }
    }
}
`);
  execFileSync(compiler, ["/nologo", "/target:exe", "/platform:x64", "/codepage:65001", "/main:InstallationGateProbe",
    "/reference:System.Windows.Forms.dll", "/reference:System.Web.Extensions.dll", "/out:" + exe,
    fileURLToPath(new URL("./Launcher.cs", import.meta.url)), fileURLToPath(gateSource), checker], { windowsHide: true });
  const run = (...args) => spawnSync(exe, args, { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  async function hold(mode, basis) {
    const child = spawn(exe, [mode, basis, "hold"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    child.closed = once(child, "close");
    child.closed.finally(() => active.delete(child)).catch(() => {});
    active.add(child);
    const [buffer] = await Promise.race([once(child.stdout, "data"), child.closed.then(([code]) => {
      throw new Error(`Prüfprozess konnte Sperre nicht öffnen: ${code}`);
    })]);
    assert.equal(buffer.toString().trim(), "held");
    return async () => { child.stdin.end("stop\n"); assert.deepEqual(await child.closed, [0, null]); };
  }
  const basis = path.join(root, "Nikos Testinstallation ü"), other = path.join(root, "anderer Ordner");
  const gate = path.join(basis, gateName);
  const expectStatus = (status, ...args) => {
    const result = run(...args);
    assert.equal(result.status, status, result.error?.message ?? result.stderr);
  };
  expectStatus(2, "setup", basis);
  await assert.rejects(fs.lstat(basis), { code: "ENOENT" });
  expectStatus(0, "fresh", basis, "abandon");
  assert.deepEqual(await fs.readdir(basis), [gateName]);
  assert.equal((await fs.lstat(gate)).size, 0);
  await fs.writeFile(path.join(basis, "installation.json"), "Synthetic installed receipt");

  const first = await hold("launch", basis), second = await hold("launch", basis);
  expectStatus(2, "setup", basis);
  expectStatus(2, "maintenance", basis);
  expectStatus(0, "fresh", other);
  await first();
  expectStatus(2, "setup", basis);
  await second();

  const update = await hold("setup", basis);
  assert.equal(lstatSync(gate).size, 0, "Node needs metadata while the native exclusive lease is active");
  assert.equal((await fs.readdir(basis)).includes(gateName), true);
  expectStatus(2, "launch", basis);
  expectStatus(2, "setup", basis);
  expectStatus(2, "maintenance", basis);
  await update();

  const maintenance = await hold("maintenance", basis);
  expectStatus(2, "launch", basis);
  expectStatus(2, "setup", basis);
  await maintenance();
  expectStatus(0, "launch", basis, "abandon");
  expectStatus(0, "setup", basis);

  await fs.writeFile(gate, "keep this unknown content");
  expectStatus(2, "launch", basis);
  expectStatus(2, "setup", basis);
  assert.equal(await fs.readFile(gate, "utf8"), "keep this unknown content");
  const foreign = path.join(root, "fremder Bestand");
  await fs.mkdir(foreign);
  await fs.writeFile(path.join(foreign, "untouched.txt"), "Preserve");
  expectStatus(2, "fresh", foreign);
  assert.deepEqual(await fs.readdir(foreign), ["untouched.txt"]);
});
