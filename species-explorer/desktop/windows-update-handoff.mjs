import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertNoTempLinks } from "../temp-session.mjs";
import { assertCompletionCloseReady } from "../update-completion/close-guard.mjs";
import { assertVerifiedWindowsUpdateRelease, verifyStagedWindowsUpdatePackage } from "./windows-update-candidate.mjs";
import { isExplorerMainPage } from "./window-activation.mjs";

const unknownWindow = () => new Error("Das eigene Explorer-Fenster ist während der Aktualisierung nicht eindeutig geöffnet. Gespeicherte Entwürfe bleiben erhalten.");
const shortWork = new Set(["local-write", "shared-project", "captions", "page-authoring"]);
const readPresentation = `(() => ({
  uiDrafts: globalThis.SpeciesExplorerCompletionPresentation?.({})?.uiDrafts,
  dialogOpen: Boolean(document.querySelector("dialog[open]"))
}))()`;

async function installedReceipt(installRoot) {
  if (typeof installRoot !== "string" || path.resolve(installRoot) !== installRoot || path.parse(installRoot).root === installRoot
    || process.platform === "win32" && (!/^[a-z]:\\/i.test(installRoot) || installRoot.slice(3).includes(":"))) {
    throw new Error("Eine eindeutig gebundene lokale Windows-Installation ist erforderlich.");
  }
  const filename = path.join(installRoot, "installation.json");
  await assertNoTempLinks(installRoot, filename);
  const actualRoot = await realpath(installRoot);
  const samePath = (left, right) => process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  const file = await lstat(filename);
  if (!samePath(actualRoot, installRoot) || !file.isFile() || file.nlink !== 1 || !file.size || file.size > 8 * 1024 * 1024) {
    throw new Error("Der persönliche Installationsnachweis ist nicht eindeutig lesbar.");
  }
  const bytes = await readFile(filename);
  const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (bytes.length !== file.size || record?.schemaVersion !== 1 || record.productId !== "FN.ArtenExplorer"
    || record.status !== "installed" || record.nativeRegistration !== "registered-current-user" || record.preview !== false
    || typeof record.base !== "string" || !samePath(record.base, installRoot)) {
    throw new Error("Die vorhandene Installation ist für die vorbereitete Aktualisierung nicht eindeutig bestätigt.");
  }
  return createHash("sha256").update(bytes).digest("hex");
}

function holdWindow(window, managed, { getWindow, getManagedServer, timeoutMs }) {
  const contents = window?.webContents;
  let invalidated = false;
  const invalidate = () => { invalidated = true; };
  const events = ["did-start-navigation", "render-process-gone", "destroyed"];
  function assertCurrent() {
    if (invalidated || window !== getWindow()
      || managed !== getManagedServer() || window.isDestroyed() || !window.isVisible() || window.isMinimized()
      || contents !== window.webContents || contents.isDestroyed()
      || !isExplorerMainPage(contents.getURL(), managed?.baseUrl)) throw unknownWindow();
  }
  if (!contents || typeof window?.setEnabled !== "function" || typeof window?.isEnabled !== "function") throw unknownWindow();
  assertCurrent();
  if (!window.isEnabled()) throw unknownWindow();
  for (const event of events) contents.on(event, invalidate);
  try { window.setEnabled(false); }
  catch (error) { for (const event of events) contents.removeListener(event, invalidate); throw error; }
  return {
    assertCurrent,
    async readDrafts() {
      assertCurrent();
      if (window.isEnabled()) throw unknownWindow();
      let timer;
      try {
        const result = await Promise.race([contents.executeJavaScript(readPresentation),
          new Promise((_, reject) => { timer = setTimeout(() => reject(unknownWindow()), timeoutMs); })]);
        assertCurrent();
        if (window.isEnabled() || typeof result?.uiDrafts !== "boolean" || typeof result.dialogOpen !== "boolean") throw unknownWindow();
        return result.uiDrafts || result.dialogOpen;
      } finally { clearTimeout(timer); }
    },
    release() {
      for (const event of events) contents.removeListener(event, invalidate);
      if (!window.isDestroyed()) window.setEnabled(true);
    },
  };
}

