import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

const source = await fs.readFile(new URL("./public/app-shared-import.js", import.meta.url), "utf8");
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const settle = async () => { for (let index = 0; index < 8; index++) await new Promise((resolve) => setImmediate(resolve)); };
const project = () => ({ status: { baseUrl: "https://fixture.example.invalid", projectId: "fixture-project", connection: "online",
  user: { id: "fixture-admin", role: "admin", version: 1 }, readOnlySession: false }, permissions: { canManageUsers: true } });
const plan = (owner, count = 1) => ({ baseUrl: owner.status.baseUrl, projectId: owner.status.projectId, planId: `plan-${count}`,
  state: "planned", canApply: true, releaseForReaders: false, counts: { willCreate: count, skippedExisting: 0, created: 0, approved: 0 },
  items: [{ commonName: "Erhaltener Fixture-Eingang", state: "planned" }], source: { kind: "working-records" } });

class Element {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.handlers = new Map(); this._text = ""; this.checked = false; this.disabled = false; }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(""); }
  set innerHTML(_value) { throw new Error("Importstatus muss DOM-Text verwenden."); }
  append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } }
  replaceChildren(...children) { this.children = []; this._text = ""; this.append(...children); }
  setAttribute() {}
  addEventListener(name, callback) { const handlers = this.handlers.get(name) || []; handlers.push(callback); this.handlers.set(name, handlers); }
  async emit(name) { for (const handler of this.handlers.get(name) || []) await handler({ target: this, preventDefault() {} }); }
}
const all = (root) => root.children.flatMap((child) => [child, ...all(child)]);

async function panel({ editing = true, withPlan = true, confirm = async () => true, defaultMode = false } = {}) {
  const root = new Element("div"), calls = [], timers = new Map(), scope = { console };
  let mode = editing, owner = project(), state = { available: true, busy: false, source: { kind: "working-records" }, plan: null };
  if (withPlan) state.plan = plan(owner);
  let read = null, prepare = null, compare = null, dirty = false, refreshed = 0, nextTimer = 0;
  Object.assign(scope, { setTimeout: (callback) => { timers.set(++nextTimer, callback); return nextTimer; }, clearTimeout: (id) => timers.delete(id) });
  vm.runInNewContext(source, scope);
  const controller = scope.SpeciesExplorerSharedImport.createInitialProjectImportController({ root,
    documentRef: { createElement: (tag) => new Element(tag) }, confirmAction: confirm,
    hasUnsavedChanges: () => dirty, refreshProject: async () => { refreshed++; },
    ...(defaultMode ? {} : { canEdit: () => mode }),
    fetchJson: async (url, options) => {
      const method = options?.method || "GET", body = options?.body ? JSON.parse(options.body) : undefined;
      calls.push({ url, method, body });
      if (url === "/api/shared-project") return structuredClone(owner);
      if (url === "/api/shared-project/import") return read ? read() : structuredClone(state);
      if (url.endsWith("/compare")) return compare ? compare() : { counts: { local: 2, project: 1, same: 1 },
        differences: [{ id: "testkauz", name: "Testkauz", category: "localOnly" }] };
      if (url.endsWith("/compare-preview")) {
        if (body.newDraft) return { confirmation: "draft-preview", newDraft: { germanName: "Testkauz", scientificName: "Strix fixture", normalFiles: 1 } };
        if (body.mediaGroup) return { confirmation: "media-preview", media: { key: "portrait", label: "Artporträt", bytes: 20000,
          ...(body.replaceExisting && { replacesExisting: true, previousBytes: 30000 }) } };
        return { confirmation: "field-preview", changes: [{ field: "Gewicht", before: "400 g", after: "450 g" }] };
      }
      if (url.endsWith("/compare-stage")) return body.confirmation === "draft-preview" ? { created: true, normalFiles: 1 } : { queued: true };
      if (url.endsWith("/prepare")) return prepare ? prepare() : structuredClone(state.plan || plan(owner));
      if (url.endsWith("/start") || url.endsWith("/media")) return {};
      throw new Error(`Unerwarteter Weg: ${url}`);
    },
  });
  await controller.refresh();
  return { root, controller, calls, timers,
    button: (name) => all(root).find((node) => node.tagName === "BUTTON" && node.textContent === name),
    posts: () => calls.filter((call) => call.method === "POST"),
    mode(value) { mode = value; controller.editingModeChanged?.(); },
    setDirty(value) { dirty = value; },
    setState(value) { state = value; }, getState: () => structuredClone(state),
    setProject(value) { owner = structuredClone(value); controller.setProjectState(owner); },
    delayRead(callback) { read = callback; }, delayPrepare(callback) { prepare = callback; }, delayCompare(callback) { compare = callback; },
    get refreshed() { return refreshed; },
    async click(name) { await this.button(name).emit("click"); await settle(); },
    close() { controller.destroy(); assert.equal(timers.size, 0); },
  };
}

