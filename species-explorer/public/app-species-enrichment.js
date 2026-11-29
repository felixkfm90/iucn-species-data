(function initializeSpeciesEnrichment(global) {
  "use strict";

  const modes = { missing: "Fehlende Daten und Dateien ergänzen", all: "Fachdaten und Dateien aktualisieren", "data-only": "Fachdaten automatisch suchen",
    "nc-sounds": "Alternative Tonaufnahme suchen",
    "manual-maps": "Geschützte Verbreitungskarten suchen", "portrait-file": "Artporträt aus Datei",
    "map-file": "Verbreitungskarte aus Datei oder Link", "sound-file": "Tierstimme aus MP3-Datei",
    "sound-trim": "Vorhandene Aufnahme zuschneiden", "local-exact": "Vorhandenen lokalen Artstand prüfen",
    "local-archive-map": "Frühere lokale Kartensicherung", "local-archive-portrait": "Frühere lokale Porträtsicherung",
    "local-archive-sound": "Frühere lokale Tonsicherung" };
  const manualSlots = { "portrait-file": "portrait.webp", "map-file": "map.jpg", "sound-file": "sound.mp3" };
  const mediaTitles = { "portrait-file": "Artporträt bearbeiten", "map-file": "Verbreitungskarte bearbeiten", "sound-file": "Tierstimme bearbeiten" };
  const mediaModes = mode => mode === "sound-file" ? [mode, "sound-trim", "nc-sounds", "missing", "local-archive-sound"]
    : mode === "map-file" ? [mode, "manual-maps", "local-archive-map"] : [mode, "local-archive-portrait"];
  const maximumImageBytes = 20 * 1024 * 1024;
  const maximumAudioBytes = 50 * 1024 * 1024;
  const imageTypes = "image/jpeg,image/png,.jpg,.jpeg,.png";
  const fileRules = {
    "map.jpg": { accept: imageTypes, extension: /\.(?:jpe?g|png)$/i, types: ["image/jpeg", "image/png"], limit: maximumImageBytes },
    "portrait.webp": { accept: `${imageTypes},image/webp,.webp`, extension: /\.(?:jpe?g|png|webp)$/i,
      types: ["image/jpeg", "image/png", "image/webp"], limit: maximumImageBytes },
    "sound.mp3": { accept: "audio/mpeg,.mp3", extension: /\.mp3$/i, types: ["audio/mpeg", "audio/mp3", "audio/x-mpeg"], limit: maximumAudioBytes },
  };
  const labels = { "map.jpg": "Verbreitungskarte", "sound.mp3": "Tonaufnahme", "spectrogram.webp": "Spektrogramm", "portrait.webp": "Artporträt",
    "credits.json": "Quellenangaben zur Tonaufnahme", "assets.overrides.map.source": "Herkunft der Karte",
    "assets.overrides.map.reason": "Grund der Kartenübernahme", "assets.overrides.map.careMode": "Kartenschutz",
    "assets.overrides.sound.reason": "Grund der Tonübernahme", "assets.overrides.sound.source": "Herkunft der Aufnahme",
    "assets.overrides.sound.edit.outputDuration": "Schnittdauer in Sekunden",
    "assets.overrides.portrait.source": "Herkunft des Artporträts", "editorial.generatedGeneral": "Automatischer Abschnitt Allgemein",
    "editorial.normalAssets": "Dateiverweise der Artseite", "taxonomyOverride.automaticFields": "Automatische Taxonomiewerte",
    assessmentBinding: "Zugehörige IUCN-Bewertung", URLSlug: "Artkennung", "Assessment ID": "IUCN-Bewertungsnummer",
    Kingdom: "Reich", Phylum: "Stamm", Subphylum: "Unterstamm", Class: "Klasse", Order: "Ordnung", Family: "Familie", Genus: "Gattung", Species: "Art" };
  const fieldLabel = field => labels[field] || labels[field.replace(/^(?:assets\.files|generated)\./, "")]
    || (field.startsWith("assets.credits.") ? `Quellenangabe · ${field.split(".").at(-1)}` : field.replace(/^generated\./, ""));
  const display = value => value === null ? "–" : typeof value === "object"
    ? `${(value.bytes / 1024).toLocaleString("de-DE", { maximumFractionDigits: 1 })} KB` : String(value);
  const mediaSlots = new Set(["map.jpg", "portrait.webp", "sound.mp3", "spectrogram.webp"]);
  const mediaComparisons = [
    { kind: "map", title: "Verbreitungskarte", captions: ["Bisherige Karte", "Neue Karte"], files: [["map.jpg", "map"]] },
    { kind: "portrait", title: "Artporträt", captions: ["Bisheriges Artporträt", "Neues Artporträt"], files: [["portrait.webp", "portrait"]] },
    { kind: "sound", title: "Tonaufnahme", captions: ["Bisheriger Sound", "Neuer Sound"],
      files: [["spectrogram.webp", "spectrogram"], ["sound.mp3", "sound"]] },
  ];
  const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const revision = value => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
  const pendingOrder = value => value && hash(value.candidateId) && revision(value.changeId)
    && ["queued", "uncertain"].includes(value.state) && (value.acceptedRevision === null || revision(value.acceptedRevision));
  const displayValue = value => value === null || typeof value === "string" || value && Number.isSafeInteger(value.bytes) && value.bytes >= 0;
  const invalid = () => new Error("Der Vorschlagsstand wurde nicht eindeutig bestätigt. Bitte die Art neu öffnen.");
  const currentMediaUrl = (species, role) => global.SpeciesExplorerMedia?.projectMediaUrl?.(species, role) || species.assets?.[role]?.url || "";

  function bindSpectrogramPosition(timeline, marker, audio) {
    const duration = () => Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    const seek = position => {
      const length = duration();
      if (length && Number.isFinite(position)) {
        audio.currentTime = Math.min(length, Math.max(0, position));
        update();
      }
    };
    const update = () => {
      const position = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      if (marker.style) marker.style.left = `${duration() ? Math.min(100, Math.max(0, position / duration() * 100)) : 0}%`;
    };
    for (const event of ["loadedmetadata", "durationchange", "timeupdate", "seeking", "seeked", "ended", "emptied"]) {
      audio.addEventListener(event, update);
    }
    timeline.addEventListener("click", event => {
      if (event.detail === 0) return;
      const { left, width } = timeline.getBoundingClientRect();
      if (width) seek((event.clientX - left) / width * duration());
    });
    timeline.addEventListener("keydown", event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      seek(audio.currentTime + (event.key === "ArrowLeft" ? -0.1 : 0.1));
    });
    update();
  }

  function createMediaComparison({ spec, species, changes, create, candidateUrl, currentUrl = role => currentMediaUrl(species, role),
    currentOnly = false, guided = false, openSharedMapLightbox }) {
    const grid = create("div");
    const portrait = guided && spec.kind === "portrait";
    const showOnlyProposal = guided && !currentOnly && !spec.files.some(([, role]) => currentUrl(role));
    const layout = portrait && (currentOnly || showOnlyProposal) ? " new-species-portrait-grid"
      : showOnlyProposal ? " new-species-media-single" : "";
    grid.className = `${spec.kind}-compare-grid${layout}`;
    for (const [index, caption] of (currentOnly ? spec.captions.slice(0, 1) : spec.captions).entries()) {
      const proposed = index === 1;
      if (!proposed && showOnlyProposal) continue;
      const figure = create("figure");
      if (portrait || !showOnlyProposal) figure.append(create("figcaption", portrait && currentOnly ? "Gespeichertes Artporträt" : caption));
      let available = false;
      let timeline, marker, player;
      for (const [slot, role] of spec.files) {
        const change = changes.get(slot);
        const url = proposed && change
          ? (change.after ? candidateUrl(slot) : "")
          : currentUrl(role);
        if (!url) continue;
        available = true;
        const element = create(role === "sound" ? "audio" : "img");
        if (role === "sound") {
          element.controls = true;
          element.preload = guided ? "metadata" : "none";
          element.setAttribute("aria-label", caption);
          player = element;
        } else {
          element.alt = role === "spectrogram" ? `Spektrogramm · ${caption}` : caption;
        }
        let container = figure;
        if (role === "spectrogram") {
          timeline = create("button");
          timeline.type = "button";
          timeline.className = "new-species-review-spectrogram";
          timeline.setAttribute("aria-label", `Im Spektrogramm zur Position springen · ${caption}`);
          marker = create("span");
          marker.className = "asset-review-progress-marker";
          marker.setAttribute("aria-hidden", "true");
          timeline.append(element, marker);
          figure.append(timeline);
        } else if (spec.kind !== "sound") {
          container = create("div");
          container.className = guided && spec.kind === "map" ? "new-species-review-media" : `${spec.kind}-compare-frame`;
          figure.append(container);
        }
        let media = element;
        if (guided && spec.kind === "map" && openSharedMapLightbox) {
          const zoom = create("button"), hint = create("span", "Vergrößern");
          zoom.type = "button";
          zoom.className = "new-species-map-zoom-trigger";
          zoom.setAttribute("aria-label", `${caption} ${species.germanName} vergrößern`);
          hint.className = "asset-review-zoom-hint";
          zoom.append(element, hint);
          zoom.addEventListener("click", () => openSharedMapLightbox(url, element.alt));
          media = zoom;
        }
        element.addEventListener("error", () => {
          if (role === "spectrogram") timeline.hidden = true;
          else media.hidden = true;
          container.append(create("p", `${fieldLabel(slot)} konnte nicht geöffnet werden.`));
        }, { once: true });
        element.src = url;
        if (role !== "spectrogram") container.append(media);
      }
      if (timeline) {
        if (player) bindSpectrogramPosition(timeline, marker, player);
        else { timeline.disabled = true; marker.hidden = true; }
      }
      if (!available) figure.append(create("p", proposed ? "Keine neue Datei gebunden." : "Keine bisherige Datei gebunden."));
      grid.append(figure);
    }
    return grid;
  }

  function createSoundTrimControls({ species, create, button, mediaUrl, dirty }) {
    const wrapper = create("div"), current = create("section"), description = create("div"), player = create("div");
    const timeline = button(""), image = create("img"), marker = create("span"), audio = create("audio");
    const position = create("div"), value = create("output", "0,00 s");
    const previous = button("−0,10 s"), next = button("+0,10 s");
    wrapper.hidden = true;
    current.className = "current-sound-preview"; player.className = "current-sound-media"; audio.className = "current-sound-audio";
    timeline.className = "sound-editor-timeline"; marker.className = "audio-progress-marker sound-editor-marker";
    marker.setAttribute("aria-hidden", "true"); timeline.setAttribute("aria-label", "Im Spektrogramm zur Position springen");
    image.className = "current-sound-spectrogram"; image.alt = "Spektrogramm des aktuellen Sounds";
    audio.controls = true; audio.preload = "metadata";
    position.className = "sound-editor-position-controls"; value.className = "sound-editor-position";
    previous.setAttribute("data-sound-position-step", "-0.1"); previous.setAttribute("aria-label", "0,10 Sekunden zurück und kurz anhören");
    next.setAttribute("data-sound-position-step", "0.1"); next.setAttribute("aria-label", "0,10 Sekunden vor und kurz anhören");
    position.append(previous, value, next);
    timeline.append(image, marker); player.append(timeline, audio, position);
    description.append(create("strong", "Aktueller Sound"));
    if (species.isNcSound) description.append(create("span", "NC-Lizenz"));
    current.append(description, player);
    const editor = create("section"), header = create("header"), title = create("div"), list = create("div");
    const add = button("Abschnitt hinzufügen");
    editor.className = "sound-segment-editor"; list.className = "sound-segment-list"; add.className = "sound-segment-add";
    title.append(create("h5", "Sound zuschneiden"), create("p", "Mehrere Abschnitte werden in der angezeigten Reihenfolge zusammengesetzt."));
    header.append(title, add); editor.append(header, list); wrapper.append(current, editor);
    let entries = [], visible = false, playbackUrl = "", spectrumUrl = "", controlsBusy = false;
    const control = global.SpeciesExplorerSoundEditor?.createSoundPositionControl(wrapper, () => audio);
    function renderRows() {
      entries.forEach((entry, index) => {
        entry.label.textContent = `Abschnitt ${index + 1}`;
        entry.remove.disabled = controlsBusy || entries.length === 1;
        for (const field of entry.fields) field.disabled = controlsBusy;
      });
      list.replaceChildren(...entries.map(entry => entry.row));
      add.disabled = controlsBusy || entries.length === 20;
    }
    function appendSection(first = false, draft) {
      if (entries.length >= 20) return;
      const row = create("div"), label = create("strong"), remove = button("Entfernen");
      row.className = "sound-segment-row"; remove.className = "sound-segment-remove danger";
      row.append(label);
      const makeInput = (caption, key) => {
        const field = create("label"), input = create("input"), usePosition = button("Aktuelle Position");
        input.type = "text"; input.inputMode = "decimal";
        input.className = `sound-segment-${key}`; usePosition.className = `sound-segment-use-${key}`;
        field.append(create("span", caption), input); row.append(field, usePosition);
        input.addEventListener("input", dirty);
        usePosition.addEventListener("click", () => { input.value = (control?.time() ?? audio.currentTime ?? 0).toFixed(2); dirty(); });
        return { input, usePosition };
      };
      const { input: start, usePosition: startPosition } = makeInput("Start (Sekunden)", "start");
      const { input: end, usePosition: endPosition } = makeInput("Ende (Sekunden)", "end");
      const position = control?.time() ?? audio.currentTime ?? 0;
      start.value = draft?.start ?? (first ? "0" : position > 0 ? position.toFixed(2) : entries.at(-1)?.end.value || "0");
      if (draft) end.value = draft.end;
      end.placeholder = endHint();
      let untouchedZero = !draft && start.value === "0";
      start.addEventListener("input", () => { untouchedZero = false; });
      startPosition.addEventListener("click", () => { untouchedZero = false; });
      start.addEventListener("focus", () => { if (untouchedZero && start.value === "0") start.value = ""; });
      start.addEventListener("blur", () => { if (untouchedZero && !start.value) start.value = "0"; });
      row.append(remove);
      const entry = { row, label, remove, start, end, fields: [start, end, startPosition, endPosition] };
      remove.addEventListener("click", () => { if (entries.length > 1) { entries = entries.filter(item => item !== entry); renderRows(); dirty(); } });
      entries.push(entry); renderRows();
    }
    function endHint() {
      return Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration.toFixed(2) : "Soundende";
    }
    for (const event of ["loadedmetadata", "durationchange", "emptied"]) {
      audio.addEventListener(event, () => { for (const { end } of entries) end.placeholder = endHint(); });
    }
    add.addEventListener("click", () => { appendSection(); dirty(); });
    appendSection(true);
    function clearSource() {
      control?.cancelCue(); audio.pause?.(); audio.removeAttribute?.("src"); audio.load?.(); image.removeAttribute?.("src");
    }
    function seconds(input, label) {
      const text = input.value.trim();
      const value = /^(?:\d+(?:[.,]\d*)?|[.,]\d+)$/u.test(text) ? Number(text.replace(",", ".")) : NaN;
      if (!Number.isFinite(value)) throw new Error(`${label} braucht eine gültige Sekundenangabe ab 0.`);
      return value;
    }
    return {
      wrapper,
      setActive(active, showSegments = active, showSpectrum = true) {
        wrapper.hidden = !active;
        editor.hidden = !showSegments;
        if (!active) {
          if (visible) clearSource();
          visible = false; playbackUrl = ""; spectrumUrl = ""; return;
        }
        const sound = mediaUrl("sound");
        if (sound !== playbackUrl) {
          playbackUrl = sound;
          if (sound) audio.src = sound;
          else { audio.removeAttribute?.("src"); audio.load?.(); }
        }
        visible = true;
        const spectrum = showSpectrum ? mediaUrl("spectrogram") : "";
        timeline.hidden = !spectrum;
        if (spectrum !== spectrumUrl) {
          spectrumUrl = spectrum;
          if (spectrum) image.src = spectrum;
          else image.removeAttribute?.("src");
        }
      },
      reset() { entries = []; appendSection(true); },
      captureDraft() { return entries.map(({ start, end }) => ({ start: start.value, end: end.value })); },
      restoreDraft(draft) {
        if (!draft?.length) return;
        entries = [];
        for (const segment of draft) appendSection(false, segment);
      },
      setBusy(busy) {
        if (controlsBusy === busy) return;
        controlsBusy = busy; control?.setBusy(busy); renderRows();
      },
      read() {
        return entries.map(({ start, end }, index) => {
          const label = `Abschnitt ${index + 1}`;
          return { start: seconds(start, `${label}: Start`), end: end.value.trim() ? seconds(end, `${label}: Ende`) : null };
        });
      },
    };
  }

  async function reloadAfterSoundRejection({ state, species, result, beforeReload, loadData }) {
    const followUp = !result.refreshRequired && revision(result.revision)
      ? { id: species.id, sourceScope: species.sourceScope, revision: result.revision, epoch: state.workspaceEpoch || 0 }
      : null;
    if (followUp) state.sharedSoundFollowUp = followUp;
    beforeReload();
    try { await loadData({ reload: true }); }
    finally { if (followUp && state.sharedSoundFollowUp === followUp) delete state.sharedSoundFollowUp; }
  }

  function bindSharedMediaMaintenance({ state, detailPanel, getSpecies, fetchJson, loadData, showQuickConfirm, permitted, online, beforeReload,
    canStart = () => true, onBusyChange = () => {}, onApplied, onUnconfirmed }) {
    const buttons = [...(detailPanel.querySelectorAll?.("[data-shared-media-maintenance]") ?? [])];
    if (!buttons.length || !showQuickConfirm) return null;
    const labels = { map: "Verbreitungskarte", portrait: "Artporträt", sound: "Soundpaket" };
    const removal = { map: "Die Karte wird", portrait: "Das Artporträt wird", sound: "Tonaufnahme, Quellenangaben und Spektrogramm werden" };
    let availability = null, busy = false, requestedFor = null, unavailable = "", requestAbort = null, disposed = false;
    const current = () => !disposed && permitted() && online();
    function stillSelected(species) {
      const selected = getSpecies();
      return !disposed && permitted() && selected.id === species.id && selected.sourceScope === species.sourceScope && selected.revision === species.revision;
    }
    const matches = species => online() && stillSelected(species);
    const request = (species, phase, payload = {}) => fetchJson(`/api/shared-project/species/${encodeURIComponent(species.id)}/media-maintenance/${phase}`,
      { method: "POST", body: JSON.stringify({ sourceScope: species.sourceScope, expectedRevision: species.revision, ...payload }),
        ...(requestAbort ? { signal: requestAbort.signal } : {}) });
    function update() {
      for (const trigger of buttons) {
        const { assetType, sharedMediaMaintenance: action } = trigger.dataset;
        const available = requestedFor && matches(requestedFor) && availability?.[assetType]?.[action] === true;
        trigger.disabled = !current() || !canStart() || busy || !available;
        if (action === "restore") trigger.classList.toggle("available", available);
        const sourceTools = ["reject-source", "reset-rejections"].includes(action);
        trigger.title = !online() ? "Bitte zum Projekt verbinden."
          : unavailable || (!availability ? "Gemeinsamen Sicherungsstand prüfen"
            : sourceTools ? available ? trigger.textContent : action === "reject-source"
              ? "Keine neue Tonquelle zum Ablehnen vorhanden" : "Keine abgelehnten Tonquellen vorhanden"
              : available ? (action === "restore" ? "Letzte Medienfassung wiederherstellen" : `${labels[assetType]} löschen`)
                : action === "restore" ? "Keine frühere Medienfassung vorhanden" : "Keine Artdatei vorhanden");
      }
    }
    async function readAvailability() {
      if (!current() || !canStart() || requestedFor || busy) return;
      const species = getSpecies();
      requestedFor = species;
      const controller = new AbortController(); requestAbort = controller;
      try {
        const value = await request(species, "status");
        if (!matches(species) || controller.signal.aborted) return;
        if (value?.revision !== species.revision || !Object.keys(labels).every(type => ["restore", "delete"].every(action =>
          typeof value.availability?.[type]?.[action] === "boolean"))) throw invalid();
        availability = value.availability; unavailable = "";
      } catch (error) {
        if (matches(species) && !controller.signal.aborted) {
          requestedFor = null;
          unavailable = error.message || "Der gemeinsame Sicherungsstand konnte nicht geprüft werden.";
        }
      } finally {
        if (requestAbort === controller) requestAbort = null;
        update();
      }
    }
    async function maintain(type, action) {
      if (!requestedFor || !matches(requestedFor) || !canStart() || busy || availability?.[type]?.[action] !== true) return;
      const species = requestedFor;
      const deleting = action === "delete", rejected = action === "reject-source", reset = action === "reset-rejections";
      const label = labels[type], payload = { type, action };
      const title = rejected ? "Aktuelle Tonquelle ablehnen" : reset ? "Abgelehnte Tonquellen wieder zulassen"
        : `${label} ${deleting ? "löschen" : "wiederherstellen"}`;
      const message = rejected
        ? "Diese Tonquelle wird ausgeschlossen und die nächste Aufnahme gesucht. Die aktuelle Aufnahme bleibt bis zu einer geprüften Übernahme oder einer ausdrücklichen Löschung erhalten."
        : reset ? "Früher abgelehnte Tonquellen können bei einer neuen Suche wieder vorgeschlagen werden. Die aktuelle Aufnahme bleibt erhalten."
          : deleting
            ? `${removal[type]} aus der aktuellen Arbeitsfassung entfernt. Vorher wird die Sicherung geprüft. Die Leserfassung ändert sich erst nach einer Freigabe.`
            : "Die letzte Medienfassung wird wiederhergestellt. Die derzeitigen Dateien bleiben im Bearbeitungsverlauf erhalten.";
      let afterUnlock;
      let saveRequested = false;
      busy = true; update(); onBusyChange(true);
      try {
        if (!await showQuickConfirm({ title: `${title}?`, message, danger: deleting || rejected,
          confirmLabel: rejected ? "Ablehnen und weitersuchen" : reset ? "Wieder zulassen" : deleting ? "Löschen" : "Wiederherstellen" }) || !matches(species)) return;
        requestAbort = new AbortController();
        const preview = await request(species, "preview", payload);
        if (!matches(species)) return;
        if (!hash(preview?.confirmation) || preview.revision !== species.revision || preview.needsBackup?.length !== 0) throw invalid();
        saveRequested = true;
        const result = await request(species, "save", { ...payload, confirmation: preview.confirmation });
        if (!(onApplied ? stillSelected(species) : matches(species))) return;
        if (result?.applied !== true || result.speciesId !== species.id || result.type !== type || result.action !== action
            || (onApplied && (!revision(result.revision) || result.revision === species.revision))) throw invalid();
        saveRequested = false;
        const notice = rejected ? "Tonquelle abgelehnt. Die aktuelle Aufnahme bleibt erhalten."
          : reset ? "Frühere Tonquellen sind wieder zur Suche zugelassen."
            : `${label} wurde in der Arbeitsfassung ${deleting ? "gelöscht" : "wiederhergestellt"}.`;
        if (onApplied) afterUnlock = await onApplied(result, notice);
        else {
          state.notice = notice + (result.refreshRequired ? " Bitte lade den Artbestand erneut." : "");
          if (rejected) await reloadAfterSoundRejection({ state, species, result, beforeReload, loadData });
          else { beforeReload(); await loadData({ reload: true }); }
        }
      } catch (error) {
        if (onUnconfirmed && saveRequested && stillSelected(species) && !(error.status >= 400 && error.status < 500)) onUnconfirmed();
        else if (current() && error.name !== "AbortError") await showQuickConfirm({ title: `${title} fehlgeschlagen`, message: error.message,
          confirmLabel: "Fenster schließen", cancelLabel: "" });
      } finally {
        busy = false; requestAbort = null;
        if (!disposed) { onBusyChange(false); stateChanged(); }
      }
      if (current()) afterUnlock?.();
    }
    for (const trigger of buttons) trigger.addEventListener("click", () => void maintain(trigger.dataset.assetType, trigger.dataset.sharedMediaMaintenance));
    function stateChanged() {
      if (!busy && (!current() || requestedFor && !matches(requestedFor))) {
        requestAbort?.abort(); requestAbort = null; requestedFor = null; availability = null; unavailable = "";
      }
      update(); void readAvailability();
    }
    stateChanged();
    return Object.freeze({ stateChanged, dispose() { disposed = true; requestAbort?.abort(); } });
  }

  function createSpeciesEnrichmentController({ state, detailPanel, species, fetchJson, loadData, releaseMediaWithin = () => {}, documentRef = global.document,
    inlineModes, inlineAutomaticMode, inlineInputs, inlinePortraitTaxonomyClass, openSharedMapLightbox, showQuickConfirm, onBusyChange = () => {}, onSynced = () => {},
    onReadbackRequired = () => {}, onAutomaticLookupStarted = () => {}, onInlineSkip,
    onInlinePortraitPending = () => {}, onInlinePortraitSkip }) {
    const openButton = detailPanel.querySelector(".species-enrichment-open");
    const refreshButton = detailPanel.querySelector(".shared-refresh-species-open");
    const mediaButtons = [...(detailPanel.querySelectorAll?.("[data-shared-media-edit]") ?? [])];
    if (!openButton && !refreshButton && !inlineModes && !mediaButtons.length) return null;
    const guidedMap = inlineModes?.[0] === "map-file";
    const guidedSound = inlineModes?.[0] === "sound-file";
    const epoch = state.workspaceEpoch || 0;
    const create = (tag, text) => { const node = documentRef.createElement(tag); if (text !== undefined) node.textContent = text; return node; };
    const button = text => { const node = create("button", text); node.type = "button"; return node; };
    const dialog = create(inlineModes ? "div" : "dialog"), content = inlineModes ? dialog : create("div");
    const header = create("header"), heading = create("div"), title = create("h3", `Artvorschlag · ${species.germanName}`);
    const close = button("Schließen"), headerClose = button("×"), prepare = button("Vorschlag vorbereiten"), cancel = button("Vorbereitung abbrechen"),
      rejectProposal = button("Tonvorschlag ablehnen und weitersuchen"), stage = button("Zur Übernahme vormerken"), sync = button("Jetzt abgleichen");
    const skipMedia = (guidedMap || guidedSound) && typeof onInlineSkip === "function"
      ? button("Überspringen / später manuell einfügen") : null;
    const select = create("select"), label = create("label"), fields = create("div"), message = create("p"), result = create("div"), actions = create("div");
    const manual = create("fieldset"), mapFields = create("div"), soundFields = create("div");
    const mapActions = create("div"), mapAutoSearch = button("Automatisch suchen");
    const mapBrowserLink = create("a", "IUCN-Karte im Browser öffnen"), useManualMap = button("Datei oder Kartenlink verwenden");
    mapBrowserLink.className = "map-browser-link";
    mapBrowserLink.target = "_blank"; mapBrowserLink.rel = "noopener noreferrer";
    mapActions.className = "asset-header-actions";
    mapAutoSearch.className = "edit-control edit-preview-button";
    useManualMap.className = "edit-control";
    if (guidedMap) mapActions.append(mapBrowserLink);
    mapActions.append(mapAutoSearch, useManualMap);
    const soundActions = create("div"), trimSound = button("Aufnahme zuschneiden"), searchSound = button("Alternative suchen");
    const useManualSound = button("MP3-Datei verwenden");
    soundActions.className = "asset-header-actions";
    trimSound.className = searchSound.className = "edit-control edit-preview-button";
    useManualSound.className = "edit-control";
    soundActions.append(trimSound, searchSound, useManualSound);
    const dataActions = create("div"), searchData = button("Fachdaten automatisch suchen");
    dataActions.className = "asset-header-actions";
    searchData.className = "edit-control edit-preview-button";
    dataActions.append(searchData);
    const guidedPortrait = inlineModes?.[0] === "portrait-file";
    const skipPortrait = guidedPortrait && typeof onInlinePortraitSkip === "function" ? button("Artporträt überspringen") : null;
    if (skipPortrait) skipPortrait.className = "edit-preview-button";
    const portraitTools = create(guidedPortrait ? "section" : "details");
    const portraitCaption = create("label"), portraitInstructions = create("textarea"), portraitOptionsHost = create("div");
    const promptBox = create(guidedPortrait ? "pre" : "textarea");
    const promptDetails = guidedPortrait ? create("details") : null;
    const generatePrompt = button(guidedPortrait ? "Portrait-Prompt erstellen" : "Prompt erstellen");
    const copyPrompt = button(guidedPortrait ? "Prompt kopieren" : "Kopieren");
    portraitInstructions.maxLength = 800;
    promptBox.hidden = true;
    promptBox.setAttribute("aria-label", "Erstellter Artporträt-Prompt");
    portraitCaption.append(create("span", guidedPortrait ? "Zusätzliche Hinweise · optional" : "Zusätzliche Hinweise"), portraitInstructions);
    if (guidedPortrait) {
      const portraitActions = create("div");
      portraitOptionsHost.className = "new-species-portrait-options-host";
      portraitCaption.className = "portrait-instructions-field";
      portraitInstructions.rows = 3;
      portraitInstructions.placeholder = "z. B. adultes Männchen im Brutkleid; vollständiger Schwanz sichtbar";
      portraitActions.className = "portrait-prompt-actions";
      generatePrompt.className = "new-species-portrait-prompt-button";
      copyPrompt.className = "new-species-portrait-copy-button";
      promptBox.className = "portrait-prompt-preview";
      promptDetails.className = "portrait-prompt-details";
      promptDetails.hidden = true;
      promptDetails.append(create("summary", "Prompt anzeigen"), promptBox);
      portraitActions.append(generatePrompt, copyPrompt);
      portraitTools.append(portraitOptionsHost, portraitCaption, portraitActions, promptDetails);
    } else {
      promptBox.readOnly = true; promptBox.rows = 6; copyPrompt.hidden = true;
      generatePrompt.className = "edit-control edit-preview-button"; copyPrompt.className = "edit-control";
      portraitTools.append(create("summary", "Artporträt-Prompt"), portraitCaption, portraitOptionsHost, generatePrompt, copyPrompt, promptBox);
    }
    manual.append(portraitTools);
    const soundSourceTools = create("div");
    soundSourceTools.className = guidedSound ? "edit-actions new-species-sound-source-actions" : "edit-actions";
    let rejectCurrentSource;
    if (showQuickConfirm && (!inlineModes || inlineModes.includes("sound-file"))) {
      for (const [action, text, className] of [
        ["reject-source", "Aktuelle Tonquelle ablehnen", "sound-reject-current-button edit-control danger"],
        ["reset-rejections", "Abgelehnte Tonquellen wieder zulassen …", "sound-reset-rejections-button edit-control"],
      ]) {
        const actionButton = button(text);
        actionButton.className = className;
        actionButton.setAttribute("data-shared-media-maintenance", action);
        actionButton.setAttribute("data-asset-type", "sound");
        actionButton.disabled = true;
        if (action === "reject-source") rejectCurrentSource = actionButton;
        soundSourceTools.append(actionButton);
      }
    }
    function input(parent, text, type) {
      const caption = create("label"), field = create("input");
      field.type = type; caption.append(create("span", text), field); parent.append(caption); return field;
    }
    const fileField = create("div"), fileZone = create("label"), manualFile = create("input");
    const fileHint = create("small"), fileStatus = create("small"), clearMapFile = button("Dateiauswahl entfernen");
    const keepPortrait = button("Bisheriges Artporträt beibehalten");
    fileZone.className = guidedPortrait ? "asset-file-field portrait-file-field"
      : guidedMap ? "asset-file-field map-file-field new-species-map-drop-zone" : "map-file-field";
    clearMapFile.className = keepPortrait.className = "edit-control";
    manualFile.type = "file"; fileStatus.setAttribute("role", "status");
    fileZone.append(create("span", guidedPortrait ? "Erzeugtes Bild"
      : guidedMap ? "Kartendatei auswählen oder hier ablegen" : "Datei hier ablegen oder auswählen"), manualFile, fileHint, fileStatus);
    fileField.append(fileZone, clearMapFile, keepPortrait); manual.append(fileField);
    const sourceLabel = create("label"), sourceTitle = create("span", "Herkunft der Datei"), manualSource = create("input");
    manualSource.type = "text"; sourceLabel.append(sourceTitle, manualSource); manual.append(sourceLabel);
    const reasonField = create("div"), manualReason = input(reasonField, "Grund der Übernahme", "text");
    manual.append(reasonField);
    manualReason.maxLength = 500;
    const previousMapDetails = button("Bisherige Kartenangaben übernehmen");
    previousMapDetails.className = "edit-control";
    const previousSource = create("small"), previousReason = create("small");
    sourceLabel.append(previousSource);
    reasonField.append(previousReason, previousMapDetails);
    const careLabel = create("label"), careMode = create("select");
    const mapUrl = global.SpeciesExplorerEditorFiles?.iucnDistributionMapUrl?.(species);
    const mapModes = [["manual", "Manuell gepflegte Karte"]];
    if (mapUrl) mapModes.push(["iucn-browser", "IUCN-Karte aus dem Browser"]);
    for (const [value, title] of mapModes) {
      const option = create("option", title); option.value = value; careMode.append(option);
    }
    careMode.value = "manual";
    careLabel.append(create("span", "Kartenschutz"), careMode); mapFields.append(careLabel);
    if (mapUrl) mapBrowserLink.href = mapUrl;
    if (!guidedMap) mapFields.append(mapBrowserLink);
    const soundCredits = Object.fromEntries([
      ["recordist", "Aufnahme / Urheber", "text", 500],
      ["license", "Link zur Lizenz", "url", 2000],
      ["url", "Link zur Originalaufnahme", "url", 2000],
      ["country", "Land", "text", 240],
      ["location", "Ort", "text", 500],
      ["quality", "Qualität", "text", 120],
    ].map(([key, text, type, maxLength]) => {
      const field = input(soundFields, text, type);
      field.name = key;
      field.maxLength = maxLength;
      return [key, field];
    }));
    const notesLabel = create("label"), notes = create("textarea");
    notes.name = "notes"; notes.maxLength = 2000; notes.rows = 2;
    notesLabel.append(create("span", "Notizen"), notes); soundFields.append(notesLabel);
    soundCredits.notes = notes;
    const currentSoundCredits = create("details");
    currentSoundCredits.className = "audio-credits";
    currentSoundCredits.append(create("summary", "Quellen und Lizenz der bisherigen Aufnahme"));
    const currentCreditsFields = create("dl");
    currentCreditsFields.className = "data-list";
    currentSoundCredits.append(currentCreditsFields);
    soundFields.append(currentSoundCredits);
    manual.append(mapFields, soundFields);
    dialog.className = inlineModes ? "species-enrichment-inline species-enrichment-dialog" : "edit-dialog species-enrichment-dialog";
    if (guidedMap || guidedSound) dialog.className += " new-species-inline-review";
    dialog.setAttribute("aria-label", title.textContent);
    header.className = "edit-dialog-header"; headerClose.className = "edit-close";
    headerClose.setAttribute("aria-label", "Bearbeiten schließen");
    fields.className = "edit-fields"; manual.className = guidedPortrait ? "new-species-portrait-fields" : "new-species-measurement";
    message.className = "edit-message info"; message.setAttribute("role", "status"); actions.className = "edit-actions";
    prepare.className = "edit-preview-button"; stage.className = "edit-save-button"; sync.className = "edit-save-button";
    rejectProposal.className = "edit-control danger";
    if (guidedMap || guidedSound) {
      fields.className += " new-species-media-fields";
      result.className = "new-species-media-result";
      manual.className = guidedMap ? "new-species-manual-map" : "new-species-manual-sound";
      actions.className = "new-species-review-actions";
      stage.className = "primary";
    }
    heading.append(title, create("p", [species.scientificName, "Artbestand"].filter(Boolean).join(" · ")));
    header.append(heading, headerClose);
    label.append(create("span", "Umfang"), select);
    if (!inlineModes) {
      content.className = "edit-form";
      content.append(header); actions.append(close);
      dialog.append(content);
    }
    actions.append(cancel, prepare);
    if (skipMedia) actions.append(skipMedia);
    if (skipPortrait) actions.append(skipPortrait);
    actions.append(rejectProposal, stage, sync);
    const retainedMedia = create("div");
    retainedMedia.className = "edit-message info"; retainedMedia.hidden = true;
    content.append(fields, message, retainedMedia, result, actions);
    if (guidedSound) content.append(soundSourceTools);
    detailPanel.append(dialog);

    let disposed = false, generation = 0, busy = "", abort = null, candidate = null, pending = null, prepareBlocked = false, reloadOnClose = false;
    let allowedModes = inlineModes, selectedFile = null, mapSourceFromFile = false, confirmingRefresh = false;
    let inputsToRestore = inlineModes ? inlineInputs : null, inlineStatusCandidateId, navigationBusy = false, inlineSyncReceipt = null;
    let maintenanceBusy = false;
    let automaticLookup = null;
    let includePortraitDetails = false, portraitPromptText = "", reportedPortraitPending = null;
    const trimControl = createSoundTrimControls({ species, create, button, mediaUrl: role => currentAssetUrl(role), dirty() {
      if (select.value !== "sound-trim") return;
      show(null); message.textContent = "Schnittmarken geändert. Bitte die Schnittvorschau erneut erstellen."; update();
    } });
    const currentImage = create("div"); currentImage.className = "shared-current-media"; currentImage.hidden = true;
    fields.append(label, dataActions, mapActions, soundActions, trimControl.wrapper, currentImage, manual);
    if (!guidedSound) fields.append(soundSourceTools);
    function setPortraitPrompt(text) {
      if (promptDetails) {
        if (portraitPromptText !== text) promptDetails.open = false;
        promptDetails.hidden = !text;
      }
      portraitPromptText = text;
      if (guidedPortrait) promptBox.textContent = text;
      else { promptBox.value = text; copyPrompt.hidden = !text; }
      promptBox.hidden = !text;
    }
    const portraitOptions = global.SpeciesExplorerPortraitOptions?.createPortraitOptionsController({
      host: portraitOptionsHost, className: inlinePortraitTaxonomyClass || species.taxonomy?.className, onChange: portraitDetailsChanged,
    });
    const direct = () => Boolean(allowedModes);
    const appliesDirectly = () => direct() && allowedModes[0] !== "all";
    const reviewingPortrait = () => guidedPortrait && candidate?.mode === "manual-media";
    const proposalInScope = value => !direct() || !value || (value.mode === "manual-media"
      ? allowedModes.some(mode => manualSlots[mode] && (value.manualAssetSlot === manualSlots[mode]
        || value.changes?.some(change => change.field === `assets.files.${manualSlots[mode]}`)))
      : allowedModes.includes(value.mode));
    const permitted = () => !disposed && state.editMode && state.workspace === "shared-project" && (state.workspaceEpoch || 0) === epoch
      && state.selectedId === species.id && state.workspaceStatus?.sourceScope === species.sourceScope && state.workspaceStatus?.permissions?.canEdit === true;
    const online = () => state.workspaceStatus?.connection === "online";
    const offlineFiles = () => state.workspaceStatus?.connection === "offline";
    let offlineMedia = {};
    function currentAssetUrl(role) {
      if (online()) return currentMediaUrl(species, role);
      return offlineFiles() && offlineMedia[role] === true
        ? global.SpeciesExplorerMedia?.projectMediaUrl?.(species, role, { cached: true }) || "" : "";
    }
    const maintenance = bindSharedMediaMaintenance({ state, detailPanel, getSpecies: () => species, fetchJson, loadData, showQuickConfirm, permitted, online,
      beforeReload() { if (!inlineModes && dialog.open) closeDialog(); },
      ...(inlineModes && {
        canStart: () => select.value && !busy && !navigationBusy && !pending && !prepareBlocked && !reloadOnClose,
        onBusyChange(locked) { maintenanceBusy = locked; onBusyChange(locked); update(); },
        onUnconfirmed: offerUnconfirmedSoundChange,
        async onApplied(result, notice) {
          const search = await readInlineSoundChange(result, notice, result.action === "reject-source");
          return search ? () => { void runPreparation("nc-sounds"); } : undefined;
        },
      }),
    });
    const current = request => generation === request && permitted();
    const canUseMapLink = () => select.value === "map-file" && careMode.value === "manual" && !selectedFile;
    const request = (action, body = {}, signal) => fetchJson(`/api/shared-project/species/${encodeURIComponent(species.id)}/enrichment/${action}`,
      { method: "POST", body: JSON.stringify({ sourceScope: species.sourceScope, ...body }), ...(signal ? { signal } : {}) });
    const requestStatus = () => request("status", allowedModes ? { editorModes: allowedModes } : {});
    const candidateFileUrl = (candidateId, slot) => `/api/shared-project/species/${encodeURIComponent(species.id)}/enrichment/${encodeURIComponent(candidateId)}/file/${slot}?scope=${encodeURIComponent(species.sourceScope)}`;
    let shownCurrentImage = "";
    function updateCurrentImage() {
      const spec = mediaComparisons.find(item => item.kind !== "sound"
        && manualSlots[allowedModes?.[0]] === item.files[0][0]);
      const [slot, role] = spec?.files[0] ?? [];
      const compared = candidate?.candidateId && candidate.changes.some(change => change.field === `assets.files.${slot}`);
      const url = spec && (inlineModes || dialog.open) && permitted() && !compared ? currentAssetUrl(role) : "";
      if (url === shownCurrentImage) return;
      shownCurrentImage = url;
      releaseMediaWithin(currentImage, { includeImages: true }); currentImage.replaceChildren();
      currentImage.hidden = !url;
      if (url) currentImage.append(createMediaComparison({ spec, species, changes: new Map(), create, currentUrl: () => url, currentOnly: true,
        guided: guidedPortrait || guidedMap, openSharedMapLightbox }));
    }
    function update() {
      for (const trigger of [openButton, refreshButton, ...mediaButtons]) if (trigger) { trigger.hidden = !permitted(); trigger.disabled = !permitted(); }
      if (refreshButton) refreshButton.disabled ||= confirmingRefresh || !online();
      const slot = manualSlots[select.value], sound = slot === "sound.mp3", trimming = select.value === "sound-trim";
      const directSound = allowedModes?.[0] === "sound-file";
      const available = mode => Array.from(select.options ?? []).some(option => option.value === mode);
      prepare.textContent = select.value.startsWith("local-archive-") ? "Lokale Sicherung prüfen" : trimming ? "Schnittvorschau erstellen"
        : (select.value === "manual-maps" && allowedModes?.[0] === "map-file" || select.value === "nc-sounds" && guidedSound) ? "Erneut suchen"
          : guidedPortrait && slot === "portrait.webp" ? "Bild prüfen"
            : canUseMapLink() && manualSource.value.trim() ? "Link prüfen" : slot && direct() ? "Datei prüfen" : "Vorschlag vorbereiten";
      stage.textContent = candidate?.mode?.startsWith("local-archive-") ? "Geprüfte Sicherung übernehmen"
        : candidate?.manualSoundTrim ? "Schnitt zur Übernahme vormerken"
          : guidedMap ? "Karte übernehmen" : guidedSound ? "Sound übernehmen"
            : appliesDirectly() ? "Geprüften Vorschlag übernehmen" : "Zur Übernahme vormerken";
      rejectProposal.textContent = guidedSound ? "Gefundenen Sound ablehnen und weiter suchen" : "Tonvorschlag ablehnen und weitersuchen";
      prepare.hidden = Boolean(pending || reloadOnClose);
      label.hidden = prepare.hidden || guidedMap || guidedSound || select.options?.length === 1;
      select.disabled = Boolean(busy || maintenanceBusy || navigationBusy || !permitted() || prepareBlocked || !(online() || offlineFiles()) || reloadOnClose);
      manual.hidden = prepare.hidden || !slot; manual.disabled = select.disabled; mapFields.hidden = slot !== "map.jpg";
      mapBrowserLink.hidden = !mapUrl;
      mapAutoSearch.hidden = guidedMap && (!available("manual-maps") || select.value === "manual-maps");
      useManualMap.hidden = !guidedMap || !available("map-file") || select.value === "map-file";
      useManualMap.disabled = select.disabled;
      mapActions.hidden = guidedMap ? mapBrowserLink.hidden && mapAutoSearch.hidden && useManualMap.hidden
        : prepare.hidden || select.value !== "map-file" || allowedModes?.[0] !== "map-file" || !available("manual-maps");
      mapAutoSearch.disabled = select.disabled || !online();
      trimSound.hidden = !available("sound-trim") || trimming;
      searchSound.hidden = !available("nc-sounds") || select.value === "nc-sounds";
      searchSound.textContent = currentMediaUrl(species, "sound") ? "Alternative suchen" : "Automatisch suchen";
      useManualSound.hidden = !guidedSound || !available("sound-file") || sound;
      useManualSound.disabled = select.disabled;
      soundActions.hidden = prepare.hidden || !directSound || trimSound.hidden && searchSound.hidden && useManualSound.hidden;
      trimSound.disabled = select.disabled || !online() && !offlineMedia.sound;
      searchSound.disabled = select.disabled || !online();
      dataActions.hidden = prepare.hidden || !inlineModes?.includes("data-only") || !available("data-only") || select.value === "data-only";
      searchData.disabled = select.disabled || !online();
      soundFields.hidden = !sound; reasonField.hidden = slot === "portrait.webp";
      soundSourceTools.hidden = !(sound || trimming || allowedModes?.includes("sound-file"));
      if (guidedSound && rejectCurrentSource) rejectCurrentSource.hidden = !currentAssetUrl("sound");
      portraitTools.hidden = slot !== "portrait.webp";
      generatePrompt.disabled = select.disabled;
      copyPrompt.disabled = select.disabled || !portraitPromptText;
      portraitInstructions.disabled = select.disabled;
      portraitOptions?.setBusy(select.disabled);
      trimControl.setActive((online() || offlineMedia.sound) && !prepare.hidden && (inlineModes || dialog.open)
        && (trimming || directSound && sound && Boolean(currentAssetUrl("sound"))), trimming && !prepare.hidden,
      online() || offlineMedia.spectrogram);
      trimControl.setBusy(select.disabled);
      updateCurrentImage();
      manualFile.accept = fileRules[slot]?.accept || "";
      sourceTitle.textContent = slot !== "map.jpg" ? "Herkunft der Datei"
        : careMode.value === "manual" ? "Kartenquelle oder direkter JPEG-Link" : "IUCN-Kartenquelle";
      sourceLabel.hidden = guidedPortrait;
      manualSource.maxLength = slot === "map.jpg" ? 2000 : 500;
      manualSource.placeholder = slot === "map.jpg" && careMode.value === "manual" ? "Bei Dateiimport optional" : "";
      const existingAsset = slot && species.assets?.[slot === "map.jpg" ? "map" : sound ? "sound" : "portrait"];
      const assetSource = sound ? species.credits?.source : existingAsset?.source;
      const reason = existingAsset?.manualReason;
      previousSource.textContent = assetSource ? `Bisherige Herkunft: ${assetSource}` : "";
      previousSource.hidden = guidedPortrait || !assetSource;
      previousReason.textContent = reason ? `Bisheriger Pflegegrund: ${reason}` : "";
      previousReason.hidden = !reason;
      previousMapDetails.hidden = slot !== "map.jpg" || careMode.value !== "manual" || !selectedFile || !(assetSource || reason);
      previousMapDetails.disabled = Boolean(busy);
      fileHint.textContent = sound ? "MP3 bis 50 MB. Das Spektrogramm wird aus der gewählten Aufnahme erstellt."
        : slot === "map.jpg" && careMode.value === "manual" ? "JPEG-/PNG-Datei bis 20 MB. Für den Import ohne Datei einen direkten JPEG-Link eingeben."
          : "Bilddatei bis 20 MB.";
      clearMapFile.hidden = slot !== "map.jpg" || !selectedFile;
      clearMapFile.disabled = select.disabled;
      keepPortrait.hidden = slot !== "portrait.webp" || !currentAssetUrl("portrait");
      keepPortrait.disabled = select.disabled || Boolean(pending);
      fileZone.setAttribute("aria-busy", String(Boolean(busy)));
      prepare.disabled = select.disabled || !select.value || !online()
        && !(offlineFiles() && (slot && selectedFile || trimming && offlineMedia.sound));
      stage.hidden = Boolean(pending || !candidate?.candidateId || reviewingPortrait() && reloadOnClose);
      stage.disabled = Boolean(busy || maintenanceBusy || navigationBusy || !permitted() || !online() || !candidate?.complete || reloadOnClose);
      if (skipMedia) {
        const slot = guidedMap ? "assets.files.map.jpg" : "assets.files.sound.mp3";
        skipMedia.hidden = stage.hidden || !candidate.changes.some(change => change.field === slot && change.after);
        skipMedia.disabled = Boolean(busy || maintenanceBusy || navigationBusy || !permitted() || reloadOnClose);
      }
      if (guidedPortrait && !disposed) {
        const hasSelection = Boolean(selectedFile || inputsToRestore?.file || inputsToRestore?.candidateId
          || reviewingPortrait() && candidate.candidateId);
        const needsDecision = hasSelection || Boolean(pending || inlineSyncReceipt);
        if (skipPortrait) {
          skipPortrait.hidden = !hasSelection;
          skipPortrait.disabled = select.disabled || Boolean(pending || inlineSyncReceipt);
        }
        if (needsDecision !== reportedPortraitPending) {
          reportedPortraitPending = needsDecision;
          onInlinePortraitPending(needsDecision);
        }
      }
      rejectProposal.hidden = stage.hidden || candidate?.rejectableSound !== true || Boolean(inlineModes && !inlineModes.includes("nc-sounds"));
      rejectProposal.disabled = stage.disabled;
      sync.hidden = !pending; sync.disabled = Boolean(busy || maintenanceBusy || navigationBusy || !permitted() || !online());
      message.hidden = !message.textContent;
      cancel.hidden = busy !== "prepare"; headerClose.disabled = close.disabled = ["stage", "sync", "reject"].includes(busy);
      if (candidate?.candidateId && (guidedMap && select.value === "manual-maps" && candidate.mode === "manual-maps"
          || guidedSound && select.value === "nc-sounds" && candidate.mode === "nc-sounds")) prepare.hidden = true;
      if (inlineModes) maintenance?.stateChanged();
    }
    function show(value) {
      if (value && (!(Object.hasOwn(modes, value.mode) || value.mode === "manual-media") || typeof value.complete !== "boolean"
        || value.rejectableSound !== undefined && value.rejectableSound !== true
        || value.manualSoundTrim !== undefined && (value.manualSoundTrim !== true || value.manualAssetSlot !== "sound.mp3")
        || value.manualAssetSlot !== undefined && !Object.values(manualSlots).includes(value.manualAssetSlot)
        || !(value.candidateId === null && value.targetDataHash === null || hash(value.candidateId) && hash(value.targetDataHash) && value.complete)
        || !Array.isArray(value.issues) || value.issues.some(issue => typeof issue?.message !== "string")
        || !Array.isArray(value.changes) || value.changes.some(change => typeof change?.field !== "string"
          || !displayValue(change.before) || !displayValue(change.after)))) throw invalid();
      candidate = value; releaseMediaWithin(result, { includeImages: true }); result.replaceChildren();
      if (!value) return;
      for (const issue of value.issues) result.append(create("p", issue.message));
      if (!value.changes.length) { result.append(create("p", value.complete ? "Die Prüfung hat keine Änderungen ergeben." : "Für diesen Lauf ist eine erneute Prüfung erforderlich.")); return; }
      const table = create("table"), head = create("thead"), heading = create("tr"), body = create("tbody");
      for (const label of ["Feld", "Bisher", "Vorschlag"]) { const cell = create("th", label); cell.scope = "col"; heading.append(cell); }
      head.append(heading);
      for (const change of value.changes) {
        const row = create("tr"), field = create("th", fieldLabel(change.field)); field.scope = "row";
        row.append(field, create("td", display(change.before)), create("td", display(change.after))); body.append(row);
      }
      table.append(head, body);
      const mediaChanges = new Map(value.changes.filter(change => change.field.startsWith("assets.files."))
        .map(change => [change.field.slice("assets.files.".length), change]).filter(([slot]) => mediaSlots.has(slot)));
      let guidedReview = false;
      for (const spec of value.candidateId ? mediaComparisons : []) {
        if (!spec.files.some(([slot]) => mediaChanges.has(slot))) continue;
        const guided = guidedMap && spec.kind === "map" || guidedSound && spec.kind === "sound";
        const comparison = () => createMediaComparison({ spec, species, changes: mediaChanges, create, guided: guidedPortrait || guided,
          candidateUrl: slot => candidateFileUrl(value.candidateId, slot), currentUrl: currentAssetUrl, openSharedMapLightbox });
        if (direct()) {
          if (guided) {
            guidedReview = true;
            const sound = spec.kind === "sound";
            const title = create("h5", sound ? "Sound prüfen" : "Karte prüfen");
            title.className = "new-species-review-title";
            if (sound) {
              const source = value.changes.find(change => change.field === "assets.credits.license");
              const info = global.SpeciesExplorerPresentation?.soundLicenseInfo({ license: source ? source.after : species.credits?.license });
              if (info) {
                const badge = create("span", info.label); badge.className = `license-kind-badge ${info.className}`;
                badge.title = info.title; title.append(badge);
              }
            }
            result.append(title, create("p", [species.germanName, species.scientificName].filter(Boolean).join(" · ")));
          }
          result.append(comparison());
        } else {
          const details = create("details");
          details.append(create("summary", `${spec.title} · Vorschau`)); result.append(details);
          let loaded = false;
          details.addEventListener("toggle", () => {
            if (!details.open || loaded || !permitted() || candidate !== value) return;
            loaded = true;
            details.append(comparison());
          });
        }
      }
      if (guidedPortrait && value.mode === "manual-media") {
        const instruction = create("p", "Bitte Artmerkmale, Anatomie und vollständige Bildränder prüfen.");
        instruction.className = "edit-warning";
        result.append(instruction);
      } else if (guidedReview) {
        const details = create("details");
        details.append(create("summary", "Quellen und Dateiangaben"), table);
        result.append(details);
      } else result.append(table);
    }
    function showRetainedMedia(files = []) {
      if (!Array.isArray(files) || files.length > 3 || new Set(files.map(file => file?.slot)).size !== files.length
        || files.some(file => !hash(file?.candidateId) || !Object.values(manualSlots).includes(file.slot))) throw invalid();
      const visible = allowedModes ? files.filter(file => allowedModes.some(mode => manualSlots[mode] === file.slot)) : files;
      retainedMedia.replaceChildren(); retainedMedia.hidden = !visible.length;
      if (!visible.length) return;
      retainedMedia.append(create("p", "Die Artfassung wurde seit der Offline-Auswahl geändert. Lade die gespeicherte Datei herunter und prüfe sie mit der aktuellen Fassung."));
      const links = create("ul");
      for (const { candidateId, slot } of visible) {
        const item = create("li"), link = create("a", `${labels[slot]} aus Offline-Vorschlag herunterladen`);
        link.href = candidateFileUrl(candidateId, slot); link.download = slot;
        item.append(link); links.append(item);
      }
      retainedMedia.append(links);
    }
    function showStatus(value, preserveMessage) {
      if (!value || !(value.pending === null || pendingOrder(value.pending)) || typeof value.busy !== "boolean"
        || typeof value.hasPendingChanges !== "boolean" || !Array.isArray(value.modes)
        || value.offlineSound !== undefined && (typeof value.offlineSound?.sound !== "boolean" || typeof value.offlineSound?.spectrogram !== "boolean")
        || value.offlineImages !== undefined && (typeof value.offlineImages?.map !== "boolean" || typeof value.offlineImages?.portrait !== "boolean")) throw invalid();
      pending = value.pending; prepareBlocked = value.busy || value.hasPendingChanges;
      offlineMedia = { sound: value.offlineSound?.sound, spectrogram: value.offlineSound?.spectrogram,
        map: value.offlineImages?.map, portrait: value.offlineImages?.portrait };
      const available = allowedModes ? allowedModes.filter(mode => value.modes.includes(mode)) : value.modes.filter(mode => Object.hasOwn(modes, mode));
      const oldMode = select.value;
      select.replaceChildren(...available.map(mode => {
        const option = create("option", modes[mode]); option.value = mode; return option;
      }));
      const archivedMode = value.candidate?.mode?.startsWith("local-archive-") ? value.candidate.mode : "";
      const restored = inputsToRestore && available.includes(inputsToRestore.mode) ? inputsToRestore : null;
      select.value = restored?.mode ?? (available.includes(oldMode) ? oldMode : available.includes(archivedMode) ? archivedMode
        : value.candidate?.manualSoundTrim && available.includes("sound-trim") ? "sound-trim" : available[0] || "");
      if (restored) {
        restoreInlineInputs(restored);
        inlineStatusCandidateId = restored.candidateId;
        inputsToRestore = null;
      }
      const matchesInputs = !inputsToRestore && (inlineStatusCandidateId === undefined || inlineStatusCandidateId === value.candidate?.candidateId);
      if (!reviewingPortrait() || !preserveMessage || !reloadOnClose) {
        show(matchesInputs && proposalInScope(value.candidate) ? value.candidate : null);
      }
      showRetainedMedia(value.staleManualFiles);
      if (preserveMessage) return;
      message.textContent = pending?.acceptedRevision ? "Der Entwurf ist gespeichert. Beim nächsten Abgleich werden die Dateien weiter geprüft."
        : pending ? "Der Vorschlag ist vorgemerkt. Du kannst ihn jetzt mit dem Projekt abgleichen."
          : value.hasPendingChanges ? "Bitte zuerst die offenen Änderungen dieser Art abgleichen."
            : offlineFiles() ? value.candidate ? "Gespeicherter Vorschlag auf diesem PC. Für die Übernahme bitte mit dem Projekt verbinden."
              : allowedModes?.[0] === "sound-file" && offlineMedia.sound ? "Die heruntergeladene Aufnahme lässt sich offline zuschneiden. Die Übernahme benötigt eine Verbindung."
                : "Offline kannst du ausgewählte Dateien als Vorschlag auf diesem PC speichern. Suche, Links und Übernahme benötigen eine Verbindung."
              : !available.length ? allowedModes?.[0] === "all" ? "Für die automatische Artaktualisierung fehlt der eingerichtete IUCN-Zugang."
                : "Diese Bearbeitung steht für die aktuelle Projektverbindung noch nicht zur Verfügung." : candidate ? "Gespeicherter Vorschlag"
                  : restored ? "Eingaben wiederhergestellt. Bitte vor der Übernahme prüfen." : "";
    }
    async function act(action, work, fallback) {
      if (busy || maintenanceBusy || navigationBusy || !permitted()) return;
      const key = ++generation; busy = action; update(); onBusyChange(true);
      try { await work(key); }
      catch (error) { if (current(key)) message.textContent = error.name === "AbortError" ? "Vorbereitung abgebrochen." : error.message || fallback; }
      finally { if (key === generation) { busy = ""; abort = null; update(); onBusyChange(false); } }
    }
    function closeDialog() {
      const refresh = reloadOnClose;
      automaticLookup = null;
      generation++; abort?.abort(); abort = null; busy = ""; show(null); dialog.close(); trimControl.setActive(false);
      updateCurrentImage();
      showRetainedMedia();
      resetManualFields();
      if (refresh) { reloadOnClose = false; void loadData(); }
    }
    function open(selection, { automaticMode } = {}) {
      if (!permitted()) return;
      if (!inlineModes && dialog.open) return;
      maintenance?.stateChanged();
      allowedModes = selection || inlineModes;
      if (!inlineModes) {
        title.textContent = mediaTitles[allowedModes?.[0]] || (allowedModes?.[0] === "all" ? `Art aktualisieren · ${species.germanName}`
          : automaticMode === "nc-sounds" ? `Alternative Tonaufnahme · ${species.germanName}` : `Artvorschlag · ${species.germanName}`);
        dialog.setAttribute("aria-label", title.textContent);
        dialog.showModal();
      }
      automaticLookup = null;
      select.value = "";
      offlineMedia = {};
      resetManualFields();
      message.textContent = "Bearbeitungsstand wird geladen …"; show(null); pending = null;
      const opening = generation + 1;
      let automaticReady = false;
      void act("status", async key => {
        const value = await requestStatus();
        if (!current(key)) return;
        showStatus(value, false);
        if (!automaticMode || inlineInputs) return;
        if (inlineModes) {
          automaticReady = !candidate?.candidateId && !pending && !prepareBlocked && online()
            && allowedModes.includes(automaticMode) && value.modes.includes(automaticMode);
          if (!value.modes.includes(automaticMode) && online() && !candidate && !pending && !prepareBlocked) {
            if (guidedSound) message.textContent = "Die automatische Suche benötigt den eingerichteten Xeno-Canto-Zugang. Du kannst eine MP3-Datei verwenden.";
            if (guidedMap) message.textContent = "Die automatische Suche benötigt den eingerichteten IUCN-Zugang. Du kannst eine Datei oder einen direkten Kartenlink verwenden.";
          }
          return;
        }
        if (automaticMode === "all" && candidate?.candidateId) {
          if (value.modes.includes(candidate.mode)) select.value = candidate.mode;
          return;
        }
        if (pending || prepareBlocked) return;
        automaticReady = value.modes.includes(automaticMode);
        if (automaticReady) select.value = automaticMode;
        else if (automaticMode === "nc-sounds") message.textContent = "Tonquelle abgelehnt. Die nächste Suche benötigt den eingerichteten Xeno-Canto-Zugang.";
        else if (value.modes.includes("data-only")) message.textContent = "Für den vollständigen Lauf fehlt der eingerichtete Zugang für Tierstimmen. Du kannst die Fachdaten prüfen.";
      }, "Der Vorschlagsstatus konnte nicht geladen werden.").then(() => {
        if (automaticReady && current(opening) && online() && (inlineModes || dialog.open && select.value === automaticMode)) {
          automaticLookup = { mode: automaticMode, request: opening };
          tryAutomaticLookup();
        }
      });
    }
    function tryAutomaticLookup() {
      if (!automaticLookup) return;
      const { mode, request } = automaticLookup;
      if (!current(request) || !online()) { automaticLookup = null; return; }
      if (navigationBusy || busy || prepare.disabled) return;
      automaticLookup = null;
      if (guidedMap || guidedSound) {
        select.value = mode;
        update();
      }
      void runPreparation(mode, { automatic: true });
    }
    openButton?.addEventListener("click", () => open());
    refreshButton?.addEventListener("click", async () => {
      const refreshConfirmation = global.SpeciesExplorerSpeciesActions?.refreshConfirmation;
      if (!permitted() || !online() || confirmingRefresh || dialog.open || !showQuickConfirm || !refreshConfirmation) return;
      const opening = generation;
      confirmingRefresh = true; update();
      try {
        const confirmed = await showQuickConfirm(refreshConfirmation(species));
        if (confirmed && current(opening) && online()) open(["all", "data-only"], { automaticMode: "all" });
      } finally {
        confirmingRefresh = false; update();
      }
    });
    for (const trigger of mediaButtons) trigger.addEventListener("click", () => open(mediaModes(trigger.dataset.sharedMediaEdit)));
    function resetManualFields() {
      selectedFile = null; fileStatus.textContent = "";
      fileZone.classList.remove("is-dragging");
      manualFile.value = ""; manualSource.value = ""; manualSource.readOnly = false; mapSourceFromFile = false;
      manualReason.value = ""; careMode.value = "manual";
      includePortraitDetails = false;
      portraitInstructions.value = ""; portraitOptions?.reset(); setPortraitPrompt(""); trimControl.reset();
      for (const field of Object.values(soundCredits)) field.value = "";
      const entries = [["Quelle", "source"], ["Aufnahme / Urheber", "recordist"], ["Lizenz", "license"],
        ["Originalaufnahme", "url"], ["Land", "country"], ["Ort", "location"], ["Qualität", "quality"], ["Notizen", "notes"]]
        .filter(([, key]) => species.credits?.[key]).map(([caption, key]) => {
          const row = create("div");
          row.className = "data-row";
          row.append(create("dt", caption), create("dd", species.credits[key]));
          return row;
        });
      currentSoundCredits.hidden = !entries.length;
      currentCreditsFields.replaceChildren(...entries);
    }
    function captureInlineInputs() {
      if (!inlineModes || !permitted()) return null;
      if (inputsToRestore) return inputsToRestore;
      const mode = select.value;
      if (!mode) return null;
      const source = manualSource.value, reason = manualReason.value;
      const sound = Object.fromEntries(Object.entries(soundCredits).map(([key, field]) => [key, field.value]));
      if (mode === inlineModes[0] && !selectedFile && !source && !reason && careMode.value === "manual"
          && !Object.values(sound).some(Boolean) && !includePortraitDetails && !portraitTools.open && inlineStatusCandidateId !== null) return null;
      return { mode, file: selectedFile, source, reason, care: careMode.value, mapSourceFromFile, sound,
        ...(mode === "sound-trim" && { trimSegments: trimControl.captureDraft() }),
        includePortraitDetails, portraitToolsOpen: portraitTools.open, portraitInstructions: portraitInstructions.value, portraitPromptText,
        portraitOptions: portraitOptions?.captureDraft?.(), candidateId: candidate?.candidateId ?? null };
    }
    function restoreInlineInputs(inputs) {
      selectedFile = inputs.file;
      fileStatus.textContent = selectedFile?.name || "";
      careMode.value = inputs.care;
      manualSource.readOnly = inputs.care === "iucn-browser";
      manualSource.value = manualSource.readOnly || inputs.mapSourceFromFile ? mapUrl || "" : inputs.source;
      manualReason.value = inputs.reason;
      mapSourceFromFile = inputs.mapSourceFromFile;
      for (const [key, field] of Object.entries(soundCredits)) field.value = inputs.sound[key];
      includePortraitDetails = inputs.includePortraitDetails;
      portraitTools.open = inputs.portraitToolsOpen;
      portraitInstructions.value = inputs.portraitInstructions;
      if (inputs.portraitOptions) portraitOptions?.restoreDraft?.(inputs.portraitOptions);
      setPortraitPrompt(inputs.portraitPromptText || "");
      if (inputs.trimSegments) trimControl.restoreDraft(inputs.trimSegments);
    }
    select.addEventListener("change", () => {
      inputsToRestore = null;
      if (inlineModes) inlineStatusCandidateId = null;
      resetManualFields();
      show(null); message.textContent = ""; update();
    });
    const fileSelectionAllowed = () => permitted() && (online() || offlineFiles()) && (inlineModes || dialog.open) && !manual.hidden && !manual.disabled;
    function fileError(file, slot) {
      const rule = fileRules[slot];
      const type = file?.type?.toLowerCase();
      if (!rule || !file || typeof file.name !== "string" || !rule.extension.test(file.name) || file.name.length > 255
        || /[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(file.name)
        || type && type !== "application/octet-stream" && !rule.types.includes(type)) {
        return slot === "sound.mp3" ? "Bitte eine MP3-Datei auswählen."
          : slot === "map.jpg" ? "Bitte eine JPEG- oder PNG-Datei auswählen." : "Bitte eine JPEG-, PNG- oder WebP-Datei auswählen.";
      }
      if (!Number.isSafeInteger(file.size) || file.size <= 0) return "Die ausgewählte Datei ist leer.";
      if (file.size > rule.limit) return `Die Datei darf höchstens ${rule.limit / (1024 * 1024)} MB groß sein.`;
      return "";
    }
    function clearAutomaticMapSource() {
      if (mapSourceFromFile && manualSource.value === mapUrl) manualSource.value = "";
      mapSourceFromFile = false;
    }
    const mapFileAssessment = file => file?.name?.match?.(/^T\d+A(\d+)(?:\s*\(\d+\))?\.(?:jpe?g|png)$/iu)?.[1];
    function manualFileError(file, slot) {
      const assessment = slot === "map.jpg" && mapFileAssessment(file);
      const currentAssessment = String(species.iucn?.assessmentId ?? "").trim();
      return fileError(file, slot) || (assessment && /^[1-9]\d*$/.test(currentAssessment) && assessment !== currentAssessment
        ? "Diese IUCN-Datei gehört zu einer anderen Bewertung. Bitte die Karte der ausgewählten Art verwenden." : "");
    }
    function acceptFile(files, fromDrop) {
      if (!fileSelectionAllowed()) return;
      inputsToRestore = null;
      if (inlineModes) inlineStatusCandidateId = null;
      const [file] = files;
      const slot = manualSlots[select.value];
      const error = files.length !== 1 ? "Bitte genau eine Datei auswählen oder ablegen." : manualFileError(file, slot);
      if (slot === "map.jpg") clearAutomaticMapSource();
      selectedFile = null; fileStatus.textContent = ""; show(null);
      if (fromDrop || error) manualFile.value = "";
      if (error) { message.textContent = error; update(); return; }
      selectedFile = file;
      fileStatus.textContent = file.name;
      message.textContent = "";
      if (slot === "map.jpg") {
        if (!manualReason.value.trim()) manualReason.value = "Karte als lokale Datei importiert.";
        if (careMode.value === "manual" && mapFileAssessment(file) === String(species.iucn?.assessmentId ?? "").trim()
            && mapUrl && !manualSource.value.trim()) {
          manualSource.value = mapUrl;
          mapSourceFromFile = true;
        }
      }
      update();
      if (slot === "map.jpg") return runPreparation();
    }
    manualFile.addEventListener("change", () => acceptFile(Array.from(manualFile.files || []), false));
    clearMapFile.addEventListener("click", () => {
      if (!fileSelectionAllowed() || select.value !== "map-file" || !selectedFile) return;
      if (inlineModes) inlineStatusCandidateId = null;
      clearAutomaticMapSource();
      selectedFile = null; manualFile.value = ""; fileStatus.textContent = "";
      show(null); message.textContent = ""; update();
    });
    function clearSelectedPortrait() {
      inputsToRestore = null;
      if (inlineModes) inlineStatusCandidateId = null;
      selectedFile = null; manualFile.value = ""; fileStatus.textContent = "";
      show(null);
    }
    keepPortrait.addEventListener("click", () => {
      if (!fileSelectionAllowed() || keepPortrait.hidden || keepPortrait.disabled) return;
      clearSelectedPortrait();
      message.textContent = "Bisheriges Artporträt bleibt unverändert."; update();
    });
    skipPortrait?.addEventListener("click", () => {
      if (!fileSelectionAllowed() || skipPortrait.hidden || skipPortrait.disabled) return;
      clearSelectedPortrait();
      message.textContent = "";
      update();
      void onInlinePortraitSkip();
    });
    previousMapDetails.addEventListener("click", () => {
      if (!fileSelectionAllowed() || previousMapDetails.hidden) return;
      const map = species.assets?.map;
      if (map?.source) { manualSource.value = map.source; mapSourceFromFile = false; }
      if (map?.manualReason) manualReason.value = map.manualReason;
      manualDetailsChanged();
    });
    fileZone.addEventListener("dragover", event => {
      event.preventDefault();
      const allowed = fileSelectionAllowed();
      if (event.dataTransfer) event.dataTransfer.dropEffect = allowed ? "copy" : "none";
      fileZone.classList.toggle("is-dragging", Boolean(allowed));
    });
    fileZone.addEventListener("dragleave", () => fileZone.classList.remove("is-dragging"));
    fileZone.addEventListener("drop", event => {
      event.preventDefault();
      event.stopPropagation();
      fileZone.classList.remove("is-dragging");
      return acceptFile(Array.from(event.dataTransfer?.files || []), true);
    });
    function manualDetailsChanged() {
      if (!fileSelectionAllowed()) return;
      inputsToRestore = null;
      if (inlineModes) inlineStatusCandidateId = null;
      if (candidate) { show(null); message.textContent = "Angaben geändert. Bitte die Auswahl erneut prüfen."; }
      update();
    }
    function portraitDetailsChanged() {
      includePortraitDetails = true;
      setPortraitPrompt("");
      manualDetailsChanged();
    }
    manualSource.addEventListener("input", () => { mapSourceFromFile = false; manualDetailsChanged(); });
    for (const field of [manualReason, ...Object.values(soundCredits)]) field.addEventListener("input", manualDetailsChanged);
    portraitInstructions.addEventListener("input", portraitDetailsChanged);
    generatePrompt.addEventListener("click", () => void act("portrait-prompt", async key => {
      if (select.value !== "portrait-file" || !(online() || offlineFiles())) return;
      const checked = portraitOptions?.validate();
      if (checked?.errors?.length) throw new Error(checked.errors.join(" · "));
      const result = await request("portrait-prompt", { expectedRevision: species.revision, expectedEditRevision: species.editRevision,
        additionalInstructions: portraitInstructions.value.trim(), portraitOptions: portraitOptions?.getValue() ?? {} });
      if (!current(key)) return;
      if (typeof result?.prompt !== "string" || !result.prompt || !hash(result.promptSha256)) throw invalid();
      if (!includePortraitDetails && candidate) show(null);
      includePortraitDetails = true;
      setPortraitPrompt(result.prompt);
      message.textContent = "Artporträt-Prompt erstellt. Kopiere ihn zur Bilderstellung und wähle danach die Bilddatei.";
    }, "Der Artporträt-Prompt konnte nicht erstellt werden."));
    copyPrompt.addEventListener("click", async () => {
      if (!permitted() || !portraitPromptText) return;
      try {
        await global.navigator.clipboard.writeText(portraitPromptText);
        message.textContent = "Artporträt-Prompt kopiert.";
      } catch {
        if (guidedPortrait) {
          promptDetails.open = true;
          const selection = documentRef.getSelection();
          const range = documentRef.createRange();
          range.selectNodeContents(promptBox);
          selection.removeAllRanges();
          selection.addRange(range);
        } else promptBox.select?.();
        message.textContent = "Prompt markiert. Kopiere ihn mit Strg+C.";
      }
      update();
    });
    careMode.addEventListener("change", () => {
      mapSourceFromFile = false;
      manualSource.readOnly = careMode.value === "iucn-browser";
      if (manualSource.readOnly) manualSource.value = mapUrl;
      else if (manualSource.value === mapUrl) manualSource.value = "";
      manualDetailsChanged();
    });
    const runPreparation = (mode = select.value, { automatic = false } = {}) => !prepare.disabled && act("prepare", async key => {
      const slot = manualSlots[mode];
      const binding = { expectedRevision: species.revision, expectedEditRevision: species.editRevision };
      abort = new AbortController(); const signal = abort.signal;
      let value;
      if (mode.startsWith("local-archive-")) {
        show(null); message.textContent = "Die lokale Mediensicherung wird geprüft …";
        value = await request("prepare-local", { ...binding, archiveGroup: mode.slice("local-archive-".length) }, signal);
      } else if (mode === "local-exact") {
        show(null); message.textContent = "Feste lokale Artdaten und unveränderte Originaldateien werden geprüft …";
        value = await request("prepare-local", binding, signal);
      } else if (mode === "sound-trim") {
        const segments = trimControl.read();
        show(null); message.textContent = "Schnitt und Spektrogramm werden vorbereitet …";
        value = await request("prepare-trim", { ...binding, segments }, signal);
      } else if (slot) {
        const sound = slot === "sound.mp3";
        const file = selectedFile, source = manualSource.value.trim() || (guidedPortrait ? "Manuell importiert" : "");
        const reason = manualReason.value.trim(), care = careMode.value;
        const mapLink = canUseMapLink();
        const error = mapLink
          ? /^https?:\/\//i.test(source) ? "" : "Bitte eine JPEG-/PNG-Datei auswählen oder einen direkten JPEG-Link eingeben."
          : manualFileError(file, slot);
        if (error) throw new Error(error);
        const sourceOptional = slot === "map.jpg" && care === "manual" && !mapLink;
        if (!source && !sourceOptional || slot !== "portrait.webp" && !reason) {
          throw new Error(sourceOptional ? "Bitte einen Grund für die Kartenübernahme eingeben." : "Bitte Herkunft und, falls angezeigt, den Grund der Übernahme eingeben.");
        }
        const credits = Object.fromEntries(Object.entries(soundCredits).map(([key, field]) => [key, field.value.trim()]));
        if (sound && !(credits.recordist && credits.license && credits.url)) throw new Error("Bitte Urheber, Lizenzlink und Link zur Originalaufnahme eingeben.");
        const portraitDetails = {};
        if (slot === "portrait.webp" && includePortraitDetails) {
          const checked = portraitOptions?.validate();
          if (checked?.errors?.length) throw new Error(checked.errors.join(" · "));
          portraitDetails.additionalInstructions = portraitInstructions.value.trim();
          portraitDetails.portraitOptions = portraitOptions?.getValue() ?? {};
        }
        show(null); message.textContent = sound ? "Die Aufnahme wird geprüft und ihr Spektrogramm erstellt …"
          : mapLink ? "Die Karte wird geladen und geprüft …" : "Die ausgewählte Bilddatei wird geprüft …";
        const base64 = mapLink ? "" : await global.SpeciesExplorerEditorFiles.fileToBase64(file);
        if (!current(key) || select.value !== mode || selectedFile !== file) return;
        if (signal.aborted) { message.textContent = "Vorbereitung abgebrochen."; return; }
        value = await request(sound ? "prepare-manual-sound" : "prepare-manual", {
          ...binding, slot, source, reason, careMode: care, originalName: file?.name ?? "",
          ...(sound ? { audioBase64: base64, soundCredits: credits } : { imageBase64: base64, ...portraitDetails }),
        }, signal);
      } else {
        show(null); message.textContent = mode === "nc-sounds" ? "Die nächste Tonaufnahme wird gesucht …"
          : mode === "manual-maps" ? "IUCN wird nach einer Karte für diese Art durchsucht …"
            : mode === "data-only" ? "Automatische Fachdaten werden gesucht …" : "Die Quellen und vorhandenen Artdateien werden geprüft …";
        update();
        if (automatic) onAutomaticLookupStarted(mode);
        value = await request("prepare", { ...binding, mode }, signal);
      }
      if (!current(key)) return;
      if (signal.aborted) { message.textContent = "Vorbereitung abgebrochen."; return; }
      if (inlineModes) inlineStatusCandidateId = value.candidateId ?? null;
      show(value);
      if (guidedMap && mode === "manual-maps" && !value.changes.some(change => change.field === "assets.files.map.jpg" && change.after)
          && [...select.options].some(option => option.value === "map-file")) {
        select.value = "map-file";
      }
      if (guidedSound && mode === "nc-sounds" && !value.changes.some(change => change.field === "assets.files.sound.mp3" && change.after)
          && [...select.options].some(option => option.value === "sound-file")) {
        select.value = "sound-file";
      }
      message.textContent = value.candidateId ? value.savedOffline
        ? "Vorschlag und Datei auf diesem PC gespeichert. Für die Übernahme bitte mit dem Projekt verbinden."
        : "Vorschlag gespeichert. Bitte die Änderungen prüfen."
        : mode === "nc-sounds" && value.complete && !value.changes.length
          ? "Keine passende alternative Tonaufnahme gefunden. Die bisherige Aufnahme bleibt erhalten." : "Prüfung abgeschlossen.";
    }, "Der Artvorschlag konnte nicht vorbereitet werden.");
    prepare.addEventListener("click", () => void runPreparation());
    function selectProcedure(mode) {
      automaticLookup = null;
      inputsToRestore = null;
      if (inlineModes) inlineStatusCandidateId = null;
      select.value = mode;
      show(null); message.textContent = ""; update();
    }
    mapAutoSearch.addEventListener("click", () => {
      if (!permitted() || mapActions.hidden || mapAutoSearch.disabled) return;
      selectProcedure("manual-maps");
      void runPreparation();
    });
    useManualMap.addEventListener("click", () => {
      if (!permitted() || useManualMap.hidden || useManualMap.disabled) return;
      selectProcedure("map-file");
      manualFile.focus?.();
    });
    trimSound.addEventListener("click", () => {
      if (!permitted() || soundActions.hidden || trimSound.hidden || trimSound.disabled) return;
      selectProcedure("sound-trim");
      trimControl.wrapper.querySelector?.(".sound-segment-start")?.focus?.();
    });
    searchSound.addEventListener("click", () => {
      if (!permitted() || soundActions.hidden || searchSound.hidden || searchSound.disabled) return;
      selectProcedure("nc-sounds");
      void runPreparation();
    });
    useManualSound.addEventListener("click", () => {
      if (!permitted() || useManualSound.hidden || useManualSound.disabled) return;
      selectProcedure("sound-file");
      manualFile.focus?.();
    });
    skipMedia?.addEventListener("click", () => {
      if (skipMedia.hidden || skipMedia.disabled || !permitted()) return;
      void onInlineSkip(guidedMap ? "map" : "sound");
    });
    searchData.addEventListener("click", () => {
      if (!permitted() || dataActions.hidden || searchData.disabled) return;
      selectProcedure("data-only");
      void runPreparation();
    });
    function offerUnconfirmedSoundChange() {
      message.textContent = "Die Antwort auf die Tonänderung fehlt. Bitte lade den Artbestand erneut und prüfe den Stand.";
      onReadbackRequired({ unconfirmed: true });
    }
    async function readInlineSoundChange(saved, notice, searchAlternative) {
      inlineSyncReceipt = { value: { acceptedRevision: saved.revision, currentRevision: saved.revision }, keepFields: true };
      reloadOnClose = true;
      inlineStatusCandidateId = null;
      show(null); message.textContent = notice; update();
      const requestReadback = () => {
        message.textContent = `${notice} Bitte den Artbestand erneut laden.`;
        onReadbackRequired({ notice: searchAlternative ? "Die Tonquelle wurde ausgeschlossen. Du kannst die nächste Suche jetzt manuell starten." : "" });
      };
      if (!online()) { requestReadback(); return false; }
      try { await loadData({ reload: true }); }
      catch {
        if (!disposed) requestReadback();
        return false;
      }
      if (!permitted() || !await confirmInlineSync()) {
        if (!disposed) requestReadback();
        return false;
      }
      if (!permitted() || !online()) return false;
      const expectedRevision = species.revision;
      const bound = () => permitted() && online() && species.revision === expectedRevision;
      let status;
      try {
        status = await requestStatus();
        if (!bound()) return false;
        showStatus(status, true);
      } catch {
        if (bound()) message.textContent = `${notice} Der Suchstatus konnte nicht geladen werden. Bitte die nächste Suche manuell starten.`;
        return false;
      }
      if (searchAlternative && !status.modes.includes("nc-sounds")) {
        message.textContent = `${notice} Die nächste Suche benötigt den eingerichteten Xeno-Canto-Zugang.`;
        return false;
      }
      return searchAlternative && !pending && !prepareBlocked && !status.candidate?.candidateId;
    }
    rejectProposal.addEventListener("click", async () => {
      if (rejectProposal.hidden || rejectProposal.disabled) return;
      const chosen = candidate;
      let nextReady = false;
      await act("reject", async key => {
        if (showQuickConfirm && !await showQuickConfirm({ title: "Tonvorschlag ablehnen und weitersuchen?",
          message: "Die vorgeschlagene Quelle wird ausgeschlossen. Eine vorhandene Aufnahme bleibt bis zur bestätigten Übernahme erhalten.",
          confirmLabel: "Ablehnen und weitersuchen", danger: true })) return;
        if (!current(key) || !online() || candidate !== chosen) return;
        const revisionBefore = species.revision, base = `/api/shared-project/species/${encodeURIComponent(species.id)}/media-maintenance/`;
        const payload = { sourceScope: species.sourceScope, expectedRevision: revisionBefore, type: "sound", action: "reject-proposed-source",
          candidateId: chosen.candidateId, targetDataHash: chosen.targetDataHash };
        const post = (phase, data) => fetchJson(`${base}${phase}`, { method: "POST", body: JSON.stringify(data) });
        const preview = await post("preview", payload);
        if (!current(key) || !online()) return;
        if (preview.revision !== revisionBefore || !hash(preview.confirmation) || preview.needsBackup?.length !== 0) throw invalid();
        let saved;
        try {
          saved = await post("save", { ...payload, confirmation: preview.confirmation });
          if (saved.applied !== true || saved.speciesId !== species.id || saved.type !== payload.type || saved.action !== payload.action
            || !revision(saved.revision) || saved.revision === revisionBefore) throw invalid();
        } catch (error) {
          if (!inlineModes || !(current(key) && !(error.status >= 400 && error.status < 500))) throw error;
          offerUnconfirmedSoundChange();
          return;
        }
        if (!current(key)) return;
        const notice = "Tonvorschlag abgelehnt. Eine vorhandene Aufnahme bleibt erhalten.";
        show(null);
        if (!inlineModes) {
          state.notice = notice + (saved.refreshRequired ? " Bitte lade den Artbestand erneut." : "");
          await reloadAfterSoundRejection({ state, species, result: saved, beforeReload: closeDialog, loadData });
          return;
        }
        nextReady = await readInlineSoundChange(saved, notice, true);
      }, "Der Tonvorschlag konnte nicht eindeutig abgelehnt werden.");
      if (nextReady && permitted() && online()) void runPreparation("nc-sounds");
    });
    cancel.addEventListener("click", () => abort?.abort());
    stage.addEventListener("click", () => void act("stage", async key => {
      if (!candidate?.candidateId || !online()) return;
      const { candidateId, targetDataHash } = candidate;
      const value = await request("stage", { candidateId, targetDataHash });
      if (!current(key)) return;
      if (!pendingOrder(value) || value.candidateId !== candidateId) throw invalid();
      pending = value; reloadOnClose = true;
      if (!reviewingPortrait()) show(null);
      message.textContent = "Der Vorschlag ist vorgemerkt. Der Abgleich ist jetzt möglich.";
      if (appliesDirectly()) await syncPending(key);
    }, "Der Artvorschlag konnte nicht vorgemerkt werden."));
    async function confirmInlineSync() {
      if (!inlineModes || !inlineSyncReceipt || !permitted()) return false;
      const { value: receipt, keepFields, portraitReview } = inlineSyncReceipt;
      const fresh = state.species?.find(item => item.id === species.id && item.sourceScope === species.sourceScope
        && item.revision === receipt.currentRevision && !item.localPending && !item.localConflict);
      if (!fresh) return false;
      if (portraitReview && receipt.currentRevision === receipt.acceptedRevision && !currentMediaUrl(fresh, "portrait")) return false;
      inlineSyncReceipt = null;
      species = fresh;
      if (portraitReview) {
        selectedFile = null; manualFile.value = ""; fileStatus.textContent = "";
        inlineStatusCandidateId = undefined;
        show(null);
      } else if (!keepFields) { resetManualFields(); inlineStatusCandidateId = undefined; }
      reloadOnClose = false;
      const savedProgress = onSynced(fresh, receipt);
      update();
      return await savedProgress !== false;
    }
    async function syncPending(key) {
      if (!pending?.changeId) return;
      message.textContent = "Der Entwurf und seine Dateien werden abgeglichen …";
      try {
        const value = await request("sync", { changeId: pending.changeId });
        if (!current(key)) return;
        if (!value || value.changeId !== pending.changeId || value.speciesId !== species.id || !revision(value.currentRevision)
          || ![value.confirmedFiles, value.supersededFiles].every(count => Number.isSafeInteger(count) && count >= 0 && count <= 4)) throw invalid();
        const portraitReview = reviewingPortrait();
        pending = null; reloadOnClose = true;
        if (!portraitReview) show(null);
        const files = value.confirmedFiles ? ` ${value.confirmedFiles} ${value.confirmedFiles === 1 ? "Artdatei" : "Artdateien"} bestätigt.` : "";
        const skipped = value.supersededFiles ? ` Inzwischen ersetzt: ${value.supersededFiles} ${value.supersededFiles === 1 ? "Datei" : "Dateien"}.` : "";
        message.textContent = `Entwurf abgeglichen.${files}${skipped} Die interne Freigabe ist ein eigener Schritt.`;
        if (inlineModes) {
          inlineSyncReceipt = { value, keepFields: false, portraitReview };
          await loadData({ reload: true });
          if (!current(key)) return;
          if (!await confirmInlineSync() && current(key)) {
            message.textContent += " Bitte den Bestand erneut laden, bevor du diese Datei noch einmal bearbeitest.";
            onReadbackRequired();
          }
        }
      } catch (error) {
        if (current(key)) {
          reloadOnClose = true;
          try { const status = await requestStatus(); if (current(key)) showStatus(status, true); } catch { /* keep last known request and its error */ }
        }
        throw error;
      }
    }
    sync.addEventListener("click", () => void act("sync", syncPending, "Der Abgleich konnte nicht bestätigt werden. Bitte den Status erneut prüfen."));
    close.addEventListener("click", closeDialog);
    headerClose.addEventListener("click", closeDialog);
    dialog.addEventListener("cancel", event => { event.preventDefault(); if (!close.disabled) closeDialog(); });
    update();
    if (inlineModes) open(inlineModes, { automaticMode: inlineAutomaticMode });
    const followUp = state.sharedSoundFollowUp;
    if (!inlineModes && followUp?.id === species.id && followUp.sourceScope === species.sourceScope
      && followUp.revision === species.revision && followUp.epoch === epoch && permitted() && online()) {
      delete state.sharedSoundFollowUp;
      open(["nc-sounds"], { automaticMode: "nc-sounds" });
    }
    return Object.freeze({
      captureInlineInputs, confirmInlineSync,
      hasPendingReadback() { return Boolean(inlineSyncReceipt); },
      setNavigationBusy(locked, hidden = false) {
        if (!inlineModes || disposed) return;
        navigationBusy = locked;
        dialog.hidden = hidden;
        update();
        if (!locked) tryAutomaticLookup();
      },
      openMedia(mode) { if (!manualSlots[mode] || !permitted()) return false; open(mediaModes(mode)); return true; },
      stateChanged() {
        if (!permitted() && dialog.open) closeDialog();
        else if (!permitted() && inlineModes) { inputsToRestore = null; resetManualFields(); show(null); showRetainedMedia(); }
        update(); maintenance?.stateChanged();
      },
      dispose() { disposed = true; generation++; abort?.abort(); maintenance?.dispose(); trimControl.setActive(false); updateCurrentImage(); show(null); dialog.remove(); },
    });
  }

  global.SpeciesExplorerEnrichment = Object.freeze({ createSpeciesEnrichmentController });
})(globalThis);
