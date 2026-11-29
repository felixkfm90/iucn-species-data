import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { createExplorerServer } from "./server.mjs";
import { createEditableFixture, createTestJpeg, registerFixtureCleanup, serverFixtureStoragePaths } from "./server-test-fixtures.mjs";
import { createMemoryCredentialStore } from "./shared-project/client.mjs";
import { createSharedProjectHttp } from "./shared-project/http.mjs";
import { fixture as createProjectFixture } from "./shared-project/test-fixtures.mjs";

const source = await readFile(new URL("./public/app-shared-species-lifecycle.js", import.meta.url), "utf8");
const settle = () => new Promise(resolve => setImmediate(resolve));
const species = { id: "test-owl", revision: "current-revision", editRevision: "current-edit-revision", germanName: "Testkauz", scientificName: "Strix varia", canEdit: true };
const old = { revision: "old-revision", kind: "species", ordinal: 1, createdAt: "2026-11-20T15:00:00Z" };

function element() {
  const handlers = new Map();
  return {
    addEventListener(type, fn) { handlers.set(type, fn); },
    setAttribute() {}, replaceChildren() { this.innerHTML = ""; },
    fire(type, attribute, value, combinedSelector = `[${attribute}]`, checked = false) {
      const dataKey = attribute.replace(/^data-/, "").replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      const target = { checked, closest: selector => selector === combinedSelector ? target : null,
        hasAttribute: name => name === attribute, dataset: { [dataKey]: value } };
      return handlers.get(type)?.({ target });
    },
    click(attribute, value, combinedSelector) { return this.fire("click", attribute, value, combinedSelector); },
  };
}

function setup({ confirm = () => true, fetch } = {}) {
  const context = { URLSearchParams };
  vm.runInNewContext(source, context);
  const selectors = new Map(["#shared-lifecycle-title", "[data-lifecycle-message]", "[data-lifecycle-body]", "[data-lifecycle-actions]"]
    .map(selector => [selector, element()]));
  const state = { workspace: "shared-project", workspaceStatus: { sourceScope: "fixture-scope" }, editMode: true, species: [species], selectedId: species.id };
  const detailPanel = element(), sharedArchivesButton = element(), dialog = element(), calls = [], reloads = [];
  dialog.querySelector = selector => selectors.get(selector);
  context.SpeciesExplorerSharedSpeciesLifecycle.createSharedSpeciesLifecycleController({
    state, elements: { detailPanel, sharedArchivesButton },
    documentRef: { createElement: () => dialog, body: { append() {} } },
    createDialogController({ beforeClose, afterClose }) {
      return { open: () => { dialog.open = true; }, isOpen: () => dialog.open,
        close() { if (beforeClose()) { dialog.open = false; afterClose(); } } };
    },
    fetchJson: async (url, options) => {
      const body = options?.body ? JSON.parse(options.body) : undefined;
      calls.push({ url, body });
      if (fetch) { const response = await fetch(url, body); if (response) return response; }
      if (url.endsWith("/apply")) return { id: species.id, action: "restore-version", refreshConfirmed: true };
      if (url.endsWith("/preview")) return { sourceScope: "fixture-scope", species, action: body.action, token: "review",
        effects: ["Die aktuelle Artidentität bleibt erhalten."], changes: [{ label: "Größe", before: "10 cm", after: "9 cm" }], applicable: true };
      return { sourceScope: "fixture-scope", species, backups: [old], archives: [], nextBefore: null, nextAfter: null };
    },
    showQuickConfirm: confirm, loadData: options => { reloads.push(options.reload); },
    escapeHtml: String,
  }).bind();
  const menu = (attribute) => detailPanel.click(attribute, "", "[data-shared-history-open], [data-shared-species-delete]");
  return { state, dialog, menu, sharedArchivesButton, calls, reloads, selectors };
}

test("shared history renders only its own review and writes only after explicit confirmation", async () => {
  let approved = false;
  const f = setup({ confirm: () => approved });
  f.menu("data-shared-history-open");
  await settle();
  assert.match(f.selectors.get("[data-lifecycle-body]").innerHTML, /Artenliste/);
  f.dialog.click("data-lifecycle-history", "0");
  await settle();
  assert.deepEqual(f.calls.at(-1), { url: "/api/shared-project/species/test-owl/lifecycle/preview",
    body: { action: "restore-version", expectedRevision: species.revision, sourceScope: "fixture-scope", revision: old.revision, kind: "species" } });
  assert.match(f.selectors.get("[data-lifecycle-body]").innerHTML, /Nach Wiederherstellung/);
  f.dialog.click("data-lifecycle-confirm");
  await settle();
  assert.equal(f.calls.length, 2);
  approved = true;
  f.dialog.click("data-lifecycle-confirm");
  await settle();
  assert.deepEqual(f.calls.at(-1), { url: "/api/shared-project/species/test-owl/lifecycle/apply", body: { token: "review" } });
  assert.deepEqual(f.reloads, [true]);
  assert.equal(f.dialog.open, false);
});

