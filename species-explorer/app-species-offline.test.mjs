import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

class Element {
  constructor(tag = "div") { this.tagName = tag.toUpperCase(); this.children = []; this.listeners = new Map(); this.text = ""; this.disabled = false; this.hidden = false; this.open = false; }
  classList = { toggle() {}, remove() {} };
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(""); }
  set innerHTML(_) { throw new Error("Offline dialog must use safe DOM nodes"); }
  set value(value) { this.selectedValue = value; }
  get value() { return this.selectedValue ?? (this.tagName === "SELECT" ? this.children[0]?.value ?? "" : ""); }
  get options() { return this.tagName === "SELECT" ? this.children : undefined; }
  setAttribute(name, value) { this[name] = value; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.text = ""; this.children = [...children]; }
  addEventListener(type, listener) { this.listeners.set(type, [...(this.listeners.get(type) || []), listener]); }
  querySelector(selector) { return nodes(this).find(node => node.className === selector.slice(1)); }
  querySelectorAll(selector) {
    const keys = { "[data-shared-media-edit]": "sharedMediaEdit", "[data-shared-media-maintenance]": "sharedMediaMaintenance" };
    return keys[selector] ? nodes(this).filter(node => node.dataset?.[keys[selector]]) : [];
  }
  showModal() { this.open = true; }
  close() { this.open = false; }
  remove() { this.removed = true; }
  async emit(type, event = {}) {
    if (this.disabled) return;
    for (const listener of this.listeners.get(type) || []) await listener({ preventDefault() {}, stopPropagation() {}, ...event });
  }
}
const nodes = root => root.children.flatMap(child => [child, ...nodes(child)]);
const source = await readFile(new URL("./public/app-species-offline.js", import.meta.url), "utf8");
const context = vm.createContext({}); new vm.Script(source).runInContext(context);
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };
function fixture(options = {}) {
  const detail = new Element(), open = new Element("button"); open.className = "species-offline-open"; detail.append(open);
  const state = { workspace: "shared-project", workspaceEpoch: 2, selectedId: "fixture-owl", editMode: false,
    workspaceStatus: { sourceScope: "scope", connection: "online", user: { id: "owner", role: "reader" }, permissions: { canRead: true } } };
  const species = { id: "fixture-owl", source: "shared-project", sourceScope: "scope", revision: "revision", editRevision: "stamp" };
  const calls = [], files = [{ slot: "portrait.webp", label: "Artporträt", bytes: 2000, localAvailable: false },
    { slot: "sound.mp3", label: "Tonaufnahme", bytes: 4096, localAvailable: true }];
  const controller = context.SpeciesExplorerNormalOffline.createSpeciesOfflineController({ state, detailPanel: detail, species,
    documentRef: { createElement: tag => new Element(tag) }, async fetchJson(url, request) {
      const call = { url, body: JSON.parse(request.body) }; calls.push(call);
      if (options.request) { const result = await options.request(call); if (result !== undefined) return result; }
      if (url.endsWith("/preview")) return { sourceScope: "scope", revision: "revision", editRevision: "stamp", files: structuredClone(files),
        downloadAvailable: state.workspaceStatus.connection === "online", hasPendingChanges: false, externalPublication: "not-performed" };
      return { complete: true, completed: [{ slot: "portrait.webp", bytes: 2000 }], stopped: null, externalPublication: "not-performed" };
    } });
  return { state, species, calls, files, controller, detail, open, get dialog() { return nodes(detail).find(node => node.tagName === "DIALOG"); },
    button: text => nodes(detail).find(node => node.tagName === "BUTTON" && node.textContent === text),
    async click(button) { await button.emit("click"); await settle(); } };
}

test("offline selection is available in normal read mode and opens without triggering any download", async () => {
  const f = fixture(); assert.equal(f.open.disabled, false); await f.click(f.open);
  assert.equal(f.dialog.open, true); assert.equal(f.calls.length, 1); assert.ok(f.calls[0].url.endsWith("/preview"));
  assert.match(f.dialog.textContent, /Artporträt · 2 KB/); assert.match(f.dialog.textContent, /Tonaufnahme · 4 KB · Bereits offline verfügbar/);
  assert.doesNotMatch(f.dialog.textContent, /sha256|schemaVersion|normal-|PRIVATE|project-cache/);
  assert.equal(f.button("Auswahl herunterladen").disabled, false);
});

test("only selected files download and a confirmed completion requires a new preview before another attempt", async () => {
  const f = fixture(); await f.click(f.open); await f.click(f.button("Auswahl herunterladen"));
  assert.deepEqual(f.calls[1].body, { sourceScope: "scope", expectedRevision: "revision", expectedEditRevision: "stamp", slots: ["portrait.webp"] });
  assert.match(f.dialog.textContent, /1 Artdatei ist vollständig offline gespeichert/);
  assert.equal(f.button("Auswahl herunterladen").disabled, true); assert.equal(f.calls.length, 2);
});

test("checkbox changes update size and an empty selection cannot download", async () => {
  const f = fixture(); await f.click(f.open);
  const inputs = nodes(f.dialog).filter(node => node.tagName === "INPUT");
  inputs[0].checked = false; await inputs[0].emit("change"); assert.equal(f.button("Auswahl herunterladen").disabled, true);
  inputs[1].checked = true; await inputs[1].emit("change"); assert.match(f.dialog.textContent, /1 ausgewählt · 4 KB/);
});

test("offline mode shows the selection and disables new downloads", async () => {
  const f = fixture(); f.state.workspaceStatus.connection = "offline"; await f.click(f.open);
  assert.match(f.dialog.textContent, /Neue Downloads benötigen eine Verbindung/); assert.equal(f.button("Auswahl herunterladen").disabled, true);
  assert.equal(f.open.disabled, false);
});

test("der gemeinsame Artporträt-Prompt wird auch offline aus der geöffneten Art erstellt", async () => {
  const enrichment = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const browser = vm.createContext({ AbortController });
  new vm.Script(enrichment).runInContext(browser);
  const detail = new Element(), edit = new Element("button"), sourceScope = "a".repeat(64);
  edit.dataset = { sharedMediaEdit: "portrait-file" };
  detail.append(edit);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope, revision: "revision", editRevision: "stamp" };
  const state = { workspace: "shared-project", selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope, connection: "offline", permissions: { canEdit: true } } };
  const calls = [];
  const controller = browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, species, detailPanel: detail,
    documentRef: { createElement: tag => new Element(tag) }, async fetchJson(url, request) {
      const action = url.split("/").at(-1);
      calls.push([action, JSON.parse(request.body)]);
      if (action === "status") return { modes: ["portrait-file"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
      assert.equal(action, "portrait-prompt");
      return { prompt: "Synthetischer Offline-Prompt", promptSha256: "b".repeat(64) };
    } });
  await edit.emit("click"); await settle();
  const button = nodes(detail).find(node => node.tagName === "BUTTON" && node.textContent === "Prompt erstellen");
  const prompt = nodes(detail).find(node => node["aria-label"] === "Erstellter Artporträt-Prompt");
  assert.equal(button.disabled, false);
  await button.emit("click"); await settle();
  assert.deepEqual(calls.at(-1), ["portrait-prompt", { sourceScope, expectedRevision: species.revision,
    expectedEditRevision: species.editRevision, additionalInstructions: "", portraitOptions: {} }]);
  assert.equal(prompt.value, "Synthetischer Offline-Prompt");
  assert.equal(prompt.hidden, false);
  state.workspaceStatus.permissions.canEdit = false;
  controller.stateChanged();
  assert.equal(prompt.hidden, true);
  assert.equal(button.disabled, true);
  await button.emit("click");
  assert.deepEqual(calls.map(([action]) => action), ["status", "portrait-prompt"]);
});

test("losing the connection after opening also disables download while preserving the visible selection", async () => {
  const f = fixture(); await f.click(f.open); assert.equal(f.button("Auswahl herunterladen").disabled, false);
  f.state.workspaceStatus.connection = "offline"; f.controller.stateChanged();
  assert.equal(f.dialog.open, true); assert.equal(f.button("Auswahl herunterladen").disabled, true);
  await f.click(f.button("Auswahl herunterladen")); assert.equal(f.calls.length, 1);
  f.state.workspaceStatus.connection = "online"; f.controller.stateChanged();
  assert.equal(f.button("Auswahl herunterladen").disabled, false); assert.equal(f.calls.length, 1);
});

test("a late preview after changing project or role cannot reopen the old selection", async () => {
  const gate = deferred(), f = fixture({ request: () => gate.promise });
  await f.click(f.open); f.state.workspaceStatus.user.role = "contributor"; f.controller.stateChanged();
  gate.resolve({ sourceScope: "scope", revision: "revision", editRevision: "stamp", files: [], downloadAvailable: true, externalPublication: "not-performed" }); await settle();
  assert.equal(f.dialog.open, false); assert.equal(f.open.hidden, true); assert.equal(f.button("Auswahl herunterladen").disabled, true);
});

test("uncertain or contradictory download answers do not claim local success or retry", async () => {
  const f = fixture({ request: call => call.url.endsWith("/download") ? { complete: true, completed: [], stopped: null, externalPublication: "not-performed" } : undefined });
  await f.click(f.open); await f.click(f.button("Auswahl herunterladen"));
  assert.match(f.dialog.textContent, /nicht eindeutig bestätigt/); assert.equal(f.calls.length, 2); assert.equal(f.button("Auswahl herunterladen").disabled, true);
});

test("partial completion preserves confirmed files, shows the remaining work and never repeats", async () => {
  const f = fixture({ request: call => call.url.endsWith("/download") ? { complete: false, completed: [], stopped: { slot: "portrait.webp" }, externalPublication: "not-performed" } : undefined });
  await f.click(f.open); await f.click(f.button("Auswahl herunterladen"));
  assert.match(f.dialog.textContent, /Die nächste Datei ist noch offen/); assert.equal(f.calls.length, 2);
});

test("a clear service or space error remains visible without exposing technical codes", async () => {
  const f = fixture({ request: call => call.url.endsWith("/download") ? { complete: false, completed: [],
    stopped: { slot: "portrait.webp", code: "normal_media_server_required", message: "Der Projektdienst unterstützt diese Artdateiablage noch nicht. Er muss zuerst aktualisiert werden." },
    externalPublication: "not-performed" } : undefined });
  await f.click(f.open); await f.click(f.button("Auswahl herunterladen"));
  assert.match(f.dialog.textContent, /Er muss zuerst aktualisiert werden/); assert.doesNotMatch(f.dialog.textContent, /normal_media_server_required/);
});

test("Artvorschlag displays a bound preview and keeps preparing, staging and synchronizing separate", async () => {
  const enrichment = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const browser = vm.createContext({ AbortController }); new vm.Script(enrichment).runInContext(browser);
  const detail = new Element(), open = new Element("button"); open.className = "species-enrichment-open"; detail.append(open);
  const sourceScope = "a".repeat(64), candidateId = "b".repeat(64), targetDataHash = "c".repeat(64);
  const changeId = "11111111-1111-4111-8111-111111111111", currentRevision = "22222222-2222-4222-8222-222222222222";
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope, revision: "revision", editRevision: "stamp" };
  const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: species.id, editMode: false,
    workspaceStatus: { sourceScope, connection: "online", permissions: { canEdit: true } } };
  const calls = []; let reloads = 0;
  const controller = browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, species, detailPanel: detail,
    documentRef: { createElement: tag => new Element(tag) }, loadData() { reloads++; }, async fetchJson(url, request) {
      const action = url.split("/").at(-1); calls.push([action, JSON.parse(request.body)]);
      if (action === "status") return { modes: ["missing"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
      if (action === "prepare") return { mode: "missing", complete: true, candidateId, targetDataHash, issues: [],
        changes: [{ field: "generated.Family", before: null, after: "<Strigidae>" },
          { field: "assets.files.map.jpg", before: null, after: { bytes: 2048, mimeType: "image/jpeg" } }] };
      if (action === "stage") return { candidateId, changeId, state: "queued", acceptedRevision: null };
      return { changeId, speciesId: species.id, currentRevision, confirmedFiles: 1, supersededFiles: 0 };
    } });
  const find = (tag, text) => nodes(detail).find(node => node.tagName === tag && (text === undefined || node.textContent === text));
  const click = async element => { await element.emit("click"); await settle(); };
  assert.equal(open.hidden, true);
  state.editMode = true; controller.stateChanged(); await click(open);
  assert.deepEqual(calls, [["status", { sourceScope }]]);
  await click(find("BUTTON", "Vorschlag vorbereiten"));
  assert.deepEqual(calls.at(-1), ["prepare", { sourceScope, mode: "missing", expectedRevision: "revision", expectedEditRevision: "stamp" }]);
  assert.match(find("DIALOG").textContent, /<Strigidae>/);
  const details = nodes(detail).find(node => node.tagName === "DETAILS" && node.textContent.includes("Verbreitungskarte · Vorschau"));
  details.open = true; await details.emit("toggle");
  assert.match(nodes(details).find(node => node.tagName === "IMG").src, /\/file\/map\.jpg\?scope=/);
  await click(find("BUTTON", "Zur Übernahme vormerken"));
  assert.deepEqual(calls.at(-1), ["stage", { sourceScope, candidateId, targetDataHash }]);
  assert.ok(!nodes(detail).some(node => node.tagName === "IMG" && node.src?.includes("/file/map.jpg")));
  await click(find("BUTTON", "Jetzt abgleichen"));
  assert.deepEqual(calls.at(-1), ["sync", { sourceScope, changeId }]);
  assert.match(find("DIALOG").textContent, /1 Artdatei bestätigt/);
  assert.equal(reloads, 0);
  await click(find("BUTTON", "Schließen"));
  assert.equal(reloads, 1);
});

