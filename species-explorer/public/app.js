const explorerFoundation = window.SpeciesExplorerFoundation;
if (!explorerFoundation) throw new Error("Explorer-Grundlage konnte nicht geladen werden.");
const explorerPresentation = window.SpeciesExplorerPresentation;
if (!explorerPresentation) throw new Error("Explorer-Anzeigehelfer konnten nicht geladen werden.");
const explorerMeasurements = window.SpeciesExplorerMeasurements;
if (!explorerMeasurements) throw new Error("Explorer-Messwerthelfer konnten nicht geladen werden.");
const explorerEditorFiles = window.SpeciesExplorerEditorFiles;
if (!explorerEditorFiles) throw new Error("Explorer-Dateihelfer konnten nicht geladen werden.");
const explorerDialogs = window.SpeciesExplorerDialogs;
if (!explorerDialogs) throw new Error("Explorer-Dialogsteuerung konnte nicht geladen werden.");
const explorerConfirmation = window.SpeciesExplorerConfirmation;
if (!explorerConfirmation) throw new Error("Explorer-Bestätigungsdialog konnte nicht geladen werden.");
const explorerFormFeedback = window.SpeciesExplorerFormFeedback;
if (!explorerFormFeedback) throw new Error("Explorer-Formularrückmeldung konnte nicht geladen werden.");
const explorerNewSpeciesForm = window.SpeciesExplorerNewSpeciesForm;
if (!explorerNewSpeciesForm) throw new Error("Explorer-Neue-Art-Formular konnte nicht geladen werden.");
const explorerTaxonomyReference = window.SpeciesExplorerTaxonomyReference;
if (!explorerTaxonomyReference) throw new Error("Explorer-Taxonomiereferenz konnte nicht geladen werden.");
const explorerNewSpeciesWorkflow = window.SpeciesExplorerNewSpeciesWorkflow;
if (!explorerNewSpeciesWorkflow) throw new Error("Explorer-Neue-Art-Ablauf konnte nicht geladen werden.");
const explorerEditorForm = window.SpeciesExplorerEditorForm;
if (!explorerEditorForm) throw new Error("Explorer-Bearbeitungsformular konnte nicht geladen werden.");
const explorerSpeciesEditor = window.SpeciesExplorerSpeciesEditor;
if (!explorerSpeciesEditor) throw new Error("Explorer-Artbearbeitung konnte nicht geladen werden.");
const explorerMapEditor = window.SpeciesExplorerMapEditor;
if (!explorerMapEditor) throw new Error("Explorer-Kartenbearbeitung konnte nicht geladen werden.");
const explorerSoundEditor = window.SpeciesExplorerSoundEditor;
if (!explorerSoundEditor) throw new Error("Explorer-Tierstimmenbearbeitung konnte nicht geladen werden.");
const explorerPortraitEditor = window.SpeciesExplorerPortraitEditor;
if (!explorerPortraitEditor) throw new Error("Explorer-Porträtbearbeitung konnte nicht geladen werden.");
const explorerGeneralEditor = window.SpeciesExplorerGeneralEditor;
if (!explorerGeneralEditor) throw new Error("Explorer-Allgemeindatenbearbeitung konnte nicht geladen werden.");
const explorerTaxonomyEditor = window.SpeciesExplorerTaxonomyEditor;
if (!explorerTaxonomyEditor) throw new Error("Explorer-Taxonomiebearbeitung konnte nicht geladen werden.");
const explorerSettings = window.SpeciesExplorerSettings;
if (!explorerSettings) throw new Error("Explorer-Einstellungen konnten nicht geladen werden.");
const explorerSpeciesActions = window.SpeciesExplorerSpeciesActions;
if (!explorerSpeciesActions) throw new Error("Explorer-Artaktionen konnten nicht geladen werden.");
const explorerAssetMaintenance = window.SpeciesExplorerAssetMaintenance;
if (!explorerAssetMaintenance) throw new Error("Explorer-Asset-Wartung konnte nicht geladen werden.");
const explorerMedia = window.SpeciesExplorerMedia;
if (!explorerMedia) throw new Error("Explorer-Mediensteuerung konnte nicht geladen werden.");
const explorerDetailMedia = window.SpeciesExplorerDetailMedia;
if (!explorerDetailMedia) throw new Error("Explorer-Detailmedien konnten nicht geladen werden.");
const explorerDetailView = window.SpeciesExplorerDetailView;
if (!explorerDetailView) throw new Error("Explorer-Detailansicht konnte nicht geladen werden.");
const explorerWebsitePages = window.SpeciesExplorerWebsitePages;
if (!explorerWebsitePages) throw new Error("Explorer-Websiteanzeige konnte nicht geladen werden.");
const explorerSelection = window.SpeciesExplorerSelection;
if (!explorerSelection) throw new Error("Explorer-Artauswahl konnte nicht geladen werden.");
const explorerAssetReview = window.SpeciesExplorerAssetReview;
if (!explorerAssetReview) throw new Error("Explorer-Assetprüfung konnte nicht geladen werden.");
const explorerAssetReviewWorkflow = window.SpeciesExplorerAssetReviewWorkflow;
if (!explorerAssetReviewWorkflow) throw new Error("Explorer-Assetprüfablauf konnte nicht geladen werden.");
const explorerPipeline = window.SpeciesExplorerPipeline;
if (!explorerPipeline) throw new Error("Explorer-Pipelineanzeige konnte nicht geladen werden.");
const explorerBackupWorkflow = window.SpeciesExplorerBackupWorkflow;
if (!explorerBackupWorkflow) throw new Error("Explorer-Backupablauf konnte nicht geladen werden.");
const explorerBackupHistory = window.SpeciesExplorerBackupHistory;
if (!explorerBackupHistory) throw new Error("Explorer-Sicherungsübersicht konnte nicht geladen werden.");
const explorerPipelineWorkflow = window.SpeciesExplorerPipelineWorkflow;
if (!explorerPipelineWorkflow) throw new Error("Explorer-Pipelineablauf konnte nicht geladen werden.");
const explorerTaxonomyMaintenance = window.SpeciesExplorerTaxonomyMaintenance;
if (!explorerTaxonomyMaintenance) throw new Error("Explorer-Taxonomiewartung konnte nicht geladen werden.");
const explorerTaxonomyMaster = window.SpeciesExplorerTaxonomyMaster;
if (!explorerTaxonomyMaster) throw new Error("Explorer-Taxonomie-Mastersteuerung konnte nicht geladen werden.");
const explorerTaxonomyIdentity = window.SpeciesExplorerTaxonomyIdentity;
if (!explorerTaxonomyIdentity) throw new Error("Explorer-Artänderungsprüfung konnte nicht geladen werden.");
const explorerTaxonomyDatabase = window.SpeciesExplorerTaxonomyDatabase;
if (!explorerTaxonomyDatabase) throw new Error("Explorer-Taxonomiedatenbankansicht konnte nicht geladen werden.");
const explorerDashboard = window.SpeciesExplorerDashboard;
if (!explorerDashboard) throw new Error("Explorer-Dashboard konnte nicht geladen werden.");
const explorerLifecycle = window.SpeciesExplorerLifecycle;
if (!explorerLifecycle) throw new Error("Explorer-Lebenszyklus konnte nicht geladen werden.");
const state = explorerFoundation.createInitialExplorerState();
const explorerApi = explorerFoundation.createExplorerApiClient({
  getSessionToken: () => state.sessionToken, getWorkspace: () => state.workspace, getWorkspaceEpoch: () => state.workspaceEpoch,
  setSessionToken: (token) => { state.sessionToken = token; },
});
const { ensureSessionToken, fetchJson, loadExplorerSnapshot, fetchRevision } = explorerApi;
const {
  escapeHtml, safeUrl,
  formatDate, formatBytes, formatIucnFetchDate, formatIucnStatus,
  assetStatusText, backupRetentionText, pluralize, dataRows,
  formatSexSpecificDataValue, iucnStatusIconUrl, iucnTrendIconUrl,
  iconDataValue, creditValue, creditLink,
  soundLicenseInfo, soundLicenseBadgeHtml, creditLinkWithLicense,
  cacheBustedUrl, assetVersionKey, versionedAssetUrl,
} = explorerPresentation;
const {
  MANUAL_SIZE_UNITS,
  MANUAL_WEIGHT_UNITS,
  MANUAL_AGE_UNITS,
  parseManualMeasurement,
  stripManualMeasureInput,
  formatManualMeasurement,
  composeManualSexedMeasurement,
  renderManualMeasurementEditor,
} = explorerMeasurements;
const { iucnDistributionMapUrl, fileToBase64, waitForAudioMetadata } = explorerEditorFiles;
const {
  openDialog,
  createDialogController,
  releaseAudioElement,
  releaseMediaWithin,
} = explorerDialogs;
const { createQuickConfirm } = explorerConfirmation;
const { createMessageSetter, createFieldFeedbackController } = explorerFormFeedback;
const { createNewSpeciesFormModel } = explorerNewSpeciesForm;
const { createEditorFormModel } = explorerEditorForm;
const { setupBackupSettings } = explorerSettings;
const { createSpeciesActionsController } = explorerSpeciesActions;
const { createAssetMaintenanceController } = explorerAssetMaintenance;
const {
  formatTime,
  resetScrollableToTop,
  createMediaRenderers,
  bindAudioPlayer,
  bindImageZoom,
} = explorerMedia;
const { createDetailMediaController } = explorerDetailMedia;
const { createSpeciesSelectionController } = explorerSelection;
const {
  inlineEditButton,
  sectionActions,
  mapPanel,
  speciesImagePanel,
} = createMediaRenderers({
  escapeHtml,
  formatBytes,
  versionedAssetUrl,
});
const {
  reviewSignature,
  createAssetReviewRenderer,
  createAssetReviewMediaController,
} = explorerAssetReview;
const { setupAssetReviewWorkflow } = explorerAssetReviewWorkflow;
const { renderAssetReviewList } = createAssetReviewRenderer({ escapeHtml });
const {
  pipelineModeLabel,
  backupLabel,
  resolveDatabaseStatus,
  databaseStatusLabel,
  soundSearchOutcome,
  createPipelineStatusPresenters,
  createPipelinePreviewRenderer,
  renderProcessLog,
} = explorerPipeline;
const {
  pipelineStatusPresentation,
  backupStatusPresentation,
  persistentStatusPresentation,
} = createPipelineStatusPresenters({ formatBytes });
const {
  renderPipelinePreview,
  renderBackupPreview,
} = createPipelinePreviewRenderer({ escapeHtml, formatBytes });
const requestedSpeciesId = new URLSearchParams(window.location.search).get("species") || "";
const elements = {
  ...window.SpeciesExplorerHeader.headerElements(document),
  websitePagesSummary: document.querySelector("#website-pages-summary"), websitePagesCheck: document.querySelector("#website-pages-check"),
  search: document.querySelector("#search"),
  statusFilter: document.querySelector("#status-filter"),
  flagFilter: document.querySelector("#flag-filter"),
  visibleCount: document.querySelector("#visible-count"),
  newSpeciesButton: document.querySelector("#new-species-button"),
  newSpeciesDialog: document.querySelector("#new-species-dialog"),
  newSpeciesForm: document.querySelector("#new-species-form"),
  pipelineButtons: [...document.querySelectorAll("[data-pipeline-mode]")],
  backupButtons: [...document.querySelectorAll("[data-backup-action]")],
  settingsButtons: [...document.querySelectorAll("[data-settings-action]")],
  taxonomyButtons: [...document.querySelectorAll("[data-taxonomy-action]")],
  taxonomyMaintenanceSummary: document.querySelector("#taxonomy-maintenance-summary"),
  taxonomyMaintenanceDetail: document.querySelector("#taxonomy-maintenance-detail"),
  taxonomyMaintenanceProgress: document.querySelector("#taxonomy-maintenance-progress"),
  taxonomyMaintenanceConflicts: document.querySelector("#taxonomy-maintenance-conflicts"),
  taxonomyCheckButton: document.querySelector("[data-taxonomy-action='check']"),
  taxonomyUpdateButton: document.querySelector("[data-taxonomy-action='update']"),
  taxonomyRollbackButton: document.querySelector("[data-taxonomy-action='rollback']"),
  taxonomyMasterSummary: document.querySelector("#taxonomy-master-summary"),
  taxonomyMasterDetail: document.querySelector("#taxonomy-master-detail"),
  taxonomyMasterProgress: document.querySelector("#taxonomy-master-progress"),
  taxonomyMasterProgressDetail: document.querySelector("#taxonomy-master-progress-detail"),
  taxonomyBootstrapStatus: document.querySelector("#taxonomy-bootstrap-status"),
  taxonomyMasterDiff: document.querySelector("#taxonomy-master-diff"),
  taxonomyMasterConflicts: document.querySelector("#taxonomy-master-conflicts"),
  taxonomyMasterCatalogUsageButton: document.querySelector("#taxonomy-catalog-usage-confirm"),
  taxonomyMasterCatalogUsageFeedback: document.querySelector("#taxonomy-catalog-usage-feedback"),
  taxonomyMasterTechnicalDetails: document.querySelector("#taxonomy-master-technical-details"),
  taxonomyMasterTechnicalDetailsCopy: document.querySelector("#taxonomy-master-technical-details-copy"),
  taxonomyMasterBuildButton: document.querySelector("[data-taxonomy-master-action='build']"),
  taxonomyMasterActivateButton: document.querySelector("[data-taxonomy-master-action='activate']"),
  taxonomyMasterRollbackButton: document.querySelector("[data-taxonomy-master-action='rollback']"),
  taxonomyDatabaseOverviewSummary: document.querySelector("#taxonomy-database-overview-summary"),
  taxonomyDatabaseOverviewDetail: document.querySelector("#taxonomy-database-overview-detail"),
  taxonomyDatabaseOverview: document.querySelector(".taxonomy-database-overview"),
  taxonomyDatabaseUpdateButton: document.querySelector("[data-taxonomy-database-action='update']"),
  taxonomyDatabaseRollbackButton: document.querySelector("[data-taxonomy-database-action='rollback']"),
  taxonomyDatabasePauseButton: document.querySelector("[data-taxonomy-database-action='pause-build']"),
  taxonomyDatabaseResumeButton: document.querySelector("[data-taxonomy-database-action='resume-build']"),
  taxonomyDatabaseStorageButton: document.querySelector("[data-taxonomy-database-action='storage']"),
  taxonomyDatabaseBaselineButton: document.querySelector("[data-taxonomy-database-action='build-baseline']"),
  taxonomyDatabaseBuildProgress: document.querySelector("#taxonomy-database-build-progress"),
  taxonomyDatabaseOpenButton: document.querySelector("[data-taxonomy-database-action='open']"),
  taxonomyDatabaseCurrentVersion: document.querySelector("#taxonomy-database-current-version"),
  taxonomyDatabasePreviousVersion: document.querySelector("#taxonomy-database-previous-version"),
  taxonomyDatabaseDialog: document.querySelector("#taxonomy-database-dialog"),
  taxonomyDatabaseReview: document.querySelector("#taxonomy-database-review"),
  taxonomyDatabaseReviewSummary: document.querySelector("#taxonomy-database-review-summary"),
  taxonomyDatabaseReviewList: document.querySelector("#taxonomy-database-review-list"),
  taxonomyDatabaseSearch: document.querySelector("#taxonomy-database-search"),
  taxonomyDatabaseMessage: document.querySelector("#taxonomy-database-message"),
  taxonomyDatabaseResults: document.querySelector("#taxonomy-database-results"),
  taxonomyDatabaseDetail: document.querySelector("#taxonomy-database-detail"),
  pipelineRunNotice: document.querySelector("#pipeline-run-notice"),
  pipelineRunNoticeTitle: document.querySelector("#pipeline-run-notice-title"),
  pipelineRunNoticeDetail: document.querySelector("#pipeline-run-notice-detail"),
  pipelineRunNoticeOpen: document.querySelector("#pipeline-run-notice-open"),
  pipelineStatusDetail: document.querySelector("#pipeline-status-detail"),
  pipelineLogDetails: document.querySelector("#pipeline-log-details"),
  pipelineLog: document.querySelector("#pipeline-log"),
  pipelineDialog: document.querySelector("#pipeline-dialog"),
  pipelineForm: document.querySelector("#pipeline-form"),
  pipelineDialogTitle: document.querySelector("#pipeline-dialog-title"),
  pipelineDialogDescription: document.querySelector("#pipeline-dialog-description"),
  pipelineMessage: document.querySelector(".pipeline-message"),
  pipelinePreview: document.querySelector(".pipeline-preview"),
  pipelinePreviewTitle: document.querySelector("#pipeline-preview-title"),
  pipelinePreviewContent: document.querySelector("#pipeline-preview-content"),
  pipelineWarning: document.querySelector("#pipeline-warning"),
  pipelineStartButton: document.querySelector("#pipeline-start-button"),
  pipelineModeChoice: document.querySelector("#pipeline-mode-choice"),
  settingsDialog: document.querySelector("#settings-dialog"),
  settingsForm: document.querySelector("#settings-form"),
  backupRootInput: document.querySelector("#backup-root-input"),
  backupRootDefault: document.querySelector("#backup-root-default"),
  settingsMessage: document.querySelector(".settings-message"),
  settingsResetButton: document.querySelector(".settings-reset-button"),
  settingsSaveButton: document.querySelector(".settings-save-button"),
  assetReviewDialog: document.querySelector("#asset-review-dialog"),
  assetReviewForm: document.querySelector("#asset-review-form"),
  assetReviewList: document.querySelector("#asset-review-list"),
  assetReviewMessage: document.querySelector(".asset-review-message"),
  assetReviewSave: document.querySelector("#asset-review-save"),
  assetReviewMapLightbox: document.querySelector("#asset-review-map-lightbox"),
  assetReviewMapLightboxImage: document.querySelector("#asset-review-map-lightbox-image"),
  assetReviewMapLightboxClose: document.querySelector("#asset-review-map-lightbox-close"),
  reloadButton: document.querySelector("#reload-button"),
  speciesPanel: document.querySelector(".species-panel"),
  speciesList: document.querySelector("#species-list"),
  detailPanel: document.querySelector("#detail-panel"),
  sharedArchivesButton: document.querySelector("#shared-archives-open"),
  itemTemplate: document.querySelector("#species-item-template"),
};
const showQuickConfirm = createQuickConfirm({
  documentRef: document,
  escapeHtml,
  createDialogController,
});
const renderDetail = explorerDetailView.createDetailViewRenderer({
  state,
  elements,
  escapeHtml,
  formatBytes, formatIucnFetchDate, formatIucnStatus, assetStatusText,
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
  sizeUnits: MANUAL_SIZE_UNITS, weightUnits: MANUAL_WEIGHT_UNITS, ageUnits: MANUAL_AGE_UNITS,
  parseManualMeasurement,
  renderManualMeasurementEditor,
  iucnDistributionMapUrl,
  inlineEditButton,
  sectionActions,
  mapPanel,
  speciesImagePanel,
  setupAudioPlayer: (...args) => setupAudioPlayer(...args),
  setupMapZoom: (...args) => setupMapZoom(...args),
  setupPortraitZoom: (...args) => setupPortraitZoom(...args),
  setupSpeciesEditor: (...args) => setupSpeciesEditor(...args),
  setupSpeciesRefresh: (...args) => setupSpeciesRefresh(...args), setupSpeciesDelete: (...args) => setupSpeciesDelete(...args),
  setupSpeciesApproval: (...args) => setupSpeciesApproval(...args), setupSpeciesPagePreparation: (...args) => setupSpeciesPagePreparation(...args),
  renderWebsiteStatus: explorerWebsitePages.renderWebsiteStatus, renderWebsiteHint: explorerWebsitePages.renderWebsiteHint,
});

