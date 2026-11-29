import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { assertTestTempPath, tmpdir } from "../scripts/test-temp.mjs";
import { verifyStagedWindowsUpdatePackage, verifyWindowsUpdateManifest } from "../species-explorer/desktop/windows-update-candidate.mjs";
import { createWindowsUpdateHost } from "../species-explorer/desktop/windows-update-host.mjs";

const source = new URL("./WindowsUpdateHost.cs", import.meta.url);
const compiler = path.join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const digest = value => createHash("sha256").update(value).digest("hex");
const ready = '{"state":"ready"}', committed = '{"state":"committed"}', launched = '{"state":"launched"}';

test("der Windows-Updatehost bezieht die Setup-Argumente ausschließlich aus der bestehenden Installation", async () => {
  const host = await fs.readFile(source, "utf8");
  assert.match(host, /QueryFullProcessImageName[\s\S]*GetProcessTimes[\s\S]*Process\.Start\(start\)/);
  assert.match(host, /if \(command != "commit"\)[\s\S]*WaitForExplorer\(explorer, launcher, control\)/);
  assert.match(host, /OpenOrdinary\(path, false\)[\s\S]*Fingerprint\(package\)[\s\S]*Process\.Start\(start\)/);
  assert.match(host, /Exited\(explorer\) && Exited\(launcher\)/);
  assert.match(host, /Text = "Arten-Explorer schließen"/);
  assert.match(host, /Falls das Fenster „Arten-Explorer“ noch offen ist, schließe es bitte/);
  assert.match(host, /clock\.ElapsedMilliseconds >= ExitTimeoutMs[\s\S]*DialogResult\.Cancel/);
  assert.doesNotMatch(host, /UseShellExecute\s*=\s*true|\.Kill\(/);
});

function observe(child, children) {
  const lines = createInterface({ input: child.stdout }), output = [], errors = [];
  lines.on("line", line => output.push(line));
  child.stderr?.on("data", data => errors.push(data));
  child.stdin.on("error", () => {});
  const finished = once(child, "close").then(([code]) => ({ code, output, stderr: Buffer.concat(errors).toString("utf8") }));
  finished.catch(() => {});
  const instance = { child, output, finished, async firstLine() {
    if (output.length) return output[0];
    return Promise.race([
      once(lines, "line").then(([line]) => line),
      finished.then(({ code, stderr }) => { throw new Error(`Native Fixture exited before ready (${code}): ${stderr}`); }),
    ]);
  } };
  children.push(instance);
  return instance;
}

function run(filename, children) {
  return observe(spawn(filename, [], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }), children);
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), "windows-update-host-")), children = [];
  t.after(async () => {
    for (const instance of children) instance.child.stdin.end();
    await Promise.allSettled(children.map(instance => instance.finished));
    await fs.rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  });
  const base = path.join(root, "Nikos Explorer ü"), stage = path.join(root, "Setup Ablage");
  const nativeHost = path.join(base, "program", "ArtenExplorerUpdateHost.exe"), launcher = path.join(base, "program", "Arten-Explorer.exe");
  const explorer = path.join(base, "workspace", "node_modules", "electron", "dist", "electron.exe");
  const pkg = path.join(stage, "probe-setup.exe"), receipt = path.join(base, "installation.json"), marker = path.join(stage, "launched.json");
  await Promise.all([fs.mkdir(path.dirname(nativeHost), { recursive: true }), fs.mkdir(path.dirname(explorer), { recursive: true }), fs.mkdir(stage)]);
  const probe = path.join(root, "UpdateProbe.cs");
  await fs.writeFile(probe, `using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
static class UpdateProbe {
    static void Main(string[] args) {
        if (Path.GetFileName(Process.GetCurrentProcess().MainModule.FileName) == "probe-setup.exe") {
            string target = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "launched.json");
            File.WriteAllText(target, new JavaScriptSerializer().Serialize(args), new UTF8Encoding(false));
            return;
        }
        Console.WriteLine(Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture));
        Console.Out.Flush();
        Console.ReadLine();
    }
}`);
  const compile = (output, input) => execFileSync(compiler, ["/nologo", "/target:exe", "/platform:x64", "/codepage:65001",
    "/reference:System.Web.Extensions.dll", "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll",
    `/out:${output}`, input], { windowsHide: true });
  const packagedHost = process.env.ARTEN_EXPLORER_TEST_PACKAGE_HOST;
  if (packagedHost !== undefined) {
    assert.equal(path.isAbsolute(packagedHost), true, "Paketprobe benötigt den absoluten Testpfad.");
    const extracted = assertTestTempPath(packagedHost);
    assert.equal(path.basename(extracted), "ArtenExplorerUpdateHost.exe");
    assert.equal((await fs.lstat(extracted)).isFile(), true);
    await fs.copyFile(extracted, nativeHost);
    assert.deepEqual(await fs.readFile(nativeHost), await fs.readFile(extracted));
    t.diagnostic("Geprüft wird der bytegleiche aus dem Setup entpackte Updatehost.");
  } else compile(nativeHost, fileURLToPath(source));
  compile(pkg, probe);
  await Promise.all([fs.copyFile(pkg, launcher), fs.copyFile(pkg, explorer)]);
  const packageBytes = await fs.readFile(pkg), hostBytes = await fs.readFile(nativeHost);
  const receiptBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, productId: "FN.ArtenExplorer", base, status: "installed",
    nativeRegistration: "registered-current-user", preview: false, files: [{ path: "program/ArtenExplorerUpdateHost.exe", kind: "program",
      bytes: hostBytes.length, sha256: digest(hostBytes) }] }));
  await fs.writeFile(receipt, receiptBytes);
  return { root, base, stage, pkg, marker, receipt, async pair() {
    const first = run(launcher, children), second = run(explorer, children);
    const launcherStartTicks = await first.firstLine();
    await second.firstLine();
    const request = { launcherPid: first.child.pid, launcherStartTicks, explorerPid: second.child.pid, stagingRoot: stage,
      packagePath: pkg, bytes: packageBytes.length, sha256: digest(packageBytes), expectedInstallationSha256: digest(receiptBytes),
      releaseSequence: 2, openAfterInstall: true };
    return { first, second, request, async armDesktop() {
      const key = generateKeyPairSync("ed25519"), origin = "https://example.invalid";
      const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, productId: "FN.ArtenExplorer", platform: "win32-x64", channel: "stable",
        sequence: 2, package: { url: `${origin}/probe-setup.exe`, bytes: request.bytes, sha256: request.sha256 } }));
      const release = verifyWindowsUpdateManifest({ manifestBytes, signature: sign(null, manifestBytes, key.privateKey), publicKey: key.publicKey,
        installedSequence: 1, allowedPackageOrigin: origin });
      const candidate = await verifyStagedWindowsUpdatePackage(release, { stagingRoot: stage, packagePath: pkg });
      const env = { FN_EXPLORER_INSTALLED: "1", FN_EXPLORER_INSTALL_ROOT: base, FN_EXPLORER_LAUNCHER_PID: String(request.launcherPid),
        FN_EXPLORER_LAUNCHER_START_TICKS: request.launcherStartTicks };
      let host;
      const arm = createWindowsUpdateHost({ env, explorerPid: request.explorerPid, timeoutMs: 5000, spawnHost(filename, args, options) {
        host = observe(spawn(filename, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }), children); return host.child;
      } });
      let waiter;
      try {
        waiter = await arm({ candidate, release, stagingRoot: stage, args: ["--update-existing", base, "--expected-installation-sha256",
        request.expectedInstallationSha256, "--expected-release-sequence", String(request.releaseSequence), "--open-explorer"] });
      } catch (error) {
        if (!host) throw error;
        const result = await host.finished;
        throw new Error(`Gebundener Helfer nicht bereit (${result.code}): ${result.stderr}`, { cause: error });
      }
      return { waiter, host };
    }, start(overrides = {}) {
      const host = run(nativeHost, children);
      host.child.stdin.write(`${JSON.stringify({ ...request, ...overrides })}\n`);
      return host;
    } };
  } };
}

