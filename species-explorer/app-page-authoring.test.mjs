import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await fs.readFile(new URL("./public/app-page-authoring.js", import.meta.url), "utf8");
const pageAiSource = await fs.readFile(new URL("./public/app-page-ai.js", import.meta.url), "utf8");
const sharedProjectSource = await fs.readFile(new URL("./public/app-shared-project.js", import.meta.url), "utf8");
class Element {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.handlers = new Map(); this.attributes = new Map(); this.value = ""; this.checked = false; this.disabled = false; this.hidden = false; this.open = false; this.scrollTop = 0; this._text = ""; }
  style = {};
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(""); }
  set innerHTML(_value) { throw new Error("Editor values must be rendered with safe DOM nodes."); }
  append(...nodes) { for (const node of nodes) { node.parentNode = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this._text = ""; this.append(...nodes); }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  removeAttribute(key) { this.attributes.delete(key); if (key === "src") this.src = ""; }
  addEventListener(type, handler) { const handlers = this.handlers.get(type) || []; handlers.push(handler); this.handlers.set(type, handlers); }
  querySelectorAll(selector) {
    return all(this).filter((node) => selector.startsWith("[")
      ? (() => { const match = selector.match(/^\[([^=]+)="([^"]*)"\]$/); return match && node.getAttribute(match[1]) === match[2]; })()
      : node.tagName.toLowerCase() === selector);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  async emit(type, options = {}) { if (this.disabled && !options.force) return; for (const handler of this.handlers.get(type) || []) await handler({ target: options.target || this, preventDefault() {}, ...options }); }
}
const all = (root) => root.children.flatMap((child) => [child, ...all(child)]);
const visible = (root) => root.hidden ? "" : root._text + root.children.map(visible).join("");
const clone = (value) => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function settle() { for (let index = 0; index < 7; index++) await new Promise((resolve) => setImmediate(resolve)); }
const SCOPE = "fixture-source-scope", ID = "page-fixture", BASE = `/api/page-authoring/drafts/${ID}`;
const EXTENDED = "fn-extended-20261031";
function draftView() {
  const editable = { templateId: "fn-compact-20261031", slug: "fixture-owl", parentPath: "/wildlife/heimische-tierwelt", title: "Testkauz <script>safe text</script>",
    introduction: [{ type: "heading", level: 6, text: "Eine erhaltene Zwischenüberschrift" }, { type: "paragraph", text: "Eigene Einleitung" }],
    sections: [{ id: "general", title: "Allgemein", requested: false, blocks: [], sources: [] },
      { id: "appearance", title: "Aussehen", requested: true, blocks: [{ type: "numbered-list", items: ["Erster Punkt", "Zweiter Punkt"] }],
        sources: [{ id: "source-local", label: "Vollständiger Beleg", url: "https://example.org/source", sha256: "a".repeat(64) }] },
      { id: "habitat", title: "Lebensraum", requested: true, blocks: [], sources: [] },
      { id: "map", title: "Verbreitungskarte", requested: false, blocks: [], sources: [] }],
    images: [{ id: "position-first", assetId: "image-first", alt: "Testkauz im Baum", caption: "Sichtbare Beschriftung", decorative: false }],
    sources: [{ id: "document-source", label: "Seitenquelle", sha256: "b".repeat(64) }], galleryRequested: true };
  return { sourceScope: SCOPE, source: "shared-project", connection: "online", editable,
    draft: { id: ID, revision: "revision-1", document: { ...clone(editable), emptyConfirmations: {},
      species: { commonName: "Testkauz", general: [{ label: "Deutscher Name", value: "Testkauz" }, { label: "Lebenserwartung", value: "" }],
        normalAssets: { portrait: { id: "portrait-fixture", sha256: "a".repeat(64) } }, privateOriginal: "DO_NOT_RENDER_PRIVATE" },
      sections: editable.sections.map((item) => ({ ...clone(item), kind: item.id === "general" ? "general-module" : item.id === "map" ? "map-module" : "editorial" })) } },
    approval: null, cms: null, published: false, externalPublication: "not-performed", sync: { state: "synced", bindingRevision: "binding-1", localPending: false,
      localConflict: false, coveredLocalRevision: "revision-1", queuedLocalRevision: null }, externalEvidence: null };
}
function readerComparison(view = draftView()) {
  return { sourceScope: SCOPE, draftId: view.draft.id, token: "reader-token-fixture", expiresAt: new Date(Date.now() + 600000).toISOString(),
    readerApproved: false, externalPublication: "not-performed",
    beforeEditorial: { sections: [{ id: "old-section-private-id", title: "Bisheriger Abschnitt", text: "Bisheriger Arttext", intentionallyEmpty: false }],
      gallery: [{ id: "old-image-private-id", alt: "Bisheriger Alternativtext", caption: "Bisherige Bildunterschrift", order: 0 }] },
    proposedEditorial: { title: view.editable.title, introduction: clone(view.editable.introduction), sources: clone(view.editable.sources),
      sections: view.draft.document.sections.map(section => ({ ...clone(section), emptyDecision: null })), galleryRequested: view.editable.galleryRequested,
      gallery: view.editable.images.map((image, order) => ({ ...clone(image), order, asset: { id: image.assetId, sha256: "d".repeat(64), privateNote: "PRIVATE_MEDIA_NOT_FOR_DISPLAY" } })),
      sourceBindings: { page: { contentHash: "c".repeat(64) }, privateNote: "PRIVATE_SOURCE_NOT_FOR_DISPLAY" } } };
}
const ART_TEXT_PREVIEW = "Arttexte aus dem Bestand vergleichen", ART_TEXT_APPLY = "Auswahl in Entwurf übernehmen";
function artTextDraft() {
  const view = draftView();
  view.editable.templateId = view.draft.document.templateId = "fn-extended-20261121";
  for (const sections of [view.editable.sections, view.draft.document.sections])
    sections.find(section => section.id === "habitat").blocks = [{ type: "paragraph", text: "Bisheriger Lebensraum im Entwurf" }];
  return view;
}
function artTextComparison(view) {
  const before = id => {
    const section = view.draft.document.sections.find(value => value.id === id);
    return { blocks: clone(section.blocks), sources: clone(section.sources) };
  };
  return { sourceScope: SCOPE, draftId: view.draft.id, expectedRevision: view.draft.revision, expectedBindingRevision: view.sync.bindingRevision,
    token: "art-text-token-fixture", expiresAt: new Date(Date.now() + 600000).toISOString(), rows: [
      { id: "appearance", title: "Aussehen", change: "replace", before: before("appearance"), after: {
        blocks: [{ type: "heading", level: 5, text: "Gemeinsamer Text <script>" }, { type: "heading", level: 6, text: "Untergliederung" },
          { type: "bullet-list", items: ["Ergänztes Merkmal"] }],
        sources: [{ id: "shared-source", label: "Gemeinsamer Beleg", url: "https://example.org/shared-source-address", sha256: "c".repeat(64) }] } },
      { id: "habitat", title: "Lebensraum", change: "omit", before: before("habitat"), after: { blocks: [], sources: [] } },
    ] };
}
function fixture(options = {}) {
  const documentRef = { createElement: (tag) => new Element(tag), body: new Element("body") }, calls = [], confirmations = [], releases = [], aiOpened = [];
  const inline = [];
  const state = { workspace: "shared-project", workspaceEpoch: 1, selectedId: "fixture-owl", editMode: true,
    workspaceStatus: { sourceScope: SCOPE, connection: "online", permissions: { canRead: true, canEdit: true, canCreate: true, canApprove: true } } };
  const species = { id: "fixture-owl", slug: "fixture-owl", germanName: "Testkauz", sourceScope: SCOPE, source: "shared-project" };
  state.species = [species];
  let view = options.view ? clone(options.view) : draftView(), serial = 0, loaded = false;
  const info = { available: true, sourceScope: SCOPE, permissions: clone(state.workspaceStatus.permissions), templates: [
    { id: "fn-compact-20261031", name: "Kompakte FN-Artseite", sections: view.editable.sections },
    { id: EXTENDED, name: "Erweiterte FN-Gliederung", sections: view.editable.sections },
  ] };
  if (Object.hasOwn(options, "cmsAvailable")) info.cmsAvailable = options.cmsAvailable;
  const context = { URLSearchParams,
    ...(options.now ? { Date: class extends Date { static now() { return options.now(); } } } : {}),
    ...(options.projectMediaUrl ? { SpeciesExplorerMedia: { projectMediaUrl: options.projectMediaUrl } } : {}),
    ...(options.inline ? { SpeciesExplorerLanguageCheck: { createInlineLanguageCheck(input) {
      const entry = { ...input, disposed: false }; inline.push(entry);
      return { refresh() {}, dispose() { entry.disposed = true; } };
    } } } : {}) };
  if (options.websiteCompare) { context.window = context; context.URL = URL; vm.runInNewContext(sharedProjectSource, context); }
  if (options.ai) vm.runInNewContext(pageAiSource, context); vm.runInNewContext(source, context);
  const controller = context.SpeciesExplorerPageAuthoring.createPageAuthoringController({ state, documentRef,
    reviewLanguage: options.reviewLanguage, editArtMedia: options.editArtMedia, createId: () => `ui-${++serial}`, releaseMediaWithin: (node) => { releases.push(node); for (const image of node.querySelectorAll("img")) image.removeAttribute("src"); }, encodeFile: options.encodeFile || (async () => "YWJj"),
    ...(options.ai ? { openAiSuggestion: async (input) => { aiOpened.push(input); return options.openAi ? options.openAi(input) : true; } } : {}),
    confirmAction: async (input) => { confirmations.push(input); return options.confirm ? options.confirm(input) : true; },
    fetchJson: async (url, request = {}) => {
      const body = request.body ? JSON.parse(request.body) : null, call = { url, method: request.method || "GET", body }; calls.push(call);
      const custom = options.request ? await options.request(call, { get view() { return view; }, set view(value) { view = value; }, info }) : undefined;
      if (custom !== undefined) return custom;
      if (url === "/api/page-authoring") return clone(info);
      if (url === "/api/page-authoring/drafts") return { sourceScope: SCOPE, drafts: options.noDraft || options.remote ? [] : [clone(view)], remoteDrafts: options.remote ? [{ draftId: ID, title: "Gemeinsamer Testkauz", slug: species.slug }] : [] };
      if (url === "/api/page-authoring/drafts" && call.method === "POST") throw new Error("Handled above by creation test");
      if (url.includes("/metadata?")) return { sourceScope: SCOPE, image: { id: decodeURIComponent(url.split('/images/')[1].split('/')[0]), localAvailable: loaded || options.localImage === true } };
      if (url.endsWith("/download")) { loaded = true; return { sourceScope: SCOPE, image: { id: decodeURIComponent(url.split('/images/')[1].split('/')[0]), localAvailable: true } }; }
      if (url === BASE) return options.remote ? { sourceScope: SCOPE, draft: null, remoteOnly: {
        object: { revision: "shared-revision-1" }, evidence: { trusted: options.unconfirmed !== true }, data: { pageId: ID, document: { slug: species.slug } },
      } } : clone(view);
      if (url.endsWith("/save")) {
        view.editable = clone(body.document); view.draft.document = { ...view.draft.document, ...clone(body.document), sections: body.document.sections.map((item) => ({ ...clone(item), kind: item.id === "general" ? "general-module" : item.id === "map" ? "map-module" : "editorial" })) };
        view.draft.revision = `revision-${++serial}`; view.approval = null; return clone(view);
      }
      if (url.endsWith("/confirm-empty")) { view.draft.revision = `revision-${++serial}`; view.draft.document.emptyConfirmations[body.sectionId] = { confirmedAt: "2026-11-01" }; return clone(view); }
      if (url.endsWith("/preview")) return { ...clone(view), html: "<!doctype html><p>Gesicherte Vorschau</p>", artifact: { id: "preview-fixture", kind: "preview", draftId: view.draft.id, revision: view.draft.revision },
        report: { reportHash: "report-fixture", revision: view.draft.revision, technicalReady: true, findings: options.missingAlt ? [{ code: "alt_missing", id: "position-first", message: "Alternativtext fehlt", blocking: false }] : [] } };
      if (url.endsWith("/approve")) { view.approval = { id: "approval-fixture", kind: "approval", draftId: view.draft.id, revision: view.draft.revision, payload: { reportHash: "report-fixture" } }; return clone(view); }
      if (url.endsWith("/reader-preview")) return readerComparison(view);
      if (url.endsWith("/reader-adopt")) return { sourceScope: SCOPE, draftId: view.draft.id, queued: true, changeId: "adopted-change-fixture", speciesId: "fixture-owl", readerApproved: false, externalPublication: "not-performed" };
      if (url.endsWith("/refresh")) return clone(view);
      if (url.endsWith("/sync")) { view.sync.state = "synced"; view.sync.coveredLocalRevision = view.draft.revision; view.sync.queuedLocalRevision = null; view.sync.localPending = false; view.sync.localConflict = false; return clone(view); }
      throw new Error(`Unexpected fixture API request: ${url}`);
    },
  });
  const dialog = documentRef.body.children[0];
  const body = all(dialog).find((node) => node.className?.split(/\s+/u).includes("page-authoring-body"));
  const button = (label) => all(dialog).find((node) => node.tagName === "BUTTON" && node.textContent === label);
  const input = (label) => all(dialog).find((node) => node.getAttribute("aria-label") === label);
  return { state, species, info, controller, calls, confirmations, dialog, body, button, input, releases, aiOpened, inline, view: () => view,
    async click(label) { const node = button(label); assert.ok(node, `Expected button ${label}`); await node.emit("click"); await settle(); },
    async type(label, value) { const node = input(label); assert.ok(node, `Expected input ${label}`); node.value = value; await node.emit("input"); },
    async select(label, value) {
      const node = input(label); assert.equal(node?.tagName, "SELECT", `Expected selection ${label}`);
      assert.ok(node.children.some(option => option.value === value), `Expected option ${value}`);
      node.value = value; await node.emit("change");
    },
    async check(label, checked = true) { const node = input(label); assert.ok(node, `Expected checkbox ${label}`); node.checked = checked; await node.emit("change"); },
  };
}

test("ein vorhandener Entwurf kann die Website trotz fehlendem Startverzeichnis frisch vergleichen", async () => {
  const image = "https://images.squarespace-cdn.com/content/v1/example/testkauz.jpg";
  const f = fixture({ websiteCompare: true, localImage: true, request(call, { view }) {
    if (!call.url.endsWith("/website-preview")) return undefined;
    const before = clone(view.editable), proposed = clone(view.editable);
    proposed.sections[1].blocks = [{ type: "paragraph", text: "Aktuelle öffentliche Fassung" }];
    proposed.images[0].alt = "Öffentlicher Alternativtext";
    proposed.images.push({ id: "foreign-image", alt: "Weiteres Bild", decorative: false });
    return { found: true, token: "website-review-fixture", speciesId: "fixture-owl", draftId: view.draft.id,
      expectedRevision: view.draft.revision, expiresAt: new Date(Date.now() + 600000).toISOString(),
      url: "https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/fixture-owl", before, proposed,
      publicImagePreviews: [{ id: proposed.images[0].id, url: image }, { id: "foreign-image", url: "https://example.org/wrong.jpg" }] };
  } });
  await f.controller.open(f.species);
  assert.ok(f.button("Öffentliche Artseite einlesen"));
  await f.click("Öffentliche Artseite einlesen");
  assert.match(all(f.body).map(node => node.textContent).join(" "), /Aktuelle öffentliche Fassung/);
  assert.match(all(f.body).map(node => node.textContent).join(" "), /Öffentlicher Alternativtext/);
  assert.ok(f.button("Websitefassung in den Entwurf übernehmen"));
  const previews = f.body.querySelector('[data-section="website-review"]').querySelectorAll("img");
  assert.equal(previews.length, 2);
  assert.match(previews[0].src, /^\/api\/page-authoring\/images\/image-first\?scope=/);
  assert.equal(previews[1].src, image);
  assert.equal(previews[1].getAttribute("referrerpolicy"), "no-referrer");
  assert.equal(f.calls.some(call => call.url.endsWith("/website-adopt")), false);
});

const CMS_CREATE = "Unveröffentlicht in Squarespace anlegen";
const CMS_CONTINUE = "Squarespace-Entwurf fortsetzen";
const CMS_RECHECK = "Entwurf in Squarespace prüfen";
const cmsPosts = f => f.calls.filter(call => call.method === "POST" && /\/(prepare-cms-plan|begin-cms-attempt|create-unpublished-page)$/.test(call.url));
const WEBSITE_UPDATE = "Änderungen für die Website prüfen";
const WEBSITE_UPDATE_ROUTE = `${BASE}/website-update-preview`;
const WEBSITE_UPDATE_URL = "https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/fixture-owl";

function websiteUpdateResult(changes = []) {
  return { sourceScope: SCOPE, draftId: ID, expectedRevision: "revision-1", expectedBindingRevision: "binding-1",
    target: { url: WEBSITE_UPDATE_URL, collectionId: "a".repeat(24) }, changes, warnings: [], externalPublication: "not-performed" };
}

function websiteUpdateFixture({ bind = true, view = approvedCmsView(), request = () => websiteUpdateResult(), approve, transfer, confirm,
  rollbackPreview, rollbackApprove, localImage, galleryProbe, galleryPilot, galleryOrder, galleryPhotos } = {}) {
  if (bind) {
    const source = { id: "public-fn-artseite", label: "Öffentliche Website", url: WEBSITE_UPDATE_URL, sha256: "d".repeat(64) };
    view.editable.sources.push(source); view.draft.document.sources.push(source);
  }
  const handlers = new Map([[WEBSITE_UPDATE_ROUTE, request], [`${BASE}/website-text-update-approve`, approve],
    [`${BASE}/website-text-rollback-preview`, rollbackPreview], [`${BASE}/website-text-rollback-approve`, rollbackApprove],
    [`${BASE}/website-text-update-apply`, transfer], [`${BASE}/website-text-update-recheck`, transfer],
    [`${BASE}/website-gallery-probe`, galleryProbe], [`${BASE}/select-squarespace-pilot`, galleryPilot],
    [`${BASE}/website-gallery-reorder-apply`, galleryOrder], [`${BASE}/website-gallery-reorder-recheck`, galleryOrder],
    [`${BASE}/website-gallery-append-apply`, galleryPhotos], [`${BASE}/website-gallery-append-recheck`, galleryPhotos]]);
  const result = fixture({ view, cmsAvailable: true, confirm, websiteCompare: true, localImage,
    request: (call, local) => handlers.get(call.url)?.(call, local) });
  result.state.workspaceStatus.readOnlySession = false;
  result.state.workspaceStatus.user = { id: "publisher-person", role: "publisher", version: 1 };
  return result;
}

test("a bound published page offers a read-only website comparison in Website-Vorbereitung", async () => {
  const f = websiteUpdateFixture({ request() {
    return { ...websiteUpdateResult([
      { id: "section:appearance", label: "Aussehen", before: ["Bisheriger Text"], after: ["Entwurf <script>", "Zweite Textzeile"] },
      { id: "gallery", label: "Galerie", before: null, after: ["Foto 1 · Alternativtext und Beschreibung"] },
    ]), warnings: ["Die Regionskachel ist bei diesem Vergleich offen."] };
  } });
  await f.controller.open(f.species);
  const menu = f.body.querySelector('[data-editor-group="Website-Vorbereitung"]');
  assert.ok(all(menu).includes(f.button(WEBSITE_UPDATE)));
  assert.ok(f.button("Öffentliche Artseite einlesen"));
  assert.equal(f.button(WEBSITE_UPDATE).disabled, false);
  assert.equal(f.button(CMS_CREATE), undefined);
  assert.equal(f.button("CMS-Plan vorbereiten"), undefined);
  await f.click(WEBSITE_UPDATE);
  assert.deepEqual(f.calls.filter(call => call.method === "POST"), [{ url: WEBSITE_UPDATE_ROUTE, method: "POST",
    body: { sourceScope: SCOPE, expectedRevision: "revision-1", expectedBindingRevision: "binding-1" } }]);
  const panel = f.body.querySelector('[data-section="website-update-review"]');
  assert.match(panel.textContent, /Änderungen für die Website vergleichen/);
  assert.match(panel.textContent, /Öffentliche Website.*Bisheriger Text.*Intern freigegebener Entwurf.*Entwurf <script>.*Zweite Textzeile/);
  assert.match(panel.textContent, /Galerie.*Kein Eintrag.*Foto 1 · Alternativtext und Beschreibung/);
  assert.match(panel.textContent, /Die Regionskachel ist bei diesem Vergleich offen\./);
  assert.doesNotMatch(panel.textContent, /a{24}/);
  assert.equal(panel.querySelector("script"), null);
  assert.deepEqual(panel.querySelectorAll("button").map(node => node.textContent), ["Website-Vergleich schließen"]);
  assert.equal(f.controller.hasUnsavedChanges(), false);
  await f.click("Website-Vergleich schließen");
  assert.equal(f.body.querySelector('[data-section="website-update-review"]'), null);
});

function galleryUpdateReview() {
  const view = approvedCmsView();
  const stored = [
    { id: "position-third", assetId: "image-third", alt: "Vorschlag <script>", caption: "Neuer Bildtext", decorative: false },
    { id: "position-first", assetId: "image-first", alt: "Kauz im Baum", caption: "Baum im Winter", decorative: false },
    { id: "new-photo", assetId: "image-new", alt: "", caption: "", decorative: true },
  ];
  view.editable.images = clone(stored);
  view.draft.document.images = stored.map(image => ({ ...image, asset: { attribution: "FN Wildlife & Travel" } }));
  const firstSource = "https://images.squarespace-cdn.com/content/v1/example/first.jpg";
  const thirdSource = "https://images.squarespace-cdn.com/content/v1/example/third.jpg";
  const before = [
    { id: "position-first", source: firstSource, alt: "Kauz im Baum", caption: "Baum im Winter", attribution: "FN Wildlife & Travel", draftPosition: 2 },
    { id: "old-photo", source: "https://example.org/old.jpg", alt: "Bisher nur auf der Website", caption: "", attribution: "", draftPosition: null },
    { id: "position-third", source: thirdSource, alt: "Drittes Galeriefoto", caption: "Alter Bildtext", attribution: "FN Wildlife & Travel", draftPosition: 1 },
  ];
  const after = stored.map((image, index) => ({ ...image, attribution: "FN Wildlife & Travel", websitePosition: [3, 1, null][index] }));
  const result = { ...websiteUpdateResult([{ id: "gallery", label: "Galerie", before: ["ALTVERGLEICH"], after: ["ALTVERGLEICH"] }]),
    galleryReview: { before, after, orderChanged: true, heroAffected: true, regionAffected: true } };
  return { view, result, firstSource, thirdSource };
}

test("the gallery website comparison shows safe ordered thumbnails, unmatched photos and placement warnings", async () => {
  const { view, result, firstSource, thirdSource } = galleryUpdateReview();
  // Providing images in an optional gallery still previews them in document order.
  view.draft.document.galleryRequested = view.editable.galleryRequested = false;
  const f = websiteUpdateFixture({ view, localImage: true, request: () => result });
  await f.controller.open(f.species);
  await f.click(WEBSITE_UPDATE);
  const panel = f.body.querySelector('[data-section="website-gallery-review"]');
  assert.ok(panel);
  assert.match(panel.textContent, /Reihenfolge bereits zugeordneter Fotos ändert sich.*Titelbild bitte mitprüfen.*Regionskachel bitte mitprüfen/);
  assert.match(panel.textContent, /Öffentliche Website.*Bild 1.*Im Entwurf an Position 2.*Bild 2.*Nur auf der Website erfasst.*Bildvorschau gerade nicht verfügbar.*Bild 3.*Im Entwurf an Position 1/);
  assert.match(panel.textContent, /Intern freigegebener Entwurf.*Bild 1.*Auf der Website an Position 3.*Vorschlag <script>.*Neuer Bildtext.*Bildnachweis: FN Wildlife & Travel.*Bild 2.*Auf der Website an Position 1.*Bild 3.*Nur im Entwurf erfasst.*Bewusst dekorativ/);
  assert.equal(panel.querySelector("script"), null);
  assert.doesNotMatch(f.body.textContent, /ALTVERGLEICH/);
  const thumbnails = panel.querySelectorAll("img");
  assert.deepEqual(thumbnails.map(image => image.src), [firstSource, thirdSource, ...["image-third", "image-first", "image-new"].map(assetId => `/api/page-authoring/images/${assetId}?scope=${SCOPE}`)]);
  assert.ok(thumbnails.every(image => image.getAttribute("loading") === "lazy" && image.getAttribute("referrerpolicy") === "no-referrer"));
  assert.deepEqual(f.calls.filter(call => call.method === "POST").map(call => call.url), [WEBSITE_UPDATE_ROUTE]);
  assert.equal(panel.querySelector("button"), null);
  f.state.workspaceStatus.user.version++;
  f.controller.stateChanged();
  assert.equal(f.body.querySelector('[data-section="website-gallery-review"]'), null);
});

test("the gallery website comparison rejects changed draft photos, position pairs and duplicate public rows", async () => {
  for (const mutate of [review => { review.after[0].assetId = "wrong-asset"; },
    review => { review.after[0].alt = "Wrong approved description"; },
    review => { review.after[0].attribution = "Wrong author"; },
    review => { review.after.reverse(); },
    review => { review.before[0].draftPosition = 1; },
    review => { review.before.push(clone(review.before[0])); }]) {
    const { view, result } = galleryUpdateReview();
    mutate(result.galleryReview);
    const f = websiteUpdateFixture({ view, request: () => result });
    await f.controller.open(f.species);
    await f.click(WEBSITE_UPDATE);
    assert.equal(f.body.querySelector('[data-section="website-update-review"]'), null);
    assert.match(visible(f.dialog), /gehört nicht eindeutig/);
  }
});

const GALLERY_PROBE = "Galerie im Squarespace-Editor prüfen";
const GALLERY_PILOT = "Pilotmodus für die Galerie einschalten";

test("appending gallery photos requires the bound pilot and a separate confirmation, then offers only recheck after uncertainty", async () => {
  const { view, result } = galleryUpdateReview(), apply = "Neue Galeriefotos übernehmen";
  view.websiteGalleryPilot = { active: true, selectable: false };
  view.editable.images = [view.editable.images[1], view.editable.images[0], view.editable.images[2]];
  view.draft.document.images = [view.draft.document.images[1], view.draft.document.images[0], view.draft.document.images[2]];
  const { before, after } = result.galleryReview;
  before.splice(1, 1); before[0].draftPosition = 1; before[1].draftPosition = 2;
  result.galleryReview.after = [{ ...after[1], websitePosition: 1 }, { ...after[0], websitePosition: 2 }, after[2]];
  result.galleryReview.orderChanged = false;
  result.galleryEditorProbeAvailable = true;
  result.galleryEditorProbeFingerprint = "ac".repeat(32);
  result.galleryAppend = { token: "approved-gallery-photos", imageCount: 1, expiresAt: "2099-01-01T00:00:00.000Z" };
  let allowed = false;
  const dispatchId = "gallery-photo-operation", scope = { sourceScope: SCOPE, draftId: ID };
  const f = websiteUpdateFixture({ view, request: () => result, confirm: () => allowed,
    galleryProbe: () => ({ ...scope, expectedRevision: "revision-1", expectedBindingRevision: "binding-1", sectionId: "b".repeat(24), imageCount: 2 }),
    galleryPhotos: call => ({ ...scope, dispatchId, operationId: result.galleryAppend.token, url: WEBSITE_UPDATE_URL, revision: view.draft.revision,
      state: call.url.endsWith("-apply") ? "check-required" : "published" }) });
  await f.controller.open(f.species); await f.click(WEBSITE_UPDATE);
  assert.equal(f.button(apply), undefined);
  await f.click(GALLERY_PROBE); await f.click(apply);
  assert.equal(f.calls.some(call => call.url.endsWith("append-apply")), false);
  allowed = true; await f.click(apply);
  assert.deepEqual(f.calls.find(call => call.url.endsWith("append-apply")).body,
    { sourceScope: SCOPE, token: result.galleryAppend.token, confirmed: true });
  assert.match(visible(f.dialog), /Galeriefotos brauchen eine Rückprüfung/);
  assert.equal(f.button(apply), undefined);
  await f.click("Neue Galeriefotos auf der Website prüfen");
  assert.deepEqual(f.calls.find(call => call.url.endsWith("append-recheck")).body, { sourceScope: SCOPE, dispatchId });
  assert.match(visible(f.dialog), /Neue Galeriefotos auf der öffentlichen Website bestätigt/);
});

test("reordering an existing gallery requires a fresh editor check and actual final confirmation before input", async () => {
  const { view, result } = galleryUpdateReview(), apply = "Fotoreihenfolge übernehmen";
  view.websiteGalleryPilot = { active: true, selectable: false };
  view.editable.images.pop(); view.draft.document.images.pop();
  const { before, after } = result.galleryReview;
  before.splice(1, 1); after.pop(); after[0].websitePosition = 2;
  result.galleryEditorProbeAvailable = true;
  result.galleryEditorProbeFingerprint = "ac".repeat(32);
  result.galleryReorder = { token: "approved-gallery-reorder", imageCount: 2, expiresAt: "2099-01-01T00:00:00.000Z" };
  let allowed = false;
  const dispatchId = "retained-gallery-operation", scope = { sourceScope: SCOPE, draftId: ID };
  const f = websiteUpdateFixture({ view, request: () => result, confirm: () => allowed,
    galleryProbe: () => ({ ...scope, expectedRevision: "revision-1", expectedBindingRevision: "binding-1", sectionId: "b".repeat(24), imageCount: 2 }),
    galleryOrder: call => ({ ...scope, dispatchId, operationId: result.galleryReorder.token, url: WEBSITE_UPDATE_URL,
      state: call.url.endsWith("-apply") ? "check-required" : "published" }) });
  await f.controller.open(f.species); await f.click(WEBSITE_UPDATE);
  assert.equal(f.button(apply), undefined);
  await f.click(GALLERY_PROBE); await f.click(apply);
  assert.equal(f.calls.some(call => call.url.endsWith("reorder-apply")), false);
  allowed = true; await f.click(apply);
  assert.deepEqual(f.calls.find(call => call.url.endsWith("reorder-apply")).body,
    { sourceScope: SCOPE, token: result.galleryReorder.token, confirmed: true });
  assert.match(visible(f.dialog), /Fotoreihenfolge braucht eine Rückprüfung/);
  await f.click("Fotoreihenfolge auf der Website prüfen");
  assert.deepEqual(f.calls.find(call => call.url.endsWith("reorder-recheck")).body, { sourceScope: SCOPE, dispatchId });
  assert.match(visible(f.dialog), /Fotoreihenfolge auf der öffentlichen Website bestätigt/);
});

test("a confirmed partial gallery after reopening allows the next comparison in the same active pilot", async () => {
  const { view, result } = galleryUpdateReview();
  const scope = { sourceScope: SCOPE, draftId: ID }, dispatchId = "existing-partial-order";
  view.websiteGalleryTransfer = { ...scope, dispatchId, operationId: "original-gallery-order", state: "check-required",
    url: WEBSITE_UPDATE_URL, revision: view.draft.revision };
  view.websiteGalleryRecoveryPilot = { active: true, selectable: false };
  result.galleryEditorProbeAvailable = true;
  result.galleryEditorProbeFingerprint = "ac".repeat(32);
  const f = websiteUpdateFixture({ view, request: () => result,
    galleryOrder: () => ({ ...view.websiteGalleryTransfer, state: "partial" }) });
  await f.controller.open(f.species);
  await f.click("Fotoreihenfolge auf der Website prüfen");
  assert.match(visible(f.dialog), /Ein Teil der Reihenfolge ist bestätigt/);
  await f.click(WEBSITE_UPDATE);
  assert.ok(f.button(GALLERY_PROBE));
});

test("the gallery probe binds the exact public comparison and reports a current matching pilot result", async () => {
  const { view, result } = galleryUpdateReview();
  view.websiteGalleryPilot = { active: true, selectable: false };
  result.galleryEditorProbeAvailable = true;
  result.galleryEditorProbeFingerprint = "ac".repeat(32);
  const reply = { sourceScope: SCOPE, draftId: ID, expectedRevision: "revision-1", expectedBindingRevision: "binding-1",
    sectionId: "bc".repeat(12), imageCount: 3 };
  let currentCount = reply.imageCount;
  const f = websiteUpdateFixture({ view, request: () => result, galleryProbe: () => ({ ...reply, imageCount: currentCount }) });
  await f.controller.open(f.species);
  assert.equal(f.button(GALLERY_PROBE), undefined);
  await f.click(WEBSITE_UPDATE);
  await f.click(GALLERY_PROBE);
  const probe = f.calls.find(call => call.url === `${BASE}/website-gallery-probe`);
  assert.deepEqual(probe, { url: `${BASE}/website-gallery-probe`, method: "POST", body: { sourceScope: SCOPE,
    expectedRevision: "revision-1", expectedBindingRevision: "binding-1", expectedGalleryFingerprint: result.galleryEditorProbeFingerprint } });
  assert.equal(f.body.querySelector('[data-section="website-gallery-probe-result"]').textContent, "Galerie im Editor bestätigt · 3 Fotos");
  assert.equal(f.confirmations.length, 0);
  currentCount = 2;
  await f.click(GALLERY_PROBE);
  assert.equal(f.body.querySelector('[data-section="website-gallery-probe-result"]'), null);
  assert.match(visible(f.dialog), /Galerieprüfung gehört nicht eindeutig/);
  currentCount = reply.imageCount;
  await f.click(WEBSITE_UPDATE);
  await f.click(GALLERY_PROBE);
  await f.click("Website-Vergleich schließen");
  assert.equal(f.button(GALLERY_PROBE), undefined);
  assert.equal(f.body.querySelector('[data-section="website-gallery-probe-result"]'), null);
});

test("the gallery probe requires the current pilot and fingerprint and discards a result after an account change", async () => {
  const { view, result } = galleryUpdateReview();
  const qualified = { ...result, galleryEditorProbeAvailable: true, galleryEditorProbeFingerprint: "a".repeat(64) };
  for (const [pilot, payload] of [[{ active: false }, qualified], [{ active: true }, result],
    [{ active: true }, { ...qualified, galleryEditorProbeFingerprint: "b" }], [{ active: true }, { ...qualified, galleryReview: undefined }]]) {
    const f = websiteUpdateFixture({ view: { ...clone(view), websiteGalleryPilot: pilot }, request: () => payload });
    await f.controller.open(f.species);
    await f.click(WEBSITE_UPDATE);
    assert.equal(f.button(GALLERY_PROBE), undefined);
    assert.equal(f.calls.filter(call => call.url.endsWith("/website-gallery-probe")).length, 0);
  }
  view.websiteGalleryPilot = { active: true };
  const pending = deferred(), f = websiteUpdateFixture({ view, request: () => qualified, galleryProbe: () => pending.promise });
  await f.controller.open(f.species);
  await f.click(WEBSITE_UPDATE);
  const click = f.click(GALLERY_PROBE);
  await settle();
  f.state.workspaceStatus.user.version++;
  f.controller.stateChanged();
  pending.resolve({ sourceScope: SCOPE, draftId: ID, expectedRevision: "revision-1", expectedBindingRevision: "binding-1",
    sectionId: "ab".repeat(12), imageCount: 3 });
  await click;
  assert.equal(f.body.querySelector('[data-section="website-gallery-probe-result"]'), null);
  assert.equal(f.button(GALLERY_PROBE), undefined);
});

test("a gallery-only comparison can select its own pilot and obtains a fresh gallery fingerprint", async () => {
  const { view, result } = galleryUpdateReview();
  view.websiteGalleryPilot = { active: false, selectable: true };
  const freshFingerprint = "bc".repeat(32);
  const f = websiteUpdateFixture({ view,
    request: (_call, local) => local.view.websiteGalleryPilot.active
      ? { ...result, galleryEditorProbeAvailable: true, galleryEditorProbeFingerprint: freshFingerprint }
      : { ...result, galleryEditorProbeSelectable: true },
    galleryPilot: (_call, local) => {
      local.view.websiteGalleryPilot = { active: true, selectable: false };
      return clone(local.view);
    },
  });
  await f.controller.open(f.species);
  await f.click(WEBSITE_UPDATE);
  assert.equal(f.button(GALLERY_PROBE), undefined);
  await f.click(GALLERY_PILOT);
  const pilotRoute = `${BASE}/select-squarespace-pilot`;
  const posts = f.calls.filter(call => call.method === "POST");
  assert.deepEqual(posts.map(call => call.url), [WEBSITE_UPDATE_ROUTE, pilotRoute, WEBSITE_UPDATE_ROUTE]);
  assert.deepEqual(posts[1].body, { sourceScope: SCOPE, expectedRevision: "revision-1" });
  assert.equal(f.button(GALLERY_PROBE).disabled, false);
  assert.equal(f.button(GALLERY_PILOT), undefined);

  const other = websiteUpdateFixture({ view: { ...clone(view), websiteGalleryPilot: { active: false, selectable: false } },
    request: () => ({ ...result, galleryEditorProbeSelectable: true }) });
  await other.controller.open(other.species);
  await other.click(WEBSITE_UPDATE);
  assert.equal(other.button(GALLERY_PILOT), undefined);
  assert.equal(other.button(GALLERY_PROBE), undefined);
});

test("the website comparison reports no differences and clears when the visible approval changes", async () => {
  const f = websiteUpdateFixture(); await f.controller.open(f.species); await f.click(WEBSITE_UPDATE);
  assert.match(visible(f.dialog), /Keine Unterschiede in den geprüften Inhalten gefunden/);
  f.state.workspaceStatus.user.version++;
  f.controller.stateChanged();
  assert.doesNotMatch(visible(f.dialog), /Keine Unterschiede in den geprüften Inhalten gefunden/);
  assert.equal(f.calls.filter(call => call.method === "POST").length, 1);
});

test("the linked shared species offers the website comparison before its page reaches the public sitemap", async () => {
  const f = websiteUpdateFixture({ bind: false });
  f.state.websitePagesSnapshot = { status: "ready", pages: [] };
  f.species.editorial = { websiteUrl: WEBSITE_UPDATE_URL };
  await f.controller.open(f.species);
  assert.equal(f.button(WEBSITE_UPDATE).disabled, false);
  await f.click(WEBSITE_UPDATE);
  assert.ok(f.body.querySelector('[data-section="website-update-review"]'));

  const other = websiteUpdateFixture({ bind: false });
  other.species.editorial = { websiteUrl: WEBSITE_UPDATE_URL.replace("www.fnwildlifetravel.de", "example.org") };
  await other.controller.open(other.species);
  assert.equal(other.button(WEBSITE_UPDATE), undefined);
});

test("website text approval sends only checked rubrics and keeps title and layout proposals out of the text approval", async () => {
  const textRow = (rubricId, title) => ({ rubricId, title, blockId: "block-aaaaaaaaaaaaaaaaaaaaaaaa",
    before: [{ type: "heading", level: 4, text: title }, { type: "paragraph", text: "Alter Text" }],
    after: [{ type: "heading", level: 4, text: title }, { type: "paragraph", text: "Neuer Text <script>" }] });
  const title = { id: "title", label: "Seitentitel", before: ["Aktueller Titel"], after: ["Entwurfstitel"] };
  const f = websiteUpdateFixture({ request: () => ({ ...websiteUpdateResult([title]), textUpdate: {
    token: "website-review-fixture", expiresAt: "2099-01-01T00:00:00.000Z",
    eligible: [textRow("appearance", "Aussehen"), textRow("habitat", "Lebensraum")], remainingChanges: [title], blockers: [],
  } }), approve: () => ({ sourceScope: SCOPE, draftId: ID, expectedRevision: "revision-1", approvalId: "text-approval-fixture",
    approvedAt: "2026-11-21T11:42:00.000Z", rubrics: ["habitat"], externalPublication: "not-performed" }) });
  await f.controller.open(f.species);
  await f.click(WEBSITE_UPDATE);
  const approval = f.button("Ausgewählte Texte freigeben");
  assert.equal(approval.disabled, true);
  assert.match(visible(f.dialog), /Weitere Unterschiede.*Seitentitel.*Aktueller Titel/);
  assert.match(visible(f.dialog), /Wähle je Block eine Rubrik/);
  assert.match(visible(f.dialog), /Neuer Text <script>/);
  assert.equal(f.body.querySelector("script"), null);
  const habitat = f.input("Lebensraum");
  habitat.checked = true;
  await habitat.emit("change");
  assert.equal(approval.disabled, false);
  const appearance = f.input("Aussehen");
  appearance.checked = true;
  await appearance.emit("change");
  assert.equal(approval.disabled, true);
  appearance.checked = false;
  await appearance.emit("change");
  assert.equal(approval.disabled, false);
  await f.click("Ausgewählte Texte freigeben");
  assert.deepEqual(f.calls.filter(call => call.url.endsWith("/website-text-update-approve")), [{
    url: `${BASE}/website-text-update-approve`, method: "POST",
    body: { sourceScope: SCOPE, token: "website-review-fixture", rubricIds: ["habitat"], confirmed: true },
  }]);
  assert.match(visible(f.dialog), /Auf diesem Gerät zur Übertragung freigegeben · 1 Fachrubrik/);
  assert.equal(f.body.querySelector('[data-section="website-update-review"]'), null);
  assert.equal(f.button(CMS_CREATE), undefined);
});

test("a published rubric removal shows the missing heading and text and needs separate approval and confirmation", async () => {
  const blocks = (title, content) => [{ type: "heading", level: 4, text: title }, { type: "paragraph", text: content }];
  const blockId = `block-${"a".repeat(24)}`;
  const remove = { rubricId: "appearance", title: "Aussehen", blockId, kind: "remove", before: blocks("Aussehen", "Öffentlicher Text <script>"), after: [] };
  const replace = { rubricId: "food", title: "Nahrung", blockId, kind: "replace", before: blocks("Nahrung", "Bisherige Nahrung"), after: blocks("Nahrung", "Neue Nahrung") };
  const view = approvedCmsView();
  view.websiteTextTransferAvailable = true;
  let confirmed = false;
  const f = websiteUpdateFixture({ view, request: () => ({ ...websiteUpdateResult(), textUpdate: {
    token: "website-removal-token", expiresAt: "2099-01-01T00:00:00.000Z", eligible: [remove, replace], remainingChanges: [],
  } }), approve: () => ({ sourceScope: SCOPE, draftId: ID, expectedRevision: "revision-1", approvalId: "remove-approval",
    approvedAt: "2026-11-21T11:42:00.000Z", rubrics: ["appearance"], externalPublication: "not-performed" }),
  confirm: () => confirmed, transfer: () => ({ sourceScope: SCOPE, draftId: ID, approvalId: "remove-approval", dispatchId: "remove-dispatch",
    revision: "revision-1", state: "published", externalPublication: "confirmed" }) });
  await f.controller.open(f.species); await f.click(WEBSITE_UPDATE);
  const panel = f.body.querySelector('[data-section="website-update-review"]');
  assert.match(panel.textContent, /Aussehen von der Website entfernen.*Öffentlicher Text <script>.*Nach dem Entfernen.*Überschrift und Text entfallen/);
  assert.equal(panel.querySelector("script"), null);
  assert.equal(f.button("Ausgewählte Änderungen freigeben").disabled, true);
  await f.check("Aussehen von der Website entfernen");
  assert.equal(f.button("Ausgewählte Änderungen freigeben").disabled, false);
  await f.check("Nahrung");
  assert.equal(f.button("Ausgewählte Änderungen freigeben").disabled, true);
  await f.check("Nahrung", false);
  await f.click("Ausgewählte Änderungen freigeben");
  assert.deepEqual(f.calls.find(call => call.url.endsWith("-approve")).body,
    { sourceScope: SCOPE, token: "website-removal-token", rubricIds: ["appearance"], confirmed: true });

  await f.click("Freigegebene Texte übertragen");
  assert.match(f.confirmations.at(-1).message, /mitsamt Überschrift und Text von der öffentlichen Seite entfernt/);
  assert.equal(f.calls.some(call => call.url.endsWith("-apply")), false);
  confirmed = true; await f.click("Freigegebene Texte übertragen");
  assert.deepEqual(f.calls.find(call => call.url.endsWith("-apply")).body,
    { sourceScope: SCOPE, approvalId: "remove-approval", confirmed: true });
});

test("a website comparison rejects ambiguous empty sides and does not offer an unbound insertion", async () => {
  const present = [{ type: "heading", level: 4, text: "Aussehen" }, { type: "paragraph", text: "Ein öffentlicher Text" }];
  const row = { rubricId: "appearance", title: "Aussehen", blockId: `block-${"a".repeat(24)}`, kind: "remove", before: present, after: [] };
  for (const patch of [{ before: [] }, { after: present }, { kind: "replace" }, { kind: "insert", before: [], after: present }, { before: present.slice(0, 1) }]) {
    const f = websiteUpdateFixture({ request: () => ({ ...websiteUpdateResult(), textUpdate: { token: "removal-token",
      expiresAt: "2099-01-01T00:00:00.000Z", eligible: [{ ...row, ...patch }], remainingChanges: [] } }) });
    await f.controller.open(f.species); await f.click(WEBSITE_UPDATE);
    assert.match(visible(f.dialog), /Vergleich gehört nicht eindeutig/);
    assert.equal(f.button("Ausgewählte Änderungen freigeben"), undefined);
    assert.equal(f.button("Ausgewählte Texte freigeben"), undefined);
  }
});

test("the website comparison explains an unqualified rubric even when every change needs manual review", async () => {
  const f = websiteUpdateFixture({ request: () => ({ ...websiteUpdateResult([
    { id: "section:appearance:1", label: "Aussehen", before: ["Alter Text"], after: ["Neuer Text"] },
  ]), textBlockers: [{ rubricId: "appearance", title: "Aussehen", code: "rubric-split-across-blocks" }] }) });
  await f.controller.open(f.species);
  await f.click(WEBSITE_UPDATE);
  assert.match(visible(f.dialog), /Aussehen · Der Text ist auf mehrere Squarespace-Blöcke verteilt/);
  assert.equal(f.button("Ausgewählte Texte freigeben"), undefined);
});

test("website transfer requires a publication confirmation and presents a read-only recovery on an uncertain response", async () => {
  const view = approvedCmsView();
  view.websiteTextTransferAvailable = true;
  view.websiteTextApproval = { approvalId: "saved-choice", rubrics: ["appearance"] };
  let approved = false;
  const f = websiteUpdateFixture({ view, confirm: () => approved, transfer(call) {
    const stage = call.url.endsWith("-apply") ? { state: "check-required", externalPublication: "unconfirmed" }
      : { state: "published", externalPublication: "confirmed" };
    return { sourceScope: SCOPE, draftId: ID, approvalId: "saved-choice", dispatchId: "website-dispatch", revision: "revision-1", ...stage };
  } });
  await f.controller.open(f.species);
  await f.click("Freigegebene Texte übertragen");
  assert.equal(f.calls.some(call => call.url.endsWith("/website-text-update-apply")), false);
  approved = true;
  await f.click("Freigegebene Texte übertragen");
  assert.match(f.confirmations.at(-1).title, /jetzt auf der Website veröffentlichen/);
  assert.deepEqual(f.calls.find(call => call.url.endsWith("/website-text-update-apply")).body,
    { sourceScope: SCOPE, approvalId: "saved-choice", confirmed: true });
  assert.equal(f.button("Freigegebene Texte übertragen"), undefined);
  await f.click("Übertragung auf der Website prüfen");
  assert.deepEqual(f.calls.find(call => call.url.endsWith("/website-text-update-recheck")).body,
    { sourceScope: SCOPE, dispatchId: "website-dispatch" });
  assert.match(visible(f.dialog), /Fachtexte gespeichert und auf der öffentlichen Website geprüft/);
  assert.equal(f.button("Übertragung auf der Website prüfen"), undefined);
});

const ROLLBACK_START = "Rücknahme prüfen", ROLLBACK_APPROVE = "Rücknahme freigeben", ROLLBACK_APPLY = "Freigegebene Rücknahme übertragen";
const ROLLBACK_CHECK = "Rücknahme auf der Website prüfen", FORWARD_DISPATCH = "earlier-forward-dispatch";
const ORIGINAL_TRANSFER = { state: "published", externalPublication: "confirmed", dispatchId: FORWARD_DISPATCH, approvalId: "earlier-forward-approval", revision: "revision-older" };
const ROLLBACK_APPROVAL = { sourceScope: SCOPE, draftId: ID, expectedRevision: "revision-1", approvalId: "rollback-approval", rollbackOf: FORWARD_DISPATCH,
  approvedAt: "2026-11-21T11:42:00.000Z", rubrics: ["appearance"], externalPublication: "not-performed" };
function rollbackTexts() {
  const contents = text => [{ type: "heading", level: 4, text: "Aussehen" }, { type: "paragraph", text }];
  return { sourceScope: SCOPE, draftId: ID, dispatchId: FORWARD_DISPATCH, expectedRevision: "revision-1", expectedBindingRevision: "binding-1",
    url: WEBSITE_UPDATE_URL, token: "rollback-current-token", expiresAt: "2099-01-01T00:00:00.000Z",
    rows: [{ rubricId: "appearance", title: "Aussehen", before: contents("Aktueller Text auf der Website"), after: contents("Originaltext <script>") }] };
}
function rollbackView() {
  return { ...approvedCmsView(), websiteTextTransferAvailable: true, websiteTextRollbackAvailable: true,
    websiteTextRollbackCandidate: clone(ORIGINAL_TRANSFER), websiteTextTransfer: clone(ORIGINAL_TRANSFER) };
}

test("rollback compares published and original texts before a separate local approval and confirmed dispatch", async () => {
  let confirm = false;
  const f = websiteUpdateFixture({ view: rollbackView(), rollbackPreview: rollbackTexts, rollbackApprove: () => ROLLBACK_APPROVAL, confirm: () => confirm,
    transfer: call => ({ sourceScope: SCOPE, draftId: ID, approvalId: "rollback-approval", rollbackOf: FORWARD_DISPATCH, dispatchId: "rollback-dispatch", revision: "revision-1",
      ...(call.url.endsWith("-apply") ? { state: "check-required", externalPublication: "unconfirmed" } : { state: "published", externalPublication: "confirmed" }) }) });
  await f.controller.open(f.species); await f.click(ROLLBACK_START);
  const panel = f.body.querySelector('[data-section="website-rollback-review"]');
  assert.match(panel.textContent, /Aktuell veröffentlichter Text.*Aktueller Text auf der Website.*Frühere Fassung zur Wiederherstellung.*Originaltext <script>/);
  assert.equal(panel.querySelector("script"), null);
  assert.equal(f.button(ROLLBACK_APPLY), undefined);
  assert.deepEqual(f.calls.filter(call => call.method === "POST"), [{ url: `${BASE}/website-text-rollback-preview`, method: "POST",
    body: { sourceScope: SCOPE, dispatchId: FORWARD_DISPATCH, expectedRevision: "revision-1", expectedBindingRevision: "binding-1" } }]);
  await f.click(ROLLBACK_APPROVE);
  assert.deepEqual(f.calls.find(call => call.url.endsWith("/website-text-rollback-approve")).body,
    { sourceScope: SCOPE, dispatchId: FORWARD_DISPATCH, token: "rollback-current-token", confirmed: true });
  assert.equal(f.calls.some(call => call.url.endsWith("-apply")), false);
  assert.equal(f.button(ROLLBACK_START), undefined);
  assert.match(visible(f.dialog), /Rücknahme auf diesem Gerät freigegeben/);
  await f.click(ROLLBACK_APPLY);
  assert.match(f.confirmations.at(-1).title, /Frühere Fachtexte jetzt auf der Website wiederherstellen/);
  assert.equal(f.calls.some(call => call.url.endsWith("-apply")), false);
  confirm = true; await f.click(ROLLBACK_APPLY);
  assert.deepEqual(f.calls.find(call => call.url.endsWith("-apply")).body, { sourceScope: SCOPE, approvalId: "rollback-approval", confirmed: true });
  assert.match(visible(f.dialog), /Rücknahme braucht eine Rückprüfung/);
  await f.click(ROLLBACK_CHECK);
  assert.deepEqual(f.calls.find(call => call.url.endsWith("-recheck")).body, { sourceScope: SCOPE, dispatchId: "rollback-dispatch" });
  assert.match(visible(f.dialog), /Frühere Fachtexte wiederhergestellt und auf der öffentlichen Website geprüft/);
  assert.equal(f.button(ROLLBACK_CHECK), undefined);
  assert.equal(f.button(ROLLBACK_START), undefined);
});

test("a released removal can be reviewed as restoration of a rubric that is absent on the public page", async () => {
  const result = rollbackTexts();
  result.rows[0] = { ...result.rows[0], kind: "insert", before: [] };
  const f = websiteUpdateFixture({ view: rollbackView(), rollbackPreview: () => result, rollbackApprove: () => ROLLBACK_APPROVAL,
    confirm: () => false });
  await f.controller.open(f.species); await f.click(ROLLBACK_START);
  const panel = f.body.querySelector('[data-section="website-rollback-review"]');
  assert.match(panel.textContent, /Diese Rubrik ist auf der Website derzeit nicht vorhanden.*Frühere Fassung zur Wiederherstellung.*Originaltext <script>/);
  assert.equal(panel.querySelector("script"), null);
  await f.click(ROLLBACK_APPROVE); await f.click(ROLLBACK_APPLY);
  assert.match(f.confirmations.at(-1).title, /auf der Website wiederherstellen/);
  assert.equal(f.calls.some(call => call.url.endsWith("-apply")), false);
});

test("rollback retries target only the last confirmed forward transfer, including after an unchanged rollback", async () => {
  const view = { ...rollbackView(), websiteTextRollbackCandidate: ORIGINAL_TRANSFER, websiteTextApproval: ROLLBACK_APPROVAL,
    websiteTextTransfer: { ...ORIGINAL_TRANSFER, state: "unchanged", externalPublication: "not-performed", rollbackOf: FORWARD_DISPATCH,
      approvalId: ROLLBACK_APPROVAL.approvalId, dispatchId: "earlier-rollback-dispatch" } };
  const f = websiteUpdateFixture({ view, rollbackPreview: rollbackTexts });
  f.state.workspaceStatus.connection = "offline"; await f.controller.open(f.species);
  assert.equal(f.button(ROLLBACK_START).disabled, true);
  f.state.workspaceStatus.connection = "online"; f.controller.stateChanged();
  await f.click(ROLLBACK_START);
  assert.equal(f.calls.find(call => call.url.endsWith("/website-text-rollback-preview")).body.dispatchId, FORWARD_DISPATCH);
  await f.click("Rücknahmevorschau schließen");
  assert.equal(f.body.querySelector('[data-section="website-rollback-review"]'), null);
  for (const patch of [{ websiteTextRollbackAvailable: undefined }, { websiteTextRollbackCandidate: null, websiteTextTransfer: ORIGINAL_TRANSFER },
    { websiteTextTransfer: { ...view.websiteTextTransfer, state: "check-required" } },
    { websiteTextTransfer: { ...view.websiteTextTransfer, state: "published", externalPublication: "confirmed" } }]) {
    const other = websiteUpdateFixture({ view: { ...view, ...patch } }); await other.controller.open(other.species);
    assert.equal(other.button(ROLLBACK_START), undefined);
  }
});

test("rollback rejects unrelated previews and approvals and hides content after a session change", async () => {
  for (const patch of [{ dispatchId: "wrong-dispatch" }, { expectedBindingRevision: "wrong-binding" }, { url: `${WEBSITE_UPDATE_URL}-other` },
    { expiresAt: "2000-01-01T00:00:00.000Z" }, { rows: [...rollbackTexts().rows, ...rollbackTexts().rows] }]) {
    const f = websiteUpdateFixture({ view: rollbackView(), rollbackPreview: () => ({ ...rollbackTexts(), ...patch }) });
    await f.controller.open(f.species); await f.click(ROLLBACK_START);
    assert.equal(f.button(ROLLBACK_APPROVE), undefined);
    assert.match(visible(f.dialog), /Rücknahmevorschau gehört nicht eindeutig/);
  }
  const invalid = websiteUpdateFixture({ view: rollbackView(), rollbackPreview: rollbackTexts,
    rollbackApprove: () => ({ ...ROLLBACK_APPROVAL, rollbackOf: "different-dispatch" }) });
  await invalid.controller.open(invalid.species); await invalid.click(ROLLBACK_START); await invalid.click(ROLLBACK_APPROVE);
  assert.match(visible(invalid.dialog), /Rücknahmefreigabe wurde nicht eindeutig bestätigt/);
  assert.equal(invalid.button(ROLLBACK_APPLY), undefined);
  const waiting = deferred(), changed = websiteUpdateFixture({ view: rollbackView(), rollbackPreview: () => waiting.promise });
  await changed.controller.open(changed.species);
  const pending = changed.click(ROLLBACK_START); await settle();
  changed.state.workspaceStatus.user.version++; changed.controller.stateChanged(); waiting.resolve(rollbackTexts()); await pending;
  assert.doesNotMatch(visible(changed.dialog), /Originaltext <script>/);
  assert.equal(changed.button(ROLLBACK_APPROVE), undefined);
});

test("the website comparison needs a synced publishing approval and a known public page", async () => {
  const noPublicPage = websiteUpdateFixture({ bind: false }); await noPublicPage.controller.open(noPublicPage.species);
  assert.equal(noPublicPage.button(WEBSITE_UPDATE), undefined);
  assert.ok(noPublicPage.button(CMS_CREATE));
  const unapproved = approvedCmsView(); unapproved.sync.sharedApprovalConfirmed = false;
  for (const [view, status] of [[unapproved, {}], [approvedCmsView(), { connection: "offline" }],
    [approvedCmsView(), { user: { id: "writer-person", role: "contributor", version: 1 } }], [approvedCmsView(), { readOnlySession: true }]]) {
    const f = websiteUpdateFixture({ view }); Object.assign(f.state.workspaceStatus, status);
    await f.controller.open(f.species);
    const button = f.button(WEBSITE_UPDATE);
    assert.equal(button.disabled, true);
    await button.emit("click", { force: true });
    assert.equal(f.calls.some(call => call.url === WEBSITE_UPDATE_ROUTE), false);
  }
  const dirty = websiteUpdateFixture(); await dirty.controller.open(dirty.species); await dirty.type("Seitentitel", "Neue offene Eingabe");
  assert.equal(dirty.button(WEBSITE_UPDATE).disabled, true);
  await dirty.button(WEBSITE_UPDATE).emit("click", { force: true });
  assert.equal(dirty.calls.some(call => call.url === WEBSITE_UPDATE_ROUTE), false);
  assert.equal(dirty.input("Seitentitel").value, "Neue offene Eingabe");
});

test("a website comparison rejects misbound content and an old response after a permission change", async () => {
  for (const change of [result => { result.target.url = "https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/another-owl"; },
    result => { result.expectedBindingRevision = "different-revision"; }, result => { result.externalPublication = "performed"; },
    result => { result.changes = [{ id: "bad", label: "Unzulässig", before: null, after: [42] }]; }]) {
    const f = websiteUpdateFixture({ request() { const result = websiteUpdateResult(); change(result); return result; } });
    await f.controller.open(f.species); await f.click(WEBSITE_UPDATE);
    assert.equal(f.body.querySelector('[data-section="website-update-review"]'), null);
    assert.match(visible(f.dialog), /gehört nicht eindeutig/);
    assert.equal(f.calls.filter(call => call.method === "POST").length, 1);
  }
  const waiting = deferred(), f = websiteUpdateFixture({ request: () => waiting.promise });
  await f.controller.open(f.species);
  const inflight = f.click(WEBSITE_UPDATE); await settle();
  f.state.workspaceStatus.permissions.canApprove = false; f.controller.stateChanged();
  waiting.resolve(websiteUpdateResult([{ id: "title", label: "Titel", before: ["Früherer Text"], after: ["VERALTETE WEBSITE-VORSCHAU"] }]));
  await inflight;
  assert.equal(f.body.querySelector('[data-section="website-update-review"]'), null);
  assert.doesNotMatch(visible(f.dialog), /VERALTETE WEBSITE-VORSCHAU/);
  assert.equal(f.calls.filter(call => call.method === "POST").length, 1);
});

test("eine geänderte Website-Adresse öffnet weiterhin den vorhandenen gemeinsamen Artentwurf", async () => {
  const f = fixture();
  f.species.slug = "corrected-owl";
  f.state.websitePagesSnapshot = { status: "ready", pages: [{ slug: f.species.slug }] };
  await f.controller.open(f.species, { images: "gallery" });
  assert.ok(f.calls.some(call => call.url === BASE));
  assert.ok(f.button("Entwurf speichern"));
  assert.equal(f.button("Artseitenentwurf anlegen"), undefined);
});

test("Eine veröffentlichte Artseite öffnet ohne vorhandenen Entwurf direkt den angeforderten Bildbereich", async () => {
  for (const [mode, heading, field] of [["gallery", "Galeriefotos", "Bildergalerie vorsehen"], ["hero", "Titelbild und Fokus", "Titelbild"],
    ["overview", "Übersichtsbild, Fokus und Kurztext", "Übersichtsbild"]]) {
    const edition = draftView();
    const url = "https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/fixture-owl";
    const api = "/api/page-authoring/species/fixture-owl";
    const f = fixture({ noDraft: true, request(call) {
      if (call.url === `${api}/website-preview`) {
        assert.deepEqual(call.body, { sourceScope: SCOPE, draftId: null, expectedRevision: null });
        return { sourceScope: SCOPE, speciesId: "fixture-owl", draftId: null, expectedRevision: null, found: true,
          proposed: edition.editable, token: "website-token", expiresAt: new Date(Date.now() + 60000).toISOString(), url };
      }
      if (call.url === `${api}/website-adopt`) {
        assert.deepEqual(call.body, { sourceScope: SCOPE, confirmed: true, token: "website-token" });
        return edition;
      }
    } });
    f.state.websitePagesSnapshot = { status: "ready", pages: [{ slug: f.species.slug, url }] };
    await f.controller.open(f.species, { images: mode });
    assert.ok(visible(f.dialog).includes(heading));
    assert.equal(f.button("Artseitenentwurf anlegen"), undefined);
    assert.equal(f.calls.filter(call => call.method === "POST").length, 1);
    await f.click("Bestehende Artseite zur Bearbeitung öffnen");
    assert.ok(f.input(field));
    assert.ok(f.button("Entwurf speichern"));
    assert.deepEqual(f.calls.filter(call => call.method === "POST").map(call => call.url), [`${api}/website-preview`, `${api}/website-adopt`]);
  }
});
test("Titel- und Regionsbild behalten eigene Bildfokusse und die Kachel ihren Kurztext", async () => {
  const view = draftView();
  view.editable.images.push({ id: "position-second", assetId: "image-second", alt: "Ein zweites Bild", caption: "", decorative: false });
  const f = fixture({ view, localImage: true }); await f.controller.open(f.species);
  await f.select("Website-Zielbereich", "/wildlife/costarica");
  assert.match(visible(f.body), /Zieladresse \/wildlife\/costarica\/fixture-owl/);
  await f.select("Titelbild", "position-first"); await f.select("Übersichtsbild", "position-second");
  const titleSurface = all(f.body).find(node => node.className === "page-authoring-focus-image");
  const image = titleSurface.querySelector("img"); image.naturalWidth = 400;
  image.getBoundingClientRect = () => ({ left: 40, top: 20, width: 200, height: 100 });
  await titleSurface.emit("pointerdown", { button: 0, pointerId: 1, clientX: 200, clientY: 45 });
  await titleSurface.emit("pointermove", { pointerId: 1, clientX: 260, clientY: 65 });
  await titleSurface.emit("pointerup", { pointerId: 1 });
  await titleSurface.emit("pointermove", { pointerId: 1, clientX: 1, clientY: 1 });
  await f.type("Übersichtsbild: Bildfokus horizontal", "33"); await f.type("Übersichtsbild: Bildfokus vertikal", "26");
  await f.type("Kurztext für die Regionskachel", "Ein Kurztext für die Übersicht.");
  await f.click("Speichern und Vorschau prüfen");
  const expected = { hero: { imageId: "position-first", x: 1, y: 0.45 }, overview: {
    imageId: "position-second", x: 0.33, y: 0.26, text: "Ein Kurztext für die Übersicht." } };
  assert.deepEqual(f.view().editable.presentation, expected);
  assert.equal(f.view().editable.parentPath, "/wildlife/costarica");
  await f.controller.open(f.species);
  assert.equal(f.input("Titelbild").value, "position-first"); assert.equal(f.input("Titelbild: Bildfokus vertikal").value, "45");
  assert.equal(f.input("Übersichtsbild").value, "position-second"); assert.equal(f.input("Kurztext für die Regionskachel").value, expected.overview.text);
  await f.select("Übersichtsbild", "position-first");
  assert.equal(f.input("Kurztext für die Regionskachel").value, expected.overview.text);
  assert.equal(f.input("Übersichtsbild: Bildfokus vertikal").value, "50");
  await f.click("Bild aus Entwurf entfernen"); await f.click("Entwurf speichern");
  assert.deepEqual(f.view().editable.presentation, { hero: null, overview: null });
  assert.equal(cmsPosts(f).length, 0);
});

test("Direkte Galerieaktionen öffnen ihren Bildbereich und speichern im selben Artseitenentwurf", async () => {
  const f = fixture({ request(call) {
    if (call.url.endsWith("/images/import")) return { sourceScope: SCOPE, image: { id: "image-new", localAvailable: true } };
  } });
  await f.controller.open(f.species, { images: "gallery" });
  assert.equal(f.button("Galeriefotos").getAttribute("aria-pressed"), "true");
  assert.equal(f.input("Seitentitel"), undefined);
  const picker = f.input("Bilddateien auswählen");
  picker.files = [{ name: "Exemplar.png", size: 3 }];
  await picker.emit("change"); await settle();
  await f.click("Bild aus Entwurf entfernen");
  await f.click("Entwurf speichern");
  const [added] = f.view().editable.images;
  assert.equal(added.assetId, "image-new");
  assert.equal(f.view().editable.images.length, 1);
  assert.equal(f.calls.find(call => call.url.endsWith("/images/import")).body.dataBase64, "YWJj");

  await f.controller.close();
  await f.controller.open(f.species, { images: "hero" });
  assert.equal(f.button("Titelbild und Fokus").getAttribute("aria-pressed"), "true");
  assert.equal(f.input("Übersichtsbild"), undefined);
  await f.select("Titelbild", added.id);
  await f.type("Titelbild: Bildfokus horizontal", "27");

  await f.click("Übersichtsbild, Fokus und Kurztext");
  assert.equal(f.input("Titelbild"), undefined);
  await f.select("Übersichtsbild", added.id);
  await f.type("Übersichtsbild: Bildfokus vertikal", "63");
  await f.type("Kurztext für die Regionskachel", "Kurztext für die Übersicht.");
  await f.click("Entwurf speichern");
  assert.deepEqual(f.view().editable.presentation, {
    hero: { imageId: added.id, x: 0.27, y: 0.5 },
    overview: { imageId: added.id, x: 0.5, y: 0.63, text: "Kurztext für die Übersicht." },
  });

  await f.controller.close();
  await f.controller.open(f.species, { images: "overview" });
  assert.equal(f.button("Übersichtsbild, Fokus und Kurztext").getAttribute("aria-pressed"), "true");
  assert.equal(f.input("Übersichtsbild").value, added.id);
  assert.equal(f.input("Kurztext für die Regionskachel").value, "Kurztext für die Übersicht.");
  assert.equal(cmsPosts(f).length, 0);
});

test("Fokusbereich lädt das gewählte Projektbild direkt und bietet bei leerem Entwurf den Galeriewechsel", async () => {
  const existing = fixture(); await existing.controller.open(existing.species, { images: "hero" });
  await existing.select("Titelbild", "position-first");
  assert.equal(existing.input("Titelbild: Bildfokus horizontal"), undefined);
  await existing.click("Bild vom Projekt laden");
  assert.ok(existing.input("Titelbild: Bildfokus horizontal"));

  const fresh = fixture({ noDraft: true, request(call, state) {
    if (call.url !== "/api/page-authoring/drafts" || call.method !== "POST") return;
    const created = draftView(); created.draft.id = call.body.draftId; created.editable.images = []; created.draft.document.images = [];
    state.view = created; return clone(created);
  } });
  await fresh.controller.open(fresh.species, { images: "overview" });
  assert.equal(fresh.input("Bilddateien auswählen"), undefined);
  await fresh.select("Neuer Website-Zielbereich", "/wildlife/afrika");
  await fresh.click("Artseitenentwurf anlegen");
  assert.equal(fresh.button("Übersichtsbild, Fokus und Kurztext").getAttribute("aria-pressed"), "true");
  assert.match(visible(fresh.body), /Füge zuerst unter „Galeriefotos“ ein Foto zum Entwurf hinzu/);
  await fresh.click("Galeriefotos");
  assert.ok(fresh.input("Bilddateien auswählen"));
  assert.equal(fresh.calls.filter(call => call.method === "POST").length, 1);
});
test("Der Regionswähler lädt vorhandene eigene Zielpfade und lässt einen Wechsel zu", async () => {
  const view = draftView(); view.editable.parentPath = "/wildlife/anderes-gebiet";
  const f = fixture({ view }); await f.controller.open(f.species);
  assert.equal(f.input("Website-Zielbereich").value, "other");
  assert.equal(f.input("Anderer Website-Bereich (Pfad)").value, "/wildlife/anderes-gebiet");
  await f.select("Website-Zielbereich", "/wildlife/afrika");
  await f.select("Website-Zielbereich", "other");
  assert.equal(f.input("Anderer Website-Bereich (Pfad)").value, "/wildlife/anderes-gebiet");
  await f.type("Anderer Website-Bereich (Pfad)", "/wildlife/noch-ein-gebiet"); await f.click("Entwurf speichern");
  assert.equal(f.view().editable.parentPath, "/wildlife/noch-ein-gebiet");
});
test("Seitenkonflikt zeigt die beiden Texte und übernimmt eine entschiedene gemeinsame Fassung erst nach Bestätigung", async () => {
  const view = draftView(); view.sync.state = "conflict"; view.sync.localConflict = true;
  let queueOpen = true, consent = false;
  const label = "Gemeinsame Fassung als neuen lokalen Entwurf übernehmen";
  const server = { ...clone(view.draft.document), title: "Gemeinsamer Testtext",
    introduction: [{ type: "paragraph", text: "Text aus dem anderen Profil" }] };
  const f = fixture({ view, confirm: () => consent, request(call, local) {
    if (call.url.endsWith("/conflict-preview")) return { sourceScope: SCOPE, draftId: ID, localRevision: view.draft.revision,
      bindingRevision: view.sync.bindingRevision, serverRevision: "server-revision", serverDataHash: "a".repeat(64),
      localDocument: view.draft.document, serverDocument: server, queueOpen };
    if (call.url.endsWith("/conflict-adopt")) {
      const next = draftView(); next.draft.document = clone(server); next.editable.title = server.title;
      next.draft.revision = "new-local-version"; local.view = next; return clone(next);
    }
  } });
  await f.controller.open(f.species); await f.click("Seitenfassungen vergleichen");
  assert.match(visible(f.body), /Eigene gespeicherte Fassung.*Eigene Einleitung/s);
  assert.match(visible(f.body), /Aktuelle gemeinsame Fassung.*Text aus dem anderen Profil/s);
  assert.match(visible(f.body), /Bitte den offenen Konflikt zuerst/); assert.equal(f.button(label), undefined);
  queueOpen = false; await f.click("Seitenfassungen vergleichen");
  await f.click(label); assert.equal(f.calls.filter(call => call.url.endsWith("/conflict-adopt")).length, 0);
  consent = true; await f.click(label);
  const action = f.calls.find(call => call.url.endsWith("/conflict-adopt"));
  assert.deepEqual({ ...action.body, mutationId: null }, { sourceScope: SCOPE, draftId: ID, expectedRevision: view.draft.revision,
    expectedBindingRevision: view.sync.bindingRevision, serverRevision: "server-revision", serverDataHash: "a".repeat(64), confirmed: true, mutationId: null });
  assert.equal(f.input("Seitentitel").value, server.title); assert.equal(f.button(label), undefined);
  assert.equal(cmsPosts(f).length, 0); assert.equal(f.calls.some(call => call.url.endsWith("/sync")), false);
});
function approvedCmsView(status = null) {
  const view = draftView(); view.approval = { id: "approval-fixture", revision: view.draft.revision, kind: "approval" };
  view.sync.sharedApprovalConfirmed = true;
  if (status) view.cms = { id: "attempt-fixture", draftId: ID, planId: "plan-fixture", status,
    matchesCurrentRevision: true, stateRevision: "a".repeat(64), revision: view.draft.revision };
  return view;
}
function cmsFixture(options = {}) {
  return fixture({ ...options, cmsAvailable: Object.hasOwn(options, "cmsAvailable") ? options.cmsAvailable : true,
    view: options.view || approvedCmsView(),
    async request(call, local) {
      const result = options.request ? await options.request(call, local) : undefined; if (result !== undefined) return result;
      if (call.url.endsWith("/prepare-cms-plan")) return { ...clone(local.view), artifact: {
        id: "plan-fixture", kind: "cms-plan", draftId: ID, revision: local.view.draft.revision,
        payload: { privatePlanProof: "PRIVATE_PLAN_MUST_NOT_RENDER" } } };
      if (call.url.endsWith("/begin-cms-attempt")) {
        local.view.cms = approvedCmsView("prepared").cms; return clone(local.view);
      }
      if (call.url.endsWith("/create-unpublished-page")) {
        local.view.cms = { ...approvedCmsView("saved-unpublished").cms, status: options.resultStatus || "saved-unpublished" };
        return clone(local.view);
      }
    },
  });
}

function recheckFixture(options = {}) {
  const view = options.view || approvedCmsView("dispatched");
  if (!options.view) view.cms.canRecheckSave = true;
  const f = cmsFixture({ ...options, view });
  Object.assign(f.state.workspaceStatus, { readOnlySession: false, user: { id: "fixture-publisher", role: "publisher", version: 1 } });
  return f;
}

function confirmedRecheck(view) {
  const next = clone(view);
  Object.assign(next.cms, { status: "saved-unpublished", stateRevision: "b".repeat(64), canRecheckSave: false,
    receipt: { schemaVersion: 2, status: "saved-unpublished", attemptId: next.cms.id } });
  return next;
}

test("a bound blank Squarespace draft continues by its current attempt revision and switches to readback after an uncertain save", async () => {
  const view = approvedCmsView("uncertain");
  Object.assign(view.cms, { canContinueDraft: true, continuationStarted: true });
  const f = recheckFixture({ view, request(call, local) {
    if (call.url.endsWith("/continue-squarespace-draft")) {
      const next = clone(local.view);
      Object.assign(next.cms, { stateRevision: "b".repeat(64), canContinueDraft: false, canRecheckSave: true });
      local.view = next;
      return clone(next);
    }
  } });
  await f.controller.open(f.species);
  assert.equal(f.button(CMS_CREATE), undefined);
  assert.equal(f.button(CMS_CONTINUE).disabled, false);
  assert.match(visible(f.dialog), /Ist er leer und deaktiviert, setzt er denselben Auftrag fort/);
  await f.click(CMS_CONTINUE);
  assert.deepEqual(f.calls.filter(call => call.method === "POST"), [{
    url: `${BASE}/continue-squarespace-draft`, method: "POST", body: {
      sourceScope: SCOPE, draftId: ID, attemptId: "attempt-fixture", expectedStateRevision: "a".repeat(64),
    },
  }]);
  assert.equal(f.button(CMS_CONTINUE), undefined);
  assert.equal(f.button(CMS_CREATE).disabled, true);
  assert.equal(f.button(CMS_RECHECK).disabled, false);
});

test("the CMS readback checks the exact saved attempt and only sends the dedicated request", async () => {
  const f = recheckFixture({ request(call, local) {
    if (call.url.endsWith("/recheck-squarespace-save")) return confirmedRecheck(local.view);
  } });
  await f.controller.open(f.species);
  const section = f.body.querySelector('[data-editor-group="Website-Vorbereitung"]');
  assert.ok(all(section).includes(f.button(CMS_RECHECK)));
  assert.equal(f.button(CMS_RECHECK).disabled, false);
  await f.click(CMS_RECHECK);
  assert.deepEqual(f.calls.filter(call => call.method === "POST"), [{
    url: `${BASE}/recheck-squarespace-save`, method: "POST", body: {
      sourceScope: SCOPE, draftId: ID, attemptId: "attempt-fixture", expectedStateRevision: "a".repeat(64),
    },
  }]);
  assert.match(visible(f.dialog), /Gespeicherter Squarespace-Entwurf bestätigt/);
  assert.equal(f.button(CMS_RECHECK), undefined);
  assert.equal(f.button(CMS_CREATE).disabled, true);
});

test("CMS readback requires the backend capability, an online write context and saved inputs", async () => {
  const noCapability = cmsFixture({ view: approvedCmsView("dispatched") });
  await noCapability.controller.open(noCapability.species);
  assert.equal(noCapability.button(CMS_RECHECK), undefined);
  for (const change of [f => { f.state.workspaceStatus.connection = "offline"; },
    f => { f.state.workspaceStatus.readOnlySession = true; }, f => { f.state.workspaceStatus.permissions.canApprove = false; },
    f => { f.state.editMode = false; }, f => f.type("Seitentitel", "Noch nicht gespeicherter Titel")]) {
    const f = recheckFixture(); await f.controller.open(f.species);
    const button = f.button(CMS_RECHECK);
    assert.ok(button);
    await change(f); f.controller.stateChanged();
    const currentButton = f.button(CMS_RECHECK);
    assert.equal(currentButton.disabled, true);
    await button.emit("click", { force: true });
    if (currentButton !== button) await currentButton.emit("click", { force: true });
    assert.equal(f.calls.some(call => call.method === "POST"), false);
  }
});

test("failed and stale Squarespace readbacks cannot report confirmation or start another operation", async () => {
  for (const mode of ["not-confirmed", "attempt-changed", "scope-changed", "offline", "person-version-changed"]) {
    const waiting = deferred(); let response;
    const f = recheckFixture({ request(call, local) {
      if (!call.url.endsWith("/recheck-squarespace-save")) return;
      response = confirmedRecheck(local.view);
      return waiting.promise;
    } });
    await f.controller.open(f.species);
    const task = f.click(CMS_RECHECK); await settle(); assert.ok(response);
    if (mode === "not-confirmed") waiting.reject(Object.assign(new Error("private CMS detail"), { code: "cms_recheck_unconfirmed" }));
    else {
      if (mode === "attempt-changed") response.cms.id = "another-attempt";
      if (mode === "scope-changed") f.state.workspaceStatus.sourceScope = "another-person-scope";
      if (mode === "offline") f.state.workspaceStatus.connection = "offline";
      if (mode === "person-version-changed") f.state.workspaceStatus.user.version++;
      f.controller.stateChanged(); waiting.resolve(response);
    }
    await task;
    assert.equal(f.calls.filter(call => call.method === "POST").length, 1);
    assert.doesNotMatch(visible(f.dialog), /Gespeicherter Squarespace-Entwurf bestätigt|gespeichert und erneut geprüft|private CMS detail/);
    if (mode === "not-confirmed") {
      assert.match(visible(f.dialog), /konnte noch nicht bestätigt werden/);
      assert.equal(f.button(CMS_RECHECK).disabled, false);
    }
  }
});

test('reopening a CMS draft retains its open state and distinguishes historical receipts from full readback',async()=>{
  const pending=cmsFixture({view:approvedCmsView('dispatched')});await pending.controller.open(pending.species);
  assert.match(visible(pending.dialog),/Übernahme begonnen · Ausgang noch ungeklärt/);assert.equal(pending.button(CMS_CREATE).disabled,true);
  const old=cmsFixture({view:approvedCmsView('saved-unpublished')});await old.controller.open(old.species);
  assert.match(visible(old.dialog),/Historischer Speicherbeleg/);assert.doesNotMatch(visible(old.dialog),/gespeichert und erneut geprüft/);
  const current=approvedCmsView('saved-unpublished');current.cms.receipt={schemaVersion:2};
  const saved=cmsFixture({view:current});await saved.controller.open(saved.species);
  assert.match(visible(saved.dialog),/gespeichert und erneut geprüft/);assert.equal(cmsPosts(saved).length,0);
});

test("CMS creation is offered only from the session's strict capability and remains inside Website-Vorbereitung", async () => {
  for (const cmsAvailable of [undefined, false, "true", 1]) {
    const view = approvedCmsView(); view.cmsAvailable = true;
    const f = cmsFixture({ cmsAvailable, view }); await f.controller.open(f.species);
    assert.equal(f.button(CMS_CREATE), undefined); assert.equal(f.button("CMS-Plan vorbereiten").disabled, true);
    await f.click("CMS-Plan vorbereiten"); assert.equal(cmsPosts(f).length, 0);
  }
  const f = cmsFixture(); await f.controller.open(f.species);
  const section = f.body.querySelector('[data-editor-group="Website-Vorbereitung"]'); assert.ok(section);
  assert.ok(all(section).includes(f.button(CMS_CREATE))); assert.equal(f.button(CMS_CREATE).disabled, false);
  assert.equal(cmsPosts(f).length, 0);
});

test("CMS writing waits for shared approval while the saved draft can still be read back", async () => {
  const local = approvedCmsView();
  local.sync.sharedApprovalConfirmed = false;
  const f = cmsFixture({ view: local });
  await f.controller.open(f.species);
  assert.equal(f.button(CMS_CREATE).disabled, true);
  assert.equal(f.button("CMS-Plan vorbereiten").disabled, true);
  assert.match(visible(f.dialog), /Gleiche die Freigabe mit dem Artbestand ab/);
  await f.click(CMS_CREATE);
  assert.equal(cmsPosts(f).length, 0);

  const saved = approvedCmsView("uncertain");
  saved.sync.sharedApprovalConfirmed = false;
  saved.cms.canRecheckSave = true;
  saved.cms.canContinueDraft = true;
  const recovery = cmsFixture({ view: saved });
  recovery.state.workspaceStatus.readOnlySession = false;
  await recovery.controller.open(recovery.species);
  assert.equal(recovery.button("Squarespace-Entwurf fortsetzen").disabled, true);
  assert.equal(recovery.button("Entwurf in Squarespace prüfen").disabled, false);
});

test("one explicit CMS click prepares the bound plan and attempt, then sends only persisted execution IDs", async () => {
  const f = cmsFixture(); await f.controller.open(f.species); await f.click(CMS_CREATE);
  const calls = cmsPosts(f);
  assert.deepEqual(calls.map(call => call.url), [`${BASE}/prepare-cms-plan`, `${BASE}/begin-cms-attempt`, `${BASE}/create-unpublished-page`]);
  for (const call of calls.slice(0, 2)) {
    assert.equal(call.body.sourceScope, SCOPE); assert.equal(call.body.draftId, ID); assert.equal(call.body.expectedRevision, "revision-1");
    assert.match(call.body.mutationId, /^ui-[0-9]+$/);
  }
  assert.deepEqual(Object.keys(calls[0].body).sort(), ["approvalId", "draftId", "expectedRevision", "mutationId", "sourceScope"]);
  assert.equal(calls[0].body.approvalId, "approval-fixture");
  assert.deepEqual(Object.keys(calls[1].body).sort(), ["draftId", "expectedRevision", "mutationId", "planId", "sourceScope"]);
  assert.equal(calls[1].body.planId, "plan-fixture");
  assert.deepEqual(calls[2].body, { sourceScope: SCOPE, draftId: ID, attemptId: "attempt-fixture", expectedStateRevision: "a".repeat(64) });
  assert.equal(f.calls.filter(call => call.method === "POST").length, 3);
  assert.equal(f.calls.some(call => /\/(?:approve|sync|save|reader-adopt|record-cms-outcome|publish)$/.test(call.url)), false);
  assert.match(visible(f.dialog), /Unveröffentlichter Squarespace-Entwurf gespeichert und erneut geprüft/);
  assert.match(visible(f.dialog), /Veröffentlichung bleibt ein eigener Schritt/);
  assert.doesNotMatch(visible(f.dialog), /PRIVATE_PLAN_MUST_NOT_RENDER/);
  assert.equal(f.controller.hasUnsavedChanges(), false); assert.equal(f.button(CMS_CREATE).disabled, true);
});

test("Der Pilotmodus lässt sich im normalen Explorer für den gespeicherten Entwurf einschalten", async () => {
  const view = approvedCmsView();
  view.cmsPilot = { active: false, selectable: true };
  const f = cmsFixture({ view, cmsAvailable: false, request(call, local) {
    if (!call.url.endsWith("/select-squarespace-pilot")) return undefined;
    assert.deepEqual(call.body, { sourceScope: SCOPE, draftId: ID, expectedRevision: view.draft.revision });
    local.view.cmsPilot = { active: true, selectable: false };
    return clone(local.view);
  } });
  await f.controller.open(f.species);
  const label = "Pilotmodus für diese Artseite einschalten";
  assert.ok(f.button(label));
  assert.equal(f.button(CMS_CREATE), undefined);
  await f.click(label);
  assert.equal(cmsPosts(f).length, 0);
  assert.equal(f.button(label), undefined);
  assert.equal(f.button(CMS_CREATE).disabled, false);
  await f.click(CMS_CREATE);
  assert.equal(cmsPosts(f).length, 3);
});

test("a genuinely prepared CMS attempt resumes by ID without creating another plan or attempt", async () => {
  const f = cmsFixture({ view: approvedCmsView("prepared") }); await f.controller.open(f.species); await f.click(CMS_CREATE);
  assert.deepEqual(cmsPosts(f).map(call => call.url), [`${BASE}/create-unpublished-page`]);
  assert.deepEqual(cmsPosts(f)[0].body, { sourceScope: SCOPE, draftId: ID, attemptId: "attempt-fixture", expectedStateRevision: "a".repeat(64) });
});

test("a stale undispatched CMS attempt can be replaced only with the server's permission and a fresh state revision", async () => {
  for (const unchangedState of [false, true]) {
    const view = approvedCmsView("prepared");
    const oldStateRevision = "b".repeat(64);
    Object.assign(view.cms, { revision: "previous-revision", planId: "previous-plan", stateRevision: oldStateRevision,
      matchesCurrentRevision: false, canReplacePrepared: true });
    const f = cmsFixture({ view, request(call, local) {
      if (!unchangedState || !call.url.endsWith("/begin-cms-attempt")) return;
      return { ...clone(local.view), cms: { ...approvedCmsView("prepared").cms, stateRevision: oldStateRevision } };
    } });
    await f.controller.open(f.species);
    assert.equal(f.button(CMS_CREATE).disabled, false);
    assert.match(visible(f.dialog), /Die aktuelle Fassung kann den vorbereiteten Auftrag ersetzen/);
    await f.click(CMS_CREATE);
    const posts = cmsPosts(f);
    assert.deepEqual(posts.slice(0, 2).map(call => call.url), [`${BASE}/prepare-cms-plan`, `${BASE}/begin-cms-attempt`]);
    if (unchangedState) {
      assert.equal(posts.length, 2);
      assert.match(visible(f.dialog), /Der Schritt wurde nicht bestätigt/);
    } else {
      assert.equal(posts.length, 3);
      assert.deepEqual(posts[2].body, { sourceScope: SCOPE, draftId: ID, attemptId: "attempt-fixture", expectedStateRevision: "a".repeat(64) });
    }
  }
});

test("dispatched, completed, uncertain, failed and stale CMS attempts cannot be executed again", async () => {
  for (const status of ["dispatched", "saved-unpublished", "uncertain", "failed", "stale-prepared"]) {
    const view = approvedCmsView(status === "stale-prepared" ? "prepared" : status);
    if (status === "stale-prepared") view.cms.matchesCurrentRevision = false;
    if (status === "dispatched") view.cms.canReplacePrepared = true;
    const f = cmsFixture({ view }); await f.controller.open(f.species); const button = f.button(CMS_CREATE);
    assert.equal(button.disabled, true); await button.emit("click", { force: true }); await settle(); assert.equal(cmsPosts(f).length, 0);
  }
});

test("the website preparation explains a mismatched pilot address before starting a CMS attempt", async () => {
  const f = cmsFixture({ request(call) {
    if (call.url.endsWith("/prepare-cms-plan")) {
      throw Object.assign(new Error("Internal pilot mismatch"), { code: "SQUARESPACE_PILOT_TARGET_MISMATCH" });
    }
  } });
  await f.controller.open(f.species);
  await f.click(CMS_CREATE);
  assert.deepEqual(cmsPosts(f).map(call => call.url.split("/").at(-1)), ["prepare-cms-plan"]);
  assert.match(visible(f.dialog), /Zieladresse der Artseite stimmt nicht mit der Prüfadresse/);
});

test("dirty edits, reading mode and missing publishing permission block CMS work without saving inputs implicitly", async () => {
  for (const mode of ["dirty", "reading", "permission", "unapproved"]) {
    const view = approvedCmsView(); if (mode === "unapproved") view.approval = null;
    const f = cmsFixture({ view }); await f.controller.open(f.species); const before = f.calls.length;
    if (mode === "dirty") await f.type("Seitentitel", "Eigene offene Seiteneingabe");
    if (mode === "reading") { f.state.editMode = false; f.controller.stateChanged(); }
    if (mode === "permission") { f.state.workspaceStatus.permissions.canApprove = false; f.controller.stateChanged(); }
    assert.equal(f.button(CMS_CREATE).disabled, true); await f.button(CMS_CREATE).emit("click", { force: true }); await settle();
    assert.equal(cmsPosts(f).length, 0); assert.equal(f.calls.length, before);
    if (mode === "dirty") { assert.equal(f.input("Seitentitel").value, "Eigene offene Seiteneingabe"); assert.equal(f.controller.hasUnsavedChanges(), true); }
  }
});

test("late CMS responses after scope, selected species, epoch or permission drift cannot trigger another phase or a success message", async () => {
  for (const phase of ["prepare-cms-plan", "begin-cms-attempt", "create-unpublished-page"]) {
    for (const drift of ["scope", "species", "epoch", "permission"]) {
      const waiting = deferred(); let response;
      const f = cmsFixture({ request(call, local) {
        if (!call.url.endsWith(`/${phase}`)) return undefined;
        response = clone(local.view);
        if (phase === "prepare-cms-plan") response.artifact = { id: "plan-fixture", kind: "cms-plan", draftId: ID, revision: "revision-1" };
        if (phase === "begin-cms-attempt") response.cms = approvedCmsView("prepared").cms;
        if (phase === "create-unpublished-page") response.cms = approvedCmsView("saved-unpublished").cms;
        return waiting.promise;
      } });
      await f.controller.open(f.species); const action = f.click(CMS_CREATE); await settle(); assert.ok(response);
      if (drift === "scope") f.state.workspaceStatus.sourceScope = "another-person-scope";
      if (drift === "species") f.state.selectedId = "another-species";
      if (drift === "epoch") f.state.workspaceEpoch++;
      if (drift === "permission") f.state.workspaceStatus.permissions.canApprove = false;
      f.controller.stateChanged(); const requests = cmsPosts(f).length; waiting.resolve(response); await action;
      assert.equal(cmsPosts(f).length, requests); assert.doesNotMatch(visible(f.dialog), /Squarespace-Entwurf gespeichert und erneut geprüft/);
      assert.equal(f.controller.hasUnsavedChanges(), false);
    }
  }
});

test("foreign plan and response bindings cannot start or confirm another page's CMS work", async () => {
  for (const invalid of ["plan-id", "plan-revision", "plan-draft", "response-scope", "response-draft"]) {
    const f = cmsFixture({ request(call, local) {
      if (invalid.startsWith("plan-") && call.url.endsWith("/prepare-cms-plan")) {
        const result = { ...clone(local.view), artifact: { id: "plan-fixture", kind: "cms-plan", draftId: ID, revision: "revision-1" } };
        if (invalid === "plan-id") result.artifact.id = "invalid/plan";
        if (invalid === "plan-revision") result.artifact.revision = "other-revision";
        if (invalid === "plan-draft") result.artifact.draftId = "other-page"; return result;
      }
      if (invalid.startsWith("response-") && call.url.endsWith("/create-unpublished-page")) {
        const result = clone(local.view); result.cms = approvedCmsView("saved-unpublished").cms;
        if (invalid === "response-scope") result.sourceScope = "foreign-scope";
        if (invalid === "response-draft") result.draft.id = "other-page"; return result;
      }
    } });
    await f.controller.open(f.species); await f.click(CMS_CREATE);
    assert.doesNotMatch(visible(f.dialog), /Squarespace-Entwurf gespeichert und erneut geprüft/);
    assert.equal(cmsPosts(f).length, invalid.startsWith("plan-") ? 1 : 3);
  }
});

test("begin and execution responses must bind the exact persisted CMS attempt, plan, draft and reviewed revision", async () => {
  for (const invalid of ["begin-draft", "begin-revision", "begin-plan", "execute-id", "execute-draft", "execute-revision"]) {
    const f = cmsFixture({ request(call, local) {
      const begin = invalid.startsWith("begin-");
      if (!call.url.endsWith(begin ? "/begin-cms-attempt" : "/create-unpublished-page")) return undefined;
      const result = clone(local.view); result.cms = approvedCmsView(begin ? "prepared" : "saved-unpublished").cms;
      if (invalid.endsWith("-draft")) result.cms.draftId = "other-page";
      if (invalid.endsWith("-revision")) result.cms.revision = "other-revision";
      if (invalid === "begin-plan") result.cms.planId = "other-plan";
      if (invalid === "execute-id") result.cms.id = "other-attempt";
      return result;
    } });
    await f.controller.open(f.species); await f.click(CMS_CREATE);
    assert.doesNotMatch(visible(f.dialog), /Squarespace-Entwurf gespeichert und erneut geprüft/);
    assert.equal(cmsPosts(f).length, invalid.startsWith("begin-") ? 2 : 3);
    assert.equal(f.input("Seitentitel").value, draftView().editable.title); assert.equal(f.controller.hasUnsavedChanges(), false);
  }
});

test("CMS transport failures stop the current phase, preserve the page and never retry automatically", async () => {
  for (const phase of ["prepare-cms-plan", "begin-cms-attempt", "create-unpublished-page"]) {
    const f = cmsFixture({ request(call) { if (call.url.endsWith(`/${phase}`)) throw new Error("PRIVATE uncertain CMS transport details"); } });
    await f.controller.open(f.species); await f.click(CMS_CREATE); const count = cmsPosts(f).length; await settle();
    assert.equal(cmsPosts(f).length, count); assert.equal(cmsPosts(f).filter(call => call.url.endsWith(`/${phase}`)).length, 1);
    assert.match(visible(f.dialog), /nicht automatisch wiederholt/); assert.doesNotMatch(visible(f.dialog), /PRIVATE|Squarespace-Entwurf gespeichert und erneut geprüft/);
    assert.equal(f.input("Seitentitel").value, draftView().editable.title); assert.equal(f.controller.hasUnsavedChanges(), false);
  }
});

test("an explicitly uncertain CMS result stays visibly open and does not offer another execution", async () => {
  const f = cmsFixture({ resultStatus: "uncertain" }); await f.controller.open(f.species); await f.click(CMS_CREATE);
  assert.match(visible(f.dialog), /Ausgang.*offen/); assert.match(visible(f.dialog), /nicht automatisch wiederholt/);
  assert.doesNotMatch(visible(f.dialog), /Squarespace-Entwurf gespeichert und erneut geprüft/);
  assert.equal(f.button(CMS_CREATE).disabled, true); await f.button(CMS_CREATE).emit("click", { force: true }); await settle();
  assert.equal(cmsPosts(f).length, 3);
});

test("a bound CMS stop hint is visible immediately and after reopening the draft", async () => {
  const view = approvedCmsView("uncertain");
  const reason = "Beim Vergleich des wieder geöffneten Entwurfs blieb die Übereinstimmung offen. Vergleiche Texte, Bildreihenfolge und Bildtexte mit der freigegebenen Vorschau.";
  view.cms.receipt = { schemaVersion: 2, status: "uncertain", attemptId: view.cms.id, reason };
  const f = cmsFixture({ request(call) { if (call.url.endsWith("/create-unpublished-page")) return clone(view); } });
  await f.controller.open(f.species); await f.click(CMS_CREATE);
  assert.ok(visible(f.dialog).includes(reason)); assert.equal(f.button(CMS_CREATE).disabled, true);
  const reopened = cmsFixture({ view }); await reopened.controller.open(reopened.species);
  assert.ok(visible(reopened.dialog).includes(reason)); assert.equal(cmsPosts(reopened).length, 0);
  const foreign = clone(view); foreign.cms.receipt.attemptId = "different-attempt";
  const mismatched = cmsFixture({ view: foreign }); await mismatched.controller.open(mismatched.species);
  assert.ok(!visible(mismatched.dialog).includes(reason)); assert.equal(mismatched.button(CMS_CREATE).disabled, true);
});

test("reader adoption is available only for the exact saved online shared head without pending changes", async () => {
  for (const change of [view => { view.connection = "offline"; }, view => { view.sync.state = "queued"; },
    view => { view.sync.localPending = true; }, view => { view.sync.localConflict = true; },
    view => { view.sync.coveredLocalRevision = "other-revision"; }, view => { view.sync.queuedLocalRevision = "revision-1"; },
    view => { view.sync.bindingRevision = null; }]) {
    const view = draftView(); change(view); const f = fixture({ view }); await f.controller.open(f.species);
    assert.equal(f.button("In Artbestand übernehmen").disabled, true); await f.click("In Artbestand übernehmen");
    assert.equal(f.calls.some(call => call.url.endsWith("/reader-preview")), false);
  }
  for (const change of [f => { f.state.workspaceStatus.connection = "offline"; }, f => { f.state.workspaceStatus.readOnlySession = true; },
    f => { f.state.workspaceStatus.permissions.canEdit = false; }, f => { f.state.workspaceStatus.user = { id: "reader-person", role: "reader" }; },
    f => { f.state.editMode = false; }]) {
    const f = fixture(); await f.controller.open(f.species); change(f); f.controller.stateChanged();
    assert.equal(f.button("In Artbestand übernehmen").disabled, true); await f.click("In Artbestand übernehmen");
    assert.equal(f.calls.some(call => call.url.endsWith("/reader-preview")), false);
  }
});

test("shared art text comparison renders structured texts and source labels and applies only explicitly selected updates", async () => {
  for (const [label, selectedId] of [["Aussehen übernehmen", "appearance"], ["Lebensraum aus dem Entwurf weglassen", "habitat"]]) {
    const original = artTextDraft(); let now = Date.now();
    const f = fixture({ view: original, now: () => now, request(call, state) {
      if (call.url.endsWith("/art-texts-preview")) return artTextComparison(state.view);
      if (!call.url.endsWith("/art-texts-apply")) return undefined;
      const next = clone(state.view), changed = artTextComparison(next).rows.find(row => row.id === selectedId);
      for (const sections of [next.editable.sections, next.draft.document.sections])
        Object.assign(sections.find(section => section.id === selectedId), clone(changed.after), { requested: changed.change === "replace" });
      next.draft.revision = "text-review-saved"; next.localSaved = true;
      next.sync = { ...next.sync, state: "queued", queuedLocalRevision: next.draft.revision, localPending: true };
      if (selectedId === "habitat") {
        now += 700000;
        f.controller.stateChanged();
      }
      state.view = next; return clone(next);
    } });
    await f.controller.open(f.species); await f.click(ART_TEXT_PREVIEW);
    assert.deepEqual(f.calls.find(call => call.url.endsWith("/art-texts-preview")).body,
      { sourceScope: SCOPE, draftId: ID, expectedRevision: "revision-1", expectedBindingRevision: "binding-1" });
    const panel = f.body.querySelector('[data-section="art-texts-review"]');
    assert.match(panel.textContent, /Im Seitenentwurf.*Vollständiger Beleg.*Aus dem Artbestand.*Gemeinsamer Text <script>.*Ergänztes Merkmal.*Gemeinsamer Beleg/);
    assert.match(panel.textContent, /Bisheriger Lebensraum im Entwurf.*Diese Rubrik entfällt bei der Übernahme/);
    assert.equal(panel.querySelector("script"), null);
    assert.ok(panel.querySelectorAll("h5").some(heading => heading.textContent === "Gemeinsamer Text <script>"));
    assert.equal(panel.querySelector("h6")?.textContent, "Untergliederung");
    assert.equal(panel.querySelectorAll("ol").length, 1);
    assert.match(panel.textContent, /Gemeinsamer Beleg · https:\/\/example\.org\/shared-source-address · Prüfsumme c{12}/);
    assert.doesNotMatch(panel.textContent, /source-local|[a-f0-9]{64}/);
    assert.equal(panel.querySelector("a"), null);
    assert.equal(f.input("Aussehen übernehmen").checked, false);
    assert.equal(f.input("Lebensraum aus dem Entwurf weglassen").checked, false);
    assert.equal(f.button(ART_TEXT_APPLY).disabled, true);
    await f.button(ART_TEXT_APPLY).emit("click", { force: true });
    assert.equal(f.calls.some(call => call.url.endsWith("/art-texts-apply")), false);
    await f.check(label); assert.equal(f.button(ART_TEXT_APPLY).disabled, false);
    await f.click(ART_TEXT_APPLY);
    const apply = f.calls.find(call => call.url.endsWith("/art-texts-apply"));
    assert.match(apply.body.mutationId, /^ui-\d+$/);
    assert.deepEqual(apply.body, { sourceScope: SCOPE, draftId: ID, token: "art-text-token-fixture", selectedSectionIds: [selectedId], mutationId: apply.body.mutationId, confirmed: true });
    assert.equal(f.calls.filter(call => call.method === "POST").length, 2);
    assert.match(visible(f.dialog), /Arttexte im Entwurf aktualisiert.*abgleichen/);
    const saved = f.view().editable;
    assert.deepEqual(saved.sections.filter(section => section.id !== selectedId), original.editable.sections.filter(section => section.id !== selectedId));
    assert.deepEqual(saved.images, original.editable.images);
    if (selectedId === "habitat") assert.deepEqual(saved.sections.find(section => section.id === selectedId).blocks, []);
  }
});

test("an omission of a still empty planned rubric shows what will change in the draft", async () => {
  const view = artTextDraft();
  for (const sections of [view.editable.sections, view.draft.document.sections])
    sections.find(section => section.id === "habitat").blocks = [];
  const f = fixture({ view, request(call, state) {
    if (call.url.endsWith("/art-texts-preview")) return artTextComparison(state.view);
  } });
  await f.controller.open(f.species); await f.click(ART_TEXT_PREVIEW);
  const panel = f.body.querySelector('[data-section="art-texts-review"]');
  assert.match(panel.textContent, /Noch ohne Text · für den Entwurf eingeplant.*Diese Rubrik entfällt bei der Übernahme/);
  assert.equal(f.input("Lebensraum aus dem Entwurf weglassen").checked, false);
});

test("art text comparison makes source address and proof changes visible under identical labels and text", async () => {
  for (const field of ["url", "sha256"]) {
    const f = fixture({ view: artTextDraft(), request(call, { view }) {
      if (!call.url.endsWith("/art-texts-preview")) return undefined;
      const next = artTextComparison(view), row = next.rows[0];
      row.after = clone(row.before);
      row.after.sources[0][field] = field === "url" ? "https://example.org/new-reference" : "b".repeat(64);
      return { ...next, rows: [row] };
    } });
    await f.controller.open(f.species); await f.click(ART_TEXT_PREVIEW);
    const panel = f.body.querySelector('[data-section="art-texts-review"]');
    assert.match(panel.textContent, /Vollständiger Beleg · https:\/\/example\.org\/source · Prüfsumme a{12}/);
    assert.match(panel.textContent, field === "url"
      ? /Vollständiger Beleg · https:\/\/example\.org\/new-reference · Prüfsumme a{12}/
      : /Vollständiger Beleg · https:\/\/example\.org\/source · Prüfsumme b{12}/);
    assert.equal(panel.querySelector("a"), null);
    assert.doesNotMatch(panel.textContent, /source-local|[a-f0-9]{64}/);
  }
});

test("text review selection cannot survive unsaved input, a disconnect or a new permission version", async () => {
  for (const change of [f => f.type("Seitentitel", "Eigene neue Eingabe"), f => {
    f.state.workspaceStatus.connection = "offline"; f.controller.stateChanged();
  }, f => { f.state.workspaceStatus.user.version++; f.controller.stateChanged(); }]) {
    const f = fixture({ view: artTextDraft(), request(call, { view }) {
      if (call.url.endsWith("/art-texts-preview")) return artTextComparison(view);
    } });
    f.state.workspaceStatus.user = { id: "project-person", role: "contributor", version: 1 };
    await f.controller.open(f.species); await f.click(ART_TEXT_PREVIEW); await f.check("Aussehen übernehmen");
    const stale = f.button(ART_TEXT_APPLY); await change(f); await stale.emit("click", { force: true });
    assert.equal(f.calls.some(call => call.url.endsWith("/art-texts-apply")), false);
    assert.equal(f.button(ART_TEXT_APPLY), undefined);
  }
});

test("late text previews and responses bound to a different draft revision cannot enable approval", async () => {
  for (const reason of ["reconnected", "changed-revision"]) {
    const waiting = deferred(), f = fixture({ view: artTextDraft(), request(call) {
      if (call.url.endsWith("/art-texts-preview")) return waiting.promise;
    } });
    await f.controller.open(f.species);
    const operation = f.button(ART_TEXT_PREVIEW).emit("click"); await settle();
    const response = artTextComparison(f.view());
    if (reason === "reconnected") {
      f.state.workspaceStatus.connection = "offline"; f.controller.stateChanged();
      f.state.workspaceStatus.connection = "online"; f.controller.stateChanged();
    } else response.expectedRevision = "another-revision";
    waiting.resolve(response); await operation;
    assert.equal(f.button(ART_TEXT_APPLY), undefined);
    assert.match(visible(f.dialog), /Textvorschau ist nicht mehr aktuell/);
  }
});

test("reader preview presents safe human comparisons and stages only after its separate explicit confirmation", async () => {
  const f = fixture(); await f.controller.open(f.species); await f.click("In Artbestand übernehmen");
  const request = f.calls.find(call => call.url.endsWith("/reader-preview"));
  assert.deepEqual(request.body, { sourceScope: SCOPE, expectedRevision: "revision-1", expectedBindingRevision: "binding-1" });
  assert.equal(f.calls.some(call => call.url.endsWith("/reader-adopt")), false);
  const panel = f.body.querySelector('[data-section="reader-preview"]');
  assert.match(panel.textContent, /Bisheriger Artbestand/); assert.match(panel.textContent, /Bisheriger Arttext/);
  assert.match(panel.textContent, /Eigene Einleitung/); assert.match(panel.textContent, /Bisheriger Alternativtext/);
  assert.match(panel.textContent, /Testkauz im Baum/); assert.match(panel.textContent, /Vollständiger Beleg/);
  assert.doesNotMatch(panel.textContent, /PRIVATE_|[a-f0-9]{64}|sourceBindings|old-section-private-id|old-image-private-id|image-first|schemaVersion/);
  assert.equal(panel.querySelector("script"), null);
  assert.equal(panel.querySelector('[data-editor-group="reader-texts"]').open, false);
  assert.equal(panel.querySelector('[data-editor-group="reader-images"]').open, false);
  await f.click("Als Artentwurf übernehmen");
  assert.deepEqual(f.calls.find(call => call.url.endsWith("/reader-adopt")).body, { sourceScope: SCOPE, token: "reader-token-fixture" });
  assert.match(visible(f.dialog), /vorgemerkt.*noch abgleichen/); assert.equal(f.button("In Artbestand übernehmen").disabled, true);
  assert.equal(f.calls.filter(call => call.method === "POST").length, 2);
  assert.equal(f.calls.some(call => /\/(?:save|sync|approve|prepare-cms-plan)$/.test(call.url)), false);
  assert.equal(f.controller.hasUnsavedChanges(), false);
});

test("reader adoption requires an explicit text choice for each divergent active rubric", async () => {
  const f = fixture({ request(call) {
    if (!call.url.endsWith("/reader-preview")) return undefined;
    return { ...readerComparison(), rubricComparisons: [
      { id: "appearance", title: "Aussehen", state: "active", currentText: "Direkt gepflegtes Federkleid <script>", pageText: "Entwurf mit neuen Merkmalen", requiresChoice: true },
      { id: "habitat", title: "Lebensraum", state: "active", currentText: "Text zum Wald", pageText: "", requiresChoice: true },
      { id: "breeding", title: "Brut", state: "in-preparation", currentText: "Interne Arbeitsnotiz", pageText: "Text aus der Website", requiresChoice: false },
      { id: "migration", title: "Zugverhalten", state: "not-relevant", currentText: "", pageText: "Text zum Durchzug", requiresChoice: false },
    ] };
  } });
  await f.controller.open(f.species); await f.click("In Artbestand übernehmen");
  const panel = f.body.querySelector('[data-section="reader-preview"]');
  assert.match(panel.textContent, /Direkt gepflegtes Federkleid <script>/);
  assert.match(panel.textContent, /Entwurf mit neuen Merkmalen/);
  assert.match(panel.textContent, /Text zum Wald.*Kein Text/);
  assert.match(panel.textContent, /Brut · In Vorbereitung.*Interne Arbeitsnotiz.*Rubrik bleibt in der Leserfassung ausgeblendet/);
  assert.match(panel.textContent, /Zugverhalten · Nicht relevant/);
  assert.equal(panel.querySelector("script"), null);
  assert.equal(f.input("Text für Brut wählen"), undefined);
  assert.equal(f.input("Text für Zugverhalten wählen"), undefined);
  assert.equal(f.input("Text für Aussehen wählen").value, "");
  assert.equal(f.input("Text für Lebensraum wählen").value, "");
  assert.equal(f.button("Als Artentwurf übernehmen").disabled, true);
  await f.button("Als Artentwurf übernehmen").emit("click", { force: true });
  assert.equal(f.calls.some(call => call.url.endsWith("/reader-adopt")), false);
  await f.select("Text für Aussehen wählen", "keep-current");
  assert.equal(f.button("Als Artentwurf übernehmen").disabled, true);
  await f.select("Text für Lebensraum wählen", "use-page");
  assert.equal(f.button("Als Artentwurf übernehmen").disabled, false);
  await f.select("Text für Aussehen wählen", "");
  assert.equal(f.button("Als Artentwurf übernehmen").disabled, true);
  await f.select("Text für Aussehen wählen", "keep-current");
  await f.click("Als Artentwurf übernehmen");
  assert.deepEqual(f.calls.find(call => call.url.endsWith("/reader-adopt")).body,
    { sourceScope: SCOPE, token: "reader-token-fixture", rubricChoices: { appearance: "keep-current", habitat: "use-page" } });
  assert.equal(f.calls.filter(call => call.method === "POST").length, 2);
  assert.equal(f.controller.hasUnsavedChanges(), false);
});

test("an older service blocks unresolved rubric conflicts but keeps inactive states reviewable", async () => {
  for (const requiresChoice of [true, false]) {
    const f = fixture({ request(call) {
      if (!call.url.endsWith("/reader-preview")) return undefined;
      return { ...readerComparison(), rubricChoicesAvailable: false, rubricComparisons: [
        { id: "appearance", title: "Aussehen", state: requiresChoice ? "active" : "missing", currentText: "Erster Text", pageText: "Zweiter Text", requiresChoice },
      ] };
    } });
    await f.controller.open(f.species); await f.click("In Artbestand übernehmen");
    assert.equal(f.button("Als Artentwurf übernehmen").disabled, requiresChoice);
    if (requiresChoice) {
      assert.equal(f.input("Text für Aussehen wählen").disabled, true);
      assert.match(visible(f.dialog), /Projektdienst braucht ein Update/);
      await f.button("Als Artentwurf übernehmen").emit("click", { force: true });
      assert.equal(f.calls.some(call => call.url.endsWith("/reader-adopt")), false);
    } else {
      assert.match(visible(f.dialog), /Aussehen · Fehlt/);
      await f.click("Als Artentwurf übernehmen");
      assert.deepEqual(f.calls.find(call => call.url.endsWith("/reader-adopt")).body, { sourceScope: SCOPE, token: "reader-token-fixture" });
    }
  }
});

test("rubric choices and detached confirmation controls cannot cross review tokens", async () => {
  let run = 0;
  const f = fixture({ request(call) {
    if (!call.url.endsWith("/reader-preview")) return undefined;
    return { ...readerComparison(), token: `rubric-token-${++run}`, rubricComparisons: [
      { id: "appearance", title: "Aussehen", state: "active", currentText: "Verbindlicher Text", pageText: "Alternativer Text", requiresChoice: true },
    ] };
  } });
  await f.controller.open(f.species); await f.click("In Artbestand übernehmen");
  await f.select("Text für Aussehen wählen", "use-page");
  const oldChoice = f.input("Text für Aussehen wählen"), oldConfirm = f.button("Als Artentwurf übernehmen");
  await f.click("Vorschau schließen"); await f.click("In Artbestand übernehmen");
  oldChoice.value = "keep-current"; await oldChoice.emit("change", { force: true });
  assert.equal(f.button("Als Artentwurf übernehmen").disabled, true);
  await f.select("Text für Aussehen wählen", "keep-current");
  await oldConfirm.emit("click", { force: true });
  assert.equal(f.calls.some(call => call.url.endsWith("/reader-adopt")), false);
  await f.click("Als Artentwurf übernehmen");
  assert.deepEqual(f.calls.find(call => call.url.endsWith("/reader-adopt")).body,
    { sourceScope: SCOPE, token: "rubric-token-2", rubricChoices: { appearance: "keep-current" } });
});

test("cancelling the reader comparison never stages and a detached old confirm button cannot revive it", async () => {
  const f = fixture(); await f.controller.open(f.species); await f.click("In Artbestand übernehmen");
  const confirm = f.button("Als Artentwurf übernehmen"); await f.click("Vorschau schließen");
  assert.equal(f.button("Als Artentwurf übernehmen"), undefined); await confirm.emit("click", { force: true }); await settle();
  assert.equal(f.calls.some(call => call.url.endsWith("/reader-adopt")), false);
  assert.equal(f.controller.hasUnsavedChanges(), false); assert.equal(f.input("Seitentitel").value, draftView().editable.title);
});

test("reader image comparison shows the explicit legacy order and exact newly proposed usage text", async () => {
  const f = fixture({ request(call) {
    if (call.url.endsWith("/reader-preview")) {
      const response = readerComparison(); response.beforeEditorial.gallery = [{ id: "late", order: 9, alt: "Spätere alte Ansicht", caption: "Original später" },
        { id: "early", order: 2, alt: "Frühere alte Ansicht", caption: "Original früher" }];
      response.proposedEditorial.gallery = [{ id: "usage-z", order: 0, alt: "Neu zuerst ohne Punkt", caption: "Neue erste Beschriftung", decorative: false },
        { id: "usage-a", order: 1, alt: "", caption: "Neue zweite Beschriftung", decorative: true }]; return response;
    }
  } });
  await f.controller.open(f.species); await f.click("In Artbestand übernehmen");
  const detail = f.body.querySelector('[data-editor-group="reader-images"]'), text = detail.textContent;
  assert.ok(text.indexOf("Frühere alte Ansicht") < text.indexOf("Spätere alte Ansicht"));
  assert.ok(text.indexOf("Neue erste Beschriftung") < text.indexOf("Neue zweite Beschriftung"));
  assert.match(text, /Neu zuerst ohne Punkt/); assert.match(text, /Bewusst dekorativ/);
  assert.doesNotMatch(text, /usage-z|usage-a|PRIVATE_|[a-f0-9]{64}/);
});

test("dirty input after reader preview removes its consent and remains untouched by a stale confirmation", async () => {
  const f = fixture(); await f.controller.open(f.species); await f.click("In Artbestand übernehmen");
  const confirm = f.button("Als Artentwurf übernehmen"); await f.type("Seitentitel", "Eigene neue Eingabe nach Übernahmevorschau");
  assert.equal(f.button("In Artbestand übernehmen").disabled, true); assert.equal(f.button("Als Artentwurf übernehmen"), undefined);
  await confirm.emit("click", { force: true }); await settle();
  assert.equal(f.calls.some(call => call.url.endsWith("/reader-adopt")), false);
  assert.equal(f.input("Seitentitel").value, "Eigene neue Eingabe nach Übernahmevorschau"); assert.equal(f.controller.hasUnsavedChanges(), true);
});

test("reader consent cannot survive scope, role, selection, epoch or permission drift", async () => {
  for (const change of [f => { f.state.workspaceStatus.sourceScope = "foreign-scope"; }, f => { f.state.selectedId = "another-species"; },
    f => { f.state.workspaceEpoch++; }, f => { f.state.workspaceStatus.permissions.canEdit = false; },
    f => { f.state.workspaceStatus.user.role = "publisher"; }, f => { f.state.workspaceStatus.connection = "offline"; }]) {
    const f = fixture(); f.state.workspaceStatus.user = { id: "current-person", role: "admin" };
    await f.controller.open(f.species); await f.click("In Artbestand übernehmen"); const confirm = f.button("Als Artentwurf übernehmen");
    change(f); f.controller.stateChanged(); await confirm.emit("click", { force: true }); await settle();
    assert.equal(f.calls.some(call => call.url.endsWith("/reader-adopt")), false);
    assert.doesNotMatch(visible(f.dialog), /Bisheriger Arttext|Bisheriger Alternativtext/);
  }
});

test("late reader preview responses are ignored after a role or person change", async () => {
  for (const change of [f => { f.state.workspaceStatus.sourceScope = "another-person"; }, f => { f.state.workspaceStatus.user.role = "publisher"; }]) {
    const waiting = deferred(), f = fixture({ request(call) { if (call.url.endsWith("/reader-preview")) return waiting.promise; } });
    f.state.workspaceStatus.user = { id: "current-person", role: "admin" }; await f.controller.open(f.species);
    const task = f.click("In Artbestand übernehmen"); await settle(); change(f); f.controller.stateChanged();
    waiting.resolve(readerComparison()); await task;
    assert.equal(f.controller.busy, false); assert.equal(f.button("Als Artentwurf übernehmen"), undefined);
    assert.doesNotMatch(visible(f.dialog), /Bisheriger Arttext|Bisheriger Alternativtext/);
    assert.equal(f.calls.some(call => call.url.endsWith("/reader-adopt")), false);
  }
});

test("a late queued reader response cannot appear as success for another selected species or person", async () => {
  const waiting = deferred(), f = fixture({ request(call) { if (call.url.endsWith("/reader-adopt")) return waiting.promise; } });
  await f.controller.open(f.species); await f.click("In Artbestand übernehmen"); const task = f.click("Als Artentwurf übernehmen"); await settle();
  f.state.selectedId = "another-species"; f.state.workspaceStatus.sourceScope = "another-person"; f.controller.stateChanged();
  waiting.resolve({ sourceScope: SCOPE, draftId: ID, queued: true, changeId: "late-change", speciesId: "fixture-owl", readerApproved: false, externalPublication: "not-performed" }); await task;
  assert.equal(f.body.hidden, true); assert.doesNotMatch(visible(f.dialog), /Artentwurf vorgemerkt|Bisheriger Arttext/);
  assert.equal(f.state.selectedId, "another-species"); assert.equal(f.calls.filter(call => call.url.endsWith("/reader-adopt")).length, 1);
});

test("saving alone cannot enable reader adoption until that exact new revision has been explicitly synchronized", async () => {
  const f = fixture(); await f.controller.open(f.species); await f.type("Seitentitel", "Neu gespeicherte Artseite");
  await f.click("Entwurf speichern"); assert.equal(f.controller.hasUnsavedChanges(), false);
  assert.equal(f.button("In Artbestand übernehmen").disabled, true);
  await f.click("Mit Projekt abgleichen"); assert.equal(f.button("In Artbestand übernehmen").disabled, false);
  await f.click("In Artbestand übernehmen"); const preview = f.calls.find(call => call.url.endsWith("/reader-preview"));
  assert.equal(preview.body.expectedRevision, f.view().draft.revision); assert.equal(preview.body.expectedBindingRevision, f.view().sync.bindingRevision);
});

test("a failed reader stage does not retry, confirm a false result, or change the current editor data", async () => {
  const f = fixture({ request(call) { if (call.url.endsWith("/reader-adopt")) throw new Error("PRIVATE lost transport details"); } });
  await f.controller.open(f.species); await f.click("In Artbestand übernehmen"); await f.click("Als Artentwurf übernehmen");
  assert.equal(f.controller.busy, false); assert.equal(f.calls.filter(call => call.url.endsWith("/reader-adopt")).length, 1);
  assert.equal(f.button("Als Artentwurf übernehmen"), undefined); assert.equal(f.input("Seitentitel").value, draftView().editable.title);
  assert.doesNotMatch(visible(f.dialog), /Artentwurf vorgemerkt|PRIVATE lost transport/); assert.match(visible(f.dialog), /nicht automatisch wiederholt/);
  assert.equal(f.calls.some(call => /\/(?:sync|approve|prepare-cms-plan)$/.test(call.url)), false);
});

test("foreign, expired and falsely approved reader comparisons cannot expose a confirm action", async () => {
  const rubric = { id: "appearance", title: "Aussehen", state: "active", currentText: "Alt", pageText: "Neu", requiresChoice: true };
  for (const change of [value => { value.sourceScope = "foreign"; }, value => { value.draftId = "another-page"; },
    value => { value.expiresAt = "2000-01-01T00:00:00.000Z"; }, value => { value.readerApproved = true; }, value => { value.externalPublication = "published"; },
    value => { value.rubricChoicesAvailable = "false"; }, value => { value.rubricComparisons = [rubric, rubric]; },
    value => { value.rubricComparisons = [{ ...rubric, state: "missing" }]; }]) {
    const f = fixture({ request(call) { if (call.url.endsWith("/reader-preview")) { const response = readerComparison(); change(response); return response; } } });
    await f.controller.open(f.species); await f.click("In Artbestand übernehmen");
    assert.equal(f.button("Als Artentwurf übernehmen"), undefined); assert.equal(f.calls.some(call => call.url.endsWith("/reader-adopt")), false);
  }
});

test("a reader stage response must confirm this exact draft and species as queued without claiming approval or publication", async () => {
  for (const change of [value => { value.draftId = "another-page"; }, value => { value.speciesId = "another-species"; },
    value => { value.queued = false; }, value => { value.readerApproved = true; }, value => { value.externalPublication = "published"; }]) {
    const f = fixture({ request(call) {
      if (call.url.endsWith("/reader-adopt")) { const result = { sourceScope: SCOPE, draftId: ID, queued: true, changeId: "change-fixture", speciesId: "fixture-owl", readerApproved: false, externalPublication: "not-performed" }; change(result); return result; }
    } });
    await f.controller.open(f.species); await f.click("In Artbestand übernehmen"); await f.click("Als Artentwurf übernehmen");
    assert.doesNotMatch(visible(f.dialog), /Artentwurf vorgemerkt/); assert.equal(f.calls.filter(call => call.url.endsWith("/reader-adopt")).length, 1);
  }
});

test("a confirmed queued reader draft with newer backend page inputs reports both facts without replacing any inputs", async () => {
  const f = fixture({ request(call, state) {
    if (call.url.endsWith("/reader-adopt")) {
      state.view.editable.title = "Neuere Seiteneingabe aus anderer lokaler Bearbeitung";
      return { sourceScope: SCOPE, draftId: ID, queued: true, changeId: "queued-before-page-change", speciesId: "fixture-owl", localPageChanged: true,
        readerApproved: false, externalPublication: "not-performed", message: "PRIVATE backend detail must not be rendered" };
    }
  } });
  await f.controller.open(f.species); await f.click("In Artbestand übernehmen"); await f.click("Als Artentwurf übernehmen");
  assert.match(visible(f.dialog), /vorgemerkt.*noch abgleichen/); assert.match(visible(f.dialog), /neue Seiteneingaben|Neue Seiteneingaben/);
  assert.equal(f.view().editable.title, "Neuere Seiteneingabe aus anderer lokaler Bearbeitung");
  assert.equal(f.input("Seitentitel").value, draftView().editable.title); assert.equal(f.state.selectedId, "fixture-owl");
  assert.doesNotMatch(visible(f.dialog), /PRIVATE backend detail/); assert.equal(f.calls.some(call => call.url.endsWith("/save")), false);
});

test("page editor construction is passive and opening requires the exact editable shared species", async () => {
  for (const change of [(f) => { f.state.editMode = false; }, (f) => { f.state.workspace = "local"; }, (f) => { f.species.sourceScope = "other"; }, (f) => { f.state.selectedId = "another"; }, (f) => { f.state.workspaceStatus.permissions.canEdit = false; }]) {
    const f = fixture(); assert.deepEqual(f.calls, []); change(f); assert.equal(await f.controller.open(f.species), false); assert.deepEqual(f.calls, []); assert.equal(f.dialog.open, false);
  }
});

test("main save and preview preserves every richtext block, source and manual image text", async () => {
  const f = fixture(); await f.controller.open(f.species);
  assert.equal(f.dialog.open, true); assert.equal(f.input("Seitentitel").value, "Testkauz <script>safe text</script>"); assert.doesNotMatch(f.dialog.textContent, /DO_NOT_RENDER_PRIVATE|schemaVersion|[a-f0-9]{64}/);
  await f.type("Seitentitel", "Eigener Titel ohne Punkt"); await f.type("Aussehen: Listeneintrag 1.2", "Geänderter zweiter Punkt");
  await f.click("Speichern und Vorschau prüfen");
  const save = f.calls.find((call) => call.url.endsWith("/save")), preview = f.calls.find((call) => call.url.endsWith("/preview"));
  assert.equal(save.body.document.title, "Eigener Titel ohne Punkt"); assert.equal(save.body.document.sections[1].blocks[0].type, "numbered-list");
  assert.deepEqual(save.body.document.sections[1].blocks[0].items, ["Erster Punkt", "Geänderter zweiter Punkt"]);
  assert.deepEqual(save.body.document.sections[1].sources, draftView().editable.sections[1].sources);
  assert.deepEqual(save.body.document.sources, draftView().editable.sources); assert.deepEqual(save.body.document.introduction, draftView().editable.introduction);
  assert.deepEqual(save.body.document.images, draftView().editable.images); assert.equal(save.body.sourceScope, SCOPE); assert.equal(save.body.expectedRevision, "revision-1");
  assert.equal(preview.body.expectedRevision, f.view().draft.revision); assert.equal(f.controller.hasUnsavedChanges(), false);
  const iframe = f.body.querySelector("iframe"); assert.equal(iframe.getAttribute("sandbox"), ""); assert.match(iframe.srcdoc, /Gesicherte Vorschau/);
  assert.equal(f.button("Geprüfte Artseite intern freigeben").disabled, true);
});

test("internal approval needs three genuine review decisions and each exact missing-alt acknowledgement", async () => {
  const f = fixture({ missingAlt: true }); await f.controller.open(f.species); await f.click("Speichern und Vorschau prüfen");
  for (const label of ["Texte geprüft", "Bilder und Bildtexte geprüft", "Gesamte Darstellung geprüft"]) { assert.equal(f.input(label).checked, false); await f.check(label); }
  assert.equal(f.button("Geprüfte Artseite intern freigeben").disabled, true); assert.equal(f.calls.some((call) => call.url.endsWith("/approve")), false);
  await f.check("Bild 1: fehlenden Alternativtext bewusst offen lassen"); assert.equal(f.button("Geprüfte Artseite intern freigeben").disabled, false);
  await f.click("Geprüfte Artseite intern freigeben");
  const approved = f.calls.find((call) => call.url.endsWith("/approve"));
  assert.deepEqual(approved.body.review, { texts: true, images: true, layout: true }); assert.deepEqual(approved.body.missingAltAcknowledged, ["position-first"]);
  assert.equal(approved.body.previewId, "preview-fixture"); assert.equal(approved.body.reportHash, "report-fixture"); assert.equal(approved.body.expectedRevision, "revision-1");
  assert.match(f.dialog.textContent, /intern freigegeben.*Website.*nichts veröffentlicht/); assert.equal(f.calls.some((call) => /publish|prepare-cms/.test(call.url)), false);
});

test("editing after preview immediately removes the old frame and prevents reuse of its approval", async () => {
  const f = fixture(); await f.controller.open(f.species); await f.click("Speichern und Vorschau prüfen"); const frame = f.body.querySelector("iframe");
  await f.check("Texte geprüft"); await f.check("Bilder und Bildtexte geprüft"); await f.check("Gesamte Darstellung geprüft");
  await f.type("Alternativtext Bild 1", "Mein neuer Alternativtext ohne Punkt");
  assert.equal(frame.srcdoc, ""); assert.equal(f.body.querySelector("iframe"), null); assert.equal(f.button("Geprüfte Artseite intern freigeben"), undefined);
  assert.equal(f.controller.hasUnsavedChanges(), true); assert.match(f.dialog.textContent, /Ungespeicherte Eingaben/); assert.equal(f.calls.some((call) => call.url.endsWith("/approve")), false);
});

test("an empty editorial section is confirmed only by its explicit button after saving the current input", async () => {
  const f = fixture(); await f.controller.open(f.species); assert.equal(f.calls.some((call) => call.url.endsWith("/confirm-empty")), false);
  await f.type("Seitentitel", "Fassung vor Leerentscheidung"); await f.click("„Lebensraum“ bewusst leer lassen");
  const writes = f.calls.filter((call) => call.method === "POST"); assert.equal(writes.length, 2); assert.ok(writes[0].url.endsWith("/save")); assert.ok(writes[1].url.endsWith("/confirm-empty"));
  assert.equal(writes[1].body.sectionId, "habitat"); assert.equal(writes[1].body.confirmed, true); assert.notEqual(writes[1].body.expectedRevision, "revision-1");
  assert.match(f.dialog.textContent, /Bewusst leer · bestätigt/); assert.equal(f.view().editable.sections[2].blocks.length, 0);
});

test("a remote-only draft is matched by bound slug and imported only after an explicit refresh", async () => {
  const f = fixture({ remote: true }); await f.controller.open(f.species);
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0); assert.ok(f.button("Gemeinsamen Entwurf einlesen")); assert.equal(f.input("Seitentitel"), undefined);
  await f.click("Gemeinsamen Entwurf einlesen"); const request = f.calls.find((call) => call.url.endsWith("/refresh"));
  assert.equal(request.body.draftId, ID); assert.equal(request.body.sourceScope, SCOPE); assert.equal(request.body.expectedBindingRevision, null); assert.ok(f.input("Seitentitel"));
});

test("the offline editor opens the exact cached version and keeps an unconfirmed page locked", async () => {
  for (const unconfirmed of [true, false]) {
    const f = fixture({ remote: true, unconfirmed });
    f.state.workspaceStatus.connection = "offline";
    f.state.workspaceStatus.permissions.canCreate = false;
    f.state.workspaceStatus.permissions.canApprove = false;
    await f.controller.open(f.species);
    const open = f.button("Zuletzt geladenen Entwurf öffnen");
    assert.equal(open.disabled, unconfirmed);
    assert.equal(f.calls.some((call) => call.method === "POST"), false);
    if (unconfirmed) continue;
    await f.click("Zuletzt geladenen Entwurf öffnen");
    const refresh = f.calls.find((call) => call.url.endsWith("/refresh"));
    assert.equal(refresh.body.expectedCachedRevision, "shared-revision-1");
    assert.equal(refresh.body.expectedBindingRevision, null);
    assert.ok(f.input("Seitentitel"));
    assert.match(f.dialog.textContent, /Änderungen werden auf diesem PC gespeichert/);
  }
});

test("new pages use the extended template and require a region while existing compact drafts stay readable", async () => {
  const f = fixture({ noDraft: true, request(call, state) {
    if (call.url === "/api/page-authoring/drafts" && call.method === "POST") {
      const created = draftView(); created.draft.id = call.body.draftId; created.editable.title = call.body.title; created.draft.document.title = call.body.title; state.view = created; return clone(created);
    }
  } }); await f.controller.open(f.species);
  assert.equal(f.input("FN-Seitenvorlage"), undefined); assert.equal(f.input("Neuer Website-Zielbereich").value, "");
  assert.match(f.dialog.textContent, /Website-Seite für „Testkauz“.*Artenliste über „Neue Art“/);
  await f.click("Artseitenentwurf anlegen"); assert.equal(f.calls.filter((call) => call.method === "POST").length, 0);
  await f.select("Neuer Website-Zielbereich", "/wildlife/afrika"); await f.type("Neuer Seitentitel", "Bewusster Seitentitel"); await f.click("Artseitenentwurf anlegen");
  const write = f.calls.find((call) => call.method === "POST"); assert.equal(write.body.slug, "fixture-owl"); assert.equal(write.body.parentPath, "/wildlife/afrika"); assert.equal(write.body.title, "Bewusster Seitentitel");
  assert.equal(write.body.templateId, undefined); assert.equal(write.body.confirmedCreate, undefined); assert.ok(write.body.mutationId); assert.match(f.dialog.textContent, /Artseitenentwurf angelegt/);
  assert.match(f.dialog.textContent, /Aktive Arttexte aus dem Artbestand sind übernommen/);
  const existing = fixture(); await existing.controller.open(existing.species); await existing.type("Text für Lebensraum", "Nadelwälder"); await existing.click("Entwurf speichern");
  assert.equal(existing.view().editable.templateId, "fn-compact-20261031");
});

test("known preflight rejection keeps the new page form available without opening uncertain-write recovery", async () => {
  let rejection = { message: "Local text pending", code: "pending_review", status: 409 };
  const f = fixture({ noDraft: true, request(call, state) {
    if (call.url !== "/api/page-authoring/drafts" || call.method !== "POST") return undefined;
    if (rejection) throw Object.assign(new Error(rejection.message), rejection);
    const created = draftView();
    created.draft.id = call.body.draftId;
    state.view = created;
    return clone(created);
  } });
  await f.controller.open(f.species);
  await f.select("Neuer Website-Zielbereich", "/wildlife/afrika");
  await f.click("Artseitenentwurf anlegen");
  assert.match(f.dialog.textContent, /offene Änderungen/);
  assert.equal(f.button("Angelegten Entwurf prüfen"), undefined);
  assert.equal(f.input("Neuer Website-Zielbereich").value, "/wildlife/afrika");
  rejection = { message: "Für „Nahrung“ sind zu viele Quellen vorhanden.", code: "page_seed_too_large", status: 409 };
  await f.click("Artseitenentwurf anlegen");
  assert.match(f.dialog.textContent, /„Nahrung“ sind zu viele Quellen/);
  assert.equal(f.button("Angelegten Entwurf prüfen"), undefined);
  rejection = null;
  await f.click("Artseitenentwurf anlegen");
  assert.match(f.dialog.textContent, /Artseitenentwurf angelegt/);
});

test("an existing draft can explicitly add the new fields and keeps optional fields directly editable", async () => {
  const f = fixture({ request(call, state) {
    if (!call.url.endsWith("/upgrade-template")) return undefined;
    const next = clone(state.view);
    next.draft.revision = "upgraded-revision";
    next.editable.templateId = "fn-extended-20261121";
    const rubrics = [{ id: "migration", title: "Zugverhalten" }, { id: "breeding", title: "Brut" }]
      .map(rubric => ({ ...rubric, requested: false, blocks: [], sources: [] }));
    next.editable.sections.splice(-1, 0, ...rubrics);
    next.draft.document.sections.splice(-1, 0, ...rubrics.map(rubric => ({ ...rubric, kind: "editorial" })));
    state.view = next;
    return clone(next);
  } });
  await f.controller.open(f.species);
  assert.equal(f.input("Text für Zugverhalten"), undefined);
  await f.click("Gliederung aktualisieren");
  const action = f.calls.find(call => call.url.endsWith("/upgrade-template"));
  assert.equal(action.body.expectedRevision, "revision-1");
  assert.ok(f.input("Text für Zugverhalten"));
  assert.ok(f.input("Text für Brut"));
  assert.equal(f.button("Gliederung aktualisieren"), undefined);
  assert.equal(f.button("„Brut“ bewusst leer lassen"), undefined);
  assert.match(visible(f.dialog), /Leer · wird weggelassen/);
});

test("a locked page creation explains the project connection or creation right", async () => {
  for (const connection of ["online", "offline"]) {
    const f = fixture({ noDraft: true, request(call, { info }) {
      if (call.url === "/api/page-authoring") info.connection = connection;
    } });
    f.state.workspaceStatus.connection = connection;
    f.state.workspaceStatus.permissions.canCreate = false;
    await f.controller.open(f.species);
    assert.equal(f.button("Artseitenentwurf anlegen").disabled, true);
    assert.match(f.dialog.textContent, connection === "offline" ? /Verbinde dich mit dem Projekt/ : /das Recht zur Anlage/);
    await f.click("Artseitenentwurf anlegen");
    assert.equal(f.calls.some(call => call.method === "POST"), false);
  }
});

test("text fields can be written directly and bound general data distinguishes present and missing media", async () => {
  const view = draftView(), mediaEdits = [];
  view.editable.introduction = []; view.draft.document.introduction = [];
  const f = fixture({ view, editArtMedia(mode) { mediaEdits.push(mode); return true; },
    projectMediaUrl: (_species, role) => role === "portrait" ? "/known-portrait" : "" });
  f.species.assets = { portrait: { sha256: "a".repeat(64) }, map: { sha256: "b".repeat(64) } };
  await f.controller.open(f.species);
  assert.match(visible(f.body), /Kurzer Einstieg \(optional\).*direkt unter dem Seitentitel/s);
  assert.match(visible(f.body), /Deutscher NameTestkauz.*LebenserwartungFehlt.*Artporträt in der Entwurfsfassung vorhanden/s);
  assert.match(visible(f.body), /Verbreitungskarte fehlt.*Im Artbestand liegt eine andere Fassung vor/s);
  const thumbnails = f.body.querySelectorAll("img");
  assert.deepEqual(thumbnails.map(image => image.src), ["/known-portrait"]);
  await f.click("Artporträt bearbeiten"); await f.click("Verbreitungskarte bearbeiten");
  assert.deepEqual(mediaEdits, ["portrait-file", "map-file"]);
  await f.type("Kurzer Einstieg", "Kurzer Einstiegstext");
  await f.type("Text für Lebensraum", "Im Wald.\nAuch am Waldrand.\n\nIm Gebirge.");
  await f.click("Entwurf speichern");
  assert.deepEqual(f.view().editable.introduction, [{ type: "paragraph", text: "Kurzer Einstiegstext" }]);
  assert.deepEqual(f.view().editable.sections.find(item => item.id === "habitat").blocks,
    [{ type: "paragraph", text: "Im Wald.\nAuch am Waldrand." }, { type: "paragraph", text: "Im Gebirge." }]);
  assert.deepEqual(f.view().editable.sections.find(item => item.id === "appearance").blocks, view.editable.sections[1].blocks);
});

test("a failed initial list never offers creation from an unproven empty project and can be retried deliberately", async () => {
  let fail = true;
  const f = fixture({ noDraft: true, request(call) { if (call.url === "/api/page-authoring/drafts" && fail) { fail = false; throw new Error("network failed"); } } });
  await f.controller.open(f.species); assert.equal(f.button("Artseitenentwurf anlegen"), undefined); assert.ok(f.button("Entwürfe erneut laden"));
  assert.equal(f.controller.busy, false); assert.equal(f.calls.length, 2); await f.click("Entwürfe erneut laden"); assert.ok(f.button("Artseitenentwurf anlegen"));
});

test("a lost create response is inspected by its original draft id and never creates an automatic duplicate", async () => {
  let input, saved;
  const f = fixture({ noDraft: true, request(call, state) {
    if (call.url === "/api/page-authoring/drafts" && call.method === "POST") {
      input = clone(call.body); saved = draftView(); saved.draft.id = input.draftId; state.view = saved; throw new Error("lost create acknowledgement");
    }
    if (input && call.url === `/api/page-authoring/drafts/${input.draftId}`) return clone(saved);
  } }); await f.controller.open(f.species);
  await f.select("Neuer Website-Zielbereich", "/wildlife/afrika"); await f.click("Artseitenentwurf anlegen");
  assert.equal(f.button("Artseitenentwurf anlegen"), undefined); assert.ok(f.button("Angelegten Entwurf prüfen")); assert.equal(f.button("Neuanlage ausdrücklich bestätigen"), undefined);
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 1); await f.click("Angelegten Entwurf prüfen");
  assert.ok(f.input("Seitentitel")); assert.equal(f.calls.filter((call) => call.method === "POST").length, 1); assert.equal(f.view().draft.id, input.draftId);
});

test("a proven missing create attempt can only be retried by a separate user action with identical id and mutation", async () => {
  let attempts = 0, input;
  const f = fixture({ noDraft: true, request(call) {
    if (call.url === "/api/page-authoring/drafts" && call.method === "POST") {
      attempts++; if (attempts === 1) { input = clone(call.body); throw new Error("lost before create"); }
      assert.deepEqual(call.body, input); const saved = draftView(); saved.draft.id = input.draftId; return saved;
    }
    if (input && call.url === `/api/page-authoring/drafts/${input.draftId}`) return { sourceScope: SCOPE, draft: null, remoteOnly: null };
  } }); await f.controller.open(f.species);
  await f.select("Neuer Website-Zielbereich", "/wildlife/afrika"); await f.click("Artseitenentwurf anlegen"); await f.click("Angelegten Entwurf prüfen");
  assert.equal(attempts, 1); assert.ok(f.button("Neuanlage ausdrücklich bestätigen")); await f.click("Neuanlage ausdrücklich bestätigen");
  assert.equal(attempts, 2); assert.equal(input.confirmedCreate, undefined); assert.ok(f.input("Seitentitel"));
});

test("a failed save returns control, keeps human inputs and does not retry or approve", async () => {
  const f = fixture({ request(call) { if (call.url.endsWith("/save")) throw new Error("PRIVATE transport detail"); } });
  await f.controller.open(f.species); await f.type("Aussehen: Listeneintrag 1.1", "Mein erhaltener Text"); await f.click("Speichern und Vorschau prüfen");
  assert.equal(f.controller.busy, false); assert.equal(f.controller.hasUnsavedChanges(), true); assert.equal(f.input("Aussehen: Listeneintrag 1.1").value, "Mein erhaltener Text");
  assert.equal(f.calls.filter((call) => call.url.endsWith("/save")).length, 1); assert.equal(f.calls.some((call) => call.url.endsWith("/preview")), false);
  assert.match(f.dialog.textContent, /nicht automatisch wiederholt/); assert.doesNotMatch(f.dialog.textContent, /PRIVATE transport detail/);
});

test("scope, epoch, species or edit permission drift discards a pending preview and hides the old private form", async () => {
  for (const change of [(f) => { f.state.workspaceStatus.sourceScope = "another-person"; }, (f) => { f.state.workspaceEpoch++; }, (f) => { f.state.selectedId = "another-species"; }, (f) => { f.state.workspaceStatus.permissions.canEdit = false; }, (f) => { f.state.editMode = false; }]) {
    const waiting = deferred(), f = fixture({ request(call) { if (call.url.endsWith("/preview")) return waiting.promise; } });
    await f.controller.open(f.species); const task = f.click("Speichern und Vorschau prüfen"); await settle(); assert.equal(f.controller.busy, true);
    change(f); f.controller.stateChanged(); waiting.resolve({ ...draftView(), html: "OLD_PRIVATE_HTML", report: { revision: "revision-1", reportHash: "old", findings: [], technicalReady: true }, artifact: { id: "old-preview" } }); await task;
    assert.equal(f.body.hidden, true); assert.equal(f.controller.busy, false); assert.doesNotMatch(visible(f.dialog), /OLD_PRIVATE|Testkauz/);
    assert.equal(f.calls.some((call) => call.url.endsWith("/approve")), false);
  }
});

test("an initial status response arriving after a person change does not continue loading that person's drafts", async () => {
  const pending = deferred(), f = fixture({ request(call) { if (call.url === "/api/page-authoring") return pending.promise; } });
  const opening = f.controller.open(f.species); await settle(); f.state.workspaceStatus.sourceScope = "new-person-scope";
  pending.resolve({ ...f.info, sourceScope: SCOPE }); await opening;
  assert.equal(f.calls.length, 1); assert.equal(f.body.hidden, true); assert.equal(f.controller.busy, false); assert.equal(f.input("Seitentitel"), undefined);
});

test("a role epoch suspension keeps unsaved inputs for explicit reopening under a freshly valid scope", async () => {
  const f = fixture(); await f.controller.open(f.species); await f.type("Seitentitel", "Eingabe vor Rollenwechsel");
  f.state.workspaceEpoch++; f.state.workspaceStatus.permissions.canEdit = false; f.controller.stateChanged(); assert.equal(f.body.hidden, true);
  f.state.workspaceEpoch++; f.state.workspaceStatus.permissions.canEdit = true; await f.controller.open(f.species);
  assert.equal(f.input("Seitentitel").value, "Eingabe vor Rollenwechsel"); assert.equal(f.controller.hasUnsavedChanges(), true); assert.equal(f.calls.some((call) => call.method === "POST"), false);
});

test("going offline keeps permitted existing editing available while invalidating the online preview", async () => {
  const f = fixture(); await f.controller.open(f.species); await f.click("Speichern und Vorschau prüfen");
  await f.type("Seitentitel", "Offline weiter bearbeiten");
  f.state.workspaceStatus.connection = "offline"; f.state.workspaceStatus.permissions.canCreate = false; f.state.workspaceStatus.permissions.canApprove = false; f.controller.stateChanged();
  assert.equal(f.body.hidden, false); assert.equal(f.input("Seitentitel").value, "Offline weiter bearbeiten"); assert.equal(f.input("Seitentitel").disabled, false);
  assert.equal(f.body.querySelector("iframe"), null); assert.equal(f.controller.hasUnsavedChanges(), true); assert.equal(f.calls.filter((call) => call.method === "POST").length, 1);
});

test("a preview for another draft cannot enable internal approval even when the slug and revision match", async () => {
  const f = fixture({ request(call) {
    if (call.url.endsWith("/preview")) return { ...draftView(), html: "WRONG_DRAFT_PREVIEW", artifact: { id: "wrong-preview", kind: "preview", draftId: "another-page", revision: "revision-1" },
      report: { reportHash: "wrong-report", revision: "revision-1", findings: [], technicalReady: true } };
  } }); await f.controller.open(f.species); await f.click("Speichern und Vorschau prüfen");
  assert.equal(f.body.querySelector("iframe"), null); assert.equal(f.button("Geprüfte Artseite intern freigeben"), undefined); assert.equal(f.controller.busy, false);
  assert.doesNotMatch(f.dialog.textContent, /WRONG_DRAFT_PREVIEW/); assert.equal(f.calls.some((call) => call.url.endsWith("/approve")), false);
});

test("remote-backed images stay placeholders until an explicit download and never emit a broken image request", async () => {
  const f = fixture(); await f.controller.open(f.species);
  assert.equal(f.body.querySelectorAll("img").length, 0); assert.ok(f.button("Bild vom Projekt laden")); assert.equal(f.calls.filter((call) => call.url.endsWith("/download")).length, 0);
  await f.click("Bild vom Projekt laden"); const img = f.body.querySelector("img"); assert.ok(img); assert.equal(img.src, `/api/page-authoring/images/image-first?scope=${SCOPE}`);
  await img.emit("error"); assert.equal(img.src, ""); assert.ok(f.button("Bild vom Projekt laden"));
});

test("editing manual text keeps local thumbnails loaded while closing releases the editor's own media", async () => {
  const f = fixture({ localImage: true }); await f.controller.open(f.species); const image = f.body.querySelector("img"), sourceUrl = image.src;
  await f.type("Alternativtext Bild 1", "Unverfälschter Text ohne Punkt"); assert.equal(image.src, sourceUrl);
  await f.controller.close(); assert.equal(image.src, ""); assert.equal(f.dialog.open, false);
});

test("image imports are sequential and a later failure preserves the first successful image and existing descriptions", async () => {
  const first = deferred(), reads = []; let imports = 0;
  const f = fixture({ encodeFile: async (file) => { reads.push(file.name); return "YWJj"; }, request(call) {
    if (call.url === "/api/page-authoring/images/import") { imports++; if (imports === 1) return first.promise; throw new Error("second import failed"); }
  } }); await f.controller.open(f.species); const fileInput = f.input("Bilddateien auswählen");
  fileInput.files = [{ name: "first.png", size: 3 }, { name: "second.png", size: 3 }]; await fileInput.emit("change"); await settle();
  assert.deepEqual(reads, ["first.png"]); assert.equal(imports, 1); assert.equal(f.controller.busy, true);
  first.resolve({ sourceScope: SCOPE, image: { id: "image-imported", localAvailable: true } }); await settle();
  assert.deepEqual(reads, ["first.png", "second.png"]); assert.equal(imports, 2); assert.equal(f.controller.busy, false);
  assert.ok(f.input("Alternativtext Bild 2")); assert.equal(f.input("Alternativtext Bild 1").value, "Testkauz im Baum"); assert.equal(f.input("Bildunterschrift Bild 1").value, "Sichtbare Beschriftung");
  assert.equal(f.controller.hasUnsavedChanges(), true); await f.click("Entwurf speichern"); assert.equal(f.view().editable.images[1].assetId, "image-imported");
});

test("dropping 36 files reports each attempt, continues past rejected files and makes the new images usable for title and region", async () => {
  const first = deferred(), read = [], imported = [];
  const f = fixture({ encodeFile: async file => { read.push(file.name); return file.name; }, request(call) {
    if (call.url !== "/api/page-authoring/images/import") return;
    const name = call.body.dataBase64;
    imported.push(name);
    if (name === "photo-1.png") return first.promise;
    return { sourceScope: SCOPE, image: { id: name, localAvailable: true } };
  } });
  await f.controller.open(f.species); await f.click("Galerie und Seitenbilder");
  const drop = all(f.body).find(node => node.className?.includes("page-authoring-gallery-drop"));
  const files = Array.from({ length: 36 }, (_, index) => ({ name: `photo-${index + 1}.png`, size: index === 20 ? 21 * 1024 * 1024 : 3 }));
  let prevented = false;
  await drop.emit("drop", { dataTransfer: { files }, preventDefault() { prevented = true; } }); await settle();
  assert.equal(prevented, true); assert.equal(f.controller.busy, true);
  assert.match(f.dialog.textContent, /Bild 1 von 36 wird geprüft · 0 hinzugefügt/);
  assert.deepEqual(read, [files[0].name]);
  first.reject(new Error("Das Bildformat wurde abgelehnt.")); await settle();
  assert.equal(f.controller.busy, false);
  assert.deepEqual(imported, files.filter(file => file.size === 3).map(file => file.name));
  assert.match(f.dialog.textContent, /34 von 36 Bildern hinzugefügt.*2 übersprungen.*photo-1\.png.*Bildformat.*photo-21\.png.*20 MB/s);
  assert.ok(f.input("Alternativtext Bild 35"));
  assert.equal(f.input("Alternativtext Bild 1").value, "Testkauz im Baum");
  await f.click("Titelbild und Fokus");
  const cover = f.input("Titelbild").children.at(-1).value;
  await f.select("Titelbild", cover); assert.ok(f.input("Titelbild: Bildfokus horizontal"));
  await f.click("Übersichtsbild, Fokus und Kurztext");
  const region = f.input("Übersichtsbild").children[2].value;
  await f.select("Übersichtsbild", region); await f.type("Kurztext für die Regionskachel", "Ein Foto aus dem Artprojekt");
  await f.click("Entwurf speichern");
  assert.equal(f.view().editable.images.at(-1).assetId, "photo-36.png");
  assert.equal(f.view().editable.presentation.hero.imageId, cover);
  assert.equal(f.view().editable.presentation.overview.imageId, region);
  assert.equal(f.view().editable.presentation.overview.text, "Ein Foto aus dem Artprojekt");
});

test("a project change while encoding a file prevents its upload to the new project", async () => {
  const read = deferred(), f = fixture({ encodeFile: () => read.promise }); await f.controller.open(f.species);
  const input = f.input("Bilddateien auswählen"); input.files = [{ name: "pending.png", size: 3 }]; await input.emit("change"); await settle();
  f.state.workspaceStatus.sourceScope = "other-project"; f.controller.stateChanged(); read.resolve("YWJj"); await settle();
  assert.equal(f.calls.some((call) => call.url === "/api/page-authoring/images/import"), false); assert.equal(f.body.hidden, true); assert.equal(f.controller.busy, false);
});

test("dirty close is a conscious decision and reopening retains inputs without claiming permanent storage", async () => {
  let consent = false; const f = fixture({ confirm: async () => consent }); await f.controller.open(f.species); await f.type("Seitentitel", "Noch nicht gespeicherter Titel");
  assert.equal(await f.controller.close(), false); assert.equal(f.dialog.open, true); consent = true; assert.equal(await f.controller.close(), true); assert.equal(f.dialog.open, false);
  assert.match(f.confirmations[0].message, /noch nicht dauerhaft gespeichert/); await f.controller.open(f.species);
  assert.equal(f.input("Seitentitel").value, "Noch nicht gespeicherter Titel"); assert.equal(f.controller.hasUnsavedChanges(), true); assert.equal(f.calls.filter((call) => call.method === "POST").length, 0); assert.ok(f.releases.length);
});

test("remembered unsaved input from another species remains visible to the application-wide dirty guard", async () => {
  const f = fixture(); await f.controller.open(f.species); await f.type("Seitentitel", "Offener Kauzentwurf"); await f.controller.close();
  f.state.selectedId = "fixture-fox"; await f.controller.open({ ...f.species, id: "fixture-fox", slug: "fixture-fox", germanName: "Testfuchs" });
  assert.ok(f.input("Neuer Seitentitel")); assert.equal(f.controller.hasUnsavedChanges(), true); await f.controller.close();
  f.state.selectedId = f.species.id; await f.controller.open(f.species); assert.equal(f.input("Seitentitel").value, "Offener Kauzentwurf"); assert.equal(f.controller.hasUnsavedChanges(), true);
});

test("reloading a saved draft replaces unsaved inputs only after explicit consent and a successful read", async () => {
  let consent = false;
  const f = fixture({ confirm: async () => consent }); await f.controller.open(f.species); await f.type("Seitentitel", "Nicht unbemerkt ersetzen");
  const before = f.calls.length; await f.click("Gespeicherten Entwurf neu laden"); assert.equal(f.calls.length, before); assert.equal(f.input("Seitentitel").value, "Nicht unbemerkt ersetzen");
  consent = true; await f.click("Gespeicherten Entwurf neu laden"); assert.equal(f.input("Seitentitel").value, draftView().editable.title); assert.equal(f.controller.hasUnsavedChanges(), false);
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0);
});