test("frühere lokale Bearbeitungsstände bleiben aus dem gemeinsamen Verlauf lesbar und nur bestätigt vormerkbar", async () => {
  let matching = true, actionable = false, approved = false;
  const binding = { sourceScope: "fixture-scope", expectedEditRevision: species.editRevision };
  const archivePath = `/api/shared-project/species/${species.id}/local-history`;
  const localStand = { ...old, available: true, backupId: "local-stand.json" };
  const f = setup({ confirm: () => approved, fetch(url) {
    if (!url.startsWith(archivePath)) return;
    const common = { sourceScope: binding.sourceScope, editRevision: species.editRevision };
    const changes = [{ label: "Größe", before: "10 cm", after: "9 cm" }];
    if (url.endsWith("/preview")) return { ...common, species, backup: localStand, token: actionable ? "typed-token" : null,
      changes, warnings: [], ...(actionable && { review: changes }) };
    if (url.endsWith("/stage")) return { species, queued: true };
    return { ...common, species: { ...species, scientificName: matching ? "Strix varia" : "Strix aluco" }, backups: [localStand] };
  } });
  const body = f.selectors.get("[data-lifecycle-body]");
  const actions = f.selectors.get("[data-lifecycle-actions]");
  f.menu("data-shared-history-open");
  await settle();
  assert.match(actions.innerHTML, /Frühere lokale Stände/);
  f.dialog.click("data-lifecycle-local-history");
  await settle();
  assert.deepEqual(f.calls.at(-1), { url: `${archivePath}?${new URLSearchParams(binding)}`, body: undefined });
  assert.match(body.innerHTML, /Stand auf diesem PC.*Stand prüfen/s);
  assert.doesNotMatch(actions.innerHTML, /data-lifecycle-confirm/);
  f.dialog.click("data-lifecycle-local-stand", "0");
  await settle();
  assert.deepEqual(f.calls.at(-1), { url: `${archivePath}/preview`, body: { ...binding, kind: "species", backupId: localStand.backupId } });
  assert.match(body.innerHTML, /Gemeinsamer Wert.*Archivwert.*9 cm/s);
  assert.doesNotMatch(actions.innerHTML, /data-lifecycle-confirm/);
  f.dialog.click("data-lifecycle-refresh");
  await settle();
  matching = false;
  f.dialog.click("data-lifecycle-local-history");
  await settle();
  assert.equal(body.innerHTML, "");
  assert.match(f.selectors.get("[data-lifecycle-message]").textContent, /nicht eindeutig zuordnen/);
  matching = true; actionable = true;
  f.dialog.click("data-lifecycle-local-history");
  await settle();
  f.dialog.click("data-lifecycle-local-stand", "0");
  await settle();
  assert.match(actions.innerHTML, /Als gemeinsame Änderung vormerken/);
  f.dialog.click("data-lifecycle-confirm");
  await settle();
  assert.equal(f.calls.at(-1).url, `${archivePath}/preview`);
  approved = true;
  f.dialog.click("data-lifecycle-confirm");
  await settle();
  assert.deepEqual(f.calls.at(-1), { url: `${archivePath}/stage`, body: { token: "typed-token", ...binding } });
  assert.deepEqual(f.reloads, [true]);
});