const { selectSpecies, hasOpenDialog, refreshListSelection } = createSpeciesSelectionController({
  state,
  elements,
  windowRef: window,
  documentRef: document,
  URLClass: URL,
  renderDetail,
  resetScrollableToTop,
});

const {
  updateSummary,
  updateValidation,
  updatePendingChanges,
  populateStatusFilter,
  applyFilters,
  renderSpeciesList,
  renderDatabaseStatus,
} = explorerDashboard.createDashboardController({
  state,
  elements,
  formatDate,
  formatIucnStatus,
  pluralize,
  escapeHtml,
  iucnStatusIconUrl,
  iucnTrendIconUrl,
  filterSpecies: (species, filters) => globalThis.SpeciesExplorerFilters.filterSpecies(species,
    { ...filters, websitePagesSnapshot: state.websitePagesSnapshot }),
  resolveDatabaseStatus,
  databaseStatusLabel,
  onSpeciesSelect: (id) => selectSpecies(id),
  onSpeciesListRendered: refreshListSelection,
});

const websitePagesController = explorerWebsitePages.createWebsitePagesController({ state, elements, fetchJson, escapeHtml, onChange: applyFilters });
const localAiController = window.SpeciesExplorerLocalAi.createLocalAiController({ fetchJson, createDialogController,
  confirmAction: showQuickConfirm, safeImageUrl: window.SpeciesExplorerWebsiteAltTexts.safeImageUrl });