test("a proven missing remote page requires a separate explicit creation confirmation without automatic retry", async () => {
  let tried = false;
  const f = fixture({ request(call) { if (call.url.endsWith("/sync") && !tried) { tried = true; throw Object.assign(new Error("Missing remote"), { code: "create_confirmation_required" }); } } });
  await f.controller.open(f.species); assert.equal(f.button("Gemeinsame Erstellung bestätigen"), undefined); await f.click("Mit Projekt abgleichen");
  assert.equal(f.calls.filter((call) => call.url.endsWith("/sync")).length, 1); assert.ok(f.button("Gemeinsame Erstellung bestätigen"));
  await f.click("Gemeinsame Erstellung bestätigen"); const sync = f.calls.filter((call) => call.url.endsWith("/sync")); assert.equal(sync.length, 2); assert.equal(sync[0].body.confirmedCreate, undefined); assert.equal(sync[1].body.confirmedCreate, true);
});

const PAGE_AI_SOURCE_ID = `source-${'c'.repeat(64)}`;
function aiSources(call) {
  const query = new URL(call.url, 'http://fixture').searchParams;
  const text = 'Die Art lebt in Wäldern.';
  return { type: 'page-authoring', sourceScope: query.get('scope'), draftId: query.get('draftId'), revision: query.get('revision'), sectionId: query.get('sectionId'),
    sourcesRevision: 'd'.repeat(64), sources: [{ id: PAGE_AI_SOURCE_ID, title: 'Tatsächlich ausgewählte Artquelle', revision: 'e'.repeat(64), text, characters: text.length,
      provenance: { kind: 'species-editorial', speciesId: 'fixture-owl', sectionId: 'habitat' } }], target: { requested: true, empty: true, intentionallyEmpty: false, characters: 0 } };
}
function aiParagraph(input) {
  return { kind: 'source-text', status: 'proposal', approved: false, transferred: false, humanReviewRequired: true,
    binding: { type: 'page-authoring', sourceScope: input.request.sourceScope, documentId: input.request.draftId, revision: input.request.expectedRevision,
      sectionId: input.request.sectionId, sourceIds: clone(input.request.sourceIds) },
    paragraphs: [{ text: 'Die Art bewohnt Wälder.', sourceIds: [PAGE_AI_SOURCE_ID], evidenceQuotes: [{ sourceId: PAGE_AI_SOURCE_ID, quote: 'lebt in Wäldern' }] }] };
}
function sectionButton(f, id, label) {
  const panel = f.body.querySelector(`[data-editor-group="section:${id}"]`);
  return all(panel).find((node) => node.tagName === 'BUTTON' && node.textContent === label);
}
async function chooseAiSource(f, sectionId = 'habitat') {
  await sectionButton(f, sectionId, 'Quellen auswählen').emit('click');
  const panel = f.body.querySelector(`[data-editor-group="section:${sectionId}"]`), selected = panel.querySelectorAll('input').find((node) => node.value === PAGE_AI_SOURCE_ID);
  assert.ok(selected); assert.equal(selected.checked, false); selected.checked = true; await selected.emit('change');
}