test("gemeinsame Kartenpflege folgt dem Sicherungsstatus und ruft nie die lokale Wartung auf", async () => {
  const enrichment = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const browser = vm.createContext({ AbortController }); new vm.Script(enrichment).runInContext(browser);
  const detail = new Element(), open = new Element("button"); open.className = "species-enrichment-open"; detail.append(open);
  const buttons = ["delete", "restore"].map(action => Object.assign(new Element("button"), {
    dataset: { sharedMediaMaintenance: action, assetType: "map" }, classList: { toggle() {} },
  }));
  detail.append(...buttons);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: "fixture-revision" };
  const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope: species.sourceScope, connection: "online", permissions: { canEdit: true } } };
  const actions = [], confirmations = []; let confirm = false, reloads = 0;
  const controller = browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    documentRef: { createElement: tag => new Element(tag) }, async loadData() { reloads++; },
    async showQuickConfirm(options) { confirmations.push(options); return confirm; },
    async fetchJson(url, request) {
      const phase = url.split("/").at(-1), payload = JSON.parse(request.body);
      assert.match(url, /^\/api\/shared-project\/species\/fixture-owl\/media-maintenance\//);
      assert.equal(payload.expectedRevision, species.revision);
      assert.equal(payload.sourceScope, species.sourceScope);
      actions.push(phase);
      if (actions.length === 1) throw new Error("Projektverbindung vorübergehend gestört");
      if (phase === "status") return { revision: species.revision, availability: {
        map: { delete: true, restore: true }, sound: { delete: false, restore: false }, portrait: { delete: false, restore: false },
      } };
      if (phase === "preview") return { revision: species.revision, confirmation: "c".repeat(64), needsBackup: [] };
      assert.equal(payload.confirmation, "c".repeat(64));
      return { applied: true, speciesId: species.id, type: payload.type, action: payload.action };
    } });
  await settle(); assert.deepEqual(actions, ["status"]);
  assert.ok(buttons.every(button => button.disabled));
  controller.stateChanged();
  await settle();
  assert.ok(buttons.every(button => !button.disabled));
  assert.deepEqual(actions, ["status", "status"]);
  await buttons[0].emit("click"); await settle();
  assert.deepEqual(actions, ["status", "status"], "Abbrechen fordert keine Vorschau an");
  confirm = true;
  for (const button of buttons) { await button.emit("click"); await settle(); }
  assert.deepEqual(actions, ["status", "status", "preview", "save", "preview", "save"]);
  assert.deepEqual(confirmations.map(value => [value.confirmLabel, value.danger]), [["Löschen", true], ["Löschen", true], ["Wiederherstellen", false]]);
  assert.equal(reloads, 2);
  assert.match(state.notice, /Arbeitsfassung wiederhergestellt/);
});

test("Ablehnung der aktuellen Aufnahme sucht nur am erneut geladenen und bestätigten Stand weiter", async () => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const browser = vm.createContext({ AbortController });
  new vm.Script(source).runInContext(browser);
  const oldRevision = "11111111-1111-4111-8111-111111111111", newRevision = "22222222-2222-4222-8222-222222222222";
  for (const outcome of ["fresh", "unverified", "no-source"]) {
    const detail = new Element(), reject = new Element("button");
    const art = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: oldRevision, editRevision: "old" };
    reject.dataset = { sharedMediaMaintenance: "reject-source", assetType: "sound" };
    const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: art.id, editMode: true,
      workspaceStatus: { sourceScope: art.sourceScope, connection: "online", permissions: { canEdit: true } } };
    const calls = [], f = { state, documentRef: { createElement: tag => new Element(tag) },
      async showQuickConfirm(options) { assert.equal(options.confirmLabel, "Ablehnen und weitersuchen"); return true; },
      async fetchJson(url, request) {
        const phase = url.split("/").at(-1), payload = JSON.parse(request.body);
        calls.push([url.includes("/enrichment/") ? "enrichment" : "maintenance", phase, payload]);
        if (url.includes("/enrichment/")) {
          if (phase === "status") return { modes: outcome === "no-source" ? ["sound-file"] : ["nc-sounds"],
            busy: false, pending: null, candidate: null, hasPendingChanges: false };
          return { mode: "nc-sounds", complete: true, candidateId: null, targetDataHash: null, issues: [], changes: [] };
        }
        if (phase === "status") return { revision: payload.expectedRevision, availability: { map: { delete: false, restore: false },
          sound: { delete: true, restore: false, "reject-source": true }, portrait: { delete: false, restore: false } } };
        if (phase === "preview") return { revision: oldRevision, confirmation: "c".repeat(64), needsBackup: [] };
        return { applied: true, speciesId: art.id, action: "reject-source", type: "sound", revision: newRevision };
      },
    };
    let currentPanel;
    async function reload() {
      currentPanel = new Element();
      const edit = new Element("button"); edit.className = "species-enrichment-open"; currentPanel.append(edit);
      controller.dispose();
      browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ ...f, detailPanel: currentPanel,
        species: { ...art, revision: outcome === "unverified" ? "33333333-3333-4333-8333-333333333333" : newRevision, editRevision: "fresh" },
        loadData: reload });
    }
    const open = new Element("button"); open.className = "species-enrichment-open"; detail.append(open, reject);
    const controller = browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ ...f, detailPanel: detail, species: art, loadData: reload });
    await settle(); await reject.emit("click"); await settle();
    const timeline = calls.map(([kind, phase]) => `${kind}/${phase}`);
    assert.deepEqual(timeline, ["maintenance/status", "maintenance/preview", "maintenance/save",
      ...(outcome === "unverified" ? [] : ["enrichment/status"]), ...(outcome === "fresh" ? ["enrichment/prepare"] : [])]);
    if (outcome === "fresh") assert.deepEqual(calls.at(-1)[2], { sourceScope: art.sourceScope,
      expectedRevision: newRevision, expectedEditRevision: "fresh", mode: "nc-sounds" });
    if (outcome === "no-source") assert.match(currentPanel.textContent, /Xeno-Canto-Zugang/);
    assert.equal(state.sharedSoundFollowUp, undefined);
  }
});

test("Ablehnung eines Tonvorschlags im gemeinsamen Assistenten überspringt die Quelle und bindet die nächste Vorschau an die neue Fassung", async () => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  class SoundReviewElement extends Element {
    style = {};
    getBoundingClientRect() { return { left: 10, width: 200 }; }
  }
  const browser = vm.createContext({ AbortController });
  new vm.Script(source).runInContext(browser);
  const detail = new Element(), calls = [], skipped = [];
  const before = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64),
    revision: "11111111-1111-4111-8111-111111111111", editRevision: "before" };
  const after = { ...before, revision: "22222222-2222-4222-8222-222222222222", editRevision: "after" };
  const state = { workspace: "shared-project", selectedId: before.id, editMode: true,
    workspaceStatus: { sourceScope: before.sourceScope, connection: "online", permissions: { canEdit: true } } };
  const candidateId = "b".repeat(64), targetDataHash = "c".repeat(64), confirmation = "d".repeat(64);
  const proposal = { mode: "nc-sounds", complete: true, rejectableSound: true, candidateId, targetDataHash, issues: [],
    changes: [{ field: "assets.files.sound.mp3", before: null, after: { bytes: 4096, mimeType: "audio/mpeg" } },
      { field: "assets.files.spectrogram.webp", before: null, after: { bytes: 2048, mimeType: "image/webp" } }] };
  const receipt = { applied: true, speciesId: before.id, action: "reject-proposed-source", type: "sound", revision: after.revision };
  browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species: before,
    inlineModes: ["sound-file", "nc-sounds", "missing"], documentRef: { createElement: tag => new SoundReviewElement(tag) },
    onInlineSkip: kind => skipped.push(kind),
    async loadData() { state.species = [after]; },
    async fetchJson(url, request) {
      const phase = url.split("/").at(-1); calls.push([phase, JSON.parse(request.body)]);
      if (phase === "status") return { modes: ["sound-file", "nc-sounds", "missing"], busy: false, pending: null,
        candidate: state.species ? null : proposal, hasPendingChanges: false };
      if (phase === "preview") return { revision: before.revision, confirmation, needsBackup: [] };
      if (phase === "save") return receipt;
      if (phase === "prepare") return { ...proposal, candidateId: "e".repeat(64) };
      assert.fail("Kein ungeprüftes Übernehmen oder Abgleichen");
    },
  });
  await settle();
  const find = filter => nodes(detail).find(filter);
  const timeline = find(node => node.className === "new-species-review-spectrogram");
  const marker = timeline.querySelector(".asset-review-progress-marker");
  const player = find(node => node.tagName === "AUDIO" && node.src?.includes(candidateId));
  player.duration = 8; player.currentTime = 3;
  await player.emit("timeupdate");
  assert.equal(marker.style.left, "37.5%");
  await timeline.emit("click", { detail: 1, clientX: 160 });
  assert.equal(player.currentTime, 6);
  assert.equal(marker.style.left, "75%");
  await timeline.emit("keydown", { key: "ArrowRight" });
  assert.equal(player.currentTime, 6.1);
  const skip = find(node => node.textContent === "Überspringen / später manuell einfügen" && node.tagName === "BUTTON");
  assert.equal(skip.hidden, false);
  await skip.emit("click");
  assert.deepEqual(skipped, ["sound"]);
  const reject = nodes(detail).find(node => node.textContent === "Gefundenen Sound ablehnen und weiter suchen");
  assert.equal(reject.hidden, false);
  await reject.emit("click"); await settle();
  assert.deepEqual(calls.map(([phase]) => phase), ["status", "preview", "save", "status", "prepare"]);
  const proof = { sourceScope: before.sourceScope, expectedRevision: before.revision, type: "sound",
    action: "reject-proposed-source", candidateId, targetDataHash };
  assert.deepEqual(calls[1][1], proof);
  assert.deepEqual(calls[2][1], { ...proof, confirmation });
  assert.deepEqual(calls.at(-1)[1], { sourceScope: before.sourceScope, expectedRevision: after.revision, expectedEditRevision: "after", mode: "nc-sounds" });
  assert.equal(reject.hidden, false);
});