const reviewLanguage = (text, { signal, context = "text" } = {}) => fetchJson("/api/language-check/check", {
  method: "POST", body: JSON.stringify({ text, context }), signal,
});
let languageProjectBinding = "";
const getLanguageBinding = () => JSON.stringify([state.workspace || "local", state.workspaceEpoch || 0,
  state.editMode === true, languageProjectBinding]);
const websiteAltTextsController = window.SpeciesExplorerWebsiteAltTexts.setupWebsiteAltTexts({ fetchJson, escapeHtml, createDialogController,
  canEdit: () => state.editMode, confirmAction: showQuickConfirm, openImageSuggestion: (input) => localAiController.openForImage(input),
  reviewLanguage, getLanguageBinding });
const lightroomHandoffController = window.SpeciesExplorerLightroomHandoff.setupLightroomHandoff({
  createDialogController, confirmAction: showQuickConfirm, formatBytes, canEdit: () => state.editMode === true,
  enableEditing: () => { if (!state.editMode) elements.editModeToggle.click(); },
});
const { controller: sharedProjectController, openProjectSettings } = window.SpeciesExplorerSharedProject.setupSharedProject({
  fetchJson, confirmAction: showQuickConfirm, createDialogController, canEdit: () => state.editMode,
  openSharedProject: () => true, onProjectState: (project) => {
    const status = project.status || {};
    languageProjectBinding = JSON.stringify([status.baseUrl || "", status.projectId || "", status.user?.id || "",
      status.user?.role || "", status.user?.version ?? null, status.readOnlySession === true, status.connection || "",
      project.permissions?.canRead === true, project.permissions?.canEdit === true]);
    websiteAltTextsController.languageBindingChanged?.();
    lightroomHandoffController.projectChanged(project);
    workspaceController.projectChanged(project); state.newSpeciesWorkspaceChanged?.(); renderSpeciesActions();
  },
});
const workspaceController = window.SpeciesExplorerWorkspace.setupSpeciesWorkspace({ state, fetchJson, hasOpenDialog, loadData: (...args) => loadData(...args) });
const headerController = window.SpeciesExplorerHeader.setupHeader({ state, elements, createDialogController,
  onProjectLogin: openProjectSettings,
  onDatabaseActions: (options) => options.section === "settings" ? settingsController.openSettings() : state.openPipelineActions?.(options) });