test("gemeinsame Art stellt bestätigte lokale Archivwerte ohne aktive lokale Art wieder her", { timeout: 25000 }, async t => {
  const project = createProjectFixture(), root = await createEditableFixture(), cleanup = registerFixtureCleanup(t, root);
  let remote;
  t.after(async () => { await remote?.close(); project.cleanup(); });
  const { store, a, b } = await project.initialized();
  const id = "shared-owl", old = "species_list-20261101T120000Z-Testkauz-aabbccdd.json";
  const taxonomy = "taxonomy-20261102T120000Z-Testkauz-aabbccdd.json", legacy = "speciesData-taxonomy-20261101T120000Z.json";
  const fields = { Kingdom: "Animalia", Phylum: "Chordata", Subphylum: "", Class: "Aves", Order: "Strigiformes", Family: "Strigidae" };
  const oldTaxonomy = { ...fields, Family: "Tytonidae" };
  const active = { german: "Neuer Testkauz", english: "Barred Owl", genus: "Strix", species: "varia", size: "21 cm", weight: "400 g", life_expectancy: "10 Jahre" };
  const historic = { ...active, german: "Alter Testkauz", size: "19 cm" };
  const original = { type: "fn-species-record", schemaVersion: 1, id, input: active,
    generated: { URLSlug: id, Genus: "Strix", Species: "varia", ...fields }, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: "Neuer Testkauz", files: {}, overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  const initial = store.createObject(a.token, { kind: "species", id, data: original });
  const backupDir = join(root, "species-explorer", "backups");
  await mkdir(backupDir, { recursive: true });
  await writeFile(join(root, "species_list.json"), "[]\n");
  await writeFile(join(root, "speciesData.json"), "[]\n");
  await writeFile(join(backupDir, old), JSON.stringify([historic]));
  await writeFile(join(backupDir, taxonomy), JSON.stringify({ version: 1, species: { id: "strixvaria", germanName: historic.german, scientificName: "Strix varia" },
    generatedTaxonomy: oldTaxonomy, createdAt: "2026-11-02T12:00:00.000Z",
    override: { fields: oldTaxonomy, automaticFields: fields, reason: "Damals geprüft", updatedAt: "2026-11-02T12:00:00.000Z" } }));
  await writeFile(join(backupDir, legacy), JSON.stringify([{ ...fields, Genus: "Strix", Species: "varia", "Wissenschaftlicher Name": "Strix varia" }]));
  const ambiguous = "species_list-20261103T120000Z-Testkauz-aabbccdd.json";
  await writeFile(join(backupDir, ambiguous), JSON.stringify([historic, historic]));
  remote = createSharedProjectHttp({ store });
  const { url } = await remote.listen();
  const desktop = await createExplorerServer({ repoRoot: root, ...serverFixtureStoragePaths(root), port: 0,
    websitePagesService: { snapshot: async () => ({ pages: [] }) },
    websiteAltTextsService: { snapshot: async () => ({ transfer: { running: false } }), close: async () => {} },
    sharedProjectOptions: { filename: join(project.root, "archive-desktop.sqlite"), localStorageConfirmed: true,
      allowLoopbackHttp: true, credentialStore: createMemoryCredentialStore() } });
  cleanup(desktop);
  const { port } = await desktop.listen(), base = `http://127.0.0.1:${port}`;
  const { token } = await (await fetch(`${base}/api/session`)).json();
  async function request(path, body) {
    const response = await fetch(`${base}${path}`, { ...(body && { method: "POST", body: JSON.stringify(body) }),
      headers: { origin: base, "content-type": "application/json", "x-species-explorer-session": token } });
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error), { code: value.code, status: response.status });
    return value;
  }
  await request("/api/shared-project/connect", { baseUrl: url, username: a.user.username, password: project.password });
  const rootPath = `/api/shared-project/species/${id}`, history = `${rootPath}/local-history`;
  const binding = async () => {
    const shown = await request(rootPath);
    return { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision };
  };
  let shown = await binding();
  const listed = await request(`${history}?${new URLSearchParams(shown)}`);
  assert.deepEqual(listed.backups.map(item => item.backupId).sort(), [old, taxonomy, legacy].sort());
  assert.equal(listed.species.germanName, active.german);
  await assert.rejects(request(`${history}/preview`, { ...shown, backupId: ambiguous, kind: "species" }), { status: 409 });
  const older = await request(`${history}/preview`, { ...shown, backupId: legacy, kind: "taxonomy" });
  assert.equal(older.token, null);
  assert.equal(older.changes.find(item => item.key === "Family").after, "Strigidae");
  const choice = { ...shown, backupId: old, kind: "species" };
  const p = await request(`${history}/preview`, choice);
  assert.deepEqual(p.review, [{ key: "size", field: "Größe", before: "21 cm", after: "19 cm" }]);
  await writeFile(join(backupDir, old), JSON.stringify([{ ...historic, size: "18 cm" }]));
  await assert.rejects(request(`${history}/stage`, { ...shown, token: p.token }), /historische Bearbeitungsstand wurde seit der Vorschau geändert/);
  assert.equal((await request("/api/shared-project")).queuedChanges, 0);
  await writeFile(join(backupDir, old), JSON.stringify([historic]));
  const fromEarlierHead = await request(`${history}/preview`, choice);
  const concurrent = store.submitChange(b.token, { changeId: "archive-concurrent-edit", kind: "species", id, baseRevision: initial.revision,
    data: { ...original, input: { ...active, weight: "410 g" } } }).object;
  await assert.rejects(request(`${history}/stage`, { ...shown, token: fromEarlierHead.token }), /gemeinsame Artfassung wurde geändert/);
  assert.equal((await request("/api/shared-project")).queuedChanges, 0);
  await request("/api/shared-project/refresh", {});
  shown = await binding();
  const fresh = await request(`${history}/preview`, { ...choice, ...shown });
  assert.deepEqual(fresh.review.map(({ key, before, after }) => ({ key, before, after })), [
    { key: "size", before: "21 cm", after: "19 cm" }, { key: "weight", before: "410 g", after: "400 g" },
  ]);
  const staged = await request(`${history}/stage`, { ...shown, token: fresh.token });
  assert.equal(staged.queued, true);
  assert.equal(store.getObject(b.token, "species", id).revision, concurrent.revision);
  assert.equal(store.getObject(b.token, "species", id).data.input.size, "21 cm");
  await request("/api/shared-project/sync", {});
  const afterManual = store.getObject(b.token, "species", id);
  assert.equal(afterManual.approval, "draft");
  assert.deepEqual(afterManual.data.input, { ...active, size: "19 cm" });

  shown = await binding();
  const taxonomyReview = await request(`${history}/preview`, { ...shown, backupId: taxonomy, kind: "taxonomy" });
  assert.equal(taxonomyReview.review.find(item => item.key === "Family").after, "Tytonidae");
  await request(`${history}/stage`, { ...shown, token: taxonomyReview.token });
  assert.equal(store.getObject(b.token, "species", id).data.generated.Family, "Strigidae");
  await request("/api/shared-project/sync", {});
  const afterTaxonomy = store.getObject(b.token, "species", id);
  assert.equal(afterTaxonomy.data.generated.Family, "Tytonidae");
  assert.equal(afterTaxonomy.data.taxonomyOverride.automaticFields.Family, "Strigidae");
  assert.equal(afterTaxonomy.approval, "draft");
  await writeFile(join(backupDir, old), JSON.stringify([{ ...historic, size: "20 cm" }]));
  shown = await binding();
  const otherAccount = await request(`${history}/preview`, { ...shown, backupId: old, kind: "species" });
  await request("/api/shared-project/connect", { baseUrl: url, username: b.user.username, password: project.password });
  await assert.rejects(request(`${history}/stage`, { ...await binding(), token: otherAccount.token }), { status: 409 });
  assert.equal((await request("/api/shared-project")).queuedChanges, 0);
  await writeFile(join(backupDir, old), JSON.stringify([historic]));
  assert.equal(await readFile(join(root, "species_list.json"), "utf8"), "[]\n");
  assert.equal(await readFile(join(root, "speciesData.json"), "utf8"), "[]\n");
  assert.equal(await readFile(join(backupDir, old), "utf8"), JSON.stringify([historic]));
});

