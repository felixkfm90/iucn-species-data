(function initializeSharedImport(global) {
  "use strict";
  function createInitialProjectImportController({ root, fetchJson, confirmAction, hasUnsavedChanges = () => false,
    refreshProject = async () => {}, canEdit: editingAllowed = () => true, documentRef = global.document } = {}) {
    if (!root || typeof fetchJson !== "function" || typeof confirmAction !== "function") throw new TypeError("Importbereich, geschützte API und Bestätigung sind erforderlich.");
    const create = (tag, text) => { const node = documentRef.createElement(tag); if (text) node.textContent = text; return node; };
    const details = create("details"), summary = create("summary", "Öffentlichen Anfangsbestand übernehmen");
    const note = create("p", "Der geprüfte öffentliche Artbestand kann einmalig in das gemeinsame Projekt übernommen werden. Vorhandene Arten bleiben erhalten. Die Website wird dabei nicht verändert."), editorialSource = create("p");
    const label = create("label"), release = create("input"); release.type = "checkbox";
    label.append(release, create("span", "Neu übernommene Arten auch für Projektleser freigeben"));
    const prepare = create("button", "Übernahme zuerst prüfen"), apply = create("button", "Geprüfte Übernahme starten"), message = create("p");
    const media = create("button", "Artdateien für das Projekt bereitstellen"), mediaMessage = create("p");
    prepare.className = "edit-control edit-preview-button";
    apply.className = "edit-control edit-save-button";
    media.className = "edit-control edit-save-button";
    media.type = "button"; mediaMessage.setAttribute("role", "status"); mediaMessage.setAttribute("aria-live", "polite");
    prepare.type = "button"; apply.type = "button"; apply.disabled = true; message.setAttribute("role", "status"); message.setAttribute("aria-live", "polite");
    const listDetails = create("details"), list = create("ul"); listDetails.append(create("summary", "Betroffene Arten ansehen"), list);
    const comparison = create("details"), compare = create("button", "Gespeicherte Artbestände vergleichen"), comparisonMessage = create("p"), comparisonList = create("ul");
    const transition = create("section"), transitionList = create("ul");
    transition.hidden = true;
    transition.append(create("h4", "Arbeitsstände auf diesem PC"), transitionList);
    compare.className = "edit-control edit-preview-button";
    compare.type = "button"; comparisonMessage.setAttribute("role", "status");
    comparison.append(create("summary", "Lokal und gemeinsam vergleichen"),
      create("p", "Vergleicht Artkennungen, Grunddaten, Taxonomie, IUCN-Zuordnung und Artdateien. Abweichende Angaben und ausgewählte Artdateien kannst du für den gemeinsamen Bestand vormerken."),
      create("p", "Öffentliche Texte und Galerien vergleichst du bei der gemeinsamen Art über „Artseite vorbereiten“ → „Weitere Aktionen“ → „Öffentliche Artseite einlesen“. Die Übernahme bleibt ein eigener Schritt."),
      compare, comparisonMessage, comparisonList, transition);
    details.append(summary, note, editorialSource, label, prepare, apply, message, listDetails, media, mediaMessage); root.replaceChildren(comparison, details);
    let plan = null, working = false, running = false, available = false, admin = false, stopped = false, timer = null;
    let configuredSource = "public-catalog";
    let reconciliationControls = [];
    let projectKey = null, authorityKey = null, projectId, baseUrl, userId, generation = 0, refreshSequence = 0, messageKind = "";
    let modeGeneration = 0, observedEditing = readEditingMode();
    const post = (suffix, input = {}) => fetchJson(`/api/shared-project/import/${suffix}`, { method: "POST", body: JSON.stringify(input) });
    function readEditingMode() { try { return editingAllowed() === true; } catch { return false; } }
    function observeEditingMode() {
      const next = readEditingMode();
      if (next === observedEditing) return false;
      observedEditing = next; modeGeneration++; generation++; return true;
    }
    function editingModeChanged() { if (observeEditingMode()) controls(); }
    function draftsClear() { try { return hasUnsavedChanges() === false; } catch { return false; } }
    function writeAuthority() { observeEditingMode(); return !stopped && observedEditing && available && admin && !running; }
    function context() { return { generation, projectKey, source: configuredSource }; }
    function current(ticket) { observeEditingMode(); return !stopped && ticket.generation === generation
      && ticket.projectKey === projectKey && ticket.source === configuredSource; }
    function writable(ticket) { return current(ticket) && writeAuthority() && draftsClear(); }
    function belongsToPerson(value) { return !value || !Object.hasOwn(value, "preparedByUserId") || value.preparedByUserId === userId; }
    function ownPlan(value) { return Boolean(value) && value.projectId === projectId && value.baseUrl === baseUrl && belongsToPerson(value); }
    function setMessage(text, kind = "status") { message.textContent = text; messageKind = kind; }
    const mediaSize = bytes => `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 }).format(bytes / 1000000)} MB`;
    const mediaLabels = { "portrait.webp": "Artporträt", "map.jpg": "Verbreitungskarte", "sound.mp3": "Tonaufnahme", "spectrogram.webp": "Spektrogramm" };
    const mediaProblems = {
      normal_media_server_required: " Der Projektdienst benötigt zuerst ein Update.",
      normal_media_not_local: " Die gebundene Originaldatei fehlt auf diesem PC.",
      normal_media_changed: " Die Originaldatei stimmt nicht mehr mit der übernommenen Artfassung überein.",
      normal_media_review_changed: " Die Artfassung wurde inzwischen geändert. Bitte diese Art einzeln prüfen.",
      object_changed: " Der Projektdienst meldet eine geänderte Artfassung. Bitte den aktuellen Stand prüfen.",
      import_person_changed: " Bitte wieder mit dem vorbereitenden Projektkonto anmelden.",
    };
    const comparisonLabels = { localOnly: "Nur im lokalen Bestand", projectOnly: "Nur im gemeinsamen Bestand", different: "Abweichende Inhalte",
      identity: "Artzuordnung prüfen", catalogOnly: "Im gemeinsamen Bestand nur als Katalogdatensatz" };
    const comparisonFields = { input: "Artanlage", generated: "Fachdaten", taxonomy: "Taxonomie", assessment: "IUCN-Zuordnung", media: "Artdateien" };
    const transitionAreas = [
      ["creation", "Lokale Artanlagen", [["open", "offen"]]],
      ["transfer", "FN-Dateiänderungen auf diesem PC", [["files", "Datei", "Dateien"], ["species", "manuell geänderte Art", "manuell geänderte Arten"]]],
      ["localCaptions", "Lokal gespeicherte Bildtexte", [["drafts", "Entwurf", "Entwürfe"], ["approved", "freigegeben"], ["review", "erneut zu prüfen"]]],
      ["sharedCaptions", "Bildtextabgleich verknüpfter Seiten für diese Projektanmeldung", [["pending", "offen"], ["conflicts", "Konflikt", "Konflikte"]]],
      ["artPages", "Artseitenentwürfe", [["pending", "offen"], ["localOnly", "davon lokal ohne bestätigten Abgleich"], ["conflicts", "Konflikt", "Konflikte"],
        ["unassigned", "früherer Entwurf ohne Projektzuordnung", "frühere Entwürfe ohne Projektzuordnung"]]],
      ["localEditArchives", "Frühere lokale Bearbeitungsstände", [["files", "Sicherungsdatei", "Sicherungsdateien"],
        ["unclassified", "Eintrag ungeklärt", "Einträge ungeklärt"]]],
      ["localMediaArchives", "Frühere lokale Medienstände", [["folders", "Artordner"],
        ["unclassified", "Eintrag ungeklärt", "Einträge ungeklärt"]]],
    ];
    const inputLabels = { german: "Deutscher Name", english: "Englischer Name", genus: "Gattung", species: "Artname", size: "Größe",
      weight: "Gewicht", life_expectancy: "Lebenserwartung" };
    const taxonomyReferenceFields = new Set(["masterTaxonId", "taxonomyReference", "taxonomyBinding"]);
    const creditLabels = { recordist: "Aufnahme", source: "Quelle", license: "Lizenz", url: "Quellenadresse", location: "Ort" };
    const manualReviewProblems = {
      comparison_species_changed: "Die gemeinsame Art wurde geändert. Bitte die gespeicherten Artbestände erneut vergleichen.",
      comparison_manual_selection: "Die ausgewählten Werte haben sich geändert. Bitte erneut vergleichen.",
      comparison_manual_values_changed: "Die lokalen Werte oder der gemeinsame Stand stimmen nicht mehr mit der Vorschau überein. Bitte erneut vergleichen.",
      comparison_manual_review_unavailable: "Die lokalen Werte sind dieser Art nicht mehr eindeutig zugeordnet. Bitte erneut vergleichen.",
      comparison_pending_work: "Bitte wartende Projektänderungen und Konflikte vor der Übernahme abschließen.",
      comparison_media_prepare_failed: "Die ausgewählten lokalen Dateien konnten nicht geprüft werden. Bitte den Medienbereich der Art ansehen.",
      comparison_local_creation_exists: "Die Art, ihr Name oder ihr Medienordner ist im gemeinsamen Bestand bereits gebunden. Bitte erneut vergleichen.",
      comparison_local_creation_unconfirmed: "Die Anlage konnte nicht bestätigt werden. Bitte den gemeinsamen Stand lesen, bevor du erneut prüfst.",
      object_exists: "Die Art ist bereits vorhanden oder im gemeinsamen Bestand archiviert. Bitte den Bestand und „Gelöschte Arten“ prüfen.",
      local_species_adoption_media_conflict: "Im gemeinsamen Bestand liegen andere Dateien oder Quellenangaben vor. Bitte die Medien der Art einzeln prüfen.",
      local_species_adoption_changed: "Die lokalen Originaldateien oder ihre Zuordnung wurden inzwischen geändert. Bitte erneut vergleichen.",
      local_species_adoption_rejected_sound: "Diese Tonquelle wurde im gemeinsamen Bestand bereits abgelehnt.",
      species_local_media_replacement_server_required: "Der Projektdienst benötigt ein Update, bevor vorhandene Artdateien ausgetauscht werden können.",
      species_media_backup_unavailable: "Vor dem Austausch muss die bisherige Originaldatei vollständig im gemeinsamen Bestand gesichert sein.",
      no_changes: "Die ausgewählten Angaben stimmen im aktuellen Artstand bereits überein.",
    };
    function clearComparison() {
      reconciliationControls = [];
      comparisonList.replaceChildren();
      transitionList.replaceChildren();
      transition.hidden = true;
    }
    async function applyComparisonSelection(row, revision, selection, message) {
      if (working || !writeAuthority()) return;
      const ticket = context();
      if (!writable(ticket)) { message.textContent = "Bitte zuerst die offenen Formulareingaben abschließen."; return; }
      const checking = "Die Auswahl wird geprüft…";
      working = true; message.textContent = checking; controls();
      try {
        const preview = await post("compare-preview", { id: row.id, localId: row.localId ?? row.id, revision, ...selection });
        if (!writable(ticket)) return;
        const confirmation = { title: `Lokale Angaben für ${row.name} vormerken?`, confirmLabel: "Auswahl vormerken" };
        let changes;
        if (preview.newDraft) {
          confirmation.title = `${preview.newDraft.germanName} als gemeinsamen Entwurf übernehmen?`;
          confirmation.confirmLabel = "Entwurf übernehmen";
          changes = [preview.newDraft.scientificName, "Die geprüften lokalen Artangaben werden als gemeinsamer Entwurf übernommen."];
          if (preview.newDraft.normalFiles) changes.push(`${preview.newDraft.normalFiles} gebundene Artdateien kannst du anschließend in der Freigabevorschau zur Bereitstellung auswählen.`);
        } else if (preview.media) {
          const { label, bytes, previousBytes, replacesExisting } = preview.media;
          confirmation.title = replacesExisting ? `${label} für ${row.name} austauschen?` : `Lokale Dateien für ${row.name} vormerken?`;
          changes = [`${label} · Lokal: ${mediaSize(bytes)}`, replacesExisting
            ? `Gemeinsam: ${mediaSize(previousBytes)}. Die bisherige Fassung samt Dateien bleibt im Verlauf wiederherstellbar.`
            : "Die ausgewählten Originaldateien werden dem gemeinsamen Bestand hinzugefügt."];
          for (const { field, before, after } of preview.changes ?? []) {
            const credit = field.startsWith("assets.credits.") && creditLabels[field.slice("assets.credits.".length)];
            if (credit) changes.push(`${credit}\nGemeinsam: ${before || "Nicht erfasst"}\nLokal: ${after || "Nicht erfasst"}`);
          }
        } else changes = preview.changes.map(({ field, before, after }) => `${field}\nGemeinsam: ${before || "Nicht erfasst"}\nLokal: ${after}`);
        const accepted = await confirmAction({ ...confirmation,
          message: [...changes, preview.newDraft ? "Die interne Freigabe bleibt ein eigener Schritt." : "Der Abgleich und die Freigabe erfolgen getrennt."].join("\n\n") });
        if (!writable(ticket)) return;
        if (!accepted) { message.textContent = "Übernahme abgebrochen."; return; }
        const saved = await post("compare-stage", { confirmation: preview.confirmation, confirmed: true });
        if (!current(ticket) || saved?.queued !== true && saved?.created !== true) return;
        clearComparison();
        comparisonMessage.textContent = saved.created
          ? `${row.name} ${saved.recovered ? "wurde als passender gemeinsamer Entwurf bestätigt" : "liegt als gemeinsamer Entwurf vor"}.`
            + (saved.normalFiles ? " Unter „Aktuelle Fassung intern freigeben“ kannst du die gebundenen Artdateien bereitstellen." : "")
          : `Ausgewählte ${preview.media ? "Dateien sind" : "Angaben sind"} vorgemerkt. Im gemeinsamen Bestand kannst du die Änderungen abgleichen.`;
        await refreshProject();
      } catch (error) {
        if (current(ticket)) message.textContent = manualReviewProblems[error?.code]
          || "Die Übernahme ist nicht bestätigt. Bitte den gemeinsamen Stand und die wartenden Änderungen prüfen.";
      } finally {
        if (message.textContent === checking) message.textContent = "";
        working = false; controls();
      }
    }
    function manualSelection(row) {
      const panel = create("div"), fields = row.manualReview.fields;
      const submit = create("button", "Auswahl für diese Art prüfen"), message = create("p");
      submit.type = "button";
      submit.className = "edit-control edit-preview-button";
      message.setAttribute("role", "status");
      const inputs = fields.map(({ key, label, local, shared }) => {
        const wrapper = create("label"), field = create("input"), line = create("div");
        field.type = "checkbox";
        field.addEventListener("change", controls);
        wrapper.append(field, create("span", `${label} · Gemeinsam: ${shared || "Nicht erfasst"} · Lokal: ${local}`));
        line.append(wrapper); panel.append(line);
        return { key, field };
      });
      reconciliationControls.push({ submit, inputs });
      submit.addEventListener("click", () => {
        const selected = inputs.filter(({ field }) => field.checked).map(({ key }) => key);
        if (selected.length) return applyComparisonSelection(row, row.manualReview.revision, { selected }, message);
      });
      panel.append(submit, message);
      return panel;
    }
    function singleSelection(row, label, revision, selection) {
      const panel = create("div"), submit = create("button", label), message = create("p");
      submit.type = "button"; submit.className = "edit-control edit-preview-button";
      message.setAttribute("role", "status");
      reconciliationControls.push({ submit, inputs: null });
      submit.addEventListener("click", () => applyComparisonSelection(row, revision, selection, message));
      panel.append(submit, message); return panel;
    }
    function renderTransitionWork(work) {
      if (work === undefined) return;
      for (const [key, label, fields] of transitionAreas) {
        const entry = work?.[key];
        let status = "Stand derzeit unbekannt";
        if (entry?.state === "busy") status = "Arbeit läuft";
        if (entry?.state === "checked" && fields.every(([field]) => Number.isSafeInteger(entry[field]) && entry[field] >= 0)
          && (key !== "transfer" || typeof entry.pending === "boolean")) {
          status = fields.map(([field, singular, plural = singular]) => `${entry[field]} ${entry[field] === 1 ? singular : plural}`).join(" · ");
          if (key === "transfer" && !entry.pending) status = "Keine ausstehenden Dateiänderungen erkannt";
        }
        transitionList.append(create("li", `${label} · ${status}`));
      }
      transition.hidden = false;
    }
    function renderComparison({ counts, differences, sharedTaxonomyReferences = [], transitionWork, projectWork, otherProjectQueued, localComparisonIncomplete }) {
      comparisonMessage.textContent = localComparisonIncomplete
        ? "Der lokale Artbestand ist unvollständig. Die Arbeitsstände auf diesem PC lassen sich separat prüfen."
        : `${counts.local} lokal · ${counts.project} gemeinsam · ${counts.same} stimmen überein · ${differences.length} zur Prüfung`
          + (sharedTaxonomyReferences.length ? ` · ${sharedTaxonomyReferences.length} mit zusätzlicher Taxonomiereferenz` : "");
      if (projectWork) {
        const { queued, conflicts } = projectWork;
        comparisonMessage.textContent += ` · Projektwarteschlange: ${queued} · Konflikte: ${conflicts}.`;
        if (!localComparisonIncomplete) comparisonMessage.textContent += " Verglichen ist der bestätigte Serverstand.";
        comparisonMessage.textContent += " Bitte vor einer Übernahme offene Änderungen und Konflikte klären.";
      }
      if (Number.isSafeInteger(otherProjectQueued) && otherProjectQueued > 0) {
        comparisonMessage.textContent += ` · Wartende Änderungen aus anderen Projektanmeldungen auf diesem PC: ${otherProjectQueued}.`;
      }
      if (localComparisonIncomplete) { renderTransitionWork(transitionWork); return; }
      for (const row of differences) {
        const fields = row.fields?.map((field) => comparisonFields[field]).filter(Boolean).join(", ");
        const item = create("li", `${row.name} (${row.id}) · ${comparisonLabels[row.category] || "Bitte prüfen"}`
          + (fields ? ` · ${fields}` : "") + (row.relatedIds?.length ? ` · Weitere Kennungen ${row.relatedIds.join(", ")}` : ""));
        if (row.inputKeys?.length) {
          const inputFields = [...new Set(row.inputKeys.filter(key => !taxonomyReferenceFields.has(key)).map(key => inputLabels[key] ?? "Zusatzangaben"))];
          if (inputFields.length) item.append(create("p", `Abweichende Artangaben: ${inputFields.join(", ")}.`));
          if (row.inputKeys.some(key => taxonomyReferenceFields.has(key))) item.append(create("p", "Bitte die abweichende Taxonomiereferenz prüfen."));
          if (row.inputKeys.includes("german")) item.append(create("p", "Den deutschen Namen kannst du im Arteditor gezielt prüfen."));
        }
        if (row.manualReview?.fields?.length && typeof row.manualReview.revision === "string") item.append(manualSelection(row));
        if (typeof row.mediaReview?.revision === "string") {
          for (const group of row.mediaReview.groups) item.append(singleSelection(row,
            group.replacesExisting ? `Austausch prüfen · ${group.label}` : `${group.label} prüfen`, row.mediaReview.revision,
            { mediaGroup: group.key, ...(group.replacesExisting && { replaceExisting: true }) }));
        }
        if (row.newDraftReview === true) item.append(singleSelection(row, "Übernahme als Entwurf prüfen", undefined, { newDraft: true }));
        if (row.fields?.includes("media")) item.append(create("p",
          "Dateien prüfst du bei der Art über „Weitere Artaktionen“ → „Artvorschläge und lokaler Import“ → „Vorhandenen lokalen Artstand prüfen“. Unterschiedliche vorhandene Dateien kannst du hier im Vergleich einzeln prüfen."));
        if (row.fields?.includes("taxonomy")) item.append(create("p", "Taxonomieänderungen prüfst du im Taxonomiebereich der gemeinsamen Art."));
        comparisonList.append(item);
      }
      for (const { id, name } of sharedTaxonomyReferences) {
        comparisonList.append(create("li", `${name} (${id}) · Zusätzliche Taxonomiereferenz im gemeinsamen Bestand gespeichert.`));
      }
      renderTransitionWork(transitionWork);
    }
    function renderMedia() {
      const preview = ownPlan(plan) ? plan.media : null;
      media.hidden = mediaMessage.hidden = !preview;
      media.disabled = !preview || prepare.disabled;
      mediaMessage.textContent = "";
      if (!preview) return;
      const { files, species, bytes, run } = preview;
      const scope = `${files} Originaldateien aus ${species} übernommenen Arten · ${mediaSize(bytes)}.`;
      if (!run) mediaMessage.textContent = scope;
      else if (run.state === "running") mediaMessage.textContent = `${run.confirmedFiles} von ${files} Dateien bestätigt. Bereitstellung läuft.`;
      else if (run.state === "complete") mediaMessage.textContent = `${run.confirmedFiles} Dateien bestätigt.`
        + (run.changedFiles ? ` ${run.changedFiles} Dateien aus geänderten Artfassungen ausgelassen. Die betroffenen Arten sind in der Liste markiert.` : "");
      else mediaMessage.textContent = `${run.confirmedFiles} Dateien bestätigt. Bereitstellung angehalten.`
        + (run.stoppedFile ? ` Betroffen ist ${run.stoppedFile.commonName} (${mediaLabels[run.stoppedFile.slot] || "Artdatei"}).` : "")
        + (Object.hasOwn(mediaProblems, run.error) ? mediaProblems[run.error] : " Bitte den Stand prüfen und bei Bedarf erneut starten.");
    }
    function controls() {
      observeEditingMode();
      const full = configuredSource === "working-records";
      comparison.hidden = stopped || !full || !available || !admin;
      compare.disabled = comparison.hidden || working || running;
      const reconciliationDisabled = comparison.hidden || working || running || !observedEditing;
      for (const { submit, inputs } of reconciliationControls) {
        for (const { field } of inputs ?? []) field.disabled = reconciliationDisabled;
        submit.disabled = reconciliationDisabled || inputs !== null && !inputs.some(({ field }) => field.checked);
      }
      summary.textContent = full ? "Vollständige Art-Datensätze übernehmen" : "Öffentlichen Anfangsbestand übernehmen";
      note.textContent = full ? "Grunddaten, Texte und Medienzuordnungen werden als geprüfte Datensätze übernommen. Vorhandene Arten bleiben erhalten. Die zugehörigen Originaldateien können anschließend separat bereitgestellt werden."
        : "Der geprüfte öffentliche Artbestand kann einmalig in das gemeinsame Projekt übernommen werden. Vorhandene Arten bleiben erhalten. Die Website wird dabei nicht verändert.";
      const editorial = full && ownPlan(plan) ? plan.source?.editorial : null;
      const editorialDate = Date.parse(editorial?.generatedAt);
      editorialSource.hidden = !Number.isFinite(editorialDate);
      editorialSource.textContent = editorialSource.hidden ? "" : `${editorial.kind === "public-release" ? "Geprüfte öffentliche Website-Texte" : "Mitgelieferte Website-Texte"} · ${new Intl.DateTimeFormat("de-DE", { timeZone: "UTC" }).format(editorialDate)} · ${editorial.speciesCount} Arten`;
      prepare.disabled = stopped || working || running || !available || !admin || !observedEditing
        || !belongsToPerson(plan) || Boolean(plan?.source?.kind && plan.source.kind !== configuredSource && !plan.canReplace);
      release.disabled = prepare.disabled;
      apply.disabled = prepare.disabled || !plan?.canApply || plan.state === "complete" || release.checked !== plan.releaseForReaders
        || Boolean(plan?.source?.kind && plan.source.kind !== configuredSource);
      renderMedia();
    }
    function renderPlan(value) {
      plan = value; list.replaceChildren();
      if (!plan) { if (messageKind === "plan") setMessage(""); controls(); return; }
      if (!belongsToPerson(plan)) {
        setMessage("Dieser Importplan gehört zur Anmeldung, mit der er vorbereitet wurde. Bitte mit diesem Projektkonto erneut anmelden.", "plan");
        controls(); return;
      }
      const counts = plan.counts;
      setMessage(`${counts.willCreate} Art(en) anzulegen · ${counts.skippedExisting} vorhandene ausgelassen · ${counts.created} angelegt · ${counts.approved} intern freigegeben`, "plan");
      if (plan.state === "complete") message.textContent = "Übernahme abgeschlossen. Vorhandene Arten wurden erhalten; die Website wurde nicht verändert.";
      else if (plan.drift?.length || plan.lastError) message.textContent += " · Angehalten: Grundlage oder letzter Schritt muss geprüft werden.";
      if (counts.existingDifferent > 0) message.textContent += ` · Abweichende vorhandene Artfassungen: ${counts.existingDifferent}. Die Projektfassungen bleiben erhalten.`;
      if (configuredSource === "working-records" && plan.source?.kind === "public-catalog") {
        message.textContent = "Gespeicherter Plan: öffentlicher Anfangsbestand, keine vollständigen Arbeitsdaten. "
          + (plan.canReplace ? "Der unbegonnene Plan kann nach ausdrücklicher Bestätigung durch eine neue Prüfung ersetzt werden."
            : "Dieser bereits begonnene oder abgeschlossene Plan und seine Belege bleiben erhalten. Der Anschluss vollständiger Arbeitsdaten ist noch offen.");
      }
      const changedSpecies = new Set(plan.media?.run?.changedSpecies || []);
      for (const item of plan.items || []) {
        const retained = item.existingMatchesSource === false ? "abweichende Projektfassung bleibt erhalten" : "vorhanden, bleibt erhalten";
        const state = item.state === "skipped" ? retained : item.state === "approved" ? "intern freigegeben"
          : item.state === "created" ? "als Entwurf angelegt" : "noch offen";
        list.append(create("li", `${item.commonName} · ${state}${changedSpecies.has(item.id) ? " · Artdateien einzeln prüfen" : ""}`));
      }
      controls();
    }
    function applyProjectState(project) {
      const state = project.status || {}, nextKey = JSON.stringify([state.baseUrl || "", state.projectId || "", state.user?.id || ""]);
      const nextAdmin = state.connection === "online" && state.user?.role === "admin" && !state.readOnlySession
        && project.permissions?.canManageUsers === true;
      const nextAuthority = JSON.stringify([nextKey, state.user?.version ?? null, state.user?.role || "", state.connection || "",
        state.readOnlySession === true, project.permissions?.canManageUsers === true]);
      if (authorityKey !== nextAuthority) {
        generation++;
        comparisonMessage.textContent = ""; clearComparison();
      }
      authorityKey = nextAuthority; projectId = state.projectId; baseUrl = state.baseUrl; userId = state.user?.id;
      if (projectKey !== nextKey || admin !== nextAdmin) renderPlan(null);
      projectKey = nextKey; admin = nextAdmin;
      if (!admin) setMessage("Für die Erstübernahme bitte online mit Administration anmelden.", "access");
      else if (messageKind === "access") setMessage("");
      controls();
    }
    function setProjectState(project) {
      if (stopped) return;
      generation++;
      applyProjectState(project);
    }
    function scheduleRefresh() {
      global.clearTimeout(timer);
      timer = global.setTimeout(() => { void refresh().catch(() => { if (!stopped) { setMessage("Importstatus derzeit nicht erreichbar. Bitte vor einer Wiederaufnahme prüfen."); controls(); } }); }, 1000);
    }
    async function refresh() {
      if (stopped) return;
      observeEditingMode();
      const ticket = ++refreshSequence, authorityGeneration = generation, editingGeneration = modeGeneration;
      const [state, project] = await Promise.all([fetchJson("/api/shared-project/import"), fetchJson("/api/shared-project")]);
      observeEditingMode();
      if (stopped || ticket !== refreshSequence) return;
      if (editingGeneration !== modeGeneration) { controls(); if (running) scheduleRefresh(); return; }
      available = state.available === true; running = state.busy === true;
      const nextSource = state.source?.kind === "working-records" ? "working-records" : "public-catalog";
      if (!available || configuredSource !== nextSource) {
        comparisonMessage.textContent = "";
        clearComparison();
      }
      configuredSource = nextSource;
      root.hidden = !available;
      if (authorityGeneration !== generation) { controls(); scheduleRefresh(); return; }
      applyProjectState(project);
      const currentPlan = state.plan?.projectId === project.status?.projectId && state.plan?.baseUrl === project.status?.baseUrl ? state.plan : null;
      renderPlan(currentPlan);
      if (running) scheduleRefresh();
      else if (currentPlan?.state === "complete") await refreshProject();
    }
    async function action(operation) {
      if (working || !writeAuthority()) return;
      if (!draftsClear()) { setMessage("Bitte zuerst deine Formulareingaben speichern oder ausdrücklich verwerfen."); return; }
      const ticket = context();
      working = true; controls();
      try { await operation(ticket); }
      catch (error) { if (current(ticket)) setMessage(error?.code === "species_record_server_required"
        ? "Der gemeinsame Dienst muss für diese Übernahme zuerst aktualisiert werden. Vorhandene Arten bleiben erhalten."
        : error?.code === "import_person_changed" ? "Die Anmeldung passt nicht mehr zum Importplan. Bitte erneut mit dem ursprünglichen Projektkonto anmelden."
        : error?.code === "working_public_catalog_invalid" ? "Die veröffentlichte Katalogfassung konnte nicht geprüft werden. Bitte später erneut prüfen."
        : "Die Übernahme ist nicht bestätigt. Beide Bestände und das Importjournal bleiben erhalten; bitte Grundlage und Anmeldung prüfen."); }
      finally { working = false; controls(); }
    }
    compare.addEventListener("click", async () => {
      if (stopped || !available || !admin || configuredSource !== "working-records" || working || running) return;
      observeEditingMode();
      const ticket = context();
      working = true; comparisonMessage.textContent = "Artbestände werden verglichen…"; clearComparison(); controls();
      try {
        const result = await post("compare");
        if (current(ticket) && available) renderComparison(result);
      } catch (error) {
        if (current(ticket)) comparisonMessage.textContent = error?.code === "comparison_busy"
          ? "Der aktuelle Projektstand wird noch geprüft. Bitte den Vergleich danach erneut öffnen."
          : "Der Vergleich konnte nicht bestätigt werden. Bitte die Projektverbindung und die lokalen Artdateien prüfen.";
      } finally {
        if (!current(ticket) && comparisonMessage.textContent === "Artbestände werden verglichen…") comparisonMessage.textContent = "";
        working = false; controls();
      }
    });
    prepare.addEventListener("click", () => { void action(async (ticket) => {
      const shown = plan, input = { releaseForReaders: release.checked };
      const eligible = () => writable(ticket) && plan === shown && release.checked === input.releaseForReaders
        && (!shown || ownPlan(shown)) && !(shown?.source?.kind && shown.source.kind !== configuredSource && !shown.canReplace);
      if (!eligible()) return;
      if (shown?.canReplace && (shown.drift?.length || shown.lastError || shown.source?.kind && shown.source.kind !== configuredSource)) {
        const accepted = await confirmAction({ title: "Vorbereitung erneuern?", message: "Mit diesem Plan wurde noch nichts geschrieben. Soll die bisherige Vorbereitung als ersetzt erhalten bleiben und ein neuer Plan auf dem aktuellen Bestand erstellt werden?", confirmLabel: "Erneut prüfen" });
        if (!accepted || !eligible()) return;
        input.replaceUnstartedPlanId = shown.planId;
      }
      if (!eligible()) return;
      let prepared;
      try { prepared = await post("prepare", input); }
      catch (error) {
        if (error?.code !== "bound_source_changed" || !shown?.canReplace || input.replaceUnstartedPlanId || !eligible()) throw error;
        const accepted = await confirmAction({ title: "Vorbereitung erneuern?", message: "Die Quellen haben sich seit der ersten Prüfung geändert. Soll ein neuer Plan aus dem aktuellen Bestand erstellt werden?", confirmLabel: "Erneut prüfen" });
        if (!accepted || !eligible()) return;
        prepared = await post("prepare", { ...input, replaceUnstartedPlanId: shown.planId });
      }
      if (!eligible()) return;
      if (!ownPlan(prepared) || prepared?.source?.kind && prepared.source.kind !== configuredSource) {
        setMessage("Die Vorbereitung passt nicht mehr zum aktuellen Projekt oder Datenbestand. Bitte den Status erneut lesen."); return;
      }
      renderPlan(prepared);
    }); });
    release.addEventListener("change", controls);
    apply.addEventListener("click", () => { void action(async (ticket) => {
      const shown = plan;
      const eligible = () => writable(ticket) && plan === shown && ownPlan(shown) && shown?.canApply && shown.state !== "complete"
        && release.checked === shown.releaseForReaders && !(shown.source?.kind && shown.source.kind !== configuredSource);
      if (!eligible()) return;
      const accepted = await confirmAction({ title: "Geprüften Anfangsbestand übernehmen?",
        message: `${shown.counts.willCreate} Art(en) werden neu angelegt; ${shown.counts.skippedExisting} vorhandene bleiben erhalten. ${shown.releaseForReaders ? "Die neuen Arten werden anschließend intern für Projektleser freigegeben." : "Die neuen Arten bleiben zunächst Entwürfe."} Es erfolgt keine Websiteveröffentlichung.`, confirmLabel: "Übernahme starten" });
      if (!accepted || !eligible()) return;
      await post("start", { planId: shown.planId, confirmed: true, confirmInternalRelease: shown.releaseForReaders });
      if (writable(ticket)) await refresh();
    }); });
    media.addEventListener("click", () => { void action(async (ticket) => {
      const shown = plan;
      const eligible = () => writable(ticket) && plan === shown && ownPlan(shown) && shown.state === "complete" && Boolean(shown.media);
      if (!eligible()) return;
      const { files, species, bytes } = shown.media;
      const accepted = await confirmAction({ title: "Artdateien für das gemeinsame Projekt bereitstellen?",
        message: `Geprüft werden ${files} Originaldateien aus ${species} übernommenen Arten (${mediaSize(bytes)}). Der Explorer sendet fehlende Dateien aus unveränderten Artfassungen. Die interne Freigabe bleibt ein eigener Schritt.`,
        confirmLabel: "Artdateien bereitstellen" });
      if (!accepted || !eligible()) return;
      await post("media", { planId: shown.planId, confirmed: true });
      if (writable(ticket)) await refresh();
    }); });
    controls();
    return { refresh, setProjectState, editingModeChanged, get busy() { return working || running; },
      destroy() { stopped = true; generation++; global.clearTimeout(timer); } };
  }
  global.SpeciesExplorerSharedImport = Object.freeze({ createInitialProjectImportController });
})(globalThis);