window.SpeciesExplorerCompletion = window.SpeciesExplorerDesktopCompletion.setupDesktopCompletion({
  fetchJson,
  draftProviders: [() => websiteAltTextsController.hasUnsavedDrafts(), () => sharedProjectController.hasUnsavedChanges(),
    () => window.SpeciesExplorerRubricsEditor.hasUnsavedChanges(state),
    () => localAiController.hasUnsavedChanges(), () => hasPageAuthoringChanges(),
    () => lightroomHandoffController.hasUnsavedChanges()],
});
const {
  refreshExplorerModelOnly,
  loadData,
  start: startLifecycle,
} = explorerLifecycle.createExplorerLifecycleController({
  state,
  elements,
  documentRef: document,
  windowRef: window,
  requestedSpeciesId,
  ensureSessionToken,
  loadExplorerSnapshot,
  fetchRevision,
  onWorkspaceState: () => { websiteAltTextsController.languageBindingChanged?.(); sharedProjectController.editingModeChanged?.();
    lightroomHandoffController.editingModeChanged();
    settingsController.editingModeChanged(); workspaceController.render(); state.newSpeciesWorkspaceChanged?.();
    headerController.render(); renderDatabaseStatus(); renderSpeciesActions(); },
  updateSummary: (summary) => { updateSummary(summary); websitePagesController.renderOverview(); websitePagesController.workspaceChanged(); },
  updateValidation,
  updatePendingChanges,
  populateStatusFilter,
  applyFilters,
  renderSpeciesList,
  selectSpecies,
  hasOpenDialog: () => hasOpenDialog(),
  escapeHtml,
});