function batchFixture(state, fetchJson, loadData = async () => {}, showQuickConfirm) {
  const context = { AbortController };
  vm.runInNewContext(source, context);
  const selectors = new Map(["#shared-batch-title", "[data-batch-message]", "[data-batch-body]", "[data-batch-actions]"]
    .map(selector => [selector, element()]));
  const dialog = element();
  dialog.querySelector = selector => selectors.get(selector);
  const controller = context.SpeciesExplorerSharedSpeciesLifecycle.createSharedSpeciesBatchController({
    state, documentRef: { createElement: () => dialog, body: { append() {} } }, fetchJson, loadData, showQuickConfirm, escapeHtml: String,
    createDialogController({ beforeClose, afterClose }) {
      return { open() { dialog.open = true; }, isOpen: () => dialog.open,
        close() { if (beforeClose()) { dialog.open = false; afterClose(); } } };
    },
  });
  return { open: controller.open, stateChanged: controller.stateChanged, click: action => dialog.click("data-batch-action", action),
    reject: index => dialog.click("data-batch-reject", index),
    select: (index, checked) => dialog.fire("change", "data-batch-entry", index, undefined, checked),
    view: () => selectors.get("[data-batch-body]").innerHTML,
    summary: () => selectors.get("[data-batch-message]").textContent,
    actions: () => selectors.get("[data-batch-actions]").innerHTML };
}

const fixtureScope = "f".repeat(64);
const batchSpecies = (id, properties = {}) => ({ id, germanName: id, canEdit: true, sourceScope: fixtureScope,
  revision: `revision-${id}`, editRevision: "e".repeat(64), ...properties });
const batchState = species => ({ workspace: "shared-project", editMode: true, workspaceEpoch: 1,
  workspaceStatus: { sourceScope: fixtureScope, connection: "online", permissions: { canEdit: true } }, species });
const proposal = mode => ({ mode, complete: true, candidateId: "a".repeat(64), targetDataHash: "b".repeat(64), issues: [],
  changes: [{ field: "generated.Family", before: "Alt", after: "Neu" }] });

test("gemeinsamer Mehrartlauf prüft zuerst die Auswahl und übernimmt ausschließlich bestätigte Vorschläge", async () => {
  const calls = [], reloads = [];
  const state = batchState([batchSpecies("first"), batchSpecies("second"), batchSpecies("third"), batchSpecies("queued", { localPending: true }),
    batchSpecies("conflict", { localConflict: true }), batchSpecies("locked", { canEdit: false })]);
  const f = batchFixture(state, async (url, options) => {
    const [, id, action] = /\/species\/([^/]+)\/enrichment\/(\w+)$/.exec(url);
    const body = JSON.parse(options.body); calls.push([id, action, body]);
    if (action === "prepare") return proposal(body.mode);
    if (action === "stage") return { candidateId: body.candidateId, state: "queued", changeId: `change-${id}` };
    assert.equal(action, "sync");
    return { changeId: body.changeId, speciesId: id, acceptedRevision: "accepted", currentRevision: "accepted", confirmedFiles: 0, supersededFiles: 0 };
  }, async options => reloads.push(options.reload));
  assert.equal(f.open("all"), true);
  assert.match(f.view(), /first.*second.*third/s);
  assert.match(f.view(), /queued.*?Zuerst die vorgemerkten Änderungen abgleichen/s);
  assert.match(f.view(), /conflict.*?Zuerst den offenen Konflikt in der Artansicht klären/s);
  assert.doesNotMatch(f.view(), /locked|data-batch-entry="[34]"/);
  assert.match(f.summary(), /3 von 3 Arten zur Prüfung ausgewählt. 2 Arten warten/);
  f.click("clear");
  f.select(3, true);
  f.select(4, true);
  await f.click("prepare");
  assert.equal(calls.length, 0);
  f.click("select-all");
  f.select(2, false);
  await f.click("prepare");
  assert.deepEqual(calls.map(([id, action]) => [id, action]), [["first", "prepare"], ["second", "prepare"]]);
  assert.deepEqual(calls[0][2], { sourceScope: fixtureScope, expectedRevision: "revision-first", expectedEditRevision: "e".repeat(64), mode: "all" });
  assert.match(f.view(), /Familie.*Alt.*Neu/s);
  assert.match(f.actions(), /data-batch-action="apply" disabled/);
  await f.click("apply");
  assert.equal(calls.length, 2);
  f.select(1, true);
  await f.click("apply");
  assert.deepEqual(calls.slice(2).map(([id, action]) => [id, action]), [["second", "stage"], ["second", "sync"]]);
  assert.deepEqual(reloads, [true]);
  assert.match(f.summary(), /1 von 1 ausgewählten Arten abgeglichen/);
  assert.match(f.view(), /second.*Als Arbeitsfassung abgeglichen/s);
  f.select(0, true);
  state.species[0] = { ...state.species[0], editRevision: "9".repeat(64) };
  await f.click("apply");
  assert.equal(calls.length, 4);
  assert.match(f.view(), /Die Artfassung hat sich geändert/);
});

