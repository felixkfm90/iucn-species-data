import { existsSync, rmSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { renderSpectrogram } from "../scripts/spectrogram-renderer.mjs";
import {
  probeSoundDuration,
  renderSoundSegments,
} from "../scripts/sound-segment-editor.mjs";
import { createSessionToken } from "./request-security.mjs";
import { createExplorerLanguageCheckService } from "./language-check/explorer-service.mjs";
import { renderPortrait } from "../scripts/portrait-renderer.mjs";
import { cleanupManagedExplorerTemp } from "./temp-retention.mjs";
import { cleanupOrphanTempSessions, createManagedTempSession } from "./temp-session.mjs";
import {
  buildExplorerModel,
  buildExplorerRevision,
} from "./explorer-model.mjs";
import { renderMapJpeg } from "./media-assets.mjs";
import { closeActiveFileStreams, sendJson } from "./http-routing.mjs";
import { createLocalMutationBarrier } from "./local-mutation-barrier.mjs";
import { invokeSharedProjectOperation } from "./project-feature-routes.mjs";
import { startUpdateWithCompletion } from "./update-completion/start.mjs";
import { createInitialProjectImport } from "./shared-project/initial-import.mjs";
import { readLocalArchiveInventory, readTransitionWork } from "./shared-project/transition-work.mjs";
import { BUNDLED_SPECIES_SOURCE, readBundledSpeciesCatalog } from "./species-content/bundled.mjs";
import { createLocalWorkingImportSource } from "./species-content/local-working-source.mjs";
import { createWebsiteReleaseBindings } from "./species-content/website-release-bindings.mjs";
import { explorerStoragePaths } from "./storage-paths.mjs";
import { createProjectTaxonomyBootstrap } from "./taxonomy-project-bootstrap.mjs";
import { createExplorerRequestHandler } from "./request-router.mjs";
import { createSpeciesCreateOperations } from "./species-create.mjs";
import { speciesCreationAvailability } from "./species-creation-availability.mjs";
import { createSpeciesCreationSessionStore } from "./species-creation-session.mjs";
import { createTaxonomyNamePreferenceService } from "./taxonomy-name-preference-service.mjs";
import { createSpeciesDeleteOperations } from "./species-delete.mjs";
import { createSpeciesEditOperations } from "./species-edit.mjs";
import { createTaxonomyEditOperations } from "./taxonomy-edit.mjs";
import { createEditBackupRestorationOperations } from "./edit-backup-restoration.mjs";
import { createMapAssetOperations } from "./map-asset-workflow.mjs";
import { createSoundAssetOperations } from "./sound-asset-workflow.mjs";
import { createPortraitAssetOperations } from "./portrait-asset-workflow.mjs";
import { createAssetMaintenanceOperations } from "./asset-maintenance.mjs";
import { createPipelineController } from "./pipeline-controller.mjs";
import { createProjectPublicationService } from "./project-publication.mjs";
import { createBackupService } from "./backup-service.mjs";
import { createExplorerDeviceBackupProvider } from "./shared-project/explorer-backup.mjs";
import { createTaxonomyReferenceService } from "./taxonomy-reference-service.mjs";
import { prepareTaxonomyPublicationInWorker } from "./taxonomy-publication-process.mjs";
import { createTaxonomyMaintenanceService } from "./taxonomy-maintenance-service.mjs";
import { createTaxonomyMasterService } from "./taxonomy-master-service.mjs";
import { createTaxonomyUpdateCoordinator } from "./taxonomy-update-coordinator.mjs";
import { createLightroomCloseGate } from "./lightroom-close-gate.mjs";
import { createLightroomUsageRequestService } from "./lightroom-usage-request.mjs";
import { rebuildLightroomSearchPackage } from "./lightroom-search-update.mjs";
import { publishTaxonomyPair, rollbackTaxonomyPair } from "./taxonomy-publication.mjs";
import { readTaxonomyPublication } from "./taxonomy-publication-storage.mjs";
import {
  defaultLightroomSearchRoot,
  inspectLightroomSearchPackages,
} from "./lightroom-search-storage.mjs";
import { createTaxonomyProviderRefreshService } from "./taxonomy-provider-refresh-service.mjs";
import { createTaxonomySupplementService } from "./taxonomy-supplement-service.mjs";
import { defaultTaxonomyRoot } from "./taxonomy-storage.mjs";
import { createWebsiteSpeciesPagesService } from "./website-species-pages.mjs";
import { createWebsiteAltTextsService } from "./website-alt-service.mjs";

const APP_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(APP_DIR, "..");
const PUBLIC_DIR = join(APP_DIR, "public");
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4177;
const PREVIEW_TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_MAP_PREVIEW_BODY_BYTES = 28 * 1024 * 1024;
const MAX_SOUND_PREVIEW_BODY_BYTES = 68 * 1024 * 1024;
const MAX_PORTRAIT_PREVIEW_BODY_BYTES = 28 * 1024 * 1024;
const PIPELINE_LOG_LINE_LIMIT = 400;
const BACKUP_LOG_LINE_LIMIT = 400;
const DEFAULT_NAS_BACKUP_ROOT = "W:\\Website Datenbank Backup";
const LOCAL_SETTINGS_FILE = "local-settings.json";
async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}



function hashText(value) {
  return createHash("sha256").update(value).digest("hex");
}

function compactTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}