test('Artseitenbildvorschlag ist optional, an konkrete Usage gebunden und verändert nur ungespeicherten Alttext', async () => {
  const absent = fixture(); await absent.controller.open(absent.species); assert.equal(absent.button('Alternativtext vorschlagen'), undefined);
  const initial = draftView(); initial.editable.images[0].assetId = 'image-11111111-2222-4333-8444-555555555555';
  initial.draft.document.images = clone(initial.editable.images);
  const f = fixture({ ai: true, localImage: true, view: initial }); await f.controller.open(f.species); await f.click('Speichern und Vorschau prüfen');
  const frame = f.body.querySelector('iframe'), caption = f.input('Bildunterschrift Bild 1').value;
  await f.click('Alternativtext vorschlagen'); const input = f.aiOpened[0];
  assert.equal(input.request.imageId, 'position-first'); assert.equal(input.request.expectedRevision, 'revision-1');
  assert.equal(input.request.draftId, ID); assert.equal(input.request.sourceScope, SCOPE);
  assert.match(input.previewUrl, /\/images\/image-11111111-2222-4333-8444-555555555555\?scope=/);
  const count = f.calls.length; assert.equal(await input.applyProposal('Manuell angenommener Alttext', 'Fremde Caption'), true);
  assert.equal(f.calls.length, count); assert.equal(f.input('Alternativtext Bild 1').value, 'Manuell angenommener Alttext');
  assert.equal(f.input('Bildunterschrift Bild 1').value, caption); assert.equal(f.controller.hasUnsavedChanges(), true);
  assert.equal(frame.srcdoc, ''); assert.equal(f.body.querySelector('iframe'), null); assert.equal(f.button('Alternativtext vorschlagen').disabled, true);
  assert.equal(f.calls.some((call) => /approve|sync/.test(call.url)), false);
  await f.click('Entwurf speichern'); assert.equal(f.button('Alternativtext vorschlagen').disabled, false);
  assert.equal(f.view().editable.images[0].caption, caption);
});