/** Native-only transition. The trusted adapter arms an independent setup host before the Explorer exits. */
export function createWindowsUpdateHandoff({ getWindow, getManagedServer, acquireDesktopClose, confirmUpdate,
  armSetupAfterExit, finishExplorerExit, restoreServer, timeoutMs = 5000, busyTimeoutMs = 10000 }) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw new Error("Ungültige Prüffrist des Explorer-Fensters.");
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 10000) throw new Error("Ungültige Wartefrist für laufende Arbeiten.");
  let inProgress = false;
  async function perform({ release, installRoot, expectedInstallationSha256, signal, preparePackage, onClosing = () => {} }) {
    assertVerifiedWindowsUpdateRelease(release);
    signal?.throwIfAborted();
    const window = getWindow(), managed = getManagedServer();
    const installationSha256 = await installedReceipt(installRoot);
    if (expectedInstallationSha256 !== undefined && installationSha256 !== expectedInstallationSha256) {
      throw new Error("Die Installation hat sich seit der Updateprüfung geändert.");
    }
    signal?.throwIfAborted();
    const choice = await confirmUpdate({ sequence: release.sequence, version: release.version, downloadBytes: release.package.bytes }, signal);
    if (choice?.action === "later") return { status: "deferred" };
    const openAfterInstall = choice?.openAfterInstall;
    if (choice?.action !== "install" || typeof openAfterInstall !== "boolean") throw new Error("Das Windows-Update wurde nicht bestätigt.");

    signal?.throwIfAborted();
    const { stagingRoot, packagePath } = await preparePackage();
    const candidate = await verifyStagedWindowsUpdatePackage(release, { stagingRoot, packagePath });
    signal?.throwIfAborted();

    const releaseDesktopClose = acquireDesktopClose();
    let ui, releaseMutations, closeStarted = false, scheduled;
    try {
      ui = holdWindow(window, managed, { getWindow, getManagedServer, timeoutMs });
      releaseMutations = await managed.server.quiesceForCompletion();
      const deviceId = "windows-program-update";
      const deadline = performance.now() + busyTimeoutMs;
      for (;;) {
        signal?.throwIfAborted();
        const [work, uiDrafts] = await Promise.all([
          managed.server.readLocalWorkState({ forProgramUpdate: true }), ui.readDrafts(),
        ]);
        try {
          assertCompletionCloseReady({ ...work, uiDrafts, deviceId }, deviceId,
            { requireVisibleCountdown: false, allowPersistedChanges: true });
          break;
        } catch (error) {
          if (error.code !== "UPDATE_COMPLETION_BUSY") throw error;
          const remaining = deadline - performance.now();
          if (remaining <= 0 || !shortWork.has(work.updateBlocker)) {
            throw Object.assign(error, { updateBlocker: work.updateBlocker });
          }
          await delay(Math.min(250, remaining), undefined, { signal });
        }
      }
      const finalInstallationSha256 = await installedReceipt(installRoot);
      if (finalInstallationSha256 !== installationSha256) throw new Error("Die Installation hat sich seit der Updateprüfung geändert.");
      ui.assertCurrent();
      signal?.throwIfAborted();
      onClosing();
      closeStarted = true;
      await managed.server.close();
      signal?.throwIfAborted();
      const args = ["--update-existing", installRoot, "--expected-installation-sha256", installationSha256,
        "--expected-release-sequence", String(candidate.sequence)];
      if (openAfterInstall) args.push("--open-explorer");
      // The adapter rechecks the exact package at launch, waits for the old launcher
      // to release its owned run record and can cancel while this process is alive.
      scheduled = await armSetupAfterExit({ candidate, release, stagingRoot, args: Object.freeze(args) });
      if (typeof scheduled?.commit !== "function" || typeof scheduled?.cancel !== "function") {
        throw new Error("Die vorbereitete Setup-Übergabe ist nicht eindeutig bestätigt.");
      }
      signal?.throwIfAborted();
      await scheduled.commit();
      signal?.throwIfAborted();
      await finishExplorerExit();
      return { status: "setup-scheduled", sequence: candidate.sequence };
    } catch (error) {
      const failures = [error];
      try { if (typeof scheduled?.cancel === "function") await scheduled.cancel(); } catch (cancelError) { failures.push(cancelError); }
      releaseMutations?.();
      try { if (closeStarted) await restoreServer(); } catch (restoreError) { failures.push(restoreError); }
      finally { try { ui?.release(); } finally { releaseDesktopClose(); } }
      if (failures.length > 1) throw new AggregateError(failures, "Das Windows-Update wurde angehalten. Die Wiederaufnahme muss geprüft werden.");
      throw error;
    }
  }
  return async function handoff(options) {
    if (inProgress) throw new Error("Eine Windows-Aktualisierung ist bereits vorbereitet.");
    inProgress = true;
    try {
      const result = await perform(options);
      if (result.status === "deferred") inProgress = false;
      return result;
    } catch (error) {
      inProgress = false;
      throw error;
    }
  };
}