test("Mehrartprüfung unterscheidet wartende Arten und eine leere Auswahl", async () => {
  const state = batchState([batchSpecies("queued", { localPending: true, isNcSound: false,
    assets: { sound: { projectFileBound: true } } })]);
  const calls = [];
  const f = batchFixture(state, async url => { calls.push(url); });
  assert.equal(f.open("all"), true);
  assert.match(f.view(), /queued.*Prüfung wartet/s);
  assert.match(f.summary(), /Derzeit kann keine dieser Arten geprüft werden/);
  assert.match(f.actions(), /data-batch-action="prepare" disabled/);
  assert.doesNotMatch(f.actions(), /data-batch-action="select-all"/);
  await f.click("prepare");
  assert.deepEqual(calls, []);
  f.click("close");
  assert.equal(f.open("nc-sounds"), true);
  assert.match(f.view(), /Für diese Auswahl gibt es aktuell keine bearbeitbaren Arten/);
  assert.doesNotMatch(f.view(), /queued/);
});

test("Mehrartprüfung kann abbrechen und überspringt ältere Projektbindungen und manuell geschützte Aufnahmen", async () => {
  const pending = Promise.withResolvers(), calls = [];
  const state = batchState([batchSpecies("existing-map", { isManualMap: true }), batchSpecies("missing-map"),
    batchSpecies("foreign", { sourceScope: "0".repeat(64) }), batchSpecies("protected-nc", { isNcSound: true, isManualSound: true,
      assets: { sound: { projectFileBound: true } } })]);
  const f = batchFixture(state, async (url, options) => {
    calls.push(url); pending.resolve();
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
  });
  f.open("nc-sounds");
  assert.doesNotMatch(f.view(), /protected-nc|foreign/);
  f.click("close");
  f.open("manual-maps");
  const prepare = f.click("prepare");
  await pending.promise;
  f.click("stop");
  await prepare;
  assert.deepEqual(calls, ["/api/shared-project/species/existing-map/enrichment/prepare"]);
  assert.match(f.summary(), /Prüfung angehalten/);
});

test("nicht bestätigter Teilabgleich wird angezeigt und bei der nächsten Auswahl nicht wiederholt", async () => {
  const calls = [], state = batchState([batchSpecies("first"), batchSpecies("second")]);
  const f = batchFixture(state, async (url, options) => {
    const [, id, action] = /\/species\/([^/]+)\/enrichment\/(\w+)$/.exec(url);
    const body = JSON.parse(options.body); calls.push([id, action]);
    if (action === "prepare") return proposal(body.mode);
    if (action === "stage") return { candidateId: body.candidateId, state: "queued", changeId: `change-${id}` };
    if (id === "first") throw new Error("Verbindung unterbrochen.");
    return { changeId: body.changeId, speciesId: id, acceptedRevision: "accepted", currentRevision: "accepted", confirmedFiles: 0, supersededFiles: 0 };
  });
  f.open("missing");
  await f.click("prepare");
  f.select(0, true);
  await f.click("apply");
  assert.match(f.view(), /Abgleich prüfen.*Verbindung unterbrochen/s);
  f.click("select-all");
  await f.click("apply");
  assert.deepEqual(calls.slice(2), [["first", "stage"], ["first", "sync"], ["second", "stage"], ["second", "sync"]]);
  state.workspaceEpoch++;
  f.click("select-all");
  await f.click("apply");
  assert.equal(calls.length, 6);
});