test("Tonquellenpflege im gemeinsamen Assistenten bindet Bestätigung, Wiederzulassen und Ersatzsuche an die jeweilige Fassung", async t => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  class MediaElement extends Element {
    setAttribute(name, value) {
      super.setAttribute(name, value);
      if (name.startsWith("data-")) {
        this.dataset ??= {};
        this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
      }
    }
  }
  for (const outcome of ["fresh", "cancelled", "role-change", "no-source", "no-current", "missing-readback", "offline-on-save", "lost-save-response", "failed-progress"]) await t.test(outcome, async () => {
    const browser = vm.createContext({ AbortController });
    new vm.Script(source).runInContext(browser);
    const detail = new MediaElement(), calls = [], receipts = [], retries = [];
    const sourceScope = "a".repeat(64), id = "fixture-owl";
    const revisions = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
    const record = revision => ({ id, germanName: "Testkauz", sourceScope, revision, editRevision: "stamp-" + revision[0],
      ...(outcome !== "no-current" && { assets: { sound: { url: "/bisher.mp3" } } }) });
    const permission = { sourceScope, connection: "online", permissions: { canEdit: true } };
    const state = { workspace: "shared-project", selectedId: id, editMode: true, workspaceStatus: permission, species: [record(revisions[0])] };
    let serverStep = 0, locked = false;
    const confirm = deferred();
    const modes = () => outcome === "no-source" && serverStep > 0 ? ["sound-file"] : ["sound-file", "nc-sounds"];
    const old = { mode: "nc-sounds", complete: true, candidateId: "b".repeat(64), targetDataHash: "c".repeat(64), issues: [],
      changes: [{ field: "assets.files.sound.mp3", before: null, after: { bytes: 4096, mimeType: "audio/mpeg" } }] };
    const controller = browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species: state.species[0],
      inlineModes: ["sound-file", "nc-sounds"], documentRef: { createElement: tag => new MediaElement(tag) },
      showQuickConfirm: () => confirm.promise, onBusyChange(value) { locked = value; },
      onReadbackRequired(notice) { retries.push(notice); controller.setNavigationBusy(true); },
      async onSynced(item, receipt) {
        receipts.push([item.revision, receipt.acceptedRevision]);
        return outcome !== "failed-progress";
      },
      async loadData() {
        if (outcome === "missing-readback") {
          state.species = []; state.selectedId = "";
          state.workspaceStatus = { available: false, permissions: {} };
        } else state.species = [record(revisions[serverStep])];
      },
      async fetchJson(url, request) {
        const phase = url.split("/").slice(-2).join("/"), body = JSON.parse(request.body);
        calls.push({ phase, body });
        if (phase === "enrichment/status") return { modes: modes(), busy: false, pending: null, hasPendingChanges: false, candidate: null };
        if (phase === "media-maintenance/status") return { revision: revisions[serverStep], availability: {
          map: { restore: false, delete: false }, portrait: { restore: false, delete: false },
          sound: { restore: false, delete: outcome !== "no-current", "reject-source": outcome !== "no-current" && serverStep === 0, "reset-rejections": serverStep === 1 },
        } };
        if (phase === "media-maintenance/preview") return { revision: revisions[serverStep], confirmation: "d".repeat(64), needsBackup: [] };
        if (phase === "media-maintenance/save") {
          assert.equal(body.expectedRevision, revisions[serverStep]);
          serverStep++;
          if (outcome === "offline-on-save") state.workspaceStatus = { ...permission, connection: "offline" };
          if (outcome === "lost-save-response") throw new TypeError("Failed to fetch");
          return { applied: true, speciesId: id, type: "sound", action: body.action, revision: revisions[serverStep], refreshRequired: true };
        }
        assert.equal(phase, "enrichment/prepare");
        return old;
      } });
    await settle();
    const find = text => nodes(detail).find(node => node.tagName === "BUTTON" && node.textContent === text);
    const reject = find("Aktuelle Tonquelle ablehnen"), reset = find("Abgelehnte Tonquellen wieder zulassen …");
    assert.equal(reject.hidden, outcome === "no-current");
    if (outcome === "no-current") {
      assert.equal(reject.disabled, true);
      assert.ok(nodes(detail).indexOf(reset) > nodes(detail).indexOf(find("Sound übernehmen")));
      return;
    }
    assert.equal(reject.disabled, false);
    assert.equal(reset.disabled, true);
    const note = nodes(detail).find(node => node.name === "notes");
    note.value = "  Eigene Tonnotiz  "; await note.emit("input");
    const click = reject.emit("click");
    await settle();
    assert.equal(locked, true);
    assert.equal(find("Datei prüfen").disabled, true);
    if (outcome === "role-change") { state.workspaceStatus = { ...permission, permissions: { canEdit: false } }; state.workspaceEpoch = 1; }
    confirm.resolve(outcome !== "cancelled");
    await click; await settle();
    const writes = () => calls.filter(({ phase }) => /media-maintenance\/(?:preview|save)$/.test(phase));
    const searches = () => calls.filter(({ phase }) => phase === "enrichment/prepare");
    if (outcome === "cancelled" || outcome === "role-change") {
      assert.deepEqual(writes(), []);
      assert.deepEqual(searches(), []);
      return;
    }
    const proof = { sourceScope, expectedRevision: revisions[0], type: "sound", action: "reject-source" };
    assert.deepEqual(writes().map(row => row.body), [proof, { ...proof, confirmation: "d".repeat(64) }]);
    assert.equal(note.value, "  Eigene Tonnotiz  ");
    if (outcome === "lost-save-response" || outcome === "failed-progress") {
      assert.equal(retries.length, 1);
      assert.equal(controller.hasPendingReadback(), false);
      assert.equal(reject.disabled, true);
      await reject.emit("click"); await settle();
      assert.equal(writes().length, 2);
      assert.deepEqual(searches(), []);
      return;
    }
    if (outcome === "missing-readback" || outcome === "offline-on-save") {
      assert.deepEqual(receipts, []);
      assert.deepEqual(searches(), []);
      assert.match(retries[0].notice, /manuell starten/);
      state.workspaceStatus = permission; state.selectedId = id;
      state.species = [record(revisions[0])];
      assert.equal(await controller.confirmInlineSync(), false);
      state.species = [record(revisions[1])];
      assert.equal(await controller.confirmInlineSync(), true);
      assert.deepEqual(receipts, [[revisions[1], revisions[1]]]);
      assert.equal(note.value, "  Eigene Tonnotiz  ");
    } else {
      assert.deepEqual(receipts, [[revisions[1], revisions[1]]]);
      assert.ok(calls.some(row => row.phase === "media-maintenance/status" && row.body.expectedRevision === revisions[1]));
    }
    if (outcome === "fresh") {
      assert.deepEqual(searches().map(row => row.body), [{ sourceScope, expectedRevision: revisions[1], expectedEditRevision: "stamp-2", mode: "nc-sounds" }]);
      assert.equal(reset.disabled, false);
      await reset.emit("click"); await settle();
      assert.equal(writes().length, 4);
      assert.equal(writes().at(-1).body.action, "reset-rejections");
      assert.equal(writes().at(-1).body.expectedRevision, revisions[1]);
      assert.deepEqual(receipts.at(-1), [revisions[2], revisions[2]]);
      assert.equal(searches().length, 1);
      assert.equal(note.value, "  Eigene Tonnotiz  ");
      assert.equal(find("Sound übernehmen").hidden, true);
    } else {
      assert.deepEqual(searches(), []);
      if (outcome === "no-source") assert.match(detail.textContent, /Xeno-Canto-Zugang/);
    }
  });
});

for (const [context, connection] of [["Artansicht", "online"], ["Artansicht", "offline"], ["Artassistent", "online"], ["Artassistent", "offline"]])
test(`gemeinsame Tierstimme übernimmt in ${context} ${connection} nur die gewählten Schnittabschnitte in eine Vorschau`, async () => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const browser = vm.createContext({ AbortController, URLSearchParams });
  new vm.Script(await readFile(new URL("./public/app-media.js", import.meta.url), "utf8")).runInContext(browser);
  new vm.Script(source).runInContext(browser);
  const detail = new Element(), trigger = new Element("button"); trigger.dataset = { sharedMediaEdit: "sound-file" }; detail.append(trigger);
  const species = { id: "fixture-owl", germanName: "Testkauz", source: "shared-project", sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp",
    assets: { sound: { url: "/fixture/current.mp3", availableOnline: true }, spectrogram: { url: "/fixture/spec.webp", availableOnline: true } } };
  const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope: species.sourceScope, connection, permissions: { canEdit: true } } };
  const calls = [];
  const inlineModes = context === "Artassistent" ? ["sound-file", "nc-sounds", "sound-trim"] : undefined;
  const mountEditor = inlineInputs => browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    inlineModes, inlineInputs,
    documentRef: { createElement: tag => new Element(tag) }, async loadData() {}, async fetchJson(url, request) {
      const phase = url.split("/").at(-1); calls.push([phase, JSON.parse(request.body)]);
      if (phase === "status") return { modes: ["sound-file", "sound-trim"], busy: false, pending: null, candidate: null, hasPendingChanges: false,
        ...(connection === "offline" ? { offlineSound: { sound: true, spectrogram: false } } : {}) };
      return { mode: "manual-media", complete: true, candidateId: "c".repeat(64), targetDataHash: "d".repeat(64),
        manualAssetSlot: "sound.mp3", manualSoundTrim: true, ...(connection === "offline" ? { savedOffline: true } : {}),
        issues: [], changes: [{ field: "assets.files.sound.mp3", before: null, after: { bytes: 612, mimeType: "audio/mpeg" } }] };
    } });
  const editor = mountEditor();
  if (!inlineModes) await trigger.emit("click");
  await settle();
  const select = nodes(detail).find(node => node.tagName === "SELECT");
  assert.deepEqual(select.children.map(node => node.value), ["sound-file", "sound-trim"]);
  const currentAudio = nodes(detail).find(node => node.className === "current-sound-audio");
  assert.equal(currentAudio.src, connection === "online" ? "/fixture/current.mp3"
    : `/api/shared-project/species/fixture-owl/normal-content/sound.mp3?scope=${species.sourceScope}&revision=revision&stamp=stamp&cache=local`);
  assert.equal(nodes(detail).find(node => node.className === "sound-editor-timeline").hidden, connection === "offline");
  assert.equal(nodes(detail).find(node => node.className === "sound-segment-editor").hidden, true);
  const trim = nodes(detail).find(node => node.textContent === "Aufnahme zuschneiden");
  assert.equal(trim.hidden, false);
  assert.equal(trim.disabled, false);
  await trim.emit("click");
  assert.equal(select.value, "sound-trim");
  assert.equal(nodes(detail).find(node => node.className === "sound-segment-editor").hidden, false);
  currentAudio.duration = 9.128;
  await currentAudio.emit("loadedmetadata");
  assert.equal(nodes(detail).find(node => node.className === "sound-segment-end").placeholder, "9.13");
  const start = nodes(detail).find(node => node.className === "sound-segment-start");
  const end = nodes(detail).find(node => node.className === "sound-segment-end");
  assert.equal(start.type, "text");
  await start.emit("focus");
  assert.equal(start.value, "");
  await start.emit("blur");
  assert.equal(start.value, "0");
  start.value = "1,25"; await start.emit("input");
  end.value = "falsch"; await end.emit("input");
  const preview = nodes(detail).find(node => node.textContent === "Schnittvorschau erstellen");
  await preview.emit("click"); await settle();
  assert.deepEqual(calls.map(([phase]) => phase), ["status"], "Ein ungültiges Ende darf nicht als Soundende übertragen werden");
  assert.ok(nodes(detail).some(node => node.textContent.includes("Abschnitt 1: Ende")));
  end.value = "2,75"; await end.emit("input");
  await nodes(detail).find(node => node.textContent === "Abschnitt hinzufügen").emit("click");
  assert.deepEqual(nodes(detail).filter(node => node.className === "sound-segment-start").map(node => node.value), ["1,25", "2,75"]);
  assert.equal(nodes(detail).filter(node => node.className === "sound-segment-end")[1].placeholder, "9.13");
  await preview.emit("click"); await settle();
  assert.deepEqual(calls.at(-1), ["prepare-trim", { sourceScope: species.sourceScope, expectedRevision: "revision",
    expectedEditRevision: "stamp", segments: [{ start: 1.25, end: 2.75 }, { start: 2.75, end: null }] }]);
  const stage = nodes(detail).find(node => node.textContent === "Schnitt zur Übernahme vormerken");
  assert.equal(stage.hidden, false);
  assert.equal(stage.disabled, connection === "offline");
  assert.equal(calls.length, 2);
  if (inlineModes) {
    const savedInputs = editor.captureInlineInputs();
    editor.dispose();
    detail.replaceChildren(trigger);
    mountEditor(savedInputs); await settle();
    assert.equal(nodes(detail).find(node => node.tagName === "SELECT").value, "sound-trim");
    assert.deepEqual(nodes(detail).filter(node => node.className === "sound-segment-start").map(node => node.value), ["1,25", "2,75"]);
    assert.deepEqual(nodes(detail).filter(node => node.className === "sound-segment-end").map(node => node.value), ["2,75", ""]);
    assert.deepEqual(calls.map(([phase]) => phase), ["status", "prepare-trim", "status"]);
  }
});

