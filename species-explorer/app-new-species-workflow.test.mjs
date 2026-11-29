import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./public/app-new-species-workflow.js", import.meta.url), "utf8");
const formSource = await readFile(new URL("./public/app-new-species-form.js", import.meta.url), "utf8");
const feedbackSource = await readFile(new URL("./public/app-form-feedback.js", import.meta.url), "utf8");
const measurementSource = await readFile(new URL("./public/app-measurements.js", import.meta.url), "utf8");
const mapUrl = "https://www.iucnredlist.org/api/v4/assessments/154496308/distribution_map/jpg";
class Element {
  children = new Map(); listeners = new Map(); dataset = {}; value = ""; textContent = "";
  hidden = false; disabled = false; files = []; style = {}; appended = [];
  classes = new Set();
  classList = { toggle: (name, active) => active ? this.classes.add(name) : this.classes.delete(name),
    remove: name => this.classes.delete(name), contains: name => this.classes.has(name) };
  querySelector(selector) {
    if (["audio", ".asset-review-progress-marker", ".new-species-review-spectrogram"].includes(selector)) return null;
    if (!this.children.has(selector)) this.children.set(selector, new Element());
    return this.children.get(selector);
  }
  querySelectorAll(selector) { return this.groups?.[selector] || []; }
  append(...children) { this.appended.push(...children); }
  replaceChildren(...children) { this.appended = [...children]; }
  set innerHTML(value) {
    this.html = value; this.children.clear();
    const url = /class="new-species-map-source-input"[^>]*value="([^"]*)"/.exec(value)?.[1];
    if (url) this.querySelector(".new-species-map-source-input").value = url;
  }
  get innerHTML() { return this.html || ""; }
  addEventListener(name, fn) { this.listeners.set(name, fn); }
  async emit(name, event = {}) { return this.listeners.get(name)?.({ preventDefault() {}, stopPropagation() {}, target: this, ...event }); }
  focus() { this.focused = true; if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  reset() {} removeAttribute(name) { delete this[name]; }
}

async function settle(predicate) {
  for (let i = 0; i < 100; i += 1) { if (predicate()) return; await new Promise(setImmediate); }
  assert.fail("Workflow did not reach the expected state");
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function harness({ status = "awaiting-review", finalStatus = "completed", failReview = false,
  confirm = true, failRestart = false, failReset = false, noReviewAssets = false, persistReview = false, initializeReference = () => {},
  ownedCreation = false, pendingAborts = 0, finalPublished = false, restartStatus,
  availability = { available: true }, failAvailability = false, fetchOverride, beforeLoad,
  focusDocument = null, confirmOverride, referenceSelection = null, namePreference = null, scientificName, workspace = "local", sharedReady = true,
  sharedStatus = {}, failSharedCreate = false, malformedSharedCreate = false, sharedAbortSupported = true,
  realFormValues = null, savedSpecies = {}, openSpeciesPage } = {}) {
  const dialog = new Element(), form = new Element(), open = new Element(), close = new Element();
  if (focusDocument) {
    open.ownerDocument = focusDocument;
    open.isConnected = true;
    let disabled = false;
    Object.defineProperty(open, "disabled", {
      get: () => disabled,
      set(value) {
        disabled = value;
        // Native buttons lose focus immediately when they become disabled.
        if (value && focusDocument.activeElement === open) focusDocument.activeElement = focusDocument.body;
      },
    });
  }
  const headerClose = new Element();
  headerClose.textContent = "×";
  close.textContent = "Abbrechen";
  const steps = [1, 2, 3, 4].map((n) => { const e = new Element(); e.dataset.newSpeciesStep = n; return e; });
  const indicators = [1, 2, 3, 4].map(n => { const e = new Element(); e.dataset.newSpeciesStepIndicator = n; return e; });
  dialog.groups = { ".new-species-cancel": [close, headerClose], "[data-new-species-step]": steps,
    "[data-new-species-step-indicator]": indicators };
  form.elements = { german: new Element() };
  if (realFormValues) {
    form.elements = Object.fromEntries(Object.entries(realFormValues).map(([name, value]) => [name, Object.assign(new Element(), { name, value, type: "text" })]));
    form.groups = { "input, select, textarea": Object.values(form.elements) };
    form.reset = () => { for (const [name, control] of Object.entries(form.elements)) { control.value = realFormValues[name]; control.checked = false; } };
  }
  if (focusDocument) form.elements.german.ownerDocument = focusDocument;
  const state = { species: [], workspace, workspaceEpoch: 0, editMode: true,
    ...(workspace === "shared-project" ? { workspaceStatus: { sourceScope: "a".repeat(64), connection: "online", available: true,
      permissions: { canRead: true, canEdit: true, canCreate: true }, ...sharedStatus } } : {}) }, calls = [], confirmations = [], loadStatuses = [];
  const filters = { search: new Element(), statusFilter: new Element(), flagFilter: new Element() };
  let dialogOptions, dialogReturnFocus, statusReads = 0, opened = false, rejectedCount = 1, starts = 0;
  let reviewSubmitted = false, restartReviewed = false;
  let created = false, aborted = false, abortReads = 0;
  const documentRef = focusDocument || {};
  if (!documentRef.createElement) documentRef.createElement = () => new Element();
  const context = vm.createContext({ document: documentRef, FormData: class {
    constructor(form) { this.form = form; }
    get(name) { const control = this.form.elements[name]; return control && !control.disabled && (control.type !== "checkbox" || control.checked) ? control.value : null; }
  }, clearTimeout, setTimeout });
  new vm.Script(source).runInContext(context);
  const mediaMounts = [];
  context.SpeciesExplorerEnrichment = { createSpeciesEnrichmentController(options) {
    const mount = { ...options, modes: Array.from(options.inlineModes), disposed: false }; mediaMounts.push(mount);
    if (options.inlineAutomaticMode) options.onAutomaticLookupStarted?.();
    return { captureInlineInputs() { return mount.inputs ?? mount.inlineInputs; },
      setNavigationBusy(locked, hidden = false) { mount.locked = locked; mount.hidden = hidden; },
      async confirmInlineSync() { return await mount.confirmReadback?.() === true; },
      hasPendingReadback() { return mount.pendingReadback === true; },
      dispose() { mount.disposed = true; } };
  } };
  context.SpeciesExplorerPresentation = { escapeHtml: value => String(value ?? "") };
  new vm.Script(measurementSource).runInContext(context);
  if (realFormValues) new vm.Script(formSource).runInContext(context);
  if (realFormValues) new vm.Script(feedbackSource).runInContext(context);
  const species = { id: "perdixperdix", germanName: "Rebhuhn", iucn: { assessmentId: 154496308 }, assets: { map: { exists: false }, sound: { exists: true } },
    ...(workspace === "shared-project" && { source: workspace, sourceScope: "a".repeat(64), sourcePermissions: { canEditManual: true },
      revision: "bound-revision", approval: "draft", approvedRevision: null }), ...savedSpecies };
  const selections = [];
  const controller = context.SpeciesExplorerNewSpeciesWorkflow.createNewSpeciesWorkflowController({
    state, elements: { newSpeciesDialog: dialog, newSpeciesForm: form, newSpeciesButton: open,
      ...filters },
    createMessageSetter: (element) => (text = "", type = "") => { element.textContent = text; element.hidden = !text; element.type = type; },
    createFieldFeedbackController: realFormValues ? context.SpeciesExplorerFormFeedback.createFieldFeedbackController
      : () => ({ clearFieldErrors() {}, applyFieldErrors() {}, updateMeasurementMode() {} }),
    createNewSpeciesFormModel: realFormValues ? context.SpeciesExplorerNewSpeciesForm.createNewSpeciesFormModel
      : () => ({ speciesValues: () => ({ german: "Rebhuhn", ...(scientificName ? { scientificName } : {}) }), localFieldErrors: () => ({}) }),
    composeManualSexedMeasurement: (...parts) => parts.join(" "), formatManualMeasurement: (value, unit) => `${value} ${unit}`.trim(),
    stripManualMeasureInput: value => String(value ?? "").trim(), MANUAL_SIZE_UNITS: ["cm"], MANUAL_WEIGHT_UNITS: ["g"], MANUAL_AGE_UNITS: ["Jahre"],
    parseManualMeasurement: context.SpeciesExplorerMeasurements.parseManualMeasurement,
    createTaxonomyReferenceController: () => ({ reset() {}, initialize: initializeReference, getSelection: () => referenceSelection, getNamePreference: () => namePreference }),
    createDialogController: (options) => {
      dialogOptions = options;
      const finishClose = () => {
        if (!options.beforeClose()) return;
        opened = false; dialog.open = false;
        options.afterClose?.();
        if (dialogReturnFocus?.isConnected && !dialogReturnFocus.disabled) dialogReturnFocus.focus?.();
      };
      close.addEventListener("click", finishClose);
      return { open() { dialogReturnFocus = focusDocument?.activeElement; opened = true; dialog.open = true; },
        close: finishClose };
    },
    fetchJson: async (route, options) => {
      const body = options?.body ? JSON.parse(options.body) : null;
      calls.push({ route, body });
      if (fetchOverride) {
        const result = await fetchOverride(route, options);
        if (result !== undefined) return result;
      }
      if (route === "/api/species/new/availability") {
        if (failAvailability) throw new Error("Prüfung nicht erreichbar");
        return availability;
      }
      if (route === "/api/shared-project/species/new/availability") return { available: sharedReady, source: "shared-project", sourceScope: "a".repeat(64) };
      if (route === "/api/shared-project/species/new/preview") return { source: "shared-project", sourceScope: "a".repeat(64), token: "shared-draft",
        species: { id: "perdixperdix", germanName: "Rebhuhn", scientificName: "Perdix perdix", assetName: "Rebhuhn" } };
      if (route === "/api/shared-project/refresh") return {};
      if (["/api/shared-project/species/new/create", "/api/shared-project/species/new/recover"].includes(route)) {
        const recovery = route.endsWith("/recover");
        if (failSharedCreate && !recovery) throw new Error("Eigene verlorene Antwort");
        return { source: "shared-project", sourceScope: "a".repeat(64), serverConfirmed: !malformedSharedCreate,
          created: !recovery, recovered: recovery, approvalPerformed: false, externalPublication: "not-performed",
          creationCancellationAvailable: sharedAbortSupported,
          species: { id: "perdixperdix", germanName: "Rebhuhn", scientificName: "Perdix perdix", assetName: "Rebhuhn", revision: "bound-revision",
            approval: "draft", approvedRevision: null, hasNewerLocalChanges: false } };
      }
      if (route.endsWith("/lifecycle/preview")) {
        return { action: "abort-creation", sourceScope: "a".repeat(64), token: "bound-abort", applicable: true,
          species: { id: species.id, revision: body.expectedRevision }, effects: ["Die Art ist in Gelöschte Arten wiederherstellbar."] };
      }
      if (route.endsWith("/lifecycle/apply")) {
        aborted = true;
        return { action: "abort-creation", id: species.id, refreshConfirmed: true, externalPublication: "not-performed" };
      }
      if (route.endsWith("/new/preview")) return { token: "draft", entry: {}, derived: {} };
      if (route.endsWith("/new/discard")) return { discarded: true };
      if (route.endsWith("/new/sessions")) return { sessions: ownedCreation && created && !aborted
        ? [{ id: "own-creation", slug: species.id, germanName: "Rebhuhn", runId: "run", canAbort: !(finalPublished && reviewSubmitted), publicationStarted: finalPublished && reviewSubmitted }] : [] };
      if (route.endsWith("/new/abort")) {
        if (abortReads++ < pendingAborts) return { pending: true, message: "Abbruch angefordert; Speicherung abwarten." };
        aborted = true; return { aborted: true, pipelineRequired: false };
      }
      if (route.endsWith("/new/save")) { created = true; return { species, entry: { german: "Rebhuhn" }, derived: { slug: species.id }, ...(ownedCreation ? { creationId: "own-creation" } : {}) }; }
      if (route === "/api/pipeline/preview") return { token: "run-preview", hasWork: true, tokensAvailable: true };
      if (route === "/api/pipeline/start") {
        if (++starts > 1 && failRestart) throw new Error("Test: Suchstart fehlgeschlagen");
        if (ownedCreation && !(finalPublished && reviewSubmitted)) {
          assert.equal(body.creationId, "own-creation");
          assert.equal(body.guidedSpeciesCreation, true);
        }
        return { status: "running", runId: "run", ...(ownedCreation ? { creationId: "own-creation" } : {}) };
      }
      if (route.endsWith("/rejections-preview")) return { token: "reset", count: rejectedCount };
      if (route.endsWith("/rejections-reset")) {
        if (failReset) throw new Error("Test: Ablehnungen unverändert");
        if (ownedCreation && !(finalPublished && reviewSubmitted)) assert.equal(body.creationId, "own-creation");
        rejectedCount = 0; return { saved: true };
      }
      if (route === "/api/pipeline/status") {
        if (aborted) return { status: "aborted", runId: "run", reviewAssets: [] };
        const first = statusReads++ === 0;
        return {
        status: starts > 1 && restartStatus && !restartReviewed ? restartStatus
          : persistReview && !reviewSubmitted ? status : first ? status : finalStatus, error: "Karte fehlt; Übertragung angehalten", runId: "run",
        guidedSpeciesCreation: noReviewAssets, gitPublished: finalPublished && reviewSubmitted, targets: [{ slug: "perdixperdix", germanName: "Rebhuhn" }],
        reviewAssets: noReviewAssets ? [] : [{ type: "sound", safeName: "Rebhuhn", germanName: "Rebhuhn", scientificName: "Perdix perdix", url: "/sound.mp3" }],
      }; }
      if (route.endsWith("/assets/map/preview")) return { token: "map-preview", newMap: { url: "/preview.jpg", dimensions: { width: 800, height: 1000 }, bytes: 1234 } };
      if (route.endsWith("/assets/map/save")) { species.assets.map.exists = true; return { saved: true }; }
      if (route === "/api/pipeline/assets/review") { if (failReview) throw new Error("Medienprüfung fehlgeschlagen"); reviewSubmitted = true; if (starts > 1) restartReviewed = true; return {}; }
      throw new Error(`Unexpected route: ${route}`);
    },
    loadData: async () => {
      loadStatuses.push(state.pipelineStatusSnapshot?.status);
      const loadedSpecies = await beforeLoad?.(loadStatuses.length);
      state.species = loadedSpecies ?? (aborted ? [] : [species]);
    },
    openSpeciesPage,
    selectSpecies: id => selections.push(id),
    showQuickConfirm: async (options) => { confirmations.push(options); return confirmOverride ? confirmOverride(options) : confirm; },
    fileToBase64: async () => "local-image-bytes", escapeHtml: (x) => String(x || ""), formatBytes: (x) => `${x} Bytes`,
    releaseMediaWithin() {}, iucnDistributionMapUrl: () => mapUrl,
    soundLicenseInfo: () => ({}), soundLicenseBadgeHtml: () => "", soundSearchOutcome: () => ({}),
  });
  controller.setupNewSpeciesCreator();
  const get = (selector) => dialog.querySelector(selector);
  const map = get(".new-species-map-review"), sound = get(".new-species-sound-review");
  const action = (key, value) => ({ closest: (selector) => selector === `[${key}]` ? { dataset: {
    [key.replace(/^data-/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase())]: value,
  } } : null });
  return { state, calls, confirmations, loadStatuses, filters, form, get, close, headerClose, steps, indicators, map, sound, open, mediaMounts, selections,
    dialogOptions: () => dialogOptions, dialogReturnFocus: () => dialogReturnFocus, opened: () => opened,
    async finishShared() {
      const next = get(".new-species-next-button");
      await settle(() => next.textContent === "Weiter" && !next.disabled);
      for (let i = 0; i < 3; i++) await next.emit("click");
    },
    async start() {
      await open.emit("click"); await form.emit("submit");
      await get(".new-species-next-button").emit("click");
      await get(".new-species-portrait-skip-button").emit("click");
      await get(".new-species-next-button").emit("click");
      await settle(() => calls.some((c) => c.route === "/api/pipeline/status") && !close.disabled).catch((error) => {
        throw new Error(`${error.message}: ${JSON.stringify(calls)}; ${get(".new-species-finish-message").textContent}; ${get(".new-species-message").textContent}`);
      });
    },
    async mapAction(value) { await map.emit("click", { target: action("data-new-species-map-action", value) }); },
    async soundAction() { await sound.emit("click", { target: action("data-new-species-sound-decision", "automatic") }); },
    async finishSound() { await sound.emit("click", { target: { closest: (selector) => selector === "[data-new-species-sound-finish]" ? {} : null } }); },
    async upload(files, drop = false) {
      if (drop) await map.emit("drop", { target: { closest: () => ({}) }, dataTransfer: { files } });
      else await map.emit("change", { target: { matches: () => true, files } });
    },
  };
}

test("gemeinsamer Artassistent verwendet vorhandene Felder und ausschließlich den geprüften gemeinsamen Anlegeweg", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix" });
  await h.open.emit("click"); assert.equal(h.opened(), true);
  assert.match(h.get(".new-species-introduction").textContent, /Projekt/);
  await h.form.emit("submit");
  assert.equal(h.get(".new-species-next-button").textContent, "Art anlegen und weiter");
  assert.equal(h.get(".new-species-next-button").disabled, false);
  assert.equal(h.get(".new-species-json").hidden, true);
  assert.ok(h.steps.slice(1).every(step => step.hidden));
  assert.ok(h.indicators.every(indicator => !indicator.hidden));
  for (const selector of [".new-species-portrait-prompt-button", ".new-species-portrait-preview-button", ".new-species-portrait-skip-button", ".new-species-reset-sounds-button"])
    await h.get(selector).emit("click");
  await h.get(".new-species-next-button").emit("click");
  await h.finishShared();
  await settle(() => h.get(".new-species-save-button").hidden === false && !h.close.disabled);
  assert.equal(h.state.selectedId, "perdixperdix");
  assert.match(h.get(".new-species-message").textContent, /Entwurf im Projekt angelegt/);
  assert.equal(h.get(".new-species-fields").inert, true);
  assert.deepEqual(h.mediaMounts.map(mount => mount.modes), [["portrait-file"], ["map-file", "manual-maps"], ["sound-file", "nc-sounds", "sound-trim"]]);
  assert.deepEqual(h.mediaMounts.map(mount => mount.inlineAutomaticMode), [undefined, "manual-maps", undefined]);
  assert.ok(h.mediaMounts.every(mount => mount.species.id === "perdixperdix" && mount.disposed));
  assert.deepEqual(h.calls.map(call => call.route), ["/api/shared-project/species/new/availability", "/api/shared-project/species/new/preview", "/api/shared-project/species/new/create"]);
  assert.equal(h.calls[1].body.sourceScope, "a".repeat(64));
  assert.deepEqual(h.calls[2].body, { token: "shared-draft" });
  await h.close.emit("click"); assert.equal(h.opened(), false);
  assert.deepEqual(h.selections, ["perdixperdix"]);
  assert.ok(!h.calls.some(call => call.route.includes("discard") || call.route.startsWith("/api/species/") || call.route.startsWith("/api/pipeline/")));
});