test('ausgewählte Sourceabsätze ergänzen neue lokale Absätze und Belege ohne vorhandene Listen oder Quellen umzuschreiben', async () => {
  const initial = draftView(); initial.editable.sections[2].sources = [{ id: 'manual-habitat-source', label: 'Eigene erhaltene Quelle', sha256: 'f'.repeat(64) }];
  initial.draft.document.sections[2].sources = clone(initial.editable.sections[2].sources);
  const f = fixture({ ai: true, view: initial, request(call) { if (call.url.startsWith('/api/local-ai/page-authoring/sources?')) return aiSources(call); } });
  await f.controller.open(f.species); assert.equal(f.calls.some((call) => call.url.startsWith('/api/local-ai')), false);
  await chooseAiSource(f); await sectionButton(f, 'habitat', 'Text aus Quellen vorschlagen').emit('click');
  const input = f.aiOpened[0]; assert.equal(input.kind, 'source-text'); assert.equal(input.request.sectionId, 'habitat');
  assert.deepEqual(clone(input.request.sourceIds), [PAGE_AI_SOURCE_ID]); const proposal = aiParagraph(input), count = f.calls.length;
  assert.equal(await input.applyProposal(proposal), true); assert.equal(f.calls.length, count); assert.equal(f.controller.hasUnsavedChanges(), true);
  assert.equal(f.input('Text für Lebensraum').value, proposal.paragraphs[0].text);
  await f.click('Entwurf speichern'); const saved = f.view().editable;
  assert.deepEqual(saved.sections[2].blocks, [{ type: 'paragraph', text: proposal.paragraphs[0].text }]);
  assert.deepEqual(saved.sections[2].sources, [...initial.editable.sections[2].sources, { id: PAGE_AI_SOURCE_ID, label: 'Tatsächlich ausgewählte Artquelle', sha256: 'e'.repeat(64) }]);
  assert.deepEqual(saved.sections[1], initial.editable.sections[1]); assert.deepEqual(saved.introduction, initial.editable.introduction);
  assert.deepEqual(saved.sources, initial.editable.sources); assert.deepEqual(saved.images, initial.editable.images);
  assert.equal(f.calls.some((call) => /approve|sync|publish/.test(call.url)), false);
});