for (const [role, slot, editor] of [["map", "map.jpg", "map-file"], ["portrait", "portrait.webp", "portrait-file"]])
  test(`gemeinsamer Offline-Dialog zeigt ${role} nur aus der gebundenen Geräteablage`, async () => {
    const browser = vm.createContext({ AbortController, URLSearchParams });
    for (const name of ["app-media.js", "app-species-enrichment.js"])
      new vm.Script(await readFile(new URL(`./public/${name}`, import.meta.url), "utf8")).runInContext(browser);
    const detail = new Element(), trigger = new Element("button");
    trigger.dataset = { sharedMediaEdit: editor }; detail.append(trigger);
    const species = { id: "fixture-owl", germanName: "Testkauz", source: "shared-project",
      sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp",
      assets: { [role]: { url: "https://fixture.invalid/remote-original", availableOnline: true } } };
    const state = { workspace: "shared-project", selectedId: species.id, editMode: true,
      workspaceStatus: { sourceScope: species.sourceScope, connection: "offline", permissions: { canEdit: true } } };
    const candidateId = "c".repeat(64), expected = `/api/shared-project/species/fixture-owl/normal-content/${slot}?scope=${species.sourceScope}&revision=revision&stamp=stamp&cache=local`;
    let downloaded = false, candidate = null;
    browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
      documentRef: { createElement: tag => new Element(tag) }, async loadData() {},
      async fetchJson(url) {
        assert.match(url, /\/status$/);
        return { modes: [editor], busy: false, pending: null, candidate, hasPendingChanges: false,
          offlineImages: { map: false, portrait: false, [role]: downloaded } };
      } });
    const current = nodes(detail).find(node => node.className === "shared-current-media");
    const button = text => nodes(detail).find(node => node.tagName === "BUTTON" && node.textContent === text);
    await trigger.emit("click"); await settle();
    assert.equal(current.hidden, true);
    assert.ok(nodes(detail).every(node => node.src !== species.assets[role].url));
    await button("×").emit("click");
    downloaded = true;
    await trigger.emit("click"); await settle();
    assert.equal(current.hidden, false);
    assert.equal(nodes(current).find(node => node.tagName === "IMG").src, expected);
    await button("×").emit("click");
    candidate = { mode: "manual-media", complete: true, candidateId, targetDataHash: "d".repeat(64),
      manualAssetSlot: slot, issues: [], changes: [{ field: `assets.files.${slot}`, before: null, after: { bytes: 800, mimeType: "image/jpeg" } }] };
    await trigger.emit("click"); await settle();
    assert.equal(current.hidden, true, "Keine doppelte Anzeige des Originals");
    assert.deepEqual(nodes(detail).filter(node => node.tagName === "IMG" && node.src).map(node => node.src), [
      expected, `/api/shared-project/species/fixture-owl/enrichment/${candidateId}/file/${slot}?scope=${species.sourceScope}`,
    ]);
    assert.equal(button("Geprüften Vorschlag übernehmen").disabled, true);
  });

test("Direkte Tonsuche vergleicht nur die nächste Aufnahme und benötigt keine manuell eingetragenen Credits", async () => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const context = vm.createContext({ AbortController }); new vm.Script(source).runInContext(context);
  const detail = new Element(), trigger = new Element("button");
  trigger.dataset = { sharedMediaEdit: "sound-file" }; detail.append(trigger);
  const sourceScope = "a".repeat(64);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope, revision: "revision", editRevision: "stamp",
    assets: { sound: { url: "/fixture/old.mp3" } } };
  const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope, connection: "online", permissions: { canEdit: true } } };
  const calls = [];
  context.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    documentRef: { createElement: tag => new Element(tag) }, async fetchJson(url, request) {
      calls.push([url, JSON.parse(request.body)]);
      if (url.endsWith("/status")) return { modes: ["sound-file", "nc-sounds", "all"], busy: false, pending: null,
        candidate: null, hasPendingChanges: false };
      return { mode: "nc-sounds", complete: true, candidateId: null, targetDataHash: null, changes: [], issues: [] };
    } });
  await trigger.emit("click"); await settle();
  const search = nodes(detail).find(node => node.textContent === "Alternative suchen");
  assert.equal(search.hidden, false);
  await search.emit("click"); await settle();
  assert.deepEqual(calls.at(-1), ["/api/shared-project/species/fixture-owl/enrichment/prepare",
    { sourceScope, expectedRevision: "revision", expectedEditRevision: "stamp", mode: "nc-sounds" }]);
  assert.deepEqual(calls.map(([url]) => url.split("/").at(-1)), ["status", "prepare"]);
});

test("Fachdaten-Suche im Artassistenten bleibt auf genau diese Art und den Datenmodus begrenzt", async () => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const context = vm.createContext({ AbortController }); new vm.Script(source).runInContext(context);
  const detail = new Element(), sourceScope = "a".repeat(64);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope, revision: "revision", editRevision: "stamp" };
  const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope, connection: "online", permissions: { canEdit: true } } };
  const calls = [];
  context.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    inlineModes: ["portrait-file", "data-only"], documentRef: { createElement: tag => new Element(tag) }, async fetchJson(url, request) {
      calls.push([url, JSON.parse(request.body)]);
      if (url.endsWith("/status")) return { modes: ["portrait-file", "data-only", "all"], busy: false, pending: null,
        candidate: null, hasPendingChanges: false };
      return { mode: "data-only", complete: true, candidateId: "b".repeat(64), targetDataHash: "c".repeat(64), issues: [],
        changes: [{ field: "generated.Family", before: null, after: "Strigidae" }] };
    } });
  await settle();
  const search = nodes(detail).find(node => node.textContent === "Fachdaten automatisch suchen" && node.tagName === "BUTTON");
  assert.equal(search.disabled, false);
  await search.emit("click"); await settle();
  assert.deepEqual(calls.at(-1), ["/api/shared-project/species/fixture-owl/enrichment/prepare",
    { sourceScope, expectedRevision: "revision", expectedEditRevision: "stamp", mode: "data-only" }]);
  assert.deepEqual(calls.map(([url]) => url.split("/").at(-1)), ["status", "prepare"]);
  assert.ok(nodes(detail).some(node => node.textContent === "Strigidae"));
});

test("automatischer Vorschlag im Assistenten lässt das Dateifeld stehen und sendet keine Übernahme", async t => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const sourceScope = "a".repeat(64), candidateId = "b".repeat(64), targetDataHash = "c".repeat(64);
  const candidate = { mode: "data-only", complete: true, candidateId, targetDataHash, issues: [],
    changes: [{ field: "generated.Family", before: null, after: "Strigidae" }] };
  for (const [name, overrides, expected] of [
    ["Fachdaten", {}, "data-only"],
    ["Verspätete Antwort nach Abbruch", { cancelledPrepare: true }, "data-only"],
    ["Verbreitungskarte", {}, "manual-maps"],
    ["Tierstimme", {}, "nc-sounds"],
    ["Tierstimme wartet auf Ende der Navigation", { navigationBusy: true }, "nc-sounds"],
    ["Vorschlag bereits vorhanden", { candidate }, null],
    ["Änderungen warten", { hasPendingChanges: true }, null],
    ["Dienst beschäftigt", { busy: true }, null],
    ["Anbieter nicht verfügbar", { modes: ["portrait-file"] }, null],
    ["Projektwechsel während des Abrufs", { changeScope: true }, null],
    ["Offline", { connection: "offline" }, null],
  ]) await t.test(name, async () => {
    const context = vm.createContext({ AbortController }); new vm.Script(source).runInContext(context);
    const detail = new Element(), automaticMode = expected ?? "data-only";
    const manualMode = { "data-only": "portrait-file", "manual-maps": "map-file", "nc-sounds": "sound-file" }[automaticMode];
    const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope, revision: "revision", editRevision: "stamp" };
    const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: species.id, editMode: true,
      workspaceStatus: { sourceScope, connection: overrides.connection ?? "online", permissions: { canEdit: true } } };
    const calls = [], requests = [], automaticStarts = [];
    let releasePrepare, prepareSignal;
    const controller = context.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
      inlineModes: [manualMode, automaticMode], inlineAutomaticMode: automaticMode, documentRef: { createElement: tag => new Element(tag) },
      onAutomaticLookupStarted: mode => automaticStarts.push(mode),
      async fetchJson(url, request) {
        const action = url.split("/").at(-1); calls.push(action); requests.push(JSON.parse(request.body));
        if (action === "status") {
          if (overrides.changeScope) state.workspaceStatus.sourceScope = "d".repeat(64);
          return { modes: [manualMode, automaticMode], busy: false, candidate: null, pending: null, hasPendingChanges: false, ...overrides };
        }
        assert.equal(action, "prepare");
        if (overrides.cancelledPrepare) {
          prepareSignal = request.signal;
          await new Promise(resolve => { releasePrepare = resolve; });
        }
        return { ...candidate, mode: automaticMode };
      } });
    if (overrides.navigationBusy) {
      controller.setNavigationBusy(true);
      await settle();
      assert.deepEqual(calls, ["status"]);
      assert.deepEqual(automaticStarts, []);
      controller.setNavigationBusy(false);
    }
    await settle();
    assert.deepEqual(calls, expected ? ["status", "prepare"] : ["status"]);
    assert.deepEqual(automaticStarts, expected ? [expected] : []);
    if (expected) {
      assert.deepEqual(requests.at(-1), { sourceScope, expectedRevision: "revision", expectedEditRevision: "stamp", mode: expected });
      if (overrides.cancelledPrepare) {
        const cancel = nodes(detail).find(node => node.textContent === "Vorbereitung abbrechen");
        await cancel.emit("click");
        assert.equal(prepareSignal.aborted, true);
        releasePrepare();
        await settle();
        assert.ok(nodes(detail).some(node => node.textContent === "Vorbereitung abgebrochen."));
        assert.ok(nodes(detail).every(node => node.textContent !== "Strigidae"));
        return;
      }
      assert.ok(nodes(detail).some(node => node.textContent === "Strigidae"));
      assert.ok(nodes(detail).some(node => node.tagName === "SELECT" && node.value === manualMode));
    }
  });
});

for (const kind of ["Karte", "Tierstimme"]) test(`${kind} behält Dateien und Eingaben beim Schrittwechsel ohne alten Vorschlag oder erneuten Download`, async () => {
  const enrichment = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const audio = kind === "Tierstimme", manualMode = audio ? "sound-file" : "map-file";
  const applyLabel = audio ? "Sound übernehmen" : "Karte übernehmen";
  const automaticMode = audio ? "nc-sounds" : "manual-maps", slot = audio ? "sound.mp3" : "map.jpg";
  const file = { name: audio ? "wild.mp3" : "T123A456.png", size: 2048, type: audio ? "audio/mpeg" : "image/png" };
  const calls = [], readFiles = [];
  const browser = vm.createContext({ AbortController, SpeciesExplorerEditorFiles: { async fileToBase64(value) {
    readFiles.push(value); return "bWVkaXVt";
  } } });
  new vm.Script(enrichment).runInContext(browser);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp",
    iucn: { assessmentId: 456 } };
  const state = { workspace: "shared-project", selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope: species.sourceScope, connection: "online", permissions: { canEdit: true } } };
  const preview = { mode: "manual-media", complete: true, candidateId: "b".repeat(64), targetDataHash: "c".repeat(64),
    manualAssetSlot: slot, issues: [], changes: [{ field: `assets.files.${slot}`, before: null, after: { bytes: 2048, mimeType: file.type } }] };
  const phases = () => calls.map(entry => entry.action);
  const mount = async (inlineInputs, item = species) => {
    const detail = new Element();
    const controller = browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species: item,
      inlineModes: [manualMode, automaticMode], inlineAutomaticMode: inlineInputs ? automaticMode : undefined,
      inlineInputs, documentRef: { createElement: tag => new Element(tag) },
      async fetchJson(url, request) {
        const action = url.split("/").at(-1);
        calls.push({ action, body: JSON.parse(request.body) });
        if (action === "status") return { modes: [manualMode, automaticMode], busy: false, pending: null, candidate: preview, hasPendingChanges: false };
        assert.equal(action, audio ? "prepare-manual-sound" : "prepare-manual");
        return preview;
      } });
    await settle();
    const button = text => nodes(detail).find(node => node.tagName === "BUTTON" && node.textContent === text);
    const field = caption => nodes(detail).find(node => node.tagName === "LABEL" && node.children[0]?.textContent === caption).children[1];
    const credits = Object.fromEntries(nodes(detail).filter(node => node.name).map(node => [node.name, node]));
    return { controller, detail, button, field, credits };
  };
  const first = await mount();
  const picker = nodes(first.detail).find(node => node.type === "file");
  picker.files = [file]; await picker.emit("change"); await settle();
  const source = audio ? "Herkunft der Datei" : "Kartenquelle oder direkter JPEG-Link";
  first.field(source).value = "Eigene Quelle";
  await first.field(source).emit("input");
  first.field("Grund der Übernahme").value = "  Redaktioneller Grund  ";
  if (audio) {
    first.credits.recordist.value = "Aufnahme von Niko";
    first.credits.url.value = "https://example.org/aufnahme";
    first.credits.license.value = "https://creativecommons.org/licenses/by/4.0/";
    first.credits.notes.value = "  Erste Zeile\n Zweite Zeile  ";
  }
  const snapshot = first.controller.captureInlineInputs();
  assert.equal(snapshot.file, file);
  assert.equal(snapshot.candidateId, null);
  first.controller.dispose();

  calls.length = 0; readFiles.length = 0;
  const second = await mount(snapshot);
  assert.deepEqual(phases(), ["status"]);
  assert.deepEqual(readFiles, []);
  assert.match(second.detail.textContent, new RegExp(file.name.replace(".", "\\.")));
  assert.equal(second.field(source).value, "Eigene Quelle");
  assert.equal(second.field("Grund der Übernahme").value, "  Redaktioneller Grund  ");
  assert.equal(second.button(applyLabel).hidden, true);
  if (audio) assert.equal(second.credits.notes.value, "  Erste Zeile\n Zweite Zeile  ");

  second.controller.setNavigationBusy(true);
  await second.button("Datei prüfen").emit("click");
  assert.deepEqual(phases(), ["status"]);
  second.controller.setNavigationBusy(false);
  await second.button("Datei prüfen").emit("click"); await settle();
  assert.deepEqual(readFiles, [file]);
  assert.equal(calls.at(-1).body.originalName, file.name);
  assert.equal(calls.at(-1).body.reason, "Redaktioneller Grund");
  assert.equal(second.button(applyLabel).hidden, false);
  const checkedSnapshot = second.controller.captureInlineInputs();
  second.controller.dispose();
  const same = await mount(checkedSnapshot);
  assert.equal(same.button(applyLabel).hidden, false);
  assert.deepEqual(phases(), ["status", audio ? "prepare-manual-sound" : "prepare-manual", "status"]);
  same.controller.dispose();

  if (!audio) {
    calls.length = 0; readFiles.length = 0;
    const rebound = await mount(snapshot, { ...species, revision: "new-revision", iucn: { assessmentId: 999 } });
    await rebound.button("Datei prüfen").emit("click"); await settle();
    assert.match(rebound.detail.textContent, /anderen Bewertung/);
    assert.deepEqual(phases(), ["status"]);
    assert.deepEqual(readFiles, []);
  }
});