const detailMediaController = createDetailMediaController({
  state,
  elements,
  documentRef: document,
  AudioElementClass: HTMLAudioElement,
  refreshExplorerModelOnly,
  escapeHtml,
  cacheBustedUrl,
  releaseAudioElement,
  releaseMediaWithin,
  resetScrollableToTop,
  openDialog,
  bindAudioPlayer,
  bindImageZoom,
  createDialogController,
});
const {
  openSharedMapLightbox,
  refreshOpenSoundEditor,
  releaseAllAudioElements,
  releaseDetailMedia,
  setupAudioPlayer,
  setupMapZoom,
  setupPortraitZoom,
} = detailMediaController;
detailMediaController.bindExclusiveAudioPlayback();

setupAssetReviewWorkflow({
  state,
  elements,
  createAssetReviewMediaController,
  createDialogController,
  releaseMediaWithin,
  resetScrollableToTop,
  loadData,
  reviewSignature,
  renderAssetReviewList,
  soundSearchOutcome,
  fetchJson,
  FormDataClass: FormData,
});

const { setupPipelineControl } = explorerPipelineWorkflow.createPipelineWorkflowController({
  state,
  elements,
  selectSpecies,
  createDialogController,
  persistentStatusPresentation,
  pipelineStatusPresentation,
  backupStatusPresentation,
  pipelineModeLabel,
  backupLabel,
  renderPipelinePreview,
  renderBackupPreview,
  releaseAllAudioElements,
  fetchJson,
  soundSearchOutcome,
  refreshExplorerModelOnly,
  refreshOpenSoundEditor,
  loadData,
  renderDatabaseStatus,
  formatDate,
  renderProcessLog,
  createBackupWorkflowController: explorerBackupWorkflow.createBackupWorkflowController,
});
const { setup: setupTaxonomyMaintenance } =
  explorerTaxonomyMaintenance.createTaxonomyMaintenanceController({
    state,
    elements,
    fetchJson,
    formatBytes,
    escapeHtml,
    showQuickConfirm,
    renderDatabaseStatus,
  });