async function waitForArguments(filename) {
  for (let attempt = 0; attempt < 80; attempt++) {
    try { return JSON.parse(await fs.readFile(filename, "utf8")); }
    catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
    await delay(25);
  }
  throw new Error("Die harmlose Setup-Fixture hat ihre Startargumente nicht geschrieben.");
}

test("Windows-Update wartet auf beide eigenen Prozesse und startet nur das unveränderte gebundene Paket", {
  skip: process.platform !== "win32", timeout: 20000,
}, async t => {
  const f = await fixture(t), pair = await f.pair();
  const { waiter, host } = await pair.armDesktop();
  assert.deepEqual(host.output, [ready]);
  await assert.rejects(fs.writeFile(f.pkg, "different payload"));
  await assert.rejects(fs.rename(f.stage, path.join(f.root, "verschobene Ablage")));
  await waiter.commit();
  assert.deepEqual(host.output, [ready, committed]);
  host.child.ref(); host.child.stdout.ref?.();
  host.child.stdin.end();
  pair.second.child.stdin.end();
  assert.equal((await pair.second.finished).code, 0);
  await delay(120);
  assert.deepEqual(host.output, [ready, committed]);
  await assert.rejects(fs.stat(f.marker), { code: "ENOENT" });
  pair.first.child.stdin.end();
  const status = await host.finished;
  assert.equal(status.code, 0, status.stderr);
  assert.deepEqual(status.output, [ready, committed, launched]);
  assert.deepEqual(await waitForArguments(f.marker), ["--update-existing", f.base, "--expected-installation-sha256",
    pair.request.expectedInstallationSha256, "--expected-release-sequence", "2", "--open-explorer"]);
});

