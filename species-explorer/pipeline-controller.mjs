import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { extname, join, resolve, sep } from "node:path";
import { buildPipelinePlan } from "../scripts/pipeline-selection.mjs";
import { isMapProtected } from "../scripts/map-provenance.mjs";
import { buildCleanupPlan } from "../scripts/species-cleanup.mjs";
import { cleanupManagedExplorerTemp } from "./temp-retention.mjs";
import { prunePipelineLogs } from "./asset-backups.mjs";
import {
  publicCleanupPlan,
  publicPipelinePlan,
  sanitizeAssetName,
} from "./species-model.mjs";
import { synchronizeManualMapDocumentation } from "./manual-map-documentation.mjs";
import { formatSpectrogramPipelineLog, formatPipelineSummary, createPipelineTextReader } from "./pipeline-log.mjs";
import { checkPipelinePublication } from "./pipeline-publication-check.mjs";
import { checkProjectPublicationSources } from "./project-publication-check.mjs";
import { PUBLIC_SPECIES_ALIASES_FILE } from "./species-content/public-identity.mjs";
import { isNonCommercialLicense } from "./media-assets.mjs";
import { closeActiveFileStreams, sendFile, sendText } from "./http-routing.mjs";
import { isPathInside } from "./request-security.mjs";
import { childProcessEnvironment } from "./child-process-environment.mjs";
import { normalizeSoundRejectionKey } from "../scripts/sound-rejection-key.mjs";