const artNameChoice = { masterTaxonId: "mtx-fixture", germanName: "Rebhuhn" };
test("erstmals belegte gemeinsame Anlage durchsucht die fehlenden Inhalte einmal und startet beim Wiederöffnen keine zweite Suche", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix",
    savedSpecies: { inGenerated: false, iucn: {}, assets: {} } });
  await h.open.emit("click"); await h.form.emit("submit");
  const next = h.get(".new-species-next-button");
  await next.emit("click");
  await settle(() => h.mediaMounts.length === 1 && !h.close.disabled);
  assert.deepEqual(h.mediaMounts[0].modes, ["data-only"]);
  assert.equal(h.mediaMounts[0].inlineAutomaticMode, "data-only");

  Object.assign(h.state.species[0], { inGenerated: true, iucn: { assessmentId: 154496308 } });
  await next.emit("click");
  assert.deepEqual(h.mediaMounts.at(-1).modes, ["portrait-file"]);
  const back = h.get(".new-species-back-button");
  assert.equal(back.hidden, false);
  await back.emit("click");
  assert.deepEqual(h.mediaMounts.at(-1).modes, ["data-only"]);
  assert.equal(h.mediaMounts.at(-1).inlineAutomaticMode, undefined);
  assert.equal(h.steps[0].hidden, false);
  assert.equal(h.get(".new-species-fields").inert, false);
  assert.equal(h.form.elements.german.value, "Rebhuhn");
  assert.equal(h.get(".new-species-shared-media").appended[0].appended[0].textContent, "IUCN-Fachdaten ansehen");
  await next.emit("click");
  await next.emit("click");
  assert.equal(h.mediaMounts.at(-1).inlineAutomaticMode, "manual-maps");
  await h.indicators[1].emit("click");
  assert.equal(h.mediaMounts.at(-1).inlineAutomaticMode, undefined);
  await h.indicators[2].emit("click");
  assert.equal(h.mediaMounts.at(-1).inlineAutomaticMode, undefined);
  await h.close.emit("click");
  await h.open.emit("click");
  assert.equal(h.mediaMounts.at(-1).modes[0], "map-file");
  assert.equal(h.mediaMounts.at(-1).inlineAutomaticMode, undefined);

  await next.emit("click");
  assert.equal(h.mediaMounts.at(-1).inlineAutomaticMode, "nc-sounds");
  assert.deepEqual(h.mediaMounts.flatMap(mount => mount.inlineAutomaticMode || []), ["data-only", "manual-maps", "nc-sounds"]);
  assert.equal(h.calls.filter(call => call.route.endsWith("/create")).length, 1);
});

test("gemeinsame Grunddaten bleiben beim Zurückgehen bearbeitbar und der Abgleich eines Entwurfs ist wiederholbar", async () => {
  const sourceScope = "a".repeat(64), id = "perdixperdix", root = `/api/shared-project/species/${id}`;
  const before = { id, sourceScope, source: "shared-project", sourcePermissions: { canEditManual: true },
    approval: "draft", approvedRevision: null, revision: "bound-revision", editRevision: "before",
    germanName: "Rebhuhn", englishName: "Grey partridge", scientificName: "Perdix perdix",
    manual: { size: "30 cm", weight: "430 g", lifeExpectancy: "5 Jahre" },
    iucn: { assessmentId: 154496308 }, assets: {} };
  const after = { ...before, englishName: "Gray partridge", revision: "synced-revision", editRevision: "synced-edit" };
  let snapshot = before, syncAttempts = 0;
  const h = harness({ workspace: "shared-project", beforeLoad: () => [snapshot],
    realFormValues: { german: "Rebhuhn", english: before.englishName, scientificName: before.scientificName,
      size: "30", sizeUnit: "cm", weight: "430", weightUnit: "g", lifeExpectancy: "5", lifeExpectancyUnit: "Jahre" },
    fetchOverride(route, options) {
      if (route === `${root}/preview`) {
        const data = JSON.parse(options.body);
        assert.equal(data.expectedEditRevision, "before");
        assert.equal(data.values.englishName, after.englishName);
        return { source: before.source, species: before, token: "edit-1",
          changes: [{ field: "Englischer Name", before: before.englishName, after: after.englishName }] };
      }
      if (route === `${root}/save`) return { source: before.source, externalPublication: "not-performed", queued: true,
        species: { ...after, revision: before.revision, editRevision: "pending-edit", localPending: true } };
      if (route === `${root}/sync`) {
        assert.deepEqual(JSON.parse(options.body), { sourceScope, expectedEditRevision: "pending-edit" });
        if (syncAttempts++ === 0) throw new Error("Test: Abgleich unterbrochen");
        snapshot = after;
        return { source: before.source, externalPublication: "not-performed", species: after };
      }
    } });
  const next = h.get(".new-species-next-button");
  await h.open.emit("click"); await h.form.emit("submit"); await next.emit("click");
  await settle(() => h.mediaMounts.at(-1)?.modes[0] === "portrait-file" && !h.close.disabled);
  await h.get(".new-species-back-button").emit("click");
  assert.equal(h.steps[0].hidden, false);
  assert.equal(h.get(".new-species-fields").inert, false);
  assert.equal(h.form.elements.size.value, "30");
  assert.equal(h.form.elements.english.value, before.englishName);
  h.form.elements.english.value = after.englishName;
  await h.form.emit("input", { target: { closest: () => null } });
  assert.equal(next.disabled, true);
  await h.indicators[1].emit("click");
  assert.equal(h.steps[0].hidden, false);
  await h.form.emit("submit");
  assert.equal(h.get(".new-species-general-changes").appended.length, 1);
  assert.equal(next.disabled, false);
  await next.emit("click");
  await settle(() => /Abgleich unterbrochen/.test(h.get(".new-species-message").textContent) && !h.close.disabled);
  assert.equal(h.form.elements.english.value, after.englishName);
  await next.emit("click");
  await settle(() => h.mediaMounts.at(-1)?.modes[0] === "portrait-file" && !h.close.disabled);
  assert.equal(h.state.species[0].englishName, after.englishName);
  await h.get(".new-species-back-button").emit("click");
  assert.equal(h.form.elements.english.value, after.englishName);
  assert.equal(next.textContent, "Weiter");
  assert.equal(h.calls.filter(({ route }) => route.endsWith("/new/create")).length, 1);
  assert.equal(h.calls.filter(({ route }) => route === `${root}/save`).length, 1);
  assert.equal(h.calls.filter(({ route }) => route === `${root}/sync`).length, 2);
});

test("eine archivierte Art lässt sich direkt aus der Prüfung wiederherstellen", async () => {
  const sourceScope = "a".repeat(64), id = "canislupus", revision = "archived-revision";
  const candidate = { id, revision, germanName: "Wolf", scientificName: "Canis lupus" };
  let restored = false;
  const h = harness({ workspace: "shared-project", beforeLoad: () => restored ? [{ ...candidate, source: "shared-project", sourceScope,
    sourcePermissions: { canEditManual: true } }] : [], fetchOverride(route, options) {
    if (route === "/api/shared-project/species/new/preview") return { source: "shared-project", sourceScope, archivedSpecies: candidate };
    if (route.endsWith("/lifecycle/preview")) {
      assert.deepEqual(JSON.parse(options.body), { sourceScope, action: "restore-archive", expectedRevision: revision });
      return { action: "restore-archive", sourceScope, applicable: true, token: "restore-token", species: candidate, effects: ["Art wiederherstellen"] };
    }
    if (route.endsWith("/lifecycle/apply")) {
      restored = true;
      return { action: "restore-archive", id, refreshConfirmed: true, externalPublication: "not-performed" };
    }
  } });
  await h.open.emit("click"); await h.form.emit("submit");
  const restore = h.get(".new-species-restore-archived");
  assert.equal(restore.hidden, false);
  assert.equal(h.get(".new-species-next-button").disabled, true);
  await restore.emit("click");
  assert.deepEqual(h.selections, [id]);
  assert.equal(h.opened(), false);
  assert.ok(!h.calls.some(({ route }) => route.endsWith("/new/create")));
});