test("Bestandsvergleich ist eine eigene Aktion für Admins und verwirft eine Antwort nach Projektwechsel", async () => {
  const h = await panel({ editing: false }), gate = deferred(), button = "Gespeicherte Artbestände vergleichen";
  try {
    assert.equal(h.button(button).disabled, false);
    await h.click(button);
    assert.deepEqual(h.posts(), [{ url: "/api/shared-project/import/compare", method: "POST", body: {} }]);
    assert.match(h.root.textContent, /Testkauz \(testkauz\) · Nur im lokalen Bestand/);
    const transition = all(h.root).find(node => node.tagName === "H4" && node.textContent === "Arbeitsstände auf diesem PC").parentElement;
    assert.equal(transition.hidden, true, "Ein älterer Bestandsvergleich liefert keine geprüften Arbeitsstände.");
    h.delayCompare(() => gate.promise);
    const pending = h.click(button);
    const other = project(); other.status.user.id = "other-admin";
    h.setProject(other);
    gate.resolve({ counts: { local: 2, project: 1, same: 1 }, differences: [{ id: "foreign", name: "Fremdes Ergebnis", category: "localOnly" }],
      transitionWork: { creation: { state: "checked", open: 7 } } });
    await pending;
    assert.doesNotMatch(h.root.textContent, /Fremdes Ergebnis|Testkauz \(testkauz\)/);
    assert.equal(transition.hidden, true);
    assert.doesNotMatch(transition.textContent, /7 offen/);
    other.status.user.role = "reader"; other.permissions.canManageUsers = false; h.setProject(other);
    assert.equal(h.button(button).disabled, true);
    await h.click(button);
    assert.equal(h.posts().length, 2);
  } finally { gate.resolve({}); h.close(); }
});

