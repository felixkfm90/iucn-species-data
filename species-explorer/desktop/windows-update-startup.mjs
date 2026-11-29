import path from "node:path";
import { checkWindowsUpdate, cleanupInstalledWindowsUpdateStages, stageWindowsUpdate } from "./windows-update-feed.mjs";
import { readInstalledWindowsUpdatePolicy } from "./windows-update-policy.mjs";

const closeFailureMessages = {
  UPDATE_COMPLETION_CLOSE_UNKNOWN: "Offene Eingaben und laufende Arbeiten konnten nicht sicher geprüft werden.",
  UPDATE_COMPLETION_DRAFTS: "Bitte speichere offene Eingaben und schließe die Bearbeitungsdialoge im Arten-Explorer. Starte danach die Aktualisierung erneut.",
  UPDATE_COMPLETION_BUSY: "Eine laufende Arbeit hält die Aktualisierung an.",
  WINDOWS_UPDATE_PROJECT_AUTH: "Bitte melde dich am gemeinsamen Projekt an, um das Windows-Update herunterzuladen.",
};
const busyMessages = {
  "media-review": "Eine Karten-, Ton- oder Bildprüfung ist noch offen. Schließe sie im Explorer ab und starte danach die Aktualisierung erneut.",
  backup: "Im Explorer läuft noch eine Sicherung. Warte auf ihren Abschluss und starte danach die Aktualisierung erneut.",
  website: "Eine Website-Übernahme läuft noch. Warte auf ihren Abschluss und starte danach die Aktualisierung erneut.",
  pipeline: "Eine Art- oder Medienverarbeitung läuft noch. Warte auf ihren Abschluss und starte danach die Aktualisierung erneut.",
  taxonomy: "Die Taxonomie-Datenbank wird gerade aktualisiert oder wartet auf eine Bestätigung. Prüfe ihren Status unter Datenbankaktionen.",
  "project-import": "Eine Übernahme in den gemeinsamen Bestand läuft noch. Warte auf ihren Abschluss.",
  lightroom: "Eine Lightroom-Übergabe läuft noch. Warte auf ihren Abschluss.",
  "local-ai": "Die lokale Bild- oder Texthilfe arbeitet noch. Warte auf ihren Abschluss.",
  "local-write": "Der Explorer speichert noch eine Änderung. Warte auf ihren Abschluss.",
  "shared-project": "Der gemeinsame Bestand verarbeitet noch eine Anfrage. Warte auf ihren Abschluss.",
  captions: "Bildtexte werden noch verarbeitet. Warte auf den Abschluss.",
  "page-authoring": "Eine Artseite oder ihre Bilder werden noch verarbeitet. Warte auf den Abschluss.",
};

export function installedRoot(env = process.env, platform = process.platform, arch = process.arch) {
  const root = env.FN_EXPLORER_INSTALL_ROOT;
  if (platform !== "win32" || arch !== "x64" || env.FN_EXPLORER_INSTALLED !== "1" || typeof root !== "string"
    || !path.isAbsolute(root) || root !== path.resolve(root) || root === path.parse(root).root || root.includes("\0")) return null;
  return root;
}

function updateProgress(window, fraction) {
  try { if (window.isDestroyed?.() !== true) window.setProgressBar?.(fraction); }
  catch { /* Progress presentation must not affect the staged package. */ }
}

function safeFailure(error, packagePrepared) {
  const code = error?.code;
  if (code === "UPDATE_COMPLETION_BUSY" && Object.hasOwn(busyMessages, error.updateBlocker)) {
    return new Error(busyMessages[error.updateBlocker]);
  }
  return new Error(Object.hasOwn(closeFailureMessages, code) ? closeFailureMessages[code] : packagePrepared
    ? "Das Windows-Setup konnte nicht sicher vorbereitet werden. Gespeicherte Entwürfe bleiben erhalten."
    : "Das Windows-Update konnte nicht vollständig heruntergeladen und geprüft werden.");
}