test("Mehrartdialog erhält nach fehlgeschlagenem Neuladen ausschließlich bestätigte Übernahmen derselben Projektanmeldung", async t => {
  for (const scenario of ["unchanged", "read-only", "different-scope", "session-changed", "account-changed-during-check"]) {
    await t.test(scenario, async () => {
      const state = batchState([batchSpecies("confirmed"), batchSpecies("unconfirmed")]);
      state.sessionToken = "initial-session";
      const readChecks = [], readStarted = Promise.withResolvers(), readReply = Promise.withResolvers();
      const f = batchFixture(state, async (url, options) => {
        if (!options) {
          readChecks.push(url);
          if (scenario === "account-changed-during-check") { readStarted.resolve(); await readReply.promise; }
          return { id: "confirmed", source: "shared-project", sourceScope: scenario === "different-scope" ? "0".repeat(64) : fixtureScope,
            canEdit: scenario !== "read-only" };
        }
        const [, id, action] = /\/species\/([^/]+)\/enrichment\/(\w+)$/.exec(url);
        const body = JSON.parse(options.body);
        if (action === "prepare") return proposal(body.mode);
        if (action === "stage") return { candidateId: body.candidateId, state: "queued", changeId: `change-${id}` };
        if (id === "unconfirmed") throw new Error("Verbindung unterbrochen.");
        return { changeId: body.changeId, speciesId: id, acceptedRevision: "accepted", currentRevision: "accepted", confirmedFiles: 1, supersededFiles: 0 };
      }, async () => {
        state.species = []; state.filtered = []; state.selectedId = "";
        state.workspaceStatus = { source: "shared-project", available: false, permissions: {} };
        if (scenario === "session-changed") state.sessionToken = "new-session";
        f.stateChanged();
        return null;
      });
      f.open("all");
      await f.click("prepare");
      f.click("select-all");
      const applied = f.click("apply");
      if (scenario === "account-changed-during-check") {
        await readStarted.promise;
        assert.equal(f.view(), "");
        state.workspaceStatus = { sourceScope: "0".repeat(64), connection: "online", permissions: { canEdit: true } };
        ++state.workspaceEpoch;
        f.stateChanged();
        assert.equal(f.view(), "");
        assert.match(f.summary(), /Projektanmeldung oder Artbestand geändert/);
        readReply.resolve();
      }
      await applied;
      assert.deepEqual(readChecks, scenario === "session-changed" ? [] : ["/api/shared-project/species/confirmed"]);
      assert.doesNotMatch(f.actions(), /data-batch-action="(?:apply|select-all|choices)"/);
      assert.doesNotMatch(f.view(), /unconfirmed|Verbindung unterbrochen|Familie|data-batch-entry/);
      if (scenario !== "unchanged") {
        assert.equal(f.view(), "");
        return;
      }
      assert.match(f.view(), /confirmed.*Als Arbeitsfassung abgeglichen.*1 Artdatei bestätigt/s);
      assert.match(f.summary(), /1 Art als Arbeitsfassung abgeglichen.*Bestand konnte nicht erneut geladen werden/s);
      state.workspaceStatus = { sourceScope: fixtureScope, connection: "online", permissions: { canEdit: false } };
      f.stateChanged();
      assert.equal(f.view(), "");
      assert.doesNotMatch(f.summary(), /als Arbeitsfassung abgeglichen/);
    });
  }
});

test("Mehrartdialog lehnt nur ausdrücklich gewählte Tonvorschläge ab und sucht auf der neuen Artfassung weiter", async () => {
  const revision = "a1a1a1a1-a1a1-4a1a-a1a1-a1a1a1a1a1a1", rejectedRevision = "b2b2b2b2-b2b2-4b2b-b2b2-b2b2b2b2b2b2";
  const state = batchState([batchSpecies("first", { revision }), batchSpecies("second", { revision })]);
  const nextEditRevision = "4".repeat(64), previewHash = "3".repeat(64), calls = [], confirmations = [];
  let approve = false;
  const f = batchFixture(state, async (url, options) => {
    const [, id, group, action] = /\/species\/([^/]+)\/(enrichment|media-maintenance)\/(\w+)$/.exec(url);
    const body = JSON.parse(options.body); calls.push({ id, group, action, body });
    if (group === "media-maintenance") return action === "preview" ? { revision, confirmation: previewHash, needsBackup: [] }
      : { applied: true, revision: rejectedRevision, speciesId: id, type: body.type, action: body.action };
    if (action === "prepare") return { ...proposal(body.mode), rejectableSound: true,
      candidateId: body.expectedRevision === rejectedRevision ? "d".repeat(64) : "a".repeat(64),
      targetDataHash: body.expectedRevision === rejectedRevision ? "c".repeat(64) : "b".repeat(64),
      changes: [{ field: "assets.files.sound.mp3", before: null, after: { bytes: 1024, mimeType: "audio/mpeg" } }] };
    if (action === "stage") return { candidateId: body.candidateId, state: "queued", changeId: `change-${id}` };
    assert.equal(action, "sync");
    return { changeId: body.changeId, speciesId: id, acceptedRevision: "accepted", currentRevision: "accepted", confirmedFiles: 0, supersededFiles: 0 };
  }, async () => {
    state.species = [batchSpecies("first", { revision: rejectedRevision, editRevision: nextEditRevision }), state.species[1]];
    return { species: state.species, workspace: state.workspaceStatus };
  }, async options => { confirmations.push(options); return approve; });
  f.open("all");
  await f.click("prepare");
  assert.match(f.view(), /data-batch-reject="0".*Tonvorschlag ablehnen und weitersuchen/);
  f.click("select-all");
  f.select(0, false);
  assert.equal(calls.length, 2);
  await f.reject(0);
  assert.equal(calls.length, 2);
  approve = true;
  await f.reject(0);
  assert.equal(confirmations.length, 2);
  const rejected = { sourceScope: fixtureScope, expectedRevision: revision, type: "sound", action: "reject-proposed-source",
    candidateId: "a".repeat(64), targetDataHash: "b".repeat(64) };
  assert.deepEqual(calls.slice(2), [
    { id: "first", group: "media-maintenance", action: "preview", body: rejected },
    { id: "first", group: "media-maintenance", action: "save", body: { ...rejected, confirmation: previewHash } },
    { id: "first", group: "enrichment", action: "prepare", body: { sourceScope: fixtureScope, expectedRevision: rejectedRevision,
      expectedEditRevision: nextEditRevision, mode: "nc-sounds" } },
  ]);
  assert.match(f.view(), /Tonvorschlag abgelehnt.*Eine vorhandene Aufnahme bleibt erhalten/s);
  assert.match(f.view(), /\/d{64}\/file\/sound\.mp3/);
  await f.click("apply");
  assert.deepEqual(calls.slice(5).map(({ id, action }) => [id, action]), [["second", "stage"], ["second", "sync"]]);
  f.select(0, true);
  await f.click("apply");
  assert.deepEqual(calls.slice(7), [
    { id: "first", group: "enrichment", action: "stage", body: { sourceScope: fixtureScope, candidateId: "d".repeat(64), targetDataHash: "c".repeat(64) } },
    { id: "first", group: "enrichment", action: "sync", body: { sourceScope: fixtureScope, changeId: "change-first" } },
  ]);
});