test("a new shared creator opens the saved media step without recreating the species", async () => {
  const sourceScope = "a".repeat(64), stamp = "b".repeat(64), nextStamp = "c".repeat(64);
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", fetchOverride(route) {
    if (route.endsWith("/availability")) return { available: true, source: "shared-project", sourceScope, creationJournalAvailable: true,
      resume: { id: "perdixperdix", name: "Rebhuhn", step: 3, state: "confirmed", revision: "bound-revision", abortRevision: "", stamp } };
    if (route.endsWith("/journal")) return { id: "perdixperdix", sourceScope, stamp: nextStamp, cleared: true };
  } });
  await h.open.emit("click");
  assert.equal(h.opened(), true);
  assert.deepEqual(h.mediaMounts.at(-1).modes, ["map-file", "manual-maps"]);
  assert.equal(h.mediaMounts.at(-1).inlineAutomaticMode, undefined);
  assert.equal(h.get(".new-species-abort-button").hidden, true);
  await h.get(".new-species-next-button").emit("click");
  await settle(() => h.mediaMounts.at(-1)?.modes.includes("sound-file") && !h.close.disabled);
  assert.equal(h.mediaMounts.at(-1).inlineAutomaticMode, undefined);
  assert.deepEqual(h.calls.at(-1).body, { id: "perdixperdix", sourceScope, stamp, action: "progress", revision: "bound-revision", step: 4 });
  await h.get(".new-species-next-button").emit("click");
  await settle(() => !h.get(".new-species-save-button").hidden);
  assert.deepEqual(h.calls.at(-1).body, { id: "perdixperdix", sourceScope, stamp: nextStamp, action: "finish", revision: "bound-revision" });
  assert.ok(h.calls.every(call => !call.route.endsWith("/create")));
});

test("Überspringen in der Vorschau wechselt den gemeinsamen Medienschritt ohne neue Artanlage", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix" });
  await h.open.emit("click"); await h.form.emit("submit");
  const next = h.get(".new-species-next-button");
  await next.emit("click"); await settle(() => h.mediaMounts.at(-1)?.modes[0] === "portrait-file" && !next.disabled);
  assert.equal(h.mediaMounts.at(-1).onInlineSkip, undefined);
  await next.emit("click");
  h.mediaMounts.at(-1).onInlineSkip();
  assert.equal(h.mediaMounts.at(-1).modes[0], "sound-file");
  h.mediaMounts.at(-1).onInlineSkip();
  assert.equal(h.get(".new-species-save-button").hidden, false);
  assert.equal(h.calls.filter(call => call.route.endsWith("/create")).length, 1);
});

test("Ein ausgewähltes gemeinsames Artporträt erfordert Übernahme oder ausdrückliches Überspringen", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix" });
  await h.open.emit("click"); await h.form.emit("submit");
  const next = h.get(".new-species-next-button");
  await next.emit("click"); await settle(() => h.mediaMounts.at(-1)?.modes[0] === "portrait-file" && !next.disabled);
  await next.emit("click");
  await h.get(".new-species-back-button").emit("click");
  const portrait = h.mediaMounts.at(-1);
  portrait.onInlinePortraitPending(true);
  assert.equal(next.disabled, true);
  assert.equal(h.indicators[2].classList.contains("reachable"), false);
  await h.get(".new-species-back-button").emit("click");
  assert.deepEqual(h.mediaMounts.at(-1).modes, ["data-only"]);
  assert.equal(h.indicators[2].classList.contains("reachable"), false);
  await next.emit("click");
  const reopened = h.mediaMounts.at(-1);
  assert.equal(next.disabled, true);
  reopened.onInlinePortraitPending(false);
  reopened.onInlinePortraitSkip();
  assert.equal(h.mediaMounts.at(-1).modes[0], "map-file");
});

test("Besuchte gemeinsame Medienschritte öffnen über die Fortschrittsanzeige denselben Entwurf", async () => {
  const sourceScope = "a".repeat(64), stamp = "b".repeat(64), nextStamp = "c".repeat(64), id = "perdixperdix";
  const revision = "bound-revision", firstJump = deferred();
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", savedSpecies: { assets: { map: { exists: true } } },
    async fetchOverride(route, options) {
      if (route.endsWith("/availability")) return { available: true, source: "shared-project", sourceScope, creationJournalAvailable: true,
        resume: { id, name: "Rebhuhn", step: 3, state: "confirmed", revision, abortRevision: "", stamp } };
      if (route.endsWith("/journal")) {
        const body = JSON.parse(options.body);
        if (body.stamp === stamp) await firstJump.promise;
        return { id, sourceScope, stamp: nextStamp, cleared: true };
      }
    } });
  const [data, portrait, map, sound] = h.indicators;
  const reachable = () => h.indicators.map(indicator => indicator.classList.contains("reachable"));
  await h.open.emit("click");
  const originalMap = h.mediaMounts.at(-1);
  const inputs = { mode: "map-file", source: "Eigene Kartenquelle", file: { name: "karte.png" } };
  originalMap.inputs = inputs;
  assert.deepEqual(reachable(), [true, true, false, false]);
  await sound.emit("click");
  originalMap.onBusyChange(true);
  assert.deepEqual(reachable(), [false, false, false, false]);
  await portrait.emit("click");
  assert.equal(h.calls.length, 1);
  assert.equal(originalMap.disposed, false);
  originalMap.onBusyChange(false);

  await portrait.emit("click");
  await settle(() => h.calls.length === 2);
  assert.deepEqual(h.calls.at(-1).body, { id, sourceScope, stamp, action: "progress", revision, step: 2 });
  assert.equal(originalMap.disposed, false);
  assert.equal(originalMap.locked, true);
  assert.deepEqual(reachable(), [false, false, false, false]);
  firstJump.resolve();
  await settle(() => h.mediaMounts.at(-1)?.modes[0] === "portrait-file");
  assert.equal(originalMap.disposed, true);
  assert.deepEqual(reachable(), [true, false, true, false]);
  await map.emit("click");
  await settle(() => h.mediaMounts.at(-1)?.modes[0] === "map-file");
  assert.deepEqual(h.calls.at(-1).body, { id, sourceScope, stamp: nextStamp, action: "progress", revision, step: 3 });
  assert.equal(h.mediaMounts.at(-1).species, originalMap.species);
  assert.equal(h.mediaMounts.at(-1).inlineInputs, inputs);
  assert.equal(h.mediaMounts.at(-1).inlineAutomaticMode, undefined);
  assert.match(h.get(".new-species-shared-media").appended[1].textContent, /Eine Datei ist vorhanden/);

  const next = h.get(".new-species-next-button");
  await next.emit("click"); await settle(() => h.mediaMounts.at(-1)?.modes[0] === "sound-file");
  await next.emit("click"); await settle(() => !h.get(".new-species-save-button").hidden);
  assert.deepEqual(reachable(), [false, false, false, false]);
  await portrait.emit("click"); await map.emit("click");
  assert.deepEqual(h.calls.map(call => call.body?.action ?? "availability"), ["availability", "progress", "progress", "progress", "finish"]);
  assert.ok(h.mediaMounts.every(mount => mount.disposed));
});

test("Eigener bestätigter Abgleich erhält Eingaben auch bei einem wiederholten Fortschrittsjournal", async () => {
  const sourceScope = "a".repeat(64), stamp = "b".repeat(64), id = "perdixperdix";
  const revision = "bound-revision", journal = [];
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix",
    savedSpecies: { editRevision: "stamp-old" }, fetchOverride(route, options) {
      if (route.endsWith("/availability")) return { available: true, source: "shared-project", sourceScope, creationJournalAvailable: true,
        resume: { id, name: "Rebhuhn", step: 3, state: "confirmed", revision, abortRevision: "", stamp } };
      if (route.endsWith("/journal")) {
        journal.push(JSON.parse(options.body));
        if (journal.length === 2) throw new Error("Fortschrittsjournal vorübergehend nicht erreichbar");
        return { id, sourceScope, stamp, cleared: true };
      }
    } });
  await h.open.emit("click");
  const map = h.mediaMounts.at(-1);
  const file = { name: "karte.png" };
  map.inputs = { mode: "map-file", source: "Quelle", file, candidateId: "old-preview" };
  await h.indicators[1].emit("click");
  await settle(() => h.mediaMounts.at(-1).modes[0] === "portrait-file");
  const portrait = h.mediaMounts.at(-1);
  const fresh = { ...portrait.species, revision: "new-revision", editRevision: "stamp-new" };
  h.state.species = [fresh];
  portrait.onSynced(fresh, { acceptedRevision: fresh.revision, currentRevision: fresh.revision });
  await settle(() => journal.length === 2 && !h.close.disabled);
  await h.indicators[2].emit("click");
  await settle(() => h.mediaMounts.at(-1).modes[0] === "map-file");
  const nextMap = h.mediaMounts.at(-1);
  assert.deepEqual(journal.slice(1).map(entry => [entry.revision, entry.step]),
    [["new-revision", 2], ["new-revision", 2], ["new-revision", 3]]);
  assert.equal(nextMap.species, fresh);
  assert.equal(nextMap.inlineInputs.file, file);
  assert.equal(nextMap.inlineInputs.source, "Quelle");
  assert.equal(nextMap.inlineInputs.candidateId, null);
  h.state.workspaceEpoch += 1;
  h.state.newSpeciesWorkspaceChanged();
  assert.equal(nextMap.disposed, true);
  assert.match(h.get(".new-species-shared-media").textContent, /Projektzugriff hat sich geändert/);
  assert.equal(h.get(".new-species-next-button").disabled, true);
  assert.equal(h.close.disabled, false);
});

test("Fehlender Bestandsabruf sperrt den Medienschritt und stellt nach demselben bestätigten Zugriff die Eingaben wieder her", async () => {
  const sourceScope = "a".repeat(64), id = "perdixperdix", stamp = "b".repeat(64);
  let originalStatus;
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix",
    beforeLoad() { h.state.dataLoadError = ""; h.state.workspaceStatus = originalStatus; },
    fetchOverride(route) {
      if (route.endsWith("/availability")) return { available: true, source: "shared-project", sourceScope, creationJournalAvailable: true,
        resume: { id, name: "Rebhuhn", step: 3, state: "confirmed", revision: "bound-revision", abortRevision: "", stamp } };
    } });
  originalStatus = h.state.workspaceStatus;
  await h.open.emit("click");
  const map = h.mediaMounts.at(-1);
  const inputs = { mode: "map-file", source: "Ungeprüfter Kartenlink", file: { name: "karte.png" } };
  map.inputs = inputs;
  h.state.workspaceStatus = { source: "shared-project", available: false, permissions: {} };
  h.state.dataLoadError = "Die lokale Verbindung ist gerade nicht erreichbar";
  h.state.selectedId = "";
  h.state.newSpeciesWorkspaceChanged();
  assert.equal(map.disposed, false);
  assert.equal(map.locked, true);
  assert.equal(map.hidden, true);
  const retry = h.get(".new-species-shared-media").appended.find(node => node.textContent === "Artbestand erneut laden");
  await retry.emit("click");
  assert.equal(map.disposed, true);
  assert.equal(h.state.selectedId, id);
  assert.equal(h.mediaMounts.at(-1).inlineInputs, inputs);
  assert.equal(h.mediaMounts.at(-1).inlineAutomaticMode, undefined);
});

test("Der Tonschritt erhält die Bestätigung und wartet bei noch nicht bestätigter Artfassung auf die Rückprüfung", async () => {
  const sourceScope = "a".repeat(64), id = "perdixperdix", stamp = "b".repeat(64);
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix",
    fetchOverride(route) {
      if (route.endsWith("/availability")) return { available: true, source: "shared-project", sourceScope, creationJournalAvailable: true,
        resume: { id, name: "Rebhuhn", step: 4, state: "confirmed", revision: "bound-revision", abortRevision: "", stamp } };
    } });
  await h.open.emit("click");
  const sound = h.mediaMounts.at(-1);
  assert.equal(typeof sound.showQuickConfirm, "function");
  sound.inputs = { mode: "sound-file", source: "Manuell erfasste Tonquelle" };
  sound.pendingReadback = true;
  sound.onReadbackRequired({ notice: "Die Tonquelle wurde ausgeschlossen. Du kannst die nächste Suche jetzt manuell starten." });
  assert.equal(sound.locked, true);
  assert.equal(h.get(".new-species-next-button").disabled, true);
  const retry = h.get(".new-species-shared-media").appended.find(node => node.textContent === "Artbestand erneut laden");
  await retry.emit("click");
  assert.equal(sound.disposed, false);
  assert.equal(h.loadStatuses.length, 2);
  assert.equal(retry.disabled, false);
  assert.equal(h.get(".new-species-next-button").disabled, true);
  sound.pendingReadback = false;
  await retry.emit("click");
  assert.equal(sound.disposed, true);
  assert.equal(h.mediaMounts.at(-1).inlineInputs, sound.inputs);
  assert.equal(h.get(".new-species-next-button").disabled, false);
  assert.match(h.get(".new-species-shared-abort-message").textContent, /Suche jetzt manuell starten/);
});