test("Bestätigter Medienabgleich wird nach fehlendem Bestandsabruf anhand der Quittung beendet", async () => {
  const enrichment = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const browser = vm.createContext({ AbortController });
  new vm.Script(enrichment).runInContext(browser);
  const id = "fixture-owl", sourceScope = "a".repeat(64);
  const species = { id, germanName: "Testkauz", sourceScope, revision: "revision", editRevision: "stamp" };
  const status = { sourceScope, connection: "online", permissions: { canEdit: true } };
  const state = { workspace: "shared-project", selectedId: id, editMode: true, workspaceStatus: status, species: [species] };
  const candidateId = "b".repeat(64), changeId = "11111111-1111-4111-8111-111111111111";
  const currentRevision = "22222222-2222-4222-8222-222222222222", receipts = [], phases = [];
  const detail = new Element();
  const controller = browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    inlineModes: ["map-file", "manual-maps"], documentRef: { createElement: tag => new Element(tag) },
    async loadData() {
      state.workspaceStatus = { available: false, permissions: {} }; state.selectedId = ""; state.species = [];
    },
    onSynced(fresh, receipt) { receipts.push([fresh, receipt]); },
    async fetchJson(url) {
      const phase = url.split("/").at(-1); phases.push(phase);
      if (phase === "status") return { modes: ["map-file"], busy: false, pending: null, hasPendingChanges: false,
        candidate: { mode: "manual-media", complete: true, candidateId, targetDataHash: "c".repeat(64), manualAssetSlot: "map.jpg",
          issues: [], changes: [{ field: "assets.files.map.jpg", before: null, after: { bytes: 800, mimeType: "image/jpeg" } }] } };
      if (phase === "stage") return { changeId, candidateId, state: "queued", acceptedRevision: null };
      assert.equal(phase, "sync");
      return { changeId, speciesId: id, currentRevision, acceptedRevision: currentRevision, confirmedFiles: 1, supersededFiles: 0 };
    } });
  await settle();
  await nodes(detail).find(node => node.textContent === "Karte übernehmen").emit("click"); await settle();
  assert.deepEqual(phases, ["status", "stage", "sync"]);
  assert.equal(await controller.confirmInlineSync(), false);
  const fresh = { ...species, revision: currentRevision, editRevision: "new-stamp" };
  state.workspaceStatus = status; state.selectedId = id;
  state.species = [species, { ...fresh, sourceScope: "d".repeat(64) }];
  assert.equal(await controller.confirmInlineSync(), false);
  state.species = [fresh];
  assert.equal(await controller.confirmInlineSync(), true);
  assert.equal(receipts[0][0], fresh);
  assert.equal(receipts[0][1].acceptedRevision, currentRevision);
  assert.equal(await controller.confirmInlineSync(), false);
  assert.deepEqual(phases, ["status", "stage", "sync"]);
});

test("Artporträt behält Datei, Rohtext und erweiterte Bildvorgaben in demselben Assistenten", async () => {
  const enrichment = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const file = { name: "porträt.webp", type: "image/webp", size: 2048 };
  const rawOptions = { crop: "detail", detailSubject: "  Pfote  ", expanded: true, classOptions: { fur: "short" } };
  const calls = [], editors = [];
  const browser = vm.createContext({ AbortController, SpeciesExplorerEditorFiles: { async fileToBase64(value) {
    assert.equal(value, file); return "YmlsZA==";
  } }, SpeciesExplorerPortraitOptions: { createPortraitOptionsController({ host, className, onChange }) {
    const editor = { host, className, value: null, edit(value) { this.value = value; onChange(); }, reset() { this.value = null; }, setBusy() {},
      captureDraft() { return this.value; }, restoreDraft(value) { this.value = value; },
      validate() { return { valid: true, errors: [] }; }, getValue() { return { ...this.value, detailSubject: this.value.detailSubject.trim() }; } };
    editors.push(editor);
    return editor;
  } } });
  new vm.Script(enrichment).runInContext(browser);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp",
    taxonomy: { className: "Unbekannt" } };
  const state = { workspace: "shared-project", selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope: species.sourceScope, connection: "online", permissions: { canEdit: true } } };
  const mount = async inlineInputs => {
    const detail = new Element(), pending = [];
    let skipped = false;
    const controller = browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
      inlineModes: ["portrait-file"], inlinePortraitTaxonomyClass: "Aves", inlineInputs, documentRef: { createElement: tag => new Element(tag) },
      onInlinePortraitPending(value) { pending.push(value); },
      onInlinePortraitSkip() { skipped = true; },
      async fetchJson(url, request) {
        const action = url.split("/").at(-1);
        calls.push({ action, body: JSON.parse(request.body) });
        if (action === "status") return { modes: ["portrait-file"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
        if (action === "portrait-prompt") return { prompt: "Geprüfter Prompt für den Testkauz", promptSha256: "b".repeat(64) };
        assert.equal(action, "prepare-manual");
        return { mode: "manual-media", complete: false, candidateId: null, targetDataHash: null, issues: [], changes: [] };
      } });
    await settle();
    return { detail, controller, instructions: nodes(detail).find(node => node.className === "portrait-instructions-field").children[1],
      prompt: nodes(detail).find(node => node["aria-label"] === "Erstellter Artporträt-Prompt"),
      pending, get skipped() { return skipped; },
      click: async label => { await nodes(detail).find(node => node.tagName === "BUTTON" && node.textContent === label).emit("click"); await settle(); } };
  };
  const first = await mount();
  assert.deepEqual(first.pending, [false]);
  const picker = nodes(first.detail).find(node => node.type === "file");
  picker.files = [file]; await picker.emit("change");
  assert.deepEqual(first.pending, [false, true]);
  first.instructions.value = "  Natürliches Licht  "; await first.instructions.emit("input");
  editors.at(-1).edit(rawOptions);
  assert.equal(editors.at(-1).className, "Aves");
  assert.equal(editors.at(-1).host.className, "new-species-portrait-options-host");
  assert.ok(!nodes(first.detail).some(node => node.textContent === "Artporträt-Prompt" && node.tagName === "SUMMARY"));
  await first.click("Portrait-Prompt erstellen");
  assert.equal(first.prompt.tagName, "PRE");
  assert.equal(first.prompt.hidden, false);
  const snapshot = first.controller.captureInlineInputs();
  first.controller.dispose();
  const second = await mount(snapshot);
  assert.deepEqual(second.pending, [true]);
  assert.equal(second.instructions.value, "  Natürliches Licht  ");
  assert.equal(editors.at(-1).value, rawOptions);
  assert.match(second.detail.textContent, /porträt\.webp/);
  assert.equal(second.prompt.textContent, first.prompt.textContent);
  assert.deepEqual(calls.map(entry => entry.action), ["status", "portrait-prompt", "status"]);
  const source = nodes(second.detail).find(node => node.tagName === "LABEL" && node.children[0]?.textContent === "Herkunft der Datei");
  assert.equal(source.hidden, true);
  await second.click("Bild prüfen");
  assert.equal(calls.at(-1).body.source, "Manuell importiert");
  assert.equal(calls.at(-1).body.originalName, file.name);
  assert.equal(calls.at(-1).body.additionalInstructions, "Natürliches Licht");
  assert.equal(calls.at(-1).body.portraitOptions.detailSubject, "Pfote");
  await second.click("Artporträt überspringen");
  assert.equal(second.skipped, true);
  assert.deepEqual(second.pending, [true, false]);
  assert.equal(second.controller.captureInlineInputs().file, null);
  assert.deepEqual(calls.map(entry => entry.action), ["status", "portrait-prompt", "status", "prepare-manual"]);
});

test("Artporträt bleibt bei Übernahme sichtbar und wird nach bestätigtem Rücklesen als gespeicherte Datei dargestellt", async () => {
  const enrichment = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const browser = vm.createContext({ AbortController, SpeciesExplorerEditorFiles: { async fileToBase64() { return "YmlsZA=="; } } });
  new vm.Script(enrichment).runInContext(browser);
  const id = "fixture-owl", sourceScope = "a".repeat(64);
  const candidateId = "b".repeat(64), changeId = "11111111-1111-4111-8111-111111111111";
  const currentRevision = "22222222-2222-4222-8222-222222222222";
  const species = { id, germanName: "Testkauz", sourceScope, revision: "revision", editRevision: "stamp" };
  const scope = { sourceScope, connection: "online", permissions: { canEdit: true } };
  const state = { workspace: "shared-project", selectedId: id, editMode: true, workspaceStatus: scope, species: [species] };
  const detail = new Element(), upload = deferred(), calls = [], pending = [];
  let skipped = false;
  const controller = browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    inlineModes: ["portrait-file"], documentRef: { createElement: tag => new Element(tag) }, async loadData() {},
    onInlinePortraitPending(value) { pending.push(value); },
    onInlinePortraitSkip() { skipped = true; },
    async fetchJson(url, request) {
      const action = url.split("/").at(-1);
      calls.push(action);
      if (action === "status") return { modes: ["portrait-file"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
      if (action === "prepare-manual") {
        assert.equal(JSON.parse(request.body).source, "Manuell importiert");
        return { mode: "manual-media", candidateId, targetDataHash: "c".repeat(64), manualAssetSlot: "portrait.webp", complete: true,
          issues: [], changes: [{ field: "assets.files.portrait.webp", before: null, after: { bytes: 1000 } }] };
      }
      if (action === "stage") return { candidateId, changeId, state: "queued", acceptedRevision: null };
      assert.equal(action, "sync");
      await upload.promise;
      return { changeId, speciesId: id, currentRevision, acceptedRevision: currentRevision, confirmedFiles: 1, supersededFiles: 0 };
    } });
  await settle();
  const image = () => nodes(detail).find(node => node.tagName === "IMG" && node.src);
  const button = label => nodes(detail).find(node => node.tagName === "BUTTON" && node.textContent === label);
  const file = { name: "porträt.webp", type: "image/webp", size: 2048 };
  const picker = nodes(detail).find(node => node.type === "file");
  picker.files = [file]; await picker.emit("change");
  await button("Bild prüfen").emit("click"); await settle();
  const preview = image();
  assert.match(preview.src, /\/file\/portrait\.webp\?scope=/);
  await button("Geprüften Vorschlag übernehmen").emit("click"); await settle();
  assert.deepEqual(calls, ["status", "prepare-manual", "stage", "sync"]);
  assert.equal(image(), preview);
  assert.equal(button("Artporträt überspringen").disabled, true);
  await button("Artporträt überspringen").emit("click");
  assert.equal(skipped, false);
  upload.resolve(); await settle();
  assert.equal(image(), preview);
  assert.equal(controller.captureInlineInputs().file, file);
  assert.deepEqual(pending, [false, true]);
  assert.equal(await controller.confirmInlineSync(), false);
  state.species = [{ ...species, revision: currentRevision }];
  assert.equal(await controller.confirmInlineSync(), false);
  assert.equal(image(), preview);
  state.species = [{ ...species, revision: currentRevision, assets: { portrait: { url: "/fixture/confirmed-portrait.webp" } } }];
  assert.equal(await controller.confirmInlineSync(), true);
  assert.deepEqual(pending, [false, true, false]);
  assert.equal(button("Artporträt überspringen").hidden, true);
  assert.equal(image().src, "/fixture/confirmed-portrait.webp");
  assert.match(detail.textContent, /1 Artdatei bestätigt/);
});

