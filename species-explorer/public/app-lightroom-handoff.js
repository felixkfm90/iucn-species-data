(function initializeSpeciesExplorerLightroomHandoff(global) {
  "use strict";

  const pendingPhases = {
    "registration-pending": "Erster Katalogstand wartet auf Bestätigung.",
    "checkout-pending": "Die Zuteilung muss noch bestätigt werden.",
    "restore-pending": "Die Arbeitskopie muss noch erstellt werden.",
    "return-pending": "Die Rückgabe muss noch bestätigt werden.",
    "reconnect-pending": "Die Wiederverbindung der Arbeitskopie muss noch bestätigt werden.",
  };
  const recoveryActions = ["recovery-propose", "recovery-cancel", "recovery-approve", "recovery-check-local"];
  const progressMessages = {
    configure: "Ordner werden geprüft und gespeichert …",
    register: "Der erste Katalogstand wird kopiert und geprüft …",
    take: "Die Zuteilung und die Arbeitskopie werden vorbereitet …",
    resume: "Die offene Übergabe wird geprüft …",
    return: "Die bearbeitete Fassung wird kopiert und geprüft …",
    reconnect: "Die Arbeitskopie wird mit deiner Anmeldung verbunden …",
    "recovery-propose": "Die Anfrage für den Wiederanlauf wird gespeichert …",
    "recovery-cancel": "Die Anfrage wird zurückgezogen …",
    "recovery-approve": "Der Dienst prüft den NAS-Stand und die beiden Bestätigungen …",
    "recovery-check-local": "Die frühere Zuteilung wird geprüft …",
  };
  const failureMessages = {
    authentication_required: "Bitte melde dich unter Projektverbindung mit deinem Admin-Konto an.",
    forbidden: "Für die Lightroom-Übergabe brauchst du eine volle Admin-Anmeldung.",
    offline: "Der Projektdienst ist gerade nicht erreichbar. Prüfe die Verbindung und lade den Stand neu.",
    lightroom_handoff_in_use: "Der Katalog wurde einem anderen PC zugeteilt. Lade den aktuellen Stand neu.",
    lightroom_handoff_device_required: "Für die Lightroom-Übergabe brauchst du eine gerätegebundene Anmeldung.",
    lightroom_handoff_binding_changed: "Die Projektanmeldung wurde geändert. Lade den Stand neu.",
    lightroom_handoff_head_changed: "Der Katalogstand hat sich geändert. Lade den Stand neu.",
    lightroom_handoff_package_unavailable: "Der Projektdienst konnte die Katalogdateien im NAS-Ordner nicht prüfen.",
    lightroom_handoff_companion_missing: "Die Lightroom-Begleitdaten fehlen im Rückgabepaket.",
    lightroom_handoff_verifying: "Eine andere Übergabe wird gerade geprüft. Lade den Stand danach neu.",
  };
  const successMessages = {
    configure: "Ordner gespeichert.",
    register: "Der erste Katalogstand ist bereit.",
    take: "Du kannst die Arbeitskopie jetzt in Lightroom öffnen.",
    return: "Die Rückgabe ist bestätigt. Der Katalog ist wieder frei.",
    reconnect: "Die Arbeitskopie ist wieder mit diesem PC verbunden.",
    "recovery-propose": "Die Anfrage wartet auf die Bestätigung durch das zweite Admin-Konto.",
    "recovery-cancel": "Deine Anfrage für den Wiederanlauf wurde zurückgezogen.",
    "recovery-approve": "Der geprüfte NAS-Stand kann wieder übernommen werden.",
    "recovery-check-local": "Die frühere Zuteilung ist aufgehoben. Du kannst einen freien Katalogstand neu übernehmen.",
  };
  const confirmationText = {
    register: { title: "Ersten Katalogstand bereitstellen?", label: "Stand bereitstellen",
      message: "Schließe Lightroom Classic. Der Explorer kopiert und prüft den ausgewählten Katalog für die gemeinsame Ablage." },
    take: { title: "Katalog für diesen PC übernehmen?", label: "Katalog übernehmen",
      message: "Schließe Lightroom Classic. Der Explorer reserviert den aktuellen Stand und erstellt die Arbeitskopie für diesen PC." },
    resume: { title: "Offene Übergabe fortsetzen?", label: "Übergabe fortsetzen",
      message: "Schließe Lightroom Classic. Der Explorer prüft den gespeicherten Auftrag und setzt ihn an der offenen Stelle fort." },
    return: { title: "Bearbeiteten Katalog zurückgeben?", label: "Katalog zurückgeben",
      message: "Schließe Lightroom Classic. Nach der Prüfung stellt der Explorer die neue Fassung für den zweiten PC bereit." },
    reconnect: { title: "Arbeitskopie wieder verbinden?", label: "Arbeitskopie wieder verbinden",
      message: "Der Explorer verbindet die gespeicherte Arbeitskopie in diesem Windows-Profil erneut mit demselben Admin-Konto." },
    "recovery-propose": { title: "Wiederanlauf anfragen?", label: "Wiederanlauf anfragen",
      message: "Das zweite Admin-Konto muss denselben geprüften NAS-Stand bestätigen. Prüft vorher, ob neuere Änderungen vom bisherigen PC gesichert werden können." },
    "recovery-cancel": { title: "Anfrage zum Wiederanlauf zurückziehen?", label: "Anfrage zurückziehen",
      message: "Für eine spätere Freigabe braucht es eine neue Anfrage und die Bestätigung des zweiten Admin-Kontos." },
    "recovery-approve": { title: "Geprüften NAS-Stand freigeben?", label: "NAS-Stand freigeben",
      message: "Mit deiner Bestätigung kann der zuletzt geprüfte NAS-Stand wieder übernommen werden. Neuere Änderungen können noch auf dem bisherigen PC liegen. Prüfe vor der Freigabe, ob sie gesichert werden können. Der Explorer bewahrt vorhandene Arbeitskopien auf." },
    "recovery-check-local": { title: "Frühere Arbeitskopie prüfen?", label: "Arbeitskopie prüfen",
      message: "Der Explorer prüft, ob die frühere Zuteilung aufgehoben wurde. Vorhandene Dateien bewahrt er im bisherigen Ordner auf." },
  };
  const checkReturn = { title: "Gespeicherte Rückgabe prüfen?", label: "Rückgabe prüfen",
    message: "Der Explorer fragt die Bestätigung für genau die gespeicherte Rückgabe dieses PCs ab." };
  const dateFormat = new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short" });
  function displayDate(value) {
    const date = value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? dateFormat.format(date) : "";
  }
  const chosenName = path => path ? path.split(/[/\\]+/u).filter(Boolean).at(-1) : "Noch nicht ausgewählt";
  const asyncFailure = error => Object.hasOwn(failureMessages, error?.code) ? failureMessages[error.code]
    : error?.message || "Der Auftrag wurde nicht bestätigt. Lade den Stand neu.";
  function recoveryConfirmed(next, input) {
    if (!next.available) return false;
    if (input.action === "recovery-check-local") return Boolean(next.local?.retiredAt) && next.local.canCheckRetired !== true;
    if (next.head?.revision !== input.expectedRevision) return false;
    if (input.action === "recovery-propose") return next.recoveryReview?.state === "pending" && next.recoveryReview.ownProposal === true;
    if (input.action === "recovery-cancel") return Boolean(next.assignment) && next.recoveryReview?.proposalId !== input.proposalId;
    return !next.assignment && !next.recoveryReview;
  }

  function setupLightroomHandoff({ createDialogController, confirmAction, formatBytes, canEdit, enableEditing,
    documentRef = global.document, nativeWorkflow = global.speciesExplorerDesktop?.lightroomWorkflow } = {}) {
    const opener = documentRef.querySelector("#lightroom-handoff-open");
    if (!opener || typeof nativeWorkflow !== "function") return { editingModeChanged() {}, projectChanged() {}, hasUnsavedChanges: () => false };
    const dialog = documentRef.querySelector("#lightroom-handoff-dialog");
    const find = part => dialog.querySelector(`#lightroom-handoff-${part}`);
    const status = find("status"), summary = find("summary"), hint = find("hint"), message = find("message");
    const setup = find("setup"), first = find("first"), legacy = find("legacy"), legacyWrapper = find("legacy-wrap");
    const workingCopy = find("working-copy"), workingPath = find("working-path");
    const editingToggle = find("enable-editing");
    const closeButtons = [...dialog.querySelectorAll("[data-lightroom-close]")];
    const actions = [...dialog.querySelectorAll("[data-lightroom-action]")];
    const pickers = [...dialog.querySelectorAll("[data-lightroom-pick]")];
    let view = null, busy = false, choices = {}, identity, generation = 0, adminSession = true;

    function clearChoices() { choices = {}; legacy.checked = false; }
    const modal = createDialogController({ dialog, closeButtons, beforeClose: () => !busy,
      afterClose: () => { clearChoices(); view = null; setup.open = false; } });

    function showText(element, text) {
      element.textContent = text || "";
      element.hidden = !text;
    }

    function showMessage(text = "", type = "info") {
      showText(message, text);
      message.className = `edit-message ${type}`;
    }

    function selectedFolder(key) { return choices[key] || view?.configuration?.[key] || ""; }
    function configurationChanged() {
      return ["archiveRoot", "workRoot"].some(key => Boolean(choices[key] && choices[key] !== view?.configuration?.[key]));
    }

    function actionState() {
      const phase = view?.local?.phase || "idle", assignedHere = view?.assignment?.ownDevice === true;
      const pending = Object.hasOwn(pendingPhases, phase);
      const superseded = phase === "checkout-pending" && view.local.superseded === true;
      const settled = phase === "idle" || phase === "returned";
      const available = view?.available === true;
      const working = available && assignedHere && phase === "working" && Boolean(view.local.catalogPath);
      const reconnect = available && (phase === "blocked" || phase === "reconnect-pending") && view.local.canReconnect === true;
      const pendingReturnRecovery = reconnect && view.local.pendingReturnRecovery === true;
      const recovery = available && adminSession && view.head?.revision && view.assignment && !assignedHere ? view.recoveryReview : null;
      const proposalPending = recovery?.state === "pending" && Boolean(recovery.proposalId);
      return { phase, assignedHere, pending, superseded, available, pendingReturnRecovery, recovery,
        configure: available && adminSession && settled && !assignedHere,
        register: available && settled && !view.head && Boolean(view.configuration),
        take: available && (settled || superseded) && Boolean(view.head && view.configuration) && !view.assignment,
        resume: available && pending && !superseded && phase !== "reconnect-pending",
        open: working,
        return: working,
        reconnect,
        "recovery-propose": recovery?.state === "available" && typeof recovery.generation === "string" && /^[a-f0-9]{64}$/u.test(recovery.generation),
        "recovery-cancel": proposalPending && recovery.ownProposal === true,
        "recovery-approve": proposalPending && recovery.ownProposal === false,
        "recovery-check-local": available && adminSession && view.local?.canCheckRetired === true,
      };
    }

    function renderRecovery(state) {
      const { recovery } = state;
      find("recovery-review").hidden = !recovery;
      if (recovery) {
        const statusText = recovery.deviceStatus === "revoked" ? "Der Zugang des bisherigen PCs wurde widerrufen."
          : "Die Geräteanmeldung des bisherigen PCs ist abgelaufen.";
        const proposedAt = displayDate(recovery.proposedAt);
        const date = proposedAt ? ` vom ${proposedAt}` : "";
        const proposalText = recovery.state !== "pending" ? "" : recovery.ownProposal
          ? ` Deine Anfrage${date} wartet auf das zweite Admin-Konto.`
          : ` Die Anfrage${date} wartet auf deine Bestätigung.`;
        showText(find("recovery-status"), statusText + proposalText);
      } else showText(find("recovery-status"), "");
      const preservedPath = state.available && adminSession && view.local?.preservedCatalogPath;
      const retiredAt = state.available && adminSession && displayDate(view.local?.retiredAt);
      const canCheck = state["recovery-check-local"];
      find("retired").hidden = !(canCheck || preservedPath || retiredAt);
      find("retired-copy").hidden = !preservedPath;
      find("retired-path").value = preservedPath || "";
      const note = canCheck ? "Prüfe, ob die alte Zuteilung für diesen PC aufgehoben wurde."
        : retiredAt ? `Die frühere Zuteilung wurde am ${retiredAt} aufgehoben.` : "";
      showText(find("retired-note"), note + (preservedPath ? " Prüfe in der aufbewahrten Arbeitskopie, ob Änderungen vom freigegebenen NAS-Stand fehlen." : ""));
    }

    function render() {
      const state = actionState(), { phase, assignedHere, pending, superseded, available, reconnect, pendingReturnRecovery } = state;
      const title = !view ? (busy ? "Katalogstand wird geladen …" : "Katalogstand nicht verfügbar")
        : !available ? "Übergabe auf dem Projektdienst nicht eingerichtet"
        : !view.head ? "Noch kein gemeinsamer Katalogstand"
        : pendingReturnRecovery ? "Rückgabebestätigung steht noch aus"
        : reconnect ? "Arbeitskopie wartet auf Wiederverbindung"
        : assignedHere ? "Katalog ist diesem PC zugeteilt"
        : view.assignment ? "Katalog ist einem anderen PC zugeteilt" : "Katalog ist frei";
      showText(status, title);
      const assignedAt = displayDate(view?.assignment?.startedAt);
      const assignedSince = assignedAt ? ` · zugeteilt seit ${assignedAt}` : "";
      showText(summary, available && view.head ? `Geprüfter Stand · ${formatBytes(view.head.bytes)}${assignedSince}` : "");
      const activePath = available && assignedHere && phase === "working" ? view.local.catalogPath : "";
      workingCopy.hidden = !activePath;
      workingPath.value = activePath || "";
      const returnedAt = displayDate(view?.local?.returnedAt);
      showText(hint, !available ? "" : view.busy ? "Eine Übergabe wird gerade geprüft."
        : pendingReturnRecovery && !canEdit() ? "Schalte den Bearbeitungsmodus ein, um die Rückgabe zu prüfen."
        : pendingReturnRecovery ? "Prüfe, ob der Projektdienst die gespeicherte Rückgabe bestätigt hat."
        : reconnect && !canEdit() ? "Zum Wiederverbinden den Bearbeitungsmodus einschalten."
        : reconnect ? "Verbinde die gespeicherte Arbeitskopie mit deiner erneuerten Anmeldung auf diesem PC."
        : superseded ? "Für die begonnene Übernahme gibt es einen neueren Katalogstand. Übernimm den aktuellen Stand, sobald er frei ist."
        : pending ? pendingPhases[phase]
        : phase === "blocked" ? view.local.message || "Die Zuordnung der lokalen Arbeitskopie muss geprüft werden."
        : phase === "returned" ? (returnedAt ? `Deine Rückgabe vom ${returnedAt} ist bestätigt.` : "Deine letzte Rückgabe ist bestätigt.")
        : !view.configuration && !assignedHere ? view.configurationHint || "Richte die Ordner für die Übergabe auf diesem PC ein."
        : !canEdit() ? "Für Katalogaktionen den Bearbeitungsmodus einschalten."
        : activePath ? "Schließe Lightroom Classic vor der Rückgabe." : "");
      editingToggle.hidden = !enableEditing || !available || !adminSession || canEdit() || !(view.configuration || assignedHere || reconnect || state.recovery);
      editingToggle.disabled = busy || Boolean(view?.busy);
      renderRecovery(state);

      setup.hidden = !state.configure;
      if (state.configure && !view.configuration) setup.open = true;
      first.hidden = !state.register;
      legacyWrapper.hidden = !choices.catalogPath || !state.register;
      legacy.disabled = busy || Boolean(view?.busy) || !canEdit();
      for (const [kind, id] of [["archiveRoot", "archive-choice"], ["workRoot", "work-choice"]]) {
        const folder = selectedFolder(kind), label = find(id);
        label.textContent = chosenName(folder);
        label.title = folder;
      }
      find("source-choice").textContent = chosenName(choices.catalogPath);
      const disabled = busy || Boolean(view?.busy);
      for (const button of closeButtons) button.disabled = busy;
      for (const button of pickers) button.disabled = disabled || (button.dataset.lightroomPick === "catalogPath" ? !canEdit() : !state.configure);
      for (const button of actions) {
        const action = button.dataset.lightroomAction;
        if (action === "refresh") button.disabled = busy;
        else if (action === "open") {
          button.hidden = !state.open;
          button.disabled = busy || Boolean(view?.busy) || !state.open;
        }
        else {
          if (["take", "resume", "return", "reconnect", ...recoveryActions].includes(action)) button.hidden = !state[action];
          if (action === "reconnect") button.textContent = pendingReturnRecovery ? checkReturn.label : confirmationText.reconnect.label;
          button.disabled = disabled || !state[action] || (action !== "configure" && !canEdit())
            || action === "configure" && (!configurationChanged() || !selectedFolder("archiveRoot") || !selectedFolder("workRoot"))
            || action === "register" && (!choices.catalogPath || configurationChanged())
            || action === "take" && configurationChanged();
        }
      }
    }

    async function nativeRequest(operation, data = {}) {
      const reply = await nativeWorkflow({ operation, ...data });
      if (reply?.ok && reply.result && typeof reply.result === "object") return reply.result;
      const error = new Error(reply?.error?.message || "Die Übergabe wurde nicht bestätigt. Lade den Stand neu.");
      error.code = reply?.error?.code;
      throw error;
    }

    function accept(next, requestGeneration) {
      if (requestGeneration !== generation) return false;
      const prior = view?.binding, current = next.binding;
      if (!next.available || prior && (prior.projectId !== current?.projectId || prior.userId !== current?.userId
        || prior.userVersion !== current?.userVersion || prior.deviceBinding !== current?.deviceBinding
        || prior.serverScope !== current?.serverScope)) clearChoices();
      view = next;
      return true;
    }

    async function refresh() {
      if (busy) return;
      const requestGeneration = generation;
      busy = true;
      showMessage(view ? "Katalogstand wird neu geladen …" : "");
      render();
      try {
        if (accept(await nativeRequest("read"), requestGeneration)) showMessage();
      } catch (error) {
        if (requestGeneration === generation) { view = null; clearChoices(); showMessage(asyncFailure(error), "error"); }
      } finally { busy = false; render(); }
    }

    async function pick(kind) {
      const state = actionState();
      if (busy || view?.busy || !(kind === "catalogPath" ? state.register && canEdit() : state.configure)) return;
      const requestGeneration = generation;
      busy = true;
      showMessage();
      render();
      try {
        const result = await nativeRequest("pick", { binding: view.binding, kind });
        if (requestGeneration === generation && typeof result.path === "string" && result.path) {
          choices[kind] = result.path;
          if (kind === "catalogPath") legacy.checked = false;
        }
      } catch (error) {
        if (requestGeneration === generation) showMessage(asyncFailure(error), "error");
      } finally { busy = false; render(); }
    }

    async function openCatalog() {
      if (busy || view?.busy || !actionState().open) return;
      const requestGeneration = generation;
      busy = true;
      showMessage("Die Arbeitskopie wird geöffnet …");
      render();
      try {
        await nativeRequest("open", { binding: view.binding });
        if (requestGeneration === generation) showMessage("Arbeitskopie an Lightroom übergeben.", "success");
      } catch (error) {
        if (requestGeneration === generation) showMessage(asyncFailure(error), "error");
      } finally { busy = false; render(); }
    }

    function inputFor(action) {
      const input = { binding: view.binding, action };
      if (action === "configure") return { ...input, archiveRoot: selectedFolder("archiveRoot"), workRoot: selectedFolder("workRoot") };
      if (action === "register") return { ...input, catalogPath: choices.catalogPath, ...(legacy.checked && { allowMissingCompanion: true }), confirmed: true };
      if (action === "take") return { ...input, expectedRevision: view.head.revision, confirmed: true };
      if (action === "return") return { ...input, assignmentId: view.assignment.id, expectedRevision: view.assignment.baseRevision, confirmed: true };
      if (action === "recovery-propose") return { ...input, expectedRevision: view.head.revision,
        expectedGeneration: view.recoveryReview.generation, confirmed: true };
      if (action === "recovery-cancel" || action === "recovery-approve") return { ...input, proposalId: view.recoveryReview.proposalId,
        expectedRevision: view.head.revision, confirmed: true };
      return { ...input, confirmed: true };
    }

    async function apply(action, button) {
      const state = actionState();
      const editingRequired = action !== "configure";
      if (busy || button.disabled || editingRequired && !canEdit() || !state[action]) return;
      const checkingReturn = action === "reconnect" && state.pendingReturnRecovery;
      const requestGeneration = generation, input = inputFor(action), confirmation = checkingReturn ? checkReturn : confirmationText[action];
      busy = true;
      render();
      try {
        if (confirmation && !await confirmAction({ title: confirmation.title, confirmLabel: confirmation.label,
          message: confirmation.message + (input.allowMissingCompanion ? " Du hast bestätigt, dass zu diesem älteren Katalog keine Begleitdatei gehört." : ""),
          initialFocus: "cancel" })) return;
        if (requestGeneration !== generation || editingRequired && !canEdit() || !actionState()[action]) return;
        showMessage(checkingReturn ? "Die Bestätigung für die gespeicherte Rückgabe wird abgerufen …" : progressMessages[action]);
        const next = await nativeRequest("apply", input);
        if (!accept(next, requestGeneration)) return;
        clearChoices();
        if (action === "configure") setup.open = false;
        const recoveryAction = recoveryActions.includes(action);
        const completed = recoveryAction ? recoveryConfirmed(next, input) : checkingReturn ? next.local?.phase === "returned" : action === "reconnect"
          ? next.assignment?.ownDevice === true && next.local?.canReconnect !== true && next.local?.phase !== "blocked"
          : !Object.hasOwn(pendingPhases, next.local?.phase) && next.local?.phase !== "blocked";
        const completion = checkingReturn ? "Die gespeicherte Rückgabe ist bestätigt." : successMessages[action] || "Der Katalogstand wurde aktualisiert.";
        const pending = recoveryAction ? "Der Katalogstand wurde neu geladen. Prüfe den aktuellen Status." : "Der Katalogstand wartet noch auf Bestätigung.";
        showMessage(completed ? completion : pending,
          completed ? "success" : "info");
      } catch (error) {
        if (requestGeneration !== generation) return;
        if (action !== "configure") {
          try { accept(await nativeRequest("read"), requestGeneration); }
          catch { if (requestGeneration === generation) { view = null; clearChoices(); } }
        }
        if (requestGeneration === generation) showMessage(asyncFailure(error), "error");
      } finally { busy = false; render(); }
    }

    editingToggle.addEventListener("click", () => { if (!editingToggle.hidden && !editingToggle.disabled) enableEditing?.(); });
    for (const button of pickers) button.addEventListener("click", () => { void pick(button.dataset.lightroomPick); });
    for (const button of actions) button.addEventListener("click", () => {
      const action = button.dataset.lightroomAction;
      if (action === "refresh") void refresh();
      else if (action === "open") void openCatalog();
      else void apply(action, button);
    });
    opener.hidden = false;
    opener.addEventListener("click", () => { if (modal.open()) void refresh(); });
    return {
      editingModeChanged: render,
      hasUnsavedChanges: () => busy || configurationChanged(),
      projectChanged(project) {
        const user = project.status?.user;
        adminSession = !(Boolean(user?.role && user.role !== "admin") || project.status?.readOnlySession === true);
        opener.hidden = Boolean(user?.role && user.role !== "admin");
        const next = JSON.stringify([project.status?.baseUrl, project.status?.projectId, user?.id, user?.role, user?.version, project.status?.readOnlySession]);
        if (identity === next) return;
        const wasKnown = identity !== undefined;
        identity = next;
        if (!wasKnown) {
          if (modal.isOpen()) render();
          return;
        }
        generation++;
        view = null;
        clearChoices();
        if (modal.isOpen()) {
          showMessage("Die Projektanmeldung wurde geändert. Lade den Stand neu.", "info");
          render();
        }
      },
    };
  }

  global.SpeciesExplorerLightroomHandoff = Object.freeze({ setupLightroomHandoff });
})(globalThis);
