import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { assertNoTempLinks } from "../temp-session.mjs";

const HOST = "program/ArtenExplorerUpdateHost.exe";
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;
const MAX_HOST_BYTES = 16 * 1024 * 1024;
const MAX_SETUP_BYTES = 4 * 1024 ** 3;
const MAX_PID = 0x7fffffff;
const MAX_TICKS = 3155378975999999999n;
const readyLine = '{"state":"ready"}';
const committedLine = '{"state":"committed"}';
const launchedLine = '{"state":"launched"}';
const transitionError = () => new Error("Die Windows-Setup-Übergabe konnte nicht eindeutig bestätigt werden.");

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function ordinaryPath(value) {
  return typeof value === "string" && path.isAbsolute(value) && value === path.resolve(value)
    && value !== path.parse(value).root && !value.includes("\0")
    && (process.platform !== "win32" || /^[a-z]:\\/i.test(value)
      && value.slice(3).split("\\").every(part => part.length > 0 && !/[\u0000-\u001f:<>"|?*]|[. ]$/.test(part)));
}

function samePath(a, b) {
  return typeof a === "string" && typeof b === "string"
    && (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
}

function pid(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_PID;
}

function requestFromHandoff(input, env, explorerPid) {
  const { candidate, release, stagingRoot, args } = input ?? {};
  const base = env.FN_EXPLORER_INSTALL_ROOT;
  const pidText = env.FN_EXPLORER_LAUNCHER_PID, launcherStartTicks = env.FN_EXPLORER_LAUNCHER_START_TICKS;
  const launcherPid = Number(pidText);
  requireCondition(env.FN_EXPLORER_INSTALLED === "1" && ordinaryPath(base) && typeof pidText === "string"
    && /^[1-9][0-9]{0,9}$/.test(pidText) && pid(launcherPid) && pid(explorerPid) && launcherPid !== explorerPid
    && typeof launcherStartTicks === "string" && /^[1-9][0-9]{0,18}$/.test(launcherStartTicks)
    && BigInt(launcherStartTicks) <= MAX_TICKS, "Der bisherige installierte Arten-Explorer ist für die Setup-Übergabe nicht eindeutig gebunden.");
  requireCondition(Array.isArray(args) && [6, 7].includes(args.length) && args[0] === "--update-existing"
    && args[1] === base && args[2] === "--expected-installation-sha256" && typeof args[3] === "string" && SHA256.test(args[3])
    && args[4] === "--expected-release-sequence" && args[5] === String(candidate?.sequence)
    && (args.length === 6 || args[6] === "--open-explorer"), "Die vorbereitete Zielinstallation für das Windows-Setup ist ungültig.");
  const packagePath = candidate?.packagePath;
  const validStage = ordinaryPath(stagingRoot) && ordinaryPath(packagePath);
  const relative = validStage ? path.relative(stagingRoot, packagePath) : "";
  requireCondition(Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative)
    && path.extname(packagePath).toLowerCase() === ".exe" && release?.productId === "FN.ArtenExplorer"
    && release.platform === "win32-x64" && release.channel === "stable"
    && Number.isSafeInteger(candidate.sequence) && candidate.sequence > 0 && candidate.sequence === release.sequence
    && Number.isSafeInteger(candidate.bytes) && candidate.bytes > 0 && candidate.bytes <= MAX_SETUP_BYTES
    && candidate.bytes === release.package?.bytes && typeof candidate.sha256 === "string" && SHA256.test(candidate.sha256)
    && candidate.sha256 === release.package?.sha256, "Das bereitgestellte Windows-Paket passt nicht zur bestätigten Ausgabe.");
  return { base, request: { launcherPid, launcherStartTicks, explorerPid, stagingRoot, packagePath,
    bytes: candidate.bytes, sha256: candidate.sha256, expectedInstallationSha256: args[3],
    releaseSequence: candidate.sequence, openAfterInstall: args.length === 7 } };
}

function sameFile(a, b) {
  return a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino
    && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function localFile(base, filename) {
  await assertNoTempLinks(base, filename);
  requireCondition(samePath(filename, await realpath(filename)), "Die Windows-Setup-Übergabe verwendet eine umgeleitete Datei.");
  return lstat(filename, { bigint: true });
}

async function readBoundFile(base, filename, maximumBytes, expectedBytes) {
  const before = await localFile(base, filename);
  const changed = "Eine gebundene Datei hat sich vor der Windows-Setup-Übergabe verändert.";
  requireCondition(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= BigInt(maximumBytes)
    && (expectedBytes === undefined || before.size === BigInt(expectedBytes)), changed);
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    requireCondition(sameFile(before, await handle.stat({ bigint: true })), changed);
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    requireCondition(offset === Number(before.size) && sameFile(before, await handle.stat({ bigint: true })), changed);
    const bytes = buffer.subarray(0, offset);
    return { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), identity: before };
  } finally { await handle.close(); }
}

async function approvedHost(base, expectedReceipt) {
  const receiptPath = path.join(base, "installation.json");
  const receipt = await readBoundFile(base, receiptPath, MAX_RECEIPT_BYTES);
  requireCondition(receipt.sha256 === expectedReceipt, "Der Installationsnachweis hat sich vor der Windows-Setup-Übergabe geändert.");
  let state;
  try { state = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(receipt.bytes)); }
  catch { throw new Error("Der Nachweis der installierten Windows-Anwendung ist ungültig."); }
  requireCondition(state?.schemaVersion === 1 && state.productId === "FN.ArtenExplorer" && state.status === "installed"
    && state.nativeRegistration === "registered-current-user" && state.preview === false && samePath(base, state.base)
    && Array.isArray(state.files), "Die Windows-Setup-Übergabe erfordert eine reguläre registrierte Installation.");
  const matches = state.files.filter(entry => typeof entry?.path === "string" && entry.path.toLowerCase() === HOST.toLowerCase());
  const [expected] = matches;
  requireCondition(matches.length === 1 && expected.path === HOST && expected.kind === "program"
    && Number.isSafeInteger(expected.bytes) && expected.bytes > 0 && expected.bytes <= MAX_HOST_BYTES
    && typeof expected.sha256 === "string" && SHA256.test(expected.sha256), "Der Windows-Setup-Helfer fehlt im Installationsnachweis.");
  const filename = path.join(base, HOST);
  const host = await readBoundFile(base, filename, MAX_HOST_BYTES, expected.bytes);
  const [currentReceipt, currentHost] = await Promise.all([localFile(base, receiptPath), localFile(base, filename)]);
  requireCondition(host.sha256 === expected.sha256 && sameFile(host.identity, currentHost) && sameFile(receipt.identity, currentReceipt),
    "Der Windows-Setup-Helfer stimmt nicht mit dem Installationsnachweis überein.");
  return filename;
}

function within(promise, timeoutMs) {
  let timeout;
  return Promise.race([promise, new Promise((_, reject) => { timeout = setTimeout(() => reject(transitionError()), timeoutMs); })])
    .finally(() => clearTimeout(timeout));
}

function observeHost(child, timeoutMs, release) {
  const ready = Promise.withResolvers(), exited = Promise.withResolvers();
  let text = "", outputBytes = 0, readySeen = false, commitSent = false, commitSeen = false, launchedSeen = false;
  let hostExited = false, failure, cancellation, acceptedCommit;
  function fail() {
    failure ??= transitionError();
    ready.reject(failure);
    acceptedCommit?.reject(failure);
  }
  function closed() {
    hostExited = true;
    fail();
    exited.resolve();
    release();
  }
  child.once("exit", closed);
  child.once("close", closed);
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stdout.on("data", chunk => {
    if (failure) return;
    outputBytes += chunk.length;
    if (outputBytes > 128) return fail();
    text += chunk.toString("utf8");
    let end = text.indexOf("\n");
    while (end !== -1) {
      const line = text.slice(0, end).replace(/\r$/, "");
      text = text.slice(end + 1);
      if (!readySeen && line === readyLine) {
        readySeen = true;
        ready.resolve();
      } else if (commitSent && !commitSeen && line === committedLine) {
        commitSeen = true;
        acceptedCommit.resolve();
      } else if (commitSeen && !launchedSeen && line === launchedLine) launchedSeen = true;
      else return fail();
      end = text.indexOf("\n");
    }
    if (readySeen && !commitSent && text.length) fail();
  });

  function write(line) {
    return within(new Promise((resolve, reject) => child.stdin.write(line + "\n", error => error ? reject(transitionError()) : resolve())), timeoutMs);
  }
  function detach() {
    child.stdin.unref?.();
    child.stdout.unref?.();
    child.unref();
  }
  return {
    async prepare(payload) {
      try {
        await within(Promise.all([write(JSON.stringify(payload)), ready.promise]), timeoutMs);
        if (failure) throw failure;
      } catch (error) {
        // Before commit the native helper treats EOF as cancellation. Keep the
        // transport occupied until this exact process has actually ended.
        child.stdin.destroy();
        detach();
        throw error;
      }
    },
    async commit() {
      if (failure || commitSent || cancellation || !readySeen) throw transitionError();
      commitSent = true;
      acceptedCommit = Promise.withResolvers();
      await within(Promise.all([write("commit"), acceptedCommit.promise]), timeoutMs);
      if (failure || cancellation) throw transitionError();
      // Keep stdin writable for recovery even though setup no longer keeps
      // the Electron event loop alive. A regular exit supplies EOF.
      detach();
    },
    cancel() {
      cancellation ??= (async () => {
        if (hostExited) return;
        try { await write("cancel"); }
        catch (error) {
          if (hostExited) return;
          // A committed waiter interprets EOF as normal Explorer exit. Only
          // close the channel after a cancel has actually been sent.
          if (!commitSent) child.stdin.destroy();
          throw error;
        }
        child.stdin.end();
        await within(exited.promise, timeoutMs);
      })();
      return cancellation;
    },
  };
}

/** Start only the bound native waiter. The waiter owns final package verification and waits for Explorer exit. */
export function createWindowsUpdateHost({ env = process.env, platform = process.platform, arch = process.arch,
  explorerPid = process.pid, spawnHost = spawn, timeoutMs = 15000 } = {}) {
  requireCondition(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000, "Die Prüffrist für den Windows-Setup-Helfer ist ungültig.");
  let active = null;
  return async function armSetupAfterExit(input) {
    requireCondition(platform === "win32" && arch === "x64", "Die Setup-Übergabe ist für den installierten Windows-x64-Explorer vorgesehen.");
    requireCondition(!active, "Eine Windows-Setup-Übergabe ist bereits offen.");
    const reservation = {};
    active = reservation;
    const release = () => { if (active === reservation) active = null; };
    let observer;
    try {
      const { base, request } = requestFromHandoff(input, env, explorerPid);
      const filename = await approvedHost(base, request.expectedInstallationSha256);
      const child = spawnHost(filename, [], { cwd: path.dirname(filename), detached: true, windowsHide: true,
        shell: false, stdio: ["pipe", "pipe", "ignore"] });
      observer = observeHost(child, timeoutMs, release);
      await observer.prepare(request);
      return Object.freeze({ commit: observer.commit, cancel: observer.cancel });
    } catch (error) {
      if (!observer) release();
      throw error;
    }
  };
}