test("gemeinsame Tierstimme sendet die vollständigen Quellenangaben und verlangt nur die Pflichtfelder", async () => {
  const enrichment = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const browser = vm.createContext({ AbortController, SpeciesExplorerEditorFiles: { async fileToBase64() { return "bGlrZQ=="; } } });
  new vm.Script(enrichment).runInContext(browser);
  const detail = new Element(), open = new Element("button");
  open.dataset = { sharedMediaEdit: "sound-file" }; detail.append(open);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp",
    credits: { recordist: "Bisheriger Urheber", license: "https://example.org/bisherige-lizenz", url: "https://example.org/bisherige-aufnahme" } };
  const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope: species.sourceScope, connection: "online", permissions: { canEdit: true } } };
  const calls = [];
  browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ detailPanel: detail, species, state,
    documentRef: { createElement: tag => new Element(tag) }, async fetchJson(url, request) {
      const action = url.split("/").at(-1); calls.push([action, JSON.parse(request.body)]);
      if (action === "status") return { modes: ["sound-file"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
      return { mode: "manual-media", complete: true, candidateId: null, targetDataHash: null, issues: [], changes: [] };
    } });
  const click = async element => { await element.emit("click"); await settle(); };
  await click(open);
  const dialog = nodes(detail).find(node => node.tagName === "DIALOG"), all = nodes(dialog);
  const file = all.find(node => node.type === "file");
  file.files = [{ name: "aufnahme.mp3", size: 256 }];
  await file.emit("change");
  for (const label of ["Herkunft der Datei", "Grund der Übernahme"]) {
    all.find(node => node.tagName === "LABEL" && node.children[0]?.textContent === label).children[1].value = "Synthetischer Nachweis";
  }
  const form = Object.fromEntries(all.filter(node => node.name).map(node => [node.name, node]));
  assert.match(dialog.textContent, /Bisheriger Urheber/);
  assert.match(dialog.textContent, /bisherige-lizenz/);
  assert.equal(form.recordist.value, "");
  assert.equal(form.license.value, "");
  assert.equal(form.url.value, "");
  form.recordist.value = "Probenautor";
  form.license.value = "https://creativecommons.org/licenses/by/4.0/";
  const verify = all.find(node => node.tagName === "BUTTON" && node.textContent === "Datei prüfen");
  await click(verify);
  assert.match(dialog.textContent, /Bitte Urheber, Lizenzlink und Link zur Originalaufnahme eingeben/);
  assert.equal(calls.length, 1);

  form.url.value = "https://example.org/ton";
  await click(verify);
  assert.deepEqual(calls.at(-1)[1].soundCredits, { recordist: "Probenautor", license: form.license.value, url: form.url.value,
    country: "", location: "", quality: "", notes: "" });
  assert.equal(form.notes.tagName, "TEXTAREA");
  for (const [key, value] of Object.entries({ country: "Deutschland", location: "Wald", quality: "A", notes: "Ruf\nZwei Folgen" })) form[key].value = value;
  await click(verify);
  assert.deepEqual(calls.at(-1)[1].soundCredits, { recordist: "Probenautor", license: form.license.value, url: form.url.value,
    country: "Deutschland", location: "Wald", quality: "A", notes: "Ruf\nZwei Folgen" });
});

test("Medienknöpfe öffnen den gewählten Dateityp und übernehmen erst nach ausdrücklicher Vorschau-Bestätigung", async () => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  for (const [mode, slot, endpoint, title, kind] of [["portrait-file", "portrait.webp", "prepare-manual", "Artporträt bearbeiten", "portrait"],
    ["map-file", "map.jpg", "prepare-manual", "Verbreitungskarte bearbeiten", "map"],
    ["sound-file", "sound.mp3", "prepare-manual-sound", "Tierstimme bearbeiten", "sound"]]) {
    const portraitOptions = { scene: { timeOfDay: "day" } };
    const context = vm.createContext({ AbortController, SpeciesExplorerEditorFiles: { async fileToBase64() { return "bGlrZQ=="; } },
      SpeciesExplorerPortraitOptions: { createPortraitOptionsController: () => ({
        getValue: () => portraitOptions, validate: () => ({ errors: [] }), reset() {}, setBusy() {},
      }) },
      SpeciesExplorerMedia: { projectMediaUrl: (species, role) => `/bound/${species.revision}/${role}` } });
    new vm.Script(source).runInContext(context);
    const detail = new Element(), trigger = new Element("button"); trigger.dataset = { sharedMediaEdit: mode }; detail.append(trigger);
    const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp" };
    const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: species.id, editMode: true,
      workspaceStatus: { sourceScope: species.sourceScope, connection: "online", permissions: { canEdit: true } } };
    const calls = [];
    const candidateId = "b".repeat(64), targetDataHash = "c".repeat(64);
    const changeId = "11111111-1111-4111-8111-111111111111", currentRevision = "22222222-2222-4222-8222-222222222222";
    context.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
      documentRef: { createElement: tag => new Element(tag) }, async loadData() {}, async fetchJson(url, request) {
        const action = url.split("/").at(-1); calls.push([action, JSON.parse(request.body)]);
        if (action === "status") return { modes: ["missing", "portrait-file", "map-file", "sound-file"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
        if (action === endpoint) return { mode: "manual-media", complete: true, candidateId, targetDataHash, issues: [],
          changes: [{ field: `assets.files.${slot}`, before: null, after: { bytes: 2048, mimeType: "fixture" } },
            ...(kind === "sound" ? [{ field: "assets.files.spectrogram.webp", before: null, after: { bytes: 2048, mimeType: "fixture" } }] : [])] };
        if (action === "stage") return { candidateId, changeId, state: "queued", acceptedRevision: null };
        return { changeId, speciesId: species.id, currentRevision, confirmedFiles: 1, supersededFiles: 0 };
      } });
    const click = async element => { await element.emit("click"); await settle(); };
    await click(trigger);
    const mediaDialog = nodes(detail).find(node => node.tagName === "DIALOG");
    const button = label => nodes(mediaDialog).find(node => node.tagName === "BUTTON" && node.textContent === label);
    assert.equal(mediaDialog["aria-label"], title);
    assert.equal(nodes(mediaDialog).find(node => node.tagName === "HEADER").className, "edit-dialog-header");
    assert.equal(button("×").className, "edit-close");
    assert.equal(button("Datei prüfen").className, "edit-preview-button");
    assert.equal(button("Geprüften Vorschlag übernehmen").className, "edit-save-button");
    const currentImage = nodes(mediaDialog).find(node => node.className === "shared-current-media");
    assert.equal(currentImage.hidden, kind === "sound");
    if (kind !== "sound") assert.ok(nodes(currentImage).some(node => node.src === `/bound/revision/${kind}`));
    const inputs = nodes(mediaDialog).filter(node => node.tagName === "INPUT");
    const fileZone = nodes(mediaDialog).find(node => node.className === "map-file-field");
    const dropped = { name: mode === "sound-file" ? "fixture.mp3" : "fixture.jpg", size: 2048,
      type: mode === "sound-file" ? "audio/mpeg" : "image/jpeg" };
    await fileZone.emit("drop", { dataTransfer: { files: [dropped] } });
    assert.match(fileZone.textContent, new RegExp(dropped.name.replace(".", "\\.")));
    if (kind !== "map") {
      assert.deepEqual(calls.map(([action]) => action), ["status"]);
      inputs.slice(1).forEach(node => { node.value = "Synthetischer Nachweis"; });
      await click(button("Datei prüfen"));
    }
    assert.equal(calls.at(-1)[0], endpoint); assert.equal(calls.at(-1)[1].slot, slot);
    assert.equal(calls.at(-1)[1].originalName, dropped.name);
    assert.deepEqual(calls.map(([action]) => action), ["status", endpoint]);
    assert.equal(currentImage.hidden, true, "the compared original is shown only once");
    const compare = nodes(mediaDialog).find(node => node.className === `${kind}-compare-grid`);
    assert.equal(compare.children.length, 2);
    assert.ok(nodes(compare.children[0]).some(node => node.src === `/bound/revision/${kind}`));
    assert.ok(nodes(compare.children[1]).some(node => node.src?.includes(`/enrichment/${candidateId}/file/${slot}?scope=`)));
    if (kind === "sound") {
      assert.ok(nodes(compare.children[0]).some(node => node.src === "/bound/revision/spectrogram"));
      assert.ok(nodes(compare.children[1]).some(node => node.src?.includes("/file/spectrogram.webp?scope=")));
      assert.deepEqual(nodes(compare).filter(node => node.tagName === "AUDIO").map(node => node.preload), ["none", "none"]);
    }
    if (kind === "portrait") {
      assert.equal(calls.at(-1)[1].portraitOptions, undefined);
      const instructions = nodes(mediaDialog).find(node => node.tagName === "TEXTAREA" && node.maxLength === 800);
      instructions.value = "Gras im Vordergrund";
      await instructions.emit("input");
      assert.equal(button("Geprüften Vorschlag übernehmen").hidden, true);
      await click(button("Datei prüfen"));
      assert.equal(calls.at(-1)[1].additionalInstructions, "Gras im Vordergrund");
      assert.deepEqual(calls.at(-1)[1].portraitOptions, portraitOptions);
      await click(button("Bisheriges Artporträt beibehalten"));
      assert.equal(currentImage.hidden, false);
      assert.equal(button("Geprüften Vorschlag übernehmen").hidden, true);
      assert.match(mediaDialog.textContent, /Bisheriges Artporträt bleibt unverändert/);
      assert.deepEqual(calls.slice(2).map(([action]) => action), [endpoint]);
      await fileZone.emit("drop", { dataTransfer: { files: [dropped] } });
      await click(button("Datei prüfen"));
      assert.equal(calls.at(-1)[1].additionalInstructions, "Gras im Vordergrund");
    }
    await click(button("Geprüften Vorschlag übernehmen"));
    assert.deepEqual(calls.map(([action]) => action), ["status", endpoint, ...(kind === "portrait" ? [endpoint, endpoint] : []), "stage", "sync"]);
    assert.match(mediaDialog.textContent, /1 Artdatei bestätigt/);
    assert.ok(!nodes(mediaDialog).includes(compare), "Bestätigter Vorschlag setzt Medienvorschau zurück");
  }
});

test("Der direkte Karteneditor prüft Dateien mit freier Herkunftsangabe und sucht automatisch nur für diese Art", async () => {
  const enrichment = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const context = vm.createContext({ AbortController, SpeciesExplorerEditorFiles: { async fileToBase64() { return "bWFw"; } } });
  new vm.Script(enrichment).runInContext(context);
  const detail = new Element(), trigger = new Element("button");
  trigger.dataset = { sharedMediaEdit: "map-file" }; detail.append(trigger);
  const sourceScope = "a".repeat(64);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope, revision: "revision", editRevision: "stamp",
    assets: { map: { source: "https://example.org/bisherige-karte", manualReason: "Alter Pflegegrund" } } };
  const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope, connection: "online", permissions: { canEdit: true } } };
  const calls = [];
  context.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    documentRef: { createElement: tag => new Element(tag) }, async fetchJson(url, request) {
      calls.push([url, JSON.parse(request.body)]);
      if (url.endsWith("/status")) return { modes: ["map-file", "manual-maps", "all"], busy: false, pending: null,
        candidate: null, hasPendingChanges: false };
      return { mode: url.endsWith("/prepare") ? "manual-maps" : "manual-media", changes: [], issues: [],
        complete: true, candidateId: null, targetDataHash: null };
    } });
  const click = async element => { await element.emit("click"); await settle(); };
  await click(trigger);
  const dialog = nodes(detail).find(node => node.tagName === "DIALOG");
  const findButton = text => nodes(dialog).find(node => node.tagName === "BUTTON" && node.textContent === text);
  const findInput = text => nodes(dialog).find(node => node.tagName === "LABEL" && node.children[0]?.textContent === text).children[1];
  const mapSource = findInput("Kartenquelle oder direkter JPEG-Link");
  const reason = findInput("Grund der Übernahme");
  assert.equal(mapSource.value, "");
  assert.equal(findButton("Bisherige Kartenangaben übernehmen").hidden, true);
  const file = nodes(dialog).find(node => node.type === "file");
  file.files = [{ name: "karte.jpg", type: "image/jpeg", size: 2048 }];
  await file.emit("change");
  assert.equal(calls.at(-1)[1].reason, "Karte als lokale Datei importiert.");
  reason.value = "Tatsächlicher Pflegegrund";
  await click(findButton("Datei prüfen"));
  assert.equal(calls.at(-1)[1].source, "");
  assert.equal(calls.at(-1)[1].reason, reason.value);
  await click(findButton("Bisherige Kartenangaben übernehmen"));
  assert.equal(mapSource.value, species.assets.map.source);
  assert.equal(reason.value, species.assets.map.manualReason);
  await click(findButton("Automatisch suchen"));
  assert.deepEqual(calls.at(-1), ["/api/shared-project/species/fixture-owl/enrichment/prepare",
    { sourceScope, expectedRevision: "revision", expectedEditRevision: "stamp", mode: "manual-maps" }]);
  assert.deepEqual(calls.map(([url]) => url.split("/").at(-1)), ["status", "prepare-manual", "prepare-manual", "prepare"]);
});