async function writeJsonAtomic(filePath, value) {
  await writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeTextAtomic(filePath, nextText) {
  const tempPath = `${filePath}.tmp-${randomUUID()}`;
  try {
    await writeFile(tempPath, nextText, "utf8");
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}


export async function createExplorerServer({
  repoRoot = REPO_ROOT,
  retireLocalWorkspace = false,
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  publishAssetChanges = false,
  rebuildReportAfterAssetSave = true,
  nasBackupRoot = process.env.IUCN_NAS_BACKUP_DIR || DEFAULT_NAS_BACKUP_ROOT,
  spectrogramRenderer = renderSpectrogram,
  soundDurationProbe = probeSoundDuration,
  soundSegmentRenderer = renderSoundSegments,
  portraitRenderer = renderPortrait,
  mapImageRenderer = renderMapJpeg,
  sessionProtection = true,
  taxonomyRoot = defaultTaxonomyRoot(process.env, repoRoot),
  lightroomSearchRoot = defaultLightroomSearchRoot(process.env, repoRoot),
  lightroomCloseGate = null,
  pipelineSpawnProcess,
  websitePagesService = createWebsiteSpeciesPagesService(),
  websiteAltTextsService = null,
  websiteAltTransferAdapter = null,
  sharedProjectService = null,
  sharedProjectOptions = null,
  sharedProjectImportOptions = null,
  websiteAltSyncService = null,
  websiteAltSyncOptions = null,
  pageAuthoringOptions = null,
  localAiService = null,
  localAiOptions = null,
  languageCheckService = null,
  languageCheckOptions = null,
  deviceBackupProfile = null,
  deviceBackupProvider = null,
  backupServiceFactory = createBackupService,
  updateCompletionFactory = null,
  taxonomyBootstrapPolicy = null,
} = {}) {
  await cleanupManagedExplorerTemp({ repoRoot, phase: "startup" });
  await cleanupOrphanTempSessions({ repoRoot, owner: "explorer" });
  const tempSession = await createManagedTempSession({ repoRoot, owner: "explorer" });
  let model, modelRevision;
  let modelRefreshPromise = null;
  const previewTokens = new Map();
  const sessionToken = createSessionToken();
  const mutationBarrier = createLocalMutationBarrier();
  const websiteReleaseBindings = createWebsiteReleaseBindings({ repoRoot, storageRoot: explorerStoragePaths({ repoRoot }).dataRoot });
  const localSettingsPath = join(repoRoot, "species-explorer", LOCAL_SETTINGS_FILE);
  const archiveSettings = sharedProjectService || sharedProjectOptions
    ? await readJson(localSettingsPath).catch(error => { if (error.code === "ENOENT") return {}; throw error; }) : {};
  const { localMediaArchiveRoot, localMediaArchiveIdentitySha256 } = archiveSettings || {};
  let sharedProject = sharedProjectService;
  let sharedProjectInitializationFailed = false;
  if (!sharedProject && sharedProjectOptions) {
    try {
      sharedProject = await (await import("./shared-project/explorer-service.mjs")).createExplorerSharedProjectService({
        ...sharedProjectOptions, repoRoot, websiteReleaseBindings, localMediaArchiveRoot, localMediaArchiveIdentitySha256, retireLocalWorkspace });
    }
    catch { sharedProjectInitializationFailed = true; }
  }
  const bootstrapDataRoot = explorerStoragePaths({ repoRoot }).dataRoot;
  const taxonomyBootstrap = taxonomyBootstrapPolicy?.projectAuthentication && sharedProject?.getWindowsUpdateAccess
    && taxonomyRoot === join(bootstrapDataRoot, "taxonomy") && lightroomSearchRoot === join(bootstrapDataRoot, "lightroom")
    ? createProjectTaxonomyBootstrap({ dataRoot: bootstrapDataRoot, policy: taxonomyBootstrapPolicy,
      getProjectAccess: (origin, options) => sharedProject.getWindowsUpdateAccess(origin, options) }) : null;
  let taxonomyBootstrapTimer;
  const taxonomyBootstrapActive = () => ["checking", "downloading", "verifying"].includes(taxonomyBootstrap?.status().status);
  function startTaxonomyBootstrap(options) {
    if (!isTaxonomyActive({ includeStoppedWorkflows: false })) void taxonomyBootstrap?.start(options);
  }
  let initialProjectImport = null, initialProjectImportFailed = false;
  if (sharedProject && sharedProjectImportOptions && !retireLocalWorkspace) {
    try {
      if (sharedProjectImportOptions.sourceKind !== undefined && !["public-catalog", "working-records"].includes(sharedProjectImportOptions.sourceKind)) throw new Error("Unbekannte feste Importquelle.");
      const sourceAdapter = sharedProjectImportOptions.sourceAdapter || (sharedProjectImportOptions.sourceKind === "working-records"
        ? createLocalWorkingImportSource({ repoRoot, readCatalog: sharedProjectImportOptions.readWorkingCatalog }) : null);
      initialProjectImport = createInitialProjectImport({ ...sharedProjectImportOptions, service: sharedProject, sourceAdapter,
        readTransitionStatus: readLocalTransitionStatus,
        ...(sourceAdapter ? {} : { readCatalog: () => readBundledSpeciesCatalog(repoRoot),
          expectedSha256: BUNDLED_SPECIES_SOURCE.sha256, expectedSpeciesCount: BUNDLED_SPECIES_SOURCE.speciesCount }) }); }
    catch { initialProjectImportFailed = true; }
  }
  let application;
  const websiteAltTexts = websiteAltTextsService || createWebsiteAltTextsService({ repoRoot,
    transferAdapter: websiteAltTransferAdapter });
  let websiteAltSync = websiteAltSyncService, websiteAltSyncInitializationFailed = false;
  if (!websiteAltSync && websiteAltSyncOptions) {
    try { websiteAltSync = (await import("./shared-project/explorer-alt-sync.mjs")).createExplorerWebsiteAltSync({
      ...websiteAltSyncOptions, websiteAltTexts, sharedProject }); }
    catch { websiteAltSyncInitializationFailed = true; }
  }
  let localAi = localAiService, localAiInitializationFailed = false;
  let pageAuthoring = null, pageAuthoringInitializationFailed = false;
  if (sharedProject && pageAuthoringOptions) {
    try { pageAuthoring = await sharedProject.createPageAuthoringService({ ...pageAuthoringOptions, repoRoot,
      cmsAdapter:websiteAltTransferAdapter }); }
    catch { pageAuthoringInitializationFailed = true; }
  }
  if (!localAi && localAiOptions) {
    try { localAi = (await import("./local-ai/explorer-service.mjs")).createExplorerLocalAiService({ ...localAiOptions,
      repoRoot, websiteAltTexts, async species() {
        if (retireLocalWorkspace) return (await sharedProject?.speciesWorkspace?.read())?.species ?? [];
        await ensureLocalModel();
        return model.species;
      }, sharedProject, pageAuthoring }); }
    catch { localAiInitializationFailed = true; }
  }
  let languageCheck = languageCheckService;
  if (!languageCheck && languageCheckOptions?.enabled === true) {
    try { languageCheck = createExplorerLanguageCheckService({ ...languageCheckOptions, repoRoot, sharedProject }); }
    catch { /* Missing local grammar tools must leave regular text editing usable. */ }
  }
  const speciesListPath = join(repoRoot, "species_list.json");
  const speciesDataPath = join(repoRoot, "speciesData.json");
  const speciesReferenceMappingsPath = join(repoRoot, "species-reference-mappings.json");
  const taxonomyReferenceCorrectionsPath = join(
    repoRoot,
    "taxonomy-reference-corrections.json",
  );
  const taxonomyNamePreference = createTaxonomyNamePreferenceService({
    searchRoot: lightroomSearchRoot, taxonomyRoot, correctionsPath: taxonomyReferenceCorrectionsPath,
  });
  const assetOverridesPath = join(repoRoot, "species-assets-overrides.json");
  const taxonomyOverridesPath = join(repoRoot, "species-taxonomy-overrides.json");
  const assessmentIdsPath = join(repoRoot, "lastSavedAssessmentId.json");
  const manualMapOverridesPath = join(repoRoot, "docs", "manual-map-overrides.md");
  const backupDir = join(repoRoot, "species-explorer", "backups");
  const pipelineLogDir = join(repoRoot, "species-explorer", "logs");
  const pipelineAssetBackupRoot = join(repoRoot, "species-explorer", "pipeline-asset-backups");
  const assetStagingRoot = tempSession.root;
  const stageFilePath = (filename) => tempSession.filePath(filename);
  const assetBackupRoot = join(repoRoot, "species-explorer", "asset-backups");
  const pendingAssetReviewPath = join(repoRoot, "species-explorer", "pending-asset-review.json");
  const creationSessions = createSpeciesCreationSessionStore({ repoRoot });
  await creationSessions.recoverPublications();
  const taxonomySupplements = createTaxonomySupplementService({
    taxonomyRoot,
    correctionsPath: taxonomyReferenceCorrectionsPath,
  });
  const taxonomyReference = createTaxonomyReferenceService({
    taxonomyRoot,
    supplementService: taxonomySupplements,
  });
  const taxonomyProviderRefresh = createTaxonomyProviderRefreshService({
    taxonomyRoot,
    repoRoot,
    supplementService: taxonomySupplements,
  });
  let taxonomyMaintenanceService = null;
  let taxonomyMasterService = null;
  let taxonomyUpdateCoordinator = null;
  const usageRequests = createLightroomUsageRequestService({ taxonomyRoot });
  const closeGate = lightroomCloseGate || createLightroomCloseGate({ taxonomyRoot, usageRequests });
  let pipelineProcess = null;
  let assetWriteActive = false;
  let creationMutationActive = false;
  let activeAssetCreationId = "";
  let pipelineAssetSnapshot = new Map();
  let pipelineState = {
    status: "idle",
    phase: "",
    mode: "",
    initialMode: "",
    runId: "",
    startedAt: "",
    completedAt: "",
    exitCode: null,
    targetCount: 0,
    targets: [],
    removed: [],
    log: [],
    logFile: "",
    error: "",
    reviewAssets: [],
    gitPublished: false,
    publishAfterAssetOnlyNoAssets: false,
  };
  if (existsSync(pendingAssetReviewPath)) {
    try {
      const pending = await readJson(pendingAssetReviewPath);
      if (pending?.status === "awaiting-review" && Array.isArray(pending.reviewAssets)) {
        pipelineState = pending;
        if (pending.creationId) {
          try {
            await creationSessions.assertActive(pending.creationId, pending.targets?.[0]?.slug, { allowAbortRequested: true });
          } catch (error) {
            await unlink(pendingAssetReviewPath);
            pipelineState = { ...pending, status: "detached", phase: "Alter Artanlage-Auftrag beendet", reviewAssets: [],
              error: `Die alte Medienprüfung wurde verworfen: ${error.message}`, completedAt: new Date().toISOString() };
          }
        }
      }
    } catch {
      // Eine unlesbare lokale Statusdatei wird beim nächsten erfolgreichen Lauf ersetzt.
    }
  }

  async function refreshModel({ force = false } = {}) {
    if (modelRefreshPromise) return modelRefreshPromise;
    modelRefreshPromise = (async () => {
      const currentRevision = await buildExplorerRevision(repoRoot);
      if (!force && model && currentRevision === modelRevision) return false;
      try { model = await buildExplorerModel(repoRoot); }
      catch (cause) {
        throw Object.assign(new Error("Der lokale Artbestand konnte nicht gelesen werden.", { cause }),
          { statusCode: 503, code: "local_workspace_unavailable" });
      }
      modelRevision = currentRevision;
      return true;
    })();
    try {
      return await modelRefreshPromise;
    } finally {
      modelRefreshPromise = null;
    }
  }

  async function ensureLocalModel() {
    if (!model) await refreshModel();
  }

  function cleanupPreviewTokens() {
    const now = Date.now();
    for (const [token, preview] of previewTokens) {
      if (preview.expiresAt === null && (preview.type === "create"
          || (preview.type === "portrait-asset" && preview.createToken))) continue;
      if (preview.expiresAt > now) continue;
      if (["map-asset", "sound-asset", "portrait-asset"].includes(preview.type) && preview.stagingPath) {
        rmSync(preview.stagingPath, { force: true });
      }
      if (preview.type === "portrait-asset" && preview.inputStagingPath) {
        rmSync(preview.inputStagingPath, { force: true });
      }
      if (preview.type === "sound-asset" && preview.spectrogramStagingPath) {
        rmSync(preview.spectrogramStagingPath, { force: true });
      }
      previewTokens.delete(token);
    }
  }

  function isPipelineProcessActive() {
    return pipelineProcess || pipelineState.status === "running" || pipelineState.status === "awaiting-review";
  }

  function isTaxonomyActive({ includeStoppedWorkflows = true } = {}) {
    return Boolean(taxonomyBootstrapActive() || taxonomyMaintenanceService?.isActive()
      || taxonomyMasterService?.isActive()
      || (includeStoppedWorkflows ? taxonomyUpdateCoordinator?.isBusy() : taxonomyUpdateCoordinator?.blocksProgramUpdate()));
  }

  function isPipelineActive() {
    return Boolean(isPipelineProcessActive() || isTaxonomyActive());
  }

  const backupService = await backupServiceFactory({
    repoRoot,
    defaultBackupRoot: nasBackupRoot,
    localSettingsPath,
    localSettingsFile: LOCAL_SETTINGS_FILE,
    workspaceProfileId: deviceBackupProfile?.deviceId,
    backupLogLineLimit: BACKUP_LOG_LINE_LIMIT,
    tempSession,
    isPipelineActive,
    isAssetWriteActive: () => assetWriteActive || creationMutationActive,
    deviceBackupProvider: deviceBackupProvider || (deviceBackupProfile ? createExplorerDeviceBackupProvider({
      ...deviceBackupProfile, sharedProject, initialProjectImport, websiteAltSync, pageAuthoring,
      websiteAltSyncConfigured: Boolean(websiteAltSyncOptions || websiteAltSyncService), pageAuthoringConfigured: Boolean(pageAuthoringOptions), tempSession,
    }) : null),
  });
  const {
    runCommandCapture,
    synchronizeProjectStatusForPublication,
    readPendingProjectChanges,
    sharedWebsiteReleaseState,
    prepareReviewedWebsiteCommit,
    finalizeReviewedWebsiteCommit,
    resumeReviewedWebsiteCommit,
    assertReviewedWebsiteDestination,
    verifiedWebsiteCommit,
    pendingAssetSpeciesFromFiles,
  } = createProjectPublicationService({ repoRoot });

  async function runAssetCommandCapture(command, args) {
    if (command === "git" && ["add", "commit", "push"].includes(args[0])) {
      const { bindings, publicationPending } = await websiteReleaseBindings.read();
      if (publicationPending || bindings.length) {
        throw Object.assign(new Error("Übernommene gemeinsame Artfassungen warten auf die gemeinsame Website-Freigabe."), { statusCode: 409 });
      }
      if ((await creationSessions.list()).some((job) => job.abortRequested)) {
        throw Object.assign(new Error("Abbruch einer Artanlage ist angefordert. Die Veröffentlichung wird angehalten."), { statusCode: 409 });
      }
      if (activeAssetCreationId) await creationSessions.checkpoint(activeAssetCreationId, { publicationStarted: true });
    }
    return runCommandCapture(command, args);
  }

  const {
    publicSettingsPayload,
    saveBackupSettings,
    saveWorkspaceSettings,
    previewNasBackup,
    startNasBackup,
    listArchives: listNasBackupArchives,
    isBackupActive,
    getState: getBackupState,
  } = backupService;

  taxonomyMaintenanceService = createTaxonomyMaintenanceService({
    taxonomyRoot,
    repoRoot,
    referenceService: taxonomyReference,
    supplementService: taxonomySupplements,
    providerRefreshService: taxonomyProviderRefresh,
    mappingsPath: speciesReferenceMappingsPath,
    speciesListPath,
    isProjectBusy: () => Boolean(
      isPipelineProcessActive()
      || isBackupActive()
      || assetWriteActive
      || creationMutationActive
      || taxonomyMasterService?.isActive()
    ),
  });
  taxonomyMasterService = createTaxonomyMasterService({
    taxonomyRoot,
    backgroundBuild: true,
    referenceService: taxonomyReference,
    supplementService: taxonomySupplements,
    speciesListPath,
    correctionsPath: taxonomyReferenceCorrectionsPath,
    lightroomSearchRoot,
    inspectLightroomPackages: () => inspectLightroomSearchPackages(lightroomSearchRoot),
    publishPair: (options) => {
      const operation = options.sourceSlot === "previous" && readTaxonomyPublication(taxonomyRoot)
        ? rollbackTaxonomyPair : publishTaxonomyPair;
      return operation({ ...options, taxonomyRoot, searchRoot: lightroomSearchRoot,
        prepare: async (prepareOptions) => prepareTaxonomyPublicationInWorker({
          ...prepareOptions, projectRevision: await buildExplorerRevision(repoRoot),
        }),
      });
    },
    rebuildLightroomPackage: async ({ onProgress }) => rebuildLightroomSearchPackage({
      repoRoot,
      taxonomyRoot,
      searchRoot: lightroomSearchRoot,
      projectRevision: await buildExplorerRevision(repoRoot),
      onProgress,
    }),
    isProjectBusy: () => Boolean(
      isPipelineProcessActive()
      || isBackupActive()
      || assetWriteActive
      || creationMutationActive
      || taxonomyMaintenanceService?.isActive()
    ),
  });
  await taxonomyMasterService.ensureCorrectionBaseline().catch(() => false);
  void taxonomyMaintenanceService.startupCheck();
  taxonomyUpdateCoordinator = createTaxonomyUpdateCoordinator({ taxonomyRoot,
    maintenanceService: taxonomyMaintenanceService, masterService: taxonomyMasterService,
    checkStartReady: (context) => closeGate.ready(context),
    isRestartBlocked: () => Boolean(taxonomyBootstrapActive() || isPipelineProcessActive() || isBackupActive() || assetWriteActive || creationMutationActive),
    prepareStart: lightroomCloseGate ? undefined : (job) => usageRequests.prepare(job),
    onStateChange: lightroomCloseGate ? undefined : (job) => usageRequests.syncJob(job),
    prepareProtectedUsageRenewal: (context) => taxonomyMasterService.prepareProtectedUsageRenewal(context), pollIntervalMs: 10000 });
  await taxonomyUpdateCoordinator.restore();

  async function assertUpdateRouteAllowed(action) {
    if (taxonomyBootstrapActive() && action !== "catalog-usage-preview" && action !== "catalog-usage-save") {
      throw Object.assign(new Error("Das Lightroom-Suchpaket wird gerade eingerichtet."), { statusCode: 409 });
    }
    if (!taxonomyUpdateCoordinator.isBusy()) return;
    const sequence = await taxonomyUpdateCoordinator.status();
    const readOnly = action === "preview" || action.endsWith("-preview") || action.endsWith("-browse");
    const decision = ["decide", "decide-project-conflict", "identity-save", "classification-save", "classification-deferral-save"].includes(action);
    const usage = ["catalog-usage-save", "catalog-usage-preview"].includes(action);
    if (readOnly || usage || decision && sequence.status === "waiting-decisions") return;
    throw Object.assign(new Error("Der gespeicherte Datenbank-Updateauftrag besitzt den Ablauf. Bitte dessen Fortsetzen/Pause verwenden."), { statusCode: 409 });
  }

  function newSpeciesAvailability() {
    return speciesCreationAvailability({ updateWorkflow: taxonomyUpdateCoordinator.status(),
      databaseActive: taxonomyMaintenanceService.isActive() || taxonomyMasterService.isActive(),
      backupActive: isBackupActive(), assetWriteActive, creationMutationActive });
  }

  async function continueAfterDecision(result) {
    if (taxonomyUpdateCoordinator.status().status !== "waiting-decisions") return result;
    const workflow = await taxonomyUpdateCoordinator.afterConfirmedDecision();
    return { ...result, updateWorkflow: workflow };
  }

  const pipelineRuntime = {
    get state() { return pipelineState; },
    set state(value) { pipelineState = value; },
    get process() { return pipelineProcess; },
    set process(value) { pipelineProcess = value; },
    get assetSnapshot() { return pipelineAssetSnapshot; },
    set assetSnapshot(value) { pipelineAssetSnapshot = value; },
  };
  const {
    pendingChangesPayload,
    previewPipeline,
    startPipeline,
    savePipelineAssetReview,
    sendPipelineBackupFile,
    rejectedSoundSourceFromCredits,
    addRejectedSoundSource,
  } = createPipelineController({
    repoRoot,
    speciesListPath,
    assetOverridesPath,
    assessmentIdsPath,
    manualMapOverridesPath,
    pipelineLogDir,
    pipelineAssetBackupRoot,
    pendingAssetReviewPath,
    previewTokens,
    previewTokenTtlMs: PREVIEW_TOKEN_TTL_MS,
    pipelineLogLineLimit: PIPELINE_LOG_LINE_LIMIT,
    runtime: pipelineRuntime,
    getModel: () => model,
    refreshModel,
    cleanupPreviewTokens,
    readPendingProjectChanges,
    sharedWebsiteReleaseState,
    prepareReviewedWebsiteCommit,
    finalizeReviewedWebsiteCommit,
    verifiedWebsiteCommit,
    assertReviewedWebsiteDestination,
    readSharedWebsiteBindings: websiteReleaseBindings.read,
    readWebsitePublication: websiteReleaseBindings.readPublication,
    recordWebsitePublication: websiteReleaseBindings.recordPublication,
    finishWebsitePublication: websiteReleaseBindings.finishPublication,
    resumeReviewedWebsiteCommit: async (state, commit) => {
      if (assetWriteActive || creationMutationActive || isPipelineActive() || isBackupActive()) {
        throw Object.assign(new Error("Bitte die laufende Speicherung oder Datenaktualisierung zuerst abschließen."), { statusCode: 409 });
      }
      creationMutationActive = true;
      try { return await resumeReviewedWebsiteCommit(state, commit); }
      finally { creationMutationActive = false; }
    },
    sharedWebsiteReleaseAuthority: async (scope, bindings, verifyRevisions) => {
      if (!sharedProject?.websiteReleaseAuthority) throw Object.assign(new Error("Die gemeinsame Anmeldung ist nicht verfügbar."), { statusCode: 409 });
      return sharedProject.websiteReleaseAuthority(scope, bindings, verifyRevisions);
    },
    pendingAssetSpeciesFromFiles,
    isPipelineActive,
    isBackupActive,
    isAssetWriteActive: () => assetWriteActive || creationMutationActive,
    hashText,
    compactTimestamp,
    readJson,
    creationSessions,
    abortCreation: abortOwnedCreation,
    spawnProcess: pipelineSpawnProcess,
  });

  const assetOperationContext = {
    repoRoot,
    assetOverridesPath,
    manualMapOverridesPath,
    assetStagingRoot,
    stageFilePath,
    assetBackupRoot,
    previewTokens,
    previewTokenTtlMs: PREVIEW_TOKEN_TTL_MS,
    cleanupPreviewTokens,
    getModel: () => model,
    refreshModel,
    getPipelineState: () => pipelineState,
    getPipelineProcess: () => pipelineProcess,
    isAssetWriteActive: () => assetWriteActive,
    setAssetWriteActive(value) { assetWriteActive = Boolean(value); },
    publishAssetChanges,
    rebuildReportAfterAssetSave,
    runCommandCapture: runAssetCommandCapture,
    synchronizeProjectStatusForPublication,
    hashText,
  };

  const {
    previewMapAsset,
    saveMapAsset,
    mapAssetSourceRevision,
  } = createMapAssetOperations({
    ...assetOperationContext,
    mapImageRenderer,
  });
  const {
    previewSoundAsset,
    previewEditedSoundAsset,
    saveSoundAsset,
    rejectCurrentSoundAsset,
    resetSoundRejections,
    soundAssetSourceRevision,
  } = createSoundAssetOperations({
    ...assetOperationContext,
    spectrogramRenderer,
    soundDurationProbe,
    soundSegmentRenderer,
    rejectedSoundSourceFromCredits,
    addRejectedSoundSource,
  });
  const {
    createPortraitPrompt,
    previewPortraitAsset,
    savePortraitAsset,
    portraitAssetSourceRevision,
    removePreviousPortraitPreviews,
  } = createPortraitAssetOperations({
    ...assetOperationContext,
    portraitRenderer,
  });

  const {
    createAssetMutationPreview,
    runConfirmedAssetMutation,
    deleteSpeciesAsset,
    restoreSpeciesAsset,
  } = createAssetMaintenanceOperations({
    ...assetOperationContext,
    sessionProtection,
    mapAssetSourceRevision,
    soundAssetSourceRevision,
    portraitAssetSourceRevision,
  });

  const {
    prepareSharedNewSpecies,
    previewNewSpecies,
    discardNewSpecies,
    createNewSpeciesPortraitPrompt,
    previewNewSpeciesPortrait,
    saveNewSpecies,
  } = createSpeciesCreateOperations({
    repoRoot,
    speciesListPath,
    backupDir,
    assetStagingRoot,
    stageFilePath,
    previewTokens,
    cleanupPreviewTokens,
    getModel: () => model,
    refreshModel,
    hashText,
    compactTimestamp,
    isPipelineBusy: () => Boolean(
      isPipelineActive()
    ),
    isAssetWriteActive: () => assetWriteActive,
    portraitAssetSourceRevision,
    removePreviousPortraitPreviews,
    portraitRenderer,
    creationSessions,
    isBackupActive,
    assertTaxonomyAssignable: (id) => taxonomyReference.assertAssignable(id),
  });
  sharedProject?.configureSpeciesCreationSource?.(prepareSharedNewSpecies);

  const {
    previewSpeciesDelete,
    saveSpeciesDelete,
  } = createSpeciesDeleteOperations({
    repoRoot,
    speciesListPath,
    backupDir,
    previewTokens,
    previewTokenTtlMs: PREVIEW_TOKEN_TTL_MS,
    cleanupPreviewTokens,
    getModel: () => model,
    refreshModel,
    hashText,
    compactTimestamp,
  });

  const {
    previewSpeciesEdit,
    saveSpeciesEdit,
  } = createSpeciesEditOperations({
    repoRoot,
    speciesListPath,
    assetOverridesPath,
    taxonomyOverridesPath,
    assessmentIdsPath,
    manualMapOverridesPath,
    backupDir,
    previewTokens,
    previewTokenTtlMs: PREVIEW_TOKEN_TTL_MS,
    cleanupPreviewTokens,
    getModel: () => model,
    refreshModel,
    hashText,
    compactTimestamp,
    readJson,
    writeJsonAtomic,
    writeTextAtomic,
  });

  const {
    previewTaxonomyEdit,
    saveTaxonomyEdit,
  } = createTaxonomyEditOperations({
    speciesDataPath,
    taxonomyOverridesPath,
    backupDir,
    previewTokens,
    previewTokenTtlMs: PREVIEW_TOKEN_TTL_MS,
    cleanupPreviewTokens,
    getModel: () => model,
    refreshModel,
    hashText,
    compactTimestamp,
    writeJsonAtomic,
  });

  const { listEditBackups, previewEditBackupRestoration, saveEditBackupRestoration,
    listSharedBackups, previewSharedBackup, stageSharedBackup } = createEditBackupRestorationOperations({
    repoRoot, backupDir, speciesListPath, speciesDataPath, taxonomyOverridesPath,
    getModel: () => model, previewTokens, previewTokenTtlMs: PREVIEW_TOKEN_TTL_MS,
    cleanupPreviewTokens, previewSpeciesEdit, saveSpeciesEdit, previewTaxonomyEdit, saveTaxonomyEdit,
    getSharedSpeciesEditor: () => sharedProject?.speciesEditor,
    localMediaArchiveRoot, localMediaArchiveIdentitySha256,
  });

  async function abortOwnedCreation(creationId) {
    assetWriteActive = true;
    try {
      const result = await creationSessions.abort(creationId);
      for (const [key, item] of previewTokens) {
        if (item.creationId !== result.id && item.id !== result.slug) continue;
        for (const filename of [item.stagingPath, item.inputStagingPath, item.spectrogramStagingPath]) {
          if (filename) rmSync(filename, { force: true });
        }
        previewTokens.delete(key);
      }
      if (result.runId && pipelineState.runId === result.runId) {
        await unlink(pendingAssetReviewPath).catch((error) => { if (error.code !== "ENOENT") throw error; });
        pipelineState = { ...pipelineState, status: "aborted", phase: "Artanlage abgebrochen",
          reviewAssets: [], error: "", completedAt: new Date().toISOString(), gitPublished: false };
        pipelineAssetSnapshot = new Map();
      }
      await refreshModel({ force: true });
      return { ...result, pipelineRequired: false };
    } finally { assetWriteActive = false; }
  }

  async function saveCreationAsset(id, payload, operation, action, assetType) {
    if (creationMutationActive) throw Object.assign(new Error("Eine Artanlage wird bereits gespeichert oder zurückgenommen."), { statusCode: 409 });
    creationMutationActive = true;
    const requestedCreationId = payload?.creationId || previewTokens.get(String(payload?.token ?? ""))?.creationId;
    let creationId = "";
    let validated = false;
    let savedSoundMetadata = false;
    try {
      await creationSessions.recoverPublications();
      const existingJob = await creationSessions.findBySlug(id);
      if (existingJob?.publication) throw Object.assign(new Error("Diese Art wartet noch auf ihren bestätigten Transfer. Bitte zuerst Änderungen übertragen. Ihre Dateien und Rücknahmesicherung bleiben erhalten."), { statusCode: 409 });
      // A completed publication leaves a historical receipt, not a lock on the media editor.
      creationId = existingJob && !existingJob.publicationStarted ? existingJob.id : "";
      activeAssetCreationId = creationId;
      if (existingJob?.abortRequested || existingJob?.status === "aborting") throw Object.assign(new Error("Die Artanlage wird bereits abgebrochen; diese Speicherung ist veraltet."), { statusCode: 409 });
      if (requestedCreationId && requestedCreationId !== existingJob?.id) await creationSessions.assertCurrent(requestedCreationId, id);
      if (creationId) await creationSessions.assertCurrent(creationId, id);
      if (["save", "reject", "rejections-reset"].includes(action)) {
        await refreshModel({ force: true });
        const input = JSON.parse(await readFile(speciesListPath, "utf8"));
        if (!input.some((item) => `${item.genus}${item.species}`.toLowerCase() === String(id).toLowerCase())) {
          throw Object.assign(new Error("Die Art dieser Assetprüfung wurde gelöscht. Die veraltete Speicherung wurde angehalten."), { statusCode: 409 });
        }
      }
      validated = true;
      const result = await operation();
      savedSoundMetadata = assetType === "sound" && action === "save" && result.saved === true;
      return result;
    } finally {
      try { if (creationId && validated) await creationSessions.checkpoint(creationId,
        { ownedRegistryMetadataKeys: savedSoundMetadata ? ["spectrogramGenerator"] : [] }); }
      finally { activeAssetCreationId = ""; creationMutationActive = false; }
    }
  }

  function readLocalTransitionStatus() {
    // A stopped taxonomy workflow still owns its update journal. Inventory reads can
    // proceed while no worker is active or scheduled to start without user input.
    const localPipelineBusy = () => Boolean(isPipelineProcessActive() || isTaxonomyActive({ includeStoppedWorkflows: false }));
    const localArchiveBusy = () => mutationBarrier.active > 1 || localPipelineBusy() || assetWriteActive || isBackupActive();
    async function readLocalArchives(directory, entryType) {
      if (localArchiveBusy()) return { busy: true };
      const inventory = await readLocalArchiveInventory(repoRoot, directory, entryType);
      return { ...inventory, busy: localArchiveBusy() };
    }
    return readTransitionWork({
      async readCreation() {
        if (creationMutationActive || localPipelineBusy()) return { busy: true };
        const open = await creationSessions.readOpenCount();
        return { known: true, busy: creationMutationActive || localPipelineBusy(), open };
      },
      async readTransfer() {
        // The compare POST itself holds one lease so close waits for the entire read.
        const transferBusy = () => mutationBarrier.active > 1 || localPipelineBusy();
        if (transferBusy()) return { busy: true };
        const work = await pendingChangesPayload();
        return { known: !work.error, busy: transferBusy(),
          pending: work.hasPendingChanges, files: work.pendingFileCount, species: work.manualChangeCount };
      },
      readLocalCaptions: () => websiteAltTexts.readLocalDraftStatus?.(),
      readSharedCaptions: () => websiteAltSync?.blockingState(),
      readArtPages() {
        const status = pageAuthoring?.blockingState();
        return status && { ...status, unassigned: status.legacyUnassignedDrafts };
      },
      readLocalEditArchives: () => readLocalArchives(backupDir, "files"),
      readLocalMediaArchives: () => readLocalArchives(assetBackupRoot, "folders"),
    });
  }

  async function readLocalWorkState({ forProgramUpdate = false } = {}) {
    const pendingWrites = retireLocalWorkspace
      ? websiteReleaseBindings.readPublication().then(publication => ({ hasPendingChanges: Boolean(publication) }))
      : pendingChangesPayload();
    const [pendingChanges, website, shared, sharedAlt, sharedPages] = await Promise.all([
      pendingWrites, websiteAltTexts.snapshot(), sharedProject?.snapshot(), websiteAltSync?.blockingState(), pageAuthoring?.blockingState(),
    ]);
    const sharedKnown = !sharedProjectInitializationFailed && (!sharedProject || typeof shared?.busy === "boolean"
      && Number.isSafeInteger(shared?.queuedChanges) && Number.isSafeInteger(shared?.conflictCount));
    const sharedPending = Number(shared?.queuedChanges || 0) + Number(shared?.conflictCount || 0);
    const localWrite = Boolean(mutationBarrier.active || assetWriteActive || creationMutationActive || pipelineRuntime.assetReviewSaving);
    const localAiState = localAi?.blockingState(), backup = getBackupState();
    const pipelineBusy = isPipelineProcessActive(), taxonomyBusy = isTaxonomyActive({ includeStoppedWorkflows: !forProgramUpdate });
    const importBusy = initialProjectImport?.status().busy, lightroomBusy = sharedProjectOptions?.lightroomActivity?.();
    const updateBlocker = forProgramUpdate ? [
      [pipelineState.status === "awaiting-review", "media-review"],
      [backup.status === "running", "backup"], [website.transfer?.running, "website"],
      [pipelineBusy, "pipeline"], [taxonomyBusy, "taxonomy"], [importBusy, "project-import"],
      [lightroomBusy, "lightroom"], [localAiState?.busy, "local-ai"],
      [localWrite, "local-write"], [shared?.busy, "shared-project"], [sharedAlt?.busy, "captions"], [sharedPages?.busy, "page-authoring"],
    ].find(([busy]) => busy)?.[1] : undefined;
    return {
      known: sharedKnown && !pendingChanges.error && !initialProjectImportFailed && !localAiInitializationFailed
        && !websiteAltSyncInitializationFailed && (!websiteAltSync || sharedAlt?.known === true)
        && (!localAi || localAiState.known) && !pageAuthoringInitializationFailed && (!pageAuthoring || sharedPages?.known === true),
      writersActive: Boolean(localWrite || shared?.busy || sharedAlt?.busy || sharedPages?.busy),
      jobsActive: Boolean(pipelineBusy || taxonomyBusy || importBusy || localAiState?.busy || sharedPages?.busy || lightroomBusy),
      pipeline: { ...pipelineState }, backup, websiteTransfer: website.transfer,
      ...(updateBlocker && { updateBlocker }),
      pendingChanges: { ...pendingChanges, hasPendingChanges: pendingChanges.hasPendingChanges || sharedPending > 0 || sharedAlt?.pending > 0 || sharedAlt?.conflicts > 0 || sharedPages?.pending > 0 },
    };
  }
  const updateCompletion = updateCompletionFactory ? await updateCompletionFactory({
    taxonomyRoot, masterService: taxonomyMasterService, maintenanceService: taxonomyMaintenanceService,
    readLocalWorkState,
    quiesceForCompletion: () => application.quiesceForCompletion(),
    closeAppServer: () => application.close(),
  }) : null;

  const requestHandler = createExplorerRequestHandler({
    host,
    sessionToken,
    sessionProtection,
    repoRoot,
    retireLocalWorkspace,
    publicDir: PUBLIC_DIR,
    bodyLimits: {
      map: MAX_MAP_PREVIEW_BODY_BYTES,
      sound: MAX_SOUND_PREVIEW_BODY_BYTES,
      portrait: MAX_PORTRAIT_PREVIEW_BODY_BYTES,
    },
    operations: {
      previewAssetFile({ assetType, id, token, kind }) {
        cleanupPreviewTokens();
        const expectedType = {
          map: "map-asset",
          sound: "sound-asset",
          portrait: "portrait-asset",
        }[assetType];
        const preview = previewTokens.get(token);
        if (!preview || preview.type !== expectedType || preview.id !== id) return null;
        if (assetType === "sound" && kind === "spectrogram") {
          return preview.spectrogramStagingPath || null;
        }
        return preview.stagingPath;
      },
      async asset({ assetType, id, action, payload }) {
        await ensureLocalModel();
        const write = !["preview", "edit-preview", "delete-preview", "restore-preview", "rejections-preview", "prompt"].includes(action);
        const perform = async () => {
        if (action === "delete-preview" || action === "restore-preview") {
          return createAssetMutationPreview(
            id,
            assetType,
            action === "delete-preview" ? "delete" : "restore",
          );
        }
        if (action === "delete" || action === "restore") {
          const operation = action;
          return runConfirmedAssetMutation(payload, id, assetType, operation, () => (
            operation === "delete"
              ? deleteSpeciesAsset(id, assetType)
              : restoreSpeciesAsset(id, assetType)
          ));
        }
        if (assetType === "map") {
          return action === "preview"
            ? previewMapAsset(id, payload)
            : saveMapAsset(id, payload);
        }
        if (assetType === "sound") {
          if (action === "rejections-preview") return resetSoundRejections(id, payload, true);
          if (action === "rejections-reset") return resetSoundRejections(id, payload);
          if (action === "reject") return rejectCurrentSoundAsset(id);
          if (action === "edit-preview") return previewEditedSoundAsset(id, payload);
          return action === "preview"
            ? previewSoundAsset(id, payload)
            : saveSoundAsset(id, payload);
        }
        if (action === "prompt") return createPortraitPrompt(id, payload);
        return action === "preview"
          ? previewPortraitAsset(id, payload)
          : savePortraitAsset(id, payload);
        };
        if (write) return saveCreationAsset(id, payload, perform, action, assetType);
        // Capture ownership before an asynchronous preview. A later completed
        // transfer must not turn an old creation token into a fresh editor token.
        const previewOwner = await creationSessions.findBySlug(id);
        const result = await perform();
        const preview = previewTokens.get(result?.token);
        if (previewOwner && preview?.id === id) preview.creationId = previewOwner.id;
        return result;
      },
      async pipeline({ action, payload }) {
        return action === "preview"
          ? previewPipeline(payload)
          : startPipeline(payload);
      },
      async backupSettings({ payload }) {
        return saveBackupSettings(payload);
      },
      async workspaceSettings({ payload }) {
        return saveWorkspaceSettings(payload);
      },
      async backup({ action, payload }) {
        return action === "preview"
          ? previewNasBackup()
          : startNasBackup(payload);
      },
      async pipelineAssetReview({ payload }) {
        await ensureLocalModel();
        return savePipelineAssetReview(payload);
      },
      async newSpecies({ action, payload }) {
        if (["preview", "portrait-prompt", "portrait-preview", "save"].includes(action)) {
          const availability = newSpeciesAvailability();
          if (!availability.available) throw Object.assign(new Error(availability.message), { statusCode: 409 });
        }
        if (action === "preview" || action === "save") await ensureLocalModel();
        if (action === "preview") return previewNewSpecies(payload);
        if (action === "discard") return discardNewSpecies(payload);
        if (action === "sessions") return { sessions: await creationSessions.list() };
        if (action === "abort") {
          const creationId = String(payload?.creationId ?? "");
          const requested = await creationSessions.requestAbort(creationId);
          if (requested.alreadyAborted) return { aborted: true, alreadyAborted: true, id: creationId };
          if (pipelineProcess || pipelineState.status === "running" || pipelineRuntime.assetReviewSaving
              || assetWriteActive || creationMutationActive || isBackupActive()) {
            return { pending: true, creationId, message: "Abbruch angefordert. Der laufende Schreibvorgang wird sicher abgewartet; anschließend wird die eigene Artanlage zurückgenommen." };
          }
          return abortOwnedCreation(creationId);
        }
        if (action === "portrait-prompt") return createNewSpeciesPortraitPrompt(payload);
        if (action === "portrait-preview") return previewNewSpeciesPortrait(payload);
        if (creationMutationActive) throw Object.assign(new Error("Eine Artanlage wird bereits gespeichert oder zurückgenommen."), { statusCode: 409 });
        creationMutationActive = true;
        try { return await saveNewSpecies(payload); }
        finally { creationMutationActive = false; }
      },
      async deleteSpecies({ id, action, payload }) {
        await ensureLocalModel();
        if (action === "save" && (creationMutationActive || assetWriteActive || pipelineRuntime.assetReviewSaving || pipelineProcess || pipelineState.status === "running" || isBackupActive())) {
          throw Object.assign(new Error("Eine Art kann während einer laufenden Speicherung, Suche, Rücknahme oder eines Backups nicht gelöscht werden."), { statusCode: 409 });
        }
        if (action === "preview") return previewSpeciesDelete(id);
        creationMutationActive = true;
        try {
          const job = await creationSessions.findBySlug(id);
          const result = await saveSpeciesDelete(id, payload);
          if (job) await creationSessions.detach(job.id);
          if (job && pipelineState.status === "awaiting-review" && pipelineState.creationId === job.id) {
            await unlink(pendingAssetReviewPath).catch((error) => { if (error.code !== "ENOENT") throw error; });
            pipelineState = { ...pipelineState, status: "detached", phase: "Art separat gelöscht", reviewAssets: [],
              error: "Die Art dieser Prüfung wurde separat gelöscht. Der alte Artanlage-Auftrag wurde beendet.", completedAt: new Date().toISOString() };
            pipelineAssetSnapshot = new Map();
          }
          for (const [key, item] of previewTokens) {
            if (item.id !== id) continue;
            for (const filename of [item.stagingPath, item.inputStagingPath, item.spectrogramStagingPath]) if (filename) rmSync(filename, { force: true });
            previewTokens.delete(key);
          }
          return result;
        }
        finally { creationMutationActive = false; }
      },
      async editSpecies({ id, action, payload }) {
        await ensureLocalModel();
        if (action === "save" && (creationMutationActive || assetWriteActive || pipelineRuntime.assetReviewSaving)) {
          throw Object.assign(new Error("Die laufende Art- oder Assetspeicherung muss zuerst abgeschlossen werden."), { statusCode: 409 });
        }
        if (action === "preview") return previewSpeciesEdit(id, payload);
        creationMutationActive = true;
        try { return await saveSpeciesEdit(id, payload); }
        finally { creationMutationActive = false; }
      },
      async editTaxonomy({ id, action, payload }) {
        await ensureLocalModel();
        if (action === "preview") return previewTaxonomyEdit(id, payload);
        if (creationMutationActive || assetWriteActive || pipelineRuntime.assetReviewSaving) {
          throw Object.assign(new Error("Die laufende Art- oder Assetspeicherung muss zuerst abgeschlossen werden."), { statusCode: 409 });
        }
        creationMutationActive = true;
        try { return await saveTaxonomyEdit(id, payload); }
        finally { creationMutationActive = false; }
      },
      async editBackups({ id, action, payload }) {
        if (action === "list") { await refreshModel(); return listEditBackups(id); }
        if (action === "preview") { await refreshModel(); return previewEditBackupRestoration(id, payload); }
        await ensureLocalModel();
        if (creationMutationActive || assetWriteActive || pipelineRuntime.assetReviewSaving
            || isPipelineActive() || isBackupActive() || pipelineState.status === "awaiting-review") {
          throw Object.assign(new Error("Die laufende Speicherung, Datenaktualisierung oder Prüfung muss vor der Wiederherstellung abgeschlossen werden."), { statusCode: 409 });
        }
        creationMutationActive = true;
        try {
          if (await creationSessions.findBySlug(id)) {
            throw Object.assign(new Error("Der offene Artanlage-Auftrag muss vor einer historischen Wiederherstellung abgeschlossen oder abgebrochen werden."), { statusCode: 409 });
          }
          return await saveEditBackupRestoration(id, payload);
        } finally { creationMutationActive = false; }
      },
      async read({ resource, searchParams }) {
        if (resource === "health") return { ready: true, application: "Arten-Explorer" };
        if (resource === "website-alt-texts") return websiteAltTexts.snapshot();
        if (resource === "website-species-pages") {
          const shared = retireLocalWorkspace || searchParams?.get("workspace") === "shared-project";
          let species;
          try {
            if (shared) species = (await sharedProject?.speciesWorkspace?.read())?.species;
            else { await refreshModel(); species = model.species; }
          } catch { /* The public Sitemap is usable without local or project access. */ }
          const contextAvailable = Array.isArray(species);
          const knownSlugs = contextAvailable ? [...new Set(species.flatMap(({ id, slug }) => [slug || id, id]))] : [];
          const snapshot = await websitePagesService.snapshot({ refresh: searchParams?.get("refresh") === "1", knownSlugs });
          return !contextAvailable && snapshot.status === "ready" ? { ...snapshot, status: "unavailable", checkedAt: null } : snapshot;
        }
        if (resource === "summary") {
          await refreshModel();
          return model.summary;
        }
        if (resource === "species") {
          await refreshModel();
          return model.species;
        }
        if (resource === "validation") {
          await refreshModel();
          return model.validation;
        }
        if (resource === "revision") {
          const changed = await refreshModel();
          return { revision: modelRevision, changed };
        }
        if (resource === "pending-changes") {
          return pendingChangesPayload();
        }
        if (resource === "settings") return publicSettingsPayload();
        if (resource === "new-species-availability") return newSpeciesAvailability();
        if (resource === "pipeline-status") return pipelineState;
        if (resource === "backup-status") return getBackupState();
        if (resource === "backup-archives") return listNasBackupArchives();
        if (resource === "reload") {
          await refreshModel({ force: true });
          return { ok: true, summary: model.summary };
        }
        const error = new Error("Unbekannte Leseoperation");
        error.statusCode = 404;
        throw error;
      },
      async websiteAltTexts({ action, payload }) {
        return websiteAltTexts[action](payload);
      },
      async websiteAltSync(operation) {
        if (!websiteAltSync) {
          if (operation.action === "snapshot") return { available: false, pages: [], busy: false, permissions: { canEdit: false, canApprove: false },
            message: websiteAltSyncInitializationFailed ? "Das persönliche Bildtextjournal konnte nicht geöffnet werden. Vorhandene Daten bleiben erhalten."
              : "Gemeinsame Bildtexte in der Desktop-App mit eingerichteter Projektanmeldung verwenden." };
          throw Object.assign(new Error("Die gemeinsame Bildtextanbindung ist auf diesem Gerät nicht verfügbar."), { statusCode: 409 });
        }
        return websiteAltSync.operation(operation);
      },
      async sharedProject(operation) {
        if (operation.action === "species-local-history-list") return listSharedBackups(operation.id, {
          sourceScope: operation.searchParams?.get("sourceScope"), expectedEditRevision: operation.searchParams?.get("expectedEditRevision"),
        });
        if (operation.action === "species-local-history-preview") return previewSharedBackup(operation.id, operation.payload);
        if (operation.action === "species-local-history-stage") return stageSharedBackup(operation.id, operation.payload);
        if (operation.action.startsWith("import-")) {
          if (!initialProjectImport) {
            if (operation.action === "import-status") return { available: false, busy: false,
              message: initialProjectImportFailed ? "Das persönliche Importjournal konnte nicht geöffnet werden. Vorhandene Dateien bleiben erhalten." : "Erstbestand in der Desktop-App mit eingerichtetem Projekt vorbereiten." };
            throw Object.assign(new Error("Der Erstbestandsimport ist auf diesem Gerät nicht verfügbar."), { statusCode: 409 });
          }
          if (operation.action === "import-status") {
            const status = initialProjectImport.status();
            return { ...status, available: true, source: { ...(status.source?.kind === "public-catalog" ? BUNDLED_SPECIES_SOURCE : {}), ...status.source } };
          }
          if (operation.action === "import-compare") return initialProjectImport.compare();
          if (operation.action === "import-compare-preview") return initialProjectImport.comparePreview(operation.payload);
          if (operation.action === "import-compare-stage") return initialProjectImport.compareStage(operation.payload);
          if (operation.action === "import-prepare") return initialProjectImport.prepare(operation.payload);
          if (operation.action === "import-start") return initialProjectImport.start(operation.payload);
          if (operation.action === "import-media") return initialProjectImport.startMedia(operation.payload);
          if (operation.action === "import-receipts") {
            const planId = initialProjectImport.status().plan?.planId;
            return { receipts: planId ? initialProjectImport.receipts(planId) : [] };
          }
        }
        if (sharedProjectInitializationFailed && operation.action === "snapshot") return {
          ...await invokeSharedProjectOperation(null, operation),
          message: "Der persönliche Projektcache konnte nicht geöffnet werden. Vorhandene Dateien bleiben erhalten. Bitte die Geräteablage prüfen; die lokalen Explorerfunktionen bleiben erreichbar.",
        };
        if (operation.action === "species-website-transfer-apply") {
          if (creationMutationActive || assetWriteActive || pipelineRuntime.assetReviewSaving
              || isPipelineActive() || isBackupActive() || pipelineState.status === "awaiting-review") {
            throw Object.assign(new Error("Bitte die laufende Datenaktualisierung oder Speicherung zuerst abschließen."), { statusCode: 409 });
          }
          creationMutationActive = true;
          try {
            if (await creationSessions.findBySlug(operation.id)) {
              throw Object.assign(new Error("Für diese Art ist eine frühere lokale Anlage offen. Bitte diese zuerst prüfen."), { statusCode: 409 });
            }
            const changed = await invokeSharedProjectOperation(sharedProject, operation);
            if (model) {
              try { await refreshModel({ force: true }); }
              catch { return { ...changed, refreshRequired: true }; }
            }
            return changed;
          } finally { creationMutationActive = false; }
        }
        const result = await invokeSharedProjectOperation(sharedProject, operation);
        if (operation.action === "connect") startTaxonomyBootstrap({ afterSignIn: true });
        if (operation.action !== "sync" || result.permissions?.canEdit !== true) return result;
        // The shared client already finished the network operation. Only match its cache receipts to the local journal.
        const [pageAuthoringReconciliation, websiteAltReconciliation] = await Promise.all([
          pageAuthoring?.reconcileAfterProjectSync(result.status).catch(() => ({ checked: false })),
          websiteAltSync?.reconcileAfterProjectSync?.(result.status).catch(() => ({ checked: false })),
        ]);
        return { ...result, ...(pageAuthoringReconciliation && { pageAuthoringReconciliation }), ...(websiteAltReconciliation && { websiteAltReconciliation }) };
      },
      async pageAuthoring(operation) {
        if (!pageAuthoring) {
          if (operation.action === "status") return { available: false, permissions: { canEdit: false, canCreate: false, canApprove: false },
            message: pageAuthoringInitializationFailed ? "Die persönliche Artseitenablage konnte nicht geöffnet werden. Vorhandene Entwürfe bleiben erhalten."
              : "Artseiten in der Desktop-App mit persönlicher Projektanmeldung vorbereiten." };
          throw Object.assign(new Error("Die persönliche Artseitenvorbereitung ist noch nicht verfügbar."), { statusCode: 503 });
        }
        const { action, id, payload, searchParams } = operation;
        return pageAuthoring.operation({ action, id, payload, searchParams });
      },
      async pageAuthoringImage(id, input) {
        if (!pageAuthoring) throw Object.assign(new Error("Die persönliche Artseitenvorbereitung ist noch nicht verfügbar."), { statusCode: 503 });
        return pageAuthoring.imageContent(id, input);
      },
      async localAi(operation) {
        if (!localAi) {
          if (operation.action === "status") return { available: false, busy: false,
            message: localAiInitializationFailed ? "Die lokale Bild-/Texthilfe konnte nicht geöffnet werden. Bitte die persönliche Geräteablage prüfen." : "Die optionale lokale Bild-/Texthilfe wird in der Desktop-App eingerichtet." };
          throw Object.assign(new Error("Die lokale Bild-/Texthilfe ist auf diesem Gerät noch nicht verfügbar."), { statusCode: 409 });
        }
        return localAi.operation(operation);
      },
      async languageCheck(operation) {
        if (!languageCheck) return { available: false, findings: [],
          message: "Die lokale Grammatikprüfung ist noch nicht verfügbar. Die Rechtschreibprüfung bleibt aktiv." };
        return languageCheck.operation(operation);
      },
      async updateCompletion({ action, payload }) {
        if (!updateCompletion) {
          if (action === "status") return { available: false, action: "none", status: "unavailable" };
          throw Object.assign(new Error("Abschlussaktionen sind nur in der Desktop-App verfügbar."), { statusCode: 409 });
        }
        if (action === "status") return updateCompletion.status();
        if (action === "displayed") return updateCompletion.acknowledgeCountdown(payload);
        if (action === "cancel") return updateCompletion.cancel(payload);
        throw Object.assign(new Error("Unbekannte Abschlussaktion."), { statusCode: 404 });
      },
      async taxonomyRead({ resource, reference, searchParams }) {
        if (resource === "master-status") return { ...await taxonomyMasterService.status(),
          updateWorkflow: { ...await taxonomyUpdateCoordinator.status(), available: true },
          ...(taxonomyBootstrap && { taxonomyBootstrap: taxonomyBootstrap.status() }) };
        if (resource === "sequence-status") return taxonomyUpdateCoordinator.status();
        if (resource === "lightroom-status") return closeGate.status({ updateRunId: taxonomyUpdateCoordinator.status().updateRunId });
        if (resource === "status") return taxonomyMaintenanceService.status();
        if (resource === "kingdoms") return taxonomyReference.kingdoms();
        if (resource === "review") return taxonomyReference.review();
        if (resource === "search") {
          return taxonomyReference.search({
            query: searchParams.get("q"),
            kind: searchParams.get("kind") || "all",
            kingdomId: searchParams.get("kingdomId") || "Animalia",
            kingdomIds: searchParams.get("kingdomIds"),
            language: searchParams.get("language") || "all",
            rank: searchParams.get("rank") || "all",
            limit: searchParams.get("limit") || 12,
          });
        }
        if (resource === "taxon") return taxonomyReference.taxon(reference);
        const error = new Error("Unbekannte Taxonomie-Leseoperation");
        error.statusCode = 404;
        throw error;
      },
      async taxonomyMaintenance({ action, payload }) {
        if (action === "sequence-start") return startUpdateWithCompletion({
          coordinator: taxonomyUpdateCoordinator, completion: updateCompletion, payload,
        });
        if (action === "sequence-resume") return taxonomyUpdateCoordinator.resume(payload);
        if (action === "sequence-restart-preview") return taxonomyUpdateCoordinator.restartBuildPreview();
        if (action === "sequence-restart-build") return taxonomyUpdateCoordinator.restartBuild(payload);
        if (action === "sequence-pause") return taxonomyUpdateCoordinator.pause();
        if (action === "lightroom-close") return closeGate.requestClose({ confirmed: payload.confirmed,
          updateRunId: taxonomyUpdateCoordinator.status().updateRunId });
        await assertUpdateRouteAllowed(action);
        if (action === "preview") return taxonomyMaintenanceService.previewUpdate();
        if (action === "start") return taxonomyMaintenanceService.startUpdate({ token: payload.token });
        if (action === "rollback") return taxonomyMaintenanceService.rollback();
        if (action === "decide-project-conflict") {
          return taxonomyMaintenanceService.decideProjectConflict(payload);
        }
        const error = new Error("Unbekannte Taxonomie-Wartungsoperation");
        error.statusCode = 404;
        throw error;
      },
      async taxonomyCorrection({ action, payload }) {
        if (action === "preference-preview") return taxonomyNamePreference.preview(payload);
        await assertUpdateRouteAllowed(action);
        if (taxonomyMasterService.isActive()) throw new Error("Eine Datenbankaktualisierung läuft. Bitte danach erneut versuchen.");
        if (action === "preference-save") {
          const result = await taxonomyNamePreference.save(payload);
          taxonomyReference.reset();
          return result;
        }
        if (action === "save") return taxonomyReference.saveCorrection(payload);
        if (action === "reset") return taxonomyReference.resetCorrection(payload);
        const error = new Error("Unbekannte Taxonomie-Korrekturoperation");
        error.statusCode = 404;
        throw error;
      },
      async taxonomyMaster({ action, payload }) {
        await assertUpdateRouteAllowed(action);
        if (payload.updateRunId) throw new Error("Update-Eigentümer dürfen nicht über Einzelaktionen übernommen werden.");
        if (action === "build") return taxonomyMasterService.startBuild(payload);
        if (action === "build-baseline") return taxonomyMasterService.startBaselineBuild(payload);
        if (action === "pause-build") return taxonomyMasterService.pauseBuild();
        if (action === "resume-build") return taxonomyMasterService.resumeBuild(payload);
        if (action === "storage-preview") return taxonomyMasterService.maintainStorage("preview");
        if (action === "storage-clean") return taxonomyMasterService.maintainStorage("clean", payload);
        if (action === "apply-corrections") return taxonomyMasterService.applyCorrections(payload);
        if (action === "decide") return continueAfterDecision(await taxonomyMasterService.decide(payload));
        if (action === "identity-preview") return taxonomyMasterService.reviewIdentity("preview", payload);
        if (action === "classification-preview") return taxonomyMasterService.reviewIdentity("classificationPreview", payload);
        if (action === "classification-automatic-preview") return taxonomyMasterService.reviewIdentity("classificationAutomaticPreview", payload);
        if (action === "classification-automatic-save") return taxonomyMasterService.reviewIdentity("classificationAutomaticSave", payload);
        if (action === "catalog-usage-preview") return taxonomyMasterService.reviewIdentity("catalogUsagePreview", payload);
        if (action === "catalog-usage-save") return taxonomyMasterService.reviewIdentity("catalogUsageSave", payload);
        if (action === "classification-save") return continueAfterDecision(await taxonomyMasterService.reviewIdentity("classificationSave", payload));
        if (action === "classification-deferral-preview") return taxonomyMasterService.reviewIdentity("classificationDeferralPreview", payload);
        if (action === "classification-deferral-save") return continueAfterDecision(await taxonomyMasterService.reviewIdentity("classificationDeferralSave", payload));
        if (action === "identity-save") return taxonomyMasterService.reviewIdentity("save", payload);
        if (action === "identity-browse") return taxonomyMasterService.reviewIdentity("browse", payload);
        if (action === "identity-discard-preview") return taxonomyMasterService.reviewIdentity("discardPreview", payload);
        if (action === "identity-discard") return taxonomyMasterService.reviewIdentity("discard", payload);
        if (action === "activate") return taxonomyMasterService.activate(payload);
        if (action === "rollback") return taxonomyMasterService.rollback(payload);
        if (action === "sync-lightroom") return taxonomyMasterService.syncLightroomPackage();
        const error = new Error("Unbekannte Masterdatenbank-Operation");
        error.statusCode = 404;
        throw error;
      },
      async pipelineBackupFile({ url, request, response }) {
        await sendPipelineBackupFile(url, request, response);
      },
    },
  });
  const server = createHttpServer((request, response) => {
    void (async () => {
      const isMutation = request.method === "POST" && !request.url?.startsWith("/api/taxonomy/update-completion/");
      const releaseMutation = isMutation ? mutationBarrier.enter() : () => {};
      let release;
      try { release = await tempSession.beginOperation(); await requestHandler(request, response); }
      finally { await release?.(); releaseMutation(); }
    })().catch((error) => {
      if (!response.headersSent && !response.destroyed) sendJson(response, error.statusCode || 500, { error: error.message });
      else if (!response.destroyed) response.destroy();
    });
  });
  let closePromise;

  application = {
    host,
    port,
    server,
    readLocalWorkState,
    getLightroomWorkflow: () => sharedProject?.lightroomWorkflow ?? null,
    getWindowsUpdateAccess: (origin, options) => sharedProject?.getWindowsUpdateAccess?.(origin, options) ?? null,
    quiesceForCompletion: () => mutationBarrier.acquire(),
    startBackgroundFeatures() {
      updateCompletion?.startMonitoring();
      if (sharedProjectOptions?.lightroomDefaults) void sharedProject?.lightroomWorkflow?.read().catch(() => {});
      if (taxonomyBootstrap && !taxonomyBootstrapTimer) {
        startTaxonomyBootstrap();
        taxonomyBootstrapTimer = setInterval(startTaxonomyBootstrap, 60_000).unref();
      }
    },
    listen() {
      return new Promise((resolveListen, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolveListen(server.address());
        });
      });
    },
    close() {
      // Repeated close requests (window, shutdown hook, reopening test) share
      // one complete cleanup. A server that never listened still owns resources.
      closePromise ||= (async () => {
        clearInterval(taxonomyBootstrapTimer);
        await taxonomyBootstrap?.close();
        await new Promise((resolveClose, reject) => {
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
          server.close((error) => (error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolveClose()));
        });
        closeActiveFileStreams();
        await updateCompletion?.close();
        await backupService.close();
        await localAi?.close();
        await languageCheck?.close();
        await initialProjectImport?.close();
        await websiteAltSync?.close();
        await sharedProject?.close();
        await websiteAltTexts.close?.();
        await taxonomyUpdateCoordinator.close();
        await taxonomyMasterService.close();
        await taxonomyMaintenanceService.close();
        taxonomyReference.close();
        previewTokens.clear();
        await tempSession.close();
        await cleanupManagedExplorerTemp({ repoRoot, phase: "shutdown" }).catch(() => {});
      })();
      return closePromise;
    },
  };
  return application;
}

