(function initializeWebsitePages(global) {
  "use strict";

  function findWebsiteUrls(slug, snapshot, exactUrl) {
    const urls = [];
    for (const page of snapshot?.pages || []) {
      if (page?.slug !== slug) continue;
      try {
        const url = new URL(page.url);
        if (url.origin !== "https://www.fnwildlifetravel.de" || url.username || url.password || url.search || url.hash) continue;
        const match = /^\/wildlife\/([a-z0-9-]+)\/([a-z0-9-]+)$/.exec(url.pathname);
        if (!match || match[2] !== slug || exactUrl && url.href !== exactUrl) continue;
        if (!urls.some((entry) => entry.url === url.href)) urls.push({ url: url.href, area: match[1] });
      } catch { /* Only confirmed, safe FN addresses become links. */ }
    }
    return urls;
  }

  function pagePresentation(reference, snapshot) {
    const species = typeof reference === "string" ? { id: reference } : reference;
    const shared = species?.source === "shared-project";
    const slug = shared ? species.slug || species.id : species?.id;
    const boundUrl = shared && typeof species.editorial?.websiteUrl === "string" ? species.editorial.websiteUrl : "";
    const boundSlug = boundUrl.split("/").at(-1);
    let urls = slug ? findWebsiteUrls(slug, snapshot) : [];
    if (!urls.length && shared) {
      if (boundUrl) urls = findWebsiteUrls(boundSlug, snapshot, boundUrl);
      if (!urls.length && species.id && species.id !== slug) urls = findWebsiteUrls(species.id, snapshot);
    }
    const candidates = urls.length ? urls.map(entry => entry.url.split("/").at(-1)) : [slug, species?.id, boundSlug];
    const unchecked = snapshot?.uncheckedSlugs?.some(value => candidates.includes(value));
    return { status: urls.length ? "found" : snapshot?.status === "ready" && !unchecked ? "missing"
      : snapshot ? "unknown" : "checking", urls,
    checkedAt: unchecked ? "" : snapshot?.checkedAt || "", stale: unchecked || snapshot?.status === "unavailable" };
  }

  function checkedLabel(value) {
    const date = new Date(value);
    return value && !Number.isNaN(date.getTime()) ? date.toLocaleString("de-DE", {
      dateStyle: "short", timeStyle: "short" }) : "";
  }

  function renderWebsiteStatus(slug, snapshot, { escapeHtml } = {}) {
    const page = pagePresentation(slug, snapshot), checked = checkedLabel(page.checkedAt);
    const areas = { "heimische-tierwelt": "Heimische Tierwelt", costarica: "Costa Rica", island: "Island",
      afrika: "Afrika", asien: "Asien" };
    const label = page.status === "missing" ? "Öffentliche FN-Artseite noch nicht bestätigt"
      : page.status === "checking" ? "FN-Website wird geprüft …" : "FN-Website derzeit nicht prüfbar";
    return page.status === "found"
      ? `${page.urls.map(({ url, area }) => `<a class="website-page-link" href="${escapeHtml(url)}"
          target="_blank" rel="noopener noreferrer" title="${escapeHtml(`FN-Artseite öffnen${checked ? ` · Geprüft ${checked}` : ""}`)}">
          ${escapeHtml(page.urls.length === 1 ? "Auf FN-Website öffnen ↗" : `FN: ${areas[area] || area} ↗`)}</a>`).join("")}
        ${page.stale ? `<span class="website-page-note">Letzter bestätigter Stand${checked ? ` ${escapeHtml(checked)}` : ""} · Prüfung derzeit nicht möglich</span>` : ""}`
      : `<span class="website-page-note${page.status === "missing" ? " website-page-missing" : ""}"
          title="${escapeHtml(page.status === "missing" ? `Abrufbare Websitequellen haben keinen öffentlichen Link bestätigt. Geprüft ${checked}.`
            : "Eine fehlgeschlagene Prüfung bedeutet nicht, dass die Artseite fehlt.")}">${escapeHtml(label)}</span>`;
  }

  function renderWebsiteHint(slug, snapshot, { escapeHtml } = {}) {
    return pagePresentation(slug, snapshot).status === "missing"
      ? `<h3 class="section-title">Website-Hinweis</h3><p>${escapeHtml("Für diese Art wurde noch kein öffentlicher Link bestätigt. Die Artseite wird automatisch verknüpft, sobald sie in den geprüften Websitequellen gefunden wird.")}</p>` : "";
  }

  function createWebsitePagesController({ state, elements, fetchJson, escapeHtml, onChange = () => {},
    documentRef = global.document, setTimeoutImpl = global.setTimeout?.bind(global),
    clearTimeoutImpl = global.clearTimeout?.bind(global), intervalMs = 5 * 60 * 1000 } = {}) {
    let inflight = null, timer = null, started = false, lastWorkspace = "";
    const renderOptions = { escapeHtml };
    const reference = id => state.species.find(entry => entry.id === id) ?? id;

    function renderOverview() {
      const snapshot = state.websitePagesSnapshot;
      const missing = state.species.filter((entry) => pagePresentation(entry, snapshot).status === "missing").length;
      const label = !snapshot ? "FN-Website wird geprüft …" : snapshot.status === "unavailable"
        ? "FN-Website derzeit nicht prüfbar. Bereits bestätigte Links bleiben sichtbar."
        : missing ? `FN-Website: für ${missing} Art${missing === 1 ? "" : "en"} noch kein bestätigter Link.`
          : snapshot.uncheckedSlugs?.length ? "FN-Website teilweise geprüft. Bereits bestätigte Links bleiben sichtbar."
          : "FN-Website: Alle vorhandenen Arten sind verknüpft.";
      if (elements.websitePagesSummary) elements.websitePagesSummary.textContent = label;
      if (elements.websitePagesCheck) {
        elements.websitePagesCheck.disabled = Boolean(state.websitePagesChecking);
        elements.websitePagesCheck.textContent = state.websitePagesChecking ? "Website wird geprüft …" : "Website prüfen";
      }
    }

    function render() {
      const slot = elements.detailPanel?.querySelector("[data-species-website]");
      if (slot) {
        const html = renderWebsiteStatus(reference(slot.dataset.speciesWebsite), state.websitePagesSnapshot, renderOptions);
        if (slot.innerHTML !== html) {
          const focusedHref = slot.contains?.(documentRef?.activeElement) ? documentRef.activeElement?.getAttribute?.("href") : "";
          slot.innerHTML = html;
          if (focusedHref) [...slot.querySelectorAll("a")].find((link) => link.getAttribute("href") === focusedHref)?.focus?.({ preventScroll: true });
        }
      }
      const hint = elements.detailPanel?.querySelector("[data-species-website-hint]");
      if (hint) {
        hint.innerHTML = renderWebsiteHint(reference(hint.dataset.speciesWebsiteHint), state.websitePagesSnapshot, renderOptions);
        hint.hidden = !hint.innerHTML;
      }
      renderOverview();
    }

    async function refresh({ refresh = false } = {}) {
      if (inflight) return inflight;
      const query = [refresh && "refresh=1", state.workspace === "shared-project" && "workspace=shared-project"].filter(Boolean).join("&");
      state.websitePagesChecking = true;
      renderOverview();
      inflight = (async () => {
        try {
          const snapshot = await fetchJson(`/api/website/species-pages${query ? `?${query}` : ""}`);
          if (!["ready", "unavailable"].includes(snapshot?.status) || !Array.isArray(snapshot.pages)
            || snapshot.uncheckedSlugs !== undefined && !Array.isArray(snapshot.uncheckedSlugs)) {
            throw new Error("Ungültige Website-Prüfung");
          }
          const unchecked = new Set(snapshot.uncheckedSlugs);
          const retained = (state.websitePagesSnapshot?.pages || []).filter(page => snapshot.status === "unavailable" || unchecked.has(page?.slug));
          state.websitePagesSnapshot = snapshot.status === "unavailable" || retained.length ? {
            ...snapshot, checkedAt: snapshot.checkedAt || state.websitePagesSnapshot?.checkedAt || "",
            pages: [...new Map([...retained, ...snapshot.pages]
              .map((page) => [JSON.stringify([page?.slug, page?.url]), page])).values()],
          } : snapshot;
        } catch {
          state.websitePagesSnapshot = { ...state.websitePagesSnapshot, status: "unavailable",
            pages: state.websitePagesSnapshot?.pages || [] };
        } finally {
          state.websitePagesChecking = false;
          render();
          onChange();
          clearTimeoutImpl?.(timer);
          if (started) timer = setTimeoutImpl?.(() => { void refreshAutomatically(); }, intervalMs);
        }
        return state.websitePagesSnapshot;
      })();
      try { return await inflight; }
      finally { inflight = null; }
    }

    const refreshAutomatically = () => refresh();
    function workspaceChanged() {
      const next = JSON.stringify([state.workspace || "local", state.species.map(entry => [entry.id, entry.slug]).sort()]);
      if (lastWorkspace === next) return;
      lastWorkspace = next;
      if (!started) return;
      if (inflight) void inflight.then(() => { if (lastWorkspace === next && started) void refresh(); });
      else void refresh();
    }
    function start() {
      if (started) return inflight;
      workspaceChanged();
      started = true;
      elements.websitePagesCheck?.addEventListener("click", () => { if (state.editMode) void refresh({ refresh: true }); });
      elements.reloadButton?.addEventListener("click", () => { void refresh({ refresh: true }); });
      global.addEventListener?.("beforeunload", stop);
      return refresh();
    }
    function stop() { started = false; clearTimeoutImpl?.(timer); }
    return Object.freeze({ start, stop, refresh, render, renderOverview, workspaceChanged });
  }

  global.SpeciesExplorerWebsitePages = Object.freeze({ pagePresentation, renderWebsiteStatus,
    renderWebsiteHint, createWebsitePagesController });
})(globalThis);