test("Die Rückprüfung gibt den Tonschritt erst nach gespeichertem Fortschritt frei", async () => {
  const sourceScope = "a".repeat(64), stamp = "b".repeat(64), nextStamp = "c".repeat(64), id = "perdixperdix";
  const write = deferred(), progress = [];
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix",
    fetchOverride(route, options) {
      if (route.endsWith("/availability")) return { available: true, source: "shared-project", sourceScope, creationJournalAvailable: true,
        resume: { id, name: "Rebhuhn", step: 4, state: "confirmed", revision: "bound-revision", abortRevision: "", stamp } };
      if (route.endsWith("/journal")) {
        progress.push(JSON.parse(options.body));
        if (progress.length === 1) throw new Error("Fortschrittsjournal vorübergehend nicht erreichbar");
        return write.promise;
      }
    } });
  await h.open.emit("click");
  const sound = h.mediaMounts.at(-1);
  const fresh = { ...sound.species, revision: "fresh-revision" };
  sound.pendingReadback = true;
  sound.confirmReadback = () => {
    if (!sound.pendingReadback) return false;
    h.state.species = [fresh];
    sound.pendingReadback = false;
    return sound.onSynced(fresh, { acceptedRevision: fresh.revision, currentRevision: fresh.revision });
  };
  sound.onReadbackRequired();
  const retry = h.get(".new-species-shared-media").appended.find(node => node.textContent === "Artbestand erneut laden");
  await retry.emit("click");
  assert.equal(sound.disposed, false);
  assert.equal(h.get(".new-species-next-button").disabled, true);
  const readback = retry.emit("click");
  await settle(() => progress.length === 2);
  assert.deepEqual(progress, Array(2).fill({ id, sourceScope, stamp, action: "progress", revision: fresh.revision, step: 4 }));
  assert.equal(retry.disabled, true);
  assert.equal(sound.disposed, false);
  write.resolve({ id, sourceScope, stamp: nextStamp });
  await readback;
  assert.equal(sound.disposed, true);
  assert.equal(h.get(".new-species-next-button").disabled, false);
});

test("Eine neue Artfassung ohne Speicherquittung bleibt bei erneuter Prüfung für weitere Medienaktionen gesperrt", async () => {
  const sourceScope = "a".repeat(64), stamp = "b".repeat(64), id = "perdixperdix";
  let newRecord;
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix",
    beforeLoad() { if (newRecord) return [newRecord]; },
    fetchOverride(route) {
      if (route.endsWith("/availability")) return { available: true, source: "shared-project", sourceScope, creationJournalAvailable: true,
        resume: { id, name: "Rebhuhn", step: 4, state: "confirmed", revision: "bound-revision", abortRevision: "", stamp } };
    } });
  await h.open.emit("click");
  const sound = h.mediaMounts.at(-1);
  newRecord = { ...sound.species, revision: "unconfirmed-revision" };
  sound.onReadbackRequired({ unconfirmed: true });
  const retry = h.get(".new-species-shared-media").appended.find(node => node.textContent === "Artbestand erneut laden");
  await retry.emit("click");
  assert.equal(h.state.species[0], newRecord);
  assert.equal(sound.disposed, false);
  assert.equal(sound.locked, true);
  assert.equal(h.get(".new-species-next-button").disabled, true);
  assert.equal(h.calls.length, 1);
});

test("Die lokale Artanlage wechselt weiter über die Fortschrittsanzeige zu erreichten Schritten", async () => {
  const h = harness();
  const [data, portrait, map] = h.indicators;
  await h.open.emit("click"); await h.form.emit("submit");
  assert.equal(portrait.classList.contains("reachable"), true);
  await map.emit("click");
  assert.equal(h.steps[0].hidden, false);
  await portrait.emit("click");
  assert.equal(h.steps[1].hidden, false);
  await data.emit("click");
  assert.equal(h.steps[0].hidden, false);
  assert.deepEqual(h.calls.map(call => call.route), ["/api/species/new/availability", "/api/species/new/sessions", "/api/species/new/preview"]);
});

test("a changed shared draft offers only dismissal of the desktop reference", async () => {
  const sourceScope = "a".repeat(64), stamp = "b".repeat(64), id = "perdixperdix";
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", confirmOverride: () => true, fetchOverride(route) {
    if (route.endsWith("/availability")) return { available: true, source: "shared-project", sourceScope, creationJournalAvailable: true,
      resume: { id, state: "changed", stamp } };
    if (route.endsWith("/journal")) return { sourceScope, id, cleared: true };
  } });
  await h.open.emit("click");
  assert.equal(h.opened(), false);
  assert.equal(h.confirmations.at(-1).confirmLabel, "Hinweis entfernen");
  assert.deepEqual(h.calls.at(-1).body, { sourceScope, id, stamp, action: "dismiss" });
  assert.equal(h.calls.length, 2);
});

const namePreferencePreview = { ...artNameChoice, previousGermanName: "Feldhuhn", token: "name-review", unchanged: false, requiresConfirmation: true };
const namePreferenceRoute = "/api/taxonomy/name-preference";

test("eine explizite Namenswahl wird nach bestätigter gemeinsamer Anlage für diesen PC vorgemerkt und gespeichert", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", namePreference: artNameChoice,
    fetchOverride(route) {
      if (route === `${namePreferenceRoute}/preview`) return namePreferencePreview;
      if (route === `${namePreferenceRoute}/save`) return { saved: true, germanName: artNameChoice.germanName };
    } });
  await h.open.emit("click"); await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
  await settle(() => h.get(".new-species-next-button").textContent === "Weiter" && !h.close.disabled);
  assert.deepEqual(h.calls.slice(2), [
    { route: `${namePreferenceRoute}/preview`, body: artNameChoice },
    { route: "/api/shared-project/species/new/create", body: { token: "shared-draft" } },
    { route: `${namePreferenceRoute}/save`, body: { ...namePreferencePreview, confirmed: true } },
  ]);
  assert.match(h.confirmations[0].message, /Feldhuhn[\s\S]*Rebhuhn[\s\S]*dieses PCs und in Lightroom/);
  assert.match(h.get(".new-species-shared-name-message").textContent, /übernommen/);
  assert.equal(h.get(".new-species-shared-name-retry").hidden, true);
});

test("bei unveränderter oder nicht bestätigter Namenswahl startet kein lokaler Schreibauftrag", async () => {
  for (const { confirm, unchanged, createExpected } of [
    { confirm: true, unchanged: true, createExpected: true },
    { confirm: false, unchanged: false, createExpected: false },
  ]) {
    const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", confirm, namePreference: artNameChoice,
      fetchOverride: route => route === `${namePreferenceRoute}/preview`
        ? { ...namePreferencePreview, unchanged, requiresConfirmation: !unchanged } : undefined });
    await h.open.emit("click"); await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
    await settle(() => !h.close.disabled);
    assert.equal(h.calls.some(call => call.route.endsWith("/create")), createExpected);
    assert.ok(!h.calls.some(call => call.route === `${namePreferenceRoute}/save`));
  }
});

test("Serverstand nach unklarer Anlage lesen und die zuvor geprüfte Namenswahl anschließend gezielt wiederholen", async () => {
  let writes = 0;
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", failSharedCreate: true, namePreference: artNameChoice,
    fetchOverride(route) {
      if (route === `${namePreferenceRoute}/preview`) return namePreferencePreview;
      if (route === `${namePreferenceRoute}/save`) {
        if (writes++ === 0) throw new Error("Antwort zur Namenswahl verloren");
        return { saved: true, unchanged: true };
      }
    } });
  const next = h.get(".new-species-next-button"), retry = h.get(".new-species-shared-name-retry");
  await h.open.emit("click"); await h.form.emit("submit"); await next.emit("click");
  await settle(() => !h.close.disabled && next.textContent === "Serverstand prüfen");
  await h.close.emit("click"); await h.open.emit("click"); await next.emit("click");
  await settle(() => next.textContent === "Weiter" && !h.close.disabled);
  assert.equal(writes, 0, "Lesende Wiederaufnahme löst die Namenswahl noch nicht aus");
  assert.equal(retry.hidden, false);
  await retry.emit("click");
  assert.match(h.get(".new-species-shared-name-message").textContent, /Art ist gespeichert.*Namenswahl auf diesem PC ist offen/);
  assert.equal(retry.hidden, false);
  await retry.emit("click");
  assert.deepEqual(h.calls.filter(call => call.route === `${namePreferenceRoute}/save`).map(call => call.body),
    Array(2).fill({ ...namePreferencePreview, confirmed: true }));
  assert.equal(h.calls.filter(call => call.route.endsWith("/create")).length, 1);
  assert.equal(h.calls.filter(call => call.route.endsWith("/recover")).length, 1);
  assert.equal(retry.hidden, true);
});

test("Projektwechsel während der Namensbestätigung speichert weder Art noch lokale Namenswahl", async () => {
  const gate = deferred();
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", namePreference: artNameChoice, confirmOverride: () => gate.promise,
    fetchOverride: route => route === `${namePreferenceRoute}/preview` ? namePreferencePreview : undefined });
  await h.open.emit("click"); await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
  await settle(() => h.confirmations.length === 1);
  h.state.workspaceEpoch++;
  gate.resolve(true);
  await settle(() => !h.close.disabled);
  assert.ok(!h.calls.some(call => call.route.endsWith("/create") || call.route.endsWith("/save")));
});

test("nur eine bestätigte eigene gemeinsame Artanlage kann im Assistenten nach Vorschau abgebrochen werden", async () => {
  let approve = false;
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", confirmOverride: () => approve });
  const next = h.get(".new-species-next-button"), abort = h.get(".new-species-abort-button");
  await h.open.emit("click"); await h.form.emit("submit"); await next.emit("click");
  await settle(() => !abort.hidden && !abort.disabled);
  await h.close.emit("click"); await h.open.emit("click");
  assert.equal(abort.hidden, false);
  await abort.emit("click");
  assert.deepEqual(h.calls.at(-1), { route: "/api/shared-project/species/perdixperdix/lifecycle/preview",
    body: { sourceScope: "a".repeat(64), expectedRevision: "bound-revision", action: "abort-creation" } });
  assert.equal(h.opened(), true);
  assert.match(h.confirmations.at(-1).message, /wiederherstellbar/);
  assert.ok(!h.calls.some(call => call.route.endsWith("/lifecycle/apply")));
  approve = true;
  await abort.emit("click");
  assert.deepEqual(h.calls.at(-1), { route: "/api/shared-project/species/perdixperdix/lifecycle/apply", body: { token: "bound-abort" } });
  assert.equal(h.opened(), false);
  assert.equal(h.state.species.length, 0);
  assert.match(h.state.notice, /Gelöschte Arten/);
  await h.open.emit("click");
  assert.equal(abort.hidden, true);
});

test("gemeinsamer Anlageabbruch verwendet die exakt selbst gespeicherte Medienfassung", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", confirmOverride: () => false });
  const next = h.get(".new-species-next-button"), abort = h.get(".new-species-abort-button");
  await h.open.emit("click"); await h.form.emit("submit"); await next.emit("click");
  await settle(() => !abort.hidden && !abort.disabled);
  const [old] = h.state.species;
  h.state.species = [{ ...old, revision: "own-media" }];
  await abort.emit("click");
  assert.ok(!h.calls.some(call => call.route.endsWith("/lifecycle/preview")));
  h.mediaMounts.at(-1).onSynced(h.state.species[0], { acceptedRevision: "own-media", currentRevision: "own-media" });
  await abort.emit("click");
  assert.equal(h.calls.at(-1).body.expectedRevision, "own-media");
  h.state.species = [{ ...old, revision: "own-updated-media" }];
  h.mediaMounts.at(-1).onSynced(h.state.species[0], { acceptedRevision: "own-updated-media", currentRevision: "own-updated-media" });
  await abort.emit("click");
  assert.equal(h.calls.at(-1).body.expectedRevision, "own-updated-media");
  h.state.species = [{ ...old, revision: "other-change" }];
  h.mediaMounts.at(-1).onSynced(h.state.species[0], { acceptedRevision: "own-updated-media", currentRevision: "other-change" });
  await abort.emit("click");
  assert.equal(h.calls.filter(call => call.route.endsWith("/lifecycle/preview")).length, 2);
});

test("unbestätigter gemeinsamer Abbruch wird auch nach Wiederöffnen nicht erneut gesendet", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", fetchOverride(route) {
    if (route.endsWith("/lifecycle/apply")) throw new Error("Verbindung abgebrochen.");
  } });
  const next = h.get(".new-species-next-button"), abort = h.get(".new-species-abort-button");
  await h.open.emit("click"); await h.form.emit("submit"); await next.emit("click");
  await settle(() => !abort.hidden && !abort.disabled);
  await abort.emit("click");
  assert.match(h.get(".new-species-shared-abort-message").textContent, /Verbindung abgebrochen.*Serverstand/);
  assert.equal(abort.hidden, true);
  await h.close.emit("click"); await h.open.emit("click"); await abort.emit("click");
  assert.equal(abort.hidden, true);
  assert.equal(h.calls.filter(call => call.route.endsWith("/lifecycle/apply")).length, 1);
});

test("Artseitenvorbereitung ist nach der bestätigten gemeinsamen Anlage an genau diese Art gebunden", async () => {
  const opened = [];
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", openSpeciesPage(species) {
    assert.equal(h.opened(), false);
    opened.push(species);
  } });
  const page = h.get(".new-species-page-button");
  await h.open.emit("click"); await h.form.emit("submit");
  assert.equal(page.hidden, true);
  await h.get(".new-species-next-button").emit("click");
  await h.finishShared();
  await settle(() => !page.hidden && !page.disabled);
  h.state.selectedId = "eine-andere-art";
  await page.emit("click");
  assert.deepEqual(opened.map(species => species.id), ["perdixperdix"]);
  assert.equal(h.calls.filter(call => call.route.endsWith("/create")).length, 1);
  await page.emit("click");
  assert.equal(opened.length, 1);
});

