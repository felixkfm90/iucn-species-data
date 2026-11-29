(function initializePageAuthoring(global) {
  "use strict";
  const BASE = "/api/page-authoring";
  const currentTemplate = "fn-extended-20261121";
  const generalLabels = ["Deutscher Name", "Englischer Name", "Wissenschaftlicher Name", "Größe", "Gewicht", "Lebenserwartung", "Generationsdauer", "Populationsgröße"];
  const copy = (value) => JSON.parse(JSON.stringify(value));
  const hasText = (blocks) => blocks.some((block) => block.text?.trim() || block.items?.some((item) => item.trim()));
  const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
  const readerRubricStates = Object.freeze({ active: "Aktiv", "in-preparation": "In Vorbereitung", "not-relevant": "Nicht relevant", missing: "Fehlt" });
  const readerRubricOptions = [["", "Text auswählen"], ["keep-current", "Text im Artbestand beibehalten"], ["use-page", "Text aus Artseitenentwurf übernehmen"]];
  const imageModes = Object.freeze({
    gallery: "Galeriefotos",
    hero: "Titelbild und Fokus",
    overview: "Übersichtsbild, Fokus und Kurztext",
  });
  const websiteRegions = [
    ["/wildlife/heimische-tierwelt", "Heimische Tierwelt"],
    ["/wildlife/costarica", "Costa Rica"],
    ["/wildlife/afrika", "Afrika"],
    ["/wildlife/island", "Island"],
  ];

  function createPageAuthoringController({ state, documentRef = global.document, fetchJson,
    releaseMediaWithin = () => {}, confirmAction, openAiSuggestion, reviewLanguage, editArtMedia, createId = () => global.crypto?.randomUUID?.()
      || `editor-${Date.now()}-${Math.random().toString(16).slice(2)}`, encodeFile } = {}) {
    if (!state || !documentRef?.createElement || typeof fetchJson !== "function") throw new TypeError("Der Artseiteneditor benötigt Zustand, Oberfläche und Projektzugriff.");
    const make = (tag, text, className) => { const node = documentRef.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
    const dialog = make("dialog", undefined, "edit-dialog page-authoring"), header = make("header", undefined, "edit-dialog-header page-authoring-head");
    const heading = make("h3", "Artseite vorbereiten"), status = make("p", "", "edit-message info page-authoring-status");
    status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
    status.hidden = true;
    const closeButton = make("button", "×", "edit-close"), body = make("div", undefined, "edit-form page-authoring-body");
    closeButton.type = "button"; closeButton.setAttribute("aria-label", "Fenster schließen");
    header.append(heading, closeButton, status); dialog.append(header, body);
    dialog.setAttribute("aria-label", "Artseite vorbereiten"); documentRef.body.append(dialog);
    let opened = false, busy = false, generation = 0, session = null, authority = null, info = null, view = null;
    let model = null, baseline = "", preview = null, changedVersion = 0, suspended = false, review = {}, missingAlt = new Set();
    let readerPreview = null, readerOutcome = null, artTextReview = null, conflictReview = null, websiteReview = null, websiteUpdateReview = null, websiteRollbackReview = null;
    let provenMissing = false, controls = [], metadata = new Map(), candidates = [], createValues = null, imageAttribution = "", pendingCreate = null;
    const preserved = new Map(), expanded = new Set(); let pendingClose = false, listReady = false, aiActions = null;
    let imageMode = "", imageImportFailures = null;
    const languageChecks = new Set(); let languageRender = 0;
    const scope = () => state.workspaceStatus?.sourceScope;
    function identityKey() { return JSON.stringify([state.workspace, state.workspaceEpoch || 0, state.selectedId, scope(), state.editMode === true]); }
    function authorityKey() { return JSON.stringify([state.workspace, state.workspaceEpoch || 0, state.selectedId, scope(), state.editMode === true, state.workspaceStatus?.permissions || {}]); }
    function sameSession() {
      return opened && session && !suspended && state.workspace === "shared-project" && state.editMode === true
        && state.selectedId === session.speciesId && scope() === session.sourceScope && authorityKey() === authority
        && state.workspaceStatus?.permissions?.canEdit === true;
    }
    function ticket() { return { generation, authority, session }; }
    function current(value) { return value.generation === generation && value.authority === authority && value.session === session && sameSession(); }
    function requireCurrent(value) { if (!current(value)) throw Object.assign(new Error("Der Arbeitsbereich wurde geändert. Eingaben bleiben erhalten."), { code: "editor_context_changed" }); }
    function dirty() { return Boolean(model && JSON.stringify(model) !== baseline); }
    function message(text) { status.textContent = text; status.hidden = !text; }
    function clearPreview() {
      preview = null; review = {}; missingAlt.clear();
      conflictReview = null;
      websiteReview = null;
      body.querySelector?.('[data-section="website-review"]')?.replaceChildren();
      body.querySelector?.('[data-section="page-conflict-review"]')?.replaceChildren();
      clearReaderPreview();
      clearArtTextReview();
      clearWebsiteUpdateReview();
      clearWebsiteRollbackReview();
      const panel = body.querySelector?.('[data-section="preview"]');
      if (panel) { releaseMediaWithin(panel, { includeImages: true }); for (const frame of panel.querySelectorAll?.("iframe") || []) frame.srcdoc = ""; panel.replaceChildren(); panel.hidden = true; }
    }
    function clearReaderPreview() {
      readerPreview = null;
      const panel = body.querySelector?.('[data-section="reader-preview"]');
      if (panel) { panel.replaceChildren(); panel.hidden = true; }
    }
    function clearArtTextReview() {
      artTextReview = null;
      const panel = body.querySelector?.('[data-section="art-texts-review"]');
      if (panel) { panel.replaceChildren(); panel.hidden = true; }
    }
    function clearWebsiteUpdateReview() {
      websiteUpdateReview = null;
      const panel = body.querySelector?.('[data-section="website-update-review"]');
      if (panel) { panel.replaceChildren(); panel.hidden = true; }
    }
    function clearWebsiteRollbackReview() {
      websiteRollbackReview = null;
      const panel = body.querySelector?.('[data-section="website-rollback-review"]');
      if (panel) { panel.replaceChildren(); panel.hidden = true; }
    }
    function readerEligible() {
      return Boolean(sameSession() && info?.permissions?.canEdit === true && state.workspaceStatus?.readOnlySession !== true
        && (!state.workspaceStatus?.user?.role || ["admin", "publisher", "contributor"].includes(state.workspaceStatus.user.role))
        && state.workspaceStatus?.connection === "online" && view?.draft && model && !dirty() && view.sync?.state === "synced"
        && view.connection === "online" && view.sync.localPending === false && view.sync.localConflict !== true
        && view.sync.coveredLocalRevision === view.draft.revision && view.sync.queuedLocalRevision === null
        && typeof view.sync.bindingRevision === "string" && view.sync.bindingRevision);
    }
    function readerBinding() {
      return JSON.stringify([generation, authority, session?.key, view?.draft?.id, view?.draft?.revision, view?.sync?.bindingRevision,
        changedVersion, baseline, JSON.stringify(model), state.workspaceStatus?.user?.id, state.workspaceStatus?.user?.role,
        state.workspaceStatus?.readOnlySession, state.workspaceStatus?.connection, view?.connection,
        view?.sync?.coveredLocalRevision, view?.sync?.queuedLocalRevision]);
    }
    function readerCurrent(binding) { return readerEligible() && readerBinding() === binding; }
    function currentReaderPreview(shown) {
      return Boolean(shown && readerPreview === shown && readerCurrent(shown.binding) && Date.parse(shown.expiresAt) > Date.now());
    }
    function readerRubricChoicesComplete(shown) {
      return shown.rubricComparisons.every(row => !row.requiresChoice || shown.rubricChoicesAvailable && shown.rubricChoices.has(row.id));
    }
    function requireReaderCurrent(binding) {
      if (!readerCurrent(binding)) throw Object.assign(new Error("Die geprüfte Übernahmefassung wurde geändert."), { code: "reader_preview_changed" });
    }
    function edited() {
      if (!sameSession() || busy) return false;
      changedVersion++; clearPreview(); provenMissing = false; return true;
    }
    function button(label, handler, { disabled = false, className = "" } = {}) {
      const node = make("button", label, className ? `edit-control ${className}` : "edit-control"); node.type = "button"; node.disabled = disabled || busy || !sameSession();
      if (disabled) node.setAttribute("data-locked", "true");
      controls.push(node); node.addEventListener("click", () => { if (!node.disabled && sameSession() && !busy) return handler(); }); return node;
    }
    function editorAuthority() {
      const user = state.workspaceStatus?.user;
      return JSON.stringify([authorityKey(), user?.id, user?.role, user?.version, state.workspaceStatus?.readOnlySession, info?.permissions?.canEdit]);
    }
    function bindLanguageField(input, context) {
      const create = global.SpeciesExplorerLanguageCheck?.createInlineLanguageCheck;
      if (typeof create !== "function" || typeof reviewLanguage !== "function") return;
      const bound = ticket(), form = model, draftId = view?.draft?.id, revision = view?.draft?.revision;
      const renderId = languageRender, permissions = editorAuthority();
      const isCurrent = ({ text } = {}) => renderId === languageRender && current(bound) && model === form
        && view?.draft?.id === draftId && view?.draft?.revision === revision && editorAuthority() === permissions
        && info?.permissions?.canEdit === true && state.workspaceStatus?.readOnlySession !== true
        && !busy && !pendingClose && !input.disabled && !input.readOnly && input.isConnected !== false && input.value === text;
      languageChecks.add(create({ textarea: input, isCurrent,
        async review(text, { signal } = {}) {
          if (!isCurrent({ text })) throw Object.assign(new Error("Der Textentwurf wurde geändert."), { name: "AbortError" });
          const result = await reviewLanguage(text, { signal, context });
          if (!isCurrent({ text })) throw Object.assign(new Error("Der Textentwurf wurde geändert."), { name: "AbortError" });
          return result;
        },
        onApply({ text, nextText }) {
          return isCurrent({ text }) && typeof nextText === "string" && nextText.length <= input.maxLength
            && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(nextText);
        } }));
    }
    function field(label, value, update, { type = "text", maxLength = 300, rows = 3, languageContext = "text" } = {}) {
      const wrap = make("label", undefined, "page-authoring-field"), input = make(type === "textarea" ? "textarea" : "input");
      wrap.append(make("span", label)); input.setAttribute("aria-label", label); input.value = value ?? "";
      if (type !== "textarea") input.type = type; else { input.rows = rows; input.spellcheck = true; input.lang = "de"; }
      input.maxLength = maxLength; input.disabled = busy || !sameSession(); controls.push(input);
      input.addEventListener("input", () => { if (!edited()) return; update(input.value); updateActions(); }); wrap.append(input);
      if (type === "textarea") bindLanguageField(input, languageContext);
      return wrap;
    }
    function checkbox(label, checked, update, { reviewOnly = false } = {}) {
      const wrap = make("label", undefined, "page-authoring-check"), input = make("input"); input.type = "checkbox"; input.checked = checked;
      input.setAttribute("aria-label", label); input.disabled = busy || !sameSession(); controls.push(input);
      input.addEventListener("change", () => {
        if (!sameSession() || busy || !reviewOnly && !edited()) return;
        update(input.checked); if (!reviewOnly) renderEditor(); else updateActions();
      }); wrap.append(input, make("span", label)); return wrap;
    }
    function selectionField(label, options, value, update, { reviewOnly = false, disabled = false } = {}) {
      const wrap = make("label", undefined, "page-authoring-field"), select = make("select");
      select.setAttribute("aria-label", label);
      for (const [value, title] of options) {
        const option = make("option", title); option.value = value; select.append(option);
      }
      select.value = value;
      if (disabled) select.setAttribute("data-locked", "true");
      select.disabled = disabled || busy || !sameSession();
      select.addEventListener("change", () => {
        if (disabled || (reviewOnly ? busy || !sameSession() : !edited())) return;
        update(select.value); updateActions();
      });
      controls.push(select); wrap.append(make("span", label), select);
      return wrap;
    }
    function websiteTarget(label, path, update) {
      const fields = make("div", undefined, "page-authoring-stack");
      const address = make("p", "", "page-authoring-small");
      const showAddress = (value) => {
        address.hidden = !/^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
        address.textContent = address.hidden ? "" : `Zieladresse ${value}/${session.publicSlug}`;
      };
      const changePath = (value) => { showAddress(value); update(value); };
      const other = "other";
      const listed = websiteRegions.some(([value]) => value === path);
      let customPath = listed ? "" : path;
      const custom = field("Anderer Website-Bereich (Pfad)", customPath, (value) => { customPath = value; changePath(value); }, { maxLength: 200 });
      custom.hidden = listed || !path;
      fields.append(selectionField(label, [["", "Bitte Region wählen"], ...websiteRegions, [other, "Anderer Website-Bereich"]],
        listed || !path ? path || "" : other, (value) => {
          custom.hidden = value !== other;
          changePath(value === other ? customPath : value);
          if (value === other) custom.querySelector("input")?.focus?.();
        }), custom, address);
      showAddress(path);
      return fields;
    }
    function details(label, key = label) {
      const node = make("details"), content = make("div", undefined, "page-authoring-stack"); node.setAttribute("data-editor-group", key); node.open = expanded.has(key);
      node.append(make("summary", label), content); return { node, content };
    }
    function apiBody(extra = {}) {
      return { sourceScope: session.sourceScope, draftId: view?.draft?.id, mutationId: createId(),
        ...(view?.draft ? { expectedRevision: view.draft.revision } : {}), ...extra };
    }
    async function request(url, options, bound) {
      requireCurrent(bound); const result = await fetchJson(url, options); requireCurrent(bound);
      if (result?.sourceScope !== undefined && result.sourceScope !== session.sourceScope) throw Object.assign(new Error("Die Antwort gehört zu einer anderen Projektanmeldung."), { code: "workspace_changed" });
      return result;
    }
    async function post(action, extra, bound) {
      return request(`${BASE}/drafts/${encodeURIComponent(view.draft.id)}/${action}`, { method: "POST", body: JSON.stringify(apiBody(extra)) }, bound);
    }
    function cmsAvailable() {
      return view?.cmsPilot ? view.cmsPilot.active === true : info?.cmsAvailable === true;
    }
    function cmsApprovalConfirmed() {
      return Boolean(view?.approval?.id && view.sync?.sharedApprovalConfirmed === true
        && view.sync.localPending === false && view.sync.localConflict === false);
    }
    function websiteUpdateEligible() {
      const workspace = state.workspaceStatus;
      return websiteSourceBound() && readerEligible() && cmsApprovalConfirmed() && workspace?.readOnlySession === false
        && ["admin", "publisher"].includes(workspace.user?.role)
        && workspace.permissions?.canApprove === true && info?.permissions?.canApprove === true;
    }
    function websiteUpdateBinding() {
      return JSON.stringify([readerBinding(), view?.approval?.id, state.workspaceStatus?.user?.version]);
    }
    function websiteUpdateCurrent(binding) {
      return websiteUpdateEligible() && websiteUpdateBinding() === binding;
    }
    function templateUpgradeEligible() {
      return !dirty() && view?.connection === "online" && view.sync?.state === "synced"
        && view.sync.localPending === false && view.sync.localConflict === false;
    }
    function saveStateText() {
      if (dirty()) return "Ungespeicherte Eingaben";
      if (!view?.approval) return "Gespeicherter Entwurf · noch nicht intern freigegeben";
      return cmsApprovalConfirmed() ? "Gemeinsam bestätigte interne Freigabe" : "Interne Freigabe vorgemerkt · Abgleich offen";
    }
    function errorMessage(error) {
      if (["editor_context_changed", "workspace_changed", "cms_binding_changed", "forbidden", "authentication_required"].includes(error?.code)) return "Die Bearbeitung ist angehalten. Projekt, Person oder Berechtigung prüfen; eigene Eingaben bleiben erhalten.";
      if (error?.code === "create_confirmation_required") return "Die gemeinsame Seite fehlt beim erneuten Einlesen. Eine erneute Erstellung muss ausdrücklich bestätigt werden.";
      if (error?.code === "cached_page_changed") return "Der zuletzt geladene Entwurf ist nicht mehr eindeutig verfügbar. Bitte den Seitenstand neu prüfen.";
      if (["draft_conflict", "workspace_conflict", "local_page_changed", "shared_page_conflict"].includes(error?.code)) return "Der Entwurfsstand wurde inzwischen geändert. Eigene Eingaben bleiben erhalten. Bitte den gemeinsamen Stand gezielt prüfen.";
      if (error?.code === "cms_shared_approval_changed") return "Die gemeinsame Freigabe ist offen oder gehört zu einer anderen Seitenfassung. Bitte den gemeinsamen Stand prüfen und die Freigabe abgleichen.";
      if (["cms_species_rubrics_inactive", "cms_species_rubrics_pending"].includes(error?.code)) return error.message;
      if (error?.code === "page_rubrics_server_required") return "Der Projektdienst benötigt ein Update für die erweiterten Artseitenrubriken. Der Entwurf bleibt gespeichert.";
      if (error?.code === "species_source_changed") return view?.draft
        ? "Die Artgrundlage wurde geändert. Bitte unter „Weitere Aktionen“ aktualisieren und die Vorschau neu prüfen."
        : "Die Artgrundlage wurde während der Übernahme geändert. Bitte den Entwurf erneut anlegen.";
      if (error?.code === "page_seed_too_large") return error.message;
      if (["art_text_review_changed", "art_text_review_required"].includes(error?.code))
        return "Die Textvorschau ist nicht mehr aktuell. Bitte den gemeinsamen Stand prüfen und die Arttexte erneut vergleichen.";
      if (error?.code === "invalid_parent") return "Bitte einen vorhandenen Wildlife-Zielbereich als Pfad eintragen. Eigene Eingaben bleiben erhalten.";
      if (error?.code === "decorative_text") return "Bei einem bewusst dekorativen Bild bitte den Alternativtext leeren oder die Bildrolle ändern. Eigene Eingaben bleiben erhalten.";
      if (["local_media_required", "media_missing"].includes(error?.code)) return "Eine benötigte Bilddatei fehlt auf diesem Gerät. Bitte das betreffende Bild gezielt aus dem Projekt laden. Eigene Eingaben bleiben erhalten.";
      if (["target_authority_required", "cms_adapter_unavailable", "SQUARESPACE_PAGE_AUTHORING_UNAVAILABLE"].includes(error?.code)) return "Die automatische Neuanlage in Squarespace ist noch nicht verfügbar. Es wurde keine Websiteänderung ausgeführt.";
      if (error?.code === "SQUARESPACE_LOGIN_REQUIRED") return "Bitte zuerst im Squarespace-Fenster anmelden und danach diesen Schritt erneut starten.";
      if (error?.code === "SQUARESPACE_PILOT_TARGET_MISMATCH") return "Die Zieladresse der Artseite stimmt nicht mit der Prüfadresse dieses Explorer-Starts überein.";
      if (error?.code === "SQUARESPACE_EXISTING_TEXT_TARGET_CHANGED") return "Der Explorer konnte die bestehende Seite oder den ausgewählten Textblock im Squarespace-Editor nicht eindeutig bestätigen. Bitte die konkrete Artseite im Squarespace-Fenster prüfen.";
      if (["SQUARESPACE_TARGET_NOT_CONFIRMED", "target_not_new", "target_observation_stale"].includes(error?.code)) return "Die gewünschte Squarespace-Adresse konnte nicht als frei bestätigt werden. Bitte die Adresse und den Zielbereich prüfen. Der vorbereitete Auftrag bleibt erhalten.";
      if (error?.code === "SQUARESPACE_BUSY") return "Squarespace wird gerade für eine andere Übernahme verwendet. Bitte deren Abschluss abwarten.";
      if (error?.code === "cms_execution_busy") return "Ein Squarespace-Auftrag läuft bereits. Bitte dessen Abschluss abwarten.";
      if (error?.code === "cms_recheck_unavailable") return "Für diesen Auftrag ist die Rückprüfung nicht verfügbar. Bitte den Entwurfsstand neu laden.";
      if (error?.code === "cms_recheck_unconfirmed") return "Der gespeicherte Squarespace-Entwurf konnte noch nicht bestätigt werden.";
      if (error?.code === "cms_repeat_blocked") return "Für diese Artseite besteht bereits ein begonnener Übernahmeauftrag. Bitte dessen gespeicherten Ausgang prüfen; es wird keine zweite Seite angelegt.";
      if (["reader_preview_changed", "reader_preview_required", "editorial_adoption_changed", "editorial_preview_required"].includes(error?.code)) return "Die Übernahmefassung ist nicht mehr aktuell. Bitte den gemeinsamen Stand laden und die Übernahme neu prüfen. Eigene Eingaben bleiben erhalten.";
      if (["editorial_rubric_choices_required", "invalid_editorial_rubric_choices"].includes(error?.code)) return "Bitte die Übernahmevorschau erneut öffnen und für jede abweichende Rubrik einen Text auswählen.";
      if (error?.code === "pending_review") return "Für diese Art oder Seite liegen noch offene Änderungen vor. Bitte diese zuerst im Artbestand abgleichen oder klären und anschließend neu prüfen.";
      if (error?.code?.startsWith("website_")) return error.message;
      if (["editorial_adoption_server_required", "editorial_rubric_choices_server_required", "reader_catalog_version_required"].includes(error?.code)) return "Der gemeinsame Dienst unterstützt diese Artübernahme noch nicht vollständig. Es wurde nichts übernommen.";
      return "Der Schritt wurde nicht bestätigt. Eigene Eingaben und bereits hinzugefügte Bilder bleiben erhalten. Es wird nicht automatisch wiederholt.";
    }
    async function work(operation) {
      if (busy || !sameSession()) return false;
      const bound = ticket(); busy = true; updateActions();
      try { await operation(bound); requireCurrent(bound); return true; }
      catch (error) {
        if (current(bound)) { provenMissing = error?.code === "create_confirmation_required"; message(errorMessage(error)); clearPreview(); renderEditor(); }
        return false;
      } finally {
        if (bound.session === session) {
          busy = false;
          if (opened && !sameSession()) { suspended = true; hidePrivate(); }
          updateActions();
        }
      }
    }
    function accept(next, { keepModel = false } = {}) {
      if (!next || next.sourceScope !== session.sourceScope) throw Object.assign(new Error("Die Entwurfsantwort ist nicht an die Anmeldung gebunden."), { code: "workspace_changed" });
      const expectedId = view?.draft?.id || session.remoteId;
      if (next.draft && (next.draft.document?.slug !== session.slug || !idPattern.test(next.draft.id || "") || expectedId && next.draft.id !== expectedId || typeof next.draft.revision !== "string" || !next.editable))
        throw new Error("Die Artzuordnung des Entwurfs ist nicht bestätigt.");
      if (!next.draft && (!next.remoteOnly || next.remoteOnly.data?.document?.slug !== session.slug || next.remoteOnly.data?.pageId !== expectedId))
        throw new Error("Der Entwurf ist nicht mehr eindeutig zugeordnet.");
      view = next; clearReaderPreview(); clearArtTextReview(); clearWebsiteUpdateReview(); clearWebsiteRollbackReview(); readerOutcome = null; conflictReview = null;
      if (next.draft && !keepModel) { model = copy(next.editable); baseline = JSON.stringify(model); preserved.delete(session.key); }
      else if (!next.draft && !keepModel) { model = null; baseline = ""; }
    }
    function release() {
      releaseMediaWithin(dialog, { includeImages: true });
      for (const frame of dialog.querySelectorAll?.("iframe") || []) { frame.srcdoc = ""; frame.removeAttribute?.("src"); }
      for (const image of dialog.querySelectorAll?.("img") || []) image.removeAttribute?.("src");
    }
    function hidePrivate() { clearAiActions(); release(); body.hidden = true; heading.textContent = "Artseite vorbereiten"; message("Die Bearbeitung ist angehalten. Eingaben bleiben erhalten; bitte die Art mit gültiger Projektanmeldung erneut öffnen."); }
    function stateChanged() {
      if (!opened) return;
      if (authorityKey() === authority && sameSession()) { updateActions(); return; }
      if (session.identity === identityKey() && state.workspaceStatus?.permissions?.canEdit === true && !suspended) {
        generation++; authority = authorityKey(); if (info) info.permissions = copy(state.workspaceStatus.permissions); clearPreview(); renderEditor();
        message("Verbindung oder Berechtigungen wurden aktualisiert. Eigene Eingaben bleiben erhalten; die Vorschau bitte neu prüfen."); return;
      }
      generation++; suspended = true; clearPreview(); hidePrivate(); updateActions();
    }
    function updateActions() {
      const allowed = sameSession();
      for (const control of controls) control.disabled = !allowed || busy || control.getAttribute?.("data-locked") === "true";
      const approve = body.querySelector?.('[data-action="approve"]');
      if (approve) approve.disabled = !allowed || busy || dirty() || !preview || !preview.report?.technicalReady || info?.permissions?.canApprove !== true
        || state.workspaceStatus?.permissions?.canApprove !== true || !["texts", "images", "layout"].every((key) => review[key] === true)
        || preview.report.findings.filter((item) => item.code === "alt_missing").some((item) => !missingAlt.has(item.id));
      const previewArea = body.querySelector?.('[data-section="preview"]');
      if (previewArea && !preview) {
        releaseMediaWithin(previewArea, { includeImages: true }); for (const frame of previewArea.querySelectorAll?.("iframe") || []) frame.srcdoc = "";
        previewArea.replaceChildren(); previewArea.hidden = true;
      }
      const saveState = body.querySelector?.('[data-section="save-state"]');
      if (saveState) saveState.textContent = saveStateText();
      const plan = body.querySelector?.('[data-action="cms-plan"]');
      if (plan) plan.disabled = !allowed || busy || dirty() || !cmsApprovalConfirmed() || !cmsAvailable() || info?.permissions?.canApprove !== true || state.workspaceStatus?.permissions?.canApprove !== true;
      const websiteUpdate = body.querySelector?.('[data-action="website-update-preview"]');
      if (websiteUpdate) websiteUpdate.disabled = !allowed || busy || !websiteUpdateEligible();
      const websiteApply = body.querySelector?.('[data-action="website-text-update-apply"]');
      if (websiteApply) websiteApply.disabled = !allowed || busy || !websiteTextDispatchReady(false);
      const websiteRecheck = body.querySelector?.('[data-action="website-text-update-recheck"]');
      if (websiteRecheck) websiteRecheck.disabled = !allowed || busy || !websiteTextDispatchReady(true);
      if (websiteUpdateReview && !websiteUpdateCurrent(websiteUpdateReview.binding)) clearWebsiteUpdateReview();
      const galleryProbe = body.querySelector?.('[data-action="website-gallery-probe"]');
      if (galleryProbe) galleryProbe.disabled = !allowed || busy || !galleryEditorProbeCurrent(websiteUpdateReview);
      const galleryPilot = body.querySelector?.('[data-action="website-gallery-pilot"]');
      if (galleryPilot) galleryPilot.disabled = !allowed || busy || !galleryEditorPilotSelectable(websiteUpdateReview);
      const textApproval = body.querySelector?.('[data-action="website-text-update-approve"]');
      if (textApproval) textApproval.disabled = !allowed || busy || !websiteTextSelectionReady(websiteUpdateReview);
      const websiteRollback = body.querySelector?.('[data-action="website-text-rollback-preview"]');
      if (websiteRollback) websiteRollback.disabled = !allowed || busy || !websiteRollbackEligible();
      if (websiteRollbackReview && !websiteRollbackReady(websiteRollbackReview)) clearWebsiteRollbackReview();
      const rollbackApproval = body.querySelector?.('[data-action="website-text-rollback-approve"]');
      if (rollbackApproval) rollbackApproval.disabled = !allowed || busy || !websiteRollbackReady(websiteRollbackReview);
      const upgrade = body.querySelector?.('[data-action="upgrade-template"]');
      if (upgrade) upgrade.disabled = !allowed || busy || !templateUpgradeEligible();
      const pilot = body.querySelector?.('[data-action="cms-pilot"]');
      if (pilot) pilot.disabled = !allowed || busy || dirty() || info?.permissions?.canApprove !== true || state.workspaceStatus?.permissions?.canApprove !== true;
      const createCms = body.querySelector?.('[data-action="cms-create"]');
      if (createCms) createCms.disabled = !allowed || busy || dirty() || !cmsApprovalConfirmed() || !cmsAvailable()
        || info?.permissions?.canApprove !== true || state.workspaceStatus?.permissions?.canApprove !== true
        || Boolean(view?.cms && !(view.cms.status === "prepared" && view.cms.matchesCurrentRevision === true)
          && !canReplacePreparedCms(view.cms));
      const recheckCms = body.querySelector?.('[data-action="cms-recheck"]');
      if (recheckCms) recheckCms.disabled = !allowed || busy || !cmsRecheckEligible();
      const continueCms = body.querySelector?.('[data-action="cms-continue"]');
      if (continueCms) continueCms.disabled = !allowed || busy || !cmsContinuationEligible();
      const readerStart = body.querySelector?.('[data-action="reader-preview"]');
      if (readerStart) {
        readerStart.disabled = !allowed || busy || !readerEligible() || Boolean(readerOutcome);
        readerStart.title = readerOutcome ? "Die geprüfte Fassung ist bereits vorgemerkt. Bitte im Artbestand abgleichen."
          : dirty() ? "Eigene Eingaben zuerst speichern und mit dem Projekt abgleichen."
            : !readerEligible() ? "Benötigt eine Onlineverbindung und den exakt gespeicherten, abgeglichenen Seitenentwurf ohne Konflikt." : "Redaktionelle Inhalte als Artentwurf vorbereiten";
      }
      const readerConfirm = body.querySelector?.('[data-action="reader-adopt"]');
      if (readerConfirm) readerConfirm.disabled = !allowed || busy || !currentReaderPreview(readerPreview) || !readerRubricChoicesComplete(readerPreview);
      const readerPanel = body.querySelector?.('[data-section="reader-preview"]');
      if (readerPanel && readerPreview && !readerCurrent(readerPreview.binding)) clearReaderPreview();
      const artTextStart = body.querySelector?.('[data-action="art-texts-preview"]');
      if (artTextStart) {
        artTextStart.disabled = !allowed || busy || !readerEligible();
        artTextStart.title = readerEligible() ? "Fachtexte aus dem Artbestand für diesen Entwurf prüfen"
          : "Benötigt eine Onlineverbindung und einen gespeicherten, abgeglichenen Seitenentwurf ohne Konflikt.";
      }
      if (artTextReview && !artTextReviewCurrent(artTextReview)) clearArtTextReview();
      const artTextApply = body.querySelector?.('[data-action="art-texts-apply"]');
      if (artTextApply) artTextApply.disabled = !allowed || busy || !artTextReview?.selected.size;
      closeButton.disabled = busy || pendingClose;
      aiActions?.refresh();
    }
    function aiBinding() {
      return { sourceScope: session?.sourceScope || "", draftId: view?.draft?.id || "", expectedRevision: view?.draft?.revision || "",
        localGeneration: changedVersion, saved: Boolean(model && !dirty()), canEdit: sameSession() && info?.permissions?.canEdit === true,
        busy: busy || pendingClose, workspaceEpoch: state.workspaceEpoch || 0, connection: state.workspaceStatus?.connection || "", generation, authority };
    }
    function aiCurrent(binding) { return sameSession() && !busy && !pendingClose && !dirty() && JSON.stringify(aiBinding()) === JSON.stringify(binding); }
    function pageAi() {
      if (!aiActions && typeof openAiSuggestion === "function" && typeof global.SpeciesExplorerPageAi?.createPageAiActions === "function") {
        aiActions = global.SpeciesExplorerPageAi.createPageAiActions({ documentRef, fetchJson, openSuggestion: openAiSuggestion,
          notice(text) { if (sameSession()) message(text); } });
      }
      return aiActions;
    }
    function clearAiActions() {
      aiActions?.dispose(); aiActions = null; languageRender++;
      for (const check of languageChecks) check.dispose(); languageChecks.clear();
    }
    function imageAiAction(image) {
      return pageAi()?.createImageAction({ imageId: image.id, title: session.name, getBinding: aiBinding, isCurrent: aiCurrent,
        getImage: () => {
          const currentImage = model?.images.find((item) => item.id === image.id);
          return currentImage ? { alt: currentImage.alt, caption: currentImage.caption, decorative: currentImage.decorative, assetId: currentImage.assetId,
            previewUrl: metadata.get(currentImage.assetId)?.localAvailable === true && /^image-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(currentImage.assetId)
              ? `${BASE}/images/${currentImage.assetId}?scope=${session.sourceScope}` : "" } : null;
        },
        applyImageText(text, binding) {
          if (!aiCurrent(binding.binding) || binding.imageId !== image.id || model.images.find((item) => item.id === image.id) !== image
            || image.decorative || typeof text !== "string" || !text.trim() || text.length > 3000) return false;
          if (image.alt === text) return true;
          if (!edited()) return false;
          image.alt = text; renderEditor(); message("Alttext im Entwurf ergänzt. Bildunterschrift unverändert; bitte bewusst speichern."); return true;
        } });
    }
    function sectionAiActions(section, stored) {
      if (stored?.kind !== "editorial") return null;
      return pageAi()?.createSectionActions({ sectionId: section.id, getBinding: aiBinding, isCurrent: aiCurrent,
        getSection: () => {
          const currentSection = model?.sections.find((item) => item.id === section.id);
          return currentSection ? { ...copy(currentSection), kind: stored.kind, emptyConfirmed: Boolean(view.draft.document.emptyConfirmations?.[section.id])
            && stored.title === currentSection.title && JSON.stringify(stored.blocks) === JSON.stringify(currentSection.blocks) } : null;
        },
        applySectionProposal(proposal, binding) {
          if (!aiCurrent(binding.binding) || binding.kind !== "source-text" || binding.sectionId !== section.id || proposal.kind !== "source-text"
            || model.sections.find((item) => item.id === section.id) !== section || !section.requested || hasText(section.blocks)
            || view.draft.document.emptyConfirmations?.[section.id] || !Array.isArray(proposal.paragraphs) || !proposal.paragraphs.length || proposal.paragraphs.length > 8) return false;
          const selected = new Map(binding.sources.map((source) => [source.id, source])), used = new Set(), paragraphs = [];
          for (const paragraph of proposal.paragraphs) {
            if (typeof paragraph.text !== "string" || !paragraph.text.trim() || paragraph.text.length > 1800 || !Array.isArray(paragraph.sourceIds) || !paragraph.sourceIds.length
              || !Array.isArray(paragraph.evidenceQuotes) || paragraph.sourceIds.some((id) => !selected.has(id) || !paragraph.evidenceQuotes.some((quote) => quote.sourceId === id))
              || paragraph.evidenceQuotes.some((quote) => !paragraph.sourceIds.includes(quote.sourceId) || typeof quote.quote !== "string" || quote.quote.length < 3 || !selected.get(quote.sourceId)?.text.includes(quote.quote))) return false;
            paragraph.sourceIds.forEach((id) => used.add(id)); paragraphs.push({ type: "paragraph", text: paragraph.text });
          }
          const sources = copy(section.sources);
          for (const id of used) {
            const source = selected.get(id);
            if (!idPattern.test(id) || !/^[a-f0-9]{64}$/.test(source.revision || "") || typeof source.title !== "string") return false;
            const sourceId = sources.some((item) => item.id === id && item.sha256 !== source.revision) ? `${id}-${source.revision.slice(0, 12)}` : id;
            if (!sources.some((item) => item.id === sourceId && item.sha256 === source.revision)) sources.push({ id: sourceId, label: source.title || "Ausgewählte Textquelle", sha256: source.revision });
          }
          if (sources.length > 30 || section.blocks.length + paragraphs.length > 300) { message("Für weitere Absätze oder Quellen ist in diesem Abschnitt kein Platz. Vorhandene Texte bleiben erhalten."); return false; }
          if (!edited()) return false;
          section.blocks.push(...paragraphs); section.sources = sources; renderEditor(); message("Geprüfte Absätze und Quellen im Entwurf ergänzt. Bitte bewusst speichern."); return true;
        } });
    }
    function addSources(parent, sources, label, key = "document-sources") {
      const more = details(`${label} (${sources.length})`, key);
      const draw = () => {
        more.content.replaceChildren();
        for (const source of sources) {
          const row = make("div", undefined, "page-authoring-source");
          row.append(field("Quellenbezeichnung", source.label, (value) => { source.label = value; }, { maxLength: 1000 }),
            field("Quellenadresse (optional)", source.url || "", (value) => { if (value) source.url = value; else delete source.url; }, { type: "url", maxLength: 4096 }),
            button("Quelle entfernen", () => { if (edited()) { sources.splice(sources.indexOf(source), 1); renderEditor(); } }));
          more.content.append(row);
        }
        more.content.append(button("Quelle hinzufügen", () => { if (edited()) { sources.push({ id: createId(), label: "" }); renderEditor(); } }));
      }; draw(); parent.append(more.node);
    }
    function addBlocks(parent, blocks, label) {
      const stack = make("div", undefined, "page-authoring-stack");
      blocks.forEach((block, index) => {
        const row = make("div", undefined, "page-authoring-block");
        const names = { paragraph: "Absatz", heading: "Zwischenüberschrift", "bullet-list": "Aufzählung", "numbered-list": "Nummerierte Liste" };
        row.append(make("span", `${names[block.type] || "Textblock"} ${index + 1}`, "page-authoring-small"));
        if (Array.isArray(block.items)) {
          block.items.forEach((item, itemIndex) => row.append(field(`${label}: Listeneintrag ${index + 1}.${itemIndex + 1}`, item,
            (value) => { block.items[itemIndex] = value; }, { type: "textarea", maxLength: 10000, rows: 2 }),
          button(`Listeneintrag ${index + 1}.${itemIndex + 1} entfernen`, () => { if (edited()) { block.items.splice(itemIndex, 1); if (!block.items.length) blocks.splice(index, 1); renderEditor(); } })));
          row.append(button("Listeneintrag hinzufügen", () => { if (edited()) { block.items.push(""); renderEditor(); } }));
        } else row.append(field(`${label}: ${names[block.type] || "Text"} ${index + 1}`, block.text,
          (value) => { block.text = value; }, { type: "textarea", maxLength: 100000, rows: block.type === "heading" ? 2 : 5,
            languageContext: block.type === "heading" ? "heading" : "text" }));
        const tools = make("div", undefined, "page-authoring-inline");
        tools.append(button("Textblock nach oben", () => { if (index > 0 && edited()) { [blocks[index - 1], blocks[index]] = [blocks[index], blocks[index - 1]]; renderEditor(); } }, { disabled: index === 0 }),
          button("Textblock nach unten", () => { if (index < blocks.length - 1 && edited()) { [blocks[index + 1], blocks[index]] = [blocks[index], blocks[index + 1]]; renderEditor(); } }, { disabled: index === blocks.length - 1 }),
          button("Textblock entfernen", () => { if (edited()) { blocks.splice(index, 1); renderEditor(); } }));
        row.append(tools); stack.append(row);
      });
      const tools = make("div", undefined, "page-authoring-inline");
      for (const [type, text] of [["paragraph", "Absatz hinzufügen"], ["heading", "Zwischenüberschrift hinzufügen"], ["bullet-list", "Aufzählung hinzufügen"], ["numbered-list", "Nummerierte Liste hinzufügen"]])
        tools.append(button(text, () => { if (edited()) { blocks.push(type.endsWith("list") ? { type, items: [""] } : { type, text: "", ...(type === "heading" ? { level: 5 } : {}) }); renderEditor(); } }));
      stack.append(tools); parent.append(stack);
    }
    function paragraphField(parent, blocks, label, update, richLabel = label) {
      if (blocks.some(block => block.type !== "paragraph")) { addBlocks(parent, blocks, richLabel); return; }
      parent.append(field(label, blocks.map(block => block.text).join("\n\n"), value => {
        update(value.split(/\r?\n[\t ]*\r?\n+/u).filter(text => text.trim()).map(text => ({ type: "paragraph", text })));
      }, { type: "textarea", rows: 4, maxLength: 100000 }));
    }
    function refreshArtData() {
      return work(async (bound) => {
        await save(bound); requireCurrent(bound);
        const next = await post("refresh-species", {}, bound);
        requireCurrent(bound); accept(next); clearPreview(); renderEditor(); message("Artgrunddaten aktualisiert. Bitte die neue Vorschau prüfen.");
      });
    }
    function artMedia(parent, role, label, mode) {
      const art = state.species?.find(item => item.id === session.speciesId && item.sourceScope === session.sourceScope);
      const bound = view.draft.document.species?.normalAssets?.[role];
      const asset = art?.assets?.[role];
      const sameAsset = /^[a-f0-9]{64}$/u.test(bound?.sha256 || "") && bound.sha256 === asset?.sha256;
      const url = sameAsset && (global.SpeciesExplorerMedia?.projectMediaUrl(art, role)
        || (asset.availableOnline === true && /^https:\/\//u.test(asset.url || "") ? asset.url : ""));
      if (url) {
        const image = make("img", undefined, "page-authoring-art-media");
        image.alt = `${label} · ${session.name}`; image.loading = "lazy"; image.referrerPolicy = "no-referrer";
        image.setAttribute("data-project-media", ""); image.src = url; parent.append(image);
        image.addEventListener("error", () => {
          image.hidden = true;
          image.parentNode?.append(make("p", `${label} konnte nicht geladen werden.`, "page-authoring-small"));
        }, { once: true });
      }
      parent.append(make("p", bound ? `${label} in der Entwurfsfassung vorhanden.` : `${label} fehlt in dieser Entwurfsfassung.`, "page-authoring-small"));
      if (asset?.sha256 && !sameAsset) parent.append(make("p", "Im Artbestand liegt eine andere Fassung vor. Lies die Artgrunddaten neu ein.", "page-authoring-small"));
      if (typeof editArtMedia === "function") parent.append(button(`${label} bearbeiten`, () => {
        if (editArtMedia(mode) === false) message(`${label} kann in diesem Projektstand gerade nicht bearbeitet werden.`);
      }));
    }
    async function save(bound) {
      if (!dirty()) return;
      const next = await post("save", { document: copy(model) }, bound); requireCurrent(bound); accept(next); clearPreview(); renderEditor();
    }
    function cmsOutcomeNote(attempt) {
      if (attempt?.status === "dispatched" && attempt.canContinueDraft === true) {
        return "Über „Squarespace-Entwurf fortsetzen“ prüft der Explorer den leeren, deaktivierten Entwurf und die bereits übergebenen Fotos.";
      }
      if (attempt?.status === "uncertain" && attempt.continuationStarted) {
        if (attempt.canRecheckSave) return "Die Fortsetzung wurde begonnen. Über „Entwurf in Squarespace prüfen“ kannst du die gespeicherte Fassung vergleichen.";
        if (attempt.canContinueDraft) return "Über „Squarespace-Entwurf fortsetzen“ prüft der Explorer den zugeordneten Entwurf. Ist er leer und deaktiviert, setzt er denselben Auftrag fort.";
        return "Die Fortsetzung wurde begonnen. Öffne den zugeordneten Entwurf in Squarespace und prüfe den Seitenstand.";
      }
      const receipt = attempt?.receipt;
      return attempt?.status === "uncertain" && receipt?.status === "uncertain" && receipt.schemaVersion === 2
        && receipt.attemptId === attempt.id && typeof receipt.reason === "string" ? receipt.reason : "";
    }
    function canReplacePreparedCms(attempt) {
      return attempt?.status === "prepared" && attempt.matchesCurrentRevision === false && attempt.canReplacePrepared === true;
    }
    function cmsBoundOnline() {
      const attempt = view?.cms, draft = view?.draft, workspace = state.workspaceStatus;
      return draft && attempt?.matchesCurrentRevision === true && attempt.draftId === draft.id && attempt.revision === draft.revision
        && idPattern.test(attempt.id || "") && /^[a-f0-9]{64}$/.test(attempt.stateRevision || "")
        && view.sourceScope === scope() && view.connection === "online" && workspace?.connection === "online"
        && workspace.readOnlySession === false && info?.permissions?.canApprove === true && workspace.permissions?.canApprove === true && !dirty();
    }
    function cmsRecheckEligible() {
      return view?.cms?.canRecheckSave === true && ["dispatched", "uncertain"].includes(view.cms.status) && cmsBoundOnline();
    }
    function cmsContinuationEligible() {
      return view?.cms?.canContinueDraft === true && ["dispatched", "uncertain"].includes(view.cms.status) && cmsBoundOnline() && cmsApprovalConfirmed();
    }
    async function recheckCmsSave(shown, bound) {
      if (view !== shown || !cmsRecheckEligible()) return;
      const { id: draftId, revision } = shown.draft, attempt = shown.cms, access = editorAuthority();
      message("Der gespeicherte Entwurf wird in Squarespace geprüft.");
      const next = await request(`${BASE}/drafts/${encodeURIComponent(draftId)}/recheck-squarespace-save`, {
        method: "POST", body: JSON.stringify({ sourceScope: shown.sourceScope, draftId, attemptId: attempt.id, expectedStateRevision: attempt.stateRevision }),
      }, bound);
      if (view !== shown || !cmsRecheckEligible() || access !== editorAuthority())
        throw Object.assign(new Error("Der Arbeitsbereich wurde während der Prüfung geändert."), { code: "editor_context_changed" });
      const checked = next?.cms;
      if (next?.draft?.id !== draftId || next.draft.revision !== revision || checked?.id !== attempt.id
        || checked.draftId !== draftId || checked.revision !== revision || checked.matchesCurrentRevision !== true)
        throw Object.assign(new Error("Die Rückprüfung gehört nicht zum aktuellen Auftrag."), { code: "cms_binding_changed" });
      const confirmed = checked.status === "saved-unpublished";
      if (confirmed && (!/^[a-f0-9]{64}$/.test(checked.stateRevision || "") || checked.stateRevision === attempt.stateRevision
        || checked.receipt?.schemaVersion !== 2 || checked.receipt.status !== "saved-unpublished" || checked.receipt.attemptId !== attempt.id))
        throw Object.assign(new Error("Der Speicherbeleg gehört nicht zur aktuellen Rückprüfung."), { code: "cms_binding_changed" });
      accept(next, { keepModel: true }); renderEditor();
      message(confirmed ? "Gespeicherter Squarespace-Entwurf bestätigt."
        : "Der gespeicherte Squarespace-Entwurf konnte noch nicht bestätigt werden.");
    }
    async function createCmsPage(bound) {
      if (dirty() || !cmsApprovalConfirmed() || !cmsAvailable()) return;
      if (!view.cms || canReplacePreparedCms(view.cms)) {
        const previousStateRevision = view.cms?.stateRevision;
        const planned = await post("prepare-cms-plan", { approvalId: view.approval.id }, bound); requireCurrent(bound);
        const artifact = planned.artifact;
        if (artifact?.kind !== "cms-plan" || !idPattern.test(artifact.id || "") || artifact.revision !== view.draft.revision
          || artifact.draftId !== view.draft.id) throw new Error("Der Websiteplan gehört nicht zur aktuellen Artseite.");
        const begun = await post("begin-cms-attempt", { planId: artifact.id }, bound); requireCurrent(bound);
        if (begun.cms?.draftId !== view.draft.id || begun.cms.revision !== view.draft.revision || begun.cms.planId !== artifact.id
          || previousStateRevision && begun.cms.stateRevision === previousStateRevision)
          throw new Error("Der vorbereitete Websiteauftrag gehört nicht zur aktuellen Artseite.");
        accept(begun, { keepModel: true });
      }
      const attempt = view.cms;
      if (!attempt || attempt.status !== "prepared" || attempt.matchesCurrentRevision !== true || attempt.draftId !== view.draft.id
        || attempt.revision !== view.draft.revision || !idPattern.test(attempt.id || "")
        || !/^[a-f0-9]{64}$/.test(attempt.stateRevision || "")) throw Object.assign(new Error("Der Websiteauftrag wurde bereits begonnen."), { code: "cms_repeat_blocked" });
      return writeCmsDraft(attempt, bound, false);
    }
    async function writeCmsDraft(attempt, bound, continuing) {
      const action = continuing ? "continue-squarespace-draft" : "create-unpublished-page";
      message(continuing ? "Der vorhandene unveröffentlichte Squarespace-Entwurf wird geprüft und fortgesetzt."
        : "Die freigegebene Artseite wird als unveröffentlichter Squarespace-Entwurf vorbereitet.");
      const next = await request(`${BASE}/drafts/${encodeURIComponent(view.draft.id)}/${action}`, { method: "POST", body: JSON.stringify({
        sourceScope: session.sourceScope, draftId: view.draft.id, attemptId: attempt.id, expectedStateRevision: attempt.stateRevision }) }, bound);
      requireCurrent(bound);
      if (next.cms?.id !== attempt.id || next.cms.draftId !== view.draft.id || next.cms.revision !== view.draft.revision)
        throw new Error("Die Websiteantwort gehört nicht zum begonnenen Auftrag.");
      accept(next, { keepModel: true }); renderEditor();
      message(next.cms?.status === "saved-unpublished" && next.cms.matchesCurrentRevision === true
        ? "Unveröffentlichter Squarespace-Entwurf gespeichert und erneut geprüft. Die Veröffentlichung bleibt ein eigener Schritt."
        : next.cmsNotice || cmsOutcomeNote(next.cms) || "Der Ausgang der Squarespace-Vorbereitung ist offen. Bitte den gespeicherten Auftrag prüfen. Er wird nicht automatisch wiederholt.");
    }
    async function makePreview(bound) {
      await save(bound); requireCurrent(bound);
      const version = changedVersion, next = await post("preview", {}, bound); requireCurrent(bound);
      if (version !== changedVersion || !idPattern.test(next.artifact?.id || "") || next.artifact.kind !== "preview" || next.artifact.draftId !== view.draft.id
        || next.artifact.revision !== view.draft.revision || typeof next.html !== "string" || !next.report?.reportHash || !Array.isArray(next.report.findings)
        || next.report.revision !== view.draft.revision) throw new Error("Die Vorschau gehört nicht zur aktuellen Fassung.");
      accept(next); preview = { html: next.html, report: copy(next.report), artifact: copy(next.artifact) }; review = {}; missingAlt.clear();
      message("Vorschau bereit. Texte, Bilder und Darstellung bitte bewusst prüfen."); renderEditor();
      body.querySelector?.('[data-section="preview"]')?.scrollIntoView?.({ block: "start" });
    }
    function renderPreview(parent) {
      const panel = make("section", undefined, "page-authoring-preview"); panel.setAttribute("data-section", "preview"); panel.hidden = !preview; parent.append(panel);
      if (!preview) return;
      panel.append(make("h3", "Vorschau prüfen"));
      const frame = make("iframe"); frame.setAttribute("title", "Vorschau der vorbereiteten Artseite"); frame.setAttribute("sandbox", ""); frame.setAttribute("referrerpolicy", "no-referrer"); frame.srcdoc = preview.html; panel.append(frame);
      const findings = preview.report.findings || [];
      if (findings.some((item) => item.blocking)) panel.append(make("p", "Vor der Freigabe sind noch Inhalte oder Dateien offen. Die Hinweise stehen unter „Prüfergebnis“.", "page-authoring-notice"));
      const report = details(`Prüfergebnis (${findings.length} Hinweise)`);
      if (findings.some((item) => item.code === "runtime_species_missing")) report.node.open = true;
      if (!findings.length) report.content.append(make("p", "Die automatische Inhalts- und Dateiprüfung ist bestanden."));
      for (const item of findings) report.content.append(make("p", item.message)); panel.append(report.node);
      for (const [key, label] of [["texts", "Texte geprüft"], ["images", "Bilder und Bildtexte geprüft"], ["layout", "Gesamte Darstellung geprüft"]])
        panel.append(checkbox(label, review[key] === true, (checked) => { review[key] = checked; }, { reviewOnly: true }));
      for (const finding of findings.filter((item) => item.code === "alt_missing")) {
        const index = model.images.findIndex((image) => image.id === finding.id);
        panel.append(checkbox(`Bild ${index + 1}: fehlenden Alternativtext bewusst offen lassen`, missingAlt.has(finding.id),
          (checked) => { if (checked) missingAlt.add(finding.id); else missingAlt.delete(finding.id); }, { reviewOnly: true }));
      }
      const approve = button("Geprüfte Artseite intern freigeben", () => work(async (bound) => {
        if (dirty() || !preview || !["texts", "images", "layout"].every((key) => review[key] === true)) return;
        const shown = preview; preview = null; updateActions();
        const next = await post("approve", { previewId: shown.artifact.id, reportHash: shown.report.reportHash, review: copy(review),
          missingAltAcknowledged: shown.report.findings.filter((item) => item.code === "alt_missing" && missingAlt.has(item.id)).map((item) => item.id) }, bound);
        requireCurrent(bound);
        if (next.approval?.kind !== "approval" || next.approval.draftId !== view.draft.id || next.approval.revision !== view.draft.revision
          || next.approval.payload?.reportHash !== shown.report.reportHash) throw new Error("Die interne Freigabe wurde nicht für die gezeigte Fassung bestätigt.");
        accept(next); clearPreview(); message(next.sync?.sharedApprovalConfirmed === true
          ? "Diese Fassung ist im Projekt intern freigegeben. Auf der Website wurde nichts veröffentlicht."
          : "Diese Fassung ist auf diesem Gerät intern freigegeben. Die gemeinsame Bestätigung steht noch aus. Auf der Website wurde nichts veröffentlicht."); renderEditor();
      })); approve.setAttribute("data-action", "approve"); panel.append(approve);
    }
    function readerCopy(value) {
      return Boolean(value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.sections) && Array.isArray(value.gallery));
    }
    function readerRubricComparisons(rows) {
      if (rows === undefined) return [];
      if (!Array.isArray(rows) || rows.length > 10 || new Set(rows.map(row => row?.id)).size !== rows.length
        || rows.some(row => typeof row?.id !== "string" || !/^[a-z][a-z0-9-]{0,79}$/.test(row.id)
          || typeof row.title !== "string" || !row.title.trim() || row.title.length > 300 || !Object.hasOwn(readerRubricStates, row.state)
          || typeof row.currentText !== "string" || typeof row.pageText !== "string"
          || typeof row.requiresChoice !== "boolean" || row.requiresChoice && row.state !== "active")) {
        throw new Error("Die Rubriktexte der Übernahmevorschau konnten nicht eindeutig bestätigt werden.");
      }
      return rows.map(({ id, title, state, currentText, pageText, requiresChoice }) => ({ id, title, state, currentText, pageText, requiresChoice }));
    }
    async function makeReaderPreview(bound) {
      if (!readerEligible() || readerOutcome) return;
      const binding = readerBinding(), draftId = view.draft.id;
      clearReaderPreview();
      const next = await request(`${BASE}/drafts/${encodeURIComponent(draftId)}/reader-preview`, { method: "POST", body: JSON.stringify({
        sourceScope: session.sourceScope, expectedRevision: view.draft.revision, expectedBindingRevision: view.sync.bindingRevision }) }, bound);
      requireReaderCurrent(binding);
      if (next?.sourceScope !== session.sourceScope || next.draftId !== draftId || !idPattern.test(next.token || "")
        || !(Date.parse(next.expiresAt) > Date.now()) || !readerCopy(next.beforeEditorial) || !readerCopy(next.proposedEditorial)
        || typeof next.proposedEditorial.title !== "string" || !Array.isArray(next.proposedEditorial.introduction) || !Array.isArray(next.proposedEditorial.sources)
        || next.readerApproved !== false || next.externalPublication !== "not-performed"
        || next.rubricChoicesAvailable !== undefined && typeof next.rubricChoicesAvailable !== "boolean") throw new Error("Die Übernahmevorschau ist nicht eindeutig bestätigt.");
      readerPreview = { binding, token: next.token, expiresAt: next.expiresAt, before: copy(next.beforeEditorial), after: copy(next.proposedEditorial),
        rubricComparisons: readerRubricComparisons(next.rubricComparisons), rubricChoicesAvailable: next.rubricChoicesAvailable !== false, rubricChoices: new Map() };
      renderEditor(); message("Übernahmevorschau bereit. Bitte die Änderungen vergleichen und anschließend ausdrücklich als Artentwurf übernehmen.");
      body.querySelector?.('[data-section="reader-preview"]')?.scrollIntoView?.({ block: "start" });
    }
    function readerBlocks(parent, blocks, { preserveLevels = false } = {}) {
      for (const block of Array.isArray(blocks) ? blocks : []) {
        if (Array.isArray(block.items)) {
          const list = make(block.type === "numbered-list" ? "ol" : "ul");
          for (const item of block.items) if (typeof item === "string") list.append(make("li", item)); parent.append(list);
        } else if (typeof block.text === "string") {
          const tag = block.type === "heading" ? preserveLevels && block.level === 6 ? "h6" : "h5" : "p";
          parent.append(make(tag, block.text, "page-authoring-reader-text"));
        }
      }
    }
    function readerSources(parent, sources, { showProof = false } = {}) {
      if (!Array.isArray(sources) || !sources.length) return;
      const list = make("ul", undefined, "page-authoring-reader-sources");
      for (const source of sources) {
        if (typeof source.label !== "string") continue;
        const parts = [source.label];
        if (typeof source.url === "string") parts.push(source.url);
        if (showProof && /^[a-f0-9]{64}$/.test(source.sha256 || "")) parts.push(`Prüfsumme ${source.sha256.slice(0, 12)}`);
        list.append(make("li", parts.join(" · ")));
      }
      parent.append(make("h5", "Quellen"), list);
    }
    function artTextReviewCurrent(shown) {
      return artTextReview === shown && readerCurrent(shown.binding) && editorAuthority() === shown.editor
        && (shown.applying || !shown.token || Date.parse(shown.expiresAt) > Date.now());
    }
    function requireArtTextReview(shown) {
      if (!artTextReviewCurrent(shown)) throw Object.assign(new Error("Die Textvorschau ist nicht mehr aktuell."), { code: "art_text_review_changed" });
    }
    function artTextRows(rows) {
      const sections = new Map(view.draft.document.sections.filter(section => section.kind === "editorial").map(section => [section.id, section.title]));
      const validText = part => Array.isArray(part?.blocks) && (!part.blocks.length || websiteTextBlocks(part.blocks, [5, 6]))
        && Array.isArray(part.sources) && part.sources.every(source => typeof source?.label === "string");
      return Array.isArray(rows) && rows.length <= sections.size && new Set(rows.map(row => row?.id)).size === rows.length
        && rows.every(row => sections.has(row?.id) && sections.get(row.id) === row.title && validText(row.before) && validText(row.after)
          && (row.change === "replace" && hasText(row.after.blocks) || row.change === "omit" && !row.after.blocks.length && !row.after.sources.length));
    }
    async function makeArtTextPreview(bound) {
      if (!readerEligible()) return;
      clearArtTextReview();
      const shown = { binding: readerBinding(), editor: editorAuthority(), selected: new Set() };
      artTextReview = shown;
      const draftId = view.draft.id, expectedRevision = view.draft.revision, expectedBindingRevision = view.sync.bindingRevision;
      const next = await request(`${BASE}/drafts/${encodeURIComponent(draftId)}/art-texts-preview`, { method: "POST", body: JSON.stringify({
        sourceScope: session.sourceScope, draftId, expectedRevision, expectedBindingRevision }) }, bound);
      requireArtTextReview(shown);
      if (next?.sourceScope !== session.sourceScope || next.draftId !== draftId || next.expectedRevision !== expectedRevision
        || next.expectedBindingRevision !== expectedBindingRevision || !artTextRows(next.rows)
        || next.rows.length && (!idPattern.test(next.token || "") || !(Date.parse(next.expiresAt) > Date.now())))
        throw Object.assign(new Error("Die Textvorschau ist nicht eindeutig bestätigt."), { code: "art_text_review_required" });
      if (!next.rows.length) { clearArtTextReview(); message("Für den Entwurf liegen keine abweichenden Arttexte vor."); return; }
      Object.assign(shown, { rows: copy(next.rows), token: next.token, expiresAt: next.expiresAt });
      renderEditor(); message("");
      body.querySelector?.('[data-section="art-texts-review"]')?.scrollIntoView?.({ block: "start" });
    }
    async function applyArtTextReview(shown, bound) {
      if (artTextReview !== shown || !shown.selected.size) return;
      requireArtTextReview(shown);
      const draftId = view.draft.id, expectedRevision = view.draft.revision;
      const selectedSectionIds = shown.rows.filter(row => shown.selected.has(row.id)).map(row => row.id);
      shown.applying = true;
      const next = await request(`${BASE}/drafts/${encodeURIComponent(draftId)}/art-texts-apply`, { method: "POST", body: JSON.stringify({
        sourceScope: session.sourceScope, draftId, token: shown.token, selectedSectionIds, mutationId: createId(), confirmed: true }) }, bound);
      requireArtTextReview(shown);
      if (next?.sourceScope !== session.sourceScope || next.draft?.id !== draftId || next.draft.revision === expectedRevision || next.localSaved !== true
        || next.published !== false || next.externalPublication !== "not-performed")
        throw Object.assign(new Error("Die neue Entwurfsfassung ist nicht eindeutig bestätigt."), { code: "art_text_review_required" });
      accept(next); clearPreview(); renderEditor();
      message("Arttexte im Entwurf aktualisiert. Bitte die neue Fassung mit dem Projekt abgleichen.");
    }
    function renderArtTextReview(parent) {
      const shown = artTextReview;
      if (!shown?.rows || !artTextReviewCurrent(shown)) return;
      const panel = make("section", undefined, "page-authoring-reader");
      panel.setAttribute("data-section", "art-texts-review");
      panel.append(make("h3", "Arttexte vergleichen"), make("p", "Wähle die Rubriken aus, die du im Entwurf aktualisieren möchtest.", "page-authoring-small"));
      for (const row of shown.rows) {
        const entry = make("section", undefined, "page-authoring-section"), omit = row.change === "omit";
        entry.append(checkbox(`${row.title} ${omit ? "aus dem Entwurf weglassen" : "übernehmen"}`, shown.selected.has(row.id), checked => {
          if (!artTextReviewCurrent(shown)) return;
          if (checked) shown.selected.add(row.id); else shown.selected.delete(row.id);
        }, { reviewOnly: true }));
        const comparison = make("div", undefined, "page-authoring-reader-columns");
        for (const [label, part] of [["Im Seitenentwurf", row.before], ["Aus dem Artbestand", row.after]]) {
          const column = make("section", undefined, "page-authoring-reader-version");
          column.append(make("h5", label)); readerBlocks(column, part.blocks, { preserveLevels: true });
          if (!hasText(part.blocks)) {
            const emptyLabel = omit && part === row.after ? "Diese Rubrik entfällt bei der Übernahme."
              : omit && !part.sources.length ? "Noch ohne Text · für den Entwurf eingeplant" : "Noch ohne Text";
            column.append(make("p", emptyLabel, "page-authoring-small"));
          }
          readerSources(column, part.sources, { showProof: true }); comparison.append(column);
        }
        entry.append(comparison); panel.append(entry);
      }
      const actions = make("div", undefined, "page-authoring-inline");
      const apply = button("Auswahl in Entwurf übernehmen", () => work(bound => applyArtTextReview(shown, bound)), { className: "edit-save-button" });
      apply.setAttribute("data-action", "art-texts-apply");
      actions.append(apply, button("Textvergleich schließen", () => { clearArtTextReview(); renderEditor(); }));
      panel.append(actions); parent.append(panel);
    }
    function readerTexts(parent, editorial, label) {
      const column = make("section", undefined, "page-authoring-reader-version"); column.append(make("h4", label));
      if (typeof editorial.title === "string") column.append(make("p", editorial.title));
      if (Array.isArray(editorial.introduction)) { column.append(make("h5", "Einleitung")); readerBlocks(column, editorial.introduction); }
      for (const section of editorial.sections) {
        column.append(make("h5", typeof section.title === "string" ? section.title : "Abschnitt"));
        if (section.requested === false) column.append(make("p", "Nicht vorgesehen", "page-authoring-small"));
        if (Array.isArray(section.blocks)) {
          readerBlocks(column, section.blocks);
          if (!hasText(section.blocks)) column.append(make("p", section.kind === "general-module" ? "Gebundene Artgrunddaten"
            : section.kind === "map-module" ? "Verbreitungskarte aus der Artgrundlage"
              : section.emptyDecision || section.intentionallyEmpty ? "Bewusst leer" : "Noch ohne Text", "page-authoring-small"));
        } else if (typeof section.text === "string") column.append(make("p", section.text || (section.intentionallyEmpty ? "Bewusst leer" : "Noch ohne Text"), "page-authoring-reader-text"));
        readerSources(column, section.sources);
      }
      readerSources(column, editorial.sources); parent.append(column);
    }
    function readerImages(parent, editorial, label, previewUrl, positionNote) {
      const column = make("section", undefined, "page-authoring-reader-version"); column.append(make("h4", label));
      if (editorial.galleryRequested === false) column.append(make("p", "Galerie nicht vorgesehen; hinterlegte Bildtexte bleiben erhalten.", "page-authoring-small"));
      if (!editorial.gallery.length) column.append(make("p", "Keine Galeriebilder erfasst."));
      const images = [...editorial.gallery];
      if (images.every(image => Number.isSafeInteger(image.order))) images.sort((left, right) => left.order - right.order || String(left.id).localeCompare(String(right.id)));
      images.forEach((image, index) => {
        const entry = make("section", undefined, "page-authoring-reader-image"); entry.append(make("h5", `Bild ${index + 1}`));
        const position = positionNote?.(image, index + 1);
        if (position) entry.append(make("p", position, "page-authoring-small"));
        const url = previewUrl?.(image);
        if (url) {
          const preview = make("img");
          preview.setAttribute("alt", "");
          preview.setAttribute("loading", "lazy");
          preview.setAttribute("decoding", "async");
          preview.setAttribute("referrerpolicy", "no-referrer");
          preview.src = url;
          entry.append(preview);
        } else if (previewUrl) entry.append(make("p", "Bildvorschau gerade nicht verfügbar", "page-authoring-small"));
        entry.append(make("p", image.decorative ? "Bewusst dekorativ" : `Alternativtext: ${typeof image.alt === "string" && image.alt ? image.alt : "Noch ohne Text"}`));
        entry.append(make("p", `Bildunterschrift: ${typeof image.caption === "string" && image.caption ? image.caption : "Keine erfasst"}`));
        if (typeof image.attribution === "string" && image.attribution) entry.append(make("p", `Bildnachweis: ${image.attribution}`));
        column.append(entry);
      }); parent.append(column);
    }
    function readerSummary(editorial) {
      const sources = (Array.isArray(editorial.sources) ? editorial.sources.length : 0)
        + editorial.sections.reduce((count, section) => count + (Array.isArray(section.sources) ? section.sources.length : 0), 0);
      return [typeof editorial.title === "string" ? editorial.title : "Kein gesonderter Titel erfasst",
        Array.isArray(editorial.introduction) ? `${editorial.introduction.length} Textblöcke` : "In den bisherigen Textabschnitten",
        `${editorial.sections.length} Abschnitte`, sources ? `${sources} Quellenverweise` : "Keine getrennten Quellen erfasst",
        `${editorial.gallery.length} Bilder${editorial.galleryRequested === false ? " · Galerie nicht vorgesehen" : ""}`];
    }
    function websiteRequest(action, data, bound) {
      return request(`${BASE}/species/${encodeURIComponent(session.slug)}/${action}`,
        { method: "POST", body: JSON.stringify({ sourceScope: session.sourceScope, ...data }) }, bound);
    }
    async function readWebsite(bound) {
      if (dirty()) { message("Bitte eigene Eingaben speichern und abgleichen, bevor du die Website einliest."); return; }
      const draftId = view?.draft?.id ?? null, expectedRevision = view?.draft?.revision ?? null;
      const result = await websiteRequest("website-preview", { draftId, expectedRevision }, bound);
      if (result.speciesId !== session.slug || result.draftId !== draftId) throw new Error("Die Websitefassung gehört zu einer anderen Art.");
      if (result.found === false) {
        message("Für diese Art wurde keine öffentliche FN-Artseite gefunden.");
        return;
      }
      if (result.found !== true || !idPattern.test(result.token || "") || result.expectedRevision !== expectedRevision
        || result.proposed?.slug !== session.slug || !Array.isArray(result.proposed.sections) || !Array.isArray(result.proposed.images)
        || (draftId && result.before?.slug !== session.slug) || !(Date.parse(result.expiresAt) > Date.now()))
        throw new Error("Die eingelesene Artseite wurde nicht eindeutig bestätigt.");
      session.knownWebsite = true;
      websiteReview = result;
      renderEditor();
      message("Öffentliche Artseite eingelesen. Prüfe die Fassung, bevor du sie in den Entwurf übernimmst.");
    }
    function websiteSourceBound() {
      return session?.knownWebsite || model?.sources?.some(source => source.id === "public-fn-artseite")
        || view?.websiteTextTransfer?.state === "check-required" || view?.websiteTextRollbackAvailable === true
        || view?.websiteGalleryTransfer?.state === "check-required" || view?.websiteGalleryAppendTransfer?.state === "check-required";
    }
    function publishedDraftUrl(document) {
      return `https://www.fnwildlifetravel.de${document.parentPath}/${document.species?.publicSlug ?? document.slug}`;
    }
    const websiteReviewLines = value => value === null || Array.isArray(value) && value.every(line => typeof line === "string");
    function websiteReviewChanges(value) {
      return Array.isArray(value) && new Set(value.map(row => row?.id)).size === value.length
        && value.every(row => typeof row?.id === "string" && idPattern.test(row.id) && typeof row.label === "string" && row.label.trim()
          && websiteReviewLines(row.before) && websiteReviewLines(row.after));
    }
    function websiteGalleryReview(value, document) {
      const { before, after, orderChanged, heroAffected, regionAffected } = value ?? {};
      const approved = document.images;
      const images = rows => Array.isArray(rows) && rows.length <= 200
        && new Set(rows.map(image => image?.id)).size === rows.length
        && rows.every(image => typeof image?.id === "string" && idPattern.test(image.id)
          && typeof image.alt === "string" && image.alt.length <= 3000
          && typeof image.caption === "string" && image.caption.length <= 3000
          && typeof image.attribution === "string" && image.attribution.length <= 8000);
      if (![orderChanged, heroAffected, regionAffected].every(flag => typeof flag === "boolean")
        || !images(before) || !images(after) || !Array.isArray(approved) || approved.length !== after.length) return false;
      const positions = rows => new Map(rows.map((image, index) => [image.id, index + 1]));
      const website = positions(before), draft = positions(after);
      return before.every(image => typeof image.source === "string" && image.source.length > 0 && image.source.length <= 4096
          && image.draftPosition === (draft.get(image.id) ?? null))
        && after.every((image, index) => {
          const expected = approved[index];
          return image.id === expected.id && image.assetId === expected.assetId && image.alt === expected.alt
            && image.caption === expected.caption && image.decorative === expected.decorative
            && (expected.asset?.attribution === undefined || image.attribution === expected.asset.attribution)
            && image.websitePosition === (website.get(image.id) ?? null);
        });
    }
    function websiteTextBlocks(value, headingLevels = [4, 5, 6]) {
      return Array.isArray(value) && value.length > 0 && value.length <= 301 && value.every(block =>
        (block?.type === "paragraph" || block?.type === "heading" && headingLevels.includes(block.level)) && typeof block.text === "string"
        || ["bullet-list", "numbered-list"].includes(block?.type) && Array.isArray(block.items) && block.items.every(item => typeof item === "string"));
    }
    function websiteRubricSlice(blocks) {
      return websiteTextBlocks(blocks) && blocks[0]?.type === "heading" && blocks[0].level === 4 && blocks[0].text.trim()
        && !blocks.slice(1).some(block => block.type === "heading" && block.level === 4) && hasText(blocks.slice(1));
    }
    function websiteRubricRows(value, structuralKind) {
      return Array.isArray(value) && value.length > 0 && value.length <= 20 && new Set(value.map(row => row?.rubricId)).size === value.length
        && value.every(row => {
          if (typeof row?.rubricId !== "string" || !idPattern.test(row.rubricId) || typeof row.title !== "string" || !row.title.trim()) return false;
          const { before, after, kind = "replace" } = row;
          if (kind === "replace") return websiteRubricSlice(before) && websiteRubricSlice(after);
          if (kind !== structuralKind) return false;
          const [absent, present] = kind === "remove" ? [after, before] : [before, after];
          return Array.isArray(absent) && absent.length === 0 && websiteRubricSlice(present);
        });
    }
    const websiteTextBlockerLabels = {
      "rubric-block-ambiguous": "Mehrere Textblöcke kommen für die Änderung infrage.",
      "rubric-block-unqualified": "Der vorhandene Textblock oder seine Formatierung braucht eine Prüfung im Editor.",
      "rubric-split-across-blocks": "Der Text ist auf mehrere Squarespace-Blöcke verteilt.",
      "rubric-heading-ambiguous": "Die vorhandene Überschrift lässt sich nicht eindeutig zuordnen.",
      "rubric-removal-requires-layout": "Das Entfernen der Rubrik erfordert eine Änderung am Seitenlayout.",
      "rubric-addition-requires-layout": "Für die neue Rubrik muss ihre Position auf der Seite festgelegt werden.",
      "rubric-sources-require-manual-update": "Die Quellen müssen ihrer Stelle auf der Seite zugeordnet werden.",
    };
    function websiteTextSelectionReady(shown) {
      return Boolean(shown?.textUpdate && websiteUpdateCurrent(shown.binding)
        && shown.selected.size && Date.parse(shown.textUpdate.expiresAt) > Date.now()
        && new Set(shown.textUpdate.eligible.filter(row => shown.selected.has(row.rubricId)).map(row => row.blockId)).size === shown.selected.size);
    }
    function websiteRollbackCandidate() {
      return view?.websiteTextRollbackCandidate;
    }
    function websiteRollbackOffered() {
      const candidate = websiteRollbackCandidate(), transfer = view?.websiteTextTransfer, approved = view?.websiteTextApproval;
      return view?.websiteTextRollbackAvailable === true && candidate?.state === "published"
        && candidate.externalPublication === "confirmed" && candidate.rollbackOf == null
        && typeof candidate.dispatchId === "string" && idPattern.test(candidate.dispatchId)
        && transfer?.state !== "check-required" && !(transfer?.state === "published" && transfer.rollbackOf === candidate.dispatchId)
        && !(approved?.rollbackOf === candidate.dispatchId && approved.approvalId !== transfer?.approvalId);
    }
    function websiteRollbackEligible() { return websiteRollbackOffered() && websiteUpdateEligible(); }
    function websiteRollbackBinding() {
      const candidate = websiteRollbackCandidate();
      return JSON.stringify([websiteUpdateBinding(), candidate?.dispatchId, candidate?.approvalId, candidate?.revision]);
    }
    function websiteRollbackReady(shown) {
      return Boolean(shown && websiteRollbackReview === shown && websiteRollbackEligible()
        && websiteRollbackBinding() === shown.binding && Date.parse(shown.expiresAt) > Date.now());
    }
    function validWebsiteRollbackId(value) {
      return value == null || typeof value === "string" && idPattern.test(value);
    }
    function websiteTextDispatchReady(checking) {
      const transfer = view?.websiteTextTransfer, approved = view?.websiteTextApproval;
      if (!sameSession() || view?.websiteTextTransferAvailable !== true || state.workspaceStatus?.connection !== "online"
        || state.workspaceStatus?.readOnlySession !== false || !["admin", "publisher"].includes(state.workspaceStatus?.user?.role)
        || state.workspaceStatus.permissions?.canApprove !== true || info?.permissions?.canApprove !== true) return false;
      return checking ? transfer?.state === "check-required" && validWebsiteRollbackId(transfer.rollbackOf)
        : websiteUpdateEligible() && transfer?.state !== "check-required" && validWebsiteRollbackId(approved?.rollbackOf)
        && idPattern.test(approved?.approvalId || "") && Array.isArray(approved.rubrics) && approved.rubrics.length > 0
        && transfer?.approvalId !== approved.approvalId;
    }
    async function dispatchWebsiteTexts(checking, bound) {
      if (!websiteTextDispatchReady(checking)) return;
      const draftId = view.draft.id, reference = checking ? view.websiteTextTransfer : view.websiteTextApproval;
      const rollback = Boolean(reference.rollbackOf), actor = editorAuthority();
      const anchor = checking ? { dispatchId: reference.dispatchId } : { approvalId: reference.approvalId, confirmed: true };
      if (!checking) {
        if (typeof confirmAction !== "function") throw new Error("Die Veröffentlichung benötigt deine ausdrückliche Bestätigung.");
        const count = reference.rubrics.length;
        const rubrics = `${count} ${count === 1 ? "Fachrubrik" : "Fachrubriken"}`;
        const accepted = await confirmAction({ title: rollback ? "Frühere Fachtexte jetzt auf der Website wiederherstellen?" : "Freigegebene Texte jetzt auf der Website veröffentlichen?",
          message: rollback ? `Die frühere Fassung von ${rubrics} wird auf der bestehenden Artseite wiederhergestellt.`
            : `Die bestätigte Auswahl mit ${rubrics} wird auf der bestehenden Artseite gespeichert. Zum Entfernen freigegebene Rubriken werden mitsamt Überschrift und Text von der öffentlichen Seite entfernt.`,
          confirmLabel: rollback ? "Frühere Texte wiederherstellen" : "Texte jetzt veröffentlichen", cancelLabel: "Vergleich behalten" });
        requireCurrent(bound);
        if (!accepted || reference !== view.websiteTextApproval || actor !== editorAuthority() || !websiteTextDispatchReady(false)) return;
      }
      const action = checking ? "website-text-update-recheck" : "website-text-update-apply";
      const result = await request(`${BASE}/drafts/${encodeURIComponent(draftId)}/${action}`, {
        method: "POST", body: JSON.stringify({ sourceScope: session.sourceScope, ...anchor }),
      }, bound);
      const statuses = { published: "confirmed", unchanged: "not-performed", "check-required": "unconfirmed" };
      const matchingApproval = result?.approvalId === reference.approvalId;
      if (view.draft.id !== draftId || actor !== editorAuthority() || result?.sourceScope !== session.sourceScope || result.draftId !== draftId
        || !idPattern.test(result.dispatchId || "") || !idPattern.test(result.approvalId || "")
        || !idPattern.test(result.revision || "") || !validWebsiteRollbackId(result.rollbackOf)
        || !Object.hasOwn(statuses,result.state) || statuses[result.state] !== result.externalPublication
        || (checking ? result.dispatchId !== reference.dispatchId || !matchingApproval : !matchingApproval && result.state !== "check-required")
        || matchingApproval && (result.rollbackOf ?? null) !== (reference.rollbackOf ?? null)) {
        throw new Error("Der Stand der Website-Übertragung konnte nicht eindeutig bestätigt werden.");
      }
      view.websiteTextTransfer = result; clearWebsiteUpdateReview(); clearWebsiteRollbackReview(); renderEditor();
      const wasRollback = Boolean(result.rollbackOf);
      message(result.state === "published" ? (wasRollback ? "Frühere Fachtexte wiederhergestellt und auf der öffentlichen Website geprüft."
        : "Fachtexte gespeichert und auf der öffentlichen Website geprüft.")
        : result.state === "unchanged" ? (wasRollback ? "Die Rückprüfung hat die bisher veröffentlichte Fassung bestätigt."
          : "Die Rückprüfung hat den ursprünglichen Stand bestätigt.")
          : (wasRollback ? "Die Rücknahme braucht eine Rückprüfung. Der begonnene Auftrag ist gespeichert."
            : "Die Übertragung braucht eine Rückprüfung. Der begonnene Auftrag ist gespeichert."));
    }
    function websiteTextApprovalMatches(result, draftId, expectedRevision, rubricIds, rollbackOf = null) {
      return result?.sourceScope === session.sourceScope && result.draftId === draftId && result.expectedRevision === expectedRevision
        && typeof result.approvalId === "string" && idPattern.test(result.approvalId) && Number.isFinite(Date.parse(result.approvedAt))
        && result.externalPublication === "not-performed" && (result.rollbackOf ?? null) === rollbackOf
        && Array.isArray(result.rubrics) && JSON.stringify([...result.rubrics].sort()) === JSON.stringify(rubricIds);
    }
    async function approveWebsiteTexts(shown, bound) {
      if (websiteUpdateReview !== shown) return;
      if (!websiteTextSelectionReady(shown)) {
        message("Bitte den aktuellen Website-Vergleich öffnen und die Fachtexte erneut auswählen.");
        return;
      }
      const { id: draftId, revision: expectedRevision } = view.draft;
      const rubricIds = [...shown.selected].sort();
      const result = await request(`${BASE}/drafts/${encodeURIComponent(draftId)}/website-text-update-approve`, {
        method: "POST", body: JSON.stringify({ sourceScope: session.sourceScope, token: shown.textUpdate.token, rubricIds, confirmed: true }),
      }, bound);
      if (websiteUpdateReview !== shown || !websiteUpdateCurrent(shown.binding) || !websiteTextApprovalMatches(result, draftId, expectedRevision, rubricIds)) {
        throw new Error("Die Textfreigabe wurde nicht eindeutig bestätigt.");
      }
      view.websiteTextApproval = result;
      clearWebsiteUpdateReview(); renderEditor();
      message("Ausgewählte Website-Fachtexte zur Übertragung freigegeben.");
    }
    async function previewWebsiteRollback(bound) {
      if (!websiteRollbackEligible()) return;
      const binding = websiteRollbackBinding(), { dispatchId } = websiteRollbackCandidate();
      const { id: draftId, revision: expectedRevision, document } = view.draft;
      const { bindingRevision: expectedBindingRevision } = view.sync;
      clearWebsiteUpdateReview(); clearWebsiteRollbackReview();
      const result = await request(`${BASE}/drafts/${encodeURIComponent(draftId)}/website-text-rollback-preview`, { method: "POST",
        body: JSON.stringify({ sourceScope: session.sourceScope, dispatchId, expectedRevision, expectedBindingRevision }) }, bound);
      if (!websiteRollbackEligible() || websiteRollbackBinding() !== binding || result?.sourceScope !== session.sourceScope
        || result.draftId !== draftId || result.dispatchId !== dispatchId || result.expectedRevision !== expectedRevision
        || result.expectedBindingRevision !== expectedBindingRevision || result.url !== publishedDraftUrl(document)
        || !/^https:\/\/www\.fnwildlifetravel\.de\/wildlife\/[a-z0-9-]+\/[a-z0-9-]+$/.test(result.url)
        || typeof result.token !== "string" || !idPattern.test(result.token) || !(Date.parse(result.expiresAt) > Date.now())
        || !websiteRubricRows(result.rows, "insert")) {
        throw Object.assign(new Error("Die Rücknahmevorschau gehört nicht eindeutig zur aktuellen Artseite und früheren Übertragung."), { code: "website_rollback_changed" });
      }
      websiteRollbackReview = { binding, dispatchId, url: result.url, token: result.token, expiresAt: result.expiresAt, rows: copy(result.rows) };
      renderEditor(); message("Rücknahmevorschau bereit.");
      body.querySelector?.('[data-section="website-rollback-review"]')?.scrollIntoView?.({ block: "start" });
    }
    async function approveWebsiteRollback(shown, bound) {
      if (!websiteRollbackReady(shown)) { message("Bitte die Rücknahmevorschau erneut öffnen und prüfen."); return; }
      const { id: draftId, revision: expectedRevision } = view.draft;
      const { dispatchId, token } = shown, rubricIds = shown.rows.map(row => row.rubricId).sort();
      const result = await request(`${BASE}/drafts/${encodeURIComponent(draftId)}/website-text-rollback-approve`, { method: "POST",
        body: JSON.stringify({ sourceScope: session.sourceScope, dispatchId, token, confirmed: true }) }, bound);
      if (!websiteRollbackReady(shown) || !websiteTextApprovalMatches(result, draftId, expectedRevision, rubricIds, dispatchId)) {
        throw Object.assign(new Error("Die Rücknahmefreigabe wurde nicht eindeutig bestätigt."), { code: "website_rollback_changed" });
      }
      view.websiteTextApproval = result; clearWebsiteRollbackReview(); renderEditor();
      message("Rücknahme zur Übertragung freigegeben.");
    }
    function renderWebsiteRollbackReview(parent) {
      const shown = websiteRollbackReview;
      if (!websiteRollbackReady(shown)) return;
      const panel = make("section", undefined, "page-authoring-reader");
      panel.setAttribute("data-section", "website-rollback-review");
      panel.append(make("h3", "Rücknahme veröffentlichter Fachtexte prüfen"), make("p", shown.url),
        make("p", "Die Freigabe wird auf diesem Gerät gespeichert. Die Übertragung auf die Website ist ein eigener Schritt.", "page-authoring-small"));
      for (const { title, before, after } of shown.rows) {
        const entry = make("section", undefined, "page-authoring-section"), comparison = make("div", undefined, "page-authoring-reader-columns");
        entry.append(make("h4", title));
        for (const [heading, blocks] of [["Aktuell veröffentlichter Text", before], ["Frühere Fassung zur Wiederherstellung", after]]) {
          const column = make("div", undefined, "page-authoring-reader-version");
          column.append(make("h5", heading));
          if (blocks.length) readerBlocks(column, blocks, { preserveLevels: true });
          else column.append(make("p", "Diese Rubrik ist auf der Website derzeit nicht vorhanden.", "page-authoring-small"));
          comparison.append(column);
        }
        entry.append(comparison); panel.append(entry);
      }
      const approve = button("Rücknahme freigeben", () => work(bound => approveWebsiteRollback(shown, bound)), { className: "edit-save-button" });
      approve.setAttribute("data-action", "website-text-rollback-approve");
      panel.append(approve, button("Rücknahmevorschau schließen", () => {
        if (websiteRollbackReview !== shown) return;
        clearWebsiteRollbackReview(); renderEditor(); message("Rücknahmevorschau geschlossen.");
      }));
      parent.append(panel);
    }
    async function previewWebsiteUpdate(bound) {
      if (!websiteUpdateEligible()) return;
      const binding = websiteUpdateBinding(), { id: draftId, revision: expectedRevision } = view.draft;
      const { bindingRevision: expectedBindingRevision } = view.sync;
      const document = view.draft.document;
      const expectedUrl = publishedDraftUrl(document);
      clearWebsiteUpdateReview(); clearWebsiteRollbackReview();
      const result = await request(`${BASE}/drafts/${encodeURIComponent(draftId)}/website-update-preview`, { method: "POST",
        body: JSON.stringify({ sourceScope: session.sourceScope, expectedRevision, expectedBindingRevision }) }, bound);
      if (!websiteUpdateCurrent(binding)) throw Object.assign(new Error("Die Projektfassung des Website-Vergleichs wurde geändert."), { code: "website_update_changed" });
      const textUpdate = result?.textUpdate;
      const textBlockers = result?.textBlockers ?? [];
      const galleryReview = result?.galleryReview;
      const galleryReorder = result?.galleryReorder;
      const galleryAppend = result?.galleryAppend;
      const galleryEditorProbeFingerprint = result?.galleryEditorProbeFingerprint;
      if (result?.sourceScope !== session.sourceScope || result.draftId !== draftId || result.expectedRevision !== expectedRevision
        || result.expectedBindingRevision !== expectedBindingRevision || result.externalPublication !== "not-performed"
        || result.target?.url !== expectedUrl || !/^https:\/\/www\.fnwildlifetravel\.de\/wildlife\/[a-z0-9-]+\/[a-z0-9-]+$/.test(result.target.url)
        || typeof result.target.collectionId !== "string" || !/^[a-f0-9]{24}$/.test(result.target.collectionId)
        || !websiteReviewChanges(result.changes) || !Array.isArray(result.warnings) || result.warnings.some(warning => typeof warning !== "string")
        || !Array.isArray(textBlockers) || textBlockers.some(row => typeof row?.title !== "string" || !Object.hasOwn(websiteTextBlockerLabels, row.code))
        || galleryReview !== undefined && (!result.changes.some(row => row.id === "gallery") || !websiteGalleryReview(galleryReview, document))
        || result.galleryEditorProbeAvailable === true && (typeof galleryEditorProbeFingerprint !== "string"
          || !/^[a-f0-9]{64}$/.test(galleryEditorProbeFingerprint))
        || galleryReorder !== undefined && (!galleryReview || result.galleryEditorProbeAvailable !== true
          || !idPattern.test(galleryReorder?.token || "") || !(Date.parse(galleryReorder.expiresAt) > Date.now())
          || !galleryReview.orderChanged || galleryReorder.imageCount !== galleryReview.before.length
          || galleryReorder.imageCount !== galleryReview.after.length || galleryReorder.imageCount < 2
          || galleryReview.before.some(row => row.draftPosition === null) || galleryReview.after.some(row => row.websitePosition === null))
        || galleryAppend !== undefined && (!galleryReview || result.galleryEditorProbeAvailable !== true
          || !idPattern.test(galleryAppend?.token || "") || !(Date.parse(galleryAppend.expiresAt) > Date.now())
          || galleryAppend.imageCount < 1 || galleryAppend.imageCount !== galleryReview.after.length - galleryReview.before.length
          || galleryReview.before.some((row, index) => row.draftPosition !== index + 1)
          || galleryReview.after.slice(galleryReview.before.length).some(row => row.websitePosition !== null))
        || (textUpdate !== undefined && (!textUpdate || !idPattern.test(textUpdate.token || "") || !(Date.parse(textUpdate.expiresAt) > Date.now())
          || !websiteReviewChanges(textUpdate.remainingChanges) || !websiteRubricRows(textUpdate.eligible, "remove")
          || textUpdate.eligible.some(row => typeof row.blockId !== "string" || !idPattern.test(row.blockId))))) {
        throw Object.assign(new Error("Der Vergleich gehört nicht eindeutig zur ausgewählten Artseite und Projektfassung."), { code: "website_update_changed" });
      }
      websiteUpdateReview = { binding, url: result.target.url, changes: copy(textUpdate?.remainingChanges ?? result.changes),
        warnings: result.warnings.slice(), textBlockers: copy(textBlockers), textUpdate: textUpdate && copy(textUpdate),
        galleryReview: galleryReview && copy(galleryReview), selected: new Set(),
        galleryReorder: galleryReorder && copy(galleryReorder),
        galleryAppend: galleryAppend && copy(galleryAppend),
        galleryEditorProbeSelectable: result.galleryEditorProbeSelectable === true,
        galleryEditorProbeFingerprint: result.galleryEditorProbeAvailable === true ? galleryEditorProbeFingerprint : null };
      renderEditor(); message("Website-Vergleich bereit.");
      body.querySelector?.('[data-section="website-update-review"]')?.scrollIntoView?.({ block: "start" });
    }
    function galleryEditorReviewCurrent(shown) {
      return Boolean(shown && websiteUpdateReview === shown && shown.galleryReview && websiteUpdateCurrent(shown.binding));
    }
    function galleryEditorProbeCurrent(shown) {
      return galleryEditorReviewCurrent(shown) && view?.websiteGalleryPilot?.active === true && Boolean(shown.galleryEditorProbeFingerprint);
    }
    function galleryEditorPilotSelectable(shown) {
      return galleryEditorReviewCurrent(shown) && view?.websiteGalleryPilot?.selectable === true && shown.galleryEditorProbeSelectable;
    }
    function galleryReorderCurrent(shown) {
      return galleryEditorProbeCurrent(shown) && Number.isSafeInteger(shown.galleryProbeImageCount)
        && shown.galleryReorder && Date.parse(shown.galleryReorder.expiresAt) > Date.now();
    }
    function galleryAppendCurrent(shown) {
      return galleryEditorProbeCurrent(shown) && Number.isSafeInteger(shown.galleryProbeImageCount)
        && shown.galleryAppend && Date.parse(shown.galleryAppend.expiresAt) > Date.now();
    }
    function galleryTransferResult(result, draftId, field, expected) {
      return result?.sourceScope === session.sourceScope && result.draftId === draftId
        && idPattern.test(result.dispatchId || "") && idPattern.test(result.operationId || "")
        && result[field] === expected && ["published", "unchanged", "partial", "check-required"].includes(result.state)
        && /^https:\/\/www\.fnwildlifetravel\.de\/wildlife\/[a-z0-9-]+\/[a-z0-9-]+$/.test(result.url || "");
    }
    async function applyGalleryChange(shown, bound, appending) {
      const isCurrent = appending ? galleryAppendCurrent : galleryReorderCurrent;
      if (!isCurrent(shown) || typeof confirmAction !== "function") return;
      const { id: draftId } = view.draft, { token, imageCount } = appending ? shown.galleryAppend : shown.galleryReorder;
      const allowed = await confirmAction(appending ? { title: "Neue Fotos auf der Website hinzufügen?",
        message: `${imageCount} ${imageCount === 1 ? "Foto wird" : "Fotos werden"} am Ende der veröffentlichten Galerie ergänzt. Squarespace kann den Upload direkt speichern.`,
        confirmLabel: "Fotos veröffentlichen", cancelLabel: "Vergleich behalten" } : { title: "Neue Fotoreihenfolge auf der Website übernehmen?",
        message: `Die ${imageCount} vorhandenen Galeriefotos werden in die freigegebene Reihenfolge gebracht. Squarespace kann die Änderung beim Umsortieren direkt speichern.`,
        confirmLabel: "Fotoreihenfolge veröffentlichen", cancelLabel: "Vergleich behalten" });
      requireCurrent(bound);
      if (!allowed || !isCurrent(shown)) return;
      const method = appending ? "website-gallery-append-apply" : "website-gallery-reorder-apply";
      const result = await request(`${BASE}/drafts/${encodeURIComponent(draftId)}/${method}`, { method: "POST",
        body: JSON.stringify({ sourceScope: session.sourceScope, token, confirmed: true }) }, bound);
      if (!galleryEditorReviewCurrent(shown)) return;
      if (!galleryTransferResult(result, draftId, "operationId", token) || result.url !== shown.url) {
        throw new Error("Die Galerieübertragung wurde nicht eindeutig bestätigt. Bitte die Artseite erneut öffnen.");
      }
      view[appending ? "websiteGalleryAppendTransfer" : "websiteGalleryTransfer"] = result;
      if (result.state === "check-required") view[appending ? "websiteGalleryAppendRecoveryPilot" : "websiteGalleryRecoveryPilot"] = view.websiteGalleryPilot;
      clearWebsiteUpdateReview(); renderEditor();
    }
    function renderGalleryTransfer(parent, appending = false) {
      const transferKey = appending ? "websiteGalleryAppendTransfer" : "websiteGalleryTransfer";
      const pilotKey = appending ? "websiteGalleryAppendRecoveryPilot" : "websiteGalleryRecoveryPilot";
      const transfer = view[transferKey];
      if (!transfer) return;
      const checking = transfer.state === "check-required", pilot = view[pilotKey];
      const status = appending ? {
        published: "Neue Galeriefotos auf der öffentlichen Website bestätigt.",
        partial: "Ein Teil der neuen Fotos ist bestätigt. Öffne den Website-Vergleich für die verbleibenden Fotos.",
        "check-required": "Die neuen Galeriefotos brauchen eine Rückprüfung.", unchanged: "Bisheriger Galeriestand nach Rückprüfung bestätigt.",
      }[transfer.state] : {
        published: "Fotoreihenfolge auf der öffentlichen Website bestätigt.",
        partial: "Ein Teil der Reihenfolge ist bestätigt. Öffne den Website-Vergleich, um die verbleibenden Änderungen zu prüfen.",
        "check-required": "Die übertragene Fotoreihenfolge braucht eine Rückprüfung.", unchanged: "Bisherige Fotoreihenfolge nach Rückprüfung bestätigt.",
      }[transfer.state];
      if (!status) return;
      parent.append(make("p", status, "page-authoring-notice"));
      const workspace = state.workspaceStatus;
      if (!checking || workspace?.connection !== "online" || workspace.readOnlySession !== false
        || !["admin", "publisher"].includes(workspace.user?.role) || workspace.permissions?.canApprove !== true) return;
      if (transfer.revision !== view.draft.revision && typeof transfer.url === "string")
        parent.append(make("p", `Gespeicherte Adresse für die Galerie-Rückprüfung · ${transfer.url}`, "page-authoring-small"));
      if (pilot?.selectable === true) parent.append(button("Pilotmodus für die Galerie-Rückprüfung einschalten", () => work(async bound => {
        const { id, revision } = view.draft;
        const next = await request(`${BASE}/drafts/${encodeURIComponent(id)}/select-squarespace-pilot`, { method: "POST",
          body: JSON.stringify({ sourceScope: session.sourceScope, expectedRevision: revision }) }, bound);
        if (next?.draft?.id !== id || next.draft.revision !== revision || next[pilotKey]?.active !== true) {
          throw new Error("Der Pilotmodus für die Galerie-Rückprüfung konnte nicht bestätigt werden.");
        }
        accept(next, { keepModel: true }); renderEditor();
      })));
      if (pilot?.active !== true) return;
      parent.append(make("p", "Falls der Squarespace-Editor noch geöffnet ist, kehre dort zunächst zur Seitenvorschau zurück.", "page-authoring-small"));
      if (appending) parent.append(make("p", "Ein neues Foto mit unvollständiger Beschreibung muss zuerst im Squarespace-Editor geprüft werden.", "page-authoring-small"));
      parent.append(button(appending ? "Neue Galeriefotos auf der Website prüfen" : "Fotoreihenfolge auf der Website prüfen", () => work(async bound => {
        const { id } = view.draft, { dispatchId } = transfer;
        const method = appending ? "website-gallery-append-recheck" : "website-gallery-reorder-recheck";
        const result = await request(`${BASE}/drafts/${encodeURIComponent(id)}/${method}`, { method: "POST",
          body: JSON.stringify({ sourceScope: session.sourceScope, dispatchId }) }, bound);
        if (view[transferKey] !== transfer) return;
        if (!galleryTransferResult(result, id, "dispatchId", dispatchId) || result.url !== transfer.url) {
          throw new Error("Die Rückprüfung gehört nicht zum gespeicherten Galerieauftrag.");
        }
        view[transferKey] = result;
        if (result.state !== "check-required" && result.url === publishedDraftUrl(view.draft.document)) view.websiteGalleryPilot = pilot;
        renderEditor();
      })));
    }
    async function selectGalleryEditorPilot(shown, bound) {
      if (!galleryEditorPilotSelectable(shown)) return;
      const { id, revision } = view.draft;
      const next = await request(`${BASE}/drafts/${encodeURIComponent(id)}/select-squarespace-pilot`, { method: "POST",
        body: JSON.stringify({ sourceScope: session.sourceScope, expectedRevision: revision }) }, bound);
      if (!galleryEditorPilotSelectable(shown)) return;
      if (next?.draft?.id !== id || next.draft.revision !== revision || next.websiteGalleryPilot?.active !== true) {
        throw Object.assign(new Error("Der Pilotmodus für diese Galerie konnte nicht bestätigt werden."), { code: "website_gallery_pilot_changed" });
      }
      accept(next, { keepModel: true });
      renderEditor();
      await previewWebsiteUpdate(bound);
    }
    async function probeWebsiteGallery(shown, bound) {
      if (!galleryEditorProbeCurrent(shown)) return;
      const { id: draftId, revision: expectedRevision } = view.draft;
      const { bindingRevision: expectedBindingRevision } = view.sync;
      const { sourceScope } = session;
      shown.galleryProbeImageCount = null;
      body.querySelector?.('[data-section="website-gallery-probe-result"]')?.replaceChildren();
      const result = await request(`${BASE}/drafts/${encodeURIComponent(draftId)}/website-gallery-probe`, { method: "POST",
        body: JSON.stringify({ sourceScope, expectedRevision, expectedBindingRevision,
          expectedGalleryFingerprint: shown.galleryEditorProbeFingerprint }) }, bound);
      if (!galleryEditorProbeCurrent(shown)) return;
      if (result?.sourceScope !== sourceScope || result.draftId !== draftId || result.expectedRevision !== expectedRevision
        || result.expectedBindingRevision !== expectedBindingRevision || typeof result.sectionId !== "string"
        || !/^[a-f0-9]{24}$/.test(result.sectionId) || result.imageCount !== shown.galleryReview.before.length) {
        throw Object.assign(new Error("Die Galerieprüfung gehört nicht eindeutig zum angezeigten Website-Vergleich."), { code: "website_gallery_probe_changed" });
      }
      shown.galleryProbeImageCount = result.imageCount;
      renderEditor();
    }
    function renderWebsiteGalleryReview(parent, shown) {
      const review = shown.galleryReview;
      const section = make("section", undefined, "page-authoring-section");
      section.setAttribute("data-section", "website-gallery-review");
      section.append(make("h4", "Galeriefotos, Reihenfolge und Bildtexte"));
      if (review.orderChanged) section.append(make("p", "Die Reihenfolge bereits zugeordneter Fotos ändert sich.", "page-authoring-notice"));
      if (review.heroAffected) section.append(make("p", "Das zugehörige Titelbild bitte mitprüfen.", "page-authoring-notice"));
      if (review.regionAffected) section.append(make("p", "Das zugehörige Bild der Regionskachel bitte mitprüfen.", "page-authoring-notice"));
      const comparison = make("div", undefined, "page-authoring-reader-columns");
      const positionNote = (position, current, unmatched, label) => position === null ? unmatched : position !== current ? `${label} an Position ${position}` : "";
      readerImages(comparison, { gallery: review.before }, "Öffentliche Website",
        image => global.SpeciesExplorerSharedProject?.safeImageUrl(image.source),
        (image, current) => positionNote(image.draftPosition, current, "Nur auf der Website erfasst", "Im Entwurf"));
      readerImages(comparison, { gallery: review.after }, "Intern freigegebener Entwurf",
        image => metadata.get(image.assetId)?.localAvailable === true ? imageUrl(image) : "",
        (image, current) => positionNote(image.websitePosition, current, "Nur im Entwurf erfasst", "Auf der Website"));
      section.append(comparison);
      if (galleryEditorProbeCurrent(shown)) {
        const probe = button("Galerie im Squarespace-Editor prüfen", () => work(bound => probeWebsiteGallery(shown, bound)), { className: "edit-preview-button" });
        probe.setAttribute("data-action", "website-gallery-probe"); section.append(probe);
        if (Number.isSafeInteger(shown.galleryProbeImageCount)) {
          const count = shown.galleryProbeImageCount;
          const status = make("p", `Galerie im Editor bestätigt · ${count} ${count === 1 ? "Foto" : "Fotos"}`, "page-authoring-notice");
          status.setAttribute("data-section", "website-gallery-probe-result"); status.setAttribute("role", "status"); section.append(status);
        }
        if (galleryReorderCurrent(shown)) section.append(button("Fotoreihenfolge übernehmen", () => work(bound => applyGalleryChange(shown, bound, false)),
          { className: "edit-save-button" }));
        if (galleryAppendCurrent(shown)) section.append(button("Neue Galeriefotos übernehmen", () => work(bound => applyGalleryChange(shown, bound, true)),
          { className: "edit-save-button" }));
      } else if (galleryEditorPilotSelectable(shown)) {
        const pilot = button("Pilotmodus für die Galerie einschalten", () => work(bound => selectGalleryEditorPilot(shown, bound)), { className: "edit-preview-button" });
        pilot.setAttribute("data-action", "website-gallery-pilot"); section.append(pilot);
      }
      parent.append(section);
    }
    function renderWebsiteUpdateReview(parent) {
      const shown = websiteUpdateReview;
      if (!shown || !websiteUpdateCurrent(shown.binding)) return;
      const panel = make("section", undefined, "page-authoring-reader");
      panel.setAttribute("data-section", "website-update-review");
      panel.append(make("h3", "Änderungen für die Website vergleichen"), make("p", shown.url));
      for (const warning of shown.warnings) panel.append(make("p", warning, "page-authoring-notice"));
      if (shown.textUpdate) {
        const hasRemoval = shown.textUpdate.eligible.some(row => row.kind === "remove");
        panel.append(make("h4", hasRemoval ? "Rubrikänderungen für die Website auswählen" : "Fachtexte für die Übertragung auswählen"),
          make("p", "Die Freigabe wird auf diesem Gerät gespeichert. Die Übertragung auf die Website ist ein eigener Schritt.", "page-authoring-small"));
        if (new Set(shown.textUpdate.eligible.map(row => row.blockId)).size < shown.textUpdate.eligible.length) {
          panel.append(make("p", "Einige Rubriken stehen im selben Squarespace-Textblock. Wähle je Block eine Rubrik. Öffne nach der Übertragung einen neuen Vergleich für die weiteren Änderungen.", "page-authoring-small"));
        }
        for (const row of shown.textUpdate.eligible) {
          const entry = make("section", undefined, "page-authoring-section");
          const remove = row.kind === "remove";
          entry.append(checkbox(remove ? `${row.title} von der Website entfernen` : row.title, shown.selected.has(row.rubricId), checked => {
            if (websiteUpdateReview !== shown || !websiteUpdateCurrent(shown.binding)) return;
            if (checked) shown.selected.add(row.rubricId); else shown.selected.delete(row.rubricId);
          }, { reviewOnly: true }));
          const comparison = make("div", undefined, "page-authoring-reader-columns");
          for (const [heading, blocks] of [["Öffentliche Website", row.before], [remove ? "Nach dem Entfernen" : "Vorgeschlagener Text", row.after]]) {
            const column = make("div", undefined, "page-authoring-reader-version");
            column.append(make("h5", heading));
            if (blocks.length) readerBlocks(column, blocks, { preserveLevels: true });
            else column.append(make("p", "Überschrift und Text entfallen auf der Website.", "page-authoring-small"));
            comparison.append(column);
          }
          entry.append(comparison); panel.append(entry);
        }
        const approveTexts = button(hasRemoval ? "Ausgewählte Änderungen freigeben" : "Ausgewählte Texte freigeben",
          () => work(bound => approveWebsiteTexts(shown, bound)), { className: "edit-save-button" });
        approveTexts.setAttribute("data-action", "website-text-update-approve"); panel.append(approveTexts);
        if (shown.changes.length) panel.append(make("h4", "Weitere Unterschiede"),
          make("p", "Diese Bereiche benötigen eigene Übernahmeschritte.", "page-authoring-small"));
      } else if (!shown.changes.length) panel.append(make("p", "Keine Unterschiede in den geprüften Inhalten gefunden."));
      if (shown.textBlockers.length) {
        const list = make("ul");
        for (const { title, code } of shown.textBlockers) list.append(make("li", `${title} · ${websiteTextBlockerLabels[code]}`));
        panel.append(make("h4", "Im Editor zu prüfen"), list);
      }
      for (const { id, label, before, after } of shown.changes) {
        if (id === "gallery" && shown.galleryReview) {
          renderWebsiteGalleryReview(panel, shown);
          continue;
        }
        const entry = make("section", undefined, "page-authoring-section");
        entry.append(make("h4", label));
        const comparison = make("div", undefined, "page-authoring-reader-columns");
        for (const [heading, lines] of [["Öffentliche Website", before], ["Intern freigegebener Entwurf", after]]) {
          const column = make("div", undefined, "page-authoring-reader-version");
          column.append(make("h5", heading));
          if (lines?.length) for (const line of lines) column.append(make("p", line, "page-authoring-reader-text"));
          else column.append(make("p", "Kein Eintrag", "page-authoring-small"));
          comparison.append(column);
        }
        entry.append(comparison); panel.append(entry);
      }
      panel.append(button("Website-Vergleich schließen", () => {
        if (websiteUpdateReview !== shown) return;
        clearWebsiteUpdateReview(); renderEditor(); message("Website-Vergleich geschlossen.");
      }));
      parent.append(panel);
    }
    function renderWebsiteReview(parent) {
      if (!websiteReview) return;
      const shown = websiteReview;
      const section = make("section", undefined, "page-authoring-reader");
      section.setAttribute("data-section", "website-review");
      section.append(make("h3", "Fassung von der FN-Website prüfen"), make("p", shown.url));
      if (shown.before && shown.before.templateId !== shown.proposed.templateId)
        section.append(make("p", "Die Übernahme ergänzt die aktuelle Gliederung mit getrenntem Zugverhalten und Brut. Die bisherige Fassung bleibt erhalten.", "page-authoring-notice"));
      for (const warning of shown.warnings || []) section.append(make("p", warning, "page-authoring-notice"));
      const texts = details("Texte, Bilder und Bildfokus vergleichen", "website-version-texts");
      texts.node.open = true; texts.content.className = "page-authoring-reader-columns";
      const previewImages = Array.isArray(shown.publicImagePreviews) ? shown.publicImagePreviews : [];
      const imagePreviews = new Map(previewImages.filter(image => image && typeof image.id === "string" && typeof image.url === "string")
        .map(({ id, url }) => [id, url]));
      const publicImageUrl = image => global.SpeciesExplorerSharedProject?.safeImageUrl(imagePreviews.get(image.id));
      const draftImageUrl = image => metadata.get(image.assetId)?.localAvailable === true ? imageUrl(image) : "";
      for (const [label, document, previewUrl] of [["Gespeicherter Entwurf", shown.before, draftImageUrl],
        ["Öffentliche FN-Artseite", shown.proposed, publicImageUrl]]) {
        if (!document) continue;
        const column = make("div"), editorial = { ...document, gallery: document.images };
        readerTexts(column, editorial, label); readerImages(column, editorial, "Bilder in Seitenreihenfolge", previewUrl);
        for (const [role, name] of [["hero", "Titelbild"], ["overview", "Übersichtsbild"]]) {
          const placement = document.presentation?.[role];
          if (!placement) continue;
          const index = document.images.findIndex(image => image.id === placement.imageId);
          column.append(make("p", `${name} · Bild ${index + 1} · Fokus ${Math.round(placement.x * 100)} / ${Math.round(placement.y * 100)} %`));
          if (role === "overview" && placement.text) column.append(make("p", placement.text));
        }
        texts.content.append(column);
      }
      const stillShown = () => websiteReview === shown && !dirty() && shown.draftId === (view?.draft?.id ?? null)
        && shown.expectedRevision === (view?.draft?.revision ?? null) && Date.parse(shown.expiresAt) > Date.now();
      const label = shown.before ? "Websitefassung in den Entwurf übernehmen" : "Bestehende Artseite zur Bearbeitung öffnen";
      section.append(texts.node,
        button(label, () => work(async bound => {
          if (!stillShown()) return;
          const next = await websiteRequest("website-adopt", { token: shown.token, confirmed: true }, bound);
          requireCurrent(bound);
          if (next.draft?.document?.slug !== session.slug || shown.draftId && next.draft.id !== shown.draftId
            || next.externalPublication !== "not-performed")
            throw new Error("Die Übernahme wurde nicht für diese Art bestätigt.");
          accept(next); session.remoteId = next.draft.id; clearPreview(); renderEditor();
          message(next.sync?.state === "synced" ? "Websitefassung im gemeinsamen Entwurf gespeichert."
            : "Websitefassung im Entwurf gespeichert. Bitte den gemeinsamen Abgleich prüfen.");
          await loadImageMetadata(bound);
        })),
        button("Websitevergleich schließen", () => { websiteReview = null; renderEditor(); }));
      parent.append(section);
    }
    function renderPageConflict(parent) {
      if (!view.sync?.localConflict) return;
      const section = make("section", undefined, "page-authoring-reader");
      section.append(make("h3", "Seitenkonflikt prüfen"), button("Seitenfassungen vergleichen", () => work(async bound => {
        if (dirty()) { message("Bitte die eigenen Eingaben vor dem Vergleich speichern."); return; }
        const expectedRevision = view.draft.revision, expectedBindingRevision = view.sync.bindingRevision;
        const result = await request(`${BASE}/drafts/${encodeURIComponent(view.draft.id)}/conflict-preview`, { method: "POST", body: JSON.stringify({
          sourceScope: session.sourceScope, draftId: view.draft.id, expectedRevision, expectedBindingRevision,
        }) }, bound);
        if (result?.draftId !== view.draft.id || result.localRevision !== expectedRevision || result.bindingRevision !== expectedBindingRevision
          || ![result.localDocument, result.serverDocument].every(document => document?.slug === session.slug
            && Array.isArray(document.sections) && Array.isArray(document.images))) throw new Error("Der Seitenvergleich gehört nicht zur aktuellen Fassung.");
        conflictReview = result; renderEditor(); message("Beide Seitenfassungen sind zum Vergleich geladen.");
      })));
      const panel = make("div"); panel.setAttribute("data-section", "page-conflict-review"); section.append(panel); parent.append(section);
      const shown = conflictReview;
      if (!shown) return;
      const texts = details("Texte und Bildbeschriftungen vergleichen", "page-conflict-texts"); texts.node.open = true;
      texts.content.className = "page-authoring-reader-columns";
      for (const [label, document] of [["Eigene gespeicherte Fassung", shown.localDocument], ["Aktuelle gemeinsame Fassung", shown.serverDocument]]) {
        const column = make("div");
        const editorial = { ...document, gallery: document.images, sections: document.sections.map(item => ({ ...item,
          intentionallyEmpty: Boolean(document.emptyConfirmations?.[item.id]) })) };
        readerTexts(column, editorial, label); column.append(make("p", `Website-Zielbereich ${document.parentPath}`));
        readerImages(column, editorial, "Bilder in Seitenreihenfolge"); texts.content.append(column);
      }
      panel.append(texts.node);
      if (shown.queueOpen) {
        panel.append(make("p", "Bitte den offenen Konflikt zuerst unter „Projektverbindung“ entscheiden und danach die Fassungen erneut vergleichen."));
        return;
      }
      panel.append(button("Gemeinsame Fassung als neuen lokalen Entwurf übernehmen", () => work(async bound => {
        const stillShown = () => conflictReview === shown && !dirty() && view.draft.revision === shown.localRevision
          && view.sync.bindingRevision === shown.bindingRevision && view.sync.localConflict;
        if (!stillShown() || typeof confirmAction !== "function") return;
        const accepted = await confirmAction({ title: "Gemeinsame Fassung lokal übernehmen?",
          message: "Die angezeigte gemeinsame Fassung wird ein neuer lokaler Entwurf. Deine bisherige Fassung bleibt im Verlauf erhalten.",
          confirmLabel: "Als neuen lokalen Entwurf übernehmen" });
        requireCurrent(bound);
        if (!accepted || !stillShown()) return;
        const next = await post("conflict-adopt", { expectedBindingRevision: shown.bindingRevision, serverRevision: shown.serverRevision,
          serverDataHash: shown.serverDataHash, confirmed: true }, bound);
        requireCurrent(bound); accept(next); clearPreview(); renderEditor(); message("Gemeinsame Fassung als neuen lokalen Entwurf übernommen.");
      })));
    }
    function renderReaderRubrics(panel, shown) {
      const rows = shown.rubricComparisons.filter(row => row.requiresChoice || row.state !== "active");
      if (!rows.length) return;
      panel.append(make("h4", "Rubriktexte und Status"));
      if (!shown.rubricChoicesAvailable && rows.some(row => row.requiresChoice))
        panel.append(make("p", "Der Projektdienst braucht ein Update, bevor du zwischen den abweichenden Texten wählen kannst.", "page-authoring-notice"));
      for (const row of rows) {
        const section = make("section", undefined, "page-authoring-section");
        section.append(make("h5", `${row.title} · ${readerRubricStates[row.state]}`));
        const comparison = make("div", undefined, "page-authoring-reader-columns");
        for (const [label, text] of [["Text im Artbestand", row.currentText], ["Text aus Artseitenentwurf", row.pageText]]) {
          const column = make("div", undefined, "page-authoring-reader-version");
          column.append(make("h5", label), make("p", text || "Kein Text", "page-authoring-reader-text"));
          comparison.append(column);
        }
        section.append(comparison);
        if (row.requiresChoice) {
          section.append(selectionField(`Text für ${row.title} wählen`, readerRubricOptions, shown.rubricChoices.get(row.id) || "", (choice) => {
            if (!currentReaderPreview(shown)) return;
            if (choice === "keep-current" || choice === "use-page") shown.rubricChoices.set(row.id, choice);
            else shown.rubricChoices.delete(row.id);
          }, { reviewOnly: true, disabled: !shown.rubricChoicesAvailable }));
        } else {
          section.append(make("p", "Der Status bleibt erhalten. Die Rubrik bleibt in der Leserfassung ausgeblendet.", "page-authoring-small"));
        }
        panel.append(section);
      }
    }
    function renderReaderPreview(parent) {
      const panel = make("section", undefined, "page-authoring-reader"); panel.setAttribute("data-section", "reader-preview"); panel.hidden = !readerPreview && !readerOutcome; parent.append(panel);
      if (readerOutcome) {
        panel.append(make("h3", "Artentwurf vorgemerkt"), make("p", "Die geprüfte Fassung ist vorgemerkt – noch abgleichen."),
          make("p", "Die Änderungen bitte im Artbestand abgleichen und dort separat für die Leserfassung freigeben. Die Websiteveröffentlichung erfolgt als eigener Schritt.", "page-authoring-small"));
        if (readerOutcome.localPageChanged) panel.append(make("p", "Inzwischen liegen neue Seiteneingaben vor. Bitte diese vor einer weiteren Übernahme erneut laden und prüfen. Die geprüfte Fassung bleibt vorgemerkt.", "page-authoring-notice"));
        return;
      }
      const shown = readerPreview;
      if (!shown) return;
      panel.append(make("h3", "Übernahme in den Artbestand prüfen"), make("p", "Die redaktionellen Inhalte werden als neuer Artentwurf vorgemerkt. Anschließend folgen der Abgleich und eine separate Freigabe für die Leserfassung.", "page-authoring-small"));
      const table = make("table", undefined, "page-authoring-reader-summary"), head = make("tr");
      const proposedLabel = shown.rubricComparisons.length ? "Artseitenentwurf" : "Nach Übernahme";
      for (const label of ["Bereich", "Bisheriger Artbestand", proposedLabel]) head.append(make("th", label)); table.append(head);
      const before = readerSummary(shown.before), after = readerSummary(shown.after);
      ["Titel", "Einleitung", "Abschnitte", "Quellen", "Bilder und Reihenfolge"].forEach((label, index) => {
        const row = make("tr"); row.append(make("th", label), make("td", before[index]), make("td", after[index])); table.append(row);
      });
      for (const [field, label] of [["websiteUrl", "Öffentliche Artseite"], ["overviewText", "Übersichtstext"]]) {
        const oldValue = shown.before[field], newValue = shown.after[field];
        if ((oldValue || "") === (newValue || "")) continue;
        const row = make("tr");
        row.append(make("th", label), make("td", oldValue || "–"), make("td", newValue || "–"));
        table.append(row);
      }
      panel.append(table);
      const texts = details("Texte und Quellen vergleichen", "reader-texts"), images = details("Bildtexte und Reihenfolge vergleichen", "reader-images");
      texts.content.className = "page-authoring-reader-columns"; images.content.className = "page-authoring-reader-columns";
      readerTexts(texts.content, shown.before, "Bisheriger Artbestand"); readerTexts(texts.content, shown.after, proposedLabel);
      readerImages(images.content, shown.before, "Bisheriger Artbestand"); readerImages(images.content, shown.after, proposedLabel); panel.append(texts.node, images.node);
      renderReaderRubrics(panel, shown);
      const actions = make("div", undefined, "page-authoring-inline");
      const confirm = button("Als Artentwurf übernehmen", () => work(async (bound) => {
        if (readerPreview !== shown) return;
        if (!currentReaderPreview(shown)) { clearReaderPreview(); renderEditor(); message("Bitte die aktuelle Übernahmevorschau erneut öffnen."); return; }
        if (!readerRubricChoicesComplete(shown)) return;
        const rubricChoices = shown.rubricChoices.size ? Object.fromEntries(shown.rubricChoices) : undefined;
        clearReaderPreview();
        const next = await request(`${BASE}/drafts/${encodeURIComponent(view.draft.id)}/reader-adopt`, {
          method: "POST", body: JSON.stringify({ sourceScope: session.sourceScope, token: shown.token, ...(rubricChoices && { rubricChoices }) }) }, bound);
        requireReaderCurrent(shown.binding);
        if (next?.sourceScope !== session.sourceScope || next.draftId !== view.draft.id || next.queued !== true || !idPattern.test(next.changeId || "")
          || next.speciesId !== session.slug || next.readerApproved !== false || next.externalPublication !== "not-performed") throw new Error("Die Vormerkung der Artfassung wurde nicht eindeutig bestätigt.");
        readerOutcome = { changeId: next.changeId, speciesId: next.speciesId, localPageChanged: next.localPageChanged === true }; renderEditor();
        message(next.localPageChanged === true ? "Die geprüfte Fassung ist vorgemerkt – noch abgleichen. Neue Seiteneingaben bitte vor einer weiteren Übernahme erneut prüfen."
          : "Als Artentwurf vorgemerkt – noch abgleichen. Leserfreigabe und Websiteveröffentlichung erfolgen separat.");
      })); confirm.setAttribute("data-action", "reader-adopt");
      actions.append(confirm, button("Vorschau schließen", () => { clearReaderPreview(); renderEditor(); message("Übernahmevorschau geschlossen. Es wurde kein Artentwurf vorgemerkt."); })); panel.append(actions);
    }
    function imageUrl(image) {
      return `${BASE}/images/${encodeURIComponent(image.assetId)}?scope=${encodeURIComponent(session.sourceScope)}`;
    }
    function loadImageButton(image) {
      return button("Bild vom Projekt laden", () => work(async (bound) => {
        const next = await request(`${BASE}/images/${encodeURIComponent(image.assetId)}/download`, { method: "POST", body: JSON.stringify({ sourceScope: session.sourceScope }) }, bound);
        requireCurrent(bound); const value = imageResult(next, image.assetId);
        if (value.localAvailable !== true) throw new Error("Der Bilddownload ist nicht bestätigt.");
        metadata.set(image.assetId, value); message("Bild auf dieses Gerät geladen."); renderEditor();
      }));
    }
    function renderFocalPoint(parent, label, kind, selectedImage, placement) {
      if (metadata.get(selectedImage.assetId)?.localAvailable !== true) {
        parent.append(make("p", "Lade das Bild für die Vorschau und den Fokuspunkt.", "page-authoring-small"), loadImageButton(selectedImage));
        return;
      }
      const views = make("div", undefined, "page-authoring-focus-views");
      const sourceView = make("div", undefined, "page-authoring-field"), cropView = make("div", undefined, "page-authoring-field");
      const surface = make("div", undefined, "page-authoring-focus-image");
      const source = make("img"), marker = make("span", undefined, "page-authoring-focus-marker");
      source.alt = selectedImage.alt || label; source.draggable = false; source.loading = "lazy";
      marker.setAttribute("aria-hidden", "true"); surface.append(source, marker);
      const crop = make("div", undefined, `page-authoring-focus-crop page-authoring-focus-crop-${kind}`);
      const previewImage = make("img"); previewImage.alt = ""; previewImage.loading = "lazy"; crop.append(previewImage);
      sourceView.append(make("span", "Fokuspunkt im Foto setzen"), surface);
      cropView.append(make("span", "Bildausschnitt als Vorschau"), crop); views.append(sourceView, cropView);
      const sliders = make("div", undefined, "page-authoring-focus-ranges");
      const x = make("input"), y = make("input");
      for (const [input, axis] of [[x, "Horizontal"], [y, "Vertikal"]]) {
        const field = make("label", undefined, "page-authoring-field");
        input.type = "range"; input.min = "0"; input.max = "100"; input.step = "1";
        input.setAttribute("aria-label", `${label}: Bildfokus ${axis.toLowerCase()}`);
        controls.push(input); field.append(make("span", axis), input); sliders.append(field);
      }
      const renderPosition = () => {
        const xPercent = Math.round(placement.x * 100), yPercent = Math.round(placement.y * 100);
        x.value = String(xPercent); y.value = String(yPercent);
        marker.style.left = `${xPercent}%`; marker.style.top = `${yPercent}%`;
        previewImage.style.objectPosition = `${xPercent}% ${yPercent}%`;
      };
      function setPosition(nextX, nextY) {
        if (!Number.isFinite(nextX) || !Number.isFinite(nextY) || !edited()) return;
        placement.x = Math.round(Math.max(0, Math.min(1, nextX)) * 100) / 100;
        placement.y = Math.round(Math.max(0, Math.min(1, nextY)) * 100) / 100;
        renderPosition(); updateActions();
      }
      x.addEventListener("input", () => setPosition(Number(x.value) / 100, placement.y));
      y.addEventListener("input", () => setPosition(placement.x, Number(y.value) / 100));
      let pointer = null;
      const placeFromPointer = (event) => {
        const bounds = source.getBoundingClientRect();
        if (bounds.width && bounds.height) setPosition((event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height);
      };
      surface.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 || event.isPrimary === false || !sameSession() || busy || !source.naturalWidth) return;
        pointer = event.pointerId; surface.setPointerCapture?.(pointer); placeFromPointer(event); event.preventDefault();
      });
      surface.addEventListener("pointermove", (event) => { if (pointer === event.pointerId) placeFromPointer(event); });
      for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
        surface.addEventListener(name, (event) => { if (pointer === event.pointerId) pointer = null; });
      }
      source.addEventListener("error", () => {
        source.removeAttribute("src"); previewImage.removeAttribute("src"); views.hidden = true;
        parent.append(make("p", "Die Bildvorschau kann gerade nicht geladen werden.", "page-authoring-small"));
      }, { once: true });
      source.src = imageUrl(selectedImage); previewImage.src = source.src;
      renderPosition(); parent.append(views, sliders);
    }
    function renderPresentationImages(parent, only = "") {
      const panel = only ? { content: parent } : details("Titelbild und Regionskachel", "presentation-images");
      const hint = only === "hero" ? "Wähle ein Galeriefoto für den Kopf der Artseite."
        : "Wähle ein Foto aus der Galerie des Entwurfs. Die Regionskachel erscheint nach der Veröffentlichung.";
      panel.content.append(make("p", hint, "page-authoring-small"));
      if (only && !model.images.length) {
        panel.content.append(make("p", "Füge zuerst unter „Galeriefotos“ ein Foto zum Entwurf hinzu.", "page-authoring-notice"));
        return;
      }
      const options = [["", "Kein Bild ausgewählt"], ...model.images.map((image, index) => {
        const description = (image.alt || image.caption || "").trim().slice(0, 75);
        return [image.id, description ? `Bild ${index + 1} · ${description}` : `Bild ${index + 1}`];
      })];
      for (const [kind, label] of [["hero", "Titelbild"], ["overview", "Übersichtsbild"]]) {
        if (only && kind !== only) continue;
        const section = make("div", undefined, "page-authoring-block");
        const placement = model.presentation?.[kind];
        section.append(selectionField(label, options, placement?.imageId || "", (imageId) => {
          if (imageId && !model.images.some((image) => image.id === imageId)) return;
          model.presentation ||= { hero: null, overview: null };
          model.presentation[kind] = imageId ? { imageId, x: 0.5, y: 0.5, ...(kind === "overview" ? { text: placement?.text || "" } : {}) } : null;
          renderEditor();
          body.querySelector(`[aria-label="${label}"]`)?.focus?.({ preventScroll: true });
        }));
        const selectedImage = model.images.find((image) => image.id === placement?.imageId);
        if (selectedImage) {
          renderFocalPoint(section, label, kind, selectedImage, placement);
          if (kind === "overview") section.append(field("Kurztext für die Regionskachel", placement.text, (value) => { placement.text = value; }, { type: "textarea", maxLength: 1500 }));
        }
        panel.content.append(section);
      }
      if (panel.node) parent.append(panel.node);
    }
    function renderImages(parent) {
      const section = make("section", undefined, "page-authoring-section"); section.append(make("h3", "Bilder"));
      section.append(checkbox("Bildergalerie vorsehen", model.galleryRequested, (checked) => { model.galleryRequested = checked; }));
      const cards = [];
      model.images.forEach((image, index) => {
        const card = make("article", undefined, "page-authoring-image"), figure = make("div", undefined, "page-authoring-image-view");
        const meta = metadata.get(image.assetId);
        const placeholder = () => { figure.replaceChildren(make("p", "Lade das Bild für die Vorschau."), loadImageButton(image)); };
        if (meta?.localAvailable === true) {
          const img = make("img"); img.alt = image.alt || `Bild ${index + 1}`; img.loading = "lazy";
          img.addEventListener("error", () => { img.removeAttribute("src"); if (sameSession()) { metadata.set(image.assetId, { ...meta, localAvailable: false }); placeholder(); updateActions(); } });
          img.src = imageUrl(image); figure.append(img);
        } else placeholder();
        const fields = make("div", undefined, "page-authoring-stack"); fields.append(make("h4", `Bild ${index + 1}`),
          field(`Alternativtext Bild ${index + 1}`, image.alt, (value) => { image.alt = value; }, { type: "textarea", maxLength: 3000, languageContext: "caption" }),
          field(`Bildunterschrift Bild ${index + 1}`, image.caption, (value) => { image.caption = value; }, { type: "textarea", maxLength: 3000, languageContext: "caption" }),
          checkbox(`Bild ${index + 1} ist bewusst dekorativ`, image.decorative, (checked) => { image.decorative = checked; }));
        if (image.decorative && image.alt) fields.append(make("p", "Bei einem dekorativen Bild den Alternativtext bewusst leeren oder die Bildrolle ändern.", "page-authoring-notice"));
        const ai = imageAiAction(image); if (ai) fields.append(ai);
        const actions = make("div", undefined, "page-authoring-inline"); actions.append(
          button("Bild nach oben", () => { if (index > 0 && edited()) { [model.images[index - 1], model.images[index]] = [model.images[index], model.images[index - 1]]; renderEditor(); } }, { disabled: index === 0 }),
          button("Bild nach unten", () => { if (index < model.images.length - 1 && edited()) { [model.images[index + 1], model.images[index]] = [model.images[index], model.images[index + 1]]; renderEditor(); } }, { disabled: index === model.images.length - 1 }),
          button("Bild aus Entwurf entfernen", () => {
            if (!edited()) return;
            for (const role of ["hero", "overview"]) if (model.presentation?.[role]?.imageId === image.id) model.presentation[role] = null;
            model.images.splice(index, 1); renderEditor();
          }, { className: "danger" }));
        fields.append(actions); card.append(figure, fields); cards.push(card);
      });
      const importPanel = make("div", undefined, "page-authoring-gallery-drop page-authoring-stack");
      const attribution = make("textarea"), files = make("input");
      attribution.rows = 2; attribution.maxLength = 8000; attribution.spellcheck = true; attribution.lang = "de"; attribution.setAttribute("aria-label", "Bildquelle für neue Bilder");
      attribution.value = imageAttribution; attribution.addEventListener("input", () => { if (sameSession() && !busy) imageAttribution = attribution.value; });
      files.type = "file"; files.multiple = true; files.accept = "image/jpeg,image/png,image/webp"; files.setAttribute("aria-label", "Bilddateien auswählen");
      controls.push(attribution, files); importPanel.append(make("p", "Bilder hierher ziehen oder Dateien auswählen. JPEG, PNG oder WebP · bis 20 MB je Bild."), make("label", "Bildquelle / Urheber (optional)"), attribution, files);
      if (imageImportFailures?.draftId === view.draft.id && imageImportFailures.files.length) {
        const report = details(`${imageImportFailures.files.length} übersprungene Dateien`, "gallery-import-errors");
        const list = make("ul");
        for (const failure of imageImportFailures.files) list.append(make("li", failure));
        report.content.append(list); importPanel.append(report.node);
      }
      const importSelected = selection => {
        const selected = Array.from(selection || []), credit = attribution.value;
        if (!selected.length || !sameSession() || busy) return;
        void work(async (bound) => {
          const failures = [];
          let added = 0;
          for (const [index, file] of selected.entries()) {
            requireCurrent(bound);
            const name = file.name || `Bild ${index + 1}`;
            message(`Bild ${index + 1} von ${selected.length} wird geprüft · ${added} hinzugefügt.`);
            try {
              if (model.images.length >= 200) throw new Error("200 Bilder pro Entwurf erreicht.");
              if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 20 * 1024 * 1024) throw new Error("Die Bilddatei ist leer oder größer als 20 MB.");
              const dataBase64 = await fileBase64(file); requireCurrent(bound);
              const response = await request(`${BASE}/images/import`, { method: "POST", body: JSON.stringify({ sourceScope: session.sourceScope, dataBase64, attribution: credit }) }, bound);
              requireCurrent(bound); const image = imageResult(response);
              if (image.localAvailable !== true) throw new Error("Die Bildaufnahme wurde nicht bestätigt.");
              metadata.set(image.id, { ...image, localAvailable: true });
              model.images.push({ id: createId(), assetId: image.id, alt: "", caption: "", decorative: false });
              model.galleryRequested = true;
              added++; changedVersion++; clearPreview();
            } catch (error) {
              requireCurrent(bound);
              if (["workspace_changed", "forbidden", "authentication_required"].includes(error?.code) || [401, 403].includes(error?.status ?? error?.statusCode)) throw error;
              failures.push(`${name}: ${error.message || "Import fehlgeschlagen"}`);
            }
          }
          imageImportFailures = { draftId: view.draft.id, files: failures };
          renderEditor();
          message(`${added} von ${selected.length} Bildern hinzugefügt.${added ? " Zum Behalten den Entwurf speichern." : ""}`
            + (failures.length ? ` ${failures.length} übersprungen. ${failures.slice(0, 3).join(" · ")}${failures.length > 3 ? " · weitere Dateien betroffen" : ""}` : ""));
        });
      };
      files.addEventListener("change", () => { importSelected(files.files); files.value = ""; });
      importPanel.addEventListener("dragover", event => { event.preventDefault(); });
      importPanel.addEventListener("drop", event => { event.preventDefault(); importSelected(event.dataTransfer?.files); });
      section.append(importPanel, ...cards);
      parent.append(section);
    }
    async function fileBase64(file) {
      if (encodeFile) return encodeFile(file);
      const buffer = new Uint8Array(await file.arrayBuffer()); let binary = "";
      for (let index = 0; index < buffer.length; index += 32768) binary += String.fromCharCode(...buffer.subarray(index, index + 32768));
      return global.btoa(binary);
    }
    function imageResult(result, expectedId) {
      if (result?.sourceScope !== session.sourceScope || !idPattern.test(result.image?.id || "") || expectedId && result.image.id !== expectedId)
        throw new Error("Die Bildantwort ist nicht eindeutig an dieses Projekt und Bild gebunden.");
      return result.image;
    }
    function renderEditor() {
      clearAiActions();
      for (const node of body.querySelectorAll?.("details") || []) {
        const key = node.getAttribute("data-editor-group"); if (node.open) expanded.add(key); else expanded.delete(key);
      }
      const scrollTop = body.scrollTop; release(); body.replaceChildren(); controls = []; body.hidden = suspended;
      if (suspended) { updateActions(); return; }
      heading.textContent = `${session.name} · Artseite`;
      if (!listReady || !view?.draft || !model) { renderSelection(); updateActions(); body.scrollTop = scrollTop; return; }
      if (imageMode) {
        heading.textContent = `${session.name} · ${imageModes[imageMode]}`;
        const switcher = make("div", undefined, "page-authoring-toolbar");
        switcher.setAttribute("role", "group");
        switcher.setAttribute("aria-label", "Galerie und Seitenbilder");
        for (const [mode, label] of Object.entries(imageModes)) {
          const choice = button(label, () => {
            if (imageMode === mode) return;
            imageMode = mode; body.scrollTop = 0; renderEditor();
            body.querySelector('[aria-pressed="true"]')?.focus?.();
          });
          choice.setAttribute("aria-pressed", String(imageMode === mode)); switcher.append(choice);
        }
        switcher.append(button("Zur Artseite", () => { imageMode = ""; body.scrollTop = 0; renderEditor(); }));
        const top = make("div", undefined, "page-authoring-toolbar");
        top.append(button("Entwurf speichern", () => work(async (bound) => {
          await save(bound); requireCurrent(bound); message("Bilder und Einstellungen im Artseitenentwurf gespeichert.");
        }), { className: "edit-save-button" }));
        top.append(button("Öffentliche Artseite einlesen", () => work(readWebsite),
          { disabled: view.sync?.state !== "synced" || view.connection !== "online" }));
        body.append(switcher, top, make("p", "Du bearbeitest den Artseitenentwurf. Die Freigabe erfolgt im Artseiteneditor.", "page-authoring-small"));
        renderWebsiteReview(body);
        if (imageMode === "gallery") renderImages(body);
        else renderPresentationImages(body, imageMode);
        updateActions(); body.scrollTop = scrollTop; return;
      }
      const top = make("div", undefined, "page-authoring-toolbar");
      top.append(button("Entwurf speichern", () => work(async (bound) => { await save(bound); requireCurrent(bound); message("Entwurf gespeichert. Websiteveröffentlichung erfolgt separat."); }), { className: "edit-save-button" }));
      top.append(button("Speichern und Vorschau prüfen", () => work(makePreview), { className: "edit-preview-button" }));
      top.append(button("Galerie und Seitenbilder", () => { imageMode = "gallery"; body.scrollTop = 0; renderEditor(); }));
      const artTextStart = button("Arttexte aus dem Bestand vergleichen", () => work(makeArtTextPreview), { className: "edit-preview-button" });
      artTextStart.setAttribute("data-action", "art-texts-preview"); top.append(artTextStart);
      const readerStart = button("In Artbestand übernehmen", () => work(makeReaderPreview), { className: "edit-preview-button" }); readerStart.setAttribute("data-action", "reader-preview"); top.append(readerStart);
      const more = details("Weitere Aktionen", "actions");
      if (model.templateId !== currentTemplate) {
        const upgrade = button("Gliederung aktualisieren", () => work(async bound => {
          if (!templateUpgradeEligible()) return;
          const id = view.draft.id, next = await post("upgrade-template", {}, bound);
          requireCurrent(bound);
          if (next.draft?.id !== id || next.editable?.templateId !== currentTemplate)
            throw new Error("Die neue Artseitengliederung konnte nicht bestätigt werden.");
          accept(next); clearPreview(); renderEditor();
          message("Gliederung aktualisiert. Die bisherige Fassung bleibt erhalten. Bitte die neue Fassung abgleichen.");
        }));
        upgrade.setAttribute("data-action", "upgrade-template");
        more.content.append(upgrade);
      }
      more.content.append(button("Öffentliche Artseite einlesen", () => work(readWebsite),
        { disabled: view.sync?.state !== "synced" || view.connection !== "online" }));
      more.content.append(button("Gespeicherten Entwurf neu laden", () => work(async (bound) => {
          if (dirty()) {
            if (typeof confirmAction !== "function") { message("Bitte offene Eingaben zuerst speichern. Ungespeicherte Eingaben werden nicht ersetzt."); return; }
            const confirmed = await confirmAction({ title: "Gespeicherten Entwurf neu laden?", message: "Die ungespeicherten Eingaben dieser Artseite werden durch den zuletzt gespeicherten Entwurf ersetzt.", confirmLabel: "Gespeicherten Entwurf laden", cancelLabel: "Eingaben behalten" });
            requireCurrent(bound); if (!confirmed) return;
          }
          const next = await request(`${BASE}/drafts/${encodeURIComponent(view.draft.id)}`, undefined, bound); requireCurrent(bound); accept(next); clearPreview();
          renderEditor(); message("Zuletzt gespeicherten Entwurf auf diesem Gerät geladen."); await loadImageMetadata(bound);
        })),
        button("Mit Projekt abgleichen", () => work(async (bound) => {
          await save(bound); requireCurrent(bound); const next = await post("sync", { expectedBindingRevision: view.sync?.bindingRevision ?? null }, bound);
          requireCurrent(bound); accept(next); clearPreview(); renderEditor(); syncMessage();
        })),
        button("Gemeinsamen Stand neu einlesen", () => work(async (bound) => {
          if (dirty()) { message("Bitte eigene Eingaben zuerst speichern. Beim Einlesen werden keine offenen Eingaben ersetzt."); return; }
          const next = await post("refresh", { expectedBindingRevision: view.sync?.bindingRevision ?? null }, bound); requireCurrent(bound); accept(next); clearPreview(); renderEditor(); message("Gemeinsamen Entwurf eingelesen.");
        })),
        button("Artgrundlage aktualisieren", refreshArtData));
      const cms = details("Website-Vorbereitung"); cms.content.append(make("p", view.cmsPilot?.active === true
        ? "Der Pilotmodus ist für diese Artseite aktiv. Du kannst die intern freigegebene Fassung als deaktivierten Squarespace-Entwurf anlegen."
        : cmsAvailable()
        ? "Die freigegebene Fassung kann als unveröffentlichter Squarespace-Entwurf vorbereitet werden."
        : view.cmsPilot?.selectable === true ? "Schalte den Pilotmodus für die gespeicherte Zieladresse dieser Artseite ein."
        : view.cmsPilot ? "Wenn in diesem Explorer-Start bereits eine andere Artseite für den Pilotmodus ausgewählt ist, starte den Explorer für diese Art neu."
        : "Die automatische Neuanlage in Squarespace ist noch nicht verfügbar. Ein Plan veröffentlicht keine Seite."));
      if (websiteSourceBound()) {
        cms.content.replaceChildren(make("p", "Vergleiche die öffentliche Artseite mit der gemeinsam bestätigten Fassung."));
        const updates = button("Änderungen für die Website prüfen", () => work(previewWebsiteUpdate), { className: "edit-preview-button" });
        updates.setAttribute("data-action", "website-update-preview");
        updates.title = "Benötigt eine bestätigte Online-Anmeldung mit Veröffentlichungsrecht und eine abgeglichene Freigabe.";
        cms.content.append(updates);
        renderGalleryTransfer(cms.content);
        renderGalleryTransfer(cms.content, true);
        if (websiteRollbackOffered()) {
          const rollback = button("Rücknahme prüfen", () => work(previewWebsiteRollback), { className: "edit-preview-button" });
          rollback.setAttribute("data-action", "website-text-rollback-preview"); cms.content.append(rollback);
        }
        const approvedRubrics = view.websiteTextApproval?.rubrics;
        if (Array.isArray(approvedRubrics)) cms.content.append(make("p",
          `${view.websiteTextApproval.rollbackOf ? "Rücknahme auf diesem Gerät freigegeben" : "Auf diesem Gerät zur Übertragung freigegeben"} · ${approvedRubrics.length} ${approvedRubrics.length === 1 ? "Fachrubrik" : "Fachrubriken"}`,
          "page-authoring-notice"));
        const transfer = view.websiteTextTransfer, checking = transfer?.state === "check-required";
        if (transfer) {
          const outcome = transfer.rollbackOf ? (transfer.state === "published" ? "Wiederhergestellte Fachtexte auf der Website geprüft"
            : checking ? "Die begonnene Rücknahme braucht eine Rückprüfung." : "Bisher veröffentlichte Fassung nach Rückprüfung bestätigt.")
            : transfer.state === "published" ? (transfer.revision === view.draft.revision ? "Veröffentlichte Fachtexte geprüft" : "Frühere Website-Übertragung geprüft")
              : checking ? "Die begonnene Übertragung braucht eine Rückprüfung." : "Ursprüngliche Fassung nach Rückprüfung bestätigt.";
          cms.content.append(make("p", outcome, "page-authoring-notice"));
        }
        if (checking && transfer.revision !== view.draft.revision && typeof transfer.targetUrl === "string")
          cms.content.append(make("p", `Gespeicherte Adresse für die Rückprüfung · ${transfer.targetUrl}`, "page-authoring-small"));
        if (view.websiteTextTransferConfigured && (approvedRubrics || checking) && view.websiteTextPilot?.selectable === true) {
          cms.content.append(button("Pilotmodus für diese Artseite einschalten", () => work(async bound => {
            const { draft } = view;
            const next = await request(`${BASE}/drafts/${encodeURIComponent(draft.id)}/select-squarespace-pilot`,
              { method: "POST", body: JSON.stringify({ sourceScope: session.sourceScope, expectedRevision: draft.revision }) }, bound);
            if (next?.draft?.id !== draft.id || next.draft.revision !== draft.revision || next.websiteTextTransferAvailable !== true)
              throw new Error("Der Pilotmodus konnte für diese veröffentlichte Artseite nicht bestätigt werden.");
            accept(next, { keepModel: true }); renderEditor();
          })));
        }
        if (checking && view.websiteTextPilot && !view.websiteTextPilot.active && !view.websiteTextPilot.selectable)
          cms.content.append(make("p", "Der Pilot ist für eine andere Artseite aktiv. Öffne den Explorer erneut, um die gespeicherte Adresse auszuwählen.",
            "page-authoring-small"));
        if (view.websiteTextTransferAvailable && (checking || approvedRubrics && transfer?.approvalId !== view.websiteTextApproval.approvalId)) {
          const label = checking ? (transfer.rollbackOf ? "Rücknahme auf der Website prüfen" : "Übertragung auf der Website prüfen")
            : view.websiteTextApproval.rollbackOf ? "Freigegebene Rücknahme übertragen" : "Freigegebene Texte übertragen";
          const apply = button(label,
            () => work(bound => dispatchWebsiteTexts(checking, bound)), { className: "edit-save-button" });
          apply.setAttribute("data-action", checking ? "website-text-update-recheck" : "website-text-update-apply"); cms.content.append(apply);
        }
      } else if (view.cmsPilot?.selectable === true) {
        const pilot = button("Pilotmodus für diese Artseite einschalten", () => work(async (bound) => {
          if (dirty() || view.cmsPilot?.selectable !== true) return;
          const { draft } = view;
          const next = await request(`${BASE}/drafts/${encodeURIComponent(draft.id)}/select-squarespace-pilot`,
            { method: "POST", body: JSON.stringify({ sourceScope: session.sourceScope, draftId: draft.id, expectedRevision: draft.revision }) }, bound);
          if (next.draft?.id !== draft.id || next.draft.revision !== draft.revision || next.cmsPilot?.active !== true) {
            throw new Error("Der Pilotmodus konnte für diese Artseite nicht bestätigt werden.");
          }
          accept(next, { keepModel: true }); renderEditor();
          message("Pilotmodus aktiv. Der Squarespace-Entwurf wird erst über die eigene Schaltfläche angelegt.");
        }));
        pilot.setAttribute("data-action", "cms-pilot");
        cms.content.append(pilot);
      }
      if (view.cms) {
        const cmsStates = { prepared: "Auftrag vorbereitet · noch kein bestätigter Schreibbeginn", dispatched: "Übernahme begonnen · Ausgang noch ungeklärt",
          "saved-unpublished": view.cms.receipt?.schemaVersion === 2 ? "Unveröffentlichter Squarespace-Entwurf gespeichert und erneut geprüft"
            : "Historischer Speicherbeleg · vollständige Rückleseprüfung noch nicht vorhanden", uncertain: "Ausgang ungeklärt · vor einem weiteren Schreiben gezielt prüfen",
          failed: "Übernahme fehlgeschlagen · gespeicherten Ausgang prüfen" };
        const note = cmsOutcomeNote(view.cms);
        const hint = canReplacePreparedCms(view.cms) ? " Die aktuelle Fassung kann den vorbereiteten Auftrag ersetzen."
          : note ? "" : " Es wird keine weitere Seite automatisch angelegt.";
        cms.content.append(make("p", `${cmsStates[view.cms.status] || "Websiteauftrag noch nicht bestätigt"}${view.cms.matchesCurrentRevision === true
          ? "" : " · gehört zu einer früheren Seitenfassung"}.${hint}`, "page-authoring-small"));
        if (note) cms.content.append(make("p", note, "page-authoring-notice"));
      }
      if (!websiteSourceBound() && view.cms?.canContinueDraft === true) {
        const shown = view;
        const continuation = button("Squarespace-Entwurf fortsetzen", () => work(bound => {
          if (view === shown && cmsContinuationEligible()) return writeCmsDraft(shown.cms, bound, true);
        }));
        continuation.setAttribute("data-action", "cms-continue");
        cms.content.append(continuation);
      } else if (!websiteSourceBound() && cmsAvailable()) {
        const createCms = button("Unveröffentlicht in Squarespace anlegen", () => work(createCmsPage), { className: "edit-save-button" });
        createCms.setAttribute("data-action", "cms-create"); cms.content.append(createCms);
      }
      if (view.cms?.canRecheckSave === true) {
        const shown = view;
        const recheck = button("Entwurf in Squarespace prüfen", () => work(bound => recheckCmsSave(shown, bound)), { className: "edit-preview-button" });
        recheck.setAttribute("data-action", "cms-recheck");
        recheck.title = "Liest den gespeicherten Entwurf und vergleicht ihn mit der freigegebenen Fassung.";
        cms.content.append(recheck);
      }
      if (!websiteSourceBound()) {
        if (view.approval && !cmsApprovalConfirmed())
          cms.content.append(make("p", "Gleiche die Freigabe mit dem Artbestand ab, bevor du den Squarespace-Entwurf bearbeitest.", "page-authoring-notice"));
        const plan = button("CMS-Plan vorbereiten", () => work(async (bound) => {
        if (dirty() || !cmsApprovalConfirmed()) return; const next = await post("prepare-cms-plan", { approvalId: view.approval.id }, bound);
        requireCurrent(bound); message(next.artifact ? "Interner Plan vorbereitet. Auf der Website wurde nichts angelegt oder veröffentlicht." : "Website-Vorbereitung wurde nicht bestätigt.");
        })); plan.setAttribute("data-action", "cms-plan"); cms.content.append(plan);
      }
      more.content.append(cms.node);
      top.append(more.node); body.append(top);
      const progress = make("p", saveStateText(), "page-authoring-small");
      progress.setAttribute("data-section", "save-state"); body.append(progress);
      renderPageConflict(body);
      renderArtTextReview(body);
      renderReaderPreview(body);
      renderWebsiteReview(body);
      renderWebsiteUpdateReview(body);
      renderWebsiteRollbackReview(body);
      if (provenMissing) body.append(button("Gemeinsame Erstellung bestätigen", () => work(async (bound) => {
        if (!provenMissing || dirty()) return; provenMissing = false;
        const next = await post("sync", { expectedBindingRevision: view.sync?.bindingRevision ?? null, confirmedCreate: true }, bound);
        requireCurrent(bound); accept(next); renderEditor(); syncMessage();
      })));
      const settings = details("Seitentitel und Zielbereich", "settings"); settings.content.append(make("p", `Gebundene Art: ${session.name}`),
        field("Seitentitel", model.title, (value) => { model.title = value; }, { type: "textarea", rows: 1, languageContext: "heading" }), websiteTarget("Website-Zielbereich", model.parentPath, (value) => { model.parentPath = value; }),
        make("p", `Vorlage: ${templateName(model.templateId)}`, "page-authoring-small")); body.append(settings.node);
      const intro = make("section", undefined, "page-authoring-section");
      intro.append(make("h3", "Kurzer Einstieg (optional)"), make("p", "Dieser Text steht direkt unter dem Seitentitel. Lass ihn leer, wenn die Seite direkt mit Allgemein beginnen soll.", "page-authoring-small"));
      paragraphField(intro, model.introduction, "Kurzer Einstieg", blocks => { model.introduction = blocks; }, "Einleitung"); body.append(intro);
      for (const section of model.sections) {
        const stored = view.draft.document.sections.find((item) => item.id === section.id);
        const panel = make("section", undefined, "page-authoring-section"); panel.setAttribute("data-editor-group", `section:${section.id}`);
        panel.append(make("h3", section.title));
        if (stored?.kind === "general-module") {
          const values = new Map((view.draft.document.species?.general || []).map(field => [field.label, field.value]));
          const summary = make("dl", undefined, "page-authoring-general");
          for (const label of generalLabels) summary.append(make("dt", label), make("dd", values.get(label)?.trim() || "Fehlt"));
          panel.append(make("p", "Diese Angaben kommen aus der Art im Artbestand.", "page-authoring-small"), summary);
          artMedia(panel, "portrait", "Artporträt", "portrait-file");
          panel.append(button("Artgrunddaten neu einlesen", refreshArtData));
        } else if (stored?.kind === "map-module") {
          artMedia(panel, "map", "Verbreitungskarte", "map-file");
          panel.append(button("Karte aus Artbestand neu einlesen", refreshArtData));
        }
        if (stored?.kind === "editorial" || section.blocks.length) paragraphField(panel, section.blocks, `Text für ${section.title}`, blocks => { section.blocks = blocks; }, section.title);
        if (stored?.kind === "editorial" && model.templateId === currentTemplate)
          panel.append(checkbox("Text für diese Rubrik einplanen", section.requested, checked => { section.requested = checked; renderEditor(); }));
        const title = details("Überschrift bearbeiten", `title:${section.id}`);
        title.content.append(field(`Überschrift ${section.id}`, section.title, value => { section.title = value; }, { type: "textarea", rows: 1, languageContext: "heading" }));
        panel.append(title.node);
        addSources(panel, section.sources, "Abschnittsquellen", `sources:${section.id}`);
        const ai = sectionAiActions(section, stored); if (ai) panel.append(ai);
        if (stored?.kind === "editorial" && !hasText(section.blocks)) {
          const confirmed = Boolean(view.draft.document.emptyConfirmations?.[section.id]) && stored.title === section.title && JSON.stringify(stored.blocks) === JSON.stringify(section.blocks);
          const optional = model.templateId === currentTemplate && !section.requested;
          panel.append(make("p", confirmed ? "Bewusst leer · bestätigt" : optional ? "Leer · wird weggelassen"
            : "Text fehlt. Diesen Abschnitt nur nach bewusster Entscheidung leer lassen.", "page-authoring-notice"));
          if (!confirmed && !optional) panel.append(button(`„${section.title}“ bewusst leer lassen`, () => work(async (bound) => {
            await save(bound); requireCurrent(bound);
            const next = await post("confirm-empty", { sectionId: section.id, confirmed: true, reason: "Im Artseiteneditor ausdrücklich als bewusst leer bestätigt" }, bound);
            requireCurrent(bound); accept(next); clearPreview(); renderEditor(); message(`„${section.title}“ bleibt bewusst leer.`);
          })));
        }
        body.append(panel);
      }
      addSources(body, model.sources, "Weitere Seitenquellen"); renderImages(body); renderPresentationImages(body); renderPreview(body); updateActions(); body.scrollTop = scrollTop;
    }
    function templateName(id) { const template = info?.templates?.find((item) => item.id === id); return id === currentTemplate ? "Aktuelle FN-Gliederung" : template?.name || template?.label || (template?.sections?.length > 8 ? "Erweiterte FN-Gliederung" : "Kompakte FN-Gliederung"); }
    function syncMessage() {
      message(view.sync?.state === "synced" && !view.sync.localPending ? "Entwurf im Projekt bestätigt. Auf der Website wurde nichts veröffentlicht."
        : view.sync?.localConflict ? "Gemeinsamer Abgleich mit Konflikt. Beide Fassungen bleiben erhalten."
          : view.sync?.errorCode === "page_presentation_server_required"
            ? "Der Projektdienst benötigt ein Update für Titelbild und Regionskachel. Dein Entwurf mit Fotos und Fokuspunkten bleibt gespeichert."
            : "Lokal gespeichert. Der gemeinsame Abgleich ist noch nicht bestätigt.");
    }
    async function submitNewDraft(bound) {
      let next;
      try {
        next = await request(`${BASE}/drafts`, { method: "POST", body: JSON.stringify(pendingCreate.input) }, bound);
      } catch (error) {
        requireCurrent(bound);
        if (["pending_review", "species_source_changed", "page_seed_too_large"].includes(error?.code)) {
          pendingCreate = null;
          session.remoteId = null;
        }
        throw error;
      }
      requireCurrent(bound);
      accept(next);
      pendingCreate = null;
      const copied = view.draft.document.sections.some(section => section.kind === "editorial" && hasText(section.blocks));
      message(copied ? "Artseitenentwurf angelegt. Aktive Arttexte aus dem Artbestand sind übernommen."
        : "Artseitenentwurf angelegt. Texte und Bilder können jetzt ergänzt werden.");
      renderEditor();
    }
    function renderSelection() {
      if (!listReady) {
        body.append(make("p", "Die vorhandenen Artseitenentwürfe konnten noch nicht vollständig geladen werden."),
          button("Entwürfe erneut laden", () => open({ id: session.speciesId, slug: session.publicSlug, germanName: session.name, sourceScope: session.sourceScope })));
        return;
      }
      if (pendingCreate) {
        body.append(make("p", "Der Anlegeversuch wurde nicht eindeutig bestätigt. Bitte zuerst denselben Entwurf prüfen; es wird kein zweiter Entwurf automatisch angelegt."),
          button("Angelegten Entwurf prüfen", () => work(async (bound) => {
            let next;
            try { next = await request(`${BASE}/drafts/${encodeURIComponent(pendingCreate.input.draftId)}`, undefined, bound); }
            catch (error) {
              requireCurrent(bound);
              if (error?.status === 404 || error?.statusCode === 404 || error?.code === "draft_not_found") {
                pendingCreate.missing = true; renderEditor(); message("Dieser Anlegeversuch ist auf dem Gerät nicht vorhanden. Eine erneute Anlage muss bewusst bestätigt werden."); return;
              }
              throw error;
            }
            requireCurrent(bound);
            if (!next.draft && !next.remoteOnly && next.sourceScope === session.sourceScope) {
              pendingCreate.missing = true; renderEditor(); message("Dieser Anlegeversuch ist auf dem Gerät nicht vorhanden. Eine erneute Anlage muss bewusst bestätigt werden."); return;
            }
            accept(next); pendingCreate = null; message("Den vorhandenen Entwurf des Anlegeversuchs eingelesen."); renderEditor(); await loadImageMetadata(bound);
          })));
        if (pendingCreate.missing) body.append(button("Neuanlage ausdrücklich bestätigen", () => work(async (bound) => {
          if (!pendingCreate?.missing) return;
          await submitNewDraft(bound);
        }), { disabled: info?.permissions?.canCreate !== true || state.workspaceStatus?.permissions?.canCreate !== true }));
        return;
      }
      if (view?.remoteOnly) {
        const offline = state.workspaceStatus?.connection === "offline";
        const cached = view.remoteOnly.object?.revision;
        const canOpenCached = idPattern.test(cached || "") && view.remoteOnly.evidence?.trusted === true
          && !view.remoteOnly.localPending && !view.remoteOnly.localConflict;
        const description = !offline ? "Für diese Art liegt ein gemeinsamer Entwurf vor. Er wird erst nach deiner Auswahl auf dieses Gerät eingelesen."
          : canOpenCached ? "Der zuletzt geladene Stand liegt auf diesem PC. Du kannst ihn bearbeiten und später mit dem Projekt abgleichen."
            : "Für diesen Entwurf fehlt ein eindeutig bestätigter Stand auf diesem PC. Bitte mit dem Projekt verbinden und erneut öffnen.";
        body.append(make("p", description),
          button(offline ? "Zuletzt geladenen Entwurf öffnen" : "Gemeinsamen Entwurf einlesen", () => work(async (bound) => {
            const id = view.remoteOnly.draftId || view.remoteOnly.data?.pageId || view.remoteOnly.object?.data?.pageId || session.remoteId;
            const next = await request(`${BASE}/drafts/${encodeURIComponent(id)}/refresh`, { method: "POST", body: JSON.stringify({ sourceScope: session.sourceScope,
              draftId: id, mutationId: createId(), expectedBindingRevision: null, ...(offline ? { expectedCachedRevision: cached } : {}) }) }, bound);
            requireCurrent(bound); accept(next);
            if (offline) message("Zuletzt geladenen Entwurf geöffnet. Änderungen werden auf diesem PC gespeichert.");
            renderEditor(); await loadImageMetadata(bound);
          }), { disabled: offline && !canOpenCached })); return;
      }
      if (candidates.length) {
        body.append(make("p", "Für diese Art sind mehrere Entwürfe vorhanden. Bitte einen auswählen."));
        for (const candidate of candidates) body.append(button(candidate.title || "Artseitenentwurf", () => work(async (bound) => {
          session.remoteId = candidate.id; const next = await request(`${BASE}/drafts/${encodeURIComponent(candidate.id)}`, undefined, bound); requireCurrent(bound); accept(next); candidates = []; renderEditor(); await loadImageMetadata(bound);
        }))); return;
      }
      if (session.knownWebsite) {
        if (imageMode) heading.textContent = `${session.name} · ${imageModes[imageMode]}`;
        if (websiteReview) renderWebsiteReview(body);
        else body.append(make("p", "Die öffentliche Artseite kann als gemeinsame Bearbeitungsfassung eingelesen werden."),
          button("Öffentliche Artseite einlesen", () => work(readWebsite),
            { disabled: state.workspaceStatus?.connection !== "online" || info?.permissions?.canCreate !== true }));
        return;
      }
      body.append(make("p", `Du bereitest die Website-Seite für „${session.name}“ vor. Weitere Arten legst du in der Artenliste über „Neue Art“ an.`));
      if (!createValues) createValues = { parentPath: "", title: session.name };
      const canCreate = info?.permissions?.canCreate === true && state.workspaceStatus?.permissions?.canCreate === true;
      const createNotice = state.workspaceStatus?.connection !== "online" || info?.connection !== "online"
        ? "Verbinde dich mit dem Projekt, um einen Artseitenentwurf anzulegen."
        : "Für einen neuen Artseitenentwurf braucht dein Projektkonto das Recht zur Anlage.";
      if (global.SpeciesExplorerWebsitePages?.pagePresentation && state.websitePagesSnapshot?.status !== "ready")
        body.append(button("Vorhandene öffentliche Artseite suchen", () => work(readWebsite), { disabled: !canCreate }));
      body.append(field("Neuer Seitentitel", createValues.title, (value) => { createValues.title = value; }, { type: "textarea", rows: 1, languageContext: "heading" }), websiteTarget("Neuer Website-Zielbereich", createValues.parentPath, (value) => { createValues.parentPath = value; }),
        button("Artseitenentwurf anlegen", () => work(async (bound) => {
          if (!/^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(createValues.parentPath) || !createValues.title.trim()) {
            message("Bitte einen Seitentitel und die passende Website-Region angeben."); return;
          }
          const newId = createId(); session.remoteId = newId;
          pendingCreate = { missing: false, input: { sourceScope: session.sourceScope, draftId: newId, mutationId: createId(),
            slug: session.slug, parentPath: createValues.parentPath, title: createValues.title } };
          await submitNewDraft(bound);
        }), { className: "edit-save-button", disabled: !canCreate }));
      if (!canCreate) body.append(make("p", createNotice, "page-authoring-notice"));
    }
    async function loadImageMetadata(bound) {
      for (const image of model?.images || []) {
        requireCurrent(bound); if (metadata.has(image.assetId)) continue;
        try { const next = await request(`${BASE}/images/${encodeURIComponent(image.assetId)}/metadata?scope=${encodeURIComponent(session.sourceScope)}`, undefined, bound); requireCurrent(bound); metadata.set(image.assetId, imageResult(next, image.assetId)); }
        catch (error) { requireCurrent(bound); metadata.set(image.assetId, { localAvailable: false }); }
      }
      requireCurrent(bound); renderEditor();
    }
    async function open(species, { images = "" } = {}) {
      const slug = species?.id, publicSlug = species?.slug || slug;
      if (busy || state.workspace !== "shared-project" || !state.editMode || state.workspaceStatus?.permissions?.canEdit !== true
        || !species?.sourceScope || species.sourceScope !== scope() || state.selectedId !== species.id || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug || "")) return false;
      const key = `${scope()}:${species.id}`;
      if (opened && session?.key !== key && (dirty() || creationDirty())) { message("Bitte die aktuelle Bearbeitung zuerst bewusst schließen. Eingaben bleiben erhalten."); return false; }
      if (session?.key !== key && (dirty() || creationDirty())) remember();
      if (session?.key !== key) { model = null; view = null; baseline = ""; createValues = null; imageAttribution = ""; pendingCreate = null; imageImportFailures = null; metadata.clear(); }
      imageMode = Object.hasOwn(imageModes, images) ? images : "";
      const linkedPage = /^https:\/\/www\.fnwildlifetravel\.de\/wildlife\/[a-z0-9-]+\/([a-z0-9-]+)$/.exec(species.editorial?.websiteUrl || "");
      const knownWebsite = linkedPage?.[1] === publicSlug
        || state.websitePagesSnapshot?.pages?.some(page => page.slug === slug || page.slug === publicSlug) === true;
      session = { key, identity: identityKey(), speciesId: species.id, slug, publicSlug, name: species.germanName || species.scientificName || slug,
        sourceScope: scope(), remoteId: null, knownWebsite };
      authority = authorityKey(); suspended = false; opened = true; generation++; listReady = false; clearPreview(); readerOutcome = null; body.hidden = false;
      if (typeof dialog.showModal === "function" && !dialog.open) dialog.showModal(); else dialog.setAttribute("open", "");
      clearAiActions(); body.replaceChildren(); controls = []; message("Artseitenentwürfe werden geladen…");
      return work(async (bound) => {
        info = await request(BASE, undefined, bound); requireCurrent(bound);
        if (info.sourceScope !== session.sourceScope || info.available !== true || info.permissions?.canEdit !== true || !Array.isArray(info.templates)) throw new Error("Der Artseitenbereich ist nicht verfügbar.");
        const list = await request(`${BASE}/drafts`, undefined, bound); requireCurrent(bound);
        if (list.sourceScope !== session.sourceScope || !Array.isArray(list.drafts) || !Array.isArray(list.remoteDrafts)) throw new Error("Die Entwurfsliste ist nicht bestätigt.");
        listReady = true;
        const local = (list.drafts || []).filter((item) => item.draft?.document?.slug === slug).map((item) => ({ id: item.draft.id, title: item.draft.document.title }));
        const remote = (list.remoteDrafts || []).filter((item) => item.slug === slug).map((item) => ({ id: item.draftId, title: item.title }));
        candidates = [...local, ...remote];
        const retained = dirty() && model?.slug === slug || pendingCreate ? { model, baseline, view, createValues, imageAttribution, pendingCreate } : preserved.get(key);
        if (retained) { model = retained.model ? copy(retained.model) : null; baseline = retained.baseline; view = retained.view ? copy(retained.view) : null;
          createValues = retained.createValues ? copy(retained.createValues) : null; imageAttribution = retained.imageAttribution || ""; pendingCreate = retained.pendingCreate ? copy(retained.pendingCreate) : null;
          if (pendingCreate) session.remoteId = pendingCreate.input.draftId;
          if (model) candidates = []; message("Eigene ungespeicherte Eingaben wieder geöffnet. Vor dem Abgleich bitte prüfen und speichern."); }
        else if (candidates.length === 1) {
          session.remoteId = candidates[0].id; const next = await request(`${BASE}/drafts/${encodeURIComponent(candidates[0].id)}`, undefined, bound); requireCurrent(bound); accept(next); candidates = []; message("");
        } else { model = null; view = null; message(""); }
        renderEditor();
        if (knownWebsite && !view?.draft && !candidates.length && !pendingCreate && info.permissions.canCreate
          && state.workspaceStatus?.connection === "online") await readWebsite(bound);
        await loadImageMetadata(bound); requireCurrent(bound);
      });
    }
    function creationDirty() { return Boolean(pendingCreate || !model && createValues && (createValues.parentPath || createValues.title !== session?.name)); }
    function remember() { if (session) preserved.set(session.key, { model: model ? copy(model) : null, baseline, view: view ? copy(view) : null, createValues: createValues ? copy(createValues) : null, imageAttribution, pendingCreate: pendingCreate ? copy(pendingCreate) : null }); }
    async function close() {
      if (!opened || busy || pendingClose) return false;
      const closingSession = session, boundGeneration = generation;
      if (dirty() || creationDirty()) {
        pendingClose = true; updateActions(); let confirmed = false;
        try { if (typeof confirmAction === "function") confirmed = await confirmAction({ title: "Bearbeitung schließen?", message: "Ungespeicherte Eingaben bleiben in dieser geöffneten Explorer-Sitzung erhalten. Sie sind noch nicht dauerhaft gespeichert.", confirmLabel: "Schließen und Eingaben merken", cancelLabel: "Weiter bearbeiten" }); }
        catch { message("Das Schließen wurde nicht bestätigt. Eigene Eingaben bleiben geöffnet."); return false; }
        finally { pendingClose = false; updateActions(); }
        if (!confirmed || session !== closingSession || generation !== boundGeneration) { if (!confirmAction) message("Ungespeicherte Eingaben: bitte erst speichern oder weiter bearbeiten."); return false; }
      }
      if (dirty() || creationDirty()) remember();
      generation++; clearAiActions(); clearPreview(); readerOutcome = null; release(); opened = false;
      if (typeof dialog.close === "function" && dialog.open) dialog.close(); else dialog.removeAttribute("open"); return true;
    }
    closeButton.addEventListener("click", () => { void close(); });
    dialog.addEventListener("cancel", (event) => { event.preventDefault(); void close(); });
    let backdropStarted = false;
    dialog.addEventListener("pointerdown", (event) => { backdropStarted = event.target === dialog; });
    dialog.addEventListener("pointercancel", () => { backdropStarted = false; });
    dialog.addEventListener("click", (event) => { if (backdropStarted && event.target === dialog) void close(); backdropStarted = false; });
    return Object.freeze({ open, stateChanged, close, hasUnsavedChanges: () => dirty() || creationDirty() || preserved.size > 0, get busy() { return busy || pendingClose; } });
  }
  global.SpeciesExplorerPageAuthoring = Object.freeze({ createPageAuthoringController });
})(globalThis);