test("Mehrartdialog startet nach unbestätigter Ablehnung oder altem Serverstand keine weitere Tonsuche", async t => {
  const revision = "a1a1a1a1-a1a1-4a1a-a1a1-a1a1a1a1a1a1", rejectedRevision = "b2b2b2b2-b2b2-4b2b-b2b2-b2b2b2b2b2b2";
  for (const uncertainSave of [true, false]) await t.test(uncertainSave ? "Antwort fehlt" : "Abgelehnt, alter Stand", async () => {
    const state = batchState([batchSpecies("first", { revision })]);
    const calls = [];
    const f = batchFixture(state, async (url, options) => {
      const action = url.split("/").at(-1); calls.push(action);
      if (action === "prepare") return { ...proposal(JSON.parse(options.body).mode), rejectableSound: true,
        changes: [{ field: "assets.files.sound.mp3", before: null, after: { bytes: 1024, mimeType: "audio/mpeg" } }] };
      if (action === "preview") return { revision, confirmation: "3".repeat(64), needsBackup: [] };
      assert.equal(action, "save");
      if (uncertainSave) throw new Error("Verbindung verloren.");
      return { applied: true, revision: rejectedRevision, speciesId: "first", type: "sound", action: "reject-proposed-source" };
    }, async () => ({ species: state.species, workspace: state.workspaceStatus }), async () => true);
    f.open("nc-sounds");
    await f.click("prepare");
    await f.reject(0);
    assert.match(f.view(), uncertainSave ? /Ablehnung nicht bestätigt/ : /Tonvorschlag abgelehnt.*Bitte den Serverstand lesen/s);
    assert.doesNotMatch(f.view(), /data-batch-reject|data-batch-entry|<audio/);
    assert.match(f.actions(), /data-batch-action="choices" disabled/);
    await f.click("choices");
    await f.click("apply");
    assert.deepEqual(calls, ["prepare", "preview", "save"]);
  });
});