test("Der Bestandsvergleich zeigt offene Arbeit, geprüfte Nullwerte und unbekannte Bereiche auf diesem PC", async () => {
  const h = await panel({ editing: false });
  try {
    h.delayCompare(async () => ({ counts: { local: 2, project: 2, same: 2 }, differences: [],
      projectWork: { queued: 2, conflicts: 1 }, otherProjectQueued: 3, transitionWork: {
      creation: { state: "checked", open: 0 },
      transfer: { state: "checked", pending: true, files: 3, species: 1 },
      localCaptions: { state: "checked", drafts: 0, approved: 2, review: 1 },
      sharedCaptions: { state: "busy" },
      artPages: { state: "checked", pending: 2, localOnly: 1, conflicts: 0, unassigned: 1 },
      localEditArchives: { state: "checked", files: 3, unclassified: 2 },
      localMediaArchives: { state: "checked", folders: 4, unclassified: 0 },
    } }));
    await h.click("Gespeicherte Artbestände vergleichen");
    const transition = all(h.root).find(node => node.tagName === "H4" && node.textContent === "Arbeitsstände auf diesem PC").parentElement;
    assert.equal(transition.hidden, false);
    assert.match(h.root.textContent, /Projektwarteschlange: 2 · Konflikte: 1.*bestätigte Serverstand/);
    assert.match(h.root.textContent, /Wartende Änderungen aus anderen Projektanmeldungen auf diesem PC: 3/);
    assert.deepEqual(transition.children[1].children.map(row => row.textContent), [
      "Lokale Artanlagen · 0 offen",
      "FN-Dateiänderungen auf diesem PC · 3 Dateien · 1 manuell geänderte Art",
      "Lokal gespeicherte Bildtexte · 0 Entwürfe · 2 freigegeben · 1 erneut zu prüfen",
      "Bildtextabgleich verknüpfter Seiten für diese Projektanmeldung · Arbeit läuft",
      "Artseitenentwürfe · 2 offen · 1 davon lokal ohne bestätigten Abgleich · 0 Konflikte · 1 früherer Entwurf ohne Projektzuordnung",
      "Frühere lokale Bearbeitungsstände · 3 Sicherungsdateien · 2 Einträge ungeklärt",
      "Frühere lokale Medienstände · 4 Artordner · 0 Einträge ungeklärt",
    ]);
    assert.equal(all(transition).some(node => node.tagName === "BUTTON"), false);
    h.delayCompare(async () => ({ counts: { local: 2, project: 2, same: 2 }, differences: [], transitionWork: {} }));
    await h.click("Gespeicherte Artbestände vergleichen");
    assert.match(transition.textContent, /Bildtextabgleich verknüpfter Seiten für diese Projektanmeldung · Stand derzeit unbekannt/);
    h.delayCompare(async () => ({ localComparisonIncomplete: true, transitionWork: {
      creation: { state: "checked", open: 1 },
    } }));
    await h.click("Gespeicherte Artbestände vergleichen");
    assert.match(h.root.textContent, /Der lokale Artbestand ist unvollständig/);
    assert.doesNotMatch(h.root.textContent, /stimmen überein/);
    assert.match(transition.textContent, /Lokale Artanlagen · 1 offen/);
    const other = project(); other.status.user.id = "other-admin";
    h.setProject(other);
    assert.equal(transition.hidden, true);
    assert.deepEqual(transition.children[1].children, []);
  } finally { h.close(); }
});

test("Lesemodus lässt Status und erhaltene Pläne lesen, sperrt Prepare/Start auch bei alten Buttonereignissen", async () => {
  const h = await panel({ editing: false });
  try {
    const before = h.getState();
    assert.match(h.root.textContent, /Erhaltener Fixture-Eingang/);
    assert.equal(h.button("Übernahme zuerst prüfen").disabled, true);
    assert.equal(h.button("Geprüfte Übernahme starten").disabled, true);
    await h.click("Übernahme zuerst prüfen"); await h.click("Geprüfte Übernahme starten");
    assert.equal(h.posts().length, 0); assert.deepEqual(h.getState(), before);
    assert.equal(h.calls.filter((call) => call.method === "GET").length, 2);
  } finally { h.close(); }
});

