(function initializeSpeciesExplorerRubricsEditor(global) {
  "use strict";

  const labels = Object.freeze({ active: "Aktiv", "in-preparation": "In Vorbereitung", "not-relevant": "Nicht relevant", missing: "Fehlt" });
  const publication = Object.freeze({ added: "Kommt hinzu", updated: "Wird aktualisiert", removed: "Entfällt", unchanged: "Lesetext unverändert" });
  const draftsByWorkspace = new WeakMap();

  function setupRubricsEditor(dependencies) {
    const { detailPanel, species, state, fetchJson } = dependencies;
    if (species.source !== "shared-project") return;
    const host = detailPanel.querySelector(".species-rubrics-inline");
    if (!host) return;
    const rubrics = species.editorial?.rubrics;
    if (rubrics?.length) { mountEditor(dependencies, host, rubrics); return; }

    // A running Explorer may still provide the previous overview DTO.
    const epoch = state.workspaceEpoch || 0;
    const current = () => host.isConnected !== false && state.workspace === "shared-project" && (state.workspaceEpoch || 0) === epoch
      && state.selectedId === species.id && state.workspaceStatus?.sourceScope === species.sourceScope
      && state.workspaceStatus?.permissions?.canEdit === true;
    if (!current()) return;
    host.textContent = "Arttexte werden geladen…";
    void (async () => {
      try {
        const result = await fetchJson(`/api/shared-project/species/${encodeURIComponent(species.id)}`);
        if (!current()) return;
        if (result?.source !== "shared-project" || result.id !== species.id || result.sourceScope !== species.sourceScope
          || result.editRevision !== species.editRevision || result.canEdit !== true || !Array.isArray(result.rubrics) || !result.rubrics.length
          || new Set(result.rubrics.map(row => row?.id)).size !== result.rubrics.length
          || result.rubrics.some(row => !/^[a-z-]+$/.test(row?.id ?? "") || typeof row.title !== "string"
            || !Object.hasOwn(labels, row.state) || typeof row.text !== "string")) {
          throw new Error("Die Arttexte konnten nicht der angezeigten Artfassung zugeordnet werden. Bitte die Art erneut öffnen.");
        }
        const normalize = title => (title ?? "").trim().toLocaleLowerCase("de").replace(/^beobachtungstipps$/, "beobachtungstipp");
        const titles = new Set(result.rubrics.map(row => normalize(row.title)));
        for (const section of host.parentElement?.querySelectorAll("[data-art-section]") ?? []) {
          if (titles.has(normalize(section.getAttribute("data-art-section")))) section.classList.add("shared-species-rubric-reader");
        }
        host.textContent = "";
        mountEditor(dependencies, host, result.rubrics);
      } catch (error) { if (current()) host.textContent = error.message || "Arttexte konnten nicht geladen werden."; }
    })();
  }

  function mountEditor({ species, state, fetchJson, loadData, createMessageSetter, hasOpenDialog }, host, rubrics) {
    const doc = host.ownerDocument || global.document, epoch = state.workspaceEpoch || 0;
    const key = JSON.stringify([species.sourceScope, species.id]), base = `/api/shared-project/species/${encodeURIComponent(species.id)}`;
    let drafts = draftsByWorkspace.get(state);
    if (!drafts) draftsByWorkspace.set(state, drafts = new Map());
    const retained = drafts.get(key), originals = new Map(rubrics.map(item => [item.id, item])), rows = [];
    const edits = retained ? new Map(retained.edits) : new Map();
    const previousRevision = retained?.revision ?? species.editRevision;
    const permitted = () => host.isConnected !== false && state.editMode && state.workspace === "shared-project"
      && (state.workspaceEpoch || 0) === epoch && state.selectedId === species.id
      && state.workspaceStatus?.sourceScope === species.sourceScope && state.workspaceStatus?.permissions?.canEdit === true;
    const create = (tag, text) => { const node = doc.createElement(tag); if (text !== undefined) node.textContent = text; return node; };
    const button = label => { const node = create("button", label); node.type = "button"; return node; };
    const actions = create("div"), message = create("p"), preview = create("section"), changes = create("div");
    const review = button("Vorschau prüfen"), save = button("Änderungen vormerken"), discard = button("Änderungen verwerfen");
    let token = "", busy = false;
    const setMessage = createMessageSetter(message);
    actions.className = "edit-actions rubric-actions";
    review.className = "edit-preview-button";
    save.className = "edit-save-button";
    message.setAttribute("role", "status");
    preview.className = "rubric-preview";
    preview.append(create("h4", "Vorschau für App und Website"), changes);
    actions.append(discard, review, save);

    function update() {
      if (host.isConnected !== false && (state.workspaceEpoch || 0) === epoch) state.rubricDraft = edits.size > 0 || busy;
      actions.hidden = !edits.size;
      review.disabled = busy || previousRevision !== species.editRevision;
      save.disabled = busy || !token;
      discard.disabled = busy;
      preview.hidden = !token;
      for (const { select, toggle, input } of rows) select.disabled = toggle.disabled = input.disabled = busy;
    }

    function syncRow(row) {
      const item = edits.get(row.original.id) ?? row.original;
      row.select.value = item.state; row.select.dataset.rubricState = item.state;
      row.readout.textContent = item.text;
      row.readout.hidden = !item.text || !row.input.hidden;
      if (row.input.value !== item.text) row.input.value = item.text;
    }

    function collect(row, text) {
      if (busy || !permitted()) return;
      const { id, state: initialState, text: initialText } = row.original;
      const value = { state: row.select.value, text };
      if (initialState === value.state && initialText === value.text) edits.delete(id);
      else edits.set(id, value);
      if (edits.size) drafts.set(key, { revision: previousRevision, edits: new Map(edits) }); else drafts.delete(key);
      token = ""; changes.replaceChildren(); syncRow(row); setMessage(); update();
    }

    for (const original of rubrics) {
      const card = create("section"), header = create("div"), title = create("h4", original.title);
      const select = create("select"), toggle = button("Text bearbeiten"), readout = create("p"), input = create("textarea");
      const inputId = `rubric-text-${original.id}`;
      card.className = "rubric-card"; header.className = "rubric-card-header";
      select.className = "rubric-status"; toggle.className = "rubric-edit-text inline-edit-open"; readout.className = "rubric-text";
      select.setAttribute("aria-label", `Status für ${original.title}`);
      toggle.setAttribute("aria-controls", inputId);
      input.id = inputId; input.setAttribute("aria-label", `Text für ${original.title}`);
      input.lang = "de"; input.spellcheck = true; input.rows = 5; input.maxLength = 100000; input.hidden = true;
      for (const [value, text] of Object.entries(labels)) {
        const option = create("option", text); option.value = value; select.append(option);
      }
      const row = { original, select, toggle, readout, input };
      function showInput(open) {
        input.hidden = !open;
        toggle.setAttribute("aria-expanded", String(open));
        toggle.textContent = open ? "Textfeld schließen" : "Text bearbeiten";
        syncRow(row);
        if (open) input.focus?.();
      }
      toggle.addEventListener("click", () => { if (!busy && permitted()) showInput(input.hidden); });
      select.addEventListener("change", () => collect(row, edits.get(original.id)?.text ?? original.text));
      input.addEventListener("input", () => collect(row, input.value));
      showInput(false);
      rows.push(row);
      header.append(title, select, toggle);
      card.append(header, readout, input);
      host.append(card);
    }

    function validSource(value) {
      return value?.id === species.id && value.source === "shared-project" && value.sourceScope === species.sourceScope && value.canEdit === true;
    }

    function validatePreview(result) {
      const changes = result?.changes;
      return result?.mode === "rubrics" && result.source === "shared-project" && validSource(result.species)
        && result.species.editRevision === species.editRevision && typeof result.token === "string" && result.token
        && Array.isArray(changes) && changes.length === edits.size && new Set(changes.map(change => change?.key)).size === edits.size
        && changes.every(change => {
          const original = originals.get(change?.key), next = edits.get(change?.key);
          if (!original || !next || change.field !== original.title || change.beforeState !== original.state || change.afterState !== next.state) return false;
          const before = original.state === "active" ? original.text : null, after = next.state === "active" ? next.text : null;
          const effect = before === after ? "unchanged" : before === null ? "added" : after === null ? "removed" : "updated";
          return change.before === before && change.after === after && change.publicationChange === effect;
        }) && Array.isArray(result.warnings) && result.warnings.every(warning => typeof warning === "string");
    }

    function showPreview(result) {
      if (!validatePreview(result)) throw new Error("Die Vorschau gehört nicht zur aktuellen Artfassung. Bitte erneut prüfen.");
      changes.replaceChildren();
      for (const item of result.changes) {
        changes.append(create("h5", `${item.field} · ${publication[item.publicationChange]}`));
        if (item.beforeState !== item.afterState) changes.append(create("p", `${labels[item.beforeState]} → ${labels[item.afterState]}`));
        if (item.before !== null) changes.append(create("p", `Bisher vorgesehen: ${item.before}`));
        if (item.after !== null) changes.append(create("p", `Nach Freigabe vorgesehen: ${item.after}`));
      }
      for (const warning of result.warnings) changes.append(create("p", warning));
      token = result.token;
    }

    const request = (route, input) => fetchJson(`${base}/${route}`, { method: "POST", body: JSON.stringify({ mode: "rubrics", ...input }) });
    async function run(operation, fallback) {
      if (busy || !permitted() || hasOpenDialog()) return;
      let reload = false;
      busy = true; update();
      try { await operation(); }
      catch (error) {
        if (permitted()) {
          reload = error.code === "local_object_changed";
          setMessage(error.message || fallback, "error");
        }
      } finally {
        busy = false;
        if (reload) {
          state.rubricDraft = false;
          void loadData();
        } else update();
      }
    }
    review.addEventListener("click", () => {
      if (!edits.size || previousRevision !== species.editRevision) return;
      token = ""; changes.replaceChildren(); update();
      if ([...edits.values()].some(item => item.state === "active" && !item.text.trim())) {
        setMessage("Eine aktive Rubrik benötigt einen Text.", "error"); return;
      }
      void run(async () => {
        const result = await request("preview", { sourceScope: species.sourceScope, expectedEditRevision: species.editRevision, values: Object.fromEntries(edits) });
        if (permitted()) {
          showPreview(result); setMessage(); update();
          preview.scrollIntoView?.({ block: "nearest" });
        }
      }, "Die Vorschau konnte nicht geprüft werden.");
    });
    save.addEventListener("click", () => {
      if (!token || previousRevision !== species.editRevision) return;
      void run(async () => {
        const submitted = drafts.get(key);
        const result = await request("save", { token });
        if (result?.queued !== true || result.mode !== "rubrics" || result.externalPublication !== "not-performed" || !validSource(result.species)) {
          throw new Error("Das Vormerken wurde nicht eindeutig bestätigt. Bitte den Artstand prüfen.");
        }
        if (drafts.get(key) === submitted) drafts.delete(key);
        if (!permitted()) return;
        edits.clear(); token = ""; busy = false; update();
        state.pendingRevisionReload = false;
        state.notice = "Fachrubriken lokal vorgemerkt. Mit „Änderungen abgleichen“ übernimmst du den Entwurf ins Projekt.";
        void loadData({ reload: true });
      }, "Die Fachrubriken konnten nicht vorgemerkt werden.");
    });
    discard.addEventListener("click", () => {
      if (busy) return;
      edits.clear(); drafts.delete(key); token = ""; changes.replaceChildren();
      for (const row of rows) syncRow(row);
      setMessage(); update();
      if (state.pendingRevisionReload) { state.pendingRevisionReload = false; void loadData(); }
      else if (previousRevision !== species.editRevision) void loadData();
    });
    if (previousRevision !== species.editRevision) setMessage("Die Artfassung hat sich geändert. Du kannst deine offenen Texte kopieren oder die Änderungen verwerfen und die aktuelle Artfassung öffnen.", "error");
    host.append(message, preview, actions);
    host.parentElement?.setAttribute("data-rubrics-ready", "");
    update();
  }

  global.SpeciesExplorerRubricsEditor = Object.freeze({ setupRubricsEditor, hasUnsavedChanges: state => Boolean(draftsByWorkspace.get(state)?.size) });
})(globalThis);
