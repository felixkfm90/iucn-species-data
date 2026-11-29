import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertTestTempPath, tmpdir } from "../scripts/test-temp.mjs";

const source = new URL("./Setup.cs", import.meta.url);
const gateSource = new URL("./InstallationGate.cs", import.meta.url);
const compiler = path.join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const integration = new URL("./windows-integration.ps1", import.meta.url);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("gebundenes Setup startet nach sichtbarem Öffnen, manuelles Setup wartet auf den Klick", async () => {
  const setup = await fs.readFile(source, "utf8");
  const handler = setup.indexOf("Func<Task> install = async");
  assert.ok(handler > 0);
  assert.match(setup.slice(0, handler), /CheckExistingInstallation\(updateTarget, expectedInstallationSha256\)/);
  assert.match(setup.slice(0, handler), /bool updating = registeredPath != null/);
  assert.match(setup.slice(0, handler), /ReadOnly = updating/);
  assert.match(setup.slice(0, handler), /FolderBrowserDialog/);
  assert.match(setup.slice(0, handler), /Visible = !updating/);
  assert.match(setup.slice(0, handler), /updating \? "Aktualisieren" : "Installieren"/);
  assert.doesNotMatch(setup.slice(0, handler), /\.PerformClick\(/);
  const worker = setup.slice(handler);
  assert.match(worker, /basis = registeredPath \?\? LocalSetupPath\(pathBox\.Text\)/);
  assert.match(worker, /if \(updateTarget != null\) CheckExistingInstallation\(basis, expectedInstallationSha256\);\s*Extract\(stage, extracted\)/);
  assert.match(worker, /engineOptions\.Add\("expectedInstallationSha256", expectedInstallationSha256\)[\s\S]*engineOptions\.Add\("expectedReleaseSequence", expectedReleaseSequence\)[\s\S]*Run\(node,/);
  assert.match(worker, /using \(var lease = new Mutex/);
  assert.match(worker, /lightroomRequested \? " -LightroomPlugin"/);
  assert.match(worker, /bool openRequested = updateTarget != null \? openAfterUpdate : openExplorer\.Checked/);
  assert.match(worker, /button\.Click \+= async \(sender, evt\) => await install\(\);/);
  assert.match(worker, /if \(updateTarget != null\) form\.Shown \+= async \(sender, evt\) => await install\(\);/);
});

test("Lightroom-Option erstellt genau eine verwaltete Modulverknüpfung und bewahrt fremde Module", { skip: process.platform !== "win32" }, async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "lightroom-modules-"));
  t.after(() => fs.rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  const script = path.join(root, "verify-module.ps1");
  await fs.writeFile(script, "\uFEFF" + `param($Integration, $Root)
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseInput((Get-Content -LiteralPath $Integration -Raw -Encoding UTF8), [ref]$tokens, [ref]$errors)
if ($errors) { throw ($errors | Out-String) }
foreach ($definition in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
  . ([scriptblock]::Create($definition.Extent.Text))
}
$base = Join-Path $Root 'Niko und Jörg'
$app = Join-Path $Root 'AppData'
$source = Join-Path $base 'workspace\\lightroom-plugin\\FNWildlifeTaxonomy.lrplugin'
$folder = Join-Path $app 'Adobe\\Lightroom\\Modules'
$target = Join-Path $folder 'FNWildlifeTaxonomy.lrplugin'
[void][IO.Directory]::CreateDirectory($source)
$sourceInfo = Join-Path $source 'Info.lua'
[IO.File]::WriteAllText($sourceInfo, 'original')
Invoke-LightroomIntegration 'Preflight' $base $app
if (Test-Path -LiteralPath $folder) { throw 'Preflight wrote to Adobe.' }
Invoke-LightroomIntegration 'Install' $base $app
Invoke-LightroomIntegration 'Install' $base $app
$module = Get-Item -LiteralPath $target -Force
if ($module.LinkType -ne 'Junction' -or @($module.Target)[0] -ne $source) { throw 'Wrong module registration.' }
$marker = Get-Content -LiteralPath (Join-Path $target '.fn-explorer-workspace.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($marker.workspaceRoot -ne (Join-Path $base 'workspace')) { throw 'Wrong workspace binding.' }
[IO.File]::WriteAllText($sourceInfo, 'updated')
if ([IO.File]::ReadAllText((Join-Path $target 'Info.lua')) -ne 'updated') { throw 'Setup update not visible to Lightroom.' }
Invoke-LightroomIntegration 'Remove' $base $app
if ((Test-Path -LiteralPath $target) -or [IO.File]::ReadAllText($sourceInfo) -ne 'updated') { throw 'Removal affected bundled files.' }
[void][IO.Directory]::CreateDirectory($target)
$foreignFile = Join-Path $target 'Info.lua'
[IO.File]::WriteAllText($foreignFile, 'foreign')
$blocked = $false
try { Invoke-LightroomIntegration 'Preflight' $base $app } catch { $blocked = $true }
Invoke-LightroomIntegration 'Remove' $base $app
if (!$blocked -or [IO.File]::ReadAllText($foreignFile) -ne 'foreign') { throw 'Foreign module overwritten.' }
Write-Output 'module-integration-ok'
`);
  const powershell = path.join(process.env.WINDIR ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const literal = value => "'" + value.replaceAll("'", "''") + "'";
  const command = `& { ${await fs.readFile(script, "utf8").then(value => value.slice(1))} } ${literal(fileURLToPath(integration))} ${literal(root)}`;
  assert.equal(execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", command],
    { windowsHide: true, encoding: "utf8" }).trim(), "module-integration-ok");
});

test("Windows-Setup prüft die echten Startargumente und den gebundenen Installationsnachweis", { skip: process.platform !== "win32" }, async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "setup-target-"));
  t.after(() => fs.rm(assertTestTempPath(root), { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  const checker = path.join(root, "SetupModeProbe.cs"), exe = path.join(root, "SetupModeProbe.exe");
  const sourceFiles = path.join(root, "zip-input"), payload = path.join(root, "payload.zip");
  await fs.mkdir(sourceFiles);
  const sample = Buffer.alloc(384 * 1024, 42);
  await fs.writeFile(path.join(sourceFiles, "sample.bin"), sample);
  await fs.writeFile(path.join(sourceFiles, "small.txt"), "fixture");
  const literal = value => "'" + value.replaceAll("'", "''") + "'";
  const powershell = path.join(process.env.WINDIR ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory(${literal(sourceFiles)}, ${literal(payload)})`],
  { windowsHide: true });
  await fs.writeFile(checker, [
    "using System;",
    "using System.Collections.Generic;",
    "using System.Reflection;",
    "static class SetupModeProbe {",
    "    sealed class ExtractionProgress : IProgress<int> {",
    "        public readonly List<int> Values = new List<int>();",
    "        public void Report(int value) { Values.Add(value); }",
    "    }",
    "    static int Main(string[] args) {",
    "        try {",
    '            if (args.Length == 2 && args[0] == "--probe-extract") {',
    "                var progress = new ExtractionProgress();",
    '                typeof(Setup).GetMethod("Extract", BindingFlags.NonPublic | BindingFlags.Static).Invoke(null, new object[] { args[1], progress });',
    '                Console.WriteLine(String.Join(",", progress.Values));',
    "                return 0;",
    "            }",
    '            if (args.Length == 3 && args[0] == "--probe-reopen") {',
    '                Console.WriteLine(Setup.OpenInstalledExplorer(args[1], args[2]).GetAwaiter().GetResult() ? "ready" : "not-ready");',
    "                return 0;",
    "            }",
    "            string expectedHash;",
    "            long expectedSequence;",
    "            bool open;",
    "            string basis = Setup.ParseUpdateTarget(args, out expectedHash, out expectedSequence, out open);",
    '            if (basis == null) { Console.WriteLine("manual"); return 0; }',
    "            Setup.CheckExistingInstallation(basis, expectedHash);",
    '            Console.WriteLine((open ? "reopen" : "update") + ":" + expectedSequence);',
    "            return 0;",
    "        } catch (Exception error) { Console.Error.WriteLine(error.GetType().Name); return 2; }",
    "    }",
    "}",
  ].join("\n"));
  execFileSync(compiler, ["/nologo", "/target:exe", "/platform:x64", "/codepage:65001", "/main:SetupModeProbe",
    "/reference:System.IO.Compression.dll", "/reference:System.IO.Compression.FileSystem.dll", "/reference:System.Web.Extensions.dll",
    "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll", "/resource:" + payload + ",payload.zip",
    "/out:" + exe, fileURLToPath(source), fileURLToPath(gateSource), checker], { windowsHide: true });
  const run = (...args) => spawnSync(exe, args, { encoding: "utf8", windowsHide: true });
  const extracted = path.join(root, "extracted"), extraction = run("--probe-extract", extracted);
  assert.equal(extraction.status, 0, extraction.stderr);
  const percentages = extraction.stdout.trim().split(",").map(Number);
  assert.equal(percentages[0], 0);
  assert.equal(percentages.at(-1), 100);
  assert.ok(percentages.length > 2 && percentages.slice(1).every((value, index) => value > percentages[index]));
  assert.deepEqual(await fs.readFile(path.join(extracted, "sample.bin")), sample);
  const base = path.join(root, "Nikos Explorer ü");
  const launcher = path.join(base, "program", "Arten-Explorer.exe"), receipt = path.join(base, "installation.json");
  const launcherBytes = Buffer.from("Synthetic launcher for receipt verification.");
  const state = { schemaVersion: 1, productId: "FN.ArtenExplorer", base, status: "installed", nativeRegistration: "registered-current-user",
    files: [{ kind: "program", path: "program/Arten-Explorer.exe", sha256: digest(launcherBytes) }] };
  const writeReceipt = async (value) => {
    const bytes = Buffer.from(JSON.stringify(value));
    await fs.writeFile(receipt, bytes);
    return digest(bytes);
  };
  const updateArgs = (target, hash, sequence = "5") => ["--update-existing", target,
    "--expected-installation-sha256", hash, "--expected-release-sequence", sequence];
  const expectRejected = (...args) => { const result = run(...args); assert.equal(result.status, 2, result.error?.message ?? result.stderr); };
  assert.equal(run().stdout.trim(), "manual");
  expectRejected("--update-existing", base);
  expectRejected(...updateArgs("D:relative", "a".repeat(64)));
  expectRejected(...updateArgs("\\\\server\\share", "a".repeat(64)));
  expectRejected(...updateArgs(base + "\\..\\other", "a".repeat(64)));
  expectRejected(...updateArgs(base + ":stream", "a".repeat(64)));
  expectRejected(...updateArgs(base, "A".repeat(64)));
  expectRejected(...updateArgs(base, "a".repeat(64)));

  await fs.mkdir(path.dirname(launcher), { recursive: true });
  await fs.writeFile(launcher, launcherBytes);
  const originalHash = await writeReceipt(state);
  const accepted = run(...updateArgs(base, originalHash));
  assert.equal(accepted.status, 0, accepted.error?.message ?? accepted.stderr);
  assert.equal(accepted.stdout.trim(), "update:5");
  assert.equal(run(...updateArgs(base, originalHash), "--open-explorer").stdout.trim(), "reopen:5");
  for (const invalid of ["0", "005", "1.5", "9007199254740992"]) expectRejected(...updateArgs(base, originalHash, invalid));
  expectRejected(...updateArgs(base, originalHash), "--install-anyway");

  const changedHash = await writeReceipt({ ...state, changedAt: "new receipt" });
  assert.notEqual(changedHash, originalHash);
  expectRejected(...updateArgs(base, originalHash));
  expectRejected(...updateArgs(base, await writeReceipt({ ...state, base: path.join(root, "anderer Ordner") })));
  expectRejected(...updateArgs(base, await writeReceipt({ ...state, nativeRegistration: "pending-setup-host" })));
  expectRejected(...updateArgs(base, await writeReceipt({ ...state, status: "uninstalled-data-retained" })));
  expectRejected(...updateArgs(base, await writeReceipt({ ...state, files: [...state.files, ...state.files] })));
  await writeReceipt(state);
  await fs.writeFile(launcher, "Changed launcher");
  expectRejected(...updateArgs(base, originalHash));

  const launcherProbe = path.join(root, "LaunchProbe.cs");
  await fs.writeFile(launcherProbe, `using System;
using System.IO;
using System.Threading;
static class LaunchProbe {
    static void Main() {
        string ready = Environment.GetEnvironmentVariable("FN_EXPLORER_SETUP_READY");
        if (Path.GetFileName(Path.GetDirectoryName(ready)) != "confirmed") return;
        File.WriteAllText(ready, "");
        Thread.Sleep(350);
    }
}`);
  await fs.mkdir(path.join(base, "workspace"));
  execFileSync(compiler, ["/nologo", "/target:winexe", "/platform:x64", "/out:" + launcher, launcherProbe], { windowsHide: true });
  const confirmed = path.join(root, "confirmed"), failed = path.join(root, "failed");
  await Promise.all([fs.mkdir(confirmed), fs.mkdir(failed)]);
  assert.equal(run("--probe-reopen", base, confirmed).stdout.trim(), "ready");
  assert.equal(run("--probe-reopen", base, failed).stdout.trim(), "not-ready");
});