test('bewusste Leere bleibt leer und Reviewhinweise schreiben vorhandene Fachtexte niemals um', async () => {
  const initial = draftView(); initial.draft.document.emptyConfirmations.habitat = { confirmedAt: '2026-11-01' };
  const empty = fixture({ ai: true, view: initial, request(call) { if (call.url.startsWith('/api/local-ai/page-authoring/sources?')) return aiSources(call); } });
  await empty.controller.open(empty.species); await chooseAiSource(empty);
  const source = sectionButton(empty, 'habitat', 'Text aus Quellen vorschlagen'); assert.equal(source.disabled, true); await source.emit('click', { force: true });
  assert.equal(empty.aiOpened.length, 0); assert.equal(empty.controller.hasUnsavedChanges(), false); assert.deepEqual(empty.view().editable.sections[2].blocks, []);
  const f = fixture({ ai: true, request(call) { if (call.url.startsWith('/api/local-ai/page-authoring/sources?')) return aiSources(call); } });
  await f.controller.open(f.species); await chooseAiSource(f, 'appearance'); await sectionButton(f, 'appearance', 'Text anhand Quellen prüfen').emit('click');
  const input = f.aiOpened[0]; assert.equal(input.kind, 'review-text'); assert.equal(input.initialText, 'Erster Punkt\nZweiter Punkt');
  const proposal = { ...aiParagraph(input), kind: 'review-text', findings: [] }; delete proposal.paragraphs;
  const count = f.calls.length; assert.equal(await input.applyProposal(proposal), false);
  assert.equal(f.calls.length, count); assert.equal(f.controller.hasUnsavedChanges(), false); assert.deepEqual(f.view().editable.sections[1], draftView().editable.sections[1]);
});