test("gezielte Feldübernahme startet leer und erfordert nach der Vorschau eine aktuelle ausdrückliche Bestätigung", async () => {
  let accept = false;
  const prompts = [], h = await panel({ confirm: async (prompt) => { prompts.push(prompt); return accept; } });
  const compare = "Gespeicherte Artbestände vergleichen", choose = "Auswahl für diese Art prüfen";
  try {
    h.delayCompare(async () => ({ counts: { local: 1, project: 1, same: 0 }, differences: [{
      id: "testkauz", name: "Testkauz", category: "different", fields: ["input", "media"],
      manualReview: { revision: "fixture-revision", fields: [
        { key: "weight", label: "Gewicht", local: "450 g", shared: "400 g" },
        { key: "size", label: "Größe", local: "55 cm", shared: "50 cm" },
      ] },
    }] }));
    await h.click(compare);
    const inputs = all(h.root).filter(node => node.tagName === "INPUT" && node.type === "checkbox").slice(0, 2);
    assert.equal(inputs.length, 2);
    assert.ok(inputs.every(input => input.checked === false));
    assert.equal(h.button(choose).disabled, true);
    await h.click(choose);
    assert.equal(h.posts().length, 1);
    inputs[0].checked = true; await inputs[0].emit("change");
    h.mode(false);
    await h.click(choose);
    assert.equal(h.posts().length, 1);
    h.mode(true);
    await h.click(choose);
    assert.match(prompts[0].message, /Gemeinsam: 400 g\nLokal: 450 g/);
    assert.deepEqual(h.posts().at(-1).body, { id: "testkauz", localId: "testkauz", revision: "fixture-revision", selected: ["weight"] });
    assert.match(h.root.textContent, /Übernahme abgebrochen/);
    accept = true;
    await h.click(choose);
    assert.deepEqual(h.posts().at(-1), { method: "POST", url: "/api/shared-project/import/compare-stage",
      body: { confirmation: "field-preview", confirmed: true } });
    assert.match(h.root.textContent, /Ausgewählte Angaben sind vorgemerkt/);
  } finally { h.close(); }
});

test("fehlende Medien erscheinen einzeln und können durch eine alte Bestätigung nach Moduswechsel nicht vorgemerkt werden", async () => {
  const answer = deferred(), prompts = [], h = await panel({ confirm: async prompt => { prompts.push(prompt); return answer.promise; } });
  try {
    h.delayCompare(async () => ({ counts: { local: 1, project: 1, same: 0 }, differences: [{
      id: "testkauz", name: "Testkauz", category: "different", fields: ["media"], mediaReview: { revision: "fixture-revision",
        groups: [{ key: "portrait", label: "Artporträt", bytes: 20000 }] },
    }] }));
    await h.click("Gespeicherte Artbestände vergleichen");
    assert.equal(h.button("Verbreitungskarte prüfen"), undefined);
    const pending = h.click("Artporträt prüfen");
    await settle();
    assert.match(prompts[0].message, /Artporträt.*ausgewählten Originaldateien werden/s);
    assert.deepEqual(h.posts().at(-1).body, { id: "testkauz", localId: "testkauz", revision: "fixture-revision", mediaGroup: "portrait" });
    h.mode(false); h.mode(true);
    answer.resolve(true);
    await pending;
    assert.equal(h.posts().filter(({ url }) => url.endsWith("/compare-stage")).length, 0);
  } finally { answer.resolve(false); h.close(); }
});

test("Austausch einer bestehenden Datei ist separat beschriftet und bindet die ausdrückliche Auswahl", async () => {
  const prompts = [], h = await panel({ confirm: async prompt => { prompts.push(prompt); return false; } });
  try {
    h.delayCompare(async () => ({ counts: { local: 1, project: 1, same: 0 }, differences: [{
      id: "testkauz", name: "Testkauz", category: "different", fields: ["input", "media"], inputKeys: ["german", "internal_metadata"],
      mediaReview: { revision: "fixture-revision", groups: [{ key: "portrait", label: "Artporträt", bytes: 20000, replacesExisting: true, previousBytes: 30000 }] },
    }] }));
    await h.click("Gespeicherte Artbestände vergleichen");
    assert.match(h.root.textContent, /Abweichende Artangaben: Deutscher Name, Zusatzangaben/);
    await h.click("Austausch prüfen · Artporträt");
    assert.equal(h.posts().at(-1).body.replaceExisting, true);
    assert.match(prompts[0].title, /austauschen/);
    assert.match(prompts[0].message, /Verlauf wiederherstellbar/);
    assert.equal(h.posts().filter(({ url }) => url.endsWith("/compare-stage")).length, 0);
  } finally { h.close(); }
});