/** One background check per desktop process. Only the confirmed handoff can request package data. */
export function createWindowsUpdateStartup({ env = process.env, platform = process.platform, arch = process.arch, getReadyWindow,
  downloadRoot, handoff, getProjectAccess, readPolicy = readInstalledWindowsUpdatePolicy, check = checkWindowsUpdate,
  stage = stageWindowsUpdate, cleanup = cleanupInstalledWindowsUpdateStages, onProgress = () => {}, onFailure = () => {} }) {
  const controller = new AbortController(), { signal } = controller;
  let startup;

  function readyWindow() {
    try { return getReadyWindow(); }
    catch { return null; }
  }

  async function run() {
    const installRoot = installedRoot(env, platform, arch);
    if (signal.aborted) return { status: "cancelled" };
    if (!installRoot) return { status: "unavailable" };
    const window = readyWindow();
    if (!window) return { status: "unavailable" };
    let accepted = false, staged, outcome, failure;

    function notifyProgress(state) {
      try { if (window.isDestroyed?.() !== true) onProgress(window, state); }
      catch { /* The progress display cannot change the update result. */ }
    }

    function assertCurrent() {
      signal.throwIfAborted();
      if (readyWindow() !== window) throw new Error("Das Fenster der Windows-Aktualisierung ist nicht mehr bereit.");
    }

    try {
      const policy = await readPolicy({ installRoot });
      assertCurrent();
      if (!policy) return { status: "unavailable" };
      // Reclaim a confirmed prior download even when this launch is offline.
      // A locked or changed file must not prevent the regular update check.
      try { await cleanup({ downloadRoot, installRoot, installedSequence: policy.installedSequence, signal }); }
      catch { /* No removal of data outside the verified staging scope. */ }
      assertCurrent();
      const release = await check(policy, { signal, getProjectAccess });
      assertCurrent();
      if (!release) return { status: "unavailable" };
      outcome = await handoff({ release, installRoot, expectedInstallationSha256: policy.installationSha256, signal,
        onClosing() { notifyProgress({ phase: "closing" }); },
        async preparePackage() {
          if (accepted) throw new Error("Das Windows-Update wurde bereits zum Download angefordert.");
          accepted = true;
          assertCurrent();
          updateProgress(window, 0);
          let percent = 0;
          notifyProgress({ phase: "download", percent });
          try {
            staged = await stage(release, { downloadRoot, installRoot, installedSequence: policy.installedSequence, signal, getProjectAccess, onProgress({ receivedBytes, totalBytes }) {
              if (signal.aborted || readyWindow() !== window || !Number.isFinite(receivedBytes) || !Number.isFinite(totalBytes)
                || receivedBytes < 0 || totalBytes <= 0) return;
              const fraction = Math.min(1, receivedBytes / totalBytes);
              updateProgress(window, fraction);
              const next = Math.floor(fraction * 100);
              if (next > percent) {
                percent = next;
                notifyProgress({ phase: percent === 100 ? "verify" : "download", percent });
              }
            } });
            assertCurrent();
            notifyProgress({ phase: "handoff" });
            return { stagingRoot: staged.stagingRoot, packagePath: staged.packagePath };
          } finally { updateProgress(window, -1); }
        },
      });
    } catch (error) {
      failure = error;
      outcome = { status: signal.aborted ? "cancelled" : accepted ? "failed" : "unavailable" };
    } finally {
      if (accepted && outcome?.status !== "setup-scheduled") notifyProgress({ phase: "idle" });
      if (staged && outcome?.status !== "setup-scheduled") {
        try { await staged.dispose(); }
        catch (error) { failure ??= error; }
      }
    }
    if (failure && accepted && !signal.aborted && readyWindow() === window) {
      try { await onFailure(safeFailure(failure, Boolean(staged)), window, { signal }); }
      catch { /* A failed notification must not reopen the update flow. */ }
    }
    return outcome;
  }

  return Object.freeze({
    start() { return startup ??= Promise.resolve().then(run); },
    cancel() { controller.abort(); return startup; },
  });
}