test('offene Eingaben und neuer Arbeitsbereich verhindern die Annahme eines früheren Artseitenvorschlags', async () => {
  for (const change of [async (f) => { await f.type('Seitentitel', 'Eigene neuere Eingabe'); }, async (f) => { f.state.workspaceEpoch++; f.controller.stateChanged(); },
    async (f) => { f.state.workspaceStatus.permissions.canEdit = false; f.controller.stateChanged(); }]) {
    const initial = draftView(); initial.editable.images[0].assetId = 'image-11111111-2222-4333-8444-555555555555'; initial.draft.document.images = clone(initial.editable.images);
    const f = fixture({ ai: true, localImage: true, view: initial }); await f.controller.open(f.species); await f.click('Alternativtext vorschlagen');
    const input = f.aiOpened[0]; await change(f); const count = f.calls.length;
    assert.equal(await input.isCurrent(), false); assert.equal(await input.applyProposal('Veralteter Alttext'), false); assert.equal(f.calls.length, count);
    assert.equal(f.view().editable.images[0].alt, initial.editable.images[0].alt);
  }
});

test('bearbeitbare Fachtexte und Bildtexte verwenden deutsche Rechtschreibprüfung ohne ID- oder URLprüfung', async () => {
  const f = fixture(); await f.controller.open(f.species);
  for (const label of ['Einleitung: Absatz 2', 'Aussehen: Listeneintrag 1.1', 'Alternativtext Bild 1', 'Bildunterschrift Bild 1', 'Bildquelle für neue Bilder']) {
    assert.equal(f.input(label).spellcheck, true, label); assert.equal(f.input(label).lang, 'de', label);
  }
  assert.notEqual(f.input('Website-Zielbereich').spellcheck, true);
  assert.notEqual(f.input('Quellenadresse (optional)').spellcheck, true);
});