const { setup: setupTaxonomyMaster } =
  explorerTaxonomyMaster.createTaxonomyMasterController({
    state,
    elements,
    fetchJson,
    escapeHtml,
    showQuickConfirm,
    renderDatabaseStatus,
  });
const { setup: setupTaxonomyDatabase } =
  explorerTaxonomyDatabase.createTaxonomyDatabaseController({
    state,
    elements,
    fetchJson,
    escapeHtml,
    createDialogController,
    taxonomyReference: explorerTaxonomyReference,
    showQuickConfirm,
    formatBytes,
    renderDatabaseStatus,
  });

const { setupNewSpeciesCreator } = explorerNewSpeciesWorkflow.createNewSpeciesWorkflowController({
  state,
  elements,
  createMessageSetter,
  createFieldFeedbackController,
  createNewSpeciesFormModel,
  createTaxonomyReferenceController: explorerTaxonomyReference.createTaxonomyReferenceController,
  composeManualSexedMeasurement,
  formatManualMeasurement,
  stripManualMeasureInput,
  parseManualMeasurement,
  MANUAL_SIZE_UNITS,
  MANUAL_WEIGHT_UNITS,
  MANUAL_AGE_UNITS,
  fetchJson,
  fileToBase64,
  escapeHtml,
  formatBytes,
  formatTime,
  createDialogController,
  createAssetReviewMediaController,
  releaseMediaWithin,
  resetScrollableToTop,
  reviewSignature,
  renderAssetReviewList,
  soundSearchOutcome,
  loadData,
  selectSpecies,
  openSpeciesPage: (species) => selectSpecies(species.id) && openSpeciesPagePreparation(species),
  showQuickConfirm,
  iucnDistributionMapUrl,
  safeUrl,
  waitForAudioMetadata,
  dataRows,
  soundLicenseInfo,
  soundLicenseBadgeHtml,
  cacheBustedUrl,
  versionedAssetUrl,
  bindAudioPlayer,
  bindImageZoom,
  openSharedMapLightbox,
});

