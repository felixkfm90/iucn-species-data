(function initializeSpeciesExplorerFoundation(global) {
  "use strict";

  const SNAPSHOT_ENDPOINTS = Object.freeze({
    summary: "/api/summary",
    validation: "/api/validation",
    species: "/api/species",
    revision: "/api/revision",
    pendingChanges: "/api/pending-changes",
  });

  function createInitialExplorerState() {
    return {
      species: [],
      filtered: [],
      selectedId: "",
      audioCleanup: null,
      mapCleanup: null,
      portraitCleanup: null,
      notice: "",
      editMode: false,
      databaseNeedsUpdate: true,
      validationNeedsUpdate: true,
      pendingChanges: null,
      openPipelinePreview: null,
      openAssetReview: null,
      holdNewSpeciesBackground: false,
      newSpeciesPipelineActive: false,
      pipelineWasRunning: false,
      silentPipelineContext: null,
      pipelineStatusSnapshot: null,
      pipelinePollTimer: null,
      backupWasRunning: false,
      backupStatusSnapshot: null,
      backupPollTimer: null,
      taxonomyMaintenanceSnapshot: null,
      taxonomyMasterSnapshot: null,
      taxonomyDatabaseBusy: false,
      settingsSnapshot: null,
      assetReviewRunId: "",
      assetReviewSignature: "",
      assetReviewAwaitingRetry: false,
      reloadAfterAssetReviewClose: false,
      reloadAfterEditClose: false,
      pendingRevisionReload: false,
      dataRevision: "",
      dataRevisionTimer: null,
      dataLoading: false,
      sessionToken: "",
      websitePagesSnapshot: null,
      websitePagesChecking: false,
      workspace: "shared-project",
      workspaceStatus: null,
      workspaceEpoch: 0,
    };
  }

  function createExplorerApiClient({
    fetchImpl = global.fetch?.bind(global),
    HeadersImpl = global.Headers,
    getSessionToken = () => "",
    setSessionToken = () => {},
    getWorkspace = () => "local",
    getWorkspaceEpoch = () => 0,
  } = {}) {
    if (typeof fetchImpl !== "function") {
      throw new TypeError("Für die Explorer-API wird eine Fetch-Funktion benötigt.");
    }
    if (typeof HeadersImpl !== "function") {
      throw new TypeError("Für die Explorer-API wird die Headers-Implementierung benötigt.");
    }

    async function ensureSessionToken() {
      const currentToken = getSessionToken();
      if (currentToken) return currentToken;

      const response = await fetchImpl("/api/session", { credentials: "same-origin" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.token) {
        throw new Error(payload.error || "Explorer-Sitzung konnte nicht gestartet werden");
      }
      setSessionToken(payload.token);
      return payload.token;
    }

    async function fetchJson(url, options = {}) {
      const method = String(options.method || "GET").toUpperCase();
      const secureOptions = { ...options, credentials: "same-origin" };
      if (!["GET", "HEAD"].includes(method)) {
        const headers = new HeadersImpl(options.headers || {});
        headers.set("Content-Type", "application/json");
        headers.set("X-Species-Explorer-Session", await ensureSessionToken());
        secureOptions.headers = headers;
      }

      const response = await fetchImpl(url, secureOptions);
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(payload.error || "Anfrage ist fehlgeschlagen");
        error.status = response.status;
        if (/^[a-zA-Z0-9_]{1,80}$/.test(payload.code || "")) error.code = payload.code;
        error.details = payload.details || [];
        error.fieldErrors = payload.fieldErrors || {};
        throw error;
      }
      return payload;
    }

    async function loadExplorerSnapshot({
      reload = false,
      failureMessage = "Lokale Daten konnten nicht geladen werden.",
    } = {}) {
      const workspace = getWorkspace(), epoch = getWorkspaceEpoch();
      if (!["local", "shared-project"].includes(workspace)) throw new Error("Unbekannter Artbestand. Bitte den gewünschten Bestand erneut auswählen.");
      if (workspace === "shared-project") {
        const result = await fetchJson("/api/shared-project/species/workspace");
        if (workspace !== getWorkspace() || epoch !== getWorkspaceEpoch()) throw new Error("Der Artbestand oder die Projektanmeldung wurde während des Ladens gewechselt.");
        return result;
      }
      if (reload) {
        await fetchImpl("/api/reload", { credentials: "same-origin" });
      }

      const entries = Object.entries(SNAPSHOT_ENDPOINTS);
      const responses = await Promise.all(
        entries.map(([, url]) => fetchImpl(url, { credentials: "same-origin" })),
      );
      if (responses.some((response) => !response.ok)) {
        throw new Error(failureMessage);
      }

      const payloads = await Promise.all(responses.map((response) => response.json()));
      if (workspace !== getWorkspace() || epoch !== getWorkspaceEpoch()) throw new Error("Der Artbestand oder die Projektanmeldung wurde während des Ladens gewechselt.");
      return Object.fromEntries(entries.map(([key], index) => [key, payloads[index]]));
    }

    async function fetchRevision() {
      const workspace = getWorkspace(), epoch = getWorkspaceEpoch();
      const response = await fetchImpl(workspace === "shared-project" ? "/api/shared-project/species/workspace/revision" : SNAPSHOT_ENDPOINTS.revision,
        { credentials: "same-origin" });
      if (workspace !== getWorkspace() || epoch !== getWorkspaceEpoch()) return null;
      if (!response.ok) return workspace === "shared-project" ? { revision: "shared-project-unavailable" } : null;
      return response.json();
    }

    return Object.freeze({
      ensureSessionToken,
      fetchJson,
      loadExplorerSnapshot,
      fetchRevision,
    });
  }

  global.SpeciesExplorerFoundation = Object.freeze({
    createInitialExplorerState,
    createExplorerApiClient,
  });
})(globalThis);