export function createPipelineController({
  repoRoot,
  speciesListPath,
  assetOverridesPath,
  assessmentIdsPath,
  manualMapOverridesPath,
  pipelineLogDir,
  pipelineAssetBackupRoot,
  pendingAssetReviewPath,
  previewTokens,
  previewTokenTtlMs,
  pipelineLogLineLimit,
  runtime,
  getModel,
  refreshModel,
  cleanupPreviewTokens,
  readPendingProjectChanges,
  sharedWebsiteReleaseState,
  sharedWebsiteReleaseAuthority,
  readSharedWebsiteBindings = async () => ({ bindings: [], fingerprint: null }),
  confirmSharedWebsiteBindings,
  readWebsitePublication,
  recordWebsitePublication,
  finishWebsitePublication,
  resumeReviewedWebsiteCommit,
  assertReviewedWebsiteDestination,
  prepareReviewedWebsiteCommit,
  finalizeReviewedWebsiteCommit,
  verifiedWebsiteCommit,
  pendingAssetSpeciesFromFiles,
  isPipelineActive,
  isBackupActive,
  isAssetWriteActive,
  hashText,
  compactTimestamp,
  readJson,
  spawnProcess = spawn,
  checkPublicationSources = checkProjectPublicationSources,
  creationSessions,
  abortCreation,
}) {
  let activeSharedWebsiteRelease = null;
  let websiteRecoveryActive = false;
  const unfinishedWebsite = () => Object.assign(new Error("Eine frühere Website-Übertragung ist noch offen. Bitte im gemeinsamen Bestand „Website-Übernahme prüfen“ öffnen."), { statusCode: 409 });

  async function checkSharedWebsiteSource(scope, recorded = false) {
    const { bindings, fingerprint, publicationPending } = await readSharedWebsiteBindings();
    if (publicationPending && !recorded) throw unfinishedWebsite();
    const authority = await sharedWebsiteReleaseAuthority(scope, bindings);
    return { authority, bindingFingerprint: fingerprint, hasSharedBindings: bindings.length > 0 };
  }

  async function assertLocalPublicationAllowed() {
    const { bindings, publicationPending } = await readSharedWebsiteBindings();
    if (publicationPending) throw unfinishedWebsite();
    if (bindings.length) {
      throw Object.assign(new Error("Auf diesem PC warten übernommene gemeinsame Artfassungen auf ihre Freigabe. Bitte im gemeinsamen Bestand „Website-Übernahme prüfen“ öffnen."), { statusCode: 409 });
    }
  }

  async function recoverWebsitePublication(scope) {
    if (!readWebsitePublication) return null;
    if (websiteRecoveryActive) throw unfinishedWebsite();
    websiteRecoveryActive = true;
    try {
      const pending = await readWebsitePublication();
      if (!pending) return null;
      const { bindings, fingerprint } = await readSharedWebsiteBindings();
      if (fingerprint !== pending.fingerprint) throw unfinishedWebsite();
      // Git may already contain this authorized commit. Check who can reconcile it, without requiring the historical art revision to remain current.
      await sharedWebsiteReleaseAuthority(scope, bindings, false);
      const outcome = await resumeReviewedWebsiteCommit(pending.state, pending.commit);
      if (outcome !== "confirmed" && outcome !== "not-published") throw unfinishedWebsite();
      await finishWebsitePublication(pending.fingerprint, pending.commit, { published: outcome === "confirmed" });
      return outcome;
    } finally { websiteRecoveryActive = false; }
  }

  async function checkSharedWebsiteRelease(scope, plan) {
    if (!/^[a-f0-9]{64}$/.test(scope) || plan.mode !== "transfer" || plan.targetCount || plan.pendingCreationTransfers?.length
        || plan.pendingFileError || !sharedWebsiteReleaseState || !sharedWebsiteReleaseAuthority
        || !prepareReviewedWebsiteCommit || !finalizeReviewedWebsiteCommit || !verifiedWebsiteCommit) {
      throw Object.assign(new Error("Vor der Website-Übertragung müssen alle Änderungen fertig vorbereitet sein. Offene lokale Artanlagen und noch nicht übernommene Eingabewerte zuerst prüfen."), { statusCode: 409 });
    }
    const source = await checkSharedWebsiteSource(scope);
    const state = await sharedWebsiteReleaseState();
    if (!state.files.length) throw Object.assign(new Error("Es liegen keine vorbereiteten Website-Daten zur Übertragung vor."), { statusCode: 409 });
    return { scope, ...source, state };
  }

  async function assertSharedWebsiteRelease(review, plan) {
    if (JSON.stringify(await checkSharedWebsiteRelease(review.scope, plan)) !== JSON.stringify(review)) {
      throw Object.assign(new Error("Projektanmeldung, geprüfte Dateien oder Git-Ausgangspunkt wurden geändert. Bitte die Website-Übertragung erneut prüfen."), { statusCode: 409 });
    }
  }

  async function assertActiveCreation() {
    if (runtime.state.creationId && creationSessions) {
      // An accepted review finishes its write block and checkpoint before honoring a later abort request.
      await creationSessions.assertActive(runtime.state.creationId, runtime.state.targets?.[0]?.slug,
        { allowAbortRequested: runtime.assetReviewSaving === true });
    }
  }
  async function assertFreshPipelineTargets() {
    await assertActiveCreation();
    if (["cleanup", "transfer"].includes(runtime.state.mode)) return;
    const input = JSON.parse(await readFile(speciesListPath, "utf8"));
    for (const target of runtime.state.targets ?? []) {
      const entry = input.find((item) => `${item.genus}${item.species}`.toLowerCase() === String(target.slug).toLowerCase());
      if (!entry || sanitizeAssetName(entry.german) !== target.safeName) {
        throw Object.assign(new Error("Die Art dieser Prüfung wurde gelöscht oder geändert. Die veraltete Prüfung kann nicht mehr gespeichert oder veröffentlicht werden."), { statusCode: 409 });
      }
    }
    for (const asset of runtime.state.reviewAssets ?? []) {
      if (!input.some((item) => sanitizeAssetName(item.german) === asset.safeName)) {
        throw Object.assign(new Error("Die Art der Medienprüfung wurde gelöscht. Es wurden keine Pflegeeinträge gespeichert."), { statusCode: 409 });
      }
    }
  }

  async function creationAbortRequested() { return await creationSessions?.isAbortRequested(runtime.state.creationId) === true; }
  async function readPipelinePlan(mode, targetSlugs = []) {
    const [speciesListText, speciesDataText] = await Promise.all([
      readFile(speciesListPath, "utf8"),
      readFile(join(repoRoot, "speciesData.json"), "utf8"),
    ]);
    const speciesList = JSON.parse(speciesListText);
    const existingSpeciesData = JSON.parse(speciesDataText);
    const plan = mode === "cleanup"
      ? buildCleanupPlan(repoRoot)
      : buildPipelinePlan({
        speciesList,
        existingSpeciesData,
        repoRoot,
        sanitizeAssetName,
        mode,
        targetSlugs,
      });
    let pendingProjectChanges = { files: [], count: 0, error: "" };
    if (mode === "transfer") {
      pendingProjectChanges = await readPendingProjectChanges();
      const pendingAssetSpecies = pendingAssetSpeciesFromFiles(pendingProjectChanges.files, speciesList);
      const affectedSpeciesKeys = new Set([
        ...(plan.targets ?? []).map((target) => String(target.safeName ?? target.slug ?? "").toLocaleLowerCase("de")),
        ...pendingAssetSpecies.map((entry) => entry.safeName.toLocaleLowerCase("de")),
      ].filter(Boolean));
      plan.pendingFiles = pendingProjectChanges.files;
      plan.pendingFileCount = pendingProjectChanges.count;
      plan.pendingFileError = pendingProjectChanges.error;
      plan.pendingAssetSpecies = pendingAssetSpecies;
      plan.pendingAssetSpeciesCount = pendingAssetSpecies.length;
      plan.pendingCreationTransfers = (await creationSessions?.list() ?? []).filter((job) => job.transferPending);
      for (const job of plan.pendingCreationTransfers) affectedSpeciesKeys.add(job.slug);
      plan.affectedSpeciesCount = affectedSpeciesKeys.size;
      plan.hasWork = plan.hasWork || pendingProjectChanges.count > 0 || plan.pendingCreationTransfers.length > 0;
    }
    return {
      plan,
      sourceRevision: hashText(
        `${speciesListText}\n${speciesDataText}\n${JSON.stringify(
          {
            targetSlugs,
            pendingProjectChanges,
            pendingCreationTransfers: plan.pendingCreationTransfers ?? [],
            plan: mode === "cleanup" ? publicCleanupPlan(plan) : publicPipelinePlan(plan),
          },
        )}`,
      ),
    };
  }

  async function pendingChangesPayload() {
    const { plan } = await readPipelinePlan("transfer", []);
    const publicPlan = publicPipelinePlan(plan);
    const websitePublicationPending = Boolean(await readWebsitePublication?.());
    return {
      hasPendingChanges: publicPlan.hasWork,
      ...(websitePublicationPending && { websitePublicationPending: true }),
      manualChangeCount: publicPlan.targetCount,
      pendingFileCount: publicPlan.pendingFileCount,
      pendingFiles: publicPlan.pendingFiles,
      pendingAssetSpeciesCount: publicPlan.pendingAssetSpeciesCount,
      pendingAssetSpecies: publicPlan.pendingAssetSpecies,
      affectedSpeciesCount: publicPlan.affectedSpeciesCount,
      targets: publicPlan.targets,
      error: plan.pendingFileError || "",
    };
  }

  async function previewPipeline(payload) {
    cleanupPreviewTokens();
    const mode = String(payload?.mode ?? "");
    if (!["all", "missing", "manual-maps", "nc-sounds", "cleanup", "transfer"].includes(mode)) {
      const error = new Error(
        "Pipeline-Modus muss all, missing, manual-maps, nc-sounds, transfer oder cleanup sein",
      );
      error.statusCode = 400;
      throw error;
    }
    if (isPipelineActive()) {
      const error = new Error("Es läuft bereits eine Datenbank-Aktion. Bitte den laufenden Prozess abwarten.");
      error.statusCode = 409;
      throw error;
    }
    if (isBackupActive()) {
      const error = new Error("Während eines laufenden NAS-Backups kann keine Datenbank-Aktion gestartet werden.");
      error.statusCode = 409;
      throw error;
    }
    if (isAssetWriteActive()) {
      const error = new Error("Während eines laufenden Schreibvorgangs kann keine Datenbank-Aktion gestartet werden.");
      error.statusCode = 409;
      throw error;
    }

    const targetSlugs = Array.isArray(payload?.targetSlugs)
      ? payload.targetSlugs.map((slug) => String(slug ?? "").trim().toLocaleLowerCase("de")).filter(Boolean)
      : [];
    const scope = payload?.sharedReleaseScope;
    if (scope === undefined) await assertLocalPublicationAllowed();
    const recovered = mode === "transfer" && typeof scope === "string" && /^[a-f0-9]{64}$/.test(scope)
      ? await recoverWebsitePublication(scope) : null;
    if (recovered === "confirmed") return { websitePublicationRecovered: true };
    const { plan, sourceRevision } = await readPipelinePlan(mode, targetSlugs);
    const sharedRelease = scope === undefined ? null : await checkSharedWebsiteRelease(scope, plan);
    const token = randomUUID();
    const expiresAt = Date.now() + previewTokenTtlMs;
    previewTokens.set(token, {
      type: "pipeline",
      mode,
      targetSlugs,
      sourceRevision,
      sharedRelease,
      expiresAt,
    });
    return {
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      ...(mode === "cleanup" ? publicCleanupPlan(plan) : publicPipelinePlan(plan)),
      ...(sharedRelease && { reviewedWebsiteRelease: true }),
      ...(recovered === "not-published" && { websitePublicationRetry: true }),
      tokensAvailable:
        mode === "cleanup"
        || mode === "transfer"
        || (mode === "manual-maps" && Boolean(process.env.IUCN_TOKEN))
        || (mode === "nc-sounds" && Boolean(process.env.XENO_TOKEN))
        || Boolean(process.env.IUCN_TOKEN && process.env.XENO_TOKEN),
      warnings: [
        "Nach erfolgreichem Lauf werden die Pipeline-Dateien automatisch committed und gepusht.",
        mode === "cleanup"
          ? "Die aufgelisteten Alt-Daten und Assetordner werden dauerhaft gelöscht und sind danach nicht wiederherstellbar."
          : mode === "manual-maps"
            ? "Nur manuell geschützte Karten werden erneut bei IUCN gesucht und vor einer Übernahme angezeigt."
            : mode === "nc-sounds"
              ? "Vorhandene NC-Sounds werden auf freie Alternativen geprüft; fehlende Sounds werden erneut gesucht und vor einer Übernahme angehört."
          : mode === "transfer"
            ? "Geaenderte manuelle Eingabefelder und lokal gespeicherte Asset-Dateien werden ohne externe Suche uebertragen."
          : mode === "all"
            ? "Der vollständige Lauf fragt alle Arten erneut bei den externen Diensten ab."
            : "Der gezielte Lauf verarbeitet neue oder unvollständige Arten und übernimmt übrige Bestandsdaten.",
      ],
    };
  }

  function appendPipelineLog(text) {
    const tokenValues = [process.env.IUCN_TOKEN, process.env.XENO_TOKEN].filter(Boolean);
    let sanitized = String(text ?? "");
    for (const token of tokenValues) sanitized = sanitized.split(token).join("[TOKEN]");
    const lines = sanitized.split(/\r?\n/).filter((line) => line.length > 0);
    runtime.state.log.push(...lines);
    if (runtime.state.log.length > pipelineLogLineLimit) {
      runtime.state.log.splice(0, runtime.state.log.length - pipelineLogLineLimit);
    }
  }

  function assetOnlyNoChangeMessage(mode) {
    const logText = runtime.state.log.join("\n");
    if (/Sounddatei .*gesperrt|noch geöffnet oder gesperrt|Datei gesperrt/i.test(logText)) {
      return "Sounddatei war noch geöffnet oder gesperrt; gefundene Alternative konnte nicht gespeichert werden. Bitte Wiedergabe/Fenster schließen und Suchlauf erneut starten.";
    }
    if (/Abgelehnte Soundquelle wird übersprungen/i.test(logText)) {
      return "Bereits abgelehnte Soundquellen wurden übersprungen; keine weitere geeignete Soundalternative gefunden.";
    }
    if (mode === "nc-sounds") {
      return "Keine neue geeignete Soundalternative gefunden; bestehende Sounds bleiben unverändert.";
    }
    if (mode === "manual-maps") {
      return "Keine neue automatisch abrufbare Karte gefunden; bestehende Karten bleiben unverändert.";
    }
    return "Keine neue automatische Alternative gefunden; bestehende Assets bleiben unverändert.";
  }

  function isWindowsFileLockError(error) {
    const code = String(error?.code ?? "").toUpperCase();
    const message = String(error?.message ?? "").toLowerCase();
    return (
      ["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"].includes(code)
      || message.includes("operation not permitted")
      || message.includes("permission denied")
      || message.includes("access is denied")
      || message.includes("zugriff verweigert")
    );
  }

  async function synchronizeStoredManualMapDocumentation(registry) {
    const source = await readFile(manualMapOverridesPath, "utf8");
    const next = synchronizeManualMapDocumentation(source, registry);
    if (next === source) return;
    const tempPath = `${manualMapOverridesPath}.tmp-${randomUUID()}`;
    await writeFile(tempPath, next, "utf8");
    await rename(tempPath, manualMapOverridesPath);
  }

  function assetCompositeHash(assetDir, type) {
    const names = type === "sound" ? ["sound.mp3", "credits.json"] : ["map.jpg"];
    const hash = createHash("sha256");
    let found = false;
    for (const name of names) {
      const filePath = join(assetDir, name);
      if (!existsSync(filePath)) continue;
      found = true;
      hash.update(name);
      try {
        hash.update(readFileSync(filePath));
      } catch (error) {
        if (!isWindowsFileLockError(error)) throw error;
        let fallback = "locked";
        try {
          const details = statSync(filePath);
          fallback = `locked:${details.size}:${details.mtimeMs}`;
        } catch {}
        hash.update(fallback);
        appendPipelineLog(
          `Warnung: Assetdatei konnte wegen Windows-Sperre nicht vollständig gelesen werden und wurde per Metadaten bewertet: ${filePath}`,
        );
      }
    }
    return found ? hash.digest("hex") : "";
  }

  function wasAssetSavedInCurrentPipelineLog(safeName, type) {
    const fileName = type === "map" ? "map.jpg" : "sound.mp3";
    const expectedPath = `species-assets/${safeName}/${fileName}`.toLocaleLowerCase("de");
    const savedMarker = type === "map" ? "karte gespeichert" : "sound gespeichert";
    return runtime.state.log.some((line) => {
      const normalizedLine = String(line ?? "")
        .replaceAll("\\", "/")
        .toLocaleLowerCase("de");
      return normalizedLine.includes(savedMarker) && normalizedLine.includes(expectedPath);
    });
  }

  function readAssetCredits(assetDir) {
    const creditsPath = join(assetDir, "credits.json");
    if (!existsSync(creditsPath)) return {};
    try {
      return JSON.parse(readFileSync(creditsPath, "utf8"));
    } catch {
      return {};
    }
  }

  function soundRejectionKeyFromCredits(credits) {
    const explicit = String(credits?.rejectionKey ?? "").trim();
    if (explicit) return normalizeSoundRejectionKey(explicit);
    const source = String(credits?.source ?? "").toLocaleLowerCase("de");
    const url = String(credits?.url ?? "").trim();
    const notes = String(credits?.notes ?? "").trim();
    const xenoMatch = url.match(/xeno-canto\.org\/(\d+)/i) || notes.match(/xeno-canto\.org\/(\d+)/i);
    if (source.includes("xeno") && xenoMatch) return `xeno-canto:${xenoMatch[1]}`;
    if (source.includes("wikimedia")) {
      return normalizeSoundRejectionKey(`wikimedia-commons:${url || notes}`);
    }
    if (source.includes("inaturalist")) {
      const observation = notes.match(/Observation=([^|\s]+)/i)?.[1] ?? "";
      const sound = notes.match(/sound=([^|\s]+)/i)?.[1] ?? "";
      if (observation || sound) return `inaturalist:${observation}:${sound || url}`;
    }
    return `${source || "unknown"}:${url || notes || "unknown"}`;
  }

  function rejectedSoundSourceFromCredits(asset) {
    const creditsPath = join(repoRoot, "species-assets", asset.safeName, "credits.json");
    let credits = {};
    if (existsSync(creditsPath)) {
      try {
        credits = JSON.parse(readFileSync(creditsPath, "utf8"));
      } catch {
        credits = {};
      }
    }
    return {
      key: soundRejectionKeyFromCredits(credits),
      source: String(credits.source ?? "").trim() || "Unbekannt",
      url: String(credits.url ?? "").trim() || "",
      recordist: String(credits.recordist ?? "").trim() || "",
      license: String(credits.license ?? "").trim() || "",
      rejectedAt: new Date().toISOString(),
    };
  }

  function addRejectedSoundSource(soundOverride, rejectedSource) {
    const next = soundOverride && typeof soundOverride === "object"
      ? structuredClone(soundOverride)
      : {};
    const existing = Array.isArray(next.rejectedSources) ? next.rejectedSources : [];
    const byKey = new Map(existing
      .filter((entry) => entry && typeof entry === "object")
      .map((entry) => {
        const key = normalizeSoundRejectionKey(entry.key);
        return [key, { ...entry, key }];
      })
      .filter(([key]) => key));
    const normalizedRejectedSource = {
      ...rejectedSource,
      key: normalizeSoundRejectionKey(rejectedSource.key),
    };
    byKey.set(normalizedRejectedSource.key, normalizedRejectedSource);
    next.rejectedSources = [...byKey.values()].filter((entry) => String(entry.key ?? "").trim());
    return next;
  }

  function capturePipelineAssets(plan) {
    const snapshot = new Map();
    const keepBackups = !["cleanup", "transfer"].includes(plan.mode);
    const runBackupRoot = join(pipelineAssetBackupRoot, runtime.state.runId);
    const registry = existsSync(assetOverridesPath)
      ? JSON.parse(readFileSync(assetOverridesPath, "utf8"))
      : { version: 1, assets: {} };
    if (keepBackups) mkdirSync(runBackupRoot, { recursive: true });
    for (const target of plan.targets ?? []) {
      const assetDir = join(repoRoot, "species-assets", target.safeName);
      for (const [type, fileName] of [["map", "map.jpg"], ["sound", "sound.mp3"]]) {
        const filePath = join(assetDir, fileName);
        const backupFiles = {};
        const previousCredits = type === "sound" ? readAssetCredits(assetDir) : {};
        const relevantBackup = keepBackups && ["map", "sound"].includes(type);
        if (keepBackups && relevantBackup && existsSync(filePath)) {
          const names = type === "sound"
            ? ["sound.mp3", "credits.json", "spectrogram.webp"]
            : ["map.jpg"];
          const targetBackupDir = join(runBackupRoot, target.safeName);
          mkdirSync(targetBackupDir, { recursive: true });
          for (const name of names) {
            const source = join(assetDir, name);
            if (!existsSync(source)) continue;
            const backup = join(targetBackupDir, name);
            try {
              copyFileSync(source, backup);
              backupFiles[name] = backup;
            } catch (error) {
              if (!isWindowsFileLockError(error)) throw error;
              appendPipelineLog(
                `Warnung: Assetdatei konnte wegen Windows-Sperre nicht für die Rücksicherung kopiert werden: ${source}`,
              );
            }
          }
        }
        snapshot.set(`${target.safeName}:${type}`, {
          exists: existsSync(filePath),
          hash: assetCompositeHash(assetDir, type),
          backupFiles,
          previousIsNc: type === "sound" ? isNonCommercialLicense(previousCredits.license) : false,
          previousSourceLabel: type === "sound"
            ? (isNonCommercialLicense(previousCredits.license) ? "NC" : "frei")
            : "",
          previousLicense: type === "sound"
            ? String(previousCredits.license ?? "").trim()
            : "",
          previousManual: type === "map"
            ? isMapProtected(registry.assets?.[target.safeName]?.map)
            : registry.assets?.[target.safeName]?.[type]?.manual === true,
          override: structuredClone(registry.assets?.[target.safeName]?.[type] ?? null),
          spectrogramOverride: type === "sound"
            ? structuredClone(registry.assets?.[target.safeName]?.spectrogram ?? null)
            : null,
        });
      }
    }
    return snapshot;
  }

  function detectNewPipelineAssets(plan) {
    const additions = [];
    const backupFileUrl = (safeName, fileName) =>
      `/api/pipeline/assets/backup-file?runId=${encodeURIComponent(runtime.state.runId)}`
      + `&safeName=${encodeURIComponent(safeName)}&file=${encodeURIComponent(fileName)}`;
    for (const target of plan.targets ?? []) {
      const assetDir = join(repoRoot, "species-assets", target.safeName);
      for (const [type, fileName, label] of [
        ["map", "map.jpg", "Karte"],
        ["sound", "sound.mp3", "Sound"],
      ]) {
        const key = `${target.safeName}:${type}`;
        const before = runtime.assetSnapshot.get(key) ?? { exists: false, hash: "", backupFiles: {} };
        const currentPath = join(assetDir, fileName);
        const exists = existsSync(currentPath);
        const currentHash = exists ? assetCompositeHash(assetDir, type) : "";
        const reviewVersion = `${runtime.state.runId}-${currentHash.slice(0, 16)}`;
        const changed = exists && before.exists && before.hash !== currentHash;
        const refreshedByPipeline = exists
          && before.exists
          && !changed
          && (plan.mode === "manual-maps" || (plan.mode === "all" && before.previousManual))
          && type === "map"
          && wasAssetSavedInCurrentPipelineLog(target.safeName, type);
        if ((!before.exists && exists) || changed || refreshedByPipeline) {
          const credits = type === "sound" ? readAssetCredits(assetDir) : {};
          const isNc = type === "sound" ? isNonCommercialLicense(credits.license) : false;
          additions.push({
            safeName: target.safeName,
            germanName: target.germanName,
            scientificName: target.scientificName,
            type,
            label,
            file: `species-assets/${target.safeName}/${fileName}`,
            url: `/assets/${encodeURIComponent(target.safeName)}/${fileName}?review=${encodeURIComponent(reviewVersion)}`,
            spectrogramUrl: type === "sound" && existsSync(join(assetDir, "spectrogram.webp"))
              ? `/assets/${encodeURIComponent(target.safeName)}/spectrogram.webp?review=${encodeURIComponent(reviewVersion)}`
              : "",
            changed,
            refreshed: refreshedByPipeline,
            previouslyExisting: before.exists,
            previousIsNc: type === "sound" ? Boolean(before.previousIsNc) : false,
            previousSourceLabel: type === "sound"
              ? String(before.previousSourceLabel ?? "").trim()
              : "",
            previousLicense: type === "sound"
              ? String(before.previousLicense ?? "").trim()
              : "",
            previousManual: Boolean(before.previousManual),
            reviewMode: plan.mode,
            isNc,
            sourceLabel: type === "sound"
              ? (isNc ? "NC" : "frei")
              : "",
            license: type === "sound"
              ? String(credits.license ?? "").trim()
              : "",
            source: type === "sound"
              ? String(credits.source ?? "").trim()
              : "",
            backupFiles: before.backupFiles,
            previousUrl: type === "map" && existsSync(before.backupFiles?.["map.jpg"] || "")
              ? backupFileUrl(target.safeName, "map.jpg")
              : type === "sound" && existsSync(before.backupFiles?.["sound.mp3"] || "")
                ? backupFileUrl(target.safeName, "sound.mp3")
              : "",
            previousSpectrogramUrl: type === "sound" && existsSync(before.backupFiles?.["spectrogram.webp"] || "")
              ? backupFileUrl(target.safeName, "spectrogram.webp")
              : "",
          });
        }
      }
    }
    return additions;
  }

  async function sendPipelineBackupFile(url, request, response) {
    const runId = String(url.searchParams.get("runId") ?? "");
    const safeName = String(url.searchParams.get("safeName") ?? "");
    const fileName = String(url.searchParams.get("file") ?? "");
    const allowedFiles = new Set(["map.jpg", "sound.mp3", "spectrogram.webp"]);
    if (
      !runId
      || runId !== runtime.state.runId
      || runtime.state.status !== "awaiting-review"
      || sanitizeAssetName(safeName) !== safeName
      || !allowedFiles.has(fileName)
    ) {
      sendText(response, 404, "Nicht gefunden");
      return;
    }

    const expectedType = fileName === "map.jpg" ? "map" : "sound";
    const asset = runtime.state.reviewAssets.find((entry) =>
      entry.safeName === safeName && entry.type === expectedType
    );
    const backupPath = asset?.backupFiles?.[fileName] ?? "";
    const resolvedBackupPath = resolve(backupPath);
    const allowedRoot = `${resolve(pipelineAssetBackupRoot, runId, safeName)}${sep}`;
    if (!backupPath || !isPathInside(allowedRoot, resolvedBackupPath)) {
      sendText(response, 404, "Nicht gefunden");
      return;
    }

    await sendFile(request, response, resolvedBackupPath);
  }

  function runPipelineChild(command, args, phase, { stdoutFormatter = null } = {}) {
    runtime.state.phase = phase;
    appendPipelineLog(`--- ${phase} ---`);
    return new Promise((resolveRun) => {
      let stdoutBuffer = "";
      const child = spawnProcess(command, args, {
        cwd: repoRoot,
        env: childProcessEnvironment(command),
        windowsHide: true,
      });
      runtime.process = child;
      const stdoutReader = createPipelineTextReader((text) => {
        if (stdoutFormatter) stdoutBuffer += text;
        else appendPipelineLog(text);
      });
      const stderrReader = createPipelineTextReader(appendPipelineLog);
      child.stdout.on("data", (chunk) => stdoutReader.write(chunk));
      child.stderr.on("data", (chunk) => stderrReader.write(chunk));
      child.on("error", (error) => {
        appendPipelineLog(`Prozessfehler: ${error.message}`);
        runtime.process = null;
        resolveRun(1);
      });
      child.on("close", async (code) => {
        stdoutReader.end();
        stderrReader.end();
        if (stdoutFormatter && stdoutBuffer.trim()) {
          try {
            appendPipelineLog(stdoutFormatter(stdoutBuffer));
          } catch {
            appendPipelineLog(stdoutBuffer);
          }
        }
        runtime.process = null;
        try {
          let ownsGeneratorMetadata = false;
          if (command === process.execPath && args[0] === join(repoRoot, "scripts", "generate-spectrograms.mjs")) {
            try { ownsGeneratorMetadata = JSON.parse(stdoutBuffer).hashRegistry?.changed === true; } catch {}
          }
          await creationSessions?.checkpoint(runtime.state.creationId, { runId: runtime.state.runId,
            ownedRegistryMetadataKeys: ownsGeneratorMetadata ? ["spectrogramGenerator"] : [] });
          resolveRun(await creationAbortRequested() ? -2 : Number.isInteger(code) ? code : 1);
        } catch (error) {
          runtime.state.error = error.message;
          resolveRun(1);
        }
      });
    });
  }

  async function publishPipelineChanges() {
    const sharedRelease = activeSharedWebsiteRelease;
    if (!sharedRelease) await assertLocalPublicationAllowed();
    await assertFreshPipelineTargets();
    if (await creationAbortRequested()) return -2;
    if ((await creationSessions?.list())?.some((job) => job.abortRequested)) {
      throw Object.assign(new Error("Eine gespeicherte Artanlage wartet auf ihre Rücknahme. Bitte Artanlage abbrechen abschließen, bevor Änderungen übertragen werden."), { statusCode: 409 });
    }
    runtime.state.phase = "Lokale Veröffentlichungsprüfung";
    const preflight = await checkPipelinePublication(repoRoot);
    appendPipelineLog(preflight.message);
    if (!preflight.ok) { runtime.state.error = preflight.message; return 1; }
    await assertFreshPipelineTargets();
    if (await creationAbortRequested()) return -2;
    const sourcePreflight = checkPublicationSources(repoRoot);
    appendPipelineLog(sourcePreflight.message);
    if (!sourcePreflight.ok) { runtime.state.error = sourcePreflight.message; return 1; }
    const hasAddressRegister = existsSync(join(repoRoot, PUBLIC_SPECIES_ALIASES_FILE));
    const pending = await readPendingProjectChanges();
    const changedAddressRegister = pending.files?.some(entry => entry.path === PUBLIC_SPECIES_ALIASES_FILE);
    if (changedAddressRegister && !hasAddressRegister) {
      runtime.state.error = "Das bestehende Artadressenregister fehlt. Bitte die letzte geprüfte Fassung wiederherstellen, damit bisherige App-Links gültig bleiben.";
      appendPipelineLog(runtime.state.error);
      return 1;
    }
    await creationSessions?.checkpoint(runtime.state.creationId, { publicationStarted: true });
    let code = await runPipelineChild("git", ["diff", "--cached", "--quiet"], "Git-Vorprüfung");
    if (code !== 0) {
      runtime.state.error = "Vor dem Pipeline-Lauf waren bereits Dateien vorgemerkt. Automatischer Commit wurde abgebrochen.";
      appendPipelineLog(runtime.state.error);
      return 1;
    }

    code = await runPipelineChild(
      process.execPath,
      [join(repoRoot, "scripts", "project-status.mjs")],
      "Projektstatus synchronisieren",
    );
    if (code !== 0) return code;
    if (sharedRelease) return publishReviewedWebsiteChanges(sharedRelease);

    code = await runPipelineChild(
      "git",
      [
        "add",
        "--",
        "species_list.json",
        "speciesData.json",
        "fehlende_elemente_report.json",
        "lastSavedAssessmentId.json",
        "species-assets-overrides.json",
        ...(hasAddressRegister ? [PUBLIC_SPECIES_ALIASES_FILE] : []),
        ...(changedAddressRegister && existsSync(join(repoRoot, "species-taxonomy-overrides.json")) ? ["species-taxonomy-overrides.json"] : []),
        "docs/manual-map-overrides.md",
        "docs/project-status.md",
        "species-assets",
      ],
      "Git-Dateien vormerken",
    );
    if (code !== 0) return code;

    code = await runPipelineChild("git", ["diff", "--cached", "--quiet"], "Git-Änderungen prüfen");
    if (code === 0) {
      const retry = await creationSessions?.preparePublication({ runId: runtime.state.runId, onlyPrepared: true });
      if (retry?.heldIds.length) {
        runtime.state.error = "Ein noch offener Arttransfer passt nicht mehr zum gespeicherten Stand. Die Übertragung wurde zum Schutz Ihrer Daten angehalten; Dateien und Rücknahmesicherung bleiben erhalten. Bitte diesen offenen Transfer prüfen, bevor weitere Änderungen übertragen werden.";
        appendPipelineLog(runtime.state.error);
        return 1;
      }
      if (retry?.preparedIds.length) {
        appendPipelineLog("Der gebundene Arttransfer wird nachgeholt; keine zweite Artanlage und kein neuer Commit.");
        await assertLocalPublicationAllowed();
        code = await runPipelineChild("git", ["push"], "Git-Push nachholen");
        if (code === 0) {
          runtime.state.gitPublished = true;
          await creationSessions.confirmPublication(retry, { pushExitCode: code });
        }
        return code;
      }
      appendPipelineLog("Keine versionierbaren Pipeline-Änderungen vorhanden.");
      runtime.state.gitNoChanges = true;
      return 0;
    }
    if (code !== 1) return code;

    const publishMode = runtime.state.initialMode || runtime.state.mode;
    const message = publishMode === "cleanup"
      ? "Clean obsolete species data"
      : publishMode === "transfer"
        ? "Transfer pending Explorer changes"
      : publishMode === "manual-maps"
        ? "Refresh automatic distribution maps"
        : publishMode === "nc-sounds"
          ? "Refresh sound assets"
      : publishMode === "all"
        ? "Refresh all species data"
        : "Update incomplete species data";
    code = await runPipelineChild("git", ["commit", "-m", message], "Git-Commit");
    if (code !== 0) return code;
    const publication = await creationSessions?.preparePublication({ runId: runtime.state.runId });
    await assertLocalPublicationAllowed();
    code = await runPipelineChild("git", ["push"], "Git-Push");
    if (code === 0) {
      runtime.state.gitPublished = true;
      const closed = await creationSessions?.confirmPublication(publication, { pushExitCode: code });
      if (closed?.closedIds.length) appendPipelineLog("Artanlage erfolgreich übertragen; spätere Medienpflege ist wieder frei.");
      if (publication?.heldIds.length) appendPipelineLog("Ein älterer Artauftrag passt nicht zum übertragenen Stand; seine Rücknahmebelege bleiben geschützt.");
    }
    return code;
  }

  async function publishReviewedWebsiteChanges(review) {
    const { state } = review;
    const fresh = async () => assertSharedWebsiteRelease(review, (await readPipelinePlan("transfer")).plan);
    await fresh();
    runtime.state.phase = "Geprüften Website-Commit vorbereiten";
    appendPipelineLog("--- Geprüften Website-Commit in einem getrennten Git-Index vorbereiten ---");
    const { tree, commit } = await prepareReviewedWebsiteCommit(state);
    await fresh();
    await verifiedWebsiteCommit(state, tree, commit);
    if (recordWebsitePublication) await recordWebsitePublication(review.bindingFingerprint, state, commit);
    try {
      const source = await checkSharedWebsiteSource(review.scope, Boolean(recordWebsitePublication));
      if (source.authority !== review.authority || source.bindingFingerprint !== review.bindingFingerprint) {
        throw Object.assign(new Error("Die Artfassungen oder ihre Freigabeberechtigung haben sich während der Website-Übertragung geändert. Bitte erneut prüfen."), { statusCode: 409 });
      }
      await assertReviewedWebsiteDestination?.(state);
    } catch (error) {
      if (recordWebsitePublication) {
        try { await finishWebsitePublication(review.bindingFingerprint, commit, { published: false }); }
        catch (cleanupError) { appendPipelineLog(`Übertragungsnachweis: ${cleanupError.message}`); }
      }
      throw error;
    }
    const code = await runPipelineChild("git", ["push", `--force-with-lease=${state.ref}:${state.parent}`,
      state.remote, `${commit}:${state.ref}`], "Geprüften Website-Commit übertragen");
    try {
      if (await finalizeReviewedWebsiteCommit(state, commit)) {
        runtime.state.gitPublished = true;
        if (recordWebsitePublication) await finishWebsitePublication(review.bindingFingerprint, commit, { published: true });
        else if (review.hasSharedBindings) await confirmSharedWebsiteBindings?.(review.bindingFingerprint);
        return 0;
      }
    } catch (error) {
      if (error.websitePublished) runtime.state.gitPublished = true;
      appendPipelineLog(`Git-Abgleich: ${error.message}`);
    }
    runtime.state.error = runtime.state.gitPublished
      ? "Git hat die Übertragung bestätigt. Der lokale Abgleich ist noch offen. Bitte „Website-Übernahme prüfen“ erneut öffnen."
      : "Die Übertragung konnte nicht abschließend bestätigt werden. Bitte „Website-Übernahme prüfen“ erneut öffnen.";
    return code || 1;
  }

  async function continueAfterAssetReview() {
    await assertFreshPipelineTargets();
    if (await creationAbortRequested()) { await finishPipelineRun(-2); return; }
    if (runtime.state.guidedSpeciesCreation) {
      const media = await checkPipelinePublication(repoRoot);
      await assertFreshPipelineTargets();
      if (await creationAbortRequested()) { await finishPipelineRun(-2); return; }
      if (!media.ok) {
        runtime.state.publicationPending = media.message;
        appendPipelineLog(`Artassistent lokal abgeschlossen; Übertragung noch offen: ${media.message}`);
        await finishPipelineRun(0);
        return;
      }
    }
    const exitCode = await publishPipelineChanges();
    await finishPipelineRun(exitCode);
  }

  function manualFieldUpdatesForEntry(inputEntry) {
    return {
      "Deutscher Name": inputEntry.german,
      "Wissenschaftlicher Name": `${inputEntry.genus} ${inputEntry.species}`.trim(),
      "Größe": inputEntry.size,
      Gewicht: inputEntry.weight,
      Lebenserwartung: inputEntry.life_expectancy,
      URLSlug: `${inputEntry.genus}${inputEntry.species}`.toLocaleLowerCase("de"),
      Genus: inputEntry.genus,
      Species: inputEntry.species,
    };
  }

  async function transferManualSpeciesEdits(plan) {
    const speciesDataPath = join(repoRoot, "speciesData.json");
    const speciesData = JSON.parse(await readFile(speciesDataPath, "utf8"));
    const dataBySlug = new Map(
      speciesData.map((entry) => [String(entry.URLSlug ?? "").toLocaleLowerCase("de"), entry]),
    );
    let changedSpeciesCount = 0;
    const changedFields = [];
    for (const target of plan.targets ?? []) {
      const dataEntry = dataBySlug.get(String(target.slug ?? "").toLocaleLowerCase("de"));
      if (!dataEntry || !target.entry) continue;
      const updates = manualFieldUpdatesForEntry(target.entry);
      const fieldsForSpecies = [];
      for (const [field, expectedValue] of Object.entries(updates)) {
        const nextValue = expectedValue ?? "";
        if (String(dataEntry[field] ?? "").trim() === String(nextValue).trim()) continue;
        dataEntry[field] = nextValue;
        fieldsForSpecies.push(field);
      }
      if (fieldsForSpecies.length) {
        changedSpeciesCount += 1;
        changedFields.push(`${target.germanName}: ${fieldsForSpecies.join(", ")}`);
      }
    }
    if (!changedSpeciesCount) {
      appendPipelineLog("Keine geaenderten manuellen Eingabefelder mehr gefunden.");
      return 0;
    }
    const tempPath = `${speciesDataPath}.tmp-${randomUUID()}`;
    await writeFile(tempPath, `${JSON.stringify(speciesData, null, 2)}\n`, "utf8");
    await rename(tempPath, speciesDataPath);
    appendPipelineLog(
      `Manuelle Eingabefelder in speciesData.json uebertragen: ${changedSpeciesCount} Art(en).`,
    );
    for (const line of changedFields) appendPipelineLog(`- ${line}`);
    return 0;
  }

  async function removePipelineAssetBackupRun(runId) {
    if (!runId) return;
    const runBackupPath = join(pipelineAssetBackupRoot, runId);
    if (!existsSync(runBackupPath)) return;
    try {
      await rm(runBackupPath, {
        recursive: true,
        force: true,
        maxRetries: 4,
        retryDelay: 250,
      });
    } catch (error) {
      appendPipelineLog(
        `Warnung: Temporärer Pipeline-Backupordner konnte nicht entfernt werden und bleibt zur späteren Bereinigung liegen: ${error.message}`,
      );
    }
  }

  async function finishPipelineRun(exitCode) {
    if (await creationAbortRequested() && abortCreation) {
      try {
        await abortCreation(runtime.state.creationId);
        await removePipelineAssetBackupRun(runtime.state.runId);
      } catch (error) {
        runtime.state.status = "failed";
        runtime.state.exitCode = 1;
        runtime.state.completedAt = new Date().toISOString();
        runtime.state.error = `Abbruch wurde zum Schutz geänderter Daten angehalten: ${error.message}`;
        appendPipelineLog(runtime.state.error);
        await refreshModel({ force: true });
      }
      return;
    }
    await unlink(pendingAssetReviewPath).catch(() => {});
    runtime.state.status = exitCode === 0 ? "completed" : "failed";
    runtime.state.exitCode = exitCode;
    runtime.state.completedAt = new Date().toISOString();
    if (exitCode !== 0 && !runtime.state.error) {
      runtime.state.error = `Pipeline wurde mit Code ${exitCode} beendet`;
    }
    if (runtime.state.runId) {
      await removePipelineAssetBackupRun(runtime.state.runId);
    }
    const finalReport = await readJson(join(repoRoot, "fehlende_elemente_report.json")).catch(() => null);
    if (runtime.state.summary) {
      const previousSummaryStart = runtime.state.log.lastIndexOf("Gesamtzusammenfassung");
      if (previousSummaryStart >= 0) runtime.state.log.splice(previousSummaryStart, runtime.state.summary.split("\n").length);
    }
    runtime.state.summary = formatPipelineSummary(runtime.state, finalReport);
    appendPipelineLog(runtime.state.summary);
    await mkdir(pipelineLogDir, { recursive: true });
    const logName = `pipeline-${compactTimestamp(new Date(runtime.state.startedAt))}-${runtime.state.runId.slice(0, 8)}.log`;
    const logPath = join(pipelineLogDir, logName);
    await writeFile(logPath, `${runtime.state.log.join("\n")}\n`, "utf8");
    runtime.state.logFile = `species-explorer/logs/${logName}`;
    await prunePipelineLogs(pipelineLogDir).catch(() => {});
    await cleanupManagedExplorerTemp({ repoRoot, phase: "maintenance",
      protectedPaths: [...previewTokens.values()].flatMap((preview) => [preview.stagingPath, preview.inputStagingPath, preview.spectrogramStagingPath]),
    }).catch(() => {});
    await refreshModel({ force: true });
  }

  async function executePipelineRun(plan) {
    if (runtime.state.mode === "cleanup") {
      const exitCode = await runPipelineChild(
        process.execPath,
        [join(repoRoot, "scripts", "species-cleanup.mjs")],
        "Dauerhafte Bereinigung",
      );
      if (exitCode === 0) await continueAfterAssetReview();
      else await finishPipelineRun(exitCode);
      return;
    }

    if (plan.mode === "transfer") {
      const exitCode = await transferManualSpeciesEdits(plan);
      if (exitCode === 0) await continueAfterAssetReview();
      else await finishPipelineRun(exitCode);
      return;
    }

    const updateArgs = [join(repoRoot, "update.mjs"), `--mode=${plan.mode}`, "--quiet-report"];
    if (Array.isArray(plan.targetSlugs) && plan.targetSlugs.length > 0) {
      updateArgs.push(`--species=${plan.targetSlugs.join(",")}`);
    }

    let exitCode = await runPipelineChild(
      process.execPath,
      updateArgs,
      "Datenpipeline",
    );

    const assetOnlyMode = plan.mode === "manual-maps" || plan.mode === "nc-sounds";
    let reviewAssets = exitCode === 0 ? detectNewPipelineAssets(plan) : [];

    if (
      exitCode === 0
      && (
        plan.mode === "all"
        || plan.mode === "missing"
        || (plan.mode === "nc-sounds" && reviewAssets.some((asset) => asset.type === "sound"))
      )
    ) {
      const spectrogramArgs = [join(repoRoot, "scripts", "generate-spectrograms.mjs")];
      if (plan.mode !== "all") {
        const spectrogramSpecies = plan.mode === "nc-sounds"
          ? reviewAssets.filter((asset) => asset.type === "sound").map((asset) => asset.safeName)
          : plan.targets.map((entry) => entry.safeName);
        spectrogramArgs.push(`--species=${spectrogramSpecies.join(",")}`);
      }
      const localFfmpeg = join(repoRoot, "local-tools", "ffmpeg", "bin", "ffmpeg.exe");
      if (existsSync(localFfmpeg)) spectrogramArgs.push(`--ffmpeg=${localFfmpeg}`);
      exitCode = await runPipelineChild(
        process.execPath,
        spectrogramArgs,
        "Spektrogramm-Abgleich",
        { stdoutFormatter: formatSpectrogramPipelineLog },
      );
    }

    if (exitCode === 0 && !assetOnlyMode) {
      exitCode = await runPipelineChild(
        process.execPath,
        [join(repoRoot, "update.mjs"), "--report-only", "--quiet-report"],
        "Report-Abgleich",
      );
    }

    if (exitCode !== 0) {
      await finishPipelineRun(exitCode);
      return;
    }

    reviewAssets = detectNewPipelineAssets(plan);
    if (reviewAssets.length > 0 || runtime.state.guidedSpeciesCreation) {
      runtime.state.status = "awaiting-review";
      runtime.state.phase = "Neue Assets prüfen";
      runtime.state.reviewAssets = reviewAssets;
      appendPipelineLog(reviewAssets.length
        ? `${reviewAssets.length} neue Karte(n)/Sound(s) warten auf Pflegeentscheidung.`
        : "Suchlauf abgeschlossen. Karte und Sound im Artassistenten ergänzen oder bewusst überspringen; noch keine Übertragung.");
      await writeFile(pendingAssetReviewPath, `${JSON.stringify(runtime.state, null, 2)}\n`, "utf8");
      await refreshModel({ force: true });
      return;
    }

    if (assetOnlyMode) {
      appendPipelineLog(assetOnlyNoChangeMessage(plan.mode));
      if (runtime.state.publishAfterAssetOnlyNoAssets) {
        runtime.state.publishAfterAssetOnlyNoAssets = false;
        await continueAfterAssetReview();
        return;
      }
      runtime.state.gitNoChanges = true;
      await finishPipelineRun(0);
      return;
    }

    await continueAfterAssetReview();
  }

  async function startPipeline(payload) {
    cleanupPreviewTokens();
    if (runtime.state.status === "running" || runtime.state.status === "awaiting-review" || runtime.process) {
      const error = new Error("Es läuft bereits eine Pipeline");
      error.statusCode = 409;
      throw error;
    }
    if (isBackupActive()) {
      const error = new Error("Während eines laufenden NAS-Backups kann keine Datenbank-Aktion gestartet werden.");
      error.statusCode = 409;
      throw error;
    }
    if (isAssetWriteActive()) {
      const error = new Error("Während eines laufenden Schreibvorgangs kann keine Datenbank-Aktion gestartet werden.");
      error.statusCode = 409;
      throw error;
    }
    const token = String(payload?.token ?? "");
    const preview = previewTokens.get(token);
    if (!preview || preview.type !== "pipeline") {
      const error = new Error("Pipeline-Vorschau ist ungültig oder abgelaufen");
      error.statusCode = 409;
      throw error;
    }
    const tokensMissing =
      (preview.mode === "manual-maps" && !process.env.IUCN_TOKEN)
      || (preview.mode === "nc-sounds" && !process.env.XENO_TOKEN)
      || (
        !["cleanup", "manual-maps", "nc-sounds", "transfer"].includes(preview.mode)
        && (!process.env.IUCN_TOKEN || !process.env.XENO_TOKEN)
      );
    if (tokensMissing) {
      const error = new Error("IUCN_TOKEN oder XENO_TOKEN fehlt in der Server-Umgebung");
      error.statusCode = 409;
      throw error;
    }

    const { plan, sourceRevision } = await readPipelinePlan(preview.mode, preview.targetSlugs ?? []);
    const guidedSpeciesCreation = payload?.guidedSpeciesCreation === true;
    if (guidedSpeciesCreation && (!["missing", "nc-sounds"].includes(preview.mode) || preview.targetSlugs?.length !== 1 || plan.targets.length !== 1)) {
      const error = new Error("Der Artassistent benötigt einen einzelnen gebundenen Art-Suchlauf.");
      error.statusCode = 400;
      throw error;
    }
    let creationId = String(payload?.creationId ?? "");
    if (creationSessions && preview.targetSlugs?.length === 1) {
      const job = await creationSessions.findBySlug(preview.targetSlugs[0]);
      if (creationId && creationId !== job?.id) await creationSessions.assertCurrent(creationId, preview.targetSlugs[0]);
      creationId = job && !job.publicationStarted ? job.id : "";
    }
    if ((guidedSpeciesCreation || creationId) && creationSessions) {
      await creationSessions.assertCurrent(creationId, preview.targetSlugs[0]);
    }
    if (sourceRevision !== preview.sourceRevision) {
      previewTokens.delete(token);
      const error = new Error("Artenliste oder Pipeline-Daten wurden seit der Vorschau geändert");
      error.statusCode = 409;
      throw error;
    }
    if (preview.sharedRelease) await assertSharedWebsiteRelease(preview.sharedRelease, plan);
    else await assertLocalPublicationAllowed();
    if (preview.mode !== "all" && !plan.hasWork) {
      previewTokens.delete(token);
      const error = new Error(
        ({
          cleanup: "Es wurden keine verwaisten Daten oder Assetordner gefunden",
          transfer: "Es gibt keine geaenderten manuellen Eingabefelder oder lokalen Asset-Aenderungen",
          missing: "Es gibt keine neuen, fehlenden oder zu entfernenden Arten",
          "manual-maps": "Es gibt keine manuell gepflegten oder fehlenden Karten",
          "nc-sounds": "Es gibt keine ungeschützten NC-Sounds oder fehlenden Sounds",
        })[preview.mode] || "Für diesen Lauf wurden keine Zielarten gefunden",
      );
      error.statusCode = 400;
      throw error;
    }

    if (previewTokens.get(token) !== preview || preview.expiresAt <= Date.now() || isPipelineActive() || isBackupActive() || isAssetWriteActive()
        || runtime.state.status === "running" || runtime.state.status === "awaiting-review" || runtime.process) {
      throw Object.assign(new Error("Die Vorschau ist abgelaufen oder ein anderer Vorgang wurde begonnen. Bitte erneut prüfen."), { statusCode: 409 });
    }
    previewTokens.delete(token);
    activeSharedWebsiteRelease = preview.sharedRelease;
    runtime.state = {
      status: "running",
      phase: "Start",
      mode: preview.mode,
      initialMode: preview.mode,
      runId: randomUUID(),
      startedAt: new Date().toISOString(),
      completedAt: "",
      exitCode: null,
      targetCount: preview.mode === "cleanup"
        ? publicCleanupPlan(plan).targetCount
        : plan.targetCount,
      targets: preview.mode === "cleanup"
        ? plan.obsoleteAssetDirectories.map((entry) => ({
          safeName: entry.safeName,
          germanName: entry.safeName,
          scientificName: "",
          reasons: ["verwaister Assetordner wird dauerhaft gelöscht"],
        }))
        : publicPipelinePlan(plan).targets,
      removed: preview.mode === "cleanup" ? plan.obsoleteData : plan.removed,
      pendingFiles: preview.mode === "transfer" ? (plan.pendingFiles ?? []) : [],
      log: [],
      logFile: "",
      error: "",
      reviewAssets: [],
      gitPublished: false,
      gitNoChanges: false,
      summary: "",
      publishAfterAssetOnlyNoAssets: false,
      guidedSpeciesCreation,
      creationId,
    };
    if (creationId) await creationSessions?.checkpoint(creationId, { runId: runtime.state.runId });
    if (preview.mode === "nc-sounds") {
      closeActiveFileStreams((filePath) => extname(filePath).toLowerCase() === ".mp3");
      appendPipelineLog("Offene MP3-Streams im Explorer wurden vor dem Sound-Suchlauf geschlossen.");
      await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
    }
    runtime.assetSnapshot = ["cleanup", "transfer"].includes(preview.mode) ? new Map() : capturePipelineAssets(plan);
    void executePipelineRun(plan).catch(async (error) => {
      appendPipelineLog(`Unerwarteter Pipelinefehler: ${error.message}`);
      runtime.state.error = error.message;
      await finishPipelineRun(1);
    });
    return runtime.state;
  }

  async function savePipelineAssetReview(payload) {
    if (runtime.assetReviewSaving || isAssetWriteActive() || isBackupActive()) {
      const error = new Error("Die aktuelle Medienentscheidung wird bereits gespeichert");
      error.statusCode = 409;
      throw error;
    }
    runtime.assetReviewSaving = true;
    try {
      return await applyPipelineAssetReview(payload);
    } finally {
      runtime.assetReviewSaving = false;
    }
  }

  async function applyPipelineAssetReview(payload) {
    if (runtime.state.status !== "awaiting-review") {
      const error = new Error("Es warten keine neuen Assets auf eine Pflegeentscheidung");
      error.statusCode = 409;
      throw error;
    }
    await assertFreshPipelineTargets();
    if (runtime.state.creationId && creationSessions) {
      await creationSessions.assertCurrent(runtime.state.creationId, runtime.state.targets[0].slug);
    }
    if (await creationAbortRequested()) throw Object.assign(new Error("Abbruch dieser Artanlage ist bereits angefordert. Die Medienprüfung wurde verworfen."), { statusCode: 409 });
    if (String(payload?.runId ?? "") !== runtime.state.runId) {
      const error = new Error("Assetprüfung gehört nicht zum aktuellen Pipeline-Lauf");
      error.statusCode = 409;
      throw error;
    }

    const choices = Array.isArray(payload?.choices) ? payload.choices : [];
    const retryEmptySound = payload?.retrySoundSearch === true;
    if (retryEmptySound && (!runtime.state.guidedSpeciesCreation || runtime.state.targets?.length !== 1
        || runtime.state.reviewAssets.length !== 0 || choices.length !== 0 || payload.confirmed !== true)) {
      throw new Error("Soundsuche benötigt die bestätigte aktuelle Einzelartprüfung ohne offene Medienentscheidungen.");
    }
    const choicesByKey = new Map(
      choices.map((choice) => {
        const decision = String(
          choice.decision ?? (choice.manual === true ? "manual" : choice.manual === false ? "automatic" : ""),
        );
        return [`${choice.safeName}:${choice.type}`, { ...choice, decision }];
      }),
    );
    if (choices.length !== runtime.state.reviewAssets.length || choicesByKey.size !== choices.length
        || [...choicesByKey.keys()].some((key) => !runtime.state.reviewAssets.some((asset) => `${asset.safeName}:${asset.type}` === key))) {
      throw new Error("Medienentscheidungen passen nicht vollständig zur aktuellen Prüfung.");
    }
    for (const asset of runtime.state.reviewAssets) {
      const choice = choicesByKey.get(`${asset.safeName}:${asset.type}`);
      if (!choice || !["automatic", "manual", "reject"].includes(choice.decision)) {
        const error = new Error(`Pflegeentscheidung fehlt für ${asset.germanName} · ${asset.label}`);
        error.statusCode = 400;
        throw error;
      }
      if (choice.decision === "reject" && !["map", "sound"].includes(asset.type)) {
        const error = new Error(`Ablehnen ist für diesen Assettyp nicht möglich: ${asset.germanName}`);
        error.statusCode = 400;
        throw error;
      }
      if (choice.resetSoundRejections !== undefined
        && (choice.resetSoundRejections !== true || choice.decision !== "reject" || asset.type !== "sound")) {
        const error = new Error("Frühere Sound-Ablehnungen können nur zusammen mit dem Überspringen der aktuellen Soundquelle aufgehoben werden");
        error.statusCode = 400;
        throw error;
      }
      if (choice.resetSoundRejections === true && (!asset.url || choice.reviewUrl !== asset.url)) {
        const error = new Error("Die angezeigte Soundprüfung ist nicht mehr aktuell. Bitte die aktuelle Aufnahme erneut prüfen.");
        error.statusCode = 409;
        throw error;
      }
    }

    const registry = await readJson(assetOverridesPath).catch((error) => {
      if (error.code === "ENOENT") return { version: 1, assets: {} };
      throw error;
    });
    registry.version = 1;
    registry.assets ??= {};
    const updatedAt = new Date().toISOString();
    const retryMode = runtime.state.mode === "manual-maps" || runtime.state.mode === "nc-sounds";
    let registryChanged = false;
    let acceptedAny = false;
    let reportNeedsRefresh = false;
    const rejectedSoundAssets = [];
    if (retryEmptySound) {
      const target = runtime.state.targets[0];
      const previous = registry.assets[target.safeName]?.sound;
      if (previous?.rejectedSources) {
        const next = { ...previous, updatedAt };
        delete next.rejectedSources;
        registry.assets[target.safeName].sound = next;
        registryChanged = true;
        reportNeedsRefresh = true;
      }
      rejectedSoundAssets.push({ safeName: target.safeName, germanName: target.germanName, type: "sound" });
      appendPipelineLog(`Frühere Soundquellen erneut zugelassen: ${target.germanName}; vorhandene Dateien und Schutzmarkierungen bleiben erhalten.`);
    }
    const restoreOrRemovePipelineAsset = async (asset) => {
      const previous = runtime.assetSnapshot.get(`${asset.safeName}:${asset.type}`);
      const names = asset.type === "sound"
        ? ["sound.mp3", "credits.json", "spectrogram.webp"]
        : ["map.jpg"];
      for (const fileName of names) {
        const backupPath = asset.backupFiles?.[fileName];
        const allowedBackupRoot = `${resolve(pipelineAssetBackupRoot, runtime.state.runId)}${sep}`;
        const resolvedBackupPath = backupPath ? resolve(backupPath) : "";
        const allowedAssetRoot = `${resolve(repoRoot, "species-assets", asset.safeName)}${sep}`;
        const targetPath = resolve(repoRoot, "species-assets", asset.safeName, fileName);
        if (
          (backupPath && !isPathInside(allowedBackupRoot, resolvedBackupPath))
          || !isPathInside(allowedAssetRoot, targetPath)
        ) {
          throw new Error(`Unsicherer Wiederherstellungspfad für ${asset.germanName}`);
        }
        await assertActiveCreation();
        if (backupPath && existsSync(resolvedBackupPath)) copyFileSync(resolvedBackupPath, targetPath);
        else if (!previous?.exists && existsSync(targetPath)) await unlink(targetPath);
      }
      return previous;
    };
    for (const asset of runtime.state.reviewAssets) {
      const choice = choicesByKey.get(`${asset.safeName}:${asset.type}`);
      const rejectAsset = choice.decision === "reject";
      const rejectSound = rejectAsset && asset.type === "sound";
      const keepPreviousAsset = choice.decision === "manual" && asset.previouslyExisting === true;
      const skipNewRetryCandidate = retryMode
        && choice.decision === "manual"
        && asset.previouslyExisting !== true;
      if (keepPreviousAsset || skipNewRetryCandidate || rejectAsset) {
        const rejectedSource = rejectSound ? rejectedSoundSourceFromCredits(asset) : null;
        const previous = await restoreOrRemovePipelineAsset(asset);
        registry.assets[asset.safeName] ??= {};
        if (previous?.override) registry.assets[asset.safeName][asset.type] = previous.override;
        else delete registry.assets[asset.safeName][asset.type];
        if (asset.type === "sound") {
          if (previous?.spectrogramOverride) {
            registry.assets[asset.safeName].spectrogram = previous.spectrogramOverride;
          } else {
            delete registry.assets[asset.safeName].spectrogram;
          }
          if (rejectSound) {
            rejectedSoundAssets.push(asset);
            const restoredOverride = { ...(registry.assets[asset.safeName].sound ?? {
              manual: previous?.override?.manual === true,
              reason: previous?.override?.reason
                || "Automatische Soundquelle wurde manuell abgelehnt; Quelle wird kuenftig uebersprungen.",
            }) };
            // Clear the restored snapshot, not only the live registry: the next search must
            // keep the current rejection without reviving any earlier exclusions.
            if (choice.resetSoundRejections === true) {
              delete restoredOverride.rejectedSources;
              appendPipelineLog(`Frühere Sound-Ablehnungen aufgehoben: ${asset.germanName}; aktuelle Quelle wird übersprungen.`);
            }
            registry.assets[asset.safeName].sound = {
              ...addRejectedSoundSource(restoredOverride, rejectedSource),
              updatedAt,
            };
            appendPipelineLog(`Soundquelle abgelehnt und gesperrt: ${asset.germanName} (${rejectedSource.key})`);
            reportNeedsRefresh = true;
          }
        } else if (rejectAsset && asset.type === "map") {
          appendPipelineLog(`Karte abgelehnt und entfernt: ${asset.germanName}`);
          reportNeedsRefresh = true;
        }
        if (Object.keys(registry.assets[asset.safeName]).length === 0) {
          delete registry.assets[asset.safeName];
        }
        registryChanged = true;
        continue;
      }

      acceptedAny = true;
      registry.assets[asset.safeName] ??= {};
      const previousAssetOverride = registry.assets[asset.safeName][asset.type];
      const preservedSoundRejections =
        asset.type === "sound" && Array.isArray(previousAssetOverride?.rejectedSources)
          ? previousAssetOverride.rejectedSources
          : [];
      registry.assets[asset.safeName][asset.type] = {
        ...(preservedSoundRejections.length ? { rejectedSources: preservedSoundRejections } : {}),
        manual: choice.decision === "manual",
        ...(asset.type === "map" ? {
          protectFromPipeline: choice.decision === "manual",
          careMode: choice.decision === "manual" ? "manual" : "provider",
          provenance: { provider: "iucn", acquisition: "pipeline", assurance: "program-retrieved" },
        } : {}),
        reason: choice.decision === "manual"
          ? "Nach Pipeline-Import von Felix als manuell gepflegt markiert."
          : "Automatisch durch die Pipeline gepflegt.",
        updatedAt,
      };
      registryChanged = true;
    }

    if (registryChanged) {
      await assertFreshPipelineTargets();
      const tempPath = `${assetOverridesPath}.tmp-${randomUUID()}`;
      try {
        await writeFile(tempPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
        await assertActiveCreation();
        await rename(tempPath, assetOverridesPath);
      } catch (error) {
        await unlink(tempPath).catch(() => {});
        throw error;
      }
    }

    const reviewedMaps = runtime.state.reviewAssets.filter((asset) => asset.type === "map");
    if (reviewedMaps.length) {
      await assertActiveCreation();
      await synchronizeStoredManualMapDocumentation(registry);
    }

    if (reviewedMaps.length && acceptedAny) {
      const assessmentIds = await readJson(assessmentIdsPath).catch(() => ({}));
      for (const asset of reviewedMaps) {
        const choice = choicesByKey.get(`${asset.safeName}:${asset.type}`);
        if (choice.decision === "manual" || choice.decision === "reject") continue;
        const species = getModel().species.find((entry) => entry.safeName === asset.safeName);
        if (species?.iucn?.assessmentId && species.iucn.assessmentId !== "Unbekannt") {
          assessmentIds[asset.safeName] = species.iucn.assessmentId;
        }
      }
      const tempPath = `${assessmentIdsPath}.tmp-${randomUUID()}`;
      await assertActiveCreation();
      await writeFile(tempPath, `${JSON.stringify(assessmentIds, null, 2)}\n`, "utf8");
      await assertActiveCreation();
      await rename(tempPath, assessmentIdsPath);
    }

    runtime.state.reviewAssets = [];
    await creationSessions?.checkpoint(runtime.state.creationId, { runId: runtime.state.runId });
    runtime.state.status = "running";
    runtime.state.phase = "Git-Veröffentlichung";
    await unlink(pendingAssetReviewPath).catch(() => {});
    await refreshModel({ force: true });
    const continueReview = async () => {
      if (runtime.state.mode === "nc-sounds" || reportNeedsRefresh) {
        const reportExitCode = await runPipelineChild(
          process.execPath,
          [join(repoRoot, "update.mjs"), "--report-only", "--quiet-report"],
          "Report-Abgleich",
        );
        if (reportExitCode !== 0) {
          await finishPipelineRun(reportExitCode);
          return;
        }
      }
      if (rejectedSoundAssets.length) {
        const retrySafeNames = new Set(rejectedSoundAssets.map((asset) => asset.safeName));
        const retryTargetSlugs = runtime.state.targets
          .filter((target) => retrySafeNames.has(target.safeName))
          .map((target) => target.slug)
          .filter(Boolean);
        for (const asset of rejectedSoundAssets) {
          if (retryTargetSlugs.length) continue;
          const species = getModel().species.find((entry) => entry.safeName === asset.safeName);
          if (species?.id) retryTargetSlugs.push(species.id);
        }
        const { plan: retryPlan } = await readPipelinePlan(
          "nc-sounds",
          [...new Set(retryTargetSlugs)],
        );
        if (!retryPlan.hasWork) {
          appendPipelineLog("Keine weitere Soundquelle mehr gefunden; bisherige Änderungen werden veröffentlicht.");
          await continueAfterAssetReview();
          return;
        }
        runtime.state.mode = "nc-sounds";
        runtime.state.phase = "Weitere Soundquelle suchen";
        runtime.state.targetCount = retryPlan.targetCount;
        runtime.state.targets = publicPipelinePlan(retryPlan).targets;
        runtime.state.removed = retryPlan.removed;
        runtime.state.publishAfterAssetOnlyNoAssets = true;
        runtime.assetSnapshot = capturePipelineAssets(retryPlan);
        appendPipelineLog("Abgelehnter Sound wurde gesperrt. Suche automatisch nach der nächsten Soundquelle.");
        await executePipelineRun(retryPlan);
        return;
      }
      // A guided creation still owns the new species' pending publication,
      // even when its repeated sound search produced no new asset.
      if (!runtime.state.guidedSpeciesCreation && !acceptedAny && retryMode && !registryChanged) {
        runtime.state.gitNoChanges = true;
        await finishPipelineRun(0);
        return;
      }
      await continueAfterAssetReview();
    };
    void continueReview().catch(async (error) => {
      appendPipelineLog(`Git-Veröffentlichung fehlgeschlagen: ${error.message}`);
      runtime.state.error = error.message;
      await finishPipelineRun(1);
    });
    return runtime.state;
  }


  return {
    readPipelinePlan,
    pendingChangesPayload,
    previewPipeline,
    startPipeline,
    savePipelineAssetReview,
    sendPipelineBackupFile,
    rejectedSoundSourceFromCredits,
    addRejectedSoundSource,
  };
}