test("Schließen im gemeinsamen Kartenschritt setzt dieselbe Anlage fort und blockiert die Navigation bei laufender Medienprüfung", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix" });
  const next = h.get(".new-species-next-button");
  await h.open.emit("click"); await h.form.emit("submit"); await next.emit("click");
  await settle(() => next.textContent === "Weiter" && !next.disabled);
  await next.emit("click");
  const map = h.mediaMounts.at(-1);
  assert.equal(map.modes[0], "map-file");
  map.onBusyChange(true);
  await next.emit("click"); await h.close.emit("click");
  assert.equal(h.opened(), true); assert.equal(h.mediaMounts.at(-1), map);
  map.onBusyChange(false);
  await h.close.emit("click"); await h.open.emit("click");
  assert.equal(h.opened(), true); assert.equal(h.mediaMounts.at(-1).modes[0], "map-file");
  assert.equal(h.mediaMounts.at(-1).species.id, map.species.id);
  assert.equal(h.calls.filter(call => call.route.endsWith("/create")).length, 1);
  await next.emit("click"); await next.emit("click");
  assert.equal(h.get(".new-species-save-button").hidden, false);
});

test("a changed project blocks the Artseitenvorbereitung handoff even with the button visible", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix",
    openSpeciesPage: () => assert.fail("Ein früherer Projektentwurf darf nicht geöffnet werden.") });
  await h.open.emit("click"); await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
  const page = h.get(".new-species-page-button");
  await h.finishShared();
  await settle(() => !page.hidden && !page.disabled);
  h.state.workspaceStatus.sourceScope = "b".repeat(64);
  await page.emit("click");
  assert.equal(h.opened(), true);
});

test("echter Formularleser erhält Eingaben unter inert und akzeptiert serverseitig normalisierte deutsche Namen", async () => {
  const gate = deferred(), h = harness({ workspace: "shared-project", realFormValues: { german: " Rebhuhn ", english: "Grey partridge", scientificName: "Perdix perdix",
    size: "30", sizeUnit: "cm", weight: "400", weightUnit: "g", lifeExpectancy: "5", lifeExpectancyUnit: "Jahre" },
    fetchOverride: async route => { if (route.endsWith("/preview")) await gate.promise; } });
  await h.open.emit("click"); const preview = h.form.emit("submit"); await settle(() => h.calls.length === 2);
  assert.equal(h.get(".new-species-fields").inert, true); assert.equal(h.form.elements.german.disabled, false);
  gate.resolve(); await preview;
  const input = h.calls.find(call => call.route.endsWith("/preview")).body.values;
  assert.equal(input.german, " Rebhuhn "); assert.equal(input.size, "30 cm"); assert.equal(input.weight, "400 g");
  assert.equal(h.get(".new-species-next-button").disabled, false);
  await h.get(".new-species-next-button").emit("click");
  await h.finishShared();
  await settle(() => !h.get(".new-species-save-button").hidden && !h.close.disabled);
  assert.equal(h.calls.filter(call => call.route.endsWith("/create")).length, 1);
});

test("Wiederöffnen einer unbestätigten Artanlage zeigt restaurierte getrennte Messwerte mit dem echten Feldcontroller", async () => {
  const h = harness({ workspace: "shared-project", failSharedCreate: true, realFormValues: { german: "Rebhuhn", english: "Grey partridge", scientificName: "Perdix perdix",
    size: "30", sizeUnit: "cm", sizeSexed: "on", sizeMale: "30", sizeMaleUnit: "cm", sizeFemale: "25", sizeFemaleUnit: "cm",
    weight: "400", weightUnit: "g", weightSexed: "on", weightMale: "400", weightMaleUnit: "g", weightFemale: "350", weightFemaleUnit: "g",
    lifeExpectancy: "5", lifeExpectancyUnit: "Jahre" } });
  await h.open.emit("click");
  for (const kind of ["size", "weight"]) {
    const toggle = h.form.elements[`${kind}Sexed`]; toggle.type = "checkbox"; toggle.checked = true; await toggle.emit("change");
    assert.equal(h.form.querySelector(`[data-sexed-fields="${kind}"]`).hidden, false);
  }
  await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
  await settle(() => !h.close.disabled && h.get(".new-species-next-button").textContent === "Serverstand prüfen");
  await h.close.emit("click"); await h.open.emit("click");
  for (const kind of ["size", "weight"]) {
    assert.equal(h.form.elements[`${kind}Sexed`].checked, true);
    assert.equal(h.form.querySelector(`[data-sexed-fields="${kind}"]`).hidden, false);
    assert.equal(h.form.querySelector(`[data-field="${kind}"]`).hidden, true);
  }
  assert.equal(h.form.elements.sizeFemale.value, "25"); assert.equal(h.form.elements.weightFemale.value, "350");
});

test("nicht verfügbare gemeinsame Artanlage öffnet kein lokales Ersatzformular", async () => {
  const h = harness({ workspace: "shared-project", sharedReady: false }); await h.open.emit("click");
  assert.equal(h.opened(), false); assert.equal(h.calls.length, 1);
  assert.match(h.confirmations[0].title, /Gemeinsame Artanlage/);
});

test("gemeinsame Neuanlage bleibt bei Lese-/Offlinemodus und fehlenden Rechten ohne Anfrage gesperrt", async () => {
  for (const status of [{ connection: "offline" }, { available: false }, { permissions: { canRead: true, canEdit: true, canCreate: false } },
    { permissions: { canRead: false, canEdit: false, canCreate: true } }]) {
    const h = harness({ workspace: "shared-project", sharedStatus: status }); await h.open.emit("click");
    assert.equal(h.opened(), false); assert.equal(h.calls.length, 0);
  }
  const reader = harness({ workspace: "shared-project" }); reader.state.editMode = false; await reader.open.emit("click");
  assert.equal(reader.calls.length, 0);
});

test("Projektwechsel während der gemeinsamen Verfügbarkeitsprüfung öffnet keinen veralteten Assistenten", async () => {
  const gate = deferred(), h = harness({ workspace: "shared-project", fetchOverride: async route => {
    if (route.endsWith("/availability")) await gate.promise;
  } });
  const opening = h.open.emit("click"); await settle(() => h.calls.length === 1);
  h.state.workspaceEpoch++; gate.resolve(); await opening;
  assert.equal(h.opened(), false); assert.equal(h.calls.length, 1); assert.match(h.confirmations[0].message, /geändert/);
});

test("geänderte Taxonomieauswahl während gemeinsamer Vorschau verwirft die alte Bestätigung", async () => {
  const selection = { scientificName: "Perdix perdix", taxonomyReference: "12345" }, gate = deferred();
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", referenceSelection: selection,
    fetchOverride: async route => { if (route.endsWith("/preview")) await gate.promise; } });
  await h.open.emit("click"); const preview = h.form.emit("submit"); await settle(() => h.calls.length === 2);
  selection.taxonomyReference = "67890"; gate.resolve(); await preview;
  assert.equal(h.get(".new-species-next-button").disabled, true);
  assert.match(h.get(".new-species-message").textContent, /erneut prüfen/);
  assert.ok(!h.calls.some(call => call.route.endsWith("/create")));
});

test("eine fremde gemeinsame Vorschau wird weder angezeigt noch als Anlegetoken angenommen", async () => {
  const h = harness({ workspace: "shared-project", fetchOverride: async route => route.endsWith("/preview")
    ? { source: "shared-project", sourceScope: "b".repeat(64), token: "foreign", species: { id: "foreign", germanName: "Rebhuhn" } } : undefined });
  await h.open.emit("click"); await h.form.emit("submit");
  assert.equal(h.get(".new-species-next-button").disabled, true); assert.equal(h.get(".new-species-message").type, "error");
});

test("unklare gemeinsame Speicherantwort sperrt neue Vorschauen und bietet ausdrücklich nur den Serververgleich", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", failSharedCreate: true });
  await h.open.emit("click"); await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
  await settle(() => !h.close.disabled && h.get(".new-species-next-button").textContent === "Serverstand prüfen");
  assert.equal(h.get(".new-species-fields").inert, true); assert.equal(h.get(".new-species-preview-button").hidden, true);
  const prior = h.calls.length; await h.form.emit("submit"); assert.equal(h.calls.length, prior);
  await h.get(".new-species-next-button").emit("click");
  await h.finishShared();
  await settle(() => h.get(".new-species-save-button").hidden === false && !h.close.disabled);
  const repeated = h.calls.filter(call => /\/(create|recover)$/.test(call.route)); assert.equal(repeated.length, 2);
  assert.deepEqual(repeated.map(call => call.body), [{ token: "shared-draft" }, { token: "shared-draft" }]);
  assert.equal(repeated[0].route, "/api/shared-project/species/new/create");
  assert.equal(repeated[1].route, "/api/shared-project/species/new/recover");
  assert.equal(h.calls.filter(call => call.route === "/api/shared-project/refresh").length, 1);
  assert.match(h.get(".new-species-message").textContent, /keine zweite Anlage gesendet/);
});

test("nicht eindeutig bestätigte gemeinsame Speicherantwort bleibt offen und wird nicht als Erfolg angezeigt", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", malformedSharedCreate: true });
  await h.open.emit("click"); await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
  await settle(() => !h.close.disabled && h.get(".new-species-message").type === "error");
  assert.equal(h.get(".new-species-save-button").hidden, true); assert.equal(h.state.selectedId, undefined);
  await h.close.emit("click"); assert.match(h.state.notice, /Serverprüfung wieder geöffnet/);
  assert.ok(!h.calls.some(call => call.route.includes("/discard")));
});

test("Schließen einer unbestätigten gemeinsamen Artanlage erhält deren einzigen lesenden Prüfweg", async () => {
  const h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", failSharedCreate: true });
  await h.open.emit("click"); await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
  await settle(() => !h.close.disabled && h.get(".new-species-next-button").textContent === "Serverstand prüfen");
  await h.close.emit("click"); const before = h.calls.length; assert.equal(h.opened(), false);
  await h.open.emit("click"); assert.equal(h.opened(), true); assert.equal(h.calls.length, before);
  assert.equal(h.get(".new-species-next-button").textContent, "Serverstand prüfen");
  assert.equal(h.get(".new-species-fields").inert, true);
  await h.get(".new-species-next-button").emit("click");
  await h.finishShared();
  await settle(() => !h.get(".new-species-save-button").hidden && !h.close.disabled);
  assert.equal(h.calls.filter(call => call.route.endsWith("/create")).length, 1);
  assert.equal(h.calls.filter(call => call.route.endsWith("/preview")).length, 1);
  assert.equal(h.calls.filter(call => call.route.endsWith("/recover")).length, 1);
  assert.equal(h.state.notice, "");
});

test("Doppelklick während gemeinsamer Speicherung sendet nur eine Anfrage und kann den Dialog nicht schließen", async () => {
  const gate = deferred(), h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", fetchOverride: async route => {
    if (route.endsWith("/create")) await gate.promise;
  } });
  await h.open.emit("click"); await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
  await settle(() => h.calls.some(call => call.route.endsWith("/create")));
  await h.get(".new-species-next-button").emit("click"); await h.close.emit("click");
  assert.equal(h.opened(), true); assert.equal(h.calls.filter(call => call.route.endsWith("/create")).length, 1);
  gate.resolve(); await h.finishShared(); await settle(() => h.get(".new-species-save-button").hidden === false && !h.close.disabled);
});

test("Personenwechsel während einer gemeinsamen Speicherantwort bestätigt nicht den nun sichtbaren Bestand", async () => {
  const gate = deferred(), h = harness({ workspace: "shared-project", scientificName: "Perdix perdix", fetchOverride: async route => {
    if (route.endsWith("/create")) await gate.promise;
  } });
  await h.open.emit("click"); await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
  await settle(() => h.calls.some(call => call.route.endsWith("/create")));
  h.state.workspaceEpoch++; gate.resolve(); await settle(() => !h.close.disabled);
  assert.equal(h.state.selectedId, undefined); assert.equal(h.get(".new-species-message").type, "error");
  assert.equal(h.get(".new-species-next-button").disabled, true);
});

test("Bestandswechsel während lokaler Öffnungsprüfung startet weder lokales Formular noch gespeicherte Folgeaufträge", async () => {
  const gate = deferred(), h = harness({ fetchOverride: async route => { if (route.endsWith("/availability")) await gate.promise; } });
  const opening = h.open.emit("click"); await settle(() => h.calls.length === 1);
  h.state.workspace = "shared-project"; h.state.workspaceEpoch++; gate.resolve(); await opening;
  assert.equal(h.opened(), false); assert.deepEqual(h.calls.map(call => call.route), ["/api/species/new/availability"]);
});

test("ein nachträglicher Bestandswechsel kann die geöffnete lokale Vorschau nicht zum lokalen Speichern verleiten", async () => {
  const h = harness(); await h.open.emit("click"); await h.form.emit("submit"); const before = h.calls.length;
  h.state.workspace = "shared-project"; await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
  assert.equal(h.calls.length, before); assert.match(h.get(".new-species-message").textContent, /Artbestand wurde gewechselt/);
});

test("Neue-Art-Vorschau bindet nur die weiterhin ausgewählte Master-ID; manuelle Namensänderung entfernt die Bindung", async () => {
  const id = `mtx_${"1".repeat(32)}`;
  for (const [scientificName, referenceSelection, expected, expectedReference] of [
    ["Perdix perdix", { scientificName: "Perdix perdix", masterTaxonId: id, taxonomyReference: id }, id, id],
    ["Perdix altera", { scientificName: "Perdix perdix", masterTaxonId: id, taxonomyReference: id }, "", ""],
    ["Perdix perdix", { scientificName: "Perdix perdix", taxonomyReference: "12345" }, "", "12345"],
    ["Perdix perdix", { scientificName: "Perdix perdix", taxonomyReference: `stx_${"1".repeat(24)}` }, "", `stx_${"1".repeat(24)}`],
    ["Perdix perdix", null, "", ""],
  ]) {
    const h = harness({ scientificName, referenceSelection });
    await h.open.emit("click"); await h.form.emit("submit");
    assert.equal(h.calls.find(call => call.route === "/api/species/new/preview").body.masterTaxonId, expected);
    assert.equal(h.calls.find(call => call.route === "/api/species/new/preview").body.taxonomyReference, expectedReference);
  }
});

