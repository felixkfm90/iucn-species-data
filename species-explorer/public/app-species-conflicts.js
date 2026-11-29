(function initializeSpeciesConflicts(global) {
  "use strict";
  const BASE = "/api/shared-project/species/conflicts";
  const EDITORIAL_BLOCK = "editorial_adoption_review_required";
  const KEEP_SERVER_LABEL = "Serverfassung verbindlich beibehalten";
  const FIELDS = Object.freeze({ englishName: ["Englischer Name", 160], size: ["Größe", 240], weight: ["Gewicht", 240], lifeExpectancy: ["Lebenserwartung", 240] });
  const RUBRIC_STATES = Object.freeze({ active: "Aktiv", "in-preparation": "In Vorbereitung", "not-relevant": "Nicht relevant", missing: "Fehlt" });
  const valueText = (part) => part?.present ? String(part.value ?? "") || "Leer" : "Nicht erfasst";
  const rubricText = (part) => `${RUBRIC_STATES[part.value.state]} · ${part.value.text || "Ohne Text"}`;
  const isRubric = (field) => field.key.startsWith("rubric:");
  const isTaxonomy = (field) => field.key === "taxonomy";
  const customField = (field) => Object.hasOwn(FIELDS, field.key);
  const labelFor = (field) => customField(field) ? FIELDS[field.key][0] : field.label;
  const partText = (field, part) => isRubric(field) ? rubricText(part) : valueText(part);
  const sameValue = (a, b, field) => Boolean(a?.present) === Boolean(b?.present) && (!a?.present
    || (isRubric(field) ? a.value.state === b.value.state && a.value.text === b.value.text : a.value === b.value));
  const choiceFields = (review) => [...review.fields, review.taxonomy, review.nameCorrection, ...(review.rubrics || [])].filter(Boolean);

  function createSpeciesConflictReview({ root, fetchJson, confirmAction, onResolved = () => {}, onDirtyChange = () => {},
    getContext = () => null, canEdit = () => true, documentRef = global.document } = {}) {
    if (!root || !documentRef?.createElement || typeof fetchJson !== "function" || typeof confirmAction !== "function") {
      throw new TypeError("Artvergleich, geschützte API und Bestätigung sind erforderlich.");
    }
    const create = (tag, text, className) => {
      const node = documentRef.createElement(tag);
      if (text !== undefined) node.textContent = String(text);
      if (className) node.className = className;
      return node;
    };
    const button = (text, handler) => {
      const node = create("button", text); node.type = "button";
      node.addEventListener("click", () => { void handler(); }); return node;
    };
    const shell = create("section", undefined, "species-conflict-review"), heading = create("h3", "Grunddaten vergleichen");
    heading.tabIndex = -1;
    const message = create("p", "", "shared-project-message"), content = create("div"), previewRoot = create("div");
    message.setAttribute("role", "status"); message.setAttribute("aria-live", "polite");
    const actions = create("div", undefined, "edit-actions shared-project-actions"), reload = button("Vergleich neu laden", () => loadReview(conflictId));
    const keepServer = button("Serverfassung beibehalten", prepareServer), prepare = button("Änderungen prüfen", prepareChanges);
    const apply = button("Geprüfte Grunddaten übernehmen", resolveChanges), close = button("Vergleich schließen", closeReview);
    prepare.className = "edit-preview-button";
    apply.className = "edit-save-button";
    actions.append(close, reload, keepServer, prepare, apply);
    const introduction = create("p");
    shell.append(heading, introduction, message, content, previewRoot, actions);
    root.replaceChildren(shell); root.hidden = true;
    let project = null, projectKey = "", identity = "", reviewIdentity = "", reviewContext = "", review = null, conflictId = "";
    let choices = {}, preview = null, dirty = false, busy = false, confirming = false, stopped = false, stale = false;
    let generation = 0, editGeneration = 0, notifiedDirty = false;
    let inputs = [];
    function contextKey() { try { return JSON.stringify(getContext()); } catch { return "unavailable"; } }
    function hasUnsavedChanges() { return !stopped && (dirty || busy || confirming); }
    function notifyDirty() {
      const next = hasUnsavedChanges(); if (next !== notifiedDirty) { notifiedDirty = next; onDirtyChange(next); }
    }
    function setMessage(text) { message.textContent = text; message.hidden = !text; }
    function canRead() { return !stopped && project?.permissions?.canRead === true; }
    function canDecide() {
      return canRead() && canEdit() && project?.permissions?.canEdit === true && project.status?.connection === "online"
        && !project.status?.readOnlySession && review?.connection === "online" && !stale
        && reviewIdentity === identity && reviewContext === contextKey();
    }
    function isEditorialConflict() { return review?.resolutionBlock?.code === EDITORIAL_BLOCK; }
    function canResolve() { return canDecide() && review.canResolve === true && !isEditorialConflict(); }
    function canKeepServer() { return canDecide() && isEditorialConflict() && review.canKeepServer === true; }
    function canApply() {
      return Boolean(preview?.token) && preview.editGeneration === editGeneration
        && (preview.strategy === "current" ? canKeepServer() : canResolve());
    }
    function clearPreview() { preview = null; previewRoot.replaceChildren(); }
    function fieldChoiceValid(field) {
      const choice = choices[field.key];
      if (!choice) return !field.requiresChoice;
      if (choice.kind === "server") return true;
      if (choice.kind === "local") {
        const local = field.localVersions?.find((version) => version.changeId === choice.changeId);
        return Boolean(local) && !(field.server?.present && !local.present);
      }
      return customField(field) && choice.kind === "custom" && typeof choice.value === "string" && Boolean(choice.value.trim())
        && choice.value.length <= FIELDS[field.key][1] && !/[\x00-\x1f\x7f]/.test(choice.value);
    }
    function controls() {
      const editable = canResolve() && !busy && !confirming;
      reload.disabled = !canRead() || busy || confirming || !conflictId;
      keepServer.disabled = busy || confirming || (!editable && !canKeepServer());
      prepare.disabled = !editable || !review || !choiceFields(review).every(fieldChoiceValid);
      apply.disabled = busy || confirming || !canApply();
      close.disabled = busy || confirming;
      for (const input of inputs) input.disabled = !editable;
    }
    function changed() {
      if (!canResolve()) return false;
      dirty = true; editGeneration++; clearPreview(); setMessage(""); notifyDirty(); controls(); return true;
    }
    function ticket() { return { generation, context: contextKey() }; }
    function current(value) {
      if (stopped || value.generation !== generation) return false;
      if (value.context === contextKey()) return true;
      stale = true; clearPreview(); controls();
      setMessage("Die Projektansicht wurde gewechselt. Deine Auswahl bleibt erhalten; bitte den Vergleich neu laden.");
      return false;
    }
    function warnings(parent, items = []) {
      if (!items.length) return;
      const details = create("details"), list = create("ul"); details.append(create("summary", `Hinweise (${items.length})`), list);
      for (const item of items) if (typeof item === "string") list.append(create("li", item)); parent.append(details);
    }
    function addComparison(parent, field) {
      const details = create("details"), list = create("ul");
      details.append(create("summary", "Erhaltene Fassungen ansehen"), list);
      for (const [label, part] of [["Ausgangsfassung", field.base], ["Damals geladener Serverstand", field.historicalCurrent], ["Konfliktvorschlag", field.proposed]]) {
        list.append(create("li", `${label}: ${partText(field, part)}`));
      }
      for (const [index, version] of (field.localVersions || []).entries()) list.append(create("li", `Lokale Fassung ${index + 1}: ${partText(field, version)}`));
      parent.append(details);
    }
    function renderField(tbody, field) {
      const rubric = isRubric(field), row = create("tr"), label = create("th", labelFor(field)), server = create("td", partText(field, field.server));
      label.setAttribute("scope", "row");
      const local = create("td"); addComparison(local, field);
      const selection = create("td"), select = create("select"), custom = customField(field) ? create("input") : null;
      select.setAttribute("aria-label", `${labelFor(field)} wählen`);
      const option = (value, text, disabled = false) => { const node = create("option", text); node.value = value; node.disabled = disabled; select.append(node); };
      option("", field.requiresChoice ? "Bitte bewusst wählen" : "Serverwert unverändert lassen");
      const optionText = (part) => rubric ? RUBRIC_STATES[part.value.state] : isTaxonomy(field)
        ? valueText(part).split(" · ", 1)[0] : valueText(part);
      option("server", `Server: ${optionText(field.server)}`);
      for (const [index, version] of (field.localVersions || []).entries()) {
        const unavailable = field.server?.present && !version.present;
        option(`local:${version.changeId}`, `Lokale Fassung ${index + 1}: ${optionText(version)}${unavailable ? " (vorhandenen Wert erhalten)" : ""}`, unavailable);
      }
      if (custom) option("custom", "Eigenen Wert eingeben");
      const chosen = choices[field.key];
      select.value = chosen?.kind === "local" ? `local:${chosen.changeId}` : chosen?.kind || "";
      if (custom) {
        custom.type = "text"; custom.setAttribute("aria-label", `Eigener Wert: ${labelFor(field)}`); custom.maxLength = FIELDS[field.key][1];
        custom.value = chosen?.kind === "custom" ? chosen.value : ""; custom.hidden = chosen?.kind !== "custom";
        custom.addEventListener("input", () => {
          if (!changed()) return; choices[field.key] = { kind: "custom", value: custom.value }; controls();
        });
      }
      select.addEventListener("change", () => {
        if (!changed()) return;
        if (select.value === "server") choices[field.key] = { kind: "server" };
        else if (select.value === "custom" && custom) choices[field.key] = { kind: "custom", value: custom.value };
        else if (select.value.startsWith("local:")) choices[field.key] = { kind: "local", changeId: select.value.slice(6) };
        else delete choices[field.key];
        if (custom) custom.hidden = select.value !== "custom";
        controls();
      });
      inputs.push(select); selection.append(select);
      if (custom) { inputs.push(custom); selection.append(custom); }
      row.append(label, server, local, selection); tbody.append(row);
    }
    function renderReview() {
      content.replaceChildren(); inputs = []; clearPreview();
      if (!review) { controls(); return; }
      const rubrics = review.rubrics || [];
      heading.textContent = rubrics.length ? "Grunddaten und Arttexte vergleichen"
        : review.taxonomy ? "Grunddaten und Taxonomie vergleichen" : "Grunddaten vergleichen";
      introduction.textContent = rubrics.length ? "Wähle je Arttextrubrik eine erhaltene Fassung. Ihr Status und Text werden gemeinsam übernommen."
        : "Vergleiche die erhaltenen Fassungen und wähle die passenden Grunddaten. Interne Freigabe und Websiteveröffentlichung erfolgen separat.";
      if (isEditorialConflict()) {
        heading.textContent = "Artseitenkonflikt prüfen";
        introduction.textContent = "Du kannst die aktuelle Serverfassung beibehalten und danach die Übernahme im Artseitenentwurf neu prüfen.";
      }
      apply.textContent = isEditorialConflict() ? KEEP_SERVER_LABEL
        : rubrics.length || review.taxonomy ? "Geprüfte Änderungen übernehmen" : "Geprüfte Grunddaten übernehmen";
      content.hidden = reviewIdentity !== identity;
      content.append(create("h4", review.germanName), create("p", review.scientificName));
      content.append(create("p", `${review.localVersions.length} lokale Fassung(en) bleiben bis zur geprüften Entscheidung erhalten.`));
      const table = create("table", undefined, "species-conflict-table"), head = create("thead"), header = create("tr"), body = create("tbody");
      for (const label of ["Grunddatum", "Aktueller Serverwert", "Erhaltene Fassungen", "Deine Auswahl"]) header.append(create("th", label));
      head.append(header); table.append(head, body); review.fields.forEach((field) => renderField(body, field));
      if (review.nameCorrection) renderField(body, review.nameCorrection);
      if (review.taxonomy) renderField(body, review.taxonomy);
      content.append(table);
      if (rubrics.length) {
        const table = create("table", undefined, "species-conflict-table"), header = create("tr"), head = create("thead"), body = create("tbody");
        for (const label of ["Arttextrubrik", "Aktuelle Serverfassung", "Erhaltene Fassungen", "Deine Auswahl"]) header.append(create("th", label));
        head.append(header); table.append(head, body);
        rubrics.forEach((rubric) => renderField(body, rubric)); content.append(create("h4", "Arttexte"), table);
      }
      if (review.lockedFields.length) {
        const details = create("details"), list = create("ul");
        details.append(create("summary", "Abweichende Namen · aktuell bleibt der Servername erhalten"),
          create("p", "Namensänderungen benötigen die gekoppelte Umbenennung von Art und Medien. Hier werden die aktuellen Servernamen beibehalten."), list);
        for (const field of review.lockedFields) {
          const item = create("li", `${field.label}: ${valueText(field.server)}`); addComparison(item, field); list.append(item);
        }
        content.append(details);
      }
      warnings(content, review.warnings);
      if (!canResolve()) setMessage(stale ? "Grundlage oder Anmeldung wurde geändert. Deine Auswahl bleibt erhalten; bitte den Vergleich neu laden."
        : review.resolutionBlock?.message || "Dieser Vergleich ist zurzeit nur lesbar. Für die Übernahme bitte online mit Bearbeitungsrechten anmelden.");
      controls();
    }
    function checkedReview(value) {
      if (!value || value.id !== conflictId || typeof value.sourceScope !== "string" || !value.sourceScope || typeof value.reviewRevision !== "string"
        || !value.reviewRevision || !Array.isArray(value.fields) || value.fields.length !== 4 || !Array.isArray(value.lockedFields)
        || !Array.isArray(value.localVersions) || new Set(value.fields.map((field) => field.key)).size !== 4
        || value.fields.some((field) => !Object.hasOwn(FIELDS, field.key) || !Array.isArray(field.localVersions))) {
        throw new Error("Ungültiger Artvergleich");
      }
      if (value.rubrics !== undefined) {
        const validPart = (part) => part?.present === true && part.value && Object.hasOwn(RUBRIC_STATES, part.value.state)
          && typeof part.value.text === "string";
        if (!Array.isArray(value.rubrics) || value.rubrics.length > 10 || new Set(value.rubrics.map(({ key }) => key)).size !== value.rubrics.length
          || value.rubrics.some((field) => !/^rubric:[a-z]+$/.test(field.key) || typeof field.label !== "string" || field.requiresChoice !== true
            || !Array.isArray(field.localVersions) || ![field.server, field.base, field.historicalCurrent, field.proposed, ...field.localVersions].every(validPart))) {
          throw new Error("Ungültige Arttextfassungen");
        }
      }
      for (const [field, key, label] of [[value.taxonomy, "taxonomy", "Taxonomie"], [value.nameCorrection, "germanName", "Deutscher Name"]]) {
        if (field === undefined) continue;
        if (field?.key !== key || field.label !== label || field.requiresChoice !== true || !Array.isArray(field.localVersions)
          || ![field.server, field.base, field.historicalCurrent, field.proposed, ...field.localVersions]
            .every((part) => part?.present === true && typeof part.value === "string")) throw new Error("Ungültige Artfassung");
      }
      return value;
    }
    function retainedChoices(next) {
      const retained = {}; let removed = false;
      for (const field of choiceFields(next)) {
        const choice = choices[field.key], before = review && choiceFields(review).find((entry) => entry.key === field.key);
        if (!choice) continue;
        if (choice.kind === "custom") retained[field.key] = { ...choice };
        else if (choice.kind === "server" && before && sameValue(before.server, field.server, field)) retained[field.key] = { ...choice };
        else if (choice.kind === "local") {
          const previous = before?.localVersions.find((version) => version.changeId === choice.changeId);
          const currentVersion = field.localVersions.find((version) => version.changeId === choice.changeId);
          if (previous && currentVersion && sameValue(previous, currentVersion, field) && !(field.server?.present && !currentVersion.present)) retained[field.key] = { ...choice };
          else removed = true;
        } else removed = true;
      }
      return { retained, removed };
    }
    async function confirmation(options) {
      confirming = true; controls(); notifyDirty();
      try { return Boolean(await confirmAction(options)); }
      catch { setMessage("Die Bestätigung wurde nicht abgeschlossen. Deine Auswahl bleibt erhalten."); return false; }
      finally { confirming = false; controls(); notifyDirty(); }
    }
    function reportError(error) {
      clearPreview();
      if (error?.code === "species_rubrics_server_required") {
        stale = true; setMessage("Der Projektdienst benötigt ein Update für Arttextrubriken. Deine Auswahl bleibt erhalten."); return;
      }
      if (error?.status === 409 || /changed|drift|expired/.test(error?.code || "")) stale = true;
      setMessage(stale ? "Die Vergleichsgrundlage wurde inzwischen geändert. Deine Auswahl bleibt erhalten. Bitte zuerst den Serverstand lesen und dann den Vergleich neu laden."
        : "Der Schritt wurde nicht bestätigt. Deine Auswahl bleibt erhalten; bitte Anmeldung und Eingaben prüfen und bei Bedarf den Vergleich neu laden.");
    }
    async function loadReview(id) {
      if (stopped || busy || confirming || !canRead() || typeof id !== "string" || !id) return null;
      const changingIdentity = review && reviewIdentity !== identity, changingContext = review && reviewContext !== contextKey(), changingItem = review && id !== conflictId;
      if (dirty && (changingIdentity || changingContext || changingItem)) {
        const before = ticket();
        if (!await confirmation({ title: "Anderen Artvergleich öffnen?", message: "Sollen deine bisherigen Auswahleingaben verworfen werden? Die gespeicherten lokalen Fassungen bleiben erhalten.", confirmLabel: "Auswahl verwerfen" }) || !current(before)) return null;
      }
      const previousId = conflictId; conflictId = id; root.hidden = false;
      busy = true; clearPreview(); controls(); notifyDirty(); const before = ticket();
      try {
        const next = checkedReview(await fetchJson(`${BASE}/${encodeURIComponent(id)}`));
        if (!current(before)) return null;
        const preserve = !changingIdentity && !changingContext && review?.id === id;
        const retained = preserve ? retainedChoices(next) : { retained: {}, removed: false };
        choices = retained.retained; review = next; reviewIdentity = identity; reviewContext = before.context; stale = false; editGeneration++;
        if (!preserve) dirty = false;
        renderReview();
        root.scrollIntoView?.({ block: "start" }); heading.focus?.({ preventScroll: true });
        if (retained.removed) setMessage("Ein zuvor gewählter Wert oder eine lokale Fassung hat sich geändert. Bitte die offenen Zeilen erneut bewusst wählen.");
        else if (canResolve()) setMessage("");
        return review;
      } catch (error) { if (current(before)) { conflictId = review?.id || previousId || id; reportError(error); } return null; }
      finally { busy = false; controls(); notifyDirty(); }
    }
    async function prepareServer() {
      if (busy || confirming) return;
      if (canKeepServer()) { await prepareChanges("current"); return; }
      if (!canResolve()) return;
      choices = Object.fromEntries(choiceFields(review).filter((field) => field.requiresChoice).map((field) => [field.key, { kind: "server" }]));
      dirty = true; editGeneration++; renderReview(); notifyDirty(); await prepareChanges();
    }
    async function prepareChanges(strategy) {
      const keepCurrent = strategy === "current";
      if (busy || confirming || (keepCurrent ? !canKeepServer() : !canResolve() || !choiceFields(review).every(fieldChoiceValid))) return;
      busy = true; clearPreview(); controls(); notifyDirty(); const before = ticket(), edits = editGeneration;
      try {
        const result = await fetchJson(`${BASE}/${encodeURIComponent(conflictId)}/preview`, { method: "POST", body: JSON.stringify({
          sourceScope: review.sourceScope, expectedReviewRevision: review.reviewRevision,
          ...(keepCurrent ? { strategy } : { choices }),
        }) });
        if (!current(before) || edits !== editGeneration) return;
        const fields = new Map(choiceFields(review).map(field => [field.key, field]));
        if (!result || typeof result.token !== "string" || !result.token || !Array.isArray(result.changes)
          || !result.review || result.review.id !== review.id || result.review.sourceScope !== review.sourceScope
          || result.review.reviewRevision !== review.reviewRevision || result.changes.some((change) => !fields.has(change.key))
          || (keepCurrent && (result.strategy !== "current" || result.changes.length))) throw new Error("Ungültige Prüfung");
        preview = { ...result, strategy: keepCurrent ? "current" : "merged", editGeneration: edits };
        previewRoot.append(create("h4", keepCurrent ? "Geprüfte Serverfassung" : "Geprüfte Änderungen"));
        if (keepCurrent) previewRoot.append(create("p", "Die aktuellen Artdaten auf dem Server bleiben erhalten. Die lokalen Fassungen bleiben im Verlauf."));
        else if (!result.changes.length) previewRoot.append(create("p", "Die aktuellen Serverwerte bleiben erhalten. Die geprüfte Entscheidung für die angezeigten lokalen Fassungen kann übernommen werden."));
        else {
          const list = create("ul");
          for (const change of result.changes) {
            const field = fields.get(change.key);
            list.append(create("li", `${labelFor(field)}: ${partText(field, change.before)} → ${partText(field, change.after)}`));
          }
          previewRoot.append(list);
        }
        warnings(previewRoot, result.warnings);
        setMessage(keepCurrent ? "Bitte bestätige, dass du den Konflikt mit der Serverfassung abschließen möchtest."
          : "Bitte die geprüften Werte ansehen und die Übernahme ausdrücklich bestätigen.");
      } catch (error) { if (current(before)) reportError(error); }
      finally { busy = false; controls(); notifyDirty(); }
    }
    async function resolveChanges() {
      if (busy || confirming || !canApply()) return;
      const shown = preview, before = ticket(), edits = editGeneration;
      const keepCurrent = shown.strategy === "current", includesRubrics = Boolean(review.rubrics?.length);
      const label = keepCurrent ? KEEP_SERVER_LABEL : includesRubrics || review.taxonomy
        ? "Geprüfte Änderungen übernehmen" : "Geprüfte Grunddaten übernehmen";
      const accepted = await confirmation({ title: `${label}?`, message: keepCurrent
        ? "Die aktuellen Artdaten auf dem Server bleiben erhalten. Die lokalen Fassungen bleiben im Verlauf. Anschließend kannst du die Übernahme im Artseitenentwurf erneut prüfen."
        : review.taxonomy
        ? "Die ausgewählten Artänderungen werden im Artbestand gespeichert. Interne Freigabe und Websiteveröffentlichung erfolgen separat."
        : includesRubrics
        ? "Die ausgewählten Arttexte und Grunddaten werden im Artbestand gespeichert. Interne Freigabe und Websiteveröffentlichung erfolgen separat."
        : "Die angezeigten Grunddaten werden als gemeinsame Änderung übernommen. Interne Freigabe und Websiteveröffentlichung erfolgen separat.", confirmLabel: label });
      if (!accepted || !current(before) || shown !== preview || edits !== editGeneration || !canApply()) return;
      busy = true; controls(); notifyDirty();
      try {
        const result = await fetchJson(`${BASE}/${encodeURIComponent(conflictId)}/resolve`, { method: "POST", body: JSON.stringify({ token: shown.token }) });
        if (!current(before)) return;
        if (result?.resolved !== true) throw new Error("Übernahme nicht bestätigt");
        const newerInput = edits !== editGeneration;
        clearPreview();
        if (newerInput) stale = true;
        else { dirty = false; choices = {}; review = null; inputs = []; content.replaceChildren(); }
        const changes = includesRubrics ? "Änderungen" : "Grunddaten";
        const confirmed = !result.queued && result.serverConfirmed === true;
        const completion = keepCurrent ? (confirmed ? "Die Serverfassung wurde beibehalten. Du kannst die Übernahme im Artseitenentwurf erneut prüfen."
          : "Die Entscheidung für die Serverfassung wurde vorgemerkt. Bitte vor der neuen Prüfung den Artbestand abgleichen.")
          : confirmed ? `Der Artkonflikt wurde mit den geprüften ${changes} geklärt.` : `Die geprüften ${changes} sind lokal vorgemerkt. Der gemeinsame Abgleich steht noch aus.`;
        setMessage(completion + (newerInput ? " Deine neueren Auswahleingaben bleiben erhalten; bitte den Vergleich neu laden." : ""));
        try { await onResolved(result); }
        catch { if (current(before)) setMessage(completion + " Bitte die Projektansicht erneut laden." + (newerInput ? " Deine neueren Auswahleingaben bleiben erhalten." : "")); }
      } catch (error) { if (current(before)) reportError(error); }
      finally { busy = false; controls(); notifyDirty(); }
    }
    async function closeReview() {
      if (busy || confirming || stopped) return;
      if (dirty) {
        const before = ticket();
        if (!await confirmation({ title: "Vergleich schließen?", message: "Sollen deine Auswahleingaben verworfen werden? Die gespeicherten lokalen Fassungen bleiben erhalten.", confirmLabel: "Auswahl verwerfen" }) || !current(before)) return;
      }
      reset();
    }
    function setProjectState(snapshot) {
      if (stopped) return;
      const status = snapshot?.status || {}, nextIdentity = JSON.stringify([status.baseUrl || "", status.projectId || "", status.user?.id || ""]);
      const nextKey = JSON.stringify([nextIdentity, status.user?.role || "", status.connection || "", Boolean(status.readOnlySession),
        snapshot?.permissions?.canRead === true, snapshot?.permissions?.canEdit === true]);
      project = snapshot;
      if (nextKey !== projectKey) {
        generation++; projectKey = nextKey; identity = nextIdentity; clearPreview();
        if (review) {
          stale = true; content.hidden = reviewIdentity !== identity;
          setMessage(reviewIdentity !== identity ? "Anmeldung oder Projekt wurde gewechselt. Die bisherige Auswahl bleibt geschützt; bitte den Artvergleich neu öffnen."
            : "Verbindung oder Berechtigung wurde geändert. Deine Auswahl bleibt erhalten; bitte den Vergleich neu laden.");
        }
      }
      controls();
    }
    function reset() {
      if (busy || confirming || stopped) return false;
      generation++; editGeneration++; review = null; choices = {}; conflictId = ""; dirty = false; stale = false; inputs = [];
      clearPreview(); content.replaceChildren(); content.hidden = false; root.hidden = true; setMessage(""); controls(); notifyDirty(); return true;
    }
    controls();
    return Object.freeze({ open: loadReview, hasUnsavedChanges, setProjectState, reset, get busy() { return busy || confirming; },
      destroy() { stopped = true; generation++; dirty = false; clearPreview(); root.replaceChildren(); root.hidden = true; notifyDirty(); } });
  }
  global.SpeciesExplorerSpeciesConflicts = Object.freeze({ createSpeciesConflictReview });
})(globalThis);