test("Zusätzliche Taxonomiereferenz und abweichende Artangaben erscheinen getrennt", async () => {
  const h = await panel();
  try {
    h.delayCompare(async () => ({ counts: { local: 2, project: 2, same: 1 }, differences: [{ id: "testadler", name: "Testadler",
      category: "different", fields: ["input"], inputKeys: ["weight", "taxonomyBinding"] }],
      sharedTaxonomyReferences: [{ id: "testkauz", name: "Testkauz" }] }));
    await h.click("Gespeicherte Artbestände vergleichen");
    assert.match(h.root.textContent, /1 stimmen überein · 1 zur Prüfung · 1 mit zusätzlicher Taxonomiereferenz/);
    assert.match(h.root.textContent, /Testkauz \(testkauz\) · Zusätzliche Taxonomiereferenz im gemeinsamen Bestand gespeichert/);
    assert.match(h.root.textContent, /Abweichende Artangaben: Gewicht\./);
    assert.match(h.root.textContent, /Bitte die abweichende Taxonomiereferenz prüfen/);
    assert.doesNotMatch(h.root.textContent, /Zusatzangaben|taxonomyBinding/);
    assert.equal(h.posts().filter(({ url }) => url.endsWith("/compare-stage")).length, 0);
  } finally { h.close(); }
});

test("lokal-only species are created as one confirmed unpublished draft and point to exact file provision", async () => {
  const prompts = [], h = await panel({ confirm: async prompt => { prompts.push(prompt); return true; } });
  try {
    h.delayCompare(async () => ({ counts: { local: 1, project: 0, same: 0 }, differences: [
      { id: "testkauz", name: "Testkauz", category: "localOnly", newDraftReview: true },
    ] }));
    await h.click("Gespeicherte Artbestände vergleichen");
    await h.click("Übernahme als Entwurf prüfen");
    assert.deepEqual(h.posts()[1].body, { id: "testkauz", localId: "testkauz", newDraft: true });
    assert.deepEqual(h.posts()[2].body, { confirmation: "draft-preview", confirmed: true });
    assert.match(prompts[0].message, /Strix fixture.*1 gebundene Artdateien.*Freigabe bleibt ein eigener Schritt/s);
    assert.match(h.root.textContent, /liegt als gemeinsamer Entwurf vor.*Aktuelle Fassung intern freigeben/);
  } finally { h.close(); }
});

test("eine neuere Katalogquelle zeigt ihren Stand an und ersetzt den alten Plan erst nach Zustimmung", async () => {
  const confirmations = [], h = await panel({ confirm: async (value) => { confirmations.push(value); return true; } });
  try {
    const state = h.getState();
    state.plan.canReplace = true;
    state.plan.source.editorial = { kind: "bundled-catalog", generatedAt: "2026-10-31T08:16:40.720Z", speciesCount: 63 };
    h.setState(state); await h.controller.refresh();
    assert.match(h.root.textContent, /Mitgelieferte Website-Texte · 31\.10\.2026 · 63 Arten/);
    const next = plan(project(), 65);
    next.source.editorial = { kind: "public-release", generatedAt: "2026-11-12T18:51:24.919Z", speciesCount: 65 };
    h.delayPrepare(async () => {
      if (h.posts().length === 1) throw Object.assign(new Error("source changed"), { code: "bound_source_changed" });
      return next;
    });
    await h.click("Übernahme zuerst prüfen");
    assert.equal(confirmations.length, 1);
    assert.equal(h.posts()[1].body.replaceUnstartedPlanId, state.plan.planId);
    assert.match(h.root.textContent, /Geprüfte öffentliche Website-Texte · 12\.11\.2026 · 65 Arten/);
  } finally { h.close(); }
});

test("derselbe Dienst mit einer anderen Administration kann den persönlichen Plan weder starten noch erneuern", async () => {
  const h = await panel();
  try {
    const original = project(), other = project(); other.status.user.id = "second-admin";
    h.setState({ ...h.getState(), plan: { ...plan(original), preparedByUserId: original.status.user.id, canReplace: true } });
    h.setProject(other); await h.controller.refresh();
    assert.match(h.root.textContent, /mit diesem Projektkonto erneut anmelden/);
    assert.doesNotMatch(h.root.textContent, /Erhaltener Fixture-Eingang/);
    assert.equal(h.button("Übernahme zuerst prüfen").disabled, true);
    assert.equal(h.button("Geprüfte Übernahme starten").disabled, true);
    await h.click("Übernahme zuerst prüfen"); await h.click("Geprüfte Übernahme starten");
    assert.equal(h.posts().length, 0);
    h.setProject(original); await h.controller.refresh();
    assert.equal(h.button("Geprüfte Übernahme starten").disabled, false);
  } finally { h.close(); }
});