test("Neue Art ohne automatische Karte und Sound erreicht beide Schritte vor der Übertragung", async () => {
  const h = harness({ noReviewAssets: true }); await h.start();
  assert.equal(h.calls.find((c) => c.route === "/api/pipeline/start").body.guidedSpeciesCreation, true);
  assert.match(h.map.innerHTML, /type="file"/);
  assert.equal(h.calls.some((c) => c.route === "/api/pipeline/assets/review"), false);
  await h.upload([{ name: "map.jpg", size: 1234 }]); await h.mapAction("save");
  assert.equal(h.sound.hidden, false);
  assert.match(h.sound.innerHTML, /Sound-Schritt abschließen/);
  assert.equal(h.close.disabled, false);
  await h.finishSound();
  await settle(() => /erfolgreich angelegt/.test(h.get(".new-species-finish-message").textContent));
  assert.deepEqual(h.calls.find((c) => c.route === "/api/pipeline/assets/review").body, { runId: "run", choices: [] });
  assert.equal(h.calls.filter((c) => c.route.endsWith("/new/save")).length, 1);
});

test("Neue Art prüft die aktuelle Sperre vor Öffnung und erhält die Formulareingaben", async () => {
  let initialized = 0;
  const h = harness({ availability: { available: false, reason: "update-failed",
    message: "Das Datenbank-Update ist fehlgeschlagen. Der gespeicherte Auftrag ist noch offen." },
  initializeReference: () => { initialized += 1; } });
  h.form.elements.german.value = "Wendehals";
  await h.open.emit("click");
  assert.equal(h.opened(), false);
  assert.equal(h.form.elements.german.value, "Wendehals");
  assert.equal(initialized, 0);
  assert.deepEqual(h.calls.map((call) => call.route), ["/api/species/new/availability"]);
  assert.match(h.confirmations[0].message, /fehlgeschlagen/);
  assert.equal(h.open.disabled, false);
});

test("Neue Art bleibt bei fehlgeschlagener Verfügbarkeitsprüfung geschlossen", async () => {
  const h = harness({ failAvailability: true });
  await h.open.emit("click");
  assert.equal(h.opened(), false);
  assert.match(h.confirmations[0].message, /Prüfung nicht erreichbar/);
  assert.equal(h.open.disabled, false);
});

function createFocusDocument() {
  const body = {}, documentElement = {};
  return { body, documentElement, activeElement: body };
}

for (const failAvailability of [false, true]) {
  for (const closeReason of ["confirm", "escape"]) {
    test(`Neue Art: ${failAvailability ? "Lesefehler" : "Sperrhinweis"} gibt Fokus nach ${closeReason} an eigenen Auslöser zurück`, async () => {
      const documentRef = createFocusDocument();
      let h;
      h = harness({ focusDocument: documentRef, failAvailability, availability: { available: false },
        confirmOverride: () => {
          assert.equal(h.open.disabled, true);
          assert.equal(documentRef.activeElement, documentRef.body, "Deaktivierung hat den ursprünglichen Fokus verloren");
          // The real confirmation resolves after its native dialog has closed.
          documentRef.activeElement = closeReason === "confirm" ? documentRef.body : documentRef.documentElement;
          return closeReason === "confirm";
        } });
      documentRef.activeElement = h.open;
      await h.open.emit("click");
      assert.equal(h.open.disabled, false);
      assert.equal(documentRef.activeElement, h.open);
      assert.equal(h.opened(), false);
      assert.deepEqual(h.calls.map(({ route }) => route), ["/api/species/new/availability"]);
    });
  }
}

test("Neue Art: erfolgreiche Prüfung erhält den nativen Rückkehrpunkt und fokussiert das Formular", async () => {
  const documentRef = createFocusDocument();
  const h = harness({ focusDocument: documentRef });
  documentRef.activeElement = h.open;
  await h.open.emit("click");
  assert.equal(h.dialogReturnFocus(), h.open, "showModal benötigt den reaktivierten Auslöser als Rückkehrpunkt");
  assert.equal(documentRef.activeElement, h.form.elements.german);
  assert.equal(h.opened(), true);
  await h.close.emit("click");
  assert.equal(documentRef.activeElement, h.open, "der eigene Native-Close-Rückkehrpunkt bleibt nutzbar");
});

for (const mode of ["other-focus", "foreign-origin", "disconnected", "stale-generation"]) {
  test(`Neue Art: Verfügbarkeitsabschluss übernimmt keinen Fokus bei ${mode}`, async () => {
    const documentRef = createFocusDocument();
    const other = new Element(); other.ownerDocument = documentRef;
    let h;
    h = harness({ focusDocument: documentRef, availability: { available: false },
      confirmOverride: () => {
        documentRef.activeElement = documentRef.body;
        if (mode === "other-focus") other.focus();
        if (mode === "disconnected") h.open.isConnected = false;
        if (mode === "stale-generation") h.dialogOptions().beforeClose();
        return false;
      } });
    documentRef.activeElement = mode === "foreign-origin" ? other : h.open;
    await h.open.emit("click");
    assert.equal(h.open.disabled, false);
    assert.equal(documentRef.activeElement, mode === "other-focus" ? other : documentRef.body);
    assert.equal(h.open.focused, undefined);
    assert.equal(h.opened(), false);
  });
}

const savedCreation = { id: "saved-creation", slug: "perdixperdix", germanName: "Gespeichertes Rebhuhn", canAbort: true };
const resumeStatus = { status: "awaiting-review", guidedSpeciesCreation: true, runId: "saved-run",
  targets: [{ slug: "perdixperdix", germanName: "Gespeichertes Rebhuhn" }], reviewAssets: [] };

test("Fortsetzen-Statusaktion öffnet denselben gespeicherten Auftrag ohne neue Art oder Pipeline", async () => {
  const pending = { ...resumeStatus, creationId: savedCreation.id,
    reviewAssets: [{ safeName: "Rebhuhn", germanName: "Rebhuhn", type: "sound", url: "/sound.mp3" }] };
  const h = harness({ fetchOverride: (route) => route.endsWith("/new/sessions")
    ? { sessions: [savedCreation] } : route === "/api/pipeline/status" ? pending : undefined });
  h.state.pipelineStatusSnapshot = pending;
  assert.equal(typeof h.state.resumeNewSpeciesCreation, "function");
  await h.state.resumeNewSpeciesCreation();
  assert.equal(h.opened(), true);
  assert.equal(h.get(".new-species-abort-button").hidden, false);
  assert.equal(h.steps[0].hidden, true);
  assert.equal(h.calls.some((c) => /\/new\/save$|\/pipeline\/start$/.test(c.route)), false);
  const calls = h.calls.length;
  await h.state.resumeNewSpeciesCreation();
  assert.equal(h.calls.length, calls, "offener Assistent wird nicht zurückgesetzt oder doppelt gelesen");
});

test("Fortsetzen verwechselt eine gespeicherte Artanlage nicht mit einer anderen verfügbaren Sitzung", async () => {
  const pending = { ...resumeStatus, creationId: "different-creation" };
  const h = harness({ fetchOverride: (route) => route.endsWith("/new/sessions") ? { sessions: [savedCreation] } : undefined });
  h.state.pipelineStatusSnapshot = pending;
  assert.equal(typeof h.state.resumeNewSpeciesCreation, "function");
  await h.state.resumeNewSpeciesCreation();
  assert.equal(h.opened(), false);
  assert.match(h.confirmations.at(-1).title, /nicht fortgesetzt/);
  assert.equal(h.calls.some((c) => /\/new\/save$|\/pipeline\/start$|\/new\/abort$/.test(c.route)), false);
});

test("Fortsetzen prüft Verfügbarkeit erneut und startet bei Sperre oder unpassendem Status nichts", async () => {
  const h = harness({ availability: { available: false, message: "Datenbankauftrag offen" } });
  assert.equal(typeof h.state.resumeNewSpeciesCreation, "function");
  await h.state.resumeNewSpeciesCreation();
  assert.equal(h.calls.length, 0);
  h.state.pipelineStatusSnapshot = { ...resumeStatus, creationId: savedCreation.id };
  await h.state.resumeNewSpeciesCreation();
  assert.equal(h.opened(), false);
  assert.match(h.confirmations.at(-1).message, /Datenbankauftrag offen/);
  assert.deepEqual(h.calls.map((c) => c.route), ["/api/species/new/availability"]);
});

test("Fortsetzen übernimmt nach der Sitzungsprüfung keinen zwischenzeitlich gewechselten Auftrag", async () => {
  for (const change of [{ creationId: "foreign-creation" }, { runId: "foreign-run" },
    { targets: [{ slug: "foreignspecies", germanName: "Andere Art" }] }]) {
    const pending = { ...resumeStatus, creationId: savedCreation.id };
    const h = harness({ fetchOverride: (route) => route.endsWith("/new/sessions")
      ? { sessions: [savedCreation] } : route === "/api/pipeline/status" ? { ...pending, ...change } : undefined });
    h.state.pipelineStatusSnapshot = pending;
    await h.state.resumeNewSpeciesCreation();
    assert.match(h.get(".new-species-finish-message").textContent, /Auftrag.*geändert/);
    assert.equal(h.loadStatuses.length, 0, "keine Daten eines gewechselten Auftrags einblenden");
    assert.equal(h.map.hidden, true);
    assert.equal(h.sound.hidden, true);
    assert.equal(h.calls.some((c) => /\/new\/save$|\/pipeline\/start$|\/new\/abort$/.test(c.route)), false);
  }
});

for (const mode of ["replace", "in-place"]) {
  for (const field of ["creationId", "runId", "slug"]) {
    test(`Fortsetzen bindet ${field} vor Verfügbarkeit auch bei ${mode}-Statusänderung`, async () => {
      const availability = deferred();
      const pending = { ...resumeStatus, creationId: savedCreation.id,
        targets: resumeStatus.targets.map((target) => ({ ...target })) };
      let h;
      h = harness({ fetchOverride: (route) => route === "/api/species/new/availability"
        ? availability.promise : route.endsWith("/new/sessions") ? { sessions: [savedCreation] }
          : route === "/api/pipeline/status" ? h.state.pipelineStatusSnapshot : undefined });
      h.state.pipelineStatusSnapshot = pending;
      h.form.elements.german.value = "Ungespeicherte Eingabe erhalten";
      let resets = 0;
      h.form.reset = () => { resets += 1; h.form.elements.german.value = ""; };
      const opening = h.state.resumeNewSpeciesCreation();
      await settle(() => h.calls.some((call) => call.route === "/api/species/new/availability"));
      const changed = mode === "replace"
        ? { ...pending, targets: pending.targets.map((target) => ({ ...target })) } : pending;
      if (field === "slug") changed.targets[0].slug = "andererauftrag";
      else changed[field] = `anderer-${field}`;
      h.state.pipelineStatusSnapshot = changed;
      availability.resolve({ available: true });
      await opening;
      try {
        assert.deepEqual(h.calls.map((call) => call.route), ["/api/species/new/availability"],
          "gewechselten Auftrag vor Sitzungslesen oder weiterer Aktion abweisen");
        assert.equal(resets, 0, "Formular vor der Identitätsprüfung nicht zurücksetzen");
        assert.equal(h.form.elements.german.value, "Ungespeicherte Eingabe erhalten");
        assert.equal(h.opened(), false);
        assert.equal(h.loadStatuses.length, 0);
        assert.match(h.confirmations.at(-1)?.message || "", /geändert|nicht.*fortsetzbar|Status.*prüfen/i);
      } finally { if (h.opened()) await h.close.emit("click"); }
    });
  }
}

async function advanceReopenedForm(h) {
  await h.open.emit("click");
  h.form.elements.german.value = "Neue eigene Eingabe";
  await h.form.emit("submit");
  await h.get(".new-species-next-button").emit("click");
  assert.equal(h.steps[1].hidden, false);
}

function assertReopenedFormUnchanged(h, message) {
  assert.equal(h.opened(), true);
  assert.equal(h.steps[1].hidden, false);
  assert.equal(h.steps[2].hidden, true);
  assert.equal(h.steps[3].hidden, true);
  assert.equal(h.form.elements.german.value, "Neue eigene Eingabe");
  assert.equal(h.get(".new-species-message").textContent, message);
  assert.equal(h.get(".new-species-finish-message").textContent, "");
  assert.equal(h.get(".new-species-abort-button").hidden, true);
  assert.equal(h.map.hidden, true);
  assert.equal(h.close.disabled, false);
  assert.equal(h.state.holdNewSpeciesBackground, true);
}

test("Neue Art: verspäteter gespeicherter Auftrag verändert nach Schließen nicht das neu bediente Formular", async () => {
  const sessions = deferred(); let reads = 0;
  const h = harness({ fetchOverride: async (route) => route.endsWith("/new/sessions") && ++reads === 1 ? sessions.promise : undefined });
  const firstOpen = h.open.emit("click"); await settle(() => reads === 1);
  assert.equal(h.close.disabled, false);
  await h.close.emit("click"); await advanceReopenedForm(h);
  const message = h.get(".new-species-message").textContent;
  sessions.resolve({ sessions: [savedCreation] }); await firstOpen;
  assertReopenedFormUnchanged(h, message);
  await h.close.emit("click");
});