const { setupSpeciesEditor } = explorerSpeciesEditor.createSpeciesEditorController({
  state,
  elements,
  createMessageSetter,
  createFieldFeedbackController,
  createEditorFormModel,
  composeManualSexedMeasurement,
  formatManualMeasurement,
  stripManualMeasureInput,
  MANUAL_SIZE_UNITS,
  MANUAL_WEIGHT_UNITS,
  MANUAL_AGE_UNITS,
  createDialogController,
  showQuickConfirm,
  hasOpenDialog,
  loadData,
  createAssetMaintenanceController,
  fetchJson,
  releaseAllAudioElements,
  fileToBase64,
  waitForAudioMetadata,
  formatBytes,
  formatTime,
  dataRows,
  escapeHtml,
  createMapEditorController: explorerMapEditor.createMapEditorController,
  iucnDistributionMapUrl,
  createSoundEditorController: explorerSoundEditor.createSoundEditorController,
  createPortraitEditorController: explorerPortraitEditor.createPortraitEditorController,
  createGeneralEditorController: explorerGeneralEditor.createGeneralEditorController,
  createTaxonomyEditorController: explorerTaxonomyEditor.createTaxonomyEditorController,
  backupRetentionText,
});

const { setupSpeciesRefresh, setupSpeciesDelete, setupSpeciesApproval, setupSpeciesPagePreparation, openSpeciesPagePreparation,
  hasPageAuthoringChanges, renderSpeciesActions } = createSpeciesActionsController({
  state,
  elements,
  fetchJson,
  showQuickConfirm,
  createDialogController,
  escapeHtml,
  backupRetentionText,
  releaseDetailMedia, releaseMediaWithin,
  openAiSuggestion: (input) => localAiController.openForPage(input),
  reviewLanguage,
  loadData,
});

const settingsController = setupBackupSettings({ state, elements, fetchJson, createDialogController, canEdit: () => state.editMode === true });
window.SpeciesExplorerSharedSpeciesLifecycle.createSharedSpeciesLifecycleController({
  state, elements, fetchJson, createDialogController, showQuickConfirm, loadData, escapeHtml, formatDate,
}).bind();
explorerBackupHistory.createBackupHistoryController({ state, elements, fetchJson, createDialogController, showQuickConfirm, loadData, escapeHtml, formatDate, formatBytes, backupRetentionText });
setupPipelineControl();
setupTaxonomyMaintenance();
setupTaxonomyMaster();
setupTaxonomyDatabase();
explorerTaxonomyIdentity.setupIdentityController({ fetchJson, escapeHtml, createDialogController, state });
setupNewSpeciesCreator();
void startLifecycle(); void sharedProjectController.resumeDesktopSession(); void websitePagesController.start();