test("Artdateien erhalten eine eigene bestätigte Auswahl und sind im Lesemodus gesperrt", async () => {
  const prompts = [], h = await panel({ confirm: async prompt => { prompts.push(prompt); return true; } });
  try {
    const owner = project(), button = "Artdateien für das Projekt bereitstellen";
    assert.equal(h.button(button).hidden, true);
    h.setState({ ...h.getState(), plan: { ...plan(owner), state: "complete", preparedByUserId: owner.status.user.id,
      media: { species: 1, files: 2, bytes: 1500000, run: null } } });
    await h.controller.refresh();
    assert.equal(h.button(button).hidden, false); assert.match(h.root.textContent, /2 Originaldateien.*1,5 MB/);
    h.mode(false); await h.click(button); assert.equal(h.posts().length, 0);
    h.mode(true); await h.click(button);
    assert.match(prompts[0].message, /2 Originaldateien.*1,5 MB/);
    assert.deepEqual(h.posts(), [{ url: "/api/shared-project/import/media", method: "POST", body: { planId: "plan-1", confirmed: true } }]);
  } finally { h.close(); }
});

test("Aus→Ein entwertet ausstehende Startbestätigung bei unveränderter Planreferenz", async () => {
  const gate = deferred(), h = await panel({ confirm: () => gate.promise });
  try {
    await h.click("Geprüfte Übernahme starten");
    h.mode(false); h.mode(true); gate.resolve(true); await settle();
    assert.equal(h.posts().length, 0);
    assert.match(h.root.textContent, /Erhaltener Fixture-Eingang/);
    assert.equal(h.button("Geprüfte Übernahme starten").disabled, false, "Ein neuer eigener Klick darf wieder frisch bestätigen");
  } finally { gate.resolve(false); h.close(); }
});

test("Aus→Ein entwertet ausstehende Erneuerungsbestätigung und erhält den bisherigen Plan", async () => {
  const gate = deferred(), h = await panel({ confirm: () => gate.promise });
  try {
    const prior = { ...plan(project()), source: { kind: "public-catalog" }, canReplace: true, canApply: false };
    h.setState({ available: true, busy: false, source: { kind: "working-records" }, plan: prior }); await h.controller.refresh();
    await h.click("Übernahme zuerst prüfen"); h.mode(false); h.mode(true); gate.resolve(true); await settle();
    assert.equal(h.posts().length, 0); assert.deepEqual(h.getState().plan, prior);
    assert.match(h.root.textContent, /öffentlicher Anfangsbestand/);
  } finally { gate.resolve(false); h.close(); }
});

test("späte vorbereitete Freigabe nach Moduszyklus ersetzt weder Plan noch sichtbare Grundlage", async () => {
  const gate = deferred(), h = await panel();
  try {
    h.delayPrepare(() => gate.promise); await h.click("Übernahme zuerst prüfen");
    assert.equal(h.posts().length, 1);
    h.mode(false); h.mode(true); gate.resolve(plan(project(), 99)); await settle();
    assert.doesNotMatch(h.root.textContent, /99 Art/);
    assert.match(h.root.textContent, /Erhaltener Fixture-Eingang/);
    assert.equal(h.posts().filter((call) => call.url.endsWith("/start")).length, 0);
  } finally { gate.resolve(null); h.close(); }
});