test("Neue Art: verspäteter Sessions-Fehler überschreibt keine Meldung des neu geöffneten Formulars", async () => {
  const sessions = deferred(); let reads = 0;
  const h = harness({ fetchOverride: async (route) => route.endsWith("/new/sessions") && ++reads === 1 ? sessions.promise : undefined });
  const firstOpen = h.open.emit("click"); await settle(() => reads === 1);
  await h.close.emit("click"); await advanceReopenedForm(h);
  const message = h.get(".new-species-message").textContent;
  sessions.reject(new Error("Alter Sessions-Fehler")); await firstOpen;
  assertReopenedFormUnchanged(h, message);
  await h.close.emit("click");
});

test("Neue Art: leere Antwort nach Schließen startet weder Referenzprüfung noch Fokus", async () => {
  const sessions = deferred(); let initialized = 0;
  const h = harness({ initializeReference: () => { initialized += 1; },
    fetchOverride: (route) => route.endsWith("/new/sessions") ? sessions.promise : undefined });
  const opening = h.open.emit("click"); await settle(() => h.calls.some(call => call.route.endsWith("/new/sessions")));
  await h.close.emit("click");
  const message = h.get(".new-species-message").textContent;
  sessions.resolve({ sessions: [] }); await opening;
  assert.equal(h.opened(), false);
  assert.equal(initialized, 0);
  assert.equal(h.form.elements.german.focused, undefined);
  assert.equal(h.get(".new-species-message").textContent, message);
  assert.equal(h.state.holdNewSpeciesBackground, false);
});

test("Neue Art: alter Auftrag mit vorgemerkt gewünschtem Abbruch wird nach Schließen nicht abgebrochen", async () => {
  const sessions = deferred();
  const h = harness({ fetchOverride: (route) => route.endsWith("/new/sessions") ? sessions.promise : undefined });
  const opening = h.open.emit("click"); await settle(() => h.calls.some(call => call.route.endsWith("/new/sessions")));
  await h.close.emit("click"); sessions.resolve({ sessions: [{ ...savedCreation, abortRequested: true }] }); await opening;
  assert.equal(h.opened(), false);
  assert.equal(h.calls.some(call => call.route.endsWith("/new/abort")), false);
});

for (const failure of [false, true]) {
  test(`Neue Art: alter Wiederaufnahmestatus ${failure ? "mit Fehler" : "mit Erfolg"} ersetzt kein neues Formular`, async () => {
    const status = deferred(); let reads = 0;
    const h = harness({ fetchOverride: (route) => route === "/api/pipeline/status"
      ? ++reads === 1 ? status.promise : { status: "idle" } : undefined });
    h.state.pipelineStatusSnapshot = resumeStatus;
    const opening = h.open.emit("click"); await settle(() => reads === 1);
    assert.equal(h.close.disabled, false);
    await h.close.emit("click"); await advanceReopenedForm(h);
    const message = h.get(".new-species-message").textContent;
    if (failure) status.reject(new Error("Alter Status-Fehler"));
    else status.resolve(resumeStatus);
    await opening;
    assertReopenedFormUnchanged(h, message);
    assert.equal(h.loadStatuses.length, 0);
    await h.close.emit("click");
  });
}

for (const loadNumber of [1, 2]) {
  for (const failure of [false, true]) {
    test(`Neue Art: verspätetes ${loadNumber}. Datenladen bei Wiederaufnahme ${failure ? "mit Fehler" : "mit Erfolg"} erhält neues Formular`, async () => {
      const loading = deferred(); let statuses = 0;
      const h = harness({ fetchOverride: (route) => route === "/api/pipeline/status"
        ? ++statuses === 1 ? resumeStatus : { status: "idle" } : undefined,
      beforeLoad: (number) => number === loadNumber ? loading.promise : undefined });
      h.state.pipelineStatusSnapshot = resumeStatus;
      const opening = h.open.emit("click"); await settle(() => h.loadStatuses.length === loadNumber);
      assert.equal(h.close.disabled, false);
      await h.close.emit("click"); await advanceReopenedForm(h);
      const message = h.get(".new-species-message").textContent;
      if (failure) loading.reject(new Error("Alter Datenladefehler"));
      else loading.resolve();
      await opening;
      assertReopenedFormUnchanged(h, message);
      assert.equal(h.loadStatuses.length, loadNumber);
      await h.close.emit("click");
    });
  }
}

test("Neue Art: ununterbrochene Wiederaufnahme lädt Auftrag und Kartenprüfung weiterhin vollständig", async () => {
  const h = harness({ fetchOverride: (route) => route.endsWith("/new/sessions") ? { sessions: [savedCreation] }
    : route === "/api/pipeline/status" ? resumeStatus : undefined });
  h.state.pipelineStatusSnapshot = resumeStatus;
  await h.open.emit("click");
  assert.equal(h.opened(), true);
  assert.equal(h.steps[2].hidden, false);
  assert.equal(h.map.hidden, false);
  assert.match(h.map.innerHTML, /Gespeicherte Karte einfügen/);
  assert.equal(h.get(".new-species-abort-button").hidden, false);
  assert.equal(h.loadStatuses.length, 2);
  assert.equal(h.close.disabled, false);
  await h.close.emit("click");
});

test("Wiederaufnahme zeigt gespeicherte Artdaten und Portrait trotz zwischenzeitlicher anderer Namenseingabe", async () => {
  const pending = { ...resumeStatus, creationId: savedCreation.id };
  const fields = Object.fromEntries(["german", "english", "scientificName", "size", "sizeUnit", "sizeSexed", "sizeMale", "sizeMaleUnit",
    "sizeFemale", "sizeFemaleUnit", "weight", "weightUnit", "weightSexed", "lifeExpectancy", "lifeExpectancyUnit"].map(key => [key, ""]));
  const portrait = { exists: true, url: "/assets/Rebhuhn/portrait.webp", bytes: 12345, metadata: { prompt: "Gespeicherter Portraitprompt" } };
  const h = harness({ realFormValues: fields, savedSpecies: { englishName: "Grey Partridge", scientificName: "Perdix perdix", safeName: "Rebhuhn",
    manual: { size: "Männchen: ca. 30-33 cm; Weibchen: ca. 28-31 cm", weight: "ca. 350 g", lifeExpectancy: "ca. 1 Jahr" },
    assets: { map: { exists: false }, sound: { exists: true }, portrait } },
  fetchOverride: route => route.endsWith("/new/sessions") ? { sessions: [savedCreation] }
    : route === "/api/pipeline/status" ? pending : undefined });
  h.form.elements.german.value = "Anderer Name";
  h.form.elements.scientificName.value = "Anderes Taxon";
  h.state.pipelineStatusSnapshot = pending;
  await h.state.resumeNewSpeciesCreation();
  assert.equal(h.form.elements.german.value, "Rebhuhn");
  assert.equal(h.form.elements.english.value, "Grey Partridge");
  assert.equal(h.form.elements.scientificName.value, "Perdix perdix");
  assert.equal(h.form.elements.sizeSexed.checked, true);
  assert.equal(h.form.elements.sizeMale.value, "30-33");
  assert.equal(h.form.elements.sizeFemale.value, "28-31");
  assert.equal(h.form.elements.weight.value, "350");
  assert.equal(h.form.elements.weightUnit.value, "g");
  assert.equal(h.form.elements.lifeExpectancy.value, "1");
  assert.equal(h.form.elements.lifeExpectancyUnit.value, "Jahre");
  assert.equal(h.get(".new-species-fields").inert, true);
  assert.equal(h.get(".new-species-portrait-preview").hidden, false);
  assert.equal(h.get(".new-species-portrait-preview-image").src, portrait.url);
  assert.match(h.get(".new-species-portrait-message").textContent, /gespeichert/);
  await h.indicators[0].emit("click");
  assert.equal(h.steps[0].hidden, false);
  assert.equal(h.get(".new-species-preview-button").hidden, true);
  const before = h.calls.length;
  await h.form.emit("submit");
  assert.equal(h.calls.length, before, "Wiederaufnahme darf keine zweite Artprüfung oder Anlage absenden");
  await h.get(".new-species-next-button").emit("click");
  assert.equal(h.steps[1].hidden, false);
  assert.match(h.get(".new-species-final-portrait-state").textContent, /Gespeichertes Artportrait/);
  await h.get(".new-species-portrait-skip-button").emit("click");
  assert.equal(h.get(".new-species-portrait-preview").hidden, false);
  await h.get(".new-species-next-button").emit("click");
  assert.equal(h.steps[2].hidden, false);
  assert.equal(h.calls.length, before, "Navigation einer gespeicherten Anlage bleibt rein lokal");
  assert.equal(h.get(".new-species-portrait-preview-image").src, portrait.url);
  await h.close.emit("click");
});

test("Neue Art: doppelte Öffnung während Verfügbarkeitsprüfung erzeugt nur einen Vorgang", async () => {
  const availability = deferred();
  const h = harness({ fetchOverride: (route) => route.endsWith("/new/availability") ? availability.promise : undefined });
  const opening = h.open.emit("click");
  await settle(() => h.calls.some(call => call.route.endsWith("/new/availability")));
  await h.open.emit("click");
  availability.resolve({ available: true }); await opening;
  assert.equal(h.calls.filter(call => call.route.endsWith("/new/availability")).length, 1);
  assert.equal(h.calls.filter(call => call.route.endsWith("/new/sessions")).length, 1);
  assert.equal(h.opened(), true);
  assert.equal(h.open.disabled, false);
  await h.close.emit("click");
});

test("Neue Art: weiterer Öffnungsaufruf entwertet noch ausstehende Sessions-Antwort des ersten Aufrufs", async () => {
  const sessions = deferred(); let reads = 0;
  const h = harness({ fetchOverride: (route) => route.endsWith("/new/sessions") && ++reads === 1 ? sessions.promise : undefined });
  const firstOpen = h.open.emit("click"); await settle(() => reads === 1);
  await advanceReopenedForm(h);
  const message = h.get(".new-species-message").textContent;
  sessions.resolve({ sessions: [savedCreation] }); await firstOpen;
  assert.equal(h.calls.filter(call => call.route.endsWith("/new/sessions")).length, 2);
  assertReopenedFormUnchanged(h, message);
  await h.close.emit("click");
});

test("Leere Art-Medienprüfung bleibt nach Schließen wieder aufnehmbar, ohne erneute Artanlage", async () => {
  const h = harness({ noReviewAssets: true, persistReview: true }); await h.start();
  await h.upload([{ name: "map.jpg", size: 1234 }]); await h.mapAction("save");
  await h.close.emit("click"); assert.equal(h.opened(), false);
  await h.open.emit("click");
  assert.equal(h.opened(), true);
  assert.equal(h.sound.hidden, false);
  assert.match(h.sound.innerHTML, /Sound-Schritt abschließen/);
  await h.finishSound();
  await settle(() => !h.get(".new-species-save-button").hidden);
  assert.equal(h.calls.filter((c) => c.route.endsWith("/new/save")).length, 1);
});

test("Eigene Artanlage abbrechen ist getrennt von Schließen und wartet ohne zweiten Klick sicher", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness({ ownedCreation: true, noReviewAssets: true, persistReview: true, pendingAborts: 1 });
  await h.start();
  const abort = h.get(".new-species-abort-button");
  assert.equal(abort.hidden, false);
  assert.equal(h.close.textContent, "Fenster schließen");
  await abort.emit("click");
  assert.equal(h.opened(), true);
  assert.equal(abort.disabled, true);
  assert.equal(h.close.disabled, true);
  assert.match(h.get(".new-species-finish-message").textContent, /automatisch zurückgenommen/);
  t.mock.timers.tick(1000);
  await settle(() => !h.opened());
  assert.deepEqual(h.calls.filter((call) => call.route === "/api/species/new/abort").map((call) => call.body),
    [{ creationId: "own-creation" }, { creationId: "own-creation" }]);
  assert.equal(h.calls.filter((call) => call.route === "/api/species/new/save").length, 1);
  assert.equal(h.state.species.length, 0);
  assert.match(h.state.notice, /keine Übertragung erforderlich/);
  t.mock.timers.reset();
});

test("Schließen hält eigenen Auftrag wiederaufnehmbar; Abbruch-Rückfrage lässt Anlage bestehen", async () => {
  const h = harness({ ownedCreation: true, noReviewAssets: true, persistReview: true, confirm: false });
  await h.start();
  await h.get(".new-species-abort-button").emit("click");
  assert.equal(h.calls.some((call) => call.route === "/api/species/new/abort"), false);
  await h.close.emit("click"); await h.open.emit("click");
  assert.equal(h.opened(), true);
  assert.equal(h.get(".new-species-abort-button").hidden, false);
  assert.equal(h.calls.filter((call) => call.route === "/api/species/new/save").length, 1);
  await h.close.emit("click");
});

test("Nach erfolgreicher Veröffentlichung öffnet Neue Art wieder das Formular für die nächste Anlage", async () => {
  const h = harness({ ownedCreation: true, finalPublished: true }); await h.start();
  await h.mapAction("skip"); await h.soundAction();
  await settle(() => !h.get(".new-species-save-button").hidden);
  assert.equal(h.get(".new-species-abort-button").hidden, true);
  await h.get(".new-species-save-button").emit("click");
  await h.open.emit("click");
  assert.equal(h.steps[0].hidden, false);
  assert.equal(h.get(".new-species-abort-button").hidden, true);
  assert.equal(h.get(".new-species-next-button").disabled, true);
  await h.form.emit("submit"); await h.get(".new-species-next-button").emit("click");
  await h.get(".new-species-portrait-skip-button").emit("click"); await h.get(".new-species-next-button").emit("click");
  await settle(() => h.calls.filter((call) => call.route.endsWith("/new/save")).length === 2 && !h.close.disabled);
  assert.equal(h.calls.filter((call) => call.route.endsWith("/new/save")).length, 2);
  await h.close.emit("click");
});

