(function initializeDesktopCompletion(global) {
  "use strict";

  function createDesktopCompletionPresentation({ documentRef = global.document, statusContainer, draftProviders = [] } = {}) {
    return function readPresentation(context = {}) {
      let uiDrafts;
      try {
        const values = draftProviders.map((read) => read());
        const editingDialog = Array.from(documentRef.querySelectorAll("dialog[open]"))
          .some((dialog) => dialog.id !== "pipeline-dialog");
        uiDrafts = values.every((value) => typeof value === "boolean") ? values.some(Boolean) || editingDialog : undefined;
      } catch { uiDrafts = undefined; }
      const accessible = global.SpeciesExplorerUpdateCompletion?.isCountdownAccessible;
      const countdownVisible = typeof accessible === "function" && accessible({ documentRef, statusContainer }) === true
        && statusContainer.dataset.selectionId === context.selectionId
        && statusContainer.dataset.updateRunId === context.updateRunId;
      const workspace = documentRef.body?.dataset?.workspace;
      return { uiDrafts, countdownVisible: Boolean(countdownVisible), workspace };
    };
  }

  function setupDesktopCompletion({ fetchJson, documentRef = global.document,
    selectionContainer = documentRef.querySelector("#update-completion-selection"),
    statusContainer = documentRef.querySelector("#update-completion-notice"),
    draftProviders = [], onError = () => {} } = {}) {
    let controller, timer, stopped = false, inFlight = false;
    const readPresentation = createDesktopCompletionPresentation({ documentRef, statusContainer, draftProviders });
    global.SpeciesExplorerCompletionPresentation = readPresentation;
    const api = {
      getSelection() {
        return controller ? { ...controller.getSelection(), requestId: global.crypto.randomUUID() } : { action: "none" };
      },
      readPresentation,
      stop() { stopped = true; global.clearTimeout(timer); controller?.dispose(); },
    };
    async function poll() {
      if (stopped || inFlight) return;
      inFlight = true;
      try {
        const snapshot = await fetchJson("/api/taxonomy/update-completion");
        if (stopped) return;
        if (!snapshot.available) { selectionContainer.hidden = true; statusContainer.hidden = true; return; }
        if (!controller) {
          selectionContainer.hidden = false;
          controller = global.SpeciesExplorerUpdateCompletion.createUpdateCompletionController({
            documentRef, selectionContainer, statusContainer,
            device: { id: snapshot.deviceId, name: snapshot.deviceName }, requestJson: fetchJson,
            showCountdown: async () => { statusContainer.hidden = false; },
            hasUnsavedDrafts: () => readPresentation().uiDrafts, onError,
          });
        }
        const selectionId = snapshot.selectionId || "";
        const updateRunId = snapshot.updateRunId || "";
        const visibleSelection = !statusContainer.hidden && selectionId
          && statusContainer.dataset.selectionId === selectionId && statusContainer.dataset.updateRunId === updateRunId;
        statusContainer.dataset.selectionId = selectionId;
        statusContainer.dataset.updateRunId = updateRunId;
        statusContainer.hidden = ["inactive", "disarmed"].includes(snapshot.status)
          || snapshot.status === "cancelled" && !visibleSelection;
        await controller.render(snapshot);
      } catch (error) { onError(error); }
      finally {
        inFlight = false;
        if (!stopped) timer = global.setTimeout(() => { void poll(); }, 1000);
      }
    }
    global.speciesExplorerDesktop?.onProgramUpdateProgress?.(({ phase, percent }) => {
      const notice = documentRef.querySelector("#program-update-notice");
      const label = notice.querySelector("strong"), progress = notice.querySelector("progress");
      const text = {
        download: `Programmupdate wird heruntergeladen · ${percent} %`,
        verify: "Download abgeschlossen. Paket wird geprüft.",
        handoff: "Übergabe wird vorbereitet. Der Explorer schließt danach automatisch.",
        closing: "Der Arten-Explorer wird geschlossen. Die Aktualisierung startet anschließend automatisch.",
      }[phase];
      notice.hidden = !text;
      if (!text) return;
      if (label.textContent !== text) label.textContent = text;
      if (phase === "download") progress.value = percent;
      else progress.removeAttribute("value");
    });
    void poll();
    global.addEventListener?.("pagehide", () => api.stop(), { once: true });
    return api;
  }
  global.SpeciesExplorerDesktopCompletion = Object.freeze({ createDesktopCompletionPresentation, setupDesktopCompletion });
})(globalThis);
