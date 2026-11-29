(function initializeSpeciesExplorerMedia(global) {
  "use strict";

  function formatTime(value) {
    if (!Number.isFinite(value) || value < 0) return "0:00";
    const minutes = Math.floor(value / 60);
    const seconds = Math.floor(value % 60);
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
  }

  function resetScrollableToTop(element, requestFrame = global.requestAnimationFrame) {
    if (!element) return;
    element.scrollTop = 0;
    element.scrollLeft = 0;
    if (typeof requestFrame !== "function") return;
    requestFrame(() => {
      element.scrollTop = 0;
      element.scrollLeft = 0;
    });
  }

  function createMediaRenderers({
    escapeHtml,
    formatBytes,
    versionedAssetUrl,
  } = {}) {
    for (const [name, dependency] of Object.entries({ escapeHtml, formatBytes, versionedAssetUrl })) {
      if (typeof dependency !== "function") {
        throw new TypeError(`Medienanzeige benötigt ${name} als Funktion.`);
      }
    }

    function inlineEditButton(section, sharedMedia = null) {
      const localClass = sharedMedia ? "" : " edit-species-open";
      const binding = sharedMedia
        ? `data-shared-media-edit="${escapeHtml(sharedMedia.mode)}" aria-label="${escapeHtml(sharedMedia.label)}"`
        : `data-edit-section="${escapeHtml(section)}"`;
      return `
        <button class="inline-edit-open${localClass} edit-only" type="button" ${binding}>
          Bearbeiten
        </button>
      `;
    }

    function inlineDeleteButton(assetType, label, shared = false) {
      return `
        <button class="inline-delete-open ${escapeHtml(assetType)}-delete-button danger edit-only" type="button"
          ${shared ? `data-shared-media-maintenance="delete" data-asset-type="${escapeHtml(assetType)}" disabled` : ""}>
          ${escapeHtml(label)}
        </button>
      `;
    }

    function inlineRestoreButton(assetType, backup = null, shared = false) {
      const hasBackup = backup?.exists === true;
      const title = hasBackup
        ? `Letzte lokale Sicherung wiederherstellen (${formatBytes(backup.bytes || 0)})`
        : shared ? "Gemeinsamen Sicherungsstand prüfen" : "Keine lokale Sicherung vorhanden";
      return `
        <button
          class="inline-restore-open ${escapeHtml(assetType)}-restore-button edit-only${hasBackup ? " available" : ""}"
          type="button"
          data-asset-type="${escapeHtml(assetType)}"
          ${shared ? 'data-shared-media-maintenance="restore"' : ""}
          title="${escapeHtml(title)}"
          ${hasBackup ? "" : "disabled"}
        >
          Wiederherstellen
        </button>
      `;
    }

    function sectionActions(
      editSection = "",
      deleteAssetType = "",
      deleteLabel = "",
      restoreAssetType = "",
      restoreBackup = null,
      sharedMedia = null,
    ) {
      const actions = [];
      if (sharedMedia) {
        actions.push(inlineEditButton("", sharedMedia));
        if (restoreAssetType) actions.push(inlineRestoreButton(restoreAssetType, null, true));
        if (deleteAssetType && deleteLabel) actions.push(inlineDeleteButton(deleteAssetType, deleteLabel, true));
      } else {
        if (editSection) actions.push(inlineEditButton(editSection));
        if (restoreAssetType) actions.push(inlineRestoreButton(restoreAssetType, restoreBackup));
        if (deleteAssetType && deleteLabel) actions.push(inlineDeleteButton(deleteAssetType, deleteLabel));
      }
      return actions.length ? `<div class="section-heading-actions edit-only">${actions.join("")}</div>` : "";
    }

    function mapPanel(asset, alt, editSection = "", sharedEditing = false) {
      const mapUrl = versionedAssetUrl(asset.url, asset);
      const content = asset.exists
        ? `
          <button class="map-zoom-trigger" type="button" aria-label="Verbreitungskarte vergrößern">
            <img class="map-image"${asset.projectContent ? " data-project-media" : ""} src="${escapeHtml(mapUrl)}" alt="${escapeHtml(alt)}">
            <span class="map-zoom-hint">Vergrößern</span>
          </button>
        `
        : `<span class="media-missing">Nicht vorhanden</span>`;
      return `
        <section class="map-panel">
          <div class="section-heading">
            <h3 class="section-title">Verbreitungskarte${asset.exists ? ` · ${formatBytes(asset.bytes)}` : ""}</h3>
            ${sectionActions(
              editSection,
              (editSection || sharedEditing) && asset.exists ? "map" : "",
              "Karte löschen",
              editSection || sharedEditing ? "map" : "",
              asset.backup,
              sharedEditing ? { mode: "map-file", label: "Verbreitungskarte bearbeiten" } : null,
            )}
          </div>
          <div class="map-frame">${content}</div>
        </section>
      `;
    }

    function speciesImagePanel(species, sharedEditing = false) {
      const portrait = species.assets.portrait;
      const sharedMedia = sharedEditing ? { mode: "portrait-file", label: "Artporträt bearbeiten" } : null;
      if (portrait?.exists) {
        const portraitUrl = versionedAssetUrl(portrait.url, portrait);
        return `
          <section class="species-image-panel">
            <div class="section-heading">
              <h3 class="section-title">Artporträt · ${formatBytes(portrait.bytes)}</h3>
              ${sectionActions(
                species.inInput ? "portrait" : "",
                species.inInput || sharedEditing ? "portrait" : "",
                "Artporträt löschen",
                species.inInput || sharedEditing ? "portrait" : "",
                portrait.backup,
                sharedMedia,
              )}
            </div>
            <button class="portrait-zoom-trigger" type="button" aria-label="Artporträt vergrößern">
              <img
                class="species-portrait-image"
                ${portrait.projectContent ? "data-project-media" : ""}
                src="${escapeHtml(portraitUrl)}"
                alt="${escapeHtml(`Illustriertes Artporträt ${species.germanName}`)}"
              >
              <span class="map-zoom-hint">Vergrößern</span>
            </button>
          </section>
        `;
      }
      return `
        <section class="species-image-panel">
          <div class="section-heading">
            <h3 class="section-title">Artporträt</h3>
            ${sectionActions(
              species.inInput ? "portrait" : "",
              "",
              "",
              species.inInput || sharedEditing ? "portrait" : "",
              portrait?.backup,
              sharedMedia,
            )}
          </div>
          <div class="species-image-placeholder">
            <strong>${escapeHtml(species.germanName)}</strong>
            <span>Noch kein geprüftes Artporträt vorhanden</span>
          </div>
        </section>
      `;
    }

    return Object.freeze({
      inlineEditButton,
      inlineDeleteButton,
      inlineRestoreButton,
      sectionActions,
      mapPanel,
      speciesImagePanel,
    });
  }

  function bindAudioPlayer({
    root,
    requestFrame = global.requestAnimationFrame,
    cancelFrame = global.cancelAnimationFrame,
  } = {}) {
    const audio = root?.querySelector?.(".explorer-audio");
    if (!audio) return null;

    const playButton = root.querySelector(".audio-play-toggle");
    const visual = root.querySelector(".audio-visual");
    const marker = root.querySelector(".audio-progress-marker");
    const time = root.querySelector(".audio-time");
    const volume = root.querySelector(".audio-volume");
    if (!playButton || !visual || !marker || !time || !volume) return null;

    const scheduleFrame = typeof requestFrame === "function" ? requestFrame : () => 0;
    const cancelScheduledFrame = typeof cancelFrame === "function" ? cancelFrame : () => {};
    let animationFrame = 0;
    let destroyed = false;
    let pendingSeek = null;

    const updateProgress = () => {
      const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
      const progress = duration > 0 ? Math.min(1, Math.max(0, audio.currentTime / duration)) : 0;
      marker.style.left = `${progress * 100}%`;
      time.textContent = `${formatTime(audio.currentTime)} / ${formatTime(duration)}`;
    };

    const animate = () => {
      if (destroyed) return;
      updateProgress();
      if (!audio.paused && !audio.ended) animationFrame = scheduleFrame(animate);
    };

    const updatePlayState = () => {
      if (destroyed) return;
      const playing = !audio.paused && !audio.ended;
      playButton.textContent = playing ? "Ⅱ" : "▶";
      playButton.setAttribute("aria-label", playing ? "Pause" : "Abspielen");
      playButton.classList.toggle("playing", playing);
      cancelScheduledFrame(animationFrame);
      if (playing) animationFrame = scheduleFrame(animate);
      else updateProgress();
    };

    const togglePlayback = async () => {
      if (audio.paused || audio.ended) {
        try {
          await audio.play();
        } catch {
          updatePlayState();
        }
      } else {
        audio.pause();
      }
    };

    const applyPendingSeek = () => {
      if (!pendingSeek || !Number.isFinite(audio.duration) || audio.duration <= 0) return false;
      const { fraction, seconds } = pendingSeek;
      const base = fraction === null ? audio.currentTime : fraction * audio.duration;
      pendingSeek = null;
      audio.currentTime = Math.min(audio.duration, Math.max(0, base + seconds));
      return true;
    };

    const updateDuration = () => {
      if (destroyed) return;
      applyPendingSeek();
      updateProgress();
    };

    const clearPendingSeek = () => { pendingSeek = null; };

    const seekFromPointer = async (event) => {
      if (destroyed) return;
      const rect = visual.getBoundingClientRect();
      if (!rect.width) return;
      const progress = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      pendingSeek = { fraction: progress, seconds: 0 };
      updateDuration();
      if (pendingSeek && audio.preload === "none") audio.preload = "metadata";
      try {
        await audio.play();
      } catch {
        updatePlayState();
      }
    };

    const onVisualKeydown = (event) => {
      if (destroyed) return;
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        togglePlayback();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const direction = event.key === "ArrowLeft" ? -1 : 1;
        pendingSeek ??= { fraction: null, seconds: 0 };
        pendingSeek.seconds += direction * 5;
        updateDuration();
        if (pendingSeek && audio.preload === "none") {
          audio.preload = "metadata";
          audio.load();
        }
      }
    };

    const onVolumeInput = () => {
      audio.volume = Number(volume.value);
    };

    playButton.addEventListener("click", togglePlayback);
    visual.addEventListener("click", seekFromPointer);
    visual.addEventListener("keydown", onVisualKeydown);
    volume.addEventListener("input", onVolumeInput);
    audio.addEventListener("loadedmetadata", updateDuration);
    audio.addEventListener("durationchange", updateDuration);
    audio.addEventListener("error", clearPendingSeek);
    audio.addEventListener("timeupdate", updateProgress);
    audio.addEventListener("play", updatePlayState);
    audio.addEventListener("pause", updatePlayState);
    audio.addEventListener("ended", updatePlayState);
    updatePlayState();

    return () => {
      if (destroyed) return;
      destroyed = true;
      clearPendingSeek();
      cancelScheduledFrame(animationFrame);
      playButton.removeEventListener?.("click", togglePlayback);
      visual.removeEventListener?.("click", seekFromPointer);
      visual.removeEventListener?.("keydown", onVisualKeydown);
      volume.removeEventListener?.("input", onVolumeInput);
      audio.removeEventListener?.("loadedmetadata", updateDuration);
      audio.removeEventListener?.("durationchange", updateDuration);
      audio.removeEventListener?.("error", clearPendingSeek);
      audio.removeEventListener?.("timeupdate", updateProgress);
      audio.removeEventListener?.("play", updatePlayState);
      audio.removeEventListener?.("pause", updatePlayState);
      audio.removeEventListener?.("ended", updatePlayState);
      audio.pause?.();
      audio.removeAttribute?.("src");
      audio.load?.();
    };
  }

  function bindImageZoom({
    root,
    triggerSelector,
    dialogSelector,
    closeSelector,
    createDialogController,
    bodyClass = "explorer-modal-open",
  } = {}) {
    if (typeof createDialogController !== "function") {
      throw new TypeError("Bildzoom benötigt createDialogController als Funktion.");
    }
    const trigger = root?.querySelector?.(triggerSelector);
    const dialog = root?.querySelector?.(dialogSelector);
    const closeButton = root?.querySelector?.(closeSelector);
    if (!trigger || !dialog || !closeButton) return null;

    const controller = createDialogController({
      dialog,
      closeButtons: [closeButton],
      bodyClass,
    });
    const open = () => {
      resetScrollableToTop(dialog);
      controller.open();
      resetScrollableToTop(dialog);
    };
    trigger.addEventListener("click", open);

    return () => {
      trigger.removeEventListener?.("click", open);
      controller.close("cleanup");
      controller.destroy();
    };
  }

  function projectMediaUrl(species, role, { cached = false } = {}) {
    const slot = { map: "map.jpg", sound: "sound.mp3", spectrogram: "spectrogram.webp", portrait: "portrait.webp" }[role];
    if (!slot || species?.source !== "shared-project" || !(species.assets?.[role]?.projectFileBound || cached && species.assets?.[role]?.availableOnline)
      || !species.sourceScope || !species.revision || !species.editRevision) return "";
    const query = new URLSearchParams({ scope: species.sourceScope, revision: species.revision, stamp: species.editRevision });
    if (cached) query.set("cache", "local");
    return `/api/shared-project/species/${encodeURIComponent(species.id)}/normal-content/${slot}?${query}`;
  }

  global.SpeciesExplorerMedia = Object.freeze({
    formatTime,
    resetScrollableToTop,
    createMediaRenderers,
    bindAudioPlayer,
    bindImageZoom,
    projectMediaUrl,
  });
})(globalThis);