test("Kartenquelle folgt der zugehörigen Dateiauswahl und erhält bewusst eingetragene Angaben", async () => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const providerUrl = "https://www.iucnredlist.org/species/123/456/distribution_map";
  const context = vm.createContext({ AbortController, SpeciesExplorerEditorFiles: {
    iucnDistributionMapUrl: () => providerUrl, async fileToBase64() { return "bWFw"; },
  } });
  new vm.Script(source).runInContext(context);
  const detail = new Element(), sourceScope = "a".repeat(64), requests = [];
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope, revision: "revision", editRevision: "stamp",
    iucn: { assessmentId: 456 }, assets: { map: { source: providerUrl } } };
  const state = { workspace: "shared-project", selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope, connection: "online", permissions: { canEdit: true } } };
  context.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    inlineModes: ["map-file"], documentRef: { createElement: tag => new Element(tag) }, async fetchJson(url, request) {
      if (url.endsWith("/status")) return { modes: ["map-file"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
      assert.ok(url.endsWith("/prepare-manual")); requests.push(JSON.parse(request.body));
      return { mode: "manual-media", complete: true, candidateId: null, targetDataHash: null, changes: [], issues: [] };
    } });
  await settle();
  const elements = nodes(detail), picker = elements.find(node => node.type === "file");
  const input = elements.find(node => node.tagName === "LABEL" && node.children[0]?.textContent === "Kartenquelle oder direkter JPEG-Link").children[1];
  const button = text => elements.find(node => node.tagName === "BUTTON" && node.textContent === text);
  const choose = async name => { picker.files = [{ name, size: 1024, type: "image/jpeg" }]; await picker.emit("change"); };

  await choose("T123A456.jpg");
  assert.equal(requests.at(-1).source, providerUrl);
  await choose("eigene-karte.jpg");
  assert.equal(requests.at(-1).source, "");
  await choose("T123A456.jpg");
  const countBeforeRemoving = requests.length;
  await button("Dateiauswahl entfernen").emit("click");
  assert.equal(input.value, "");
  assert.equal(button("Link prüfen"), undefined);
  assert.equal(requests.length, countBeforeRemoving);

  await choose("T123A456.jpg");
  input.value = "https://maps.example/eigene-quelle.jpg"; await input.emit("input");
  await choose("andere-eigene-karte.jpg");
  assert.equal(requests.at(-1).source, input.value);
  await button("Dateiauswahl entfernen").emit("click");
  assert.equal(input.value, "https://maps.example/eigene-quelle.jpg");
  assert.ok(button("Link prüfen"));

  input.value = ""; await input.emit("input");
  await choose("T123A456.jpg");
  await button("Bisherige Kartenangaben übernehmen").emit("click");
  await choose("bewusst-gleiche-quelle.jpg");
  assert.equal(requests.at(-1).source, providerUrl);
});

test("Eine ungültige Kartendatei im gemeinsamen Bestand entwertet die bisherige Vorschau und löst keine Übernahme aus", async () => {
  const enrichment = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const readFiles = [], calls = [];
  const browser = vm.createContext({ AbortController, SpeciesExplorerEditorFiles: { async fileToBase64(file) {
    readFiles.push(file); return "bWFw";
  } } });
  new vm.Script(enrichment).runInContext(browser);
  const detail = new Element();
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp",
    iucn: { assessmentId: 456 } };
  const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope: species.sourceScope, connection: "online", permissions: { canEdit: true } } };
  browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    inlineModes: ["map-file", "missing"], documentRef: { createElement: tag => new Element(tag) }, async loadData() {},
    async fetchJson(url, request) {
      const action = url.split("/").at(-1); calls.push([action, JSON.parse(request.body)]);
      if (action === "status") return { modes: ["map-file", "missing"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
      assert.equal(action, "prepare-manual");
      return { mode: "manual-media", complete: true, candidateId: "b".repeat(64), targetDataHash: "c".repeat(64), issues: [],
        changes: [{ field: "assets.files.map.jpg", before: null, after: { bytes: 2048, mimeType: "image/jpeg" } }] };
    },
  });
  await settle();
  const find = predicate => nodes(detail).find(predicate);
  const picker = find(node => node.type === "file"), zone = find(node => node.className?.split(" ").includes("new-species-map-drop-zone"));
  const chooseMode = find(node => node.tagName === "SELECT");
  const stage = find(node => node.textContent === "Karte übernehmen");
  const prepare = find(node => node.textContent === "Datei prüfen");
  const drop = (...files) => zone.emit("drop", { dataTransfer: { files } });
  const checkFile = async () => { await prepare.emit("click"); await settle(); };
  const picked = { name: "ausgewählt.jpg", size: 2048, type: "image/jpeg" };
  picker.files = [picked]; await picker.emit("change");
  assert.equal(stage.hidden, false);

  for (const files of [[], [picked, picked], [{ name: "seite.html", size: 2048, type: "text/html" }],
    [{ name: "seite.png", size: 2048, type: "text/html" }], [{ ...picked, size: 0 }], [{ ...picked, size: 21 * 1024 * 1024 }],
    [{ ...picked, name: "T123A999.jpg" }]]) {
    await drop(...files);
    assert.equal(stage.hidden, true);
    assert.ok(!zone.textContent.includes(picked.name));
    await stage.emit("click");
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(readFiles, [picked]);
  await checkFile();
  assert.equal(calls.length, 2);

  const replacement = { name: "neu.png", size: 1048, type: "image/png" };
  await drop(replacement);
  assert.equal(stage.hidden, false);
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1)[1].originalName, replacement.name);
  assert.deepEqual(readFiles, [picked, replacement]);

  chooseMode.value = "missing"; await chooseMode.emit("change");
  await drop(replacement);
  chooseMode.value = "map-file"; await chooseMode.emit("change");
  await checkFile();
  assert.equal(stage.hidden, true);
  assert.equal(calls.length, 3);
  assert.doesNotMatch(zone.textContent, /neu\.png/);
  assert.match(detail.textContent, /Bitte eine JPEG-\/PNG-Datei auswählen oder einen direkten JPEG-Link eingeben/);
});

test("Kartenlink im gemeinsamen Artassistenten nutzt dieselbe Vorschau und eine neue Quelle entwertet ihn", async () => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const browser = vm.createContext({ AbortController, SpeciesExplorerEditorFiles: { async fileToBase64() { assert.fail("Link ist keine Datei"); } } });
  new vm.Script(source).runInContext(browser);
  const detail = new Element(), calls = [];
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp" };
  const state = { workspace: "shared-project", selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope: species.sourceScope, connection: "online", permissions: { canEdit: true } } };
  browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    inlineModes: ["map-file", "missing"], documentRef: { createElement: tag => new Element(tag) },
    async fetchJson(url, request) {
      const action = url.split("/").at(-1); calls.push([action, JSON.parse(request.body)]);
      if (action === "status") return { modes: ["map-file", "missing"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
      assert.equal(action, "prepare-manual");
      return { mode: "manual-media", complete: true, candidateId: "b".repeat(64), targetDataHash: "c".repeat(64), issues: [],
        changes: [{ field: "assets.files.map.jpg", before: null, after: { bytes: 2048, mimeType: "image/jpeg" } }] };
    },
  });
  await settle();
  const all = nodes(detail);
  const input = label => all.find(node => node.tagName === "LABEL" && node.children[0]?.textContent === label).children[1];
  const mapSource = input("Kartenquelle oder direkter JPEG-Link"), reason = input("Grund der Übernahme");
  mapSource.value = "https://maps.example/map.jpg"; reason.value = "Quelle geprüft";
  await mapSource.emit("input");
  assert.equal(calls.length, 1, "typing alone does not fetch a link");
  const verify = all.find(node => node.tagName === "BUTTON" && node.textContent === "Link prüfen");
  await verify.emit("click"); await settle();
  assert.deepEqual(calls[1], ["prepare-manual", { sourceScope: species.sourceScope, expectedRevision: species.revision,
    expectedEditRevision: species.editRevision, slot: "map.jpg", source: mapSource.value, reason: reason.value,
    careMode: "manual", originalName: "", imageBase64: "" }]);
  const stage = all.find(node => node.textContent === "Karte übernehmen");
  assert.equal(stage.hidden, false);
  mapSource.value = "https://maps.example/other.jpg"; await mapSource.emit("input");
  assert.equal(stage.hidden, true);
  assert.equal(calls.length, 2);
});

test("IUCN-Kartenlink bleibt beim automatischen Kartenlauf sichtbar und die geprüfte Karte lässt sich vergrößern", async () => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const editorFiles = await readFile(new URL("./public/app-editor-files.js", import.meta.url), "utf8");
  const browser = vm.createContext({ AbortController });
  new vm.Script(editorFiles).runInContext(browser);
  new vm.Script(source).runInContext(browser);
  const detail = new Element(), calls = [], zooms = [], skipped = [];
  const prepared = deferred(), candidateId = "b".repeat(64);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp",
    iucn: { taxonId: 123, assessmentId: 456 } };
  const state = { workspace: "shared-project", selectedId: species.id, editMode: true,
    workspaceStatus: { sourceScope: species.sourceScope, connection: "online", permissions: { canEdit: true } } };
  const controller = browser.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, species, detailPanel: detail,
    inlineModes: ["map-file", "manual-maps"], inlineAutomaticMode: "manual-maps",
    documentRef: { createElement: tag => new Element(tag) }, openSharedMapLightbox: (...args) => zooms.push(args),
    onInlineSkip: kind => skipped.push(kind),
    async fetchJson(url) {
      const phase = url.split("/").at(-1); calls.push(phase);
      if (phase === "status") return { modes: ["map-file", "manual-maps"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
      return prepared.promise;
    },
  });
  await settle();
  assert.deepEqual(calls, ["status", "prepare"]);
  const skip = nodes(detail).find(node => node.textContent === "Überspringen / später manuell einfügen" && node.tagName === "BUTTON");
  assert.equal(skip.hidden, true);
  const link = nodes(detail).find(node => node.textContent === "IUCN-Karte im Browser öffnen" && node.tagName === "A");
  const actions = nodes(detail).find(node => node.children.includes(link));
  assert.equal(link.href, "https://www.iucnredlist.org/species/123/456/distribution_map");
  assert.equal(link.hidden, false);
  assert.equal(actions.hidden, false);
  prepared.resolve({ mode: "manual-maps", complete: true, candidateId, targetDataHash: "c".repeat(64), issues: [],
    changes: [{ field: "assets.files.map.jpg", before: null, after: { bytes: 2048, mimeType: "image/jpeg" } }] });
  await settle();
  assert.equal(link.hidden, false);
  assert.equal(skip.hidden, false);
  controller.setNavigationBusy(true);
  await skip.emit("click");
  assert.deepEqual(skipped, []);
  controller.setNavigationBusy(false);
  await skip.emit("click");
  assert.deepEqual(skipped, ["map"]);
  await nodes(detail).find(node => node.className === "new-species-map-zoom-trigger").emit("click");
  assert.match(zooms[0][0], new RegExp(`/${candidateId}/file/map.jpg\\?scope=`));
  await nodes(detail).find(node => node.textContent === "Datei oder Kartenlink verwenden" && node.tagName === "BUTTON").emit("click");
  assert.equal(nodes(detail).find(node => node.tagName === "FIELDSET").hidden, false);
  assert.equal(nodes(detail).find(node => node.textContent === "Karte übernehmen" && node.tagName === "BUTTON").hidden, true);
  assert.deepEqual(calls, ["status", "prepare"]);
});