test("Mehrartdialog prüft und überträgt zwei echte gemeinsame Artfassungen über die Explorer-API", { timeout: 20000 }, async t => {
  const project = createProjectFixture(), root = await createEditableFixture(), cleanup = registerFixtureCleanup(t, root);
  let remote;
  t.after(async () => { await remote?.close(); project.cleanup(); });
  const { store, a } = await project.initialized();
  const species = [
    ["turdusmerula", "Amsel", "Turdus", "merula", 123],
    ["fringillacoelebs", "Buchfink", "Fringilla", "coelebs", 124],
    ["erithacusrubecula", "Rotkehlchen", "Erithacus", "rubecula", 125],
  ].map(([id, german, genus, epithet, assessment]) => ({ id, german, genus, epithet, assessment }));
  const original = new Map(species.map(({ id, german, genus, epithet }) => [id, store.createObject(a.token, { kind: "species", id, data: {
    type: "fn-species-record", schemaVersion: 1, id, input: { german, english: german, genus, species: epithet, size: "24 cm", weight: "100 g", life_expectancy: "3 Jahre" },
    generated: null, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: german, files: {}, overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null },
  } }).revision]));
  remote = createSharedProjectHttp({ store });
  const { url } = await remote.listen(), jpeg = createTestJpeg(1600, 1200), sourceRequests = [], requests = [];
  const desktop = await createExplorerServer({ repoRoot: root, ...serverFixtureStoragePaths(root), port: 0,
    websitePagesService: { snapshot: async () => ({ pages: [] }) },
    websiteAltTextsService: { snapshot: async () => ({ transfer: { running: false } }), close: async () => {} },
    sharedProjectOptions: { filename: join(project.root, "batch-desktop.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true,
      credentialStore: createMemoryCredentialStore(), speciesEnrichmentProviders: () => ({
        iucnToken: "fixture-iucn-token", xenoToken: "fixture-xeno-token", sleep: async () => {},
        fetch: async address => {
          const { pathname, hostname, searchParams } = new URL(address);
          if (pathname === "/api/v4/taxa/scientific_name") {
            const source = species.find(item => item.genus === searchParams.get("genus_name") && item.epithet === searchParams.get("species_name"));
            assert.ok(source, "Only fixture species are requested");
            sourceRequests.push(source.id);
            return Response.json({ taxon: { scientific_name: `${source.genus} ${source.epithet}`, kingdom_name: "ANIMALIA", phylum_name: "CHORDATA",
              class_name: "AVES", order_name: "PASSERIFORMES", family_name: "TURDIDAE", genus_name: source.genus, species_name: source.epithet },
            assessments: [{ assessment_id: source.assessment, red_list_category_code: "LC", year_published: 2026, scopes: [{ description: { en: "Global" } }] }] });
          }
          if (/^\/api\/v4\/assessment\/12[345]$/.test(pathname)) return Response.json({ population_trend: { description: { en: "Stable" } }, red_list_category: { code: "LC" } });
          if (pathname.endsWith("/distribution_map/jpg")) return new Response(jpeg, { headers: { "content-type": "image/jpeg" } });
          if (hostname === "xeno-canto.org") return Response.json({ recordings: [], numPages: 1 });
          if (hostname === "commons.wikimedia.org") return Response.json({ query: { pages: {} } });
          if (hostname === "api.inaturalist.org") return Response.json({ results: [] });
          assert.fail(`Unexpected fixture source ${hostname}${pathname}`);
        },
      }) },
  });
  cleanup(desktop);
  const { port } = await desktop.listen(), base = `http://127.0.0.1:${port}`;
  const { token } = await (await fetch(`${base}/api/session`)).json();
  async function request(path, options = {}) {
    const response = await fetch(`${base}${path}`, { ...options, headers: { origin: base, "content-type": "application/json", "x-species-explorer-session": token } });
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error), { code: value.code, status: response.status });
    return value;
  }
  await request("/api/shared-project/connect", { method: "POST", body: JSON.stringify({ baseUrl: url, username: a.user.username, password: project.password }) });
  const snapshot = await request("/api/shared-project/species/workspace");
  const state = { ...batchState(snapshot.species), workspaceStatus: snapshot.workspace };
  const f = batchFixture(state, (path, options) => { requests.push(path); return request(path, options); }, async () => {
    const updated = await request("/api/shared-project/species/workspace");
    state.species = updated.species; state.workspaceStatus = updated.workspace;
  });
  assert.equal(f.open("all"), true);
  f.select(2, false);
  await f.click("prepare");
  assert.deepEqual([...new Set(sourceRequests)], ["turdusmerula", "fringillacoelebs"]);
  assert.match(f.summary(), /2 Vorschläge zur Prüfung verfügbar/, f.view());
  assert.match(f.view(), /Verbreitungskarte/);
  for (const [id, revision] of original) assert.equal(store.getObject(a.token, "species", id).revision, revision);
  f.click("select-all");
  await f.click("apply");
  assert.deepEqual(requests.map(path => path.split("/").at(-1)), ["prepare", "prepare", "stage", "sync", "stage", "sync"]);
  assert.match(f.summary(), /2 von 2 ausgewählten Arten abgeglichen/);
  for (const { id, assessment } of species.slice(0, 2)) {
    const object = store.getObject(a.token, "species", id);
    assert.notEqual(object.revision, original.get(id));
    assert.equal(object.data.generated["Assessment ID"], assessment);
    assert.equal(object.data.assets.files["map.jpg"].bytes, jpeg.length);
    assert.equal(object.approval, "draft");
  }
  assert.equal(store.getObject(a.token, "species", "erithacusrubecula").revision, original.get("erithacusrubecula"));
  assert.equal(state.workspaceStatus.pending, 0);
});

test("archive entry works without a selected art and an outdated project scope prevents confirmation", async () => {
  const f = setup();
  f.state.selectedId = "";
  f.sharedArchivesButton.click("data-shared-species-archives");
  await settle();
  assert.equal(f.calls[0].url, "/api/shared-project/species-archives");
  f.dialog.click("data-lifecycle-close");
  f.state.selectedId = species.id;
  f.menu("data-shared-species-delete");
  await settle();
  assert.match(f.dialog.className, /delete-dialog/);
  assert.equal(f.calls[1].body.action, "archive");
  f.state.workspaceStatus = { sourceScope: "different-project" };
  f.dialog.click("data-lifecycle-confirm");
  await settle();
  assert.equal(f.calls.length, 2);
});