function parsePort(argv) {
  const arg = argv.find((value) => value.startsWith("--port="));
  const parsed = Number(arg?.split("=")[1] ?? process.env.SPECIES_EXPLORER_PORT ?? DEFAULT_PORT);
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : DEFAULT_PORT;
}

export async function isExplorerAlreadyReachable(host, port) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1000);
  try {
    const response = await fetch(`http://${host}:${port}/`, { signal: controller.signal });
    if (!response.ok) {
      return false;
    }
    const html = await response.text();
    return html.includes("<title>Arten-Explorer</title>") || html.includes("Arten-Explorer");
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const app = await createExplorerServer({ port: parsePort(process.argv.slice(2)), retireLocalWorkspace: true });
  try {
    await app.listen();
    console.log(`Arten-Explorer: http://${app.host}:${app.port}`);
    console.log("Kontrollierte species_list.json-Bearbeitung aktiv. Beenden mit Strg+C.");
  } catch (error) {
    const url = `http://${app.host}:${app.port}`;
    if (error.code === "EADDRINUSE" && (await isExplorerAlreadyReachable(app.host, app.port))) {
      console.log(`Arten-Explorer läuft bereits: ${url}`);
      console.log("Kein zweiter Server gestartet. Bestehendes Fenster oder Browser-Tab verwenden.");
      process.exitCode = 0;
    } else if (error.code === "EADDRINUSE") {
      console.error(`Port ${app.host}:${app.port} ist bereits belegt, aber dort läuft kein erkannter Arten-Explorer.`);
      console.error("Alten Prozess beenden oder mit --port=<Port> einen anderen Port wählen.");
      process.exitCode = 1;
    } else {
      throw error;
    }
  }
}