test("Eine lokale Kartendatei kann offline automatisch vorgemerkt und als Vorschau wieder geöffnet werden", async () => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const context = vm.createContext({ AbortController, SpeciesExplorerEditorFiles: { async fileToBase64() { return "bWFw"; } } });
  new vm.Script(source).runInContext(context);
  const detail = new Element(), trigger = new Element("button"), calls = [];
  trigger.dataset = { sharedMediaEdit: "map-file" }; detail.append(trigger);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp" };
  const state = { editMode: true, workspace: "shared-project", selectedId: species.id,
    workspaceStatus: { sourceScope: species.sourceScope, connection: "offline", permissions: { canEdit: true } } };
  let saved = null, staleManualFiles;
  const controller = context.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    documentRef: { createElement: tag => new Element(tag) }, async fetchJson(url, request) {
      const action = url.split("/").at(-1); calls.push([action, JSON.parse(request.body)]);
      if (action === "status") return { modes: ["map-file", "manual-maps"], busy: false, pending: null, candidate: saved,
        hasPendingChanges: false, staleManualFiles };
      assert.equal(action, "prepare-manual");
      saved = { mode: "manual-media", manualAssetSlot: "map.jpg", complete: true, candidateId: "b".repeat(64), targetDataHash: "c".repeat(64),
        issues: [], changes: [{ field: "assets.overrides.map.source", before: null, after: "Manueller Dateiimport" }] };
      return { ...saved, savedOffline: true };
    } });
  const click = async element => { await element.emit("click"); await settle(); };
  await click(trigger);
  const dialog = nodes(detail).find(node => node.tagName === "DIALOG");
  const find = predicate => nodes(dialog).find(predicate);
  const button = label => find(node => node.tagName === "BUTTON" && node.textContent === label);
  const stage = button("Geprüften Vorschlag übernehmen");
  assert.equal(button("Automatisch suchen").disabled, true);
  const address = find(node => node.tagName === "LABEL" && node.children[0]?.textContent === "Kartenquelle oder direkter JPEG-Link").children[1];
  address.value = "https://maps.example/karte.jpg"; await address.emit("input");
  assert.equal(button("Link prüfen").disabled, true);
  const picker = find(node => node.type === "file");
  picker.files = [{ name: "karte.jpg", size: 1024, type: "image/jpeg" }];
  await picker.emit("change");
  assert.equal(calls.at(-1)[1].originalName, "karte.jpg");
  assert.match(dialog.textContent, /Vorschlag und Datei auf diesem PC gespeichert/);
  assert.equal(stage.hidden, false);
  assert.equal(stage.disabled, true);
  await click(stage);
  await click(button("Schließen")); await click(trigger);
  assert.match(dialog.textContent, /Gespeicherter Vorschlag auf diesem PC/);
  assert.equal(stage.hidden, false, "Auch ein gespeicherter Vorschlag nur mit geänderter Herkunft bleibt im passenden Editor sichtbar");
  assert.equal(stage.disabled, true);
  state.workspaceStatus.connection = "online"; controller.stateChanged();
  assert.equal(stage.disabled, false);
  assert.deepEqual(calls.map(([action]) => action), ["status", "prepare-manual", "status"]);
  staleManualFiles = [{ slot: "map.jpg", candidateId: saved.candidateId }, { slot: "portrait.webp", candidateId: "e".repeat(64) }];
  saved = null;
  await click(button("Schließen")); await click(trigger);
  const downloads = nodes(dialog).filter(node => node.tagName === "A" && node.download);
  assert.deepEqual(downloads.map(link => link.download), ["map.jpg"]);
  assert.match(downloads[0].href, new RegExp(`/enrichment/${staleManualFiles[0].candidateId}/file/map\\.jpg`));
  assert.equal(stage.hidden, true);
  assert.match(dialog.textContent, /Die Artfassung wurde seit der Offline-Auswahl geändert/);
});

test("Gemeinsamer Karteneditor prüft eine vorhandene lokale Sicherung über den gebundenen Vorschauweg", async () => {
  const source = await readFile(new URL("./public/app-species-enrichment.js", import.meta.url), "utf8");
  const localContext = vm.createContext({ AbortController });
  new vm.Script(source).runInContext(localContext);
  const detail = new Element(), trigger = new Element("button"), calls = [];
  trigger.dataset = { sharedMediaEdit: "map-file" }; detail.append(trigger);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp" };
  const state = { editMode: true, workspace: "shared-project", selectedId: species.id,
    workspaceStatus: { sourceScope: species.sourceScope, connection: "online", permissions: { canEdit: true } } };
  const candidate = { mode: "local-archive-map", complete: true, candidateId: "b".repeat(64), targetDataHash: "c".repeat(64), issues: [],
    changes: [{ field: "assets.files.map.jpg", before: null, after: { bytes: 2000, mimeType: "image/jpeg" } }] };
  localContext.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    documentRef: { createElement: tag => new Element(tag) }, async fetchJson(url, request) {
      const action = url.split("/").at(-1); calls.push([action, JSON.parse(request.body)]);
      if (action === "status") return { modes: ["map-file", "local-archive-map"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
      assert.equal(action, "prepare-local");
      return candidate;
    } });
  await trigger.emit("click"); await settle();
  const dialog = nodes(detail).find(node => node.tagName === "DIALOG"), fields = nodes(dialog);
  const select = fields.find(node => node.tagName === "SELECT");
  assert.ok(select.options.some(option => option.textContent === "Frühere lokale Kartensicherung"));
  assert.deepEqual(calls.map(([action]) => action), ["status"]);
  select.value = "local-archive-map"; await select.emit("change");
  await fields.find(node => node.textContent === "Lokale Sicherung prüfen").emit("click"); await settle();
  assert.deepEqual(calls[1], ["prepare-local", { sourceScope: species.sourceScope, expectedRevision: species.revision,
    expectedEditRevision: species.editRevision, archiveGroup: "map" }]);
  assert.equal(fields.find(node => node.textContent === "Geprüfte Sicherung übernehmen").disabled, false);
  assert.equal(calls.length, 2);
});

async function refreshFixture() {
  const context = vm.createContext({ AbortController });
  for (const name of ["app-species-actions.js", "app-species-enrichment.js"]) {
    new vm.Script(await readFile(new URL(`./public/${name}`, import.meta.url), "utf8")).runInContext(context);
  }
  const detail = new Element(), refresh = new Element("button"), proposals = new Element("button");
  refresh.className = "shared-refresh-species-open"; proposals.className = "species-enrichment-open";
  detail.append(refresh, proposals);
  const species = { id: "fixture-owl", germanName: "Testkauz", sourceScope: "a".repeat(64), revision: "revision", editRevision: "stamp" };
  const state = { editMode: true, workspace: "shared-project", selectedId: species.id,
    workspaceStatus: { sourceScope: species.sourceScope, connection: "online", permissions: { canEdit: true } } };
  const calls = [], confirmations = [], gate = deferred(), candidateId = "b".repeat(64), targetDataHash = "c".repeat(64);
  const changeId = "12345678-1234-1234-1234-123456789abc";
  const candidate = { complete: true, mode: "all", candidateId, targetDataHash, issues: [],
    changes: [{ field: "data.nativeRange", before: null, after: "Testgebiet" }] };
  const status = { modes: ["all", "data-only", "manual-maps", "portrait-file"], busy: false, pending: null, candidate: null, hasPendingChanges: false };
  const controller = context.SpeciesExplorerEnrichment.createSpeciesEnrichmentController({ state, detailPanel: detail, species,
    showQuickConfirm(value) { confirmations.push({ ...value }); return gate.promise; },
    documentRef: { createElement: tag => new Element(tag) }, async fetchJson(url, request) {
      const body = JSON.parse(request.body); calls.push([url, body]);
      if (url.endsWith("/status")) return status;
      if (url.endsWith("/stage")) return { changeId, candidateId, state: "queued", acceptedRevision: null };
      assert.ok(url.endsWith("/prepare"));
      return body.mode === "all" ? candidate : { complete: true, mode: "data-only", candidateId: null, targetDataHash: null, issues: [], changes: [] };
    } });
  const dialog = nodes(detail).find(node => node.tagName === "DIALOG");
  const select = nodes(dialog).find(node => node.tagName === "SELECT");
  const button = label => nodes(dialog).find(node => node.tagName === "BUTTON" && node.textContent === label);
  const path = action => `/api/shared-project/species/${species.id}/enrichment/${action}`;
  const binding = { sourceScope: species.sourceScope, expectedRevision: species.revision, expectedEditRevision: species.editRevision };
  return { controller, state, species, calls, confirmations, refresh, proposals, gate, status, candidate, dialog, select, button, path, binding };
}

test("Art aktualisieren bestätigt die gewählte Art und startet ihre vollständige Vorschau vor Vormerken und Abgleichen", async () => {
  const f = await refreshFixture();
  const confirmation = f.refresh.emit("click");
  await f.refresh.emit("click");
  assert.deepEqual(f.confirmations, [{ eyebrow: "Art aktualisieren", title: "Automatische Aktualisierung",
    message: "Automatische Aktualisierung für Testkauz wirklich ausführen?", confirmLabel: "Ja, aktualisieren", cancelLabel: "Abbrechen" }]);
  assert.deepEqual(f.calls, []); assert.equal(f.dialog.open, false);

  f.gate.resolve(true); await confirmation; await settle();
  assert.equal(f.dialog.open, true); assert.equal(f.select.value, "all");
  assert.deepEqual(f.calls, [[f.path("status"), { sourceScope: f.species.sourceScope, editorModes: ["all", "data-only"] }],
    [f.path("prepare"), { ...f.binding, mode: "all" }]]);
  assert.match(f.dialog.textContent, /Testgebiet/);
  await f.button("Zur Übernahme vormerken").emit("click"); await settle();
  assert.deepEqual(f.calls[2], [f.path("stage"), { sourceScope: f.species.sourceScope, candidateId: f.candidate.candidateId, targetDataHash: f.candidate.targetDataHash }]);
  assert.equal(f.calls.length, 3);
  assert.match(f.dialog.textContent, /Der Abgleich ist jetzt möglich/);
});

test("Abbruch, Artwechsel, Leserechte und Offlinezustand verhindern den Start einer bestätigten Artaktualisierung", async () => {
  const scenarios = [
    { confirm: false, change() {} },
    { confirm: true, change(state) { state.selectedId = "fixture-other"; } },
    { confirm: true, change(state) { state.workspaceStatus.permissions.canEdit = false; } },
    { confirm: true, change(state) { state.workspaceStatus.connection = "offline"; } },
  ];
  for (const { confirm, change } of scenarios) {
    const f = await refreshFixture(), confirmation = f.refresh.emit("click");
    change(f.state); f.controller.stateChanged();
    f.gate.resolve(confirm); await confirmation; await settle();
    assert.deepEqual(f.calls, []); assert.equal(f.dialog.open, false);
  }
});

test("Art aktualisieren erhält gespeicherte Vorschläge und berücksichtigt wartende Änderungen", async () => {
  for (const hasPendingChanges of [false, true]) {
    const f = await refreshFixture();
    f.status.hasPendingChanges = hasPendingChanges;
    f.status.candidate = hasPendingChanges ? null : { ...f.candidate, mode: "data-only" };
    f.gate.resolve(true); await f.refresh.emit("click"); await settle();
    assert.deepEqual(f.calls.map(([url]) => url), [f.path("status")]);
    if (hasPendingChanges) assert.match(f.dialog.textContent, /Bitte zuerst die offenen Änderungen dieser Art abgleichen/);
    else { assert.equal(f.select.value, "data-only"); assert.match(f.dialog.textContent, /Testgebiet/); }
  }
});

test("Fachdaten sind ohne Zugang für Tierstimmen separat prüfbar", async () => {
  const f = await refreshFixture();
  f.status.modes = ["data-only", "manual-maps", "portrait-file"];
  f.gate.resolve(true); await f.refresh.emit("click"); await settle();
  assert.equal(f.select.value, "data-only");
  assert.match(f.dialog.textContent, /fehlt der eingerichtete Zugang für Tierstimmen/);
  assert.deepEqual(f.calls.map(([url]) => url), [f.path("status")]);

  await f.button("Schließen").emit("click"); await f.proposals.emit("click"); await settle();
  await f.button("Vorschlag vorbereiten").emit("click"); await settle();
  assert.deepEqual(f.calls.slice(1), [[f.path("status"), { sourceScope: f.species.sourceScope }],
    [f.path("prepare"), { ...f.binding, mode: "data-only" }]]);
});
