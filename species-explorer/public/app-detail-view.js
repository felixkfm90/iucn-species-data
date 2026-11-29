(function initializeSpeciesExplorerDetailView(global) {
  "use strict";

  const mediaStatusSelectors = {
    map: ".map-panel .map-image",
    sound: ".audio-section .explorer-audio",
    spectrogram: ".audio-section .audio-visual img",
    portrait: ".species-image-panel .species-portrait-image",
  };

  function bindSharedArtActions(panel, state) {
    const menu = panel.querySelector?.(".shared-art-more");
    if (!menu) return;
    const trigger = menu.querySelector("summary");
    const actionSelector = ".shared-art-action-list button";
    menu.addEventListener("click", event => {
      if (!event.target.closest?.(actionSelector)) return;
      const restoreFocus = menu.contains(menu.ownerDocument.activeElement);
      menu.open = false;
      if (restoreFocus) trigger?.focus();
    });
    menu.addEventListener("focusout", event => {
      if (!menu.contains(event.relatedTarget)) menu.open = false;
    });
    menu.addEventListener("keydown", event => {
      if (event.key === "Escape" && menu.open) {
        event.preventDefault();
        event.stopPropagation();
        menu.open = false;
        trigger?.focus();
        return;
      }
      const arrow = event.key === "ArrowDown" || event.key === "ArrowUp";
      if (!menu.open && (!arrow || event.target !== trigger)) return;
      if (!arrow && event.key !== "Home" && event.key !== "End") return;
      const available = [...menu.querySelectorAll(actionSelector)].filter(button => !button.disabled
        && !button.closest("[hidden]") && (state.editMode === true || !button.closest(".edit-only")));
      if (!available.length) return;
      const activeIndex = available.indexOf(menu.ownerDocument.activeElement);
      let next = 0;
      if (event.key === "End" || (event.key === "ArrowUp" && activeIndex <= 0)) next = available.length - 1;
      else if (event.key === "ArrowUp") next = activeIndex - 1;
      else if (event.key === "ArrowDown") next = (activeIndex + 1) % available.length;
      event.preventDefault();
      menu.open = true;
      available[next].focus();
    });
  }

  function bindSharedMediaStatus(panel, assets) {
    for (const [role, selector] of Object.entries(mediaStatusSelectors)) {
      const media = panel.querySelector?.(selector), status = panel.querySelector?.(`[data-shared-media-status="${role}"]`);
      if (!media || !status) continue;
      const audio = role === "sound";
      const loaded = () => { status.textContent = assets[role].projectContent ? "Projektdatei geladen" : "Online geladen"; };
      const unavailable = () => {
        status.textContent = "Abruf fehlgeschlagen";
        if (!assets[role].projectContent) return;
        const message = media.ownerDocument.createElement("span");
        message.className = "media-missing";
        message.textContent = "Diese Projektdatei ist gerade nicht verfügbar.";
        (media.closest(".map-zoom-trigger, .portrait-zoom-trigger") || (audio ? media.closest(".audio-player") : null) || media).replaceWith(message);
      };
      if (audio ? media.error : media.complete && media.naturalWidth === 0) unavailable();
      else {
        media.addEventListener("error", unavailable, { once: true });
        if (audio ? media.readyState >= 3 : media.complete) loaded();
        else media.addEventListener(audio ? "canplay" : "load", loaded, { once: true });
      }
    }
  }

  function bindSharedGalleryImages(panel) {
    for (const photo of panel.querySelectorAll?.("[data-shared-gallery-image]") ?? []) {
      const unavailable = () => {
        photo.hidden = true;
        photo.nextElementSibling.hidden = false;
      };
      if (photo.complete && photo.naturalWidth === 0) unavailable();
      else photo.addEventListener("error", unavailable, { once: true });
    }
  }

  function createDetailViewRenderer(dependencies = {}) {
    const {
      state,
      elements,
      escapeHtml,
      formatBytes,
      formatIucnFetchDate,
      formatIucnStatus,
      assetStatusText,
      dataRows,
      formatSexSpecificDataValue,
      iucnStatusIconUrl,
      iucnTrendIconUrl,
      iconDataValue,
      creditValue,
      creditLink,
      soundLicenseInfo,
      creditLinkWithLicense,
      assetVersionKey,
      versionedAssetUrl,
      sizeUnits,
      weightUnits,
      ageUnits,
      parseManualMeasurement,
      renderManualMeasurementEditor,
      iucnDistributionMapUrl,
      inlineEditButton,
      sectionActions,
      mapPanel,
      speciesImagePanel,
      setupAudioPlayer,
      setupMapZoom,
      setupPortraitZoom,
      setupSpeciesEditor,
      setupSpeciesRefresh,
      setupSpeciesDelete,
      setupSpeciesApproval = () => {},
      setupSpeciesPagePreparation = () => {},
      renderWebsiteStatus = () => "",
      renderWebsiteHint = () => "",
    } = dependencies;
    const MANUAL_SIZE_UNITS = sizeUnits;
    const MANUAL_WEIGHT_UNITS = weightUnits;
    const MANUAL_AGE_UNITS = ageUnits;

    function renderDetail(species) {
      const shared = species.source === "shared-project";
      if (shared && species.sourceScope && species.revision && species.editRevision) {
        const assets = { ...species.assets };
        for (const role of Object.keys(mediaStatusSelectors)) {
          const url = global.SpeciesExplorerMedia.projectMediaUrl(species, role);
          if (url) assets[role] = { ...assets[role], exists: true, projectContent: true, url };
        }
        species = { ...species, assets };
      }
      const manualEditable = species.inInput && (!shared || species.sourcePermissions?.canEditManual === true);
      const mediaEditable = species.inInput && (!shared || species.sourcePermissions?.canEditMedia === true);
      const sharedMediaEditable = shared && species.sourcePermissions?.canEditManual === true;
      const artTextsEditable = shared && manualEditable;
      const artTexts = shared ? species.editorial?.sections ?? [] : [];
      const gallery = shared ? species.editorial?.gallery ?? [] : [];
      function galleryImageUrl(photo) {
        if (photo.url) return photo.url;
        if (!photo.assetId || !species.sourceScope || !species.revision || !species.editRevision) return "";
        const query = new URLSearchParams({ scope: species.sourceScope, revision: species.revision, stamp: species.editRevision, usage: photo.id });
        return `/api/shared-project/species/${encodeURIComponent(species.id)}/gallery-content?${query}`;
      }
      function sharedMediaStatus(role) {
        const asset = species.assets[role];
        const label = asset.availableOnline ? "Online hinterlegt"
          : asset.projectContent ? role === "sound" ? "Beim Abspielen laden" : "Projektdatei wird geladen" : "Fehlt";
        return { trustedHtml: true, html: `<span data-shared-media-status="${role}">${label}</span>` };
      }
      const browserMapUrl = iucnDistributionMapUrl(species);
      const editableSize = parseManualMeasurement(
        species.manual.size,
        MANUAL_SIZE_UNITS,
        "cm",
      );
      const editableWeight = parseManualMeasurement(
        species.manual.weight,
        MANUAL_WEIGHT_UNITS,
        "g",
      );
      const editableLifeExpectancy = parseManualMeasurement(
        species.manual.lifeExpectancy,
        MANUAL_AGE_UNITS,
        "Jahre",
        { age: true },
      );
      const detailMapUrl = versionedAssetUrl(species.assets.map.url, species.assets.map);
      const detailPortraitUrl = versionedAssetUrl(species.assets.portrait.url, species.assets.portrait);
      const soundVersion = assetVersionKey(
        species.assets.sound,
        species.assets.spectrogram?.soundSha256,
        species.assets.spectrogram?.actualSoundSha256,
      );
      const soundUrl = versionedAssetUrl(species.assets.sound.url, species.assets.sound, soundVersion);
      const spectrogramUrl = versionedAssetUrl(
        species.assets.spectrogram.url,
        species.assets.spectrogram,
        species.assets.spectrogram?.soundSha256,
      );
      const statusIconUrl = iucnStatusIconUrl(species.iucn.status);
      const statusTitle = formatIucnStatus(species.iucn.status);
      const trendIconUrl = iucnTrendIconUrl(species.iucn.trend);
      const trendTitle = `Populationstrend: ${species.iucn.trend || "Unbekannt"}`;
      const badges = [
        statusIconUrl
          ? `<span class="iucn-heading-status" title="${escapeHtml(statusTitle)}">
              <img src="${escapeHtml(statusIconUrl)}" alt="">
              <span class="visually-hidden">${escapeHtml(statusTitle)}</span>
            </span>`
          : `<span class="status-pill">${escapeHtml(species.iucn.status)}</span>`,
        trendIconUrl
          ? `<span class="iucn-heading-trend" title="${escapeHtml(trendTitle)}">
              <img src="${escapeHtml(trendIconUrl)}" alt="">
              <span class="visually-hidden">${escapeHtml(trendTitle)}</span>
            </span>`
          : "",
        species.assetIssues.length
          ? `<span class="status-pill error">${species.assetIssues.length} Assetproblem(e)</span>`
          : `<span class="status-pill ok">${shared ? "Medienverweise vorhanden" : "Assets vollständig"}</span>`,
        species.dataIssues.length
          ? `<span class="status-pill error">${species.dataIssues.length} Datenhinweis(e)</span>`
          : "",
        species.isNcSound ? `<span class="status-pill warning">NC-Sound</span>` : "",
      ].filter(Boolean).join("");
      const detailSoundLicenseInfo = soundLicenseInfo({
        isNc: shared && !species.credits?.license && !species.isNcSound ? null : species.isNcSound,
        license: species.credits?.license,
      });

      const audio = species.assets.sound.exists
        ? `
          <div class="audio-player">
            <audio class="explorer-audio" ${species.assets.sound.projectContent ? 'preload="none" data-project-media' : 'preload="metadata"'} src="${escapeHtml(soundUrl)}"></audio>
            <div
              class="audio-visual"
              role="button"
              tabindex="0"
              aria-label="Spektrogramm: klicken zum Springen, Leertaste zum Abspielen"
            >
              ${species.assets.spectrogram.exists
                ? `<img${species.assets.spectrogram.projectContent ? " data-project-media" : ""} src="${escapeHtml(spectrogramUrl)}" alt="Spektrogramm ${escapeHtml(species.germanName)}">`
                : `<span class="media-missing">Kein Spektrogramm vorhanden</span>`}
              <span class="audio-progress-marker" aria-hidden="true"></span>
            </div>
            <div class="audio-controls">
              <button class="audio-play-toggle" type="button" aria-label="Abspielen">▶</button>
              <span class="audio-time">0:00 / 0:00</span>
              <label class="audio-volume-control">
                <span>Lautstärke</span>
                <input class="audio-volume" type="range" min="0" max="1" step="0.05" value="1">
              </label>
            </div>
          </div>
        `
        : `<p class="media-missing">${
          species.soundMissingKnown
            ? "Keine automatische Tonquelle gefunden. Falls später ein geeigneter Sound verfügbar ist, manuell pflegen."
            : "Keine Sounddatei vorhanden."
        }</p>`;

      const issueGroups = [
        { title: "Datenabweichungen", entries: species.dataIssues, className: "error" },
        { title: "Assetprobleme", entries: species.assetIssues, className: "error" },
        { title: "Hinweise", entries: species.careHints || [], className: "care" },
      ].filter((group) => group.entries.length > 0);
      const issues = issueGroups.length
        ? `
          <section class="issues-section">
            <h3 class="section-title">Validierungshinweise</h3>
            <div class="issue-groups">
              ${issueGroups.map(({ title, entries, className }) => `
                <div class="${escapeHtml(className)}">
                  <h4>${escapeHtml(title)}</h4>
                  <ul>${entries.map((issue) => `<li>${escapeHtml(issue)}</li>`).join("")}</ul>
                </div>
              `).join("")}
            </div>
          </section>
        `
        : "";

      elements.detailPanel.innerHTML = `
        ${state.notice ? `
          <div class="save-notice" role="status">
            ${escapeHtml(state.notice)}
          </div>
        ` : ""}

        ${shared ? `<div class="shared-species-notice" role="status">Artbestand · ${species.localConflict ? "Konflikt prüfen" : species.localPending ? "Änderung lokal vorgemerkt" : species.approval === "approved" && species.approvedRevision === species.revision ? "Aktuelle Fassung intern freigegeben" : "Entwurf · noch nicht intern freigegeben"}. Artdateien werden bei Bedarf geladen.</div>` : ""}

        <header class="detail-header">
          <div>
            <div class="detail-title-row">
              <h2>${escapeHtml(species.germanName)}</h2>
              <div class="detail-badges">${badges}</div>
              <div class="species-website-status" data-species-website="${escapeHtml(species.id)}">
                ${renderWebsiteStatus(species, state.websitePagesSnapshot, { escapeHtml })}
              </div>
            </div>
            <p class="scientific-name">${escapeHtml(species.scientificName)}</p>
            ${species.englishName && species.englishName !== "Unbekannt"
              ? `<p class="english-name">${escapeHtml(species.englishName)}</p>`
              : ""}
            ${shared && species.editorial?.subtitle ? `<p class="species-editorial-subtitle">${escapeHtml(species.editorial.subtitle)}</p>` : ""}
          </div>
          <div class="detail-meta">
            ${shared ? `<div class="section-actions detail-actions shared-art-actions" aria-label="Artaktionen">
              <button class="species-offline-open" type="button">Offline verwenden</button>
              ${species.sourcePermissions?.canEditManual ? `<button class="refresh-species-open shared-refresh-species-open edit-only" type="button">Art aktualisieren</button>` : ""}
              ${species.canApprove ? `<button class="species-approval-open edit-only" type="button" title="Aktuelle Fassung für Projektleser und die gekoppelte App freigeben">Intern freigeben</button>` : ""}
              ${species.sourcePermissions?.canEditManual || species.approval === "approved" && species.approvedRevision === species.revision ? `<details class="shared-art-more${species.approval === "approved" && species.approvedRevision === species.revision ? "" : " edit-only"}">
                <summary>Weitere Artaktionen</summary>
                <div class="shared-art-action-list">
                  ${species.sourcePermissions?.canEditManual ? `<div class="shared-art-action-group edit-only" role="group" aria-label="Website">
                    <strong>Website</strong>
                    <button class="species-page-prepare-open" type="button">Artseite vorbereiten oder bearbeiten</button>
                    ${species.canPrepareWebsite ? `<button class="species-website-transfer" type="button">Website-Daten vorbereiten</button><span class="species-website-transfer-status" role="status"></span>`
                      : species.canApprove ? `<p>${species.approvedRevision
                        ? "Eine ältere Fassung ist intern freigegeben. Für die Website-Daten braucht auch die aktuelle Fassung eine Freigabe."
                        : "Für die Website-Daten muss diese Art zuerst intern freigegeben werden."}</p>
                        <button class="species-website-approval-open" type="button">Aktuelle Fassung intern prüfen</button>` : ""}
                  </div>
                  <div class="shared-art-action-group edit-only" role="group" aria-label="Änderungen prüfen">
                    <strong>Änderungen prüfen</strong>
                    <button class="species-enrichment-open" type="button">Artvorschläge prüfen</button>
                    <button type="button" data-shared-history-open>Bearbeitungsstände</button>
                  </div>` : ""}
                  <div class="shared-art-action-group" role="group" aria-label="Fehlermeldungen">
                    <strong>Fehlermeldungen</strong>
                    ${species.approval === "approved" && species.approvedRevision === species.revision ? `<button class="species-issue-open" type="button">Fehler melden</button>` : ""}
                    ${species.sourcePermissions?.canEditManual ? `<button class="species-issue-list-open edit-only" type="button">Eingegangene Meldungen prüfen</button>` : ""}
                  </div>
                  ${species.sourcePermissions?.canEditManual ? `<div class="shared-art-action-group edit-only">
                    <button class="delete-species-open danger" type="button" data-shared-species-delete>Art archivieren …</button>
                  </div>` : ""}
                </div>
              </details>` : ""}
            </div>` : ""}
            ${species.inInput && !shared ? `
              <div class="section-actions detail-actions edit-only" aria-label="Artaktionen">
                <button type="button" data-backup-history-open="${escapeHtml(species.id)}">Bearbeitungsstände</button>
                <button class="refresh-species-open" type="button">Art aktualisieren</button>
                <button class="delete-species-open danger" type="button">Löschen</button>
              </div>
            ` : ""}
            <p class="detail-fetched-at">
              IUCN-Daten abgerufen: <strong>${escapeHtml(formatIucnFetchDate(species.iucn.fetchedAt))}</strong>
            </p>
          </div>
        </header>

        <div class="detail-media-layout">
          ${mapPanel(
            species.assets.map,
            `Verbreitungskarte ${species.germanName}`,
            mediaEditable ? "map" : "",
            sharedMediaEditable,
          )}

          <section class="audio-section">
            <div class="section-heading">
              <h3 class="section-title">Tierstimme${species.assets.sound.exists ? ` · ${formatBytes(species.assets.sound.bytes)}` : ""}</h3>
              ${sectionActions(
                mediaEditable ? "sound" : "",
                (mediaEditable || sharedMediaEditable) && (species.assets.sound.exists || species.assets.credits.exists
                  || species.assets.credits.metadataAvailable || species.assets.spectrogram.exists)
                  ? "sound"
                  : "",
                "Soundpaket löschen",
                mediaEditable || sharedMediaEditable ? "sound" : "",
                species.assets.sound.backup,
                sharedMediaEditable ? { mode: "sound-file", label: "Tierstimme bearbeiten" } : null,
              )}
            </div>
            <div class="audio-body">
              ${audio}
              <details class="audio-credits" open>
                <summary>Quellen und Lizenz</summary>
                <div class="credit-grid">
                  <div><span>Quelle</span><strong>${escapeHtml(creditValue(species.credits, "source"))}</strong></div>
                  <div><span>Aufnahme</span><strong>${escapeHtml(creditValue(species.credits, "recordist"))}</strong></div>
                  <div><span>Qualität</span><strong>${escapeHtml(creditValue(species.credits, "quality"))}</strong></div>
                  <div><span>Land</span><strong>${escapeHtml(creditValue(species.credits, "country"))}</strong></div>
                  <div><span>Lizenz</span>${creditLinkWithLicense(species.credits, "license", "Lizenz öffnen", detailSoundLicenseInfo)}</div>
                  <div><span>Original</span>${creditLink(species.credits, "url", "Quelle öffnen")}</div>
                </div>
              </details>
            </div>
          </section>

          ${speciesImagePanel(shared ? { ...species, inInput: mediaEditable } : species, sharedMediaEditable)}
        </div>

        <div class="data-grid">
          <section class="data-section">
            <div class="section-heading">
              <h3 class="section-title">Manuelle Daten</h3>
              ${manualEditable ? inlineEditButton("manual") : ""}
            </div>
            <dl class="data-list">
              ${dataRows([
                ["Größe", formatSexSpecificDataValue(species.manual.size)],
                ["Gewicht", formatSexSpecificDataValue(species.manual.weight)],
                ["Lebenserwartung", formatSexSpecificDataValue(species.manual.lifeExpectancy)],
                ["URL-Slug", species.slug || "Unbekannt"],
                ["Assetname", species.safeName],
              ])}
            </dl>
          </section>

          <section class="data-section">
            <h3 class="section-title">IUCN-Daten</h3>
            <dl class="data-list">
              ${dataRows([
                ["Kategorie", iconDataValue(species.iucn.category, statusIconUrl)],
                ["Trend", iconDataValue(species.iucn.trend, trendIconUrl, "trend")],
                [shared ? "Populationsgröße" : "Population", species.iucn.population],
                ["Generationsdauer", species.iucn.generationLength],
                ["Assessment ID", species.iucn.assessmentId],
                ["IUCN Update", species.iucn.lastUpdate],
              ])}
            </dl>
          </section>

          <section class="data-section">
            <div class="section-heading">
              <h3 class="section-title">Taxonomie</h3>
              ${species.inGenerated && (!shared || species.sourcePermissions?.canEditTaxonomy === true) ? inlineEditButton("taxonomy") : ""}
            </div>
            <dl class="data-list">
              ${dataRows([
                ["Reich", species.taxonomy.kingdom],
                ["Stamm", species.taxonomy.phylum],
                ...(species.taxonomy.subphylum === "Unbekannt"
                  ? []
                  : [["Unterstamm", species.taxonomy.subphylum]]),
                ["Klasse", species.taxonomy.className],
                ["Ordnung", species.taxonomy.order],
                ["Familie", species.taxonomy.family],
                ["Gattung", species.taxonomy.genus],
                ["Art", species.taxonomy.species],
              ])}
            </dl>
          </section>

          <section class="data-section">
            <h3 class="section-title">${shared ? "Medienstatus" : "Assetstatus"}</h3>
            <dl class="data-list">
              ${dataRows(shared ? [
                ["Verbreitungskarte", sharedMediaStatus("map")],
                ["Tierstimme", sharedMediaStatus("sound")],
                ["Tonquelle", species.assets.credits.metadataAvailable ? "Hinterlegt" : "Fehlt"],
                ["Spektrogramm", sharedMediaStatus("spectrogram")],
                ["Artporträt", sharedMediaStatus("portrait")],
                ["Lizenz", species.isNcSound ? "Nur nicht-kommerzielle Nutzung"
                  : species.credits?.license ? "Ohne NC-Kennzeichnung" : "Unbekannt"],
              ] : [
                ["Karte", assetStatusText(species.assets.map)],
                ["Sound", species.soundMissingKnown
                  ? "Keine automatische Tonquelle gefunden · Hinweis S"
                  : assetStatusText(species.assets.sound)],
                ["Credits", species.soundMissingKnown
                  ? "Ohne Sound nicht erforderlich"
                  : assetStatusText(species.assets.credits)],
                ["Spektrogramm", species.soundMissingKnown
                  ? "Ohne Sound nicht erforderlich"
                  : assetStatusText(species.assets.spectrogram)],
                ["Artporträt", species.assets.portrait.exists
                  ? `Vorhanden${species.assets.portrait.hashVerified ? " · Hash geprüft" : ""}`
                  : "Optional · nicht vorhanden"],
                ["Soundlizenz", species.isNcSound ? "NC · intern prüfen" : "Frei/nicht als NC markiert"],
              ])}
            </dl>
          </section>
        </div>

        ${artTextsEditable || artTexts.length ? `
          <section class="shared-species-sections">
            <h3 class="section-title">Arttexte</h3>
            ${artTextsEditable ? '<div class="species-rubrics-inline edit-only"></div>' : ""}
            ${artTexts.map(({ id, title, text }) =>
              `<section data-art-section="${escapeHtml(title)}"${species.editorial?.rubricSectionIds?.includes(id) ? ' class="shared-species-rubric-reader"' : ""}><h4>${escapeHtml(title)}</h4><p>${escapeHtml(text)}</p></section>`).join("")}
          </section>` : ""}
        ${artTextsEditable || gallery.length ? `
          <section class="shared-species-sections${gallery.length ? "" : " edit-only"}">
            <div class="section-heading">
              <h3 class="section-title">Galerie</h3>
            </div>
            ${artTextsEditable ? `<div class="section-actions shared-gallery-actions edit-only">
              <button class="species-page-images-open" data-page-images="gallery" type="button">Bilder hinzufügen oder entfernen</button>
              <button class="species-page-images-open" data-page-images="hero" type="button">Titelbild und Fokus</button>
              <button class="species-page-images-open" data-page-images="overview" type="button">Übersichtsbild, Fokus und Kurztext</button>
            </div>` : ""}
            ${gallery.length ? `<div class="shared-species-gallery">${gallery.map(photo => {
              const url = galleryImageUrl(photo);
              return `<figure>${url ? `<img data-shared-gallery-image src="${escapeHtml(url)}" alt="${escapeHtml(photo.alt)}" loading="lazy" referrerpolicy="no-referrer">` : ""}
                <span class="media-missing"${url ? " hidden" : ""}>Galeriefoto gerade nicht verfügbar.</span>
                <figcaption>${escapeHtml(photo.caption)}</figcaption></figure>`;
            }).join("")}</div>` : '<p>Keine Galeriefotos in dieser Fassung.</p>'}
          </section>` : ""}
        ${issues}
        <section class="issues-section website-hint" data-species-website-hint="${escapeHtml(species.id)}"
          ${renderWebsiteHint(species, state.websitePagesSnapshot, { escapeHtml }) ? "" : "hidden"}>
          ${renderWebsiteHint(species, state.websitePagesSnapshot, { escapeHtml })}
        </section>

        <dialog class="edit-dialog" aria-labelledby="edit-dialog-title">
          <form class="edit-form">
            <header class="edit-dialog-header">
              <div>
                <h3 id="edit-dialog-title">${escapeHtml(species.germanName)} bearbeiten</h3>
                <p>${escapeHtml(species.scientificName)} · Name und automatische Daten werden kontrolliert bearbeitet.</p>
              </div>
              <button class="edit-cancel edit-close" type="button" aria-label="Bearbeiten schließen">×</button>
            </header>

            <section class="manual-edit-section">
              <header>
                <div>
                  <h4>Allgemeine Daten bearbeiten</h4>
                  <p>${shared ? "Grunddaten werden für den Abgleich vorgemerkt. Änderungen an Artname oder Medienordner werden mit dem Projektdienst geprüft." : "Deutscher, englischer und wissenschaftlicher Name sowie Größe, Gewicht und Lebenserwartung werden in der manuellen Artenliste gespeichert."}</p>
                </div>
              </header>

              <div class="edit-fields new-species-fields manual-species-fields">
                <label data-field="germanName">
                  <span>Deutscher Name</span>
                  <input name="germanName" maxlength="160" value="${escapeHtml(species.germanName)}"${shared && !species.sourcePermissions?.canCorrectGermanName ? " readonly" : ""}>
                </label>
                <label data-field="englishName">
                  <span>Englischer Name</span>
                  <input name="englishName" maxlength="160" value="${escapeHtml(species.englishName)}">
                </label>
                <label class="scientific-name-field" data-field="scientificName">
                  <span>Wissenschaftlicher Name</span>
                  <div class="locked-input-row">
                    <input
                      class="scientific-name-input"
                      name="scientificName"
                      maxlength="201"
                      readonly
                      data-unlocked="false"
                      value="${escapeHtml(species.scientificName)}"
                    >
                    <button
                      class="scientific-name-unlock"
                      type="button"
                      title="Wissenschaftlichen Namen entsperren"
                      aria-label="Wissenschaftlichen Namen entsperren"
                      ${shared && !manualEditable ? "disabled" : ""}
                    >🔒</button>
                  </div>
                  <small class="scientific-name-warning" hidden>
                    ${shared ? "Die Vorschau zeigt die Auswirkungen auf Artseiten-Slug und gebundene IUCN-Daten."
                      : "Änderung ändert den URL-Slug und kann sich direkt auf die Website auswirken."}
                  </small>
                </label>
                ${renderManualMeasurementEditor({
                  kind: "size",
                  label: "Größe",
                  parsed: editableSize,
                  units: MANUAL_SIZE_UNITS,
                })}
                ${renderManualMeasurementEditor({
                  kind: "weight",
                  label: "Gewicht",
                  parsed: editableWeight,
                  units: MANUAL_WEIGHT_UNITS,
                })}
                ${renderManualMeasurementEditor({
                  kind: "lifeExpectancy",
                  label: "Lebenserwartung",
                  parsed: editableLifeExpectancy,
                  units: MANUAL_AGE_UNITS,
                })}
              </div>

              <p class="edit-message" hidden></p>

              <section class="edit-preview" hidden>
                <h4>Diff-Vorschau</h4>
                <div class="edit-table-wrap">
                  <table>
                    <thead>
                      <tr><th>Feld</th><th>Vorher</th><th>Nachher</th></tr>
                    </thead>
                    <tbody class="edit-preview-rows"></tbody>
                  </table>
                </div>
                <p class="edit-warning manual-preview-note">
                  ${shared ? "Speichern merkt die Änderung lokal für „Änderungen abgleichen“ vor. Freigabe und Websiteübernahme bleiben eigene Schritte."
                    : "Speichern merkt die Änderung lokal vor. Veröffentlichung erfolgt anschließend über „Änderungen übertragen“."}
                </p>
              </section>
            </section>

            <section class="taxonomy-edit-section">
              <header>
                <div>
                  <h4>Taxonomie bearbeiten</h4>
                  <p>Gattung und Art bleiben an den wissenschaftlichen Namen gekoppelt. Manuelle Fachbezeichnungen bleiben bei Pipeline-Läufen erhalten.</p>
                </div>
                ${species.taxonomy.manuallyEdited ? '<span class="taxonomy-care-state">Manuell angepasst</span>' : ""}
              </header>

              <div class="taxonomy-edit-fields">
                ${[
                  ["Kingdom", "Reich", species.taxonomy.kingdom, false],
                  ["Phylum", "Stamm", species.taxonomy.phylum, false],
                  ["Subphylum", "Unterstamm · optional", species.taxonomy.subphylum === "Unbekannt" ? "" : species.taxonomy.subphylum, true],
                  ["Class", "Klasse", species.taxonomy.className, false],
                  ["Order", "Ordnung", species.taxonomy.order, false],
                  ["Family", "Familie", species.taxonomy.family, false],
                ].map(([key, label, value]) => `
                  <label data-field="${key}">
                    <span>${label}</span>
                    <input data-taxonomy-field="${key}" maxlength="160" value="${escapeHtml(value)}">
                  </label>
                `).join("")}
                <label class="taxonomy-reason-field" data-field="reason">
                  <span>Änderungsgrund</span>
                  <textarea class="taxonomy-reason-input" maxlength="500" rows="2" placeholder="Warum wird die automatische Taxonomie angepasst?">${escapeHtml(species.taxonomy.manualReason || "")}</textarea>
                </label>
              </div>

              <p class="edit-message taxonomy-edit-message" hidden></p>
              <section class="edit-preview taxonomy-edit-preview" hidden>
                <h4>Diff-Vorschau</h4>
                <div class="edit-table-wrap">
                  <table>
                    <thead><tr><th>Feld</th><th>Vorher</th><th>Nachher</th></tr></thead>
                    <tbody class="taxonomy-edit-preview-rows"></tbody>
                  </table>
                </div>
                <p class="edit-warning">${shared ? "Speichern merkt die Änderung vor. Der Artbestand übernimmt sie beim Abgleich."
                  : "Speichern merkt die Änderung lokal vor. Veröffentlichung erfolgt über „Änderungen übertragen“."}</p>
              </section>
              <div class="taxonomy-edit-actions">
                ${species.taxonomy.manuallyEdited && (!shared || species.taxonomy.canRestoreAutomatic)
                  ? '<button class="taxonomy-restore-button" type="button">Automatische Werte wiederherstellen</button>' : ""}
                <button class="taxonomy-preview-button" type="button">Änderungen prüfen</button>
                <button class="taxonomy-save-button" type="button" disabled>Jetzt speichern</button>
              </div>
            </section>

              <section class="portrait-edit-section">
              <header>
                <div>
                  <h4>Artporträt erstellen und importieren</h4>
                  <p>
                    Die App erstellt den Prompt ohne API-Kosten. Das Bild wird selbst in ChatGPT erzeugt,
                    heruntergeladen und anschließend hier geprüft.
                  </p>
                </div>
                <div class="asset-header-actions">
                  <span class="portrait-care-state">
                    ${species.assets.portrait.exists ? "Porträt vorhanden" : "Noch kein Porträt"}
                  </span>
                </div>
              </header>

              <div class="portrait-species-lock">
                <span>Art</span>
                <strong>${escapeHtml(species.germanName)} · ${escapeHtml(species.scientificName)}</strong>
              </div>

              <div class="portrait-options-host"></div>

              <label class="portrait-instructions-field">
                <span>Zusätzliche Hinweise · optional</span>
                <textarea
                  class="portrait-instructions-input"
                  maxlength="800"
                  rows="3"
                  placeholder="z. B. adultes Männchen im Brutkleid; vollständiger Schwanz sichtbar"
                ></textarea>
              </label>

              <div class="portrait-prompt-actions">
                <button class="portrait-prompt-button" type="button">Prompt erstellen</button>
                <button class="portrait-copy-button" type="button" disabled>Prompt kopieren</button>
              </div>

              <details class="portrait-prompt-details" hidden>
                <summary>Prompt anzeigen</summary>
                <pre class="portrait-prompt-preview"></pre>
              </details>

              <label class="asset-file-field portrait-file-field">
                <span>In ChatGPT erzeugtes Bild</span>
                <input
                  class="portrait-file-input"
                  type="file"
                  accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                >
              </label>

              <p class="edit-message portrait-edit-message" hidden></p>

              <section class="portrait-edit-preview" hidden>
                <div class="portrait-compare-grid">
                  <figure>
                    <figcaption>Bisheriges Artporträt</figcaption>
                    <div class="portrait-compare-frame">
                      <img
                        class="portrait-preview-current"
                        alt="Bisheriges Artporträt ${escapeHtml(species.germanName)}"
                      >
                    </div>
                    <p class="portrait-current-meta"></p>
                  </figure>
                  <figure>
                    <figcaption>Neue KI-Vorschau</figcaption>
                    <div class="portrait-compare-frame">
                      <img
                        class="portrait-preview-new"
                        alt="Neue Artporträt-Vorschau ${escapeHtml(species.germanName)}"
                      >
                    </div>
                    <p class="portrait-new-meta"></p>
                  </figure>
                </div>
                <p class="edit-warning">
                  Vor der Übernahme müssen Artmerkmale, Anatomie, Gliedmaßen, Zehen, Flügel, Flossen, Schwanz und
                  Bildränder geprüft werden. Speichern legt <code>portrait.webp</code> und
                  <code>portrait.json</code> an und führt anschließend Commit und Push aus.
                </p>
              </section>

              <div class="portrait-edit-actions">
                ${species.assets.portrait.exists ? `
                  <button class="portrait-keep-button" type="button">Bisheriges Artporträt beibehalten</button>
                ` : ""}
                <button class="portrait-preview-button" type="button">Bild prüfen</button>
                <button class="portrait-save-button" type="button" disabled>Artporträt übernehmen</button>
              </div>
            </section>

            <section class="map-edit-section">
              <header>
                <div>
                  <h4>Verbreitungskarte ersetzen</h4>
                  <p>JPEG- oder PNG-Datei bis 20 MB oder direkter Karten-JPEG-Link. Pflegegrund wird dauerhaft dokumentiert; Quellen-URL ist nur bei Linkimport Pflicht.</p>
                </div>
                <div class="asset-header-actions">
                  ${browserMapUrl ? `
                    <a
                      class="map-browser-link"
                      href="${escapeHtml(browserMapUrl)}"
                      target="_blank"
                      rel="noopener noreferrer"
                    >IUCN-Karte im Browser öffnen</a>
                  ` : ""}
                  <button class="map-auto-search-button" type="button">Automatisch suchen</button>
                  <span class="map-care-state">
                    ${species.assets.map.browserImported ? "IUCN-Browserimport (Nutzerangabe)"
                      : species.assets.map.ownCare || species.assets.map.manuallyAdded ? "Eigene Pflege" : "Automatische Pflege"}
                    ${species.assets.map.manuallyAdded ? " · Geschützt" : ""}
                  </span>
                </div>
              </header>

              <div class="map-edit-fields">
                <label>
                  <span>Herkunft und Pflege dieser neuen Datei</span>
                  <select class="map-care-mode-input">
                    <option value="manual">Eigene/manuell bearbeitete Karte</option>
                    <option value="iucn-browser">Unveränderte IUCN-Karte aus dem Browser (eigene Bestätigung)</option>
                  </select>
                  <small>Keine technische Herkunftsprüfung. Beide Varianten bleiben vor automatischem Ersatz geschützt.</small>
                </label>
                <label class="asset-file-field map-file-field">
                  <span>Gespeicherte Karte für ${escapeHtml(species.germanName)}</span>
                  <input class="map-file-input" type="file" accept=".jpg,.jpeg,.png,image/jpeg,image/png">
                  <small>JPEG/PNG hier hineinziehen oder auswählen · bis 20 MB. Prüfung startet automatisch.</small>
                  <small class="map-file-status" role="status" aria-live="polite">Noch keine Datei ausgewählt.</small>
                </label>
                <label class="asset-reason-field map-reason-field">
                  <span>Pflegegrund</span>
                  <textarea
                    class="map-reason-input"
                    maxlength="500"
                    rows="2"
                    placeholder="Warum wird diese Karte manuell gepflegt?"
                  >${escapeHtml(species.assets.map.manualReason || "")}</textarea>
                </label>
                <label class="map-source-field">
                  <span>Quellen-URL</span>
                  <input
                    class="map-source-input"
                    type="url"
                    maxlength="2000"
                    placeholder="Quellenadresse der Karte (bei Dateiimport optional)"
                    value="${escapeHtml(species.assets.map.source || "")}"
                  >
                </label>
              </div>

              <p class="edit-message map-edit-message" role="status" aria-live="polite" hidden></p>

              <section class="map-edit-preview" hidden>
                <div class="map-compare-grid">
                  <figure>
                    <figcaption>Bisherige Karte</figcaption>
                    <div class="map-compare-frame">
                      <img class="map-preview-current" alt="Bisherige Karte ${escapeHtml(species.germanName)}">
                    </div>
                    <p class="map-current-meta"></p>
                  </figure>
                  <figure>
                    <figcaption>Neue Karte</figcaption>
                    <div class="map-compare-frame">
                      <img class="map-preview-new" alt="Neue Karte ${escapeHtml(species.germanName)}">
                    </div>
                    <p class="map-new-meta"></p>
                  </figure>
                </div>
                <p class="edit-warning">
                  Speichern ersetzt <code>map.jpg</code>, legt ein lokales Backup an, aktiviert den manuellen
                  Pipeline-Schutz. Veröffentlicht wird anschließend mit „Änderungen übertragen“.
                </p>
              </section>

              <div class="map-edit-actions">
                <button class="map-preview-button" type="button">Karte prüfen</button>
                <button class="map-save-button" type="button" disabled>Karte ersetzen</button>
              </div>
            </section>

            <section class="sound-edit-section">
              <header>
                <div>
                  <h4>Sound und Credits ersetzen</h4>
                  <p>MP3 und Credits werden nur gemeinsam gespeichert. Die Lizenz bleibt eine manuelle Prüfentscheidung.</p>
                </div>
                <div class="asset-header-actions">
                  ${!species.assets.sound.manuallyAdded ? `
                    <button class="sound-auto-search-button" type="button">
                      ${species.assets.sound.exists ? "Alternative suchen" : "Automatisch suchen"}
                    </button>
                  ` : ""}
                  <button class="sound-reset-rejections-button" type="button">Abgelehnte Soundquellen wieder zulassen …</button>
                  <span class="sound-care-state">
                    ${species.assets.sound.manuallyAdded ? "Manuell geschützt" : "Automatische Pflege"}
                  </span>
                </div>
              </header>

              <div class="sound-species-lock">
                <span>Art</span>
                <strong>${escapeHtml(species.germanName)} · ${escapeHtml(species.scientificName)}</strong>
              </div>

              ${species.assets.sound.exists ? `
                <section class="current-sound-preview">
                  <div>
                    <strong>Aktueller Sound</strong>
                    <span>${escapeHtml(species.isNcSound ? "NC-Lizenz" : "frei/akzeptiert")}</span>
                  </div>
                  <div class="current-sound-media">
                    ${species.assets.spectrogram.exists
                      ? `<button class="sound-editor-timeline" type="button" aria-label="Im Spektrogramm zur Position springen">
                          <img class="current-sound-spectrogram" src="${escapeHtml(spectrogramUrl)}" alt="Spektrogramm des aktuellen Sounds">
                          <span class="audio-progress-marker sound-editor-marker" aria-hidden="true"></span>
                        </button>`
                      : `<span class="sound-spectrogram-missing">Kein Spektrogramm vorhanden</span>`}
                    <audio class="current-sound-audio" controls preload="metadata" src="${escapeHtml(soundUrl)}"></audio>
                    <div class="sound-editor-position-controls">
                      <button type="button" data-sound-position-step="-0.1" aria-label="0,10 Sekunden zurück und kurz anhören">−0,10 s</button>
                      <output class="sound-editor-position">0,00 s</output>
                      <button type="button" data-sound-position-step="0.1" aria-label="0,10 Sekunden vor und kurz anhören">+0,10 s</button>
                    </div>
                  </div>
                </section>

                <section class="sound-segment-editor">
                  <header>
                    <div>
                      <h5>Sound zuschneiden</h5>
                      <p>Ein oder mehrere Abschnitte festlegen. Mehrere Abschnitte werden in der angezeigten Reihenfolge zusammengesetzt.</p>
                    </div>
                    <button class="sound-segment-add" type="button">Abschnitt hinzufügen</button>
                  </header>
                  <div class="sound-segment-list">
                    <div class="sound-segment-row">
                      <strong>Abschnitt 1</strong>
                      <label>
                        <span>Start (Sekunden)</span>
                        <input class="sound-segment-start" type="number" min="0" step="0.01" inputmode="decimal" value="0">
                      </label>
                      <button class="sound-segment-use-start" type="button">Aktuelle Position</button>
                      <label>
                        <span>Ende (Sekunden)</span>
                        <input class="sound-segment-end" type="number" min="0" step="0.01" inputmode="decimal" placeholder="Soundende">
                      </label>
                      <button class="sound-segment-use-end" type="button">Aktuelle Position</button>
                      <button class="sound-segment-remove danger" type="button" disabled>Entfernen</button>
                    </div>
                  </div>
                  <div class="sound-segment-actions">
                    <button class="sound-segment-preview-button" type="button">Schnittvorschau erstellen</button>
                  </div>
                </section>
              ` : ""}

              <div class="sound-edit-fields">
                <label class="asset-file-field sound-file-field">
                  <span>Neue MP3-Datei</span>
                  <input class="sound-file-input" type="file" accept=".mp3,audio/mpeg">
                </label>
                <label class="asset-reason-field sound-reason-field">
                  <span>Pflegegrund</span>
                  <textarea
                    class="sound-reason-input"
                    maxlength="500"
                    rows="2"
                    placeholder="Warum wird dieser Sound manuell gepflegt?"
                  >${escapeHtml(species.assets.sound.manualReason || "")}</textarea>
                </label>
                <label class="sound-recordist-field">
                  <span>Aufnahme / Urheber</span>
                  <input
                    class="sound-credit-input"
                    name="soundRecordist"
                    maxlength="500"
                    value="${escapeHtml(species.credits?.recordist || "")}"
                  >
                </label>
                <label class="sound-source-field">
                  <span>Quelle</span>
                  <input
                    class="sound-credit-input"
                    name="soundSource"
                    maxlength="500"
                    placeholder="z. B. xeno-canto.org"
                    value="${escapeHtml(species.credits?.source || "")}"
                  >
                </label>
                <label class="sound-url-field">
                  <span>Original-URL</span>
                  <input
                    class="sound-credit-input"
                    name="soundUrl"
                    type="url"
                    maxlength="2000"
                    placeholder="https://…"
                    value="${escapeHtml(species.credits?.url || "")}"
                  >
                </label>
                <label class="sound-license-field">
                  <span>Lizenz-URL</span>
                  <input
                    class="sound-credit-input"
                    name="soundLicense"
                    type="url"
                    maxlength="2000"
                    placeholder="https://creativecommons.org/…"
                    value="${escapeHtml(species.credits?.license || "")}"
                  >
                </label>
                <label class="sound-country-field">
                  <span>Land</span>
                  <input
                    class="sound-credit-input"
                    name="soundCountry"
                    maxlength="240"
                    value="${escapeHtml(species.credits?.country || "")}"
                  >
                </label>
                <label class="sound-location-field">
                  <span>Ort</span>
                  <input
                    class="sound-credit-input"
                    name="soundLocation"
                    maxlength="500"
                    value="${escapeHtml(species.credits?.location || "")}"
                  >
                </label>
                <label class="sound-quality-field">
                  <span>Qualität</span>
                  <input
                    class="sound-credit-input"
                    name="soundQuality"
                    maxlength="120"
                    value="${escapeHtml(species.credits?.quality || "")}"
                  >
                </label>
                <label class="sound-notes-field">
                  <span>Notizen</span>
                  <textarea
                    class="sound-credit-input"
                    name="soundNotes"
                    maxlength="2000"
                    rows="2"
                  >${escapeHtml(species.credits?.notes || "")}</textarea>
                </label>
              </div>

              <p class="edit-message sound-edit-message" hidden></p>

              <section class="sound-edit-preview" hidden>
                <div class="sound-compare-grid">
                  <figure>
                    <figcaption>Bisheriger Sound</figcaption>
                    <img class="sound-preview-spectrogram sound-preview-current-spectrogram" alt="Spektrogramm des bisherigen Sounds" hidden>
                    <audio class="sound-preview-current" controls preload="metadata"></audio>
                    <p class="sound-current-meta"></p>
                  </figure>
                  <figure>
                    <figcaption>Neuer Sound</figcaption>
                    <img class="sound-preview-spectrogram sound-preview-new-spectrogram" alt="Spektrogramm des neuen Sounds" hidden>
                    <audio class="sound-preview-new" controls preload="metadata"></audio>
                    <p class="sound-new-meta"></p>
                  </figure>
                </div>
                <span class="sound-license-state"></span>
                <dl class="data-list sound-credits-preview"></dl>
                <p class="edit-warning">
                  Speichern sichert das bisherige Soundpaket und ersetzt <code>sound.mp3</code>,
                  <code>credits.json</code> und <code>spectrogram.webp</code> gemeinsam. Das neue Spektrogramm wird
                  automatisch erzeugt und über SHA-256 mit dem Sound verknüpft.
                </p>
              </section>

              <div class="sound-edit-actions">
                ${species.assets.sound.exists ? `
                  <button class="sound-reject-current-button danger" type="button">
                    Aktuellen Sound ablehnen
                  </button>
                ` : ""}
                <button class="sound-preview-button" type="button">Sound und Credits prüfen</button>
                <button class="sound-save-button" type="button" disabled>Sound und Credits ersetzen</button>
              </div>
            </section>

            <div class="edit-actions manual-edit-actions">
              <button class="edit-cancel" type="button">Abbrechen</button>
              <button class="edit-preview-button" type="submit">Änderungen prüfen</button>
              <button class="edit-save-button" type="button" disabled>Jetzt speichern</button>
            </div>
          </form>
        </dialog>

        ${species.inInput ? `
          <dialog class="edit-dialog delete-dialog" aria-labelledby="delete-dialog-title">
            <form class="edit-form delete-form">
              <header class="edit-dialog-header">
                <div>
                  <h3 id="delete-dialog-title">${escapeHtml(species.germanName)} löschen</h3>
                  <p>${escapeHtml(species.scientificName)}</p>
                </div>
                <button class="edit-close delete-cancel" type="button" aria-label="Dialog schließen">×</button>
              </header>
              <p class="edit-message delete-message" hidden></p>
              <div class="delete-effects"></div>
              <label class="delete-assets-option">
                <input class="delete-assets-now" type="checkbox">
                <span>Zugehörige generierte Daten und Assets sofort dauerhaft löschen</span>
              </label>
              <p class="edit-warning delete-assets-warning"></p>
              <div class="edit-actions">
                <button class="delete-cancel" type="button">Abbrechen</button>
                <button class="delete-confirm danger" type="submit" disabled>Aus Artenliste entfernen</button>
              </div>
            </form>
          </dialog>
        ` : ""}

        ${shared ? `<dialog class="edit-dialog species-approval-dialog" aria-labelledby="species-approval-title">
          <div class="edit-form">
            <header class="edit-dialog-header">
              <h3 id="species-approval-title">Art intern freigeben</h3>
              <button class="edit-close species-approval-close" type="button" aria-label="Freigabeansicht schließen">×</button>
            </header>
            <p>Die geprüfte Fassung wird für Projektleser und das Nachschlagewerk freigegeben.</p>
            <p>Artseiten-Endfreigabe und Übernahme in Squarespace bleiben eigene Schritte.</p>
            <p class="edit-message info species-approval-message" role="status"></p>
            <div class="species-approval-content"></div>
            <div class="edit-actions">
              <button class="species-approval-close" type="button">Fenster schließen</button>
              <button class="edit-preview-button species-approval-preview" type="button">Erneut prüfen</button>
              <button class="edit-save-button species-approval-confirm" type="button" disabled>Geprüfte Fassung intern freigeben</button>
            </div>
          </div>
        </dialog>` : ""}

        ${shared && species.approval === "approved" && species.approvedRevision === species.revision ? `
          <dialog class="edit-dialog species-issue-dialog" aria-labelledby="species-issue-title">
            <form class="edit-form species-issue-form">
              <header class="edit-dialog-header">
                <h3 id="species-issue-title">Fehler melden · ${escapeHtml(species.germanName)}</h3>
                <button class="edit-close species-issue-close" type="button" aria-label="Fenster schließen">×</button>
              </header>
              <div class="edit-fields">
                <label><span>Was ist dir aufgefallen?</span><textarea name="message" maxlength="2000" rows="5" required></textarea></label>
                <label><span>E-Mail-Adresse für Rückfragen</span><input name="contactEmail" type="email" maxlength="254" required></label>
              </div>
              <p>Die Redaktion erhält deine Meldung und die Kontaktadresse für Rückfragen.</p>
              <p class="edit-message info species-issue-message" role="status"></p>
              <div class="edit-actions">
                <button class="species-issue-close" type="button">Fenster schließen</button>
                <button class="edit-save-button" type="submit">Meldung senden</button>
              </div>
            </form>
          </dialog>` : ""}
        ${shared && species.sourcePermissions?.canEditManual ? `
          <dialog class="edit-dialog species-issue-list-dialog" aria-labelledby="species-issue-list-title">
            <div class="edit-form">
              <header class="edit-dialog-header">
                <h3 id="species-issue-list-title">Fehlermeldungen</h3>
                <button class="edit-close species-issue-list-close" type="button" aria-label="Fenster schließen">×</button>
              </header>
              <p class="edit-message info species-issue-list-message" role="status"></p>
              <ul class="species-issue-list-items"></ul>
              <div class="edit-actions">
                <button class="species-issue-list-close" type="button">Fenster schließen</button>
                <button class="edit-preview-button species-issue-list-next" type="button" hidden>Weitere Meldungen laden</button>
              </div>
            </div>
          </dialog>` : ""}

        ${species.assets.map.exists ? `
          <dialog class="map-lightbox" aria-label="Vergrößerte Verbreitungskarte ${escapeHtml(species.germanName)}">
            <button class="map-lightbox-close" type="button" aria-label="Vergrößerte Karte schließen">×</button>
            <img${species.assets.map.projectContent ? ' loading="lazy"' : ""} src="${escapeHtml(detailMapUrl)}" alt="${escapeHtml(`Verbreitungskarte ${species.germanName}`)}">
          </dialog>
        ` : ""}

        ${species.assets.portrait.exists ? `
          <dialog class="map-lightbox portrait-lightbox" aria-label="Vergrößertes Artporträt ${escapeHtml(species.germanName)}">
            <button class="map-lightbox-close portrait-lightbox-close" type="button" aria-label="Artporträt schließen">×</button>
            <img
              ${species.assets.portrait.projectContent ? 'loading="lazy"' : ""}
              src="${escapeHtml(detailPortraitUrl)}"
              alt="${escapeHtml(`Illustriertes Artporträt ${species.germanName}`)}"
            >
          </dialog>
        ` : ""}
      `;

      setupAudioPlayer();
      setupMapZoom();
      setupPortraitZoom();
      if (shared) {
        bindSharedArtActions(elements.detailPanel, state);
        bindSharedMediaStatus(elements.detailPanel, species.assets);
        bindSharedGalleryImages(elements.detailPanel);
      }
      setupSpeciesEditor(species);
      setupSpeciesApproval(species);
      setupSpeciesPagePreparation(species);
      if (!shared) { setupSpeciesRefresh(species); setupSpeciesDelete(species); }
    }

    return renderDetail;
  }

  global.SpeciesExplorerDetailView = Object.freeze({
    createDetailViewRenderer,
  });
})(globalThis);