test("Auch ohne aktuelle Soundaufnahme ist die bestätigte Wiederholung im Assistenten erreichbar", async () => {
  for (const confirm of [true, false]) {
    const h = harness({ noReviewAssets: true, confirm }); await h.start(); await h.mapAction("skip");
    await h.get(".new-species-reset-sounds-button").emit("click");
    const request = h.calls.find((c) => c.route === "/api/pipeline/assets/review");
    assert.equal(Boolean(request), confirm);
    if (confirm) assert.deepEqual(request.body, { runId: "run", choices: [], retrySoundSearch: true, confirmed: true });
    assert.equal(h.calls.some((c) => c.route.includes("/rejections-")), false);
    assert.equal(h.calls.filter((c) => c.route.endsWith("/new/save")).length, 1);
  }
});

test("Neue Art: Datei und Drop nutzen lokale Bytes, Quellenlink ist vorbelegt; Abschluss bleibt bedienbar", async () => {
  for (const drop of [false, true]) {
    const h = harness(); await h.start();
    assert.match(h.map.innerHTML, /type="file"/);
    assert.equal(h.map.querySelector(".new-species-map-source-input").value, mapUrl);
    await h.upload([{ name: "T1A154496308.jpg", size: 1234 }], drop);
    const preview = h.calls.find((c) => c.route.endsWith("/assets/map/preview"));
    assert.equal(preview.body.imageBase64, "local-image-bytes");
    assert.equal(preview.body.pipelineRunId, "run");
    assert.equal(preview.body.source, mapUrl);
    assert.equal(h.calls.some((c) => c.route.endsWith("/assets/map/save")), false);
    await h.mapAction("save");
    await settle(() => !h.sound.hidden);
    await h.soundAction();
    await settle(() => /erfolgreich angelegt/.test(h.get(".new-species-finish-message").textContent));
    assert.equal(h.close.disabled, false);
    assert.equal(h.close.hidden, true);
    assert.equal(h.headerClose.hidden, false);
    assert.equal(h.headerClose.disabled, false);
    assert.equal(h.get(".new-species-save-button").hidden, false);
    await h.get(".new-species-save-button").emit("click"); assert.equal(h.opened(), false);
    await h.open.emit("click");
    assert.equal(h.close.hidden, false);
    assert.equal(h.get(".new-species-save-button").hidden, true);
    await h.close.emit("click");
    assert.equal(h.calls.filter((c) => c.route.endsWith("/new/save")).length, 1);
    assert.equal(h.calls.some((c) => c.route.endsWith("/new/discard")), false);
  }
});

test("Neue Art: Browserangabe bleibt explizit und geänderte Pflegewahl verlangt neue Vorschau", async () => {
  const h = harness(); await h.start();
  assert.match(h.map.innerHTML, /Unveränderte IUCN-Karte aus dem Browser/);
  await h.upload([{ name: "T1A154496308.jpg", size: 1234 }]);
  assert.equal(h.calls.find((c) => c.route.endsWith("/assets/map/preview")).body.careMode, "manual");
  const mode = h.map.querySelector(".new-species-map-care-mode-input");
  mode.value = "iucn-browser";
  await h.map.emit("change", { target: {
    matches: (selector) => selector === ".new-species-map-care-mode-input",
  } });
  await h.mapAction("save");
  assert.equal(h.calls.some((c) => c.route.endsWith("/assets/map/save")), false);
  await h.mapAction("preview");
  assert.equal(h.calls.filter((c) => c.route.endsWith("/assets/map/preview")).at(-1).body.careMode, "iucn-browser");
  await h.mapAction("save");
  assert.equal(h.calls.find((c) => c.route.endsWith("/assets/map/save")).body.careMode, "iucn-browser");
});

test("Neue Art: Sound-Ablehnungen mit Rückfrage freigeben und nur Sounds erneut suchen, ohne doppelte Artanlage", async () => {
  const h = harness(); await h.start();
  await h.mapAction("skip"); await h.soundAction();
  await settle(() => !h.get(".new-species-save-button").hidden);
  const reset = h.get(".new-species-reset-sounds-button");
  assert.equal(reset.hidden, false);
  await reset.emit("click");
  await settle(() => !h.get(".new-species-save-button").hidden && !reset.disabled);
  const plans = h.calls.filter((c) => c.route === "/api/pipeline/preview");
  assert.deepEqual(plans[1].body, { mode: "nc-sounds", targetSlugs: ["perdixperdix"] });
  assert.equal(h.calls.filter((c) => c.route.endsWith("/new/save")).length, 1);
  assert.equal(h.calls.filter((c) => c.route.endsWith("/rejections-reset")).length, 1);
  assert.equal(h.close.hidden, true);
});

test("Lokal abgeschlossene eigene Art: Soundreset und geführte Wiedersuche behalten den abbrechbaren Auftrag", async () => {
  const h = harness({ ownedCreation: true, restartStatus: "awaiting-review" }); await h.start();
  await h.mapAction("skip"); await h.soundAction();
  await settle(() => !h.get(".new-species-save-button").hidden);
  await h.get(".new-species-reset-sounds-button").emit("click");
  await settle(() => h.state.pipelineStatusSnapshot?.status === "awaiting-review" && !h.sound.hidden);
  const reset = h.calls.find((c) => c.route.endsWith("/rejections-reset"));
  assert.equal(reset.body.creationId, "own-creation");
  const restart = h.calls.filter((c) => c.route === "/api/pipeline/start").at(-1);
  assert.deepEqual(restart.body, { token: "run-preview", creationId: "own-creation", guidedSpeciesCreation: true });
  assert.equal(h.calls.filter((c) => c.route.endsWith("/new/save")).length, 1);
  await h.get(".new-species-abort-button").emit("click");
  assert.equal(h.calls.find((c) => c.route.endsWith("/new/abort")).body.creationId, "own-creation");
  assert.deepEqual(h.state.species, []); assert.equal(h.state.pipelineStatusSnapshot.status, "aborted");
  assert.equal(h.opened(), false);
});

test("Veröffentlichte neue Art: Soundreset verwendet den normalen Medienlauf ohne historischen Abbruchauftrag", async () => {
  const h = harness({ ownedCreation: true, finalPublished: true }); await h.start();
  await h.mapAction("skip"); await h.soundAction();
  await settle(() => !h.get(".new-species-save-button").hidden);
  await h.get(".new-species-reset-sounds-button").emit("click");
  await settle(() => !h.get(".new-species-save-button").hidden);
  const reset = h.calls.find((c) => c.route.endsWith("/rejections-reset"));
  assert.equal(reset.body.creationId, undefined);
  const restart = h.calls.filter((c) => c.route === "/api/pipeline/start").at(-1);
  assert.deepEqual(restart.body, { token: "run-preview" });
});

test("Abbruch eines fehlgeschlagenen Auftrags lädt die Daten erst mit frischem aborted-Status neu", async () => {
  const h = harness({ status: "failed", ownedCreation: true }); await h.start();
  assert.equal(h.state.pipelineStatusSnapshot.status, "failed");
  const previousLoads = h.loadStatuses.length;
  await h.get(".new-species-abort-button").emit("click");
  assert.deepEqual(h.loadStatuses.slice(previousLoads), ["aborted"]);
  assert.equal(h.state.pipelineStatusSnapshot.status, "aborted");
  assert.equal(h.opened(), false);
});

test("Neue Art: frühere Sounds schon während der Prüfung freigeben; Abbruch und Fehler bleiben bedienbar", async () => {
  for (const options of [{}, { confirm: false }, { failReview: true }]) {
    const h = harness(options); await h.start(); await h.mapAction("skip");
    await settle(() => !h.sound.hidden);
    const reset = h.get(".new-species-reset-sounds-button");
    assert.equal(reset.hidden, false);
    assert.equal(reset.disabled, false);
    await reset.emit("click");
    assert.match(h.confirmations[0].message, /gerade angezeigte Sound wird.*abgelehnt/);
    const reviews = h.calls.filter((c) => c.route === "/api/pipeline/assets/review");
    assert.equal(h.calls.some((c) => c.route.includes("/rejections-")), false,
      "Die laufende Prüfung muss ihre Ausgangssicherung selbst berücksichtigen");
    assert.equal(h.calls.filter((c) => c.route.endsWith("/new/save")).length, 1);
    if (options.confirm === false) {
      assert.equal(reviews.length, 0);
      assert.equal(h.sound.hidden, false);
    } else {
      assert.deepEqual(reviews[0].body.choices, [{ safeName: "Rebhuhn", type: "sound", decision: "reject",
        manual: false, resetSoundRejections: true, reviewUrl: "/sound.mp3" }]);
      if (options.failReview) {
        assert.match(h.get(".new-species-finish-message").textContent, /Medienprüfung fehlgeschlagen/);
        assert.equal(reset.disabled, false);
        // A subsequent ordinary acceptance must not accidentally retain the reset request.
        await h.soundAction();
        await settle(() => h.calls.filter((c) => c.route === "/api/pipeline/assets/review").length === 2);
        const retry = h.calls.filter((c) => c.route === "/api/pipeline/assets/review")[1];
        assert.equal(retry.body.choices[0].resetSoundRejections, undefined);
      } else {
        await settle(() => !h.get(".new-species-save-button").hidden);
        assert.equal(h.close.hidden, true);
      }
    }
    await settle(() => !h.close.disabled);
    await h.close.emit("click");
    assert.equal(h.opened(), false);
    await h.open.emit("click");
    assert.equal(reset.hidden, true);
    assert.equal(h.get(".new-species-save-button").hidden, true);
  }
});

test("Neue Art: gesetzte Listenfilter und ausstehende Referenzprüfung blockieren Öffnen und Eingabe nicht", async () => {
  let resolveReference, initialized = false;
  const reference = new Promise((resolve) => { resolveReference = resolve; });
  const h = harness({ initializeReference: () => { initialized = true; return reference; } });
  for (const filter of Object.values(h.filters)) filter.value = "aktiver Filter";
  await h.open.emit("click");
  assert.equal(initialized, true);
  assert.equal(h.opened(), true);
  assert.equal(h.form.elements.german.focused, true);
  assert.equal(h.form.elements.german.disabled, false);
  h.form.elements.german.value = "Rotaugenlaubfrosch";
  await h.form.elements.german.emit("input");
  assert.equal(h.form.elements.german.value, "Rotaugenlaubfrosch");
  assert.equal(h.close.disabled, false);
  assert.equal(Object.values(h.filters).every((filter) => filter.value === "aktiver Filter"), true);
  await h.close.emit("click");
  assert.equal(h.opened(), false);
  resolveReference();
});

test("Neue Art: Sound-Rücksetzung abbrechen oder Fehler; Abschluss bleibt schließbar und wiederholbar", async () => {
  for (const options of [{ confirm: false }, { failReset: true }, { failRestart: true }]) {
    const h = harness(options); await h.start();
    await h.mapAction("skip"); await h.soundAction();
    await settle(() => !h.get(".new-species-save-button").hidden);
    await h.get(".new-species-reset-sounds-button").emit("click");
    assert.equal(h.get(".new-species-save-button").disabled, false);
    assert.equal(h.calls.filter((c) => c.route.endsWith("/new/save")).length, 1);
    if (options.confirm === false) assert.equal(h.calls.some((c) => c.route.endsWith("/rejections-reset")), false);
    if (options.failRestart) {
      assert.match(h.get(".new-species-finish-message").textContent, /Ablehnungen sind aufgehoben/);
      await h.get(".new-species-reset-sounds-button").emit("click");
      assert.equal(h.calls.filter((c) => c.route.endsWith("/rejections-reset")).length, 1);
      assert.equal(h.calls.filter((c) => c.route === "/api/pipeline/start").length, 3);
    }
    await h.get(".new-species-save-button").emit("click");
    assert.equal(h.opened(), false);
    assert.equal(h.state.newSpeciesPipelineActive, false);
  }
});

test("Neue Art: fehlgeschlagene Veröffentlichung auf Schritt 4 meldet vorhandene Art und erlaubt Schließen", async () => {
  for (const failReview of [false, true]) {
    const h = harness({ finalStatus: "failed", failReview }); await h.start();
    await h.mapAction("skip"); await h.soundAction();
    await settle(() => /lokal angelegt/.test(h.get(".new-species-finish-message").textContent));
    assert.equal(h.steps[3].hidden, false);
    assert.match(h.get(".new-species-finish-message").textContent, /nicht erneut anlegen/);
    assert.equal(h.close.disabled, false); assert.equal(h.close.textContent, "Fenster schließen");
    await h.close.emit("click"); assert.equal(h.opened(), false);
    assert.equal(h.state.newSpeciesPipelineActive, false);
  }
});

test("Neue Art: Review kann ohne Löschen geschlossen werden; falsche IUCN-Datei wird nicht hochgeladen", async () => {
  const h = harness(); await h.start();
  await h.upload([{ name: "T1A999.jpg", size: 1234 }]);
  assert.equal(h.calls.some((c) => c.route.endsWith("/assets/map/preview")), false);
  assert.match(h.map.querySelector(".new-species-map-message").textContent, /anderen Bewertung/);
  await h.close.emit("click"); assert.equal(h.opened(), false);
  assert.equal(h.calls.some((c) => c.route.endsWith("/new/discard")), false);
});
