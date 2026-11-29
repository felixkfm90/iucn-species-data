(function initializeSpeciesExplorerSharedSpeciesLifecycle(global) {
  "use strict";

  const labels = {
    history: "Bearbeitungsstände", archives: "Archivierte Arten", archive: "Art archivieren",
    "restore-version": "Stand wiederherstellen", "restore-archive": "Art wiederherstellen",
  };
  const kindLabels = { species: "Artenliste", taxonomy: "Taxonomiebearbeitung" };
  const available = asset => asset?.availableOnline || asset?.projectFileBound || asset?.exists;
  const batchModes = {
    all: { label: "Alle Arten aktualisieren", matches: () => true },
    missing: { label: "Unvollständige Arten aktualisieren", matches: species => !species.inGenerated || species.dataIssues?.length
      || species.assetIssues?.length || ["map", "portrait", "sound", "spectrogram"].some(key => !available(species.assets?.[key])) },
    "manual-maps": { label: "Geschützte und fehlende Karten prüfen", matches: species => species.isManualMap || !available(species.assets?.map) },
    "nc-sounds": { label: "NC-Aufnahmen und fehlende Tierstimmen prüfen",
      matches: species => !available(species.assets?.sound) || species.isNcSound && !species.isManualSound },
  };
  const boundHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const validRevision = value => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
  const batchFileLabels = { "map.jpg": "Verbreitungskarte", "portrait.webp": "Artporträt",
    "sound.mp3": "Tierstimme", "spectrogram.webp": "Spektrogramm" };

  function createSharedSpeciesBatchController({ state, documentRef = global.document, fetchJson, createDialogController, showQuickConfirm, loadData, escapeHtml }) {
    let dialog, controller, title, body, message, actions, batch;
    const scope = () => state.workspaceStatus?.sourceScope;
    const accessible = () => state.workspace === "shared-project" && state.editMode && state.workspaceStatus?.connection === "online"
      && state.workspaceStatus?.permissions?.canEdit === true && boundHash(scope());
    const sameWorkspace = run => run && run === batch && controller.isOpen() && state.workspace === "shared-project"
      && state.editMode && run.epoch === state.workspaceEpoch && run.sessionToken === state.sessionToken;
    const sameProjectAccess = run => sameWorkspace(run) && accessible() && run.scope === scope();
    const current = run => sameProjectAccess(run) && !run.resultOnly;
    const temporaryUnavailable = () => !scope() && state.workspaceStatus?.source === "shared-project"
      && state.workspaceStatus.available === false && state.workspaceStatus.permissions?.canEdit === undefined;
    const sameReceiptSession = run => sameWorkspace(run)
      && (sameProjectAccess(run) || state.workspaceStatus === run.reloadFailureStatus && temporaryUnavailable());
    const entriesFor = mode => state.species.filter(species => species.canEdit && species.sourceScope === scope()
      && species.revision && boundHash(species.editRevision) && batchModes[mode].matches(species)).map(species => {
      const blocked = species.localConflict ? "Zuerst den offenen Konflikt in der Artansicht klären."
        : species.localPending ? "Zuerst die vorgemerkten Änderungen abgleichen." : "";
      return { id: species.id, revision: species.revision, editRevision: species.editRevision,
        name: species.germanName, blocked, selected: !blocked };
    });
    const endpoint = id => `/api/shared-project/species/${encodeURIComponent(id)}/enrichment`;
    const post = (run, entry, action, payload, signal) => fetchJson(`${endpoint(entry.id)}/${action}`, {
      method: "POST", body: JSON.stringify({ sourceScope: run.scope, ...payload }), ...(signal ? { signal } : {}),
    });
    const button = (label, action, style = "", disabled = false) =>
      `<button class="edit-control ${style}" type="button" data-batch-action="${action}"${disabled ? " disabled" : ""}>${escapeHtml(label)}</button>`;
    const canReject = (run, row) => run.review === true && row?.status === "review" && row.proposal?.rejectableSound === true
      && typeof showQuickConfirm === "function" && validRevision(row.revision);
    const matchesVisibleRevision = (run, row) => state.species.some(species => species.id === row.id && species.sourceScope === run.scope
      && species.canEdit === true && !species.localPending && !species.localConflict
      && species.revision === row.revision && species.editRevision === row.editRevision);

    function init() {
      if (dialog) return;
      dialog = documentRef.createElement("dialog");
      dialog.className = "edit-dialog backup-history-dialog";
      dialog.setAttribute("aria-labelledby", "shared-batch-title");
      dialog.innerHTML = `<div class="edit-form"><header class="edit-dialog-header">
        <h3 id="shared-batch-title"></h3><button aria-label="Fenster schließen" class="edit-close" data-batch-action="close" type="button">×</button>
      </header><p class="edit-message info" data-batch-message role="status" aria-live="polite"></p>
      <div class="backup-history-scroll" data-batch-body></div><div class="edit-actions" data-batch-actions></div></div>`;
      documentRef.body.append(dialog);
      title = dialog.querySelector("#shared-batch-title");
      body = dialog.querySelector("[data-batch-body]");
      message = dialog.querySelector("[data-batch-message]");
      actions = dialog.querySelector("[data-batch-actions]");
      controller = createDialogController({ dialog, beforeClose: () => !batch?.action || batch.resultOnly, afterClose() {
        if (!controller.isOpen()) { body.replaceChildren(); batch?.trigger?.focus?.(); batch = null; }
      } });
      dialog.addEventListener("change", event => {
        const run = batch, checkbox = event.target.closest("[data-batch-entry]");
        if (!run || !checkbox || run.action || !current(run)) return;
        const row = run.entries[Number(checkbox.dataset.batchEntry)];
        if (!row || !selectable(run, row)) return;
        row.selected = checkbox.checked;
        renderActions(run);
        message.textContent = countText(run);
      });
      dialog.addEventListener("click", event => {
        const action = event.target.closest("[data-batch-action]")?.dataset.batchAction, run = batch;
        if (!run) return;
        const reject = event.target.closest("[data-batch-reject]");
        if (reject) {
          const row = run.entries[Number(reject.dataset.batchReject)];
          if (!run.action && !run.resultOnly && current(run) && canReject(run, row)) return rejectRecording(run, row);
          return;
        }
        if (action === "close") { controller.close("button"); return; }
        if (action === "stop" && ["prepare", "apply"].includes(run.action) && !run.stop) {
          run.stop = true;
          run.abort?.abort();
          message.textContent = run.action === "prepare" ? "Prüfung wird angehalten…" : "Nach der gerade bearbeiteten Art wird angehalten…";
          renderActions(run);
          return;
        }
        if (run.action || run.resultOnly || !current(run)) return;
        if (action === "select-all" || action === "clear") {
          for (const row of run.entries) if (selectable(run, row)) row.selected = action === "select-all";
          render(run);
        }
        if (action === "prepare" || action === "apply") return execute(run, action);
        if (action === "choices" && !run.requireReload) {
          run.entries = entriesFor(run.mode); run.review = false; run.notice = ""; run.error = false;
          render(run);
        }
      });
    }

    const selectable = (run, row) => !row.blocked && (run.review ? row.status === "review" : row.status !== "saved" && row.status !== "pending");
    const chosen = run => run.entries.filter(row => selectable(run, row) && row.selected);
    const blockedCount = run => run.entries.filter(row => row.blocked).length;
    function countText(run) {
      if (run.review) return `${chosen(run).length} Vorschläge zur Übernahme ausgewählt.`;
      const blocked = blockedCount(run), available = run.entries.length - blocked;
      if (!available && blocked) return "Derzeit kann keine dieser Arten geprüft werden. Die Gründe stehen in der Liste.";
      return `${chosen(run).length} von ${available} Arten zur Prüfung ausgewählt.`
        + (blocked ? ` ${blocked} ${blocked === 1 ? "Art wartet" : "Arten warten"} auf Abgleich oder Konfliktklärung.` : "");
    }
    const labels = { checking: "Wird geprüft", review: "Vorschlag zur Übernahme", unchanged: "Keine Änderungen",
      incomplete: "Prüfung offen", error: "Fehler bei der Prüfung", pending: "Abgleich prüfen",
      applying: "Wird abgeglichen", saved: "Als Arbeitsfassung abgeglichen", stopped: "Prüfung angehalten",
      rejecting: "Tonvorschlag wird abgelehnt", rejected: "Tonvorschlag abgelehnt" };
    const displayField = key => batchFileLabels[key.replace(/^assets\.files\./, "")] || ({
      URLSlug: "Artadresse", "IUCN-Zuordnung": "IUCN-Zuordnung", Status: "Gefährdungsstatus", Trend: "Bestandstrend",
      Family: "Familie", Order: "Ordnung", Class: "Klasse", Phylum: "Stamm", Kingdom: "Reich",
      credits: "Quellenangaben der Tierstimme", assessmentBinding: "IUCN-Bewertung", generatedGeneral: "Allgemeine Angaben",
    }[key.replace(/^generated\.|^assets\.|^editorial\./, "")] ?? key.replace(/^generated\./, ""));
    const displayValue = value => value === null ? "–" : typeof value === "object"
      ? `${(value.bytes / 1024).toLocaleString("de-DE", { maximumFractionDigits: 1 })} KiB · ${value.mimeType}` : String(value);
    const validValue = value => value === null || typeof value === "string" || value && Number.isSafeInteger(value.bytes) && typeof value.mimeType === "string";
    const hasSoundProposal = proposal => proposal?.changes.some(change => change.field === "assets.files.sound.mp3"
      && change.after && typeof change.after === "object");

    function renderPreview(run, row, index) {
      const proposal = row.proposal;
      if (!proposal || row.status === "saved") return "";
      const files = proposal.candidateId ? proposal.changes.flatMap(({ field, after }) => {
        const slot = field.replace(/^assets\.files\./, "");
        if (!field.startsWith("assets.files.") || !Object.hasOwn(batchFileLabels, slot) || !after || typeof after !== "object") return [];
        const url = escapeHtml(`${endpoint(row.id)}/${proposal.candidateId}/file/${slot}?scope=${encodeURIComponent(run.scope)}`);
        const label = escapeHtml(batchFileLabels[slot]);
        return [slot === "sound.mp3" ? `<p><audio controls preload="none" aria-label="${label}" src="${url}"></audio></p>
          ${canReject(run, row) ? `<button class="edit-control danger" type="button" data-batch-reject="${index}"${run.action ? " disabled" : ""}>Tonvorschlag ablehnen und weitersuchen</button>` : ""}`
          : `<details><summary>${label} ansehen</summary><img class="species-portrait-image" src="${url}" alt="${label}" loading="lazy"></details>`];
      }).join("") : "";
      const changes = proposal.changes;
      return changes.length || proposal.issues.length ? `<details><summary>Änderungen und Hinweise anzeigen</summary>
        ${proposal.issues.length ? `<ul>${proposal.issues.map(issue => `<li>${escapeHtml(issue.message)}</li>`).join("")}</ul>` : ""}
        ${changes.length ? `<table class="backup-history-table"><thead><tr><th scope="col">Feld</th><th scope="col">Bisher</th><th scope="col">Vorschlag</th></tr></thead>
          <tbody>${changes.map(change => `<tr><th scope="row">${escapeHtml(displayField(change.field))}</th>
          <td>${escapeHtml(displayValue(change.before))}</td><td>${escapeHtml(displayValue(change.after))}</td></tr>`).join("")}</tbody></table>` : ""}
        ${files}</details>` : "";
    }

    function renderActions(run) {
      const closable = button("Fenster schließen", "close", "", Boolean(run.action && !run.resultOnly));
      if (run.resultOnly || run.action === "reject") { actions.innerHTML = closable; return; }
      if (run.action) {
        actions.innerHTML = closable + button(run.action === "prepare" ? "Prüfung anhalten" : "Nach dieser Art anhalten", "stop",
          "edit-preview-button", run.stop);
        return;
      }
      const rows = run.entries.filter(row => selectable(run, row));
      const selection = rows.length ? button(run.review ? "Alle Vorschläge auswählen" : "Alle Arten auswählen", "select-all", "", rows.every(row => row.selected))
        + button("Auswahl aufheben", "clear", "", rows.every(row => !row.selected)) : "";
      actions.innerHTML = closable + selection + (run.review ? button("Neue Auswahl prüfen", "choices", "", run.requireReload)
        + button("Ausgewählte Vorschläge abgleichen", "apply", "edit-save-button", !chosen(run).length)
        : button("Ausgewählte Arten prüfen", "prepare", "edit-preview-button", !chosen(run).length));
    }

    function render(run) {
      message.textContent = run.notice || countText(run);
      message.className = `edit-message ${run.error ? "error" : "info"}`;
      body.innerHTML = run.entries.length ? `<table class="backup-history-table"><thead><tr><th scope="col">Auswahl</th><th scope="col">Art</th><th scope="col">Ergebnis</th></tr></thead>
        <tbody>${run.entries.map((row, index) => `<tr><td>${selectable(run, row) ? `<input type="checkbox" data-batch-entry="${index}"
          aria-label="${escapeHtml(row.name)} auswählen"${row.selected ? " checked" : ""}${run.action ? " disabled" : ""}>` : ""}</td>
          <th scope="row">${escapeHtml(row.name)}</th><td>${escapeHtml(row.blocked ? "Prüfung wartet" : labels[row.status] ?? "Auswahl")}
          ${row.blocked || row.message ? `<p>${escapeHtml(row.blocked || row.message)}</p>` : ""}${run.review ? renderPreview(run, row, index) : ""}</td></tr>`).join("")}</tbody></table>`
        : "<p>Für diese Auswahl gibt es aktuell keine bearbeitbaren Arten.</p>";
      renderActions(run);
    }

    async function prepare(run, row, mode = run.mode) {
      row.status = "checking";
      const abort = new AbortController();
      run.abort = abort;
      const result = await post(run, row, "prepare", { expectedRevision: row.revision, expectedEditRevision: row.editRevision, mode }, abort.signal);
      if (!current(run) || run.stop) return;
      if (result?.mode !== mode || typeof result.complete !== "boolean" || !Array.isArray(result.changes) || !Array.isArray(result.issues)
        || !result.changes.every(change => typeof change?.field === "string" && [change.before, change.after].every(validValue))
        || !result.issues.every(issue => typeof issue?.message === "string" && typeof issue.blocking === "boolean")
        || result.rejectableSound !== undefined && (result.rejectableSound !== true || !result.candidateId || !hasSoundProposal(result))
        || result.complete && result.issues.some(issue => issue.blocking)
        || result.candidateId !== null && (!boundHash(result.candidateId) || !boundHash(result.targetDataHash) || !result.complete || !result.changes.length)
        || result.complete && result.changes.length && !result.candidateId) {
        throw new Error("Der Vorschlag konnte nicht eindeutig bestätigt werden.");
      }
      row.proposal = result;
      row.status = result.candidateId ? "review" : result.complete ? "unchanged" : "incomplete";
    }

    async function apply(run, row) {
      if (!matchesVisibleRevision(run, row)) throw new Error("Die Artfassung hat sich geändert. Bitte den Vorschlag erneut prüfen.");
      row.status = "applying";
      const { candidateId, targetDataHash } = row.proposal;
      const staged = await post(run, row, "stage", { candidateId, targetDataHash });
      if (!current(run)) return;
      if (staged?.candidateId !== candidateId || staged.state !== "queued" || typeof staged.changeId !== "string") {
        throw new Error("Die Vormerkung konnte nicht eindeutig bestätigt werden.");
      }
      const synced = await post(run, row, "sync", { changeId: staged.changeId });
      if (!current(run)) return;
      if (synced?.changeId !== staged.changeId || synced.speciesId !== row.id
        || typeof synced.acceptedRevision !== "string" || typeof synced.currentRevision !== "string"
        || ![synced.confirmedFiles, synced.supersededFiles].every(count => Number.isSafeInteger(count) && count >= 0 && count <= 4)) {
        throw new Error("Der Abgleich konnte nicht eindeutig bestätigt werden.");
      }
      row.status = "saved";
      const files = synced.confirmedFiles ? `${synced.confirmedFiles} ${synced.confirmedFiles === 1 ? "Artdatei" : "Artdateien"} bestätigt. ` : "";
      row.message = files + (synced.supersededFiles ? `${synced.supersededFiles} Dateien wurden inzwischen durch eine neuere Fassung ersetzt.` : "")
        + (synced.acceptedRevision !== synced.currentRevision ? " Für diese Art liegt bereits eine neuere Fassung vor." : "");
    }

    function clearResults(run, text = "Projektanmeldung oder Artbestand geändert. Bitte das Fenster schließen und die Arten erneut auswählen.") {
      run.resultOnly = true; run.entries = [];
      body.replaceChildren();
      message.textContent = text; message.className = "edit-message error";
      renderActions(run);
    }

    async function showReloadFailure(run, rejectedRow) {
      if (run !== batch || !controller.isOpen() || run.resultOnly) return;
      const receipts = run.entries.filter(row => row.status === "saved" || row === rejectedRow);
      const reloadNotice = "Der angezeigte Bestand konnte nicht erneut geladen werden.";
      body.replaceChildren();
      message.textContent = reloadNotice;
      let confirmed = false;
      if (receipts.length && sameReceiptSession(run)) {
        const first = receipts[0];
        try {
          // The full list is unavailable. Check the current project and edit rights through the normal per-art read.
          const species = await fetchJson(`/api/shared-project/species/${encodeURIComponent(first.id)}`);
          confirmed = species?.id === first.id && species.source === "shared-project"
            && species.sourceScope === run.scope && species.canEdit === true;
        } catch { /* without confirmation, keep former project rows out of the display */ }
      }
      run.action = null;
      if (run !== batch || !controller.isOpen() || run.resultOnly) return;
      if (!sameReceiptSession(run)) { clearResults(run); return; }
      if (!confirmed) { clearResults(run, reloadNotice); return; }
      run.resultOnly = true; run.entries = receipts; run.error = true;
      const saved = receipts.filter(row => row.status === "saved").length;
      const confirmedResult = rejectedRow ? "Tonvorschlag abgelehnt." : `${saved} ${saved === 1 ? "Art" : "Arten"} als Arbeitsfassung abgeglichen.`;
      run.notice = `${confirmedResult} ${reloadNotice} Bitte den Bestand erneut laden.`;
      render(run);
    }

    async function reloadAfterCommit(run, rejectedRow) {
      run.reloading = true;
      try {
        let snapshot;
        try { snapshot = await loadData({ reload: true }); }
        catch { snapshot = null; }
        if (snapshot === null) {
          run.reloadFailureStatus = state.workspaceStatus;
          await showReloadFailure(run, rejectedRow);
        }
        return snapshot;
      } finally { run.reloading = false; }
    }

    async function rejectRecording(run, row) {
      const proposed = row.proposal, active = () => current(run);
      const savedNotice = "Eine vorhandene Aufnahme bleibt erhalten.";
      let attempted = false, rejected = false;
      run.action = "reject"; run.stop = false; run.error = false;
      renderActions(run);
      try {
        const confirmed = await showQuickConfirm({ title: "Tonvorschlag ablehnen und weitersuchen?",
          message: `Die vorgeschlagene Quelle wird ausgeschlossen. ${savedNotice}`,
          confirmLabel: "Ablehnen und weitersuchen", danger: true });
        if (!confirmed || !active()) return;
        attempted = true; row.selected = false; row.proposal = null;
        if (!matchesVisibleRevision(run, row)) throw new Error("Die Artfassung hat sich geändert.");
        row.status = "rejecting"; row.message = ""; run.notice = "";
        render(run);
        const payload = { sourceScope: run.scope, expectedRevision: row.revision, type: "sound", action: "reject-proposed-source",
          candidateId: proposed.candidateId, targetDataHash: proposed.targetDataHash };
        const request = (phase, value) => fetchJson(`/api/shared-project/species/${encodeURIComponent(row.id)}/media-maintenance/${phase}`,
          { method: "POST", body: JSON.stringify(value) });
        const preview = await request("preview", payload);
        if (!active()) return;
        if (preview?.revision !== row.revision || !boundHash(preview.confirmation) || !Array.isArray(preview.needsBackup) || preview.needsBackup.length
          || !matchesVisibleRevision(run, row)) throw new Error("Die Vorschau konnte für die aktuelle Artfassung nicht bestätigt werden.");
        const saved = await request("save", { ...payload, confirmation: preview.confirmation });
        if (!active()) return;
        if (saved?.applied !== true || saved.speciesId !== row.id || saved.type !== payload.type || saved.action !== payload.action
          || !validRevision(saved.revision) || saved.revision === row.revision) throw new Error("Die Ablehnung wurde nicht eindeutig bestätigt.");
        rejected = true; row.status = "rejected"; row.message = savedNotice;
        render(run);
        const snapshot = await reloadAfterCommit(run, row);
        if (snapshot === null || !active()) return;
        const fresh = snapshot?.species?.find(species => species.id === row.id && species.sourceScope === run.scope
          && species.revision === saved.revision && boundHash(species.editRevision) && species.canEdit === true
          && !species.localPending && !species.localConflict);
        if (!fresh) {
          run.requireReload = true;
          row.message = `${savedNotice} Bitte den Serverstand lesen und diese Art für die nächste Suche erneut prüfen.`;
          return;
        }
        row.revision = fresh.revision; row.editRevision = fresh.editRevision;
        if (!matchesVisibleRevision(run, row)) throw new Error("Die bestätigte Artfassung konnte nicht erneut gebunden werden.");
        run.action = "prepare";
        const search = prepare(run, row, "nc-sounds");
        run.notice = `${row.name} · Weitere Tonaufnahme wird gesucht…`;
        render(run);
        await search;
        if (!active()) return;
        if (run.stop) row.status = "stopped";
        row.message = `Tonvorschlag abgelehnt. ${savedNotice}`;
        if (run.stop) row.message += " Die nächste Suche wurde angehalten.";
        else if (!hasSoundProposal(row.proposal)) row.message += " Keine weitere Tonaufnahme vorgeschlagen.";
        run.notice = "";
      } catch (error) {
        if (!active()) return;
        run.error = !run.stop;
        if (attempted) {
          if (!rejected) run.requireReload = true;
          row.status = rejected ? "rejected" : "pending";
          row.message = rejected ? `${savedNotice} ${run.stop ? "Die nächste Suche wurde angehalten." : "Die nächste Suche konnte nicht abgeschlossen werden."}`
            : "Ablehnung nicht bestätigt. Bitte den Serverstand lesen und diese Art erneut prüfen.";
          if (!run.stop && error.message) row.message += ` ${error.message}`;
          run.notice = "";
        } else run.notice = error.message;
      } finally {
        run.action = null; run.abort = null;
        if (run === batch && controller.isOpen() && !run.resultOnly) {
          if (active()) render(run); else clearResults(run);
        }
      }
    }

    async function execute(run, action) {
      const preparing = action === "prepare", rows = chosen(run);
      if (!rows.length || run.review === preparing) return;
      run.action = action; run.stop = false; run.error = false;
      let completed = 0;
      for (const row of rows) {
        if (!current(run) || run.stop) break;
        row.proposal = preparing ? null : row.proposal;
        row.message = "";
        const operation = preparing ? prepare(run, row) : apply(run, row);
        run.notice = `${completed + 1} von ${rows.length} · ${row.name}`;
        render(run);
        try {
          await operation;
          if (preparing && run.stop) row.status = "stopped";
        } catch (error) {
          if (!current(run)) break;
          row.status = preparing ? run.stop ? "stopped" : "error" : "pending";
          row.message = run.stop && preparing ? "" : error.message || "Anfrage nicht bestätigt.";
          if (!preparing) row.message += " Bitte die Art und wartende Änderungen im Artbestand prüfen.";
          if (error.status === 401 || error.status === 403 || ["online_required", "species_source_access_required"].includes(error.code)) run.stop = true;
        } finally { row.selected = false; run.abort = null; }
        completed += 1;
      }
      if (current(run) && !preparing && completed) {
        if (await reloadAfterCommit(run) === null) return;
      }
      run.action = null;
      if (run !== batch || !controller.isOpen()) return;
      if (!current(run)) {
        clearResults(run); return;
      }
      if (preparing) {
        run.review = true;
        for (const row of run.entries) row.selected = false;
        const proposals = run.entries.filter(row => row.status === "review").length;
        const unclear = run.entries.filter(row => row.status === "incomplete" || row.status === "error").length;
        run.notice = `${run.stop ? "Prüfung angehalten." : "Prüfung abgeschlossen."} ${proposals} Vorschläge zur Prüfung verfügbar.`
          + (unclear ? ` Bei ${unclear} Arten ist die Prüfung offen.` : "");
      } else {
        const saved = rows.filter(row => row.status === "saved").length, pending = rows.filter(row => row.status === "pending").length;
        run.notice = `${run.stop ? "Nach der letzten bearbeiteten Art angehalten." : "Abgleich beendet."} ${saved} von ${rows.length} ausgewählten Arten abgeglichen.`
          + (pending ? ` ${pending} nicht eindeutig bestätigt.` : "");
        run.error ||= Boolean(pending);
      }
      render(run);
    }

    return Object.freeze({
      stateChanged() {
        const run = batch;
        if (!run || !controller.isOpen() || !run.entries.length || (run.resultOnly ? sameReceiptSession(run) : current(run))) return;
        if (run.reloading && sameWorkspace(run) && temporaryUnavailable()) body.replaceChildren();
        else clearResults(run);
      },
      open(mode, trigger) {
        if (!accessible() || !Object.hasOwn(batchModes, mode) || batch?.action) return false;
        init();
        batch = { mode, trigger, scope: scope(), epoch: state.workspaceEpoch, sessionToken: state.sessionToken,
          entries: entriesFor(mode), review: false, notice: "" };
        title.textContent = batchModes[mode].label;
        render(batch);
        controller.open();
        return true;
      },
    });
  }

  function createSharedSpeciesLifecycleController({
    state, elements, documentRef = global.document, fetchJson, createDialogController, showQuickConfirm, loadData, escapeHtml, formatDate,
  }) {
    let bound = false, active = null, busy = false, generation = 0, proposal = null;
    let dialog, controller, title, body, message, actions;
    const workspaceScope = () => state.workspace === "shared-project" ? state.workspaceStatus?.sourceScope : undefined;
    const selected = () => state.species.find(species => species.id === state.selectedId);
    const current = (context) => context && context === active && controller.isOpen() && workspaceScope() === context.scope
      && state.editMode && (context.mode === "archives" || selected()?.id === context.id && selected()?.revision === context.revision);
    const currentLocal = (context) => current(context) && selected()?.canEdit && selected()?.editRevision === context.editRevision;
    const route = id => `/api/shared-project/species/${encodeURIComponent(id)}`;
    const archiveBinding = context => ({ sourceScope: context.scope, expectedEditRevision: context.editRevision });
    const restoreLocalLabel = "Als gemeinsame Änderung vormerken";
    const date = value => value ? (formatDate?.(value) ?? value).replace(/^Report /, "") : "Datum nicht belegt";
    const value = input => input && typeof input === "object" ? JSON.stringify(input) : String(input ?? "–");
    const scientificKey = name => typeof name === "string" ? name.trim().replace(/\s+/g, " ").toLowerCase() : "";

    function setMessage(text, type = "info") {
      message.textContent = text;
      message.className = `edit-message ${type}`;
      message.hidden = !text;
    }
    function actionButton(label, html, css = "edit-preview-button") {
      return `<button class="edit-control ${css}" type="button" ${html}>${escapeHtml(label)}</button>`;
    }
    function footer(html = "") {
      actions.innerHTML = `${actionButton("Fenster schließen", "data-lifecycle-close", "")}${html}`;
    }
    function init() {
      if (dialog) return;
      dialog = documentRef.createElement("dialog");
      dialog.className = "edit-dialog backup-history-dialog";
      dialog.setAttribute("aria-labelledby", "shared-lifecycle-title");
      dialog.innerHTML = `<div class="edit-form">
        <header class="edit-dialog-header"><h3 id="shared-lifecycle-title"></h3>
          <button aria-label="Fenster schließen" class="edit-close" data-lifecycle-close type="button">×</button>
        </header>
        <p class="edit-message info" data-lifecycle-message role="status" aria-live="polite"></p>
        <div class="backup-history-scroll" data-lifecycle-body></div><div class="edit-actions" data-lifecycle-actions></div>
      </div>`;
      documentRef.body.append(dialog);
      title = dialog.querySelector("#shared-lifecycle-title");
      body = dialog.querySelector("[data-lifecycle-body]");
      message = dialog.querySelector("[data-lifecycle-message]");
      actions = dialog.querySelector("[data-lifecycle-actions]");
      controller = createDialogController({ dialog, beforeClose: () => !busy, afterClose() {
        if (!controller.isOpen()) { active?.trigger?.focus?.(); active = null; proposal = null; generation++; }
      } });
      dialog.addEventListener("click", event => {
        if (event.target.closest("[data-lifecycle-close]")) controller.close("button");
        if (event.target.closest("[data-lifecycle-confirm]")) void apply();
        if (event.target.closest("[data-lifecycle-refresh]")) void load();
        if (event.target.closest("[data-lifecycle-more]")) void load(active?.next);
        if (event.target.closest("[data-lifecycle-local-history]")) void loadLocalHistory();
        const localStand = event.target.closest("[data-lifecycle-local-stand]");
        if (localStand) void readLocalStand(Number(localStand.dataset.lifecycleLocalStand));
        const history = event.target.closest("[data-lifecycle-history]"), archive = event.target.closest("[data-lifecycle-archive]");
        if (history) {
          const item = active?.entries?.[Number(history.dataset.lifecycleHistory)];
          if (item) void preview(active.id, "restore-version", active.revision, item);
        }
        if (archive) {
          const item = active?.entries?.[Number(archive.dataset.lifecycleArchive)];
          if (item) void preview(item.id, "restore-archive", item.revision);
        }
      });
    }

    function open(mode, trigger) {
      const scope = workspaceScope(), species = selected();
      if (!scope || !state.editMode || mode !== "archives" && (!species?.revision || !species.canEdit)) return;
      init();
      if (busy) return;
      generation++;
      active = { mode, scope, id: species?.id, revision: species?.revision, editRevision: species?.editRevision, entries: [], next: null, trigger };
      dialog.className = mode === "archive" ? "edit-dialog delete-dialog" : "edit-dialog backup-history-dialog";
      title.textContent = mode === "archive" ? `${species.germanName} archivieren`
        : `${labels[mode]}${mode === "history" ? ` · ${species.germanName}` : ""}`;
      body.replaceChildren(); footer(); setMessage("");
      proposal = null;
      controller.open();
      if (mode === "archive") void preview(species.id, mode, species.revision);
      else void load();
    }

    function renderList(context) {
      const history = context.mode === "history";
      body.innerHTML = context.entries.length ? `<table class="backup-history-table">
        <thead><tr><th scope="col">${history ? "Stand" : "Art"}</th><th scope="col">Datum</th><th scope="col">Auswahl</th></tr></thead>
        <tbody>${context.entries.map((item, index) => `<tr>
          <td><strong>${escapeHtml(history ? `${kindLabels[item.kind] ?? "Bearbeitungsstand"} · Fassung ${item.ordinal}` : item.germanName || item.scientificName)}</strong></td>
          <td>${escapeHtml(date(history ? item.createdAt : item.archivedAt))}</td>
          <td>${history ? actionButton("Stand prüfen", `data-lifecycle-history="${index}"`)
      : actionButton("Wiederherstellung prüfen", `data-lifecycle-archive="${index}"`)}</td>
        </tr>`).join("")}</tbody></table>` : history
        ? "<p>Keine gesicherten Bearbeitungsstände mit abweichenden Angaben vorhanden.</p>" : "<p>Keine archivierten Arten vorhanden.</p>";
      footer(actionButton("Aktualisieren", "data-lifecycle-refresh")
        + (context.next ? actionButton("Weitere laden", "data-lifecycle-more") : "")
        + (history ? actionButton("Frühere lokale Stände", "data-lifecycle-local-history") : ""));
    }

    async function loadLocalHistory() {
      const context = active;
      if (!currentLocal(context) || busy || context.mode !== "history") return;
      const ticket = ++generation;
      proposal = null;
      context.localEntries = null;
      body.replaceChildren();
      footer(actionButton("Zur Liste", "data-lifecycle-refresh", ""));
      setMessage("Frühere lokale Bearbeitungsstände werden gelesen…");
      try {
        const result = await fetchJson(`${route(context.id)}/local-history?${new URLSearchParams(archiveBinding(context))}`);
        if (!currentLocal(context) || ticket !== generation) return;
        if (!isSameLocalArt(context, result) || !Array.isArray(result.backups)) {
          setMessage("Frühere lokale Bearbeitungsstände lassen sich dieser Art nicht eindeutig zuordnen.", "warning");
          return;
        }
        context.localEntries = result.backups;
        body.innerHTML = result.backups.length ? `<table class="backup-history-table">
          <thead><tr><th scope="col">Stand auf diesem PC</th><th scope="col">Datum</th><th scope="col">Auswahl</th></tr></thead>
          <tbody>${result.backups.map((item, index) => `<tr><th scope="row">${escapeHtml(kindLabels[item.kind] ?? "Bearbeitungsstand")}</th>
          <td>${escapeHtml(date(item.createdAt))}</td><td>${item.available && item.backupId
    ? actionButton("Stand prüfen", `data-lifecycle-local-stand="${index}"`) : escapeHtml(item.unavailableReason || "Nicht geprüft")}</td></tr>`).join("")}</tbody></table>`
          : "<p>Auf diesem PC sind keine früheren Bearbeitungsstände für diese Art gespeichert.</p>";
        setMessage("Es werden eindeutig zuordenbare Sicherungen auf diesem PC angezeigt. Die Originale bleiben erhalten.");
      } catch (error) {
        if (currentLocal(context) && ticket === generation) {
          setMessage(error.message || "Die lokalen Bearbeitungsstände konnten nicht gelesen werden.", "error");
        }
      }
    }

    function isSameLocalArt(context, { species, sourceScope, editRevision } = {}) {
      const scientificName = scientificKey(selected()?.scientificName);
      return sourceScope === context.scope && editRevision === context.editRevision && Boolean(scientificName)
        && species?.id === context.id && scientificKey(species.scientificName) === scientificName;
    }

    function localChangeTable(changes, afterLabel) {
      return `<table class="backup-history-table">
        <thead><tr><th scope="col">Angabe</th><th scope="col">Gemeinsamer Wert</th><th scope="col">${escapeHtml(afterLabel)}</th></tr></thead>
        <tbody>${changes.map(change => `<tr><th scope="row">${escapeHtml(change.label ?? change.field)}</th>
        <td>${escapeHtml(value(change.before))}</td><td>${escapeHtml(value(change.after))}</td></tr>`).join("")}</tbody></table>`;
    }

    async function readLocalStand(index) {
      const context = active, entry = context?.localEntries?.[index];
      if (!currentLocal(context) || busy || context.mode !== "history" || !entry?.available || !entry.backupId) return;
      const ticket = ++generation;
      proposal = null;
      footer(actionButton("Zur Liste der lokalen Stände", "data-lifecycle-local-history", ""));
      setMessage("Lokaler Stand wird gelesen…");
      try {
        const result = await fetchJson(`${route(context.id)}/local-history/preview`, {
          method: "POST", body: JSON.stringify({ ...archiveBinding(context), kind: entry.kind, backupId: entry.backupId }),
        });
        if (!currentLocal(context) || ticket !== generation) return;
        if (!isSameLocalArt(context, result) || result.backup?.kind !== entry.kind || result.backup?.backupId !== entry.backupId
            || !Array.isArray(result.changes) || !Array.isArray(result.warnings)) throw new Error("Die Vorschau gehört nicht zum gewählten lokalen Stand.");
        const actionable = typeof result.token === "string" && result.token && Array.isArray(result.review) && result.review.length > 0;
        if (actionable) proposal = { id: context.id, token: result.token, effects: result.warnings, action: "restore-local-version" };
        body.innerHTML = (result.changes.length ? localChangeTable(result.changes, "Archivwert") : "<p>In diesem Stand sind keine anzeigbaren Werte vorhanden.</p>")
          + (actionable ? `<h4>Vorschau der gemeinsamen Änderungen</h4>${localChangeTable(result.review, "Nach der Übernahme")}` : "")
          + `<ul>${result.warnings.map(warning => `<li>${escapeHtml(warning)}</li>`).join("")}</ul>`;
        footer(actionButton("Zur Liste der lokalen Stände", "data-lifecycle-local-history", "")
          + (actionable ? actionButton(restoreLocalLabel, "data-lifecycle-confirm", "edit-save-button") : ""));
        setMessage("Die Vorschau selbst ändert den gemeinsamen Stand nicht.");
      } catch (error) {
        if (currentLocal(context) && ticket === generation) setMessage(error.message, "error");
      }
    }

    async function load(cursor) {
      const context = active;
      if (!current(context) || busy || context.mode === "archive") return;
      const ticket = ++generation, history = context.mode === "history";
      context.localEntries = null;
      proposal = null;
      setMessage(history ? "Bearbeitungsstände werden gelesen…" : "Gelöschte Arten werden gelesen…");
      footer();
      try {
        const url = history ? `${route(context.id)}/history` : "/api/shared-project/species-archives";
        const result = await fetchJson(cursor ? `${url}?${new URLSearchParams({ [history ? "before" : "after"]: cursor })}` : url);
        if (!current(context) || ticket !== generation) return;
        if (result.sourceScope !== context.scope || history && (context.id !== result.species?.id || context.revision !== result.species?.revision)) {
          throw new Error("Die Art oder Projektanmeldung wurde geändert. Bitte den Artbestand neu laden und das Fenster erneut öffnen.");
        }
        const incoming = history ? result.backups : result.archives;
        if (!Array.isArray(incoming)) throw new Error("Die Liste konnte nicht vollständig geprüft werden.");
        context.entries = cursor ? [...context.entries, ...incoming] : incoming;
        context.next = history ? result.nextBefore : result.nextAfter;
        renderList(context);
        setMessage(history ? "Wähle einen Stand für die Vorschau." : "Gelöschte Arten können als Arbeitsfassung wiederhergestellt werden.");
      } catch (error) {
        if (!current(context) || ticket !== generation) return;
        renderList(context);
        setMessage(error.message, "error");
      }
    }

    async function preview(id, action, expectedRevision, version = {}) {
      const context = active;
      if (!current(context) || busy) return;
      const ticket = ++generation;
      proposal = null;
      footer();
      setMessage("Auswirkungen werden geprüft…");
      try {
        const result = await fetchJson(`${route(id)}/lifecycle/preview`, { method: "POST", body: JSON.stringify({
          action, expectedRevision, sourceScope: context.scope, revision: version.revision, kind: version.kind,
        }) });
        if (!current(context) || ticket !== generation) return;
        if (result.species?.id !== id || result.action !== action || result.sourceScope !== context.scope || !result.token) {
          throw new Error("Die Vorschau gehört nicht zur ausgewählten Artaktion.");
        }
        proposal = result.applicable ? { ...result, id } : null;
        body.innerHTML = `<p><strong>${escapeHtml(action === "archive" ? result.species.scientificName : result.species.germanName || result.species.scientificName)}</strong></p>
          <div class="${action === "archive" ? "delete-effects" : ""}"><ul>${result.effects.map(effect => `<li>${escapeHtml(effect)}</li>`).join("")}</ul></div>
          ${result.changes.length ? `<table class="backup-history-table"><thead><tr><th scope="col">Angabe</th>
          <th scope="col">Heute</th><th scope="col">Nach Wiederherstellung</th></tr></thead><tbody>
          ${result.changes.map(change => `<tr><th scope="row">${escapeHtml(change.label)}</th>
          <td>${escapeHtml(value(change.before))}</td><td>${escapeHtml(value(change.after))}</td></tr>`).join("")}</tbody></table>` : ""}`;
        footer((context.mode !== "archive" ? actionButton("Zur Liste", "data-lifecycle-refresh", "") : "")
          + (proposal ? actionButton(labels[action], "data-lifecycle-confirm", action === "archive" ? "danger" : "edit-save-button") : ""));
        setMessage(proposal ? "Bitte die Vorschau prüfen und bestätigen." : "Keine Änderung erforderlich.", "success");
      } catch (error) {
        if (!current(context) || ticket !== generation) return;
        if (context.mode !== "archive") renderList(context);
        setMessage(error.message, "error");
      }
    }

    async function apply() {
      const plan = proposal, context = active;
      if (!plan || !current(context) || busy) return;
      const local = plan.action === "restore-local-version";
      if (local && !currentLocal(context)) return;
      busy = true;
      try {
        const label = local ? restoreLocalLabel : labels[plan.action];
        if (plan.action !== "archive" && showQuickConfirm && !await showQuickConfirm({
          eyebrow: "Bearbeitungsstände", title: label, message: plan.effects.join(" "), confirmLabel: label,
        })) return;
        if (!(local ? currentLocal(context) : current(context)) || proposal !== plan) return;
        proposal = null;
        footer();
        setMessage("Die geprüfte Artaktion wird gespeichert…");
        const result = await fetchJson(`${route(plan.id)}/${local ? "local-history/stage" : "lifecycle/apply"}`, { method: "POST",
          body: JSON.stringify({ token: plan.token, ...(local ? archiveBinding(context) : {}) }) });
        if (local ? result.species?.id !== plan.id || result.queued !== true : result.id !== plan.id || result.action !== plan.action) {
          throw new Error("Die Bestätigung gehört nicht zur gewählten Artaktion.");
        }
        state.notice = local ? "Historische Angaben vorgemerkt. Zum Übernehmen im Projekt bitte Änderungen abgleichen."
          : result.warning || (plan.action === "archive" ? "Art aus dem Artbestand gelöscht. Bearbeitungsstände und Dateien sind gesichert."
          : "Artstand als gemeinsame Arbeitsfassung wiederhergestellt.");
        busy = false;
        controller.close("programmatic");
        await loadData({ reload: true });
      } catch (error) {
        if (current(context)) {
          if (context.mode !== "archive") renderList(context);
          setMessage(error.message, "error");
        }
      } finally { busy = false; }
    }

    return Object.freeze({
      bind() {
        if (bound) return;
        bound = true;
        const batchActions = createSharedSpeciesBatchController({ state, documentRef, fetchJson, createDialogController, showQuickConfirm, loadData, escapeHtml });
        state.openSharedSpeciesBatch = batchActions.open;
        state.sharedSpeciesBatchStateChanged = batchActions.stateChanged;
        elements.detailPanel.addEventListener("click", event => {
          const action = event.target.closest("[data-shared-history-open], [data-shared-species-delete]");
          if (action) open(action.hasAttribute("data-shared-history-open") ? "history" : "archive", action);
        });
        const archives = elements.sharedArchivesButton || documentRef.querySelector("[data-shared-species-archives]");
        archives?.addEventListener("click", () => open("archives", archives));
      },
    });
  }

  global.SpeciesExplorerSharedSpeciesLifecycle = Object.freeze({ createSharedSpeciesLifecycleController, createSharedSpeciesBatchController });
})(globalThis);