test("späte lesende Statusantwort kann im Lesemodus keine Schreibcontrols reaktivieren", async () => {
  const gate = deferred(), h = await panel();
  try {
    h.delayRead(() => gate.promise); const pending = h.controller.refresh(); await settle();
    h.mode(false); gate.resolve({ available: true, busy: false, source: { kind: "working-records" }, plan: plan(project(), 99) }); await pending;
    assert.equal(h.button("Übernahme zuerst prüfen").disabled, true);
    assert.equal(h.button("Geprüfte Übernahme starten").disabled, true);
    assert.doesNotMatch(h.root.textContent, /99 Art/);
    assert.equal(h.posts().length, 0);
  } finally { gate.resolve({ available: false }); h.close(); }
});

test("späte Statusantwort nach Aus→Ein darf keinen früheren Plan zurückbringen", async () => {
  const gate = deferred(), h = await panel();
  try {
    h.delayRead(() => gate.promise); const pending = h.controller.refresh(); await settle();
    h.mode(false); h.mode(true);
    gate.resolve({ available: true, busy: false, source: { kind: "working-records" }, plan: plan(project(), 99) }); await pending;
    assert.doesNotMatch(h.root.textContent, /99 Art/);
    assert.match(h.root.textContent, /Erhaltener Fixture-Eingang/);
    assert.equal(h.posts().length, 0);
  } finally { gate.resolve({ available: false }); h.close(); }
});

test("gleichbleibender Modus startet keine Anmeldung/Statusabfrage und entwertet keine gültige Bestätigung", async () => {
  const gate = deferred(), h = await panel({ confirm: () => gate.promise });
  try {
    await h.click("Geprüfte Übernahme starten"); const before = h.calls.length;
    h.mode(true); h.mode(true);
    assert.equal(h.calls.length, before); gate.resolve(true); await settle();
    assert.equal(h.posts().length, 1); assert.equal(h.posts()[0].url, "/api/shared-project/import/start");
    assert.equal(h.posts()[0].body.planId, "plan-1");
  } finally { gate.resolve(false); h.close(); }
});

test("aktuelle Rechte/Person/Projekt und ungespeicherte Eingaben sperren vor dem Start", async () => {
  for (const change of [
    (h) => { const value = project(); value.status.user.id = "other-admin"; h.setProject(value); },
    (h) => { const value = project(); value.status.baseUrl = "https://other.example.invalid"; h.setProject(value); },
    (h) => { const value = project(); value.status.connection = "offline"; h.setProject(value); },
    (h) => { const value = project(); value.permissions.canManageUsers = false; h.setProject(value); },
    (h) => h.setDirty(true),
  ]) {
    const gate = deferred(), h = await panel({ confirm: () => gate.promise });
    try {
      await h.click("Geprüfte Übernahme starten"); change(h); gate.resolve(true); await settle();
      assert.equal(h.posts().length, 0);
    } finally { gate.resolve(false); h.close(); }
  }
});

test("fremde vorbereitete Pläne und nicht ersetzbare Altquellen erhalten keine Startfreigabe", async () => {
  const h = await panel();
  try {
    h.delayPrepare(async () => ({ ...plan(project(), 99), baseUrl: "https://other.example.invalid" }));
    await h.click("Übernahme zuerst prüfen");
    assert.doesNotMatch(h.root.textContent, /99 Art/);
    const old = { ...plan(project()), source: { kind: "public-catalog" }, canReplace: false };
    h.setState({ available: true, busy: false, source: { kind: "working-records" }, plan: old }); await h.controller.refresh();
    const count = h.posts().length; await h.click("Übernahme zuerst prüfen"); await h.click("Geprüfte Übernahme starten");
    assert.equal(h.posts().length, count); assert.deepEqual(h.getState().plan, old);
  } finally { h.close(); }
});

test("bestehende Aufrufer ohne Modusprovider behalten die bisherige ausdrückliche Vorbereitung", async () => {
  const h = await panel({ defaultMode: true });
  try { await h.click("Übernahme zuerst prüfen"); assert.equal(h.posts().length, 1); }
  finally { h.close(); }
});
