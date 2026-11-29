(function initializeWebsiteAltTexts(global) {
  "use strict";

  const BASE = "/api/website/alt-texts";
  const CONNECTED_MESSAGE = "Erfolgreich mit Squarespace verbunden.";
  const HEADER_LOGO_SOURCE = "https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210/c043db90-3a2c-478c-a2ff-3d7cdbf6c14d/FN+Wildlife+%26+Travel+Logo+glow.jpg";
  const STATUS_LABELS = Object.freeze({ unknown: "Noch nicht erfasst", missing: "Text fehlt", unreviewed: "Vorhanden · ungeprüft",
    draft: "Entwurf", approved: "Freigegeben · Übernahme offen", verified: "Öffentlich bestätigt",
    changed: "Geändert · erneut prüfen", removed: "Nicht mehr gefunden" });
  const CONTEXT_LABELS = Object.freeze({ header: "Kopfbereich", footer: "Fußbereich", content: "Seiteninhalt" });
  const TRANSFER_RESULT_LABELS = Object.freeze({ verified: "Öffentlich bestätigt", error: "Fehlgeschlagen", failed: "Fehlgeschlagen",
    unsupported: "Noch nicht unterstützt", pending: "Übernahme läuft",
    "verification-pending": "Öffentliche Bestätigung offen", conflict: "Übernahme nicht bestätigt", stopped: "Nicht abgeschlossen" });
  const TRANSFER_PHASE_LABELS = Object.freeze({ connecting: "Squarespace-Verbindung wird hergestellt.",
    "login-required": "Die Übernahme wartet auf deine Anmeldung.", transferring: "Freigegebene Texte werden in Squarespace übernommen.",
    verifying: "Öffentliche Ausgabe wird geprüft." });
  const readableCoverage = (notes) => (notes || []).map((note) => String(note)
    .replace(/ \(Daten-SHA256 [a-f0-9]{64}\)/g, "")).join(" ");

  function safeImageUrl(value) {
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase();
      if (url.protocol !== "https:" || url.username || url.password || url.port) return "";
      const allowed = host === "www.fnwildlifetravel.de" || host === "images.squarespace-cdn.com"
        || host === "static1.squarespace.com" || host === "static.squarespace.com" || host === "images.squarespace.com"
        || host === "felixkfm90.github.io" && url.pathname.startsWith("/iucn-species-data/");
      return allowed ? url.href : "";
    } catch { return ""; }
  }

  function safePageUrl(value) {
    try {
      const url = new URL(value);
      return url.origin === "https://www.fnwildlifetravel.de" && !url.username && !url.password && !url.search
        && !url.hash ? url.href : "";
    } catch { return ""; }
  }

  function initialEdit(image) {
    const hasDraft = image.status === "draft" || Boolean(image.draftSavedAt || image.draftUpdatedAt) || Boolean(image.draftText);
    const suggested = !hasDraft && !image.approval && image.suggestedDecorative === true;
    return { text: suggested ? "" : String(hasDraft ? image.draftText ?? "" : image.approval?.text ?? image.alt ?? ""),
      decorative: hasDraft ? image.draftDecorative === true : image.approval ? image.approval.decorative === true : suggested,
      nonDecorativeText: suggested ? String(image.alt ?? "") : "",
      observationHash: image.observationHash || "" };
  }

  function visibleImageText(image, value) {
    const text = String(value ?? "");
    if (image.context === "header" && image.kind === "image" && text === "FN Wildlife &amp; Travel") {
      try {
        const url = new URL(safeImageUrl(image.src));
        if (`${url.origin}${url.pathname}` === HEADER_LOGO_SOURCE) return "FN Wildlife & Travel";
      } catch { /* An unknown source retains its literal text. */ }
    }
    return text;
  }
  const visibleEditText = (image, edit) => edit.displayText ?? visibleImageText(image, edit.text);
  function textLengthState(image, value) {
    const constraint = image.textConstraint;
    if (constraint?.reason !== "coupled-gallery-public-alt-limit" || !Number.isSafeInteger(constraint.maxLength)
        || constraint.maxLength < 1 || constraint.maxLength > 2000) return null;
    const length = String(value ?? "").length, limit = constraint.maxLength, excess = Math.max(0, length - limit);
    return { length, limit, excess, message: `${length}/${limit} Zeichen${excess
      ? ` · ${excess} Zeichen zu viel. Squarespace kürzt den öffentlichen Alternativtext. Bitte den Text vor der Freigabe bewusst kürzen; Entwurf speichern bleibt möglich.`
      : " · Grenze für den öffentlichen Alternativtext."}` };
  }
  const unsavedMessage = (image, edit) => textLengthState(image, edit.text)?.excess
    ? "Ungespeicherte Änderung · Bitte vor der Freigabe bewusst kürzen; „Entwurf speichern“ erhält den vollständigen Text."
    : "Ungespeicherte Änderung · „Text freigeben“ speichert sie mit.";
  const reviewedDraftNote = (image, edit = initialEdit(image)) => Boolean(image.approval && ["approved", "verified"].includes(image.status)
    && edit.observationHash === image.observationHash && edit.text === image.approval.text && edit.decorative === image.approval.decorative);
  const applicableDraftNote = (image) => Boolean(image.draftNote && image.context === "content" && image.kind === "image");
  const activeDraftNote = (image, edit) => applicableDraftNote(image) && !reviewedDraftNote(image, edit);
  const visibleDraftNote = (value) => String(value || "")
    .replaceAll("Bezeichnung vor Übernahme mit Felix prüfen.", "Bezeichnung muss vor Übernahme geprüft werden.")
    .replaceAll("Bezeichnung vor Übernahme abstimmen.", "Bezeichnung muss vor Übernahme geprüft werden.");
  const renderOpenDraftNote = (image, edit, escape) => activeDraftNote(image, edit)
    ? `<p class="website-alt-warning"><strong>Prüfhinweis zum Entwurf:</strong> ${escape(visibleDraftNote(image.draftNote))}</p>` : "";

  function ambiguousImage(image) {
    return (image.altVariants?.length || 0) > 1 || (image.captionVariants || []).filter((value) => value.trim()).length > 1;
  }

  function existingTextUsable(image, decorative) {
    const text = String(image.alt ?? ""), trimmed = text.trim();
    if (!text) return decorative === true && (image.altPresent === true || image.kind === "background");
    let filename = "";
    try { filename = decodeURIComponent(new URL(image.src).pathname.split("/").at(-1) || ""); } catch { return false; }
    return Boolean(trimmed && trimmed !== filename && !/\.(?:jpe?g|png|webp|gif|avif|heic|tiff?|svg)(?:\s|$)/i.test(trimmed));
  }

  function isAutomaticImage(image) {
    try {
      const url = new URL(safeImageUrl(image.src));
      return url.hostname === "felixkfm90.github.io"
        && /^\/iucn-species-data\/(?:species-assets\/[^/]+\/(?:map\.jpg|portrait\.webp|spectrogram\.webp)|graphics\/(?:catagory\/Alternativ|trend)\/[^/]+\.png)$/.test(url.pathname);
    } catch { return false; }
  }

  function renderAltImageCard(image, { escapeHtml, edit = initialEdit(image), busy = false, loaded = false, transferResult, detailOpen = false, actionsOpen = false,
    suggestionAvailable = false, unsaved = false, keepExistingAllowed = true } = {}) {
    const e = (value) => escapeHtml(String(value ?? "")), src = safeImageUrl(image.previewSrc || image.src);
    const staleEdit = edit.observationHash !== (image.observationHash || "");
    const automatic = isAutomaticImage(image);
    const automaticallyVerified = image.status === "verified" && image.verification?.method === "public-html" && image.verification.automatic === true;
    const ambiguous = ambiguousImage(image);
    const unavailable = image.status === "removed" || image.pageUnavailable === true;
    const existingUsable = existingTextUsable(image, edit.decorative);
    const lengthState = textLengthState(image, edit.text);
    const canApprove = src && loaded && !busy && !unavailable && !staleEdit && !ambiguous
      && !lengthState?.excess && (edit.text.trim() || edit.decorative);
    const verified = image.status === "verified", coupledText = image.textCoupled && image.alt === image.caption;
    return `<article class="website-alt-card" data-alt-image-key="${e(image.key)}">
      <div class="website-alt-image">${src ? `<a href="${e(safeImageUrl(image.src) || src)}" target="_blank" rel="noopener noreferrer" aria-label="Bild in größerer Ansicht öffnen">
        <img src="${e(src)}" alt="Bildvorschau zur Textprüfung" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-alt-preview="${e(image.key)}"></a>`
      : "<p>Keine sichere Bildadresse vorhanden.</p>"}</div>
      <div class="website-alt-editor"><p><strong class="website-alt-badge" data-status="${e(image.status)}">${e(automaticallyVerified ? "Automatisch öffentlich geprüft" : STATUS_LABELS[image.status] || STATUS_LABELS.unknown)}</strong>
        <span>${e(CONTEXT_LABELS[image.context] || "Bild")} · ${image.kind === "background" ? "Hintergrundbild" : "Bild"}</span></p>
        <dl><dt>${coupledText ? "Bildunterschrift und Alternativtext" : "Alternativtext auf der Website"}</dt><dd>${e(visibleImageText(image, image.alt)) || "Kein Text vorhanden"}</dd>
          ${coupledText ? "" : `<dt>Sichtbare Bildunterschrift</dt><dd>${e(visibleImageText(image, image.caption)) || "Keine erfasst"}</dd>`}</dl>
        ${ambiguous ? "<p class=\"website-alt-warning\">Diese Bildquelle hat mehrere unterschiedliche Alternativtexte oder Bildunterschriften. Die Verwendungen müssen zuerst eindeutig zugeordnet werden.</p>" : ""}
        <div data-alt-note="${e(image.key)}">${renderOpenDraftNote(image, edit, e)}</div>
        ${transferResult && transferResult.status !== "verified" ? `<p class="website-alt-warning"><strong>Letzte Übernahme:</strong> ${e(TRANSFER_RESULT_LABELS[transferResult.status] || "Nicht bestätigt")}${transferResult.error ? ` · ${e(transferResult.error)}` : ""}</p>` : ""}
        ${staleEdit ? "<p class=\"website-alt-warning\">Die Bildgrundlage hat sich geändert. Dein ungespeicherter Text bleibt erhalten; bitte erneut prüfen und zunächst als Entwurf speichern.</p>" : ""}
        <p class="website-alt-warning" data-alt-unsaved="${e(image.key)}"${unsaved ? "" : " hidden"}>${e(unsavedMessage(image, edit))}</p>
        ${verified ? `<details class="website-alt-details" data-alt-detail="${e(image.key)}"${detailOpen || staleEdit || unsaved ? " open" : ""}><summary>Text bearbeiten</summary>` : ""}
        <label>Textentwurf<textarea rows="3" maxlength="2000" lang="de" spellcheck="true" data-alt-text="${e(image.key)}"${busy || unavailable ? " disabled" : ""}>${e(visibleEditText(image, edit))}</textarea></label>
        ${lengthState ? `<p class="${lengthState.excess ? "website-alt-warning" : "website-alt-note"}" role="status" aria-live="polite" data-alt-length="${e(image.key)}">${e(lengthState.message)}</p>` : ""}
        ${image.textCoupled ? "<p class=\"website-alt-note website-alt-coupled\">Bildunterschrift und Alternativtext · kurze Beschriftung ohne abschließenden Punkt.</p>" : ""}
        <label class="website-alt-checkbox"><input type="checkbox" data-alt-decorative="${e(image.key)}"${edit.decorative ? " checked" : ""}${busy || unavailable ? " disabled" : ""}>Bewusst dekorativ · ohne Alternativtext</label>
        <p class="website-alt-preview-note" data-alt-preview-note="${e(image.key)}"${loaded ? " hidden" : ""}>${loaded ? "" : "Freigabe erst nach geladener Bildvorschau."}</p>
        <div class="website-alt-actions">
          <button type="button" data-alt-action="approve" data-alt-key="${e(image.key)}" title="Speichert den aktuellen Text und gibt ihn zur Übernahme frei."${canApprove ? "" : " disabled"}>Text freigeben</button>
          <button type="button" data-alt-action="keep-existing" data-alt-key="${e(image.key)}" title="Behält den erfassten Website-Text und prüft ihn frisch öffentlich. Ändert keine Squarespace-Felder."${keepExistingAllowed && src && loaded && !busy && !unavailable && !staleEdit && !ambiguous && existingUsable ? "" : " disabled"}>Vorhandenen Text beibehalten</button>
          ${suggestionAvailable && image.context === "content" && image.kind === "image" && !automatic
    ? `<button type="button" data-alt-action="suggest" data-alt-key="${e(image.key)}"${busy || unavailable || staleEdit || ambiguous || !src || !loaded || edit.decorative ? " disabled" : ""}>Lokalen Textvorschlag erstellen</button>` : ""}
        </div>
        <p class="website-alt-note" data-alt-existing-note="${e(image.key)}"${existingUsable ? " hidden" : ""}>Dateinamen und fehlende Bildtexte bleiben offen. Ein leerer Website-Text braucht eine bewusste dekorative Einordnung und eine passende öffentliche Ausgabe.</p>
        <details class="website-alt-details website-alt-secondary" data-alt-detail="${e(`${image.key}:actions`)}"${actionsOpen ? " open" : ""}><summary>Weitere Aktionen und Hinweise</summary>
        <div class="website-alt-actions">
          <button type="button" data-alt-action="draft" data-alt-key="${e(image.key)}"${busy || unavailable ? " disabled" : ""}>Entwurf speichern</button>
          <button type="button" data-alt-action="verify" data-alt-key="${e(image.key)}" title="Liest die veröffentlichte Seite frisch und vergleicht sie mit deiner Freigabe. Überträgt keine Texte."${busy || unavailable || !image.approval?.revision ? " disabled" : ""}>Öffentliche Ausgabe prüfen</button>
          <button type="button" data-alt-action="reset" data-alt-key="${e(image.key)}"${busy ? " disabled" : ""}>Eingabe zurücksetzen</button>
        </div>
        ${automatic ? "<p class=\"website-alt-note\">Bild und Text werden automatisch von der Website erzeugt. Korrekturen erfolgen an der Website-Funktion.</p>" : ""}
        ${applicableDraftNote(image) ? `<p class="website-alt-note" data-alt-note-history="${e(image.key)}"${reviewedDraftNote(image, edit) ? "" : " hidden"}><strong>Früherer Prüfhinweis · durch Freigabe erledigt:</strong> ${e(visibleDraftNote(image.draftNote))}</p>` : ""}
        ${image.approval ? `<p class="website-alt-note">${image.approval.method === "website-standard" ? "Website-Standard" : "Freigegebener Text"}: ${e(visibleImageText(image, image.approval.text)) || "bewusst leer (dekorativ)"}<br>${image.status === "verified" ? "Die öffentliche Ausgabe ist bestätigt." : textLengthState(image, image.approval.text)?.excess ? "Der freigegebene Text ist für den öffentlichen Alternativtext zu lang. Bitte bewusst kürzen und erneut freigeben." : automatic ? "Die automatische öffentliche Ausgabe ist noch zu prüfen." : "Der freigegebene Text kann in Squarespace übernommen werden; die Eintragung ist noch nicht bestätigt."}</p>` : ""}
        </details>${verified ? "</details>" : ""}
      </div></article>`;
  }

  function createWebsiteAltTextsController({ dialog, openButton, fetchJson, escapeHtml, createDialogController,
    confirmAction, openImageSuggestion, reviewLanguage, getLanguageBinding = () => "", sharedTextsController, draftAdoption, canEdit = () => true, setTimeoutImpl = global.setTimeout?.bind(global), clearTimeoutImpl = global.clearTimeout?.bind(global),
    discoveryIntervalMs = 5 * 60 * 1000, pollIntervalMs = 1500, requestTimeoutMs = 15000, now = Date.now } = {}) {
    if (!dialog || typeof fetchJson !== "function" || typeof escapeHtml !== "function" || typeof createDialogController !== "function") {
      throw new TypeError("Dialog, Explorer-API und Anzeigehelfer sind für die Website-Bildtexte erforderlich.");
    }
    dialog.classList?.add("website-alt-dialog");
    dialog.setAttribute?.("aria-labelledby", "website-alt-title");
    dialog.innerHTML = `<div class="website-alt-shell"><header class="website-alt-header"><div><h2 id="website-alt-title">Website · Bildtexte</h2>
      <p class="website-alt-note" data-alt-counts></p></div>
      <button class="edit-close" type="button" data-alt-action="close" aria-label="Bildtextübersicht schließen">×</button></header>
      <div class="website-alt-overview"><p class="edit-message" role="status" aria-live="polite" data-alt-message></p>
      <details class="website-alt-details website-alt-management"><summary>Hilfe und Seitenbestand</summary>
      <p>Bild und Text prüfen. <strong>Text freigeben</strong> speichert den aktuellen Text und gibt ihn frei. Danach übernimmt <strong>In Squarespace übernehmen</strong> die freigegebenen Texte der ausgewählten Seite.</p>
      <p>Nur zwischenspeichern: <strong>Weitere Aktionen und Hinweise → Entwurf speichern</strong>.</p>
      <p>Bei Bedarf öffnet sich Squarespace für deine Anmeldung. Danach geht es automatisch weiter; das Fenster wird wieder ausgeblendet.</p>
      <p>„Öffentliche Ausgabe prüfen“ vergleicht die Website mit deiner Freigabe. Der Button überträgt keine Texte.</p>
      <div class="website-alt-toolbar"><button type="button" data-alt-action="discover">Seitenbestand aktualisieren</button>
        <button type="button" data-alt-action="scan">Öffentliche Website erfassen</button>
        <button type="button" data-alt-action="refresh">Gespeicherten Stand laden</button>
        ${draftAdoption ? '<button type="button" data-alt-action="adopt-drafts">Gespeicherte Entwürfe gemeinsam übernehmen</button>' : ''}
        <button type="button" data-alt-action="discard">Ungespeicherte Eingaben verwerfen</button></div>
      <p data-alt-summary></p><p class="website-alt-note" data-alt-coverage></p>
      <p class="website-alt-note">Vorschauen kommen von der Website. Lokal bleiben Texte und Prüfstände, keine Fotokopien. Die Zahl leerer Website-Texte enthält auch dekorative Bilder.</p></details>
      <p class="website-alt-warning" role="status" aria-live="polite" data-alt-scan-status></p>
      <p class="website-alt-note" role="status" aria-live="polite" data-alt-connection></p>
      <details class="website-alt-details website-alt-transfer" data-alt-transfer-details><summary aria-live="polite" data-alt-transfer-summary></summary>
      <p class="website-alt-note" data-alt-transfer></p></details></div>
      <div class="website-alt-workspace"><nav class="website-alt-pages" aria-label="Websiteseiten"><label>Seite suchen<input type="search" data-alt-search></label>
        <label>Anzeige<select data-alt-filter><option value="all">Alle Seiten</option><option value="open">Offene Arbeit</option>
          <option value="draft">Entwürfe zur Abnahme</option><option value="notes">Mit Prüfhinweisen</option>
          <option value="approved">Freigegeben · Übernahme offen</option><option value="verified">Öffentlich bestätigt</option></select></label>
        <div data-alt-pages></div></nav><section class="website-alt-page" data-alt-page aria-label="Bilder der ausgewählten Seite"></section></div></div>`;
    const node = (selector) => dialog.querySelector(selector);
    const nodes = { message: node("[data-alt-message]"), summary: node("[data-alt-summary]"), coverage: node("[data-alt-coverage]"),
      pages: node("[data-alt-pages]"), page: node("[data-alt-page]"), search: node("[data-alt-search]"), filter: node("[data-alt-filter]"),
      connection: node("[data-alt-connection]"), transfer: node("[data-alt-transfer]"), counts: node("[data-alt-counts]"),
      scanStatus: node("[data-alt-scan-status]"), transferDetails: node("[data-alt-transfer-details]"), transferSummary: node("[data-alt-transfer-summary]") };
    const edits = new Map(), loadedSources = new Map(), activeRequests = new Set();
    const openDetails = new Set();
    const languageChecks = new Map(); let languageRender = 0, languageBindingKey;
    let snapshot = null, selectedPageUrl = "", search = "", filter = "all", generation = 0, readEpoch = 0, selection = 0, pageListView = "", renderedPageUrl = "";
    let busy = false, stopped = false, discoveryTimer = null, pollTimer = null, pendingRead = null, transferConfirming = false, suggestionOpening = false, sharedOpening = false, messageSource = "";
    let adoptionRequest = null;
    const editKey = (url, key) => JSON.stringify([url, key]);
    const currentPage = () => snapshot?.pages?.find((page) => page.url === selectedPageUrl);
    const currentImage = (key) => currentPage()?.images?.find((image) => image.key === key);
    const sharedOpen = () => sharedOpening || sharedTextsController?.getState().open === true;
    const alive = (ticket) => !stopped && ticket === generation && controller.isOpen();
    const e = (value) => escapeHtml(String(value ?? ""));

    function clearLanguageChecks() {
      languageRender++; languageBindingKey = undefined;
      for (const check of languageChecks.values()) check.dispose();
      languageChecks.clear();
    }
    function bindLanguageChecks() {
      const create = global.SpeciesExplorerLanguageCheck?.createInlineLanguageCheck;
      if (typeof create !== "function" || typeof reviewLanguage !== "function" || !currentPage()) return;
      const pageUrl = selectedPageUrl, renderId = languageRender, ticket = generation, selected = selection;
      let languageBinding; try { languageBinding = getLanguageBinding(); } catch { return; }
      if (typeof languageBinding !== "string") return;
      languageBindingKey = languageBinding;
      for (const textarea of nodes.page.querySelectorAll("[data-alt-text]")) {
        const key = textarea.dataset.altText, image = currentImage(key);
        if (!image || !image.observationHash || image.context !== "content" || image.kind !== "image" || isAutomaticImage(image)) continue;
        const revision = snapshot.revision, observationHash = image.observationHash, source = image.src;
        const isCurrent = ({ text } = {}) => {
          const current = currentImage(key), edit = current && (edits.get(editKey(pageUrl, key)) || initialEdit(current));
          let sameBinding = false; try { sameBinding = getLanguageBinding() === languageBinding; } catch { return false; }
          return renderId === languageRender && alive(ticket) && selected === selection && selectedPageUrl === pageUrl
            && sameBinding && canEdit() && !sharedOpen() && !busy && !transferConfirming && !transferRunning() && !snapshot?.scan?.running
            && snapshot.revision === revision && current?.observationHash === observationHash && current.src === source
            && current.status !== "removed" && !ambiguousImage(current) && !edit.decorative
            && !textarea.disabled && !textarea.readOnly && textarea.isConnected !== false && textarea.value === text && visibleEditText(current, edit) === text;
        };
        const check = create({ textarea, isCurrent,
          async review(text, { signal } = {}) {
            if (!isCurrent({ text })) throw Object.assign(new Error("Die Textgrundlage wurde geändert."), { name: "AbortError" });
            const result = await reviewLanguage(text, { signal, context: "caption" });
            if (!isCurrent({ text })) throw Object.assign(new Error("Die Textgrundlage wurde geändert."), { name: "AbortError" });
            return result;
          },
          onApply({ text, nextText }) {
            return isCurrent({ text }) && typeof nextText === "string" && nextText.length <= 2000
              && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(nextText);
          } });
        languageChecks.set(key, check);
      }
    }
    function languageBindingChanged() {
      if (stopped) return;
      let nextBinding; try { nextBinding = getLanguageBinding(); } catch { /* A lost personal binding still clears old hints. */ }
      if (typeof nextBinding === "string" && nextBinding === languageBindingKey) return;
      const focused = global.document?.activeElement, key = focused?.dataset?.altText;
      const selection = key ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null;
      const scroll = key ? [focused.scrollTop, focused.scrollLeft] : null;
      clearLanguageChecks();
      if (controller.isOpen()) bindLanguageChecks();
      if (key && canEdit() && !focused.disabled && !focused.readOnly
          && [...nodes.page.querySelectorAll("[data-alt-text]")].includes(focused)) {
        focused.focus?.({ preventScroll: true });
        if (selection?.slice(0, 2).every(Number.isInteger)) focused.setSelectionRange?.(...selection);
        if (scroll) { focused.scrollTop = scroll[0]; focused.scrollLeft = scroll[1]; }
      }
    }

    function message(text, type = "info", source = "") {
      messageSource = source;
      nodes.message.textContent = text;
      nodes.message.className = `edit-message ${type}`;
      nodes.message.hidden = !text;
    }

    function hasEdits() { return edits.size > 0; }
    function firstUnsaved() {
      let first = null;
      for (const identity of edits.keys()) {
        const [pageUrl, key] = JSON.parse(identity), page = snapshot?.pages.find((entry) => entry.url === pageUrl);
        const index = page?.images?.findIndex((image) => image.key === key) ?? -1;
        const change = { identity, pageUrl, key, page, index };
        if (pageUrl === selectedPageUrl) return change;
        first ||= change;
      }
      return first;
    }
    const renderNextStep = (step) => `${e(step.text)}${hasEdits() ? ' <button type="button" data-alt-action="show-unsaved">Offene Eingabe anzeigen</button>' : ""}`;
    const transferRunning = () => snapshot?.transfer?.running === true;
    const approvedCount = (page = currentPage()) => (page?.images || []).filter((image) => image.status === "approved" && image.approval?.revision).length;
    function overlongApproval(page) {
      for (const [index, image] of (page?.images || []).entries()) {
        const length = image.status === "approved" && image.approval?.revision && textLengthState(image, image.approval.text);
        if (length?.excess) return { index, length };
      }
      return null;
    }
    const approvalLengthMessage = (entry) => `Bild ${entry.index + 1}: Der freigegebene Text hat ${entry.length.length}/${entry.length.limit} Zeichen (${entry.length.excess} Zeichen zu viel). Bitte den Text bewusst kürzen und erneut freigeben. Bis dahin bleibt die Übernahme der gesamten Seite gesperrt; Squarespace würde den öffentlichen Alternativtext kürzen.`;
    function canTransferPage() {
      const page = currentPage();
      return canEdit() && !sharedOpen() && snapshot?.transfer?.available === true && !busy && !transferRunning()
        && !snapshot.scan?.running && !hasEdits() && page?.inventoryStatus === "current" && !page.error && !page.redirectUrl && approvedCount(page) > 0 && !overlongApproval(page);
    }
    function closeSession() {
      clearLanguageChecks();
      adoptionRequest?.abort();
      generation += 1; readEpoch += 1; busy = false; pendingRead = null; transferConfirming = false;
      for (const cancel of activeRequests) cancel();
      clearTimeoutImpl?.(discoveryTimer); clearTimeoutImpl?.(pollTimer);
      discoveryTimer = null; pollTimer = null;
      openButton?.focus?.();
    }
    const controller = createDialogController({ dialog, beforeClose() {
      if (sharedOpening || sharedTextsController?.getState().open && !sharedTextsController.close()) { message("Bitte zuerst den gemeinsamen Bildtextabgleich abschließen.", "warning"); return false; }
      if (transferRunning() || transferConfirming) { message("Bitte die laufende Bestätigung oder Squarespace-Übernahme abwarten.", "warning"); return false; }
      if (busy) { message("Bitte die laufende Anfrage abwarten."); return false; }
      if (hasEdits()) { message("Es gibt ungespeicherte Texte. Bitte speichern, zurücksetzen oder bewusst verwerfen.", "warning"); return false; }
      return true;
    }, afterClose() { if (!controller.isOpen()) closeSession(); } });

    function bindSnapshot(result) {
      if (!result || typeof result.revision !== "string" || !Array.isArray(result.pages)) throw new Error("Ungültiger Bildtextstand.");
      snapshot = result;
      for (const [identity, edit] of edits) {
        const [url, key] = JSON.parse(identity), image = snapshot.pages.find((page) => page.url === url)?.images?.find((entry) => entry.key === key);
        if (!image) continue;
        const baseline = initialEdit(image);
        if (edit.text === baseline.text && edit.decorative === baseline.decorative && edit.observationHash === baseline.observationHash
            && visibleEditText(image, edit) === visibleEditText(image, baseline)) edits.delete(identity);
      }
      if (!snapshot.pages.some((page) => page.url === selectedPageUrl)) { selectedPageUrl = snapshot.pages[0]?.url || ""; selection += 1; }
      render(); schedulePoll();
    }

    function pageMatches(page) {
      if (search && !`${page.title} ${page.url}`.toLocaleLowerCase("de-DE").includes(search)) return false;
      if (page.redirectUrl) return filter === "all" || filter === "open" && (!safePageUrl(page.redirectUrl) || !page.checkedAt || Boolean(page.error));
      const images = page.images || [];
      return filter === "all" || filter === "approved" && images.some((image) => image.status === "approved")
        || filter === "draft" && images.some((image) => image.status === "draft")
        || filter === "notes" && images.some((image) => activeDraftNote(image, edits.get(editKey(page.url, image.key)) || initialEdit(image)))
        || filter === "verified" && !page.unsupportedImageCount && !page.error && images.some((image) => image.status === "verified")
          && images.every((image) => image.status === "verified" || image.status === "removed")
        || filter === "open" && (!page.checkedAt || page.error || page.unsupportedImageCount > 0 || !images.length
          || images.some((image) => image.status !== "verified" && image.status !== "removed"));
    }

    function pageNextStep(page) {
      const images = (page.images || []).filter((image) => image.status !== "removed");
      const complete = images.length > 0 && !page.error && page.checkedAt && !page.unsupportedImageCount
        && images.every((image) => image.status === "verified");
      const approved = approvedCount(page);
      if (hasEdits()) {
        const change = firstUnsaved(), location = change?.index >= 0 ? `bei Bild ${change.index + 1}${change.pageUrl === page.url ? "" : ` auf „${change.page.title || change.page.url}“`}`
          : "auf einer nicht mehr erfassten Seite";
        const image = change?.page?.images?.[change.index], edit = image && edits.get(change.identity), length = image && edit && textLengthState(image, edit.text);
        if (length?.excess) return { text: `Ungespeicherte Eingabe ${location}: ${length.message}`, complete: false };
        return { text: `Ungespeicherte Eingabe ${location}. Text freigeben speichert die Änderung mit; alternativ zurücksetzen.`, complete: false };
      }
      if (transferRunning()) return { text: "Übernahme läuft. Bitte das Ergebnis abwarten.", complete: false };
      const overlong = overlongApproval(page);
      if (overlong) return { text: approvalLengthMessage(overlong), complete: false };
      if (complete) return { text: images.length === 1 ? "1 Bild öffentlich bestätigt." : `Alle ${images.length} Bilder öffentlich bestätigt.`, complete: true };
      return { text: approved > 0 ? `${approved} Bildtext${approved === 1 ? "" : "e"} freigegeben. Jetzt in Squarespace übernehmen.`
        : page.redirectUrl || page.error ? "" : "Bildtexte prüfen und freigeben.", complete: false };
    }

    function render() {
      clearLanguageChecks();
      const pages = snapshot?.pages || [], summary = snapshot?.summary || {};
      const nextListView = JSON.stringify([search, filter]);
      const listScrollTop = nextListView === pageListView ? nodes.pages.scrollTop || 0 : 0;
      const samePageView = selectedPageUrl === renderedPageUrl;
      const pageScrollTop = samePageView ? nodes.page.scrollTop || 0 : 0;
      const contentPages = summary.pages ?? pages.filter((page) => !page.redirectUrl).length;
      const redirects = summary.redirects ?? pages.filter((page) => page.redirectUrl).length;
      const focused = samePageView ? global.document?.activeElement : null, focusKey = focused?.dataset?.altText;
      const focusSelection = focusKey ? [focused.selectionStart, focused.selectionEnd] : null;
      nodes.summary.textContent = snapshot ? `${contentPages} Inhaltsseite${contentPages === 1 ? "" : "n"} · ${redirects} Weiterleitung${redirects === 1 ? "" : "en"} · ${summary.images ?? pages.reduce((sum, page) => sum + (page.images?.length || 0), 0)} erfasste Bildverwendungen · ${summary.publicMissing ?? summary.missing ?? 0} leere oder dateinamenartige Website-Texte (einschließlich dekorativer Bilder) · ${summary.draft || 0} Entwürfe zur Abnahme · ${summary.approved || 0} Freigaben zur Übernahme offen · ${summary.verified || 0} öffentlich bestätigt`
        : "Noch kein gespeicherter Bildtextstand geladen.";
      nodes.counts.textContent = snapshot ? `${contentPages} ${contentPages === 1 ? "Seite" : "Seiten"} · ${summary.draft || 0} ${summary.draft === 1 ? "Entwurf" : "Entwürfe"} · ${summary.approved || 0} zur Übernahme · ${summary.verified || 0} bestätigt`
        : "Bildtexte laden …";
      const scan = snapshot?.scan;
      for (const button of dialog.querySelectorAll("[data-alt-action]")) {
        if (["scan", "discover"].includes(button.dataset.altAction)) button.disabled = busy || transferConfirming || transferRunning() || scan?.running === true;
        else if (["refresh", "discard"].includes(button.dataset.altAction)) button.disabled = busy || transferConfirming;
        else if (button.dataset.altAction === "adopt-drafts") button.disabled = !canAdoptDrafts();
      }
      const transfer = snapshot?.transfer || {};
      const resultList = Array.isArray(transfer.results) ? transfer.results : [];
      const transferPage = pages.find((page) => page.url === transfer.pageUrl);
      const connected = transfer.available === true && transfer.connected === true;
      const transferPhase = transferRunning() && transfer.status === "running" ? transfer.phase : "";
      const waitingForLogin = !connected && transferPhase === "login-required";
      if (connected && messageSource === "connect-transfer") message("");
      nodes.connection.className = waitingForLogin ? "website-alt-warning" : connected ? "website-alt-connection" : "website-alt-note";
      nodes.connection.textContent = !snapshot ? "Squarespace-Verbindung wird geprüft." : waitingForLogin
        ? "Die Übernahme wartet auf deine Anmeldung im eigenen Squarespace-Fenster. Nach der Anmeldung geht es automatisch weiter." : connected
        ? `${CONNECTED_MESSAGE}${transfer.windowHidden === true ? " Das Anmeldefenster ist ausgeblendet. Du kannst im Explorer weiterarbeiten." : ""}`
        : transfer.available ? `Squarespace noch nicht verbunden.${transfer.windowOpen ? " Melde dich im eigenen Squarespace-Fenster an." : " Die Übernahme stellt die Verbindung bei Bedarf selbst her."}`
          : "Die Squarespace-Übernahme steht in dieser Ansicht nicht zur Verfügung. Öffne den Arten-Explorer als Desktopprogramm.";
      nodes.transfer.hidden = !resultList.length && !transfer.pageUrl && transfer.status !== "running";
      nodes.transfer.className = ["partial", "failed", "cancelled"].includes(transfer.status) || resultList.some((result) => !["verified", "pending"].includes(result.status)) ? "website-alt-warning" : "website-alt-note";
      nodes.transfer.textContent = [TRANSFER_PHASE_LABELS[transferPhase] || "", !nodes.transfer.hidden && typeof transfer.message === "string" && transfer.message.trim() !== CONNECTED_MESSAGE ? transfer.message : "",
      resultList.length ? `Letzte Übernahme${transferPage ? ` · ${transferPage.title || transferPage.url}` : ""}: ${resultList.map((result, index) => {
        const number = transferPage?.images?.findIndex((image) => image.key === result.imageKey);
        return `Bild ${number >= 0 ? number + 1 : index + 1}: ${TRANSFER_RESULT_LABELS[result.status] || "Nicht bestätigt"}${result.error ? ` · ${String(result.error)}` : ""}`;
      }).join("; ")}` : ""].filter(Boolean).join(" ");
      nodes.transferDetails.hidden = nodes.transfer.hidden;
      const failedResult = resultList.find((result) => !["verified", "pending"].includes(result.status));
      const verifiedResults = resultList.filter((result) => result.status === "verified").length;
      const shortText = (value, length = 160) => { const text = String(value || ""); return text.length > length ? `${text.slice(0, length - 1)}…` : text; };
      nodes.transferSummary.className = nodes.transfer.className;
      nodes.transferSummary.textContent = [TRANSFER_PHASE_LABELS[transferPhase] || "",
        resultList.length ? `${verifiedResults}/${resultList.length} Bildtext${resultList.length === 1 ? "" : "e"} öffentlich bestätigt` : !transferRunning() ? shortText(transfer.message) : "",
        failedResult ? shortText(failedResult.error || TRANSFER_RESULT_LABELS[failedResult.status] || "Ergebnis offen") : "",
        transferPage ? shortText(transferPage.title || transferPage.url, 90) : ""].filter(Boolean).join(" · ");
      const scanErrors = Array.isArray(scan?.errors) ? scan.errors : [];
      const scanFailure = scan?.error ? `Erfassung fehlgeschlagen: ${String(scan.error)}` : "";
      const partialFailure = scanErrors.length ? `${scanErrors.length} Teilfehler bei der Erfassung.${scanErrors[0]?.url ? ` Erste betroffene Adresse: ${String(scanErrors[0].url)}` : ""}` : "";
      nodes.coverage.className = scanFailure || partialFailure ? "website-alt-warning" : "website-alt-note";
      nodes.coverage.textContent = [scan?.running ? "Öffentliche Erfassung läuft." : "", scanFailure, partialFailure,
        readableCoverage(scan?.coverageNotes) || "Die öffentliche HTML-Erfassung ersetzt keine Prüfung unzugänglicher oder erst dynamisch geladener Bilder."].filter(Boolean).join(" ");
      nodes.scanStatus.hidden = !scan?.running && !scanFailure && !partialFailure;
      nodes.scanStatus.textContent = [scan?.running ? "Website wird erfasst." : "", scanFailure, partialFailure].filter(Boolean).join(" ");
      nodes.pages.innerHTML = pages.filter(pageMatches).map((page) => {
        const images = page.images || [], verified = images.filter((image) => image.status === "verified").length;
        const label = page.redirectUrl ? `Weiterleitung${!safePageUrl(page.redirectUrl) ? " · Ziel ungeklärt" : ""}`
          : `${images.length} Bildverwendungen · ${images.filter((image) => image.status === "draft").length} Entwürfe · ${verified} öffentlich bestätigt`;
        return `<button type="button" data-alt-page-url="${e(page.url)}" class="website-alt-page-choice${page.url === selectedPageUrl ? " selected" : ""}" aria-current="${page.url === selectedPageUrl ? "page" : "false"}">
          <strong>${e(page.title || page.url)}</strong><small>${e(label)}${!page.checkedAt ? " · noch nicht erfasst" : ""}${page.error ? " · Prüfung nicht möglich" : ""}</small></button>`;
      }).join("") || "<p>Keine Seiten für diese Auswahl.</p>";
      nodes.pages.scrollTop = listScrollTop;
      pageListView = nextListView;
      const page = currentPage();
      if (!page) { nodes.page.innerHTML = "<p>Noch keine Seiten erfasst. Aktualisiere den Seitenbestand und starte anschließend die öffentliche Erfassung.</p>"; nodes.page.scrollTop = 0; renderedPageUrl = ""; return; }
      const pageUrl = safePageUrl(page.url);
      const redirect = safePageUrl(page.redirectUrl);
      const redirectContent = redirect ? `<p>Weiterleitung auf <a href="${e(redirect)}" target="_blank" rel="noopener noreferrer">${e(redirect)}</a>.</p>
        <p>Die Bildtexte werden bei der Zielseite bearbeitet. Diese Adresse ist keine zusätzliche Inhaltsseite.</p>
        ${pages.some((entry) => entry.url === redirect) ? `<button type="button" data-alt-page-url="${e(redirect)}">Zielseite auswählen</button>` : ""}`
        : "<p class=\"website-alt-warning\">Das Weiterleitungsziel konnte nicht sicher zugeordnet werden. Die Adresse bleibt zur Prüfung offen.</p>";
      const nextStep = pageNextStep(page);
      nodes.page.innerHTML = `<div class="website-alt-page-controls"><header class="website-alt-page-header"><h3>${e(page.title || page.url)}</h3>
        ${pageUrl ? `<a href="${e(pageUrl)}" target="_blank" rel="noopener noreferrer">Seite auf der Website öffnen ↗</a>` : ""}
        </header><div class="website-alt-page-actions"><button type="button" class="website-alt-primary" data-alt-action="transfer"${!canTransferPage() || transferConfirming ? " disabled" : ""}>In Squarespace übernehmen</button>
        <details class="website-alt-details" data-alt-detail="page-actions"${openDetails.has(editKey(page.url, "page-actions")) ? " open" : ""}><summary>Seitenaktionen</summary><div class="website-alt-actions">
        <button type="button" data-alt-action="scan-page"${busy || transferConfirming || transferRunning() || scan?.running ? " disabled" : ""}>Diese Seite abgleichen</button>
        <button type="button" data-alt-action="connect-transfer" title="${connected ? "Zeigt das eigene Squarespace-Fenster wieder an. Du kannst anschließend zum Explorer zurückkehren." : "Öffnet ein eigenes Browserfenster. Melde dich dort selbst bei Squarespace an."}"${!transfer.available || busy || transferConfirming || transferRunning() || scan?.running ? " disabled" : ""}>${connected ? "Squarespace öffnen" : "Squarespace verbinden"}</button>
        ${sharedTextsController ? `<button type="button" data-alt-action="shared"${!canSharePage() ? " disabled" : ""}>Bildtexte gemeinsam abgleichen</button>` : ""}
        </div></details></div></div>
        ${snapshot?.capabilities?.keepExisting === true ? "" : "<p class=\"website-alt-note\">Für „Vorhandenen Text beibehalten“ den Explorer bitte neu starten.</p>"}
        ${nextStep.text ? `<p class="website-alt-next${nextStep.complete ? " website-alt-complete" : ""}" data-alt-next>${renderNextStep(nextStep)}</p>` : ""}
        ${page.error ? `<p class="website-alt-warning">${e(page.error)} Der letzte gespeicherte Stand bleibt sichtbar.</p>` : ""}
        ${page.unsupportedImageCount > 0 ? `<p class="website-alt-warning">${e(page.unsupportedImageCount)} Bildverwendung(en) konnten noch nicht sicher zugeordnet werden. Die Seite bleibt zur Prüfung offen.</p>` : ""}
        ${page.coverageNotes?.length ? `<details class="website-alt-details website-alt-secondary" data-alt-detail="page-coverage"${openDetails.has(editKey(page.url, "page-coverage")) ? " open" : ""}><summary>Umfang der Seitenprüfung</summary><p class="website-alt-note">${e(readableCoverage(page.coverageNotes))}</p></details>` : ""}
        ${page.redirectUrl ? redirectContent : (page.images || []).map((image) => renderAltImageCard({ ...image, pageUnavailable: Boolean(page.error || !page.checkedAt) }, {
          escapeHtml, edit: edits.get(editKey(page.url, image.key)) || initialEdit(image), busy: busy || transferConfirming || transferRunning(),
          loaded: loadedSources.get(editKey(page.url, image.key)) === safeImageUrl(image.previewSrc || image.src),
          transferResult: transfer.pageUrl === page.url ? resultList.find((result) => result.imageKey === image.key) : null,
          detailOpen: openDetails.has(editKey(page.url, image.key)),
          actionsOpen: openDetails.has(editKey(page.url, `${image.key}:actions`)),
          suggestionAvailable: typeof openImageSuggestion === "function",
          keepExistingAllowed: canKeepExisting(image.key),
          unsaved: edits.has(editKey(page.url, image.key)),
        })).join("") || "<p>Für diese Seite sind noch keine Bildverwendungen erfasst. Das ist kein Nachweis einer vollständigen Prüfung.</p>"}`;
      nodes.page.scrollTop = pageScrollTop;
      renderedPageUrl = page.url;
      if (focusKey) {
        const replacement = [...nodes.page.querySelectorAll("[data-alt-text]")].find((element) => element.dataset.altText === focusKey);
        replacement?.focus?.({ preventScroll: true });
        if (focusSelection?.every(Number.isInteger)) replacement?.setSelectionRange?.(...focusSelection);
      }
      bindLanguageChecks();
    }

    async function request(url, options) {
      const abort = typeof global.AbortController === "function" ? new global.AbortController() : null;
      let timeout, cancel;
      try {
        return await Promise.race([fetchJson(url, { ...options, ...(abort ? { signal: abort.signal } : {}) }),
          new Promise((resolve, reject) => { timeout = setTimeoutImpl?.(() => {
            abort?.abort(); reject(new Error("Die Anfrage hat zu lange gedauert. Ihr Ergebnis ist noch nicht bestätigt."));
          }, requestTimeoutMs);
          cancel = () => { clearTimeoutImpl?.(timeout); abort?.abort(); reject(new Error("Die Bildtextansicht wurde geschlossen.")); };
          activeRequests.add(cancel); })]);
      } finally { clearTimeoutImpl?.(timeout); activeRequests.delete(cancel); }
    }

    async function refresh() {
      if (!controller.isOpen() || stopped) return;
      if (pendingRead) return pendingRead;
      const ticket = generation, epoch = ++readEpoch;
      const task = (async () => {
        try { const result = await request(BASE); if (alive(ticket) && epoch === readEpoch) bindSnapshot(result); }
        catch (error) { if (alive(ticket) && epoch === readEpoch) message(error.message || "Der gespeicherte Stand konnte nicht gelesen werden.", "error"); }
      })();
      pendingRead = task;
      try { await task; } finally { if (pendingRead === task) pendingRead = null; }
    }

    async function post(action, body = {}, { edit = null } = {}) {
      if (!canEdit() || sharedOpen() || !controller.isOpen() || stopped || busy || transferConfirming || transferRunning()) return false;
      const ticket = generation;
      busy = true; readEpoch += 1; render();
      try {
        const result = await request(`${BASE}/${action}`, { method: "POST", body: JSON.stringify(body) });
        if (!alive(ticket)) return false;
        if (!result || typeof result.revision !== "string" || !Array.isArray(result.pages)) throw new Error("Ungültiger Bildtextstand.");
        if (action === "keep-existing") {
          const kept = result.pages.find((page) => page.url === body.pageUrl)?.images?.find((image) => image.key === body.imageKey);
          if (kept?.status !== "verified" || !kept.approval?.revision || kept.approval.text !== kept.alt || kept.approval.decorative !== body.decorative
              || kept.observationHash !== body.observationHash || kept.verification?.method !== "public-html"
              || kept.verification.approvalRevision !== kept.approval.revision || kept.verification.observationHash !== kept.observationHash) {
            throw new Error("Der vorhandene Text ist noch nicht öffentlich bestätigt.");
          }
        }
        if (edit && edits.get(edit.key) === edit.value) edits.delete(edit.key);
        bindSnapshot(result);
        if (action === "connect-transfer" && result.transfer?.available === true && result.transfer.connected === true) return true;
        if (action === "transfer" && result.transfer?.running === true) return true;
        message(["connect-transfer", "transfer"].includes(action) ? (action === "connect-transfer" && result.transfer?.connectionMessage) || result.transfer?.message
          || (action === "connect-transfer" ? "Squarespace-Verbindung angefragt. Melde dich im eigenen Browserfenster an." : "Übernahme angefragt. Der angezeigte Stand nennt das Ergebnis.")
          : action === "approve" ? "Text freigegeben und gespeichert. Die Übernahme in Squarespace ist noch offen."
          : action === "keep-existing" ? "Vorhandener Text beibehalten und durch einen frischen öffentlichen Seitenabruf bestätigt."
          : action === "draft" ? "Entwurf gespeichert." : action === "verify" ? "Die öffentliche Ausgabe wurde neu geprüft. Der angezeigte Stand nennt das Ergebnis."
            : action === "discover" ? "Seitenbestand aktualisiert. Neue Seiten bleiben bis zur Bildprüfung offen." : "Öffentliche Erfassung gestartet.", "info", action === "connect-transfer" ? "connect-transfer" : "");
        return true;
      } catch (error) {
        if (alive(ticket)) {
          message(`${error.message || "Die Anfrage ist fehlgeschlagen."} Deine ungespeicherten Texte bleiben erhalten. Der Stand wird neu gelesen.`, "error");
          pendingRead = null;
          await refresh();
        }
        return false;
      } finally { if (alive(ticket)) { busy = false; render(); schedulePoll(); } }
    }

    async function changeImage(action, key) {
      if (!canEdit() || sharedOpen() || busy || transferConfirming || transferRunning() || !controller.isOpen()) return false;
      const scope = { pageUrl: selectedPageUrl, generation, selection, key }, clickedImage = currentImage(key);
      if (!clickedImage) return false;
      const clickedValue = { ...(edits.get(editKey(scope.pageUrl, key)) || initialEdit(clickedImage)) };
      const clickedApproval = clickedImage.approval?.revision;
      if (pendingRead) await pendingRead;
      if (!alive(scope.generation) || transferRunning() || transferConfirming || scope.selection !== selection || scope.pageUrl !== selectedPageUrl) return false;
      const page = snapshot?.pages.find((entry) => entry.url === scope.pageUrl), image = page?.images?.find((entry) => entry.key === scope.key);
      if (!page || !image || image.status === "removed" || page.error || !page.checkedAt) return false;
      const localKey = editKey(page.url, key), value = edits.get(localKey) || initialEdit(image);
      if (value.text !== clickedValue.text || value.decorative !== clickedValue.decorative || value.observationHash !== clickedValue.observationHash
        || visibleEditText(image, value) !== visibleEditText(clickedImage, clickedValue)
        || action === "verify" && clickedApproval !== image.approval?.revision) {
        message("Die Bildgrundlage oder Eingabe hat sich während der Anfrage geändert. Bitte den aktuellen Stand prüfen und die Aktion erneut wählen.", "warning");
        return false;
      }
      const length = textLengthState(image, value.text);
      if (action === "approve" && length?.excess) {
        message(length.message, "warning");
        return false;
      }
      if (action === "approve" && (!safeImageUrl(image.previewSrc || image.src)
        || loadedSources.get(localKey) !== safeImageUrl(image.previewSrc || image.src)
        || value.observationHash !== (image.observationHash || "") || ambiguousImage(image)
        || !value.decorative && !value.text.trim())) {
        message("Bitte die geladene Vorschau und die aktuelle Bildgrundlage prüfen. Ein leerer Text benötigt eine bewusste dekorative Einordnung.", "warning");
        return false;
      }
      const body = { revision: snapshot.revision, pageUrl: page.url, imageKey: key };
      if (action === "verify") {
        if (!image.approval?.revision) return false;
        body.approvalRevision = image.approval.revision;
      } else { body.text = value.text; body.decorative = value.decorative; }
      return post(action, body, { edit: action === "verify" ? null : { key: localKey, value } });
    }

    async function connectTransfer() {
      if (!snapshot?.transfer?.available || snapshot.scan?.running) return false;
      return post("connect-transfer");
    }

    function canKeepExisting(key) {
      const page = currentPage(), image = currentImage(key), value = image && (edits.get(editKey(page?.url, key)) || initialEdit(image));
      return Boolean(snapshot?.capabilities?.keepExisting === true && canEdit() && !sharedOpen() && controller.isOpen() && !stopped && !busy && !transferConfirming && !transferRunning()
        && !snapshot?.scan?.running && page?.inventoryStatus === "current" && page.checkedAt && !page.error && !page.redirectUrl
        && image && image.status !== "removed" && !ambiguousImage(image) && value.observationHash === image.observationHash
        && safeImageUrl(image.previewSrc || image.src) && loadedSources.get(editKey(page.url, key)) === safeImageUrl(image.previewSrc || image.src)
        && existingTextUsable(image, value.decorative));
    }

    async function keepExisting(key) {
      if (!canKeepExisting(key)) return false;
      const page = currentPage(), image = currentImage(key), localKey = editKey(page.url, key), value = edits.get(localKey) || initialEdit(image);
      const scope = { generation, selection, revision: snapshot.revision, pageUrl: page.url, image: JSON.stringify(image), value: JSON.stringify(value) };
      const unchanged = () => alive(scope.generation) && scope.selection === selection && selectedPageUrl === scope.pageUrl
        && snapshot.revision === scope.revision && JSON.stringify(currentImage(key)) === scope.image && canKeepExisting(key)
        && JSON.stringify(edits.get(localKey) || initialEdit(currentImage(key))) === scope.value;
      if (pendingRead) await pendingRead;
      if (!unchanged()) return false;
      const decorative = image.alt === "";
      const differs = (edit) => edit.text !== image.alt || edit.decorative !== decorative;
      const replacesInput = edits.has(localKey) && differs(value);
      if (decorative || replacesInput) {
        if (!confirmAction) { message("Das Beibehalten benötigt die Bestätigung der abweichenden Texte oder dekorativen Einordnung.", "warning"); return false; }
        let confirmed = false;
        transferConfirming = true; render();
        try {
          const index = page.images.findIndex((entry) => entry.key === key) + 1;
          confirmed = await confirmAction({ title: "Vorhandenen Text beibehalten?",
            message: `Bild ${index} auf „${page.title || page.url}“: ${decorative ? "Der vorhandene leere Website-Text wird bewusst als dekorativ bestätigt." : `Der vorhandene Website-Text „${visibleImageText(image, image.alt)}“ wird unverändert beibehalten.`} Er wird frisch öffentlich geprüft; Squarespace wird nicht geändert. Abweichende gespeicherte Entwürfe und Freigaben bleiben im Verlauf erhalten.${replacesInput ? " Deine abweichende ungespeicherte Eingabe wird nach erfolgreicher Prüfung verworfen." : ""}`,
            confirmLabel: "Vorhandenen Text beibehalten" });
        } catch (error) { if (alive(scope.generation)) message(error.message || "Die Bestätigung konnte nicht geöffnet werden.", "error"); }
        finally { if (alive(scope.generation)) { transferConfirming = false; render(); } }
        if (!confirmed || !unchanged()) return false;
      }
      return post("keep-existing", { revision: scope.revision, pageUrl: page.url, imageKey: key,
        observationHash: image.observationHash, approvalRevision: image.approval?.revision ?? null, decorative },
      { edit: edits.has(localKey) ? { key: localKey, value: edits.get(localKey) } : null });
    }

    async function transferCurrentPage() {
      if (!canEdit() || sharedOpen() || !controller.isOpen() || stopped || transferConfirming) return false;
      const overlong = overlongApproval(currentPage());
      if (overlong) { message(approvalLengthMessage(overlong), "warning"); return false; }
      if (!canTransferPage()) return false;
      const scope = { generation, selection, pageUrl: selectedPageUrl, revision: snapshot.revision };
      if (pendingRead) await pendingRead;
      const unchanged = () => alive(scope.generation) && selection === scope.selection && selectedPageUrl === scope.pageUrl
        && snapshot.revision === scope.revision && canTransferPage();
      if (!unchanged() || transferConfirming) return false;
      if (!confirmAction) { message("Für die Übernahme ist die Bestätigung der ausgewählten Seite erforderlich.", "warning"); return false; }
      const page = currentPage(), count = approvedCount(page);
      let confirmed = false;
      transferConfirming = true; render();
      try {
        confirmed = await confirmAction({ title: "Freigegebene Texte in Squarespace übernehmen?",
          message: `${count} freigegebene Bildtexte der Seite „${page.title || page.url}“ werden übernommen und anschließend öffentlich geprüft. Bei Bedarf öffnet sich Squarespace für deine Anmeldung; danach geht es automatisch weiter. Bei gekoppelten Reisefotos wird auch die sichtbare Bildunterschrift geändert.`,
          confirmLabel: "In Squarespace übernehmen" });
      } catch (error) { if (alive(scope.generation)) message(error.message || "Die Übernahme konnte nicht bestätigt werden.", "error"); }
      finally { if (alive(scope.generation)) { transferConfirming = false; render(); } }
      if (!confirmed || !unchanged()) return false;
      return post("transfer", { revision: scope.revision, pageUrl: scope.pageUrl });
    }

    function schedulePoll() {
      clearTimeoutImpl?.(pollTimer); pollTimer = null;
      if (controller.isOpen() && (snapshot?.scan?.running || transferRunning()
        || snapshot?.transfer?.windowOpen && !snapshot.transfer.connected) && !stopped) {
        const ticket = generation;
        pollTimer = setTimeoutImpl?.(() => { if (alive(ticket)) void refresh(); }, pollIntervalMs);
      }
    }
    function scheduleDiscovery() {
      clearTimeoutImpl?.(discoveryTimer);
      if (!controller.isOpen() || stopped) return;
      const ticket = generation;
      discoveryTimer = setTimeoutImpl?.(async () => {
        if (!alive(ticket)) return;
        if (!busy && !transferConfirming && !transferRunning() && !snapshot?.scan?.running) await post("discover");
        if (alive(ticket)) scheduleDiscovery();
      }, discoveryIntervalMs);
    }
    async function open() {
      if (!canEdit() || stopped) return false;
      if (!controller.isOpen()) { generation += 1; controller.open(); }
      const ticket = generation;
      await refresh();
      if (!alive(ticket)) return;
      if (!busy && !transferRunning() && !snapshot?.scan?.running) await post("discover");
      if (alive(ticket)) scheduleDiscovery();
    }

    async function selectPage(url) {
      if (sharedOpen() || !snapshot?.pages.some((page) => page.url === url) || stopped) return;
      if (selectedPageUrl !== url) selection += 1;
      selectedPageUrl = url; render();
      const checked = Date.parse(currentPage()?.checkedAt || ""), age = now() - checked;
      if (!busy && !transferConfirming && !transferRunning() && !snapshot?.scan?.running && (!Number.isFinite(age) || age < 0 || age >= discoveryIntervalMs)) {
        await post("scan", { pageUrl: url });
      }
    }

    async function showUnsaved() {
      if (busy || transferConfirming || transferRunning()) return;
      const change = firstUnsaved();
      if (!change?.page || change.index < 0) {
        message("Die Seite der offenen Eingabe ist nicht mehr erfasst. Die Eingabe bleibt erhalten; bitte den Seitenbestand prüfen.", "warning"); return;
      }
      openDetails.add(change.identity);
      await selectPage(change.pageUrl);
      if (selectedPageUrl !== change.pageUrl || !controller.isOpen()) return;
      const card = [...nodes.page.querySelectorAll("[data-alt-image-key]")].find((element) => element.dataset.altImageKey === change.key);
      card?.scrollIntoView?.({ block: "center", behavior: "instant" });
      const field = [...nodes.page.querySelectorAll("[data-alt-text]")].find((element) => element.dataset.altText === change.key);
      field?.focus?.({ preventScroll: true });
    }

    function onInput(event) {
      const target = event.target;
      if (target === nodes.search) { search = String(target.value || "").toLocaleLowerCase("de-DE"); render(); return; }
      if (target === nodes.filter) { filter = target.value; render(); return; }
      if (adoptionRequest) return;
      const key = target?.dataset?.altText || target?.dataset?.altDecorative, image = currentImage(key);
      if (!image) return;
      const localKey = editKey(selectedPageUrl, key), value = { ...(edits.get(localKey) || initialEdit(image)) };
      const baseline = initialEdit(image);
      if (target.dataset.altText) {
        const text = String(target.value || "");
        if (text !== visibleEditText(image, value)) {
          value.text = text === visibleEditText(image, baseline) ? baseline.text : text;
          value.displayText = text;
        }
        if (value.text.trim()) {
          value.decorative = false;
          for (const field of nodes.page.querySelectorAll("[data-alt-decorative]")) if (field.dataset.altDecorative === key) field.checked = false;
        }
      }
      else {
        const wasDecorative = value.decorative;
        if (target.checked === true && !wasDecorative) {
          value.nonDecorativeText = value.text; value.nonDecorativeDisplayText = visibleEditText(image, value);
        }
        value.decorative = target.checked === true;
        if (value.decorative) { value.text = ""; value.displayText = ""; }
        else if (wasDecorative && !value.text) {
          value.text = value.nonDecorativeText || "";
          value.displayText = value.nonDecorativeDisplayText ?? visibleImageText(image, value.text);
        }
        for (const field of nodes.page.querySelectorAll("[data-alt-text]")) if (field.dataset.altText === key) field.value = visibleEditText(image, value);
      }
      if (value.text === baseline.text && visibleEditText(image, value) === visibleEditText(image, baseline)
        && value.decorative === baseline.decorative && value.observationHash === baseline.observationHash) edits.delete(localKey);
      else edits.set(localKey, value);
      updateImageActions(key);
      languageChecks.get(key)?.refresh();
    }

    function onToggle(event) {
      const detail = event.target?.dataset?.altDetail;
      if (!detail || !currentPage()) return;
      const key = editKey(selectedPageUrl, detail);
      if (event.target.open) openDetails.add(key); else openDetails.delete(key);
    }

    function updateImageActions(key) {
      const image = currentImage(key), page = currentPage();
      if (!image || !page) return;
      const value = edits.get(editKey(page.url, key)) || initialEdit(image);
      for (const notice of dialog.querySelectorAll("[data-alt-unsaved]")) {
        if (notice.dataset.altUnsaved === key) { notice.hidden = !edits.has(editKey(page.url, key)); notice.textContent = unsavedMessage(image, value); }
      }
      const length = textLengthState(image, value.text);
      for (const counter of dialog.querySelectorAll("[data-alt-length]")) {
        if (counter.dataset.altLength === key) {
          counter.hidden = !length; counter.textContent = length?.message || "";
          counter.className = length?.excess ? "website-alt-warning" : "website-alt-note";
        }
      }
      const loaded = loadedSources.get(editKey(page.url, key)) === safeImageUrl(image.previewSrc || image.src);
      for (const note of dialog.querySelectorAll("[data-alt-note]")) {
        if (note.dataset.altNote === key) note.innerHTML = renderOpenDraftNote(image, value, e);
      }
      for (const note of dialog.querySelectorAll("[data-alt-note-history]")) {
        if (note.dataset.altNoteHistory === key) note.hidden = !reviewedDraftNote(image, value);
      }
      for (const button of dialog.querySelectorAll("[data-alt-action=approve]")) {
        if (button.dataset.altKey === key) button.disabled = busy || transferConfirming || transferRunning() || !loaded || !safeImageUrl(image.previewSrc || image.src)
          || image.status === "removed" || page.error || !page.checkedAt || value.observationHash !== (image.observationHash || "")
          || ambiguousImage(image) || length?.excess > 0 || !value.decorative && !value.text.trim();
      }
      for (const button of dialog.querySelectorAll("[data-alt-action=suggest]")) {
        if (button.dataset.altKey === key) button.disabled = !canSuggestImage(key);
      }
      for (const button of dialog.querySelectorAll("[data-alt-action=keep-existing]")) {
        if (button.dataset.altKey === key) button.disabled = !canKeepExisting(key);
      }
      for (const note of dialog.querySelectorAll("[data-alt-existing-note]")) {
        if (note.dataset.altExistingNote === key) note.hidden = existingTextUsable(image, value.decorative);
      }
      for (const note of dialog.querySelectorAll("[data-alt-preview-note]")) {
        if (note.dataset.altPreviewNote === key) {
          note.hidden = loaded;
          note.textContent = loaded ? "" : "Die Vorschau konnte noch nicht geladen werden. Freigabe erst nach sichtbarer Bildprüfung.";
        }
      }
      for (const button of dialog.querySelectorAll("[data-alt-action=transfer]")) button.disabled = transferConfirming || !canTransferPage();
      const nextStep = pageNextStep(page);
      for (const next of nodes.page.querySelectorAll("[data-alt-next]")) {
        next.innerHTML = renderNextStep(nextStep);
        next.className = `website-alt-next${nextStep.complete ? " website-alt-complete" : ""}`;
      }
    }
    function onImage(event) {
      const target = event.target, key = target?.dataset?.altPreview, image = currentImage(key);
      if (!image || !controller.isOpen()) return;
      const source = safeImageUrl(image.previewSrc || image.src);
      if (target.getAttribute?.("src") !== source) return;
      if (event.type === "load") loadedSources.set(editKey(selectedPageUrl, key), source);
      else loadedSources.delete(editKey(selectedPageUrl, key));
      updateImageActions(key);
    }
    async function discard() {
      if (!hasEdits() || busy) return;
      if (!confirmAction) { message("Bitte die ungespeicherten Eingaben an den betreffenden Bildern einzeln zurücksetzen.", "warning"); return; }
      const ticket = generation;
      try {
        const confirmed = await confirmAction({ title: "Ungespeicherte Bildtexte verwerfen?", message: "Nur noch nicht gespeicherte Eingaben werden verworfen. Gespeicherte Entwürfe und Freigaben bleiben erhalten.", confirmLabel: "Eingaben verwerfen", danger: true });
        if (confirmed && alive(ticket) && !busy) { edits.clear(); render(); message("Ungespeicherte Eingaben verworfen."); }
      } catch (error) { if (alive(ticket)) message(error.message || "Die Bestätigung konnte nicht geöffnet werden.", "error"); }
    }
    function canSuggestImage(key) {
      const page = currentPage(), image = currentImage(key);
      if (!canEdit() || sharedOpen() || typeof openImageSuggestion !== "function" || !controller.isOpen() || stopped || busy || transferConfirming || transferRunning()
          || snapshot?.scan?.running || !page?.checkedAt || page.error || page.redirectUrl || !image
          || image.context !== "content" || image.kind !== "image" || image.status === "removed" || isAutomaticImage(image) || ambiguousImage(image)) return false;
      const value = edits.get(editKey(page.url, key)) || initialEdit(image), src = safeImageUrl(image.previewSrc || image.src);
      return Boolean(src && loadedSources.get(editKey(page.url, key)) === src && !value.decorative
        && value.observationHash && value.observationHash === image.observationHash);
    }
    async function suggestImage(key) {
      const permitted = canSuggestImage;
      if (suggestionOpening || !permitted(key)) return false;
      suggestionOpening = true;
      const ticket = generation, selected = selection, page = currentPage(), image = currentImage(key);
      const value = edits.get(editKey(page.url, key)) || initialEdit(image), initialText = visibleEditText(image, value);
      const expected = { pageUrl: page.url, key, observationHash: image.observationHash, snapshotRevision: snapshot.revision, src: image.src,
        status: image.status, approvalRevision: image.approval?.revision, text: value.text, decorative: value.decorative };
      const isCurrent = (binding = {}) => {
        if (!alive(ticket) || selected !== selection || !permitted(key)) return false;
        const current = currentImage(key), edit = edits.get(editKey(expected.pageUrl, key)) || initialEdit(current);
        return selectedPageUrl === expected.pageUrl && current.observationHash === expected.observationHash && current.src === expected.src
          && current.status === expected.status && current.approval?.revision === expected.approvalRevision
          && edit.text === expected.text && visibleEditText(current, edit) === initialText && edit.decorative === expected.decorative
          && (!binding.pageUrl || binding.pageUrl === expected.pageUrl) && (!binding.imageKey || binding.imageKey === key)
          && (!binding.observationHash || binding.observationHash === expected.observationHash)
          && (!binding.revision || binding.revision === expected.observationHash);
      };
      try {
        const input = { pageUrl: page.url, imageKey: key, observationHash: image.observationHash,
          previewUrl: image.previewSrc || image.src, initialText, context: { title: page.title }, isCurrent,
          applyProposal(text, caption) {
            if (!isCurrent() || typeof text !== "string" || !text.trim() || text.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)
                || (image.textCoupled ? caption !== text : caption !== null)) return false;
            const next = { ...value, text, displayText: text, decorative: false }, baseline = initialEdit(currentImage(key));
            if (text === baseline.text && visibleEditText(image, next) === visibleEditText(image, baseline) && !baseline.decorative) edits.delete(editKey(page.url, key));
            else edits.set(editKey(page.url, key), next);
            openDetails.add(editKey(page.url, key)); render();
            message("Vorschlag im Textentwurf. Bitte prüfen und bei Bedarf speichern; er ist noch nicht freigegeben.");
            return true;
          } };
        return await openImageSuggestion(input);
      } catch (error) {
        if (alive(ticket)) message(error.message || "Die lokale Bildtexthilfe konnte nicht geöffnet werden.", "error");
        return false;
      } finally { suggestionOpening = false; }
    }
    function canSharePage() {
      const page = currentPage();
      return Boolean(sharedTextsController && canEdit() && !stopped && controller.isOpen() && !sharedOpen() && !busy && !transferConfirming
        && !transferRunning() && !snapshot?.scan?.running && !hasEdits() && page?.checkedAt && page.inventoryStatus === "current"
        && !page.error && !page.redirectUrl && safePageUrl(page.url));
    }
    async function openSharedTexts() {
      if (!canSharePage()) return false;
      const ticket = generation, chosen = selection;
      if (pendingRead) await pendingRead;
      if (!canSharePage() || !alive(ticket) || chosen !== selection) return false;
      const page = currentPage(); let pageValue = JSON.stringify(page);
      const isCurrent = (binding = {}) => canEdit() && alive(ticket) && chosen === selection && selectedPageUrl === page.url
        && (!binding.pageUrl || binding.pageUrl === page.url) && JSON.stringify(currentPage()) === pageValue
        && !busy && !transferConfirming && !transferRunning() && !snapshot?.scan?.running;
      sharedOpening = true; render();
      try {
        return await sharedTextsController.openForPage({ pageUrl: page.url, title: page.title, isCurrent, hasUnsavedChanges: hasEdits,
          onClosed() { if (alive(ticket)) render(); },
          async onImported(binding) {
            if (!isCurrent(binding) || hasEdits()) return false;
            await refresh();
            if (!alive(ticket) || chosen !== selection || selectedPageUrl !== page.url || hasEdits()
                || !binding.localRevision || snapshot?.revision !== binding.localRevision) return false;
            pageValue = JSON.stringify(currentPage());
            message("Gemeinsame Bildtexte geladen. Die Übernahme in Squarespace bleibt ein eigener Schritt.");
            return true;
          } });
      } catch { if (alive(ticket)) message("Der gemeinsame Bildtextabgleich konnte nicht geöffnet werden. Gespeicherte Texte bleiben erhalten.", "error"); return false; }
      finally { sharedOpening = false; if (alive(ticket)) render(); }
    }
    function canAdoptDrafts() {
      return Boolean(draftAdoption && snapshot && canEdit() && !stopped && !sharedOpen() && !busy && !transferConfirming
        && !transferRunning() && !snapshot.scan?.running && !hasEdits() && typeof confirmAction === "function");
    }
    async function adoptSavedDrafts() {
      if (!canAdoptDrafts() || !controller.isOpen()) return false;
      const ticket = generation, localRevision = snapshot.revision;
      const candidates = snapshot.pages.filter(page => page.images.some(image => image.status === "draft" && image.draftSavedAt));
      if (!candidates.length) { message("Es sind keine gespeicherten Bildtextentwürfe zur Übernahme vorhanden."); return false; }
      const request = new global.AbortController();
      adoptionRequest = request;
      busy = true; render();
      const stillCurrent = () => alive(ticket) && canEdit() && !request.signal.aborted && !hasEdits()
        && snapshot.revision === localRevision && !snapshot.scan?.running;
      try {
        const expectedBinding = await draftAdoption.readAuthority();
        if (!expectedBinding.online) { message("Für die Übernahme mit vorhandenen Nachweisen ist eine volle Projektanmeldung mit Freigaberecht nötig.", "warning"); return false; }
        const pages = [];
        let alreadyLinked = 0;
        for (const [index, candidate] of candidates.entries()) {
          if (!stillCurrent() || !candidate.checkedAt || candidate.inventoryStatus !== "current" || candidate.error || candidate.redirectUrl || !safePageUrl(candidate.url)) {
            throw new Error("Mindestens eine gespeicherte Seite ist nicht mehr aktuell erfasst. Bitte die Auswahl neu prüfen.");
          }
          message(`Prüfe ${index + 1} von ${candidates.length} Bildtextseiten.`);
          const current = await fetchJson(`/api/website/alt-texts/shared/page?pageUrl=${encodeURIComponent(candidate.url)}`, { signal: request.signal });
          if (current.pageUrl !== candidate.url || current.localRevision !== localRevision || !current.pageRevision) {
            throw new Error("Die gespeicherte Auswahl hat sich geändert. Bitte neu prüfen.");
          }
          if (current.linked === true && current.state === "linked") { alreadyLinked++; continue; }
          if (current.state !== "unlinked" || current.linked !== false) throw new Error("Eine bereits begonnene Verknüpfung braucht zuerst den einzelnen Bildtextvergleich.");
          pages.push({ pageUrl: current.pageUrl, pageRevision: current.pageRevision });
        }
        if (!stillCurrent()) return false;
        if (!pages.length) { message(`Alle ${alreadyLinked} Seiten mit gespeicherten Entwürfen sind bereits verknüpft.`); return true; }
        const confirmed = await confirmAction({ title: "Bildtextentwürfe ins gemeinsame Projekt übernehmen?",
          message: `Übernimm ${pages.length} Seiten mit gespeicherten Entwürfen und ihren bestehenden Freigabe- und Prüfnachweisen ins gemeinsame Projekt. ${alreadyLinked} bereits verknüpfte Seiten werden ausgelassen. Bei einer abweichenden gemeinsamen Fassung hält der Lauf an.`,
          confirmLabel: "Übernahme bestätigen" });
        if (!confirmed || !stillCurrent()) { if (alive(ticket)) message("Bildtextübernahme beendet."); return false; }
        const result = await draftAdoption.run({ pages, expectedBinding, confirmed: true, adoptUnlinkedApprovals: true, signal: request.signal,
          onProgress(progress) { if (alive(ticket)) message(`${progress.linked + progress.unchanged} von ${pages.length} Bildtextseiten geprüft oder übernommen.`); } });
        if (!alive(ticket)) return false;
        const summary = `${result.linked} Seiten übernommen · ${alreadyLinked + result.unchanged} bereits verknüpft.`;
        message(result.status === "complete" ? summary : `${summary} Angehalten bei ${result.stop?.pageUrl || "der nächsten Seite"}. Bitte den gemeinsamen Stand und die Seitenfassung prüfen.`,
          result.status === "complete" ? "success" : "warning");
        return result.status === "complete";
      } catch (error) {
        if (alive(ticket)) message(error.message || "Die Bildtextübernahme wurde unterbrochen.", "warning");
        return false;
      } finally {
        if (adoptionRequest === request) adoptionRequest = null;
        if (alive(ticket)) { busy = false; render(); }
      }
    }
    function onClick(event) {
      const pageButton = event.target?.closest?.("[data-alt-page-url]");
      if (pageButton && dialog.contains?.(pageButton)) { void selectPage(pageButton.dataset.altPageUrl); return; }
      const button = event.target?.closest?.("[data-alt-action]");
      if (!button || button.disabled || !dialog.contains?.(button)) return;
      const action = button.dataset.altAction, key = button.dataset.altKey;
      if (action === "close") controller.close("button");
      else if (action === "refresh") void refresh();
      else if (action === "discover") void post("discover");
      else if (action === "scan" || action === "scan-page") void post("scan", action === "scan-page" ? { pageUrl: selectedPageUrl } : {});
      else if (action === "connect-transfer") void connectTransfer();
      else if (action === "transfer") void transferCurrentPage();
      else if (action === "keep-existing") void keepExisting(key);
      else if (action === "suggest") void suggestImage(key);
      else if (action === "shared") void openSharedTexts();
      else if (action === "adopt-drafts") void adoptSavedDrafts();
      else if (action === "show-unsaved") void showUnsaved();
      else if (["draft", "approve", "verify"].includes(action)) void changeImage(action, key);
      else if (action === "reset") { edits.delete(editKey(selectedPageUrl, key)); render(); message("Ungespeicherte Eingabe zurückgesetzt."); }
      else if (action === "discard") void discard();
    }
    dialog.addEventListener("click", onClick);
    dialog.addEventListener("input", onInput);
    dialog.addEventListener("change", onInput);
    dialog.addEventListener("load", onImage, true);
    dialog.addEventListener("error", onImage, true);
    dialog.addEventListener("toggle", onToggle, true);
    const onOpen = () => { void open(); };
    openButton?.addEventListener("click", onOpen);
    render();
    return Object.freeze({ open, refresh, discover: () => post("discover"), scan: (pageUrl) => post("scan", pageUrl ? { pageUrl } : {}),
      saveDraft: (key) => changeImage("draft", key), approve: (key) => changeImage("approve", key), verify: (key) => changeImage("verify", key),
      connectTransfer, transfer: transferCurrentPage, keepExisting, suggestImage, openSharedTexts,
      selectPage, showUnsaved, languageBindingChanged,
      snapshot: () => snapshot,
      hasUnsavedDrafts: () => hasEdits() || Boolean(adoptionRequest) || sharedOpening || sharedTextsController?.hasUnsavedChanges() === true,
      stop() {
        if (stopped) return;
        stopped = true; sharedTextsController?.stop(); closeSession(); controller.destroy?.();
        openButton?.removeEventListener?.("click", onOpen);
        dialog.removeEventListener?.("click", onClick); dialog.removeEventListener?.("input", onInput); dialog.removeEventListener?.("change", onInput);
        dialog.removeEventListener?.("load", onImage, true); dialog.removeEventListener?.("error", onImage, true);
        dialog.removeEventListener?.("toggle", onToggle, true);
      } });
  }

  function createSharedWebsiteAltReader({ dialog, openButton, fetchJson, createDialogController, getLanguageBinding = () => "",
    documentRef = global.document } = {}) {
    if (!dialog || !openButton) return null;
    const make = (tag, content = "", className = "") => Object.assign(documentRef.createElement(tag), { textContent: content, className });
    const path = `${BASE}/shared`, title = make("h2", "Gemeinsame Website-Bildtexte");
    const close = make("button", "×", "edit-close"), reload = make("button", "Liste neu lesen", "edit-preview-button");
    close.type = reload.type = "button";
    close.setAttribute("aria-label", "Gemeinsame Bildtexte schließen");
    const header = make("header", "", "website-alt-header"), shell = make("div", "", "website-alt-shell");
    const status = make("p", "", "website-alt-note");
    status.setAttribute("role", "status");
    const label = make("label", "Seite auswählen"), pages = make("select"), images = make("div", "", "website-alt-sync-comparisons");
    pages.disabled = true;
    label.append(pages);
    header.append(title, close);
    shell.append(header, status, label, reload, images);
    dialog.append(shell);
    let request, scope, capturedBinding;
    function clear() {
      request?.abort(); request = null; scope = null; capturedBinding = null;
      pages.replaceChildren(); pages.disabled = true; images.replaceChildren(); status.textContent = "";
    }
    const controls = createDialogController({ dialog, closeButtons: [close], afterClose: clear });
    function option(text, value) { return Object.assign(make("option", text), { value }); }
    function failure(error) {
      pages.replaceChildren(); pages.disabled = true;
      scope = null; images.replaceChildren();
      status.textContent = error?.status === 403 ? "Bitte mit einem Redaktionskonto beim gemeinsamen Projekt anmelden."
        : "Gemeinsame Bildtexte konnten nicht gelesen werden. Bitte den Projektstand neu laden.";
    }
    async function read(query, render) {
      request?.abort();
      const current = request = new global.AbortController();
      try {
        const value = await fetchJson(`${path}${query}`, { signal: current.signal });
        if (request !== current || !controls.isOpen() || getLanguageBinding() !== capturedBinding) return;
        if (value?.source !== "shared-project" || !/^[a-f0-9]{64}$/u.test(value.sourceScope) || !["online", "offline"].includes(value.connection)) throw new Error("Ungültiger gemeinsamer Bildtextstand.");
        render(value);
      } catch (error) { if (request === current && controls.isOpen() && !current.signal.aborted) failure(error); }
      finally { if (request === current) request = null; }
    }
    async function readList() {
      if (!controls.isOpen()) return;
      pages.replaceChildren(); pages.disabled = true; scope = null; images.replaceChildren();
      status.textContent = "Gemeinsame Bildtexte werden gelesen …";
      await read("?view=shared", value => {
        if (!Array.isArray(value.pages) || value.pages.some(page => typeof page?.title !== "string" || safePageUrl(page.pageUrl) !== page.pageUrl)) throw new Error("Ungültige Seitenliste.");
        scope = value.sourceScope;
        pages.replaceChildren(option("Seite auswählen", ""), ...value.pages.map(page => option(page.title || page.pageUrl, page.pageUrl)));
        pages.disabled = value.pages.length === 0;
        const pageCount = value.pages.length === 1 ? "1 gemeinsame Seite" : `${value.pages.length} gemeinsame Seiten`;
        status.textContent = value.pages.length ? `${pageCount}${value.connection === "offline" ? " · gespeicherter Offline-Stand" : ""}`
          : "Im geladenen Projektstand sind keine gemeinsamen Bildtexte vorhanden.";
      });
    }
    async function readPage() {
      request?.abort(); images.replaceChildren();
      const pageUrl = pages.value, expectedScope = scope;
      if (!expectedScope || !safePageUrl(pageUrl)) return;
      const query = new URLSearchParams({ view: "shared", pageUrl, scope: expectedScope });
      status.textContent = "Seite wird gelesen …";
      await read(`/page?${query}`, value => {
        if (value.sourceScope !== expectedScope || value.pageUrl !== pageUrl || !Array.isArray(value.images)) throw new Error("Ungültige gemeinsame Seite.");
        const imageCount = value.images.length === 1 ? "1 Bildverwendung" : `${value.images.length} Bildverwendungen`;
        const draftCount = value.drafts === 1 ? "1 Entwurf" : `${value.drafts} Entwürfe`;
        status.textContent = `${imageCount} · ${draftCount}${value.connection === "offline" ? " · gespeicherter Offline-Stand" : ""}`;
        for (const entry of value.images) {
          const card = make("article", "", "website-alt-sync-card"), url = safeImageUrl(entry.previewUrl);
          if (url) {
            const img = Object.assign(make("img"), { src: url, alt: "", loading: "lazy", referrerPolicy: "no-referrer" });
            const figure = make("figure"); figure.append(img); card.append(figure);
          }
          const fields = make("div");
          fields.append(make("h3", STATUS_LABELS[entry.status] || "Bildtext"), make("p", entry.decorative === true ? "Dekoratives Bild" : entry.text || "Kein Bildtext erfasst"));
          card.append(fields); images.append(card);
        }
      });
    }
    function onOpen() {
      if (!controls.open()) return;
      capturedBinding = getLanguageBinding();
      void readList();
    }
    openButton.addEventListener("click", onOpen);
    reload.addEventListener("click", readList);
    pages.addEventListener("change", readPage);
    return { bindingChanged() {
      if (controls.isOpen() && capturedBinding !== getLanguageBinding()) { clear(); controls.close("project-change"); }
    }, stop() {
      clear(); controls.destroy();
      openButton.removeEventListener("click", onOpen); reload.removeEventListener("click", readList); pages.removeEventListener("change", readPage);
    } };
  }

  function setupWebsiteAltTexts(options = {}) {
    const sharedTextsController = global.SpeciesExplorerWebsiteAltSync?.createWebsiteAltSyncController({ ...options, safeImageUrl });
    async function readAuthority({ signal } = {}) {
      const state = await options.fetchJson("/api/shared-project", { signal }), status = state.status;
      return { origin: status?.baseUrl, projectId: status?.projectId, userId: status?.user?.id, role: status?.user?.role,
        userVersion: status?.user?.version, online: !state.busy && status?.connection === "online" && state.permissions?.canApprove === true };
    }
    const adoption = global.SpeciesExplorerWebsiteAltAdoption?.createWebsiteAltAdoption({ fetchJson: options.fetchJson, readAuthority });
    const draftAdoption = adoption ? { readAuthority, run: adoption.run } : null;
    const controller = createWebsiteAltTextsController({ ...options, sharedTextsController, draftAdoption,
      dialog: global.document.querySelector("#website-alt-texts-dialog"),
      openButton: global.document.querySelector("#website-alt-texts-open"),
    });
    const reader = createSharedWebsiteAltReader({ ...options, dialog: global.document.querySelector("#website-alt-shared-dialog"),
      openButton: global.document.querySelector("#website-alt-shared-open") });
    const stop = () => { reader?.stop(); controller.stop(); };
    global.addEventListener?.("pagehide", stop, { once: true });
    return Object.freeze({ ...controller, stop, languageBindingChanged() { reader?.bindingChanged(); controller.languageBindingChanged(); } });
  }

  global.SpeciesExplorerWebsiteAltTexts = Object.freeze({ safeImageUrl, safePageUrl, renderAltImageCard,
    createWebsiteAltTextsController, createSharedWebsiteAltReader, setupWebsiteAltTexts, STATUS_LABELS });
})(globalThis);