test("Windows-Update bricht bei falschem Prozess, Paket, Abwahl oder geändertem Ziel ab", {
  skip: process.platform !== "win32", timeout: 20000,
}, async t => {
  const f = await fixture(t), pair = await f.pair();
  for (const overrides of [{ launcherStartTicks: String(BigInt(pair.request.launcherStartTicks) + 1n) },
    { explorerPid: pair.first.child.pid }, { explorerPid: process.pid },
    { packagePath: `${f.pkg}:stream` }, { sha256: "a".repeat(64) }, { releaseSequence: 0 }]) {
    const host = pair.start(overrides); host.child.stdin.end();
    const result = await host.finished;
    assert.equal(result.code, 1);
    assert.deepEqual(result.output, []);
  }
  const deferred = pair.start();
  assert.equal(await deferred.firstLine(), ready);
  deferred.child.stdin.end();
  assert.deepEqual((await deferred.finished).output, [ready]);
  const cancelled = pair.start();
  assert.equal(await cancelled.firstLine(), ready);
  cancelled.child.stdin.end("commit\ncancel\n");
  assert.deepEqual((await cancelled.finished).output, [ready, committed]);
  const partial = pair.start();
  assert.equal(await partial.firstLine(), ready);
  partial.child.stdin.end("commit\ncancel");
  assert.equal((await partial.finished).code, 1);
  assert.deepEqual(partial.output, [ready, committed]);
  const stale = pair.start();
  assert.equal(await stale.firstLine(), ready);
  await fs.writeFile(f.receipt, '{"isolated":"changed"}\n');
  stale.child.stdin.end("commit\n");
  pair.first.child.stdin.end(); pair.second.child.stdin.end();
  const result = await stale.finished;
  assert.equal(result.code, 1);
  assert.deepEqual(result.output, [ready, committed]);
  await assert.rejects(fs.stat(f.marker), { code: "ENOENT" });
});