const activeLanguage = (f, label) => f.inline.findLast(entry => !entry.disposed && entry.textarea.getAttribute('aria-label') === label);

test('inline language binds individual unsaved text fields and routes heading, caption and normal text without a start action', async () => {
  const reviews = [], f = fixture({ inline: true, reviewLanguage: async (text, options) => { reviews.push({ text, options }); return { findings: [] }; } });
  await f.controller.open(f.species);
  assert.equal(f.button('Sprache prüfen'), undefined); assert.equal(reviews.length, 0);
  assert.equal(activeLanguage(f, 'Website-Zielbereich'), undefined);
  for (const [label, expected] of [['Seitentitel', 'heading'], ['Überschrift appearance', 'heading'],
    ['Einleitung: Zwischenüberschrift 1', 'heading'], ['Aussehen: Listeneintrag 1.1', 'text'], ['Alternativtext Bild 1', 'caption'], ['Bildunterschrift Bild 1', 'caption']]) {
    const field = f.input(label), input = activeLanguage(f, label); assert.ok(input, label);
    assert.equal(field.tagName, 'TEXTAREA'); assert.equal(field.lang, 'de'); assert.equal(field.spellcheck, true);
    assert.equal(input.isCurrent({ text: field.value }), true);
    await input.review(field.value, { signal: new AbortController().signal }); assert.equal(reviews.at(-1).options.context, expected);
  }
  const input = activeLanguage(f, 'Aussehen: Listeneintrag 1.1');
  const before = clone(f.view().editable), count = f.calls.length;
  await f.type('Aussehen: Listeneintrag 1.1', 'Der vogel sitzt hier');
  assert.equal(input.onApply({ text: input.textarea.value, nextText: 'Der Vogel sitzt hier' }), true);
  input.textarea.value = 'Der Vogel sitzt hier'; await input.textarea.emit('input');
  assert.equal(f.controller.hasUnsavedChanges(), true); assert.equal(f.calls.length, count);
  assert.deepEqual(f.view().editable, before); assert.equal(f.input('Bildunterschrift Bild 1').value, before.images[0].caption);
  await f.click('Entwurf speichern'); assert.equal(f.view().editable.sections[1].blocks[0].items[0], 'Der Vogel sitzt hier');
  assert.deepEqual(f.view().editable.sections[1].sources, before.sections[1].sources);
});

