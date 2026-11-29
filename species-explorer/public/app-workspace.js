(function initializeSpeciesWorkspace(global) {
  "use strict";
  const EDITOR_UPDATE_REQUIRED = "Für den Abgleich ist eine neuere Version des Arten-Explorers erforderlich. Gespeicherte Entwürfe bleiben erhalten.";
  function setupSpeciesWorkspace({ state, fetchJson, loadData, hasOpenDialog = () => false,
    documentRef = global.document } = {}) {
    const message = documentRef.querySelector("#species-workspace-status");
    const refresh = documentRef.querySelector("#species-workspace-refresh"), sync = documentRef.querySelector("#species-workspace-sync");
    if (!message || !refresh || !sync) return { render() {}, projectChanged() {} };
    let busy = false, ownMessage = "", projectIdentity = null;
    function clearVisibleWorkspace() {
      state.species = []; state.filtered = []; state.selectedId = "";
      const list = documentRef.querySelector("#species-list"); list?.replaceChildren?.();
      const detail = documentRef.querySelector("#detail-panel");
      if (detail && !detail.querySelector?.("dialog[open]")) { detail.inert = false; detail.textContent = "Artbestand wird geladen…"; }
      else if (detail) detail.inert = true;
    }
    function render() {
      const status = state.workspaceStatus;
      refresh.disabled = busy || state.dataLoading;
      sync.disabled = busy || state.dataLoading || !state.editMode || status?.permissions?.canEdit !== true;
      message.textContent = ownMessage || (status?.available === false ? "Artbestand nicht verfügbar. Projektverbindung und Anmeldung prüfen."
          : status?.editorUpdateRequired === true ? EDITOR_UPDATE_REQUIRED
          : status ? `${status.connection === "online" ? "Mit dem Projekt verbunden" : "Offline · geladener Stand"} · ${status.pending || 0} lokale Änderungen · ${status.conflicts || 0} Konflikte${status.legacyCount ? ` · ${status.legacyCount} Arten benötigen noch vollständige Grunddaten` : ""}`
            : "Artbestand wird geladen…");
      const grid = documentRef.querySelector(".validation-grid");
      if (grid) grid.hidden = status?.available === false;
      if (status?.available === false) {
        for (const id of ["species-count", "asset-issues", "nc-count", "manual-map-count"]) {
          const node = documentRef.querySelector(`#${id}`); if (node) node.textContent = "–";
        }
        const details = documentRef.querySelector("#validation-details");
        if (details) { details.textContent = ""; details.hidden = true; }
        const overall = documentRef.querySelector("#validation-overall");
        if (overall) { overall.textContent = "Projektverbindung prüfen"; overall.classList.toggle("ok", false);
          overall.classList.toggle("warning", false); overall.classList.toggle("error", true); }
        const notice = documentRef.querySelector("#validation-issue-notice");
        if (notice) { notice.hidden = false; notice.textContent = "Artbestand nicht verfügbar · Projektverbindung unter Einstellungen prüfen"; }
      }
      const create = documentRef.querySelector("#new-species-button");
      const canCreate = state.editMode === true && status?.available !== false
        && status?.connection === "online" && status?.permissions?.canCreate === true;
      if (create) { create.hidden = !canCreate; create.disabled = busy || state.dataLoading || !canCreate; }
      const archives = documentRef.querySelector("#shared-archives-open");
      if (archives) {
        archives.hidden = status?.connection !== "online" || status?.permissions?.canEdit !== true;
        archives.disabled = busy || state.dataLoading;
      }
      const reload = documentRef.querySelector("#reload-button");
      if (reload) reload.title = "Gespeicherten Artbestand auf diesem Gerät laden";
      for (const [id, label] of Object.entries({ "validation-data-label": "Artbestand", "validation-assets-label": "Medienverweise", "validation-report-label": "Abgleich" })) {
        const node = documentRef.querySelector(`#${id}`); if (node) node.textContent = label;
      }
    }
    async function action(name) {
      const inspection = documentRef.querySelector("#inspection-dialog");
      const blockingDialog = hasOpenDialog() && (inspection?.open !== true
        || Boolean(documentRef.querySelector("dialog[open]:not(#inspection-dialog)")));
      if (state.rubricDraft || busy || state.dataLoading || blockingDialog
        || name === "sync" && (!state.editMode || state.workspaceStatus?.permissions?.canEdit !== true)) return;
      busy = true; ownMessage = name === "sync" ? "Lokale Änderungen werden abgeglichen…" : "Serverstand wird gelesen…"; render();
      try {
        const result = await fetchJson(`/api/shared-project/${name}`, { method: "POST", body: "{}" });
        ownMessage = result?.pageAuthoringReconciliation?.checked === false || result?.websiteAltReconciliation?.checked === false
          ? "Projektabgleich bestätigt. Offene Website-Entwürfe und Bildtexte bitte in ihrer jeweiligen Ansicht prüfen." : "";
        state.notice = ""; await loadData();
      }
      catch (error) {
        ownMessage = error.code === "editor_update_required" ? EDITOR_UPDATE_REQUIRED : error.code === "page_presentation_server_required"
          ? "Der Projektdienst benötigt ein Update für Titelbild und Regionskachel. Die gespeicherten Entwürfe bleiben erhalten."
          : "Abgleich nicht bestätigt. Gespeicherte Entwürfe bleiben erhalten. Bitte Verbindung und offene Konflikte prüfen.";
        await loadData();
      }
      finally { busy = false; render(); }
    }
    refresh.addEventListener("click", () => { void action("refresh"); });
    sync.addEventListener("click", () => { void action("sync"); });
    render();
    function projectChanged(project) {
      const status = project.status || {}, signature = JSON.stringify([status.baseUrl || "", status.projectId || "", status.user?.id || "",
        status.user?.role || "", status.user?.version ?? null, status.readOnlySession === true, status.editorUpdateRequired === true,
        project.permissions?.canRead === true, project.permissions?.canEdit === true, project.permissions?.canCreate === true]);
      if (signature === projectIdentity) return;
      projectIdentity = signature;
      state.workspaceEpoch = (state.workspaceEpoch || 0) + 1;
      state.rubricDraft = false;
      state.notice = "";
      state.workspaceStatus = { source: "shared-project", available: false, permissions: {} }; clearVisibleWorkspace(); render();
      const detail = documentRef.querySelector("#detail-panel");
      if (detail?.querySelector?.("dialog[open]")) state.pendingRevisionReload = true;
      else void loadData();
    }
    return { render, projectChanged };
  }
  global.SpeciesExplorerWorkspace = Object.freeze({ setupSpeciesWorkspace });
})(globalThis);
