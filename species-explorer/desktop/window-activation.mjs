export function isExplorerMainPage(url, baseUrl) {
  const page = URL.parse(url);
  return Boolean(page && /^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl) && page.origin === baseUrl
    && page.pathname === "/" && !page.username && !page.password && !page.hash
    && (!page.search || (page.searchParams.size === 1 && page.searchParams.get("species"))));
}

export function activateExplorerWindow(window) {
  if (!window || window.isDestroyed?.()) return false;
  if (window.isMinimized?.()) window.restore();
  if (window.isVisible && !window.isVisible()) window.show();
  window.focus();
  window.moveTop?.();
  return true;
}

export function installExplorerRendererRecovery({ window, dialog, isActive, isReady, markLost, reload, onIncident = () => {} }) {
  const contents = window.webContents;
  let prompt, rendererLost = false;

  async function offer(kind) {
    if (prompt || !isActive() || !isReady() && !rendererLost) return;
    const controller = new AbortController();
    prompt = { kind, controller };
    try {
      const { response } = await dialog.showMessageBox(window, {
        type: "warning", title: "Arten-Explorer-Anzeige", signal: controller.signal,
        message: kind === "lost" ? "Die Anzeige des Arten-Explorers ist ausgefallen."
          : kind === "unresponsive" ? "Das Fenster des Arten-Explorers reagiert gerade nicht."
            : "Ansicht des Arten-Explorers neu laden?",
        detail: "Beim Neuladen können ungespeicherte Eingaben verloren gehen. Gespeicherte Entwürfe bleiben erhalten. Der lokale Dienst läuft weiter.",
        buttons: ["Ansicht neu laden", kind === "unresponsive" ? "Weiter warten" : "Fenster offen lassen"], defaultId: 1, cancelId: 1,
      });
      if (response !== 0 || controller.signal.aborted || !isActive()) return;
      try {
        await reload();
        rendererLost = false;
      } catch {
        rendererLost = true;
        onIncident({ type: "reload-failed" });
        if (isActive()) await dialog.showMessageBox(window, { type: "warning", buttons: ["Fenster offen lassen"],
          title: "Arten-Explorer-Anzeige", message: "Die Ansicht konnte nicht geladen werden.",
          detail: "Mit Strg+Umschalt+R kannst du das Neuladen erneut anfragen." });
      }
    } catch { /* A failed prompt must leave the renderer and local service alone. */ }
    finally { prompt = null; }
  }

  const unavailable = (_event, details) => {
    if (!isActive() || !isReady() && !prompt) return;
    rendererLost = true;
    markLost();
    onIncident({ type: "renderer-gone", reason: typeof details?.reason === "string" && /^[a-z-]{1,32}$/.test(details.reason) ? details.reason : "unknown",
      ...(Number.isInteger(details?.exitCode) && { exitCode: details.exitCode }) });
    void offer("lost");
  };
  const unresponsive = () => {
    if (!isActive() || !isReady() || prompt) return;
    onIncident({ type: "unresponsive" });
    void offer("unresponsive");
  };
  const responsive = () => {
    if (prompt?.kind === "unresponsive" && !rendererLost) prompt.controller.abort();
  };
  const shortcut = (event, input) => {
    if (input.type !== "keyDown" || input.code !== "KeyR" && input.key?.toLowerCase() !== "r"
      || !input.control || input.alt || input.meta) return;
    event.preventDefault();
    if (!input.isAutoRepeat) void offer("manual");
  };

  contents.on("render-process-gone", unavailable);
  contents.on("before-input-event", shortcut);
  window.on("unresponsive", unresponsive);
  window.on("responsive", responsive);
  return () => {
    prompt?.controller.abort();
    contents.removeListener("render-process-gone", unavailable);
    contents.removeListener("before-input-event", shortcut);
    window.removeListener("unresponsive", unresponsive);
    window.removeListener("responsive", responsive);
  };
}