test('late inline review and acceptance fail after newer input, authority changes or a structural rerender', async () => {
  const gate = deferred(), f = fixture({ inline: true, reviewLanguage: () => gate.promise }); await f.controller.open(f.species);
  const input = activeLanguage(f, 'Aussehen: Listeneintrag 1.1'), original = input.textarea.value;
  const pending = input.review(original); await f.type('Aussehen: Listeneintrag 1.1', 'Eigene neue Fassung'); gate.resolve({ findings: [] });
  await assert.rejects(pending, { name: 'AbortError' }); assert.equal(input.onApply({ text: original, nextText: 'Späte Korrektur' }), false);
  const current = activeLanguage(f, 'Bildunterschrift Bild 1'); f.state.workspaceStatus.readOnlySession = true;
  assert.equal(current.isCurrent({ text: current.textarea.value }), false); f.state.workspaceStatus.readOnlySession = false;
  f.state.workspaceStatus.user = { id: 'other-person', role: 'admin', version: 1 };
  assert.equal(current.isCurrent({ text: current.textarea.value }), false);
  f.state.workspaceStatus.user = undefined;
  await f.click('Absatz hinzufügen');
  assert.equal(input.disposed, true); assert.equal(input.isCurrent({ text: input.textarea.value }), false);
});

test('inline correction respects the original field limit and disposal on close while ordinary input works without a checker', async () => {
  const f = fixture({ inline: true, reviewLanguage: async () => ({ findings: [] }) }); await f.controller.open(f.species);
  const caption = activeLanguage(f, 'Bildunterschrift Bild 1'), value = caption.textarea.value;
  assert.equal(caption.onApply({ text: value, nextText: 'a'.repeat(3001) }), false);
  assert.equal(caption.onApply({ text: value, nextText: 'bad\0text' }), false);
  assert.equal(await f.controller.close(), true); assert.equal(caption.disposed, true);
  assert.equal(caption.onApply({ text: value, nextText: 'Später' }), false);
  const plain = fixture(); await plain.controller.open(plain.species); await plain.type('Aussehen: Listeneintrag 1.1', 'Eigener Text');
  assert.equal(plain.controller.hasUnsavedChanges(), true); assert.equal(plain.button('Sprache prüfen'), undefined);
});
