import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { writeFile, readFile, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createExplorerServer } from "./server.mjs";
import { createBackupService } from "./backup-service.mjs";
import { loadLocalDeviceProfile } from "./desktop/device-profile.mjs";
import { createMemoryCredentialStore } from "./shared-project/client.mjs";
import { fixture as createProjectFixture } from "./shared-project/test-fixtures.mjs";
import { createSharedProjectHttp } from "./shared-project/http.mjs";
import { speciesNormalAssetMetadata } from "./shared-project/species-editorial.mjs";
import { editorialIntegrationFixture } from "./shared-project/editorial-integration-fixtures.mjs";
import { buildPageEditorialAdoption } from "./shared-project/species-editorial-adoption.mjs";
import { clientImageBase } from "./shared-project/client-image-media.mjs";
import { encodePageAuthoringDraft } from "./page-authoring/shared.mjs";
import { fingerprint } from "./page-authoring/contract.mjs";
import { createWorkingImportSource } from "./species-content/working-import-source.mjs";
import { buildSpeciesContent } from "./species-content/export.mjs";
import { createWebsiteAltTextsService } from "./website-alt-service.mjs";
import { createWebsiteAltStore } from "./website-alt-store.mjs";
import { encodeWebsiteAltPage, websiteAltObjectId } from "./shared-project/website-alt-sync.mjs";
import { createEditableFixture, createTestJpeg, createTestPng, createTestWebp, registerFixtureCleanup, serverFixtureStoragePaths } from "./server-test-fixtures.mjs";
import { inspectWebp } from "../scripts/image-header.mjs";
import { resolveFfmpegPath } from "../scripts/spectrogram-renderer.mjs";
import { assertPublicHttpUrl } from "./request-security.mjs";
import { normalMediaBinding } from "./shared-project/normal-media.mjs";

async function setup(t, { prepareFixture, ...options } = {}) {
  const repoRoot = await createEditableFixture(), register = registerFixtureCleanup(t, repoRoot);
  await prepareFixture?.(repoRoot);
  const server = await createExplorerServer({ repoRoot, ...serverFixtureStoragePaths(repoRoot), port: 0,
    websitePagesService: { snapshot: async () => ({ pages: [] }) },
    websiteAltTextsService: { snapshot: async () => ({ transfer: { running: false } }), close: async () => {} }, ...options });
  register(server);
  const address = await server.listen(), baseUrl = `http://127.0.0.1:${address.port}`;
  const { token } = await (await fetch(`${baseUrl}/api/session`)).json();
  const post = (suffix, payload = {}, signal) => fetch(`${baseUrl}${suffix}`, { method: "POST", signal, headers: {
    "content-type": "application/json", "x-species-explorer-session": token, origin: baseUrl }, body: JSON.stringify(payload) });
  return { server, repoRoot, baseUrl, post };
}

test("echter Explorer verdrahtet Projekt und Abschluss und schließt beide neuen Dienste einmalig", async (t) => {
  let sharedClosed = 0, completionClosed = 0, observedContext;
  const shared = { snapshot: async () => ({ schemaVersion: 1, busy: false, queuedChanges: 2, conflictCount: 1, objects: [] }),
    editExisting: async (kind, id, data) => ({ kind, id, ...data }), close: async () => { sharedClosed++; } };
  const completion = { status: async () => ({ available: true, deviceId: "device-fixture", action: "none" }),
    close: async () => { completionClosed++; }, startMonitoring() {} };
  const f = await setup(t, { sharedProjectService: shared, updateCompletionFactory(context) { observedContext = context; return completion; } });
  assert.equal(typeof observedContext.readLocalWorkState, "function");
  assert.equal(typeof observedContext.masterService.status, "function");
  const response = await f.post("/api/shared-project/objects/page/athen", { data: { title: "Athen" }, expectedEditRevision: "shown" });
  assert.equal(response.status, 200); assert.equal((await response.json()).id, "athen");
  assert.equal((await (await fetch(`${f.baseUrl}/api/taxonomy/update-completion`)).json()).deviceId, "device-fixture");
  const state = await f.server.readLocalWorkState(); assert.equal(state.pendingChanges.hasPendingChanges, true);
  assert.equal(state.known, true);
  const release = await f.server.quiesceForCompletion();
  const blocked = await f.post("/api/shared-project/objects/page/athen", {}); assert.equal(blocked.status, 409); await blocked.text();
  release();
  await f.server.close(); await f.server.close(); assert.equal(sharedClosed, 1); assert.equal(completionClosed, 1);
});

test("Windows-Programmupdate kann neben einem gespeicherten pausierten Taxonomieauftrag schließen", async t => {
  const repoRoot = await createEditableFixture(), register = registerFixtureCleanup(t, repoRoot);
  const storage = serverFixtureStoragePaths(repoRoot), master = join(storage.taxonomyRoot, "master");
  await mkdir(master, { recursive: true });
  const filename = join(master, "update-workflow.json");
  const saved = JSON.stringify({ schemaVersion: 1, updateRunId: "update-12345678-1234-4234-8234-1234567890ab",
    status: "paused", decision: "rebuild-master", automaticAttemptedCandidates: [] });
  await writeFile(filename, saved);
  const server = await createExplorerServer({ repoRoot, ...storage,
    websitePagesService: { snapshot: async () => ({ pages: [] }) },
    websiteAltTextsService: { snapshot: async () => ({ transfer: { running: false } }), close: async () => {} } });
  register(server);
  const release = await server.quiesceForCompletion();
  try {
    const work = await server.readLocalWorkState({ forProgramUpdate: true });
    assert.equal(work.known, true);
    assert.equal(work.jobsActive, false);
    assert.equal((await server.readLocalWorkState()).jobsActive, true);
  } finally { release(); }
  await server.close();
  assert.equal(await readFile(filename, "utf8"), saved);
});

test("Artbestand, Artanlage und Sitemap funktionieren nach der Ablösung bei unlesbarer alter Artenliste", async (t) => {
  const project = createProjectFixture();
  let remote, desktop;
  t.after(async () => { await desktop?.close(); await remote?.close(); project.cleanup(); });
  const { store, a } = await project.initialized();
  const shared = editorialIntegrationFixture(store, a), known = shared.speciesObject.id;
  remote = createSharedProjectHttp({ store });
  const { url } = await remote.listen();
  const scopes = [];
  const f = await setup(t, {
    retireLocalWorkspace: true,
    prepareFixture: root => writeFile(join(root, "species_list.json"), "invalid local data"),
    websitePagesService: { async snapshot({ knownSlugs }) { scopes.push(knownSlugs); return { status: "ready", pages: [] }; } },
    sharedProjectOptions: { filename: join(project.root, "isolated-desktop.sqlite"), localStorageConfirmed: true,
      allowLoopbackHttp: true, credentialStore: createMemoryCredentialStore() },
  });
  desktop = f.server;
  const connected = await f.post("/api/shared-project/connect", { baseUrl: url, username: a.user.username, password: project.password });
  assert.equal(connected.status, 200); await connected.json();
  const workspace = async () => (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json();
  const before = await workspace();
  assert.ok(before.species.some(row => row.id === known));
  const local = await fetch(`${f.baseUrl}/api/species`);
  assert.equal(local.status, 410);
  assert.equal((await local.json()).code, "local_workspace_retired");
  assert.deepEqual(await (await fetch(`${f.baseUrl}/api/health`)).json(), { ready: true, application: "Arten-Explorer" });
  assert.equal((await f.server.readLocalWorkState({ forProgramUpdate: true })).known, true);
  for (const path of ["/api/settings/workspace", "/api/species/new/preview", `/api/species/${known}/save`, "/api/pipeline/preview"]) {
    assert.equal((await f.post(path)).status, 410, path);
  }
  const values = { german: "Isolierte Testente", english: "Isolated test duck", scientificName: "Anas separata",
    size: "50 cm", weight: "1 kg", lifeExpectancy: "10 Jahre" };
  const review = await f.post("/api/shared-project/species/new/preview", { sourceScope: before.workspace.sourceScope, values });
  const preview = await review.json(); assert.equal(review.status, 200, JSON.stringify(preview));
  const createdResponse = await f.post("/api/shared-project/species/new/create", { token: preview.token });
  const created = await createdResponse.json(); assert.equal(createdResponse.status, 200, JSON.stringify(created));
  assert.equal(created.serverConfirmed, true);
  assert.ok((await workspace()).species.some(row => row.id === created.species.id));
  const duplicate = await f.post("/api/shared-project/species/new/preview", { sourceScope: before.workspace.sourceScope, values });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, "object_exists");
  const sitemap = await fetch(`${f.baseUrl}/api/website/species-pages`);
  assert.equal((await sitemap.json()).status, "ready");
  assert.deepEqual(scopes, [[...new Set((await workspace()).species.flatMap(({ id, slug }) => [slug || id, id]))]]);
  assert.equal(await readFile(join(f.repoRoot, "species_list.json"), "utf8"), "invalid local data");
});

test("Galerievorschau lädt nur gebundene Projektbilder und speichert sie nicht als Offlinekopie", async (t) => {
  const project = createProjectFixture(); let remote, desktop;
  t.after(async () => { await desktop?.close(); await remote?.close(); project.cleanup(); });
  const { store, a } = await project.initialized();
  const portrait = createTestWebp(), slot = "portrait.webp";
  const portraitFile = { id: "image-22222222-2222-4222-8222-222222222222", sha256: createHash("sha256").update(portrait).digest("hex"),
    bytes: portrait.length, mimeType: "image/webp" };
  const source = editorialIntegrationFixture(store, a, { files: { [slot]: portraitFile } });
  const bytes = createTestPng(12, 8), mimeType = "image/png", id = "image-11111111-1111-4111-8111-111111111111";
  const binding = { projectId: a.projectId, userId: a.user.id, role: a.user.role };
  const portraitAsset = speciesNormalAssetMetadata(source.speciesObject.data, a.projectId, "portrait");
  const normal = store.declareNormalMedia(a.token, { speciesId: source.speciesObject.id, slot, asset: portraitAsset,
    expectedRevision: source.speciesObject.revision, expectedBinding: binding });
  await store.putNormalMedia(a.token, normal.contentId, portrait, { expectedBinding: binding, mimeType: portraitFile.mimeType });
  store.declareImageMedia(a.token, { id, sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length, mimeType, attribution: "Prüfaufnahme", expectedBinding: binding });
  const asset = clientImageBase(await store.putImageMedia(a.token, id, bytes, { expectedBinding: binding, mimeType }));
  const usage = "gallery:image-1", portraitUsage = "gallery:portrait", document = structuredClone(source.pageObject.data.document);
  document.images = [{ id: usage, assetId: id, asset, alt: "Motiv", caption: "Beschriftung", decorative: false },
    { id: portraitUsage, assetId: portraitAsset.id, asset: portraitAsset, alt: "Porträt", caption: "", decorative: false }];
  const page = encodePageAuthoringDraft({ id: source.pageObject.data.pageId, revision: fingerprint("fixture-gallery-page"), document });
  source.pageObject = store.submitChange(a.token, { kind: "page", id: source.pageObject.id, baseRevision: source.pageObject.revision,
    changeId: "fixture-gallery-page", data: page }).object;
  const candidate = buildPageEditorialAdoption(source), speciesId = source.speciesObject.id;
  const draft = store.submitChange(a.token, { kind: "species", id: speciesId, baseRevision: source.speciesObject.revision,
    changeId: "fixture-gallery-adoption", data: candidate.data, intent: candidate.intent }).object;
  const username = "fixture-gallery-reader";
  await store.createUser(a.token, { username, displayName: "Test-Lesekonto", password: project.password, role: "reader" });
  remote = createSharedProjectHttp({ store }); const { url } = await remote.listen();
  const filename = join(project.root, "gallery-desktop.sqlite"), requests = [];
  const f = await setup(t, { sharedProjectOptions: { filename, localStorageConfirmed: true, allowLoopbackHttp: true,
    credentialStore: createMemoryCredentialStore(), fetchImpl: (target, init) => { requests.push(new URL(target).pathname); return fetch(target, init); } } });
  desktop = f.server;
  const connect = async (login) => {
    const response = await f.post("/api/shared-project/connect", { baseUrl: url, username: login, password: project.password });
    assert.equal(response.status, 200); return response.json();
  };
  const workspace = async () => (await (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json()).species;
  const galleryUrl = (art, usageId = usage, revision = art.revision) => `${f.baseUrl}/api/shared-project/species/${speciesId}/gallery-content?${
    new URLSearchParams({ scope: art.sourceScope, revision, stamp: art.editRevision, usage: usageId })}`;
  const readImage = async (url, expected = bytes, format = mimeType) => {
    const result = await fetch(url); assert.equal(result.status, 200);
    assert.equal(result.headers.get("content-type"), format); assert.equal(result.headers.get("cache-control"), "no-store");
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), expected);
  };
  const expectStatus = async (target, status, options) => {
    const result = await fetch(target, options); assert.equal(result.status, status); await result.arrayBuffer();
  };
  const approve = ({ revision }) => {
    const preview = store.previewReaderApproval(a.token, speciesId, { expectedRevision: revision });
    store.approveObject(a.token, "species", speciesId, { expectedRevision: revision, readerCatalogVersion: 2,
      expectedReview: binding, expectedReaderHash: preview.readerHash });
  };
  const refresh = async () => {
    const response = await f.post("/api/shared-project/refresh"); assert.equal(response.status, 200); await response.json();
  };
  await connect(a.user.username);
  const [editorArt] = await workspace();
  assert.equal(editorArt.editorial.gallery[0].id, usage);
  assert.ok(!requests.some(request => request.includes("/media/")), "reading the art list does not request image bytes");
  await expectStatus(galleryUrl(editorArt, id), 404);
  await expectStatus(galleryUrl(editorArt, usage, source.speciesObject.revision), 409);
  await expectStatus(galleryUrl(editorArt), 403, { headers: { Origin: "https://foreign.invalid" } });
  await readImage(galleryUrl(editorArt));

  await connect(username);
  assert.deepEqual(await workspace(), []);
  await expectStatus(galleryUrl(editorArt), 409);
  approve(draft);
  await refresh();
  const [readerArt] = await workspace();
  assert.equal(readerArt.canEdit, false);
  assert.equal(readerArt.revision, editorArt.revision);
  assert.notEqual(readerArt.sourceScope, editorArt.sourceScope);
  await expectStatus(galleryUrl(editorArt), 409);
  await readImage(galleryUrl(readerArt));
  await readImage(galleryUrl(readerArt, portraitUsage), portrait, portraitFile.mimeType);

  document.galleryRequested = false;
  const hiddenPage = encodePageAuthoringDraft({ id: page.pageId, revision: fingerprint("fixture-gallery-hidden"), document });
  source.pageObject = store.submitChange(a.token, { kind: "page", id: source.pageObject.id, baseRevision: source.pageObject.revision,
    changeId: "fixture-gallery-hidden", data: hiddenPage }).object;
  const current = store.getObject(a.token, "species", speciesId);
  const hidden = buildPageEditorialAdoption({ ...source, speciesObject: current });
  const hiddenDraft = store.submitChange(a.token, { kind: "species", id: speciesId, baseRevision: current.revision,
    changeId: "fixture-hidden-adoption", data: hidden.data, intent: hidden.intent }).object;
  approve(hiddenDraft);
  await refresh();
  const [hiddenArt] = await workspace();
  assert.deepEqual(hiddenArt.editorial.gallery, []);
  await expectStatus(galleryUrl(hiddenArt), 404);
  await connect(a.user.username);
  const [hiddenEditorArt] = await workspace();
  assert.equal(hiddenEditorArt.editorial.gallery.length, 2);
  await readImage(galleryUrl(hiddenEditorArt));

  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM image_blobs").get().count, 0);
    assert.equal(db.prepare("SELECT count(*) AS count FROM image_media").get().count, 0);
    assert.equal(db.prepare("SELECT count(*) AS count FROM normal_blobs").get().count, 0);
  } finally { db.close(); }
});

test("Explorer-Routen prüfen gemeinsame Umbenennung und lesen das vorher offline gespeicherte Artporträt weiter", async (t) => {
  const project = createProjectFixture(); let remote, desktop, projectRequests = 0;
  t.after(async () => { await desktop?.close(); await remote?.close(); project.cleanup(); });
  const imageDecode = async (buffer) => { const value = inspectWebp(buffer); return { width: value.width, height: value.height }; };
  const { store, a } = await project.initialized({ imageDecode });
  const id = "turdusmerula", slot = "portrait.webp", bytes = createTestWebp(), sha256 = createHash("sha256").update(bytes).digest("hex");
  const data = { type: "fn-species-record", schemaVersion: 1, id,
    input: { german: "Amsel", english: "Blackbird", genus: "Turdus", species: "merula", size: "24 cm", weight: "100 g", life_expectancy: "3 Jahre" },
    generated: { URLSlug: id, Genus: "Turdus", Species: "merula", "Assessment ID": 123 }, taxonomyOverride: null, assessmentBinding: { id: 123 },
    assets: { assetName: "Amsel", files: { [slot]: { id: "fixture-portrait", sha256, bytes: bytes.length, mimeType: "image/webp" } },
      overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: "https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/turdusmerula",
      sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  const original = store.createObject(a.token, { kind: "species", id, data });
  const expectedBinding = { projectId: a.projectId, userId: a.user.id, role: a.user.role };
  const asset = speciesNormalAssetMetadata(data, a.projectId, "portrait");
  const declared = store.declareNormalMedia(a.token, { speciesId: id, slot, expectedRevision: original.revision, asset, expectedBinding });
  await store.putNormalMedia(a.token, declared.contentId, bytes, { expectedBinding, mimeType: "image/webp" });
  remote = createSharedProjectHttp({ store });
  const { url } = await remote.listen(), f = await setup(t, { sharedProjectOptions: {
    filename: join(project.root, "rename-desktop.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true,
    credentialStore: createMemoryCredentialStore(), imageDecode,
    fetchImpl: (...args) => { projectRequests++; return fetch(...args); },
  } });
  desktop = f.server;
  const postJson = async (path, data, status = 200) => {
    const response = await f.post(path, data), result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const current = async () => (await (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json()).species.find(row => row.id === id);
  const context = (art) => ({ sourceScope: art.sourceScope, expectedRevision: art.revision, expectedEditRevision: art.editRevision });
  await postJson("/api/shared-project/connect", { baseUrl: url, username: a.user.username, password: project.password });
  const before = await current(), base = `/api/shared-project/species/${id}`;
  const cacheUrl = art => `${f.baseUrl}${base}/normal-content/${slot}?${new URLSearchParams({
    scope: art.sourceScope, revision: art.revision, stamp: art.editRevision, cache: "local",
  })}`;
  const noCacheRequests = projectRequests;
  const notDownloaded = await fetch(cacheUrl(before));
  assert.equal(notDownloaded.status, 404); await notDownloaded.json();
  assert.equal(projectRequests, noCacheRequests, "ein Lesewunsch für lokale Bytes lädt nichts vom Projektdienst");
  const unknownCache = await fetch(cacheUrl(before).replace(/cache=local$/, "cache=remote"));
  assert.equal(unknownCache.status, 400); await unknownCache.json();
  assert.equal((await postJson(`${base}/offline/download`, { ...context(before), slots: [slot] })).complete, true);
  const values = { germanName: "Waldamsel", englishName: "Blackbird", scientificName: "Turdus correcta",
    size: "24 cm", weight: "100 g", lifeExpectancy: "3 Jahre", scientificNameUnlocked: true };
  const input = { sourceScope: before.sourceScope, expectedEditRevision: before.editRevision, values };
  await postJson(`${base}/preview`, { ...input, values: { ...values, germanName: "CON" } }, 409);
  const pathLike = await postJson(`${base}/preview`, { ...input, values: { ...values, germanName: "..\\Wald\\Amsel" } });
  assert.equal(pathLike.changes.find(change => change.key === "assetName").after, "Wald_Amsel");
  const preview = await postJson(`${base}/preview`, input);
  assert.equal(preview.rename, true);
  assert.deepEqual(preview.changes.find(change => change.key === "assetName"), {
    key: "assetName", field: "Medienordner für die Website", before: "Amsel", after: "Waldamsel",
  });
  assert.equal(preview.changes.find(change => change.key === "slug").after, "turduscorrecta");
  assert.ok(preview.warnings.some(text => text.includes("intern unter „Amsel“")));
  assert.equal(store.getObject(a.token, "species", id).revision, original.revision);
  assert.equal((await postJson(`${base}/save`, { token: preview.token })).refreshConfirmed, true);
  const renamed = await current();
  assert.equal(renamed.id, id);
  assert.equal(renamed.slug, "turduscorrecta");
  assert.equal(renamed.germanName, "Waldamsel");
  assert.equal(renamed.safeName, "Amsel");
  assert.equal(renamed.assets.portrait.sha256, sha256);
  assert.deepEqual(store.getObject(a.token, "species", id).data.editorial.websiteUrl, data.editorial.websiteUrl);
  await remote.close(); remote = null;
  await postJson("/api/shared-project/refresh", {}, 503);
  const offline = await postJson(`${base}/offline/preview`, context(renamed));
  assert.equal(offline.files.find(file => file.slot === slot).localAvailable, true);
  const beforeOfflineRead = projectRequests;
  const status = await postJson(`${base}/enrichment/status`, { sourceScope: renamed.sourceScope, editorModes: ["portrait-file"] });
  assert.deepEqual(status.offlineImages, { map: false, portrait: true });
  const response = await fetch(cacheUrl(renamed));
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal(projectRequests, beforeOfflineRead);
});

test("Explorer prüft, speichert und gleicht einen Artvorschlag getrennt ab", { timeout: 15000 }, async t => {
  const project = createProjectFixture(); let http, server, sourceRequests = 0;
  const opened = Promise.withResolvers(), stopped = Promise.withResolvers(); let holdSource = true;
  t.after(async () => { await server?.close(); await http?.close(); project.cleanup(); });
  const { store, a } = await project.initialized();
  const id = "turdusmerula", record = { type: "fn-species-record", schemaVersion: 1, id,
    input: { german: "Amsel", english: "Blackbird", genus: "Turdus", species: "merula", size: "24 cm", weight: "100 g", life_expectancy: "3 Jahre" },
    generated: null, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: "Amsel", files: {}, overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  const original = store.createObject(a.token, { kind: "species", id, data: record });
  store.approveObject(a.token, "species", id, { expectedRevision: original.revision });
  http = createSharedProjectHttp({ store });
  const { url } = await http.listen(), jpeg = createTestJpeg(1600, 1200);
  const f = await setup(t, { sharedProjectOptions: { filename: join(project.root, "enrichment-client.sqlite"), localStorageConfirmed: true,
    allowLoopbackHttp: true, credentialStore: createMemoryCredentialStore(), speciesEnrichmentProviders: () => ({
      iucnToken: "private-test-iucn", xenoToken: "private-test-xeno", sleep: async () => {},
      fetch: async (address, { signal } = {}) => {
        sourceRequests++;
        if (holdSource) {
          holdSource = false;
          opened.resolve();
          return new Promise((_resolve, reject) => signal.addEventListener("abort", () => {
            stopped.resolve(); reject(signal.reason);
          }, { once: true }));
        }
        const { pathname, hostname } = new URL(address);
        if (pathname === "/api/v4/taxa/scientific_name") return Response.json({ taxon: { scientific_name: "Turdus merula",
          kingdom_name: "ANIMALIA", phylum_name: "CHORDATA", class_name: "AVES", order_name: "PASSERIFORMES", family_name: "TURDIDAE",
          genus_name: "Turdus", species_name: "merula" }, assessments: [{ assessment_id: 123, red_list_category_code: "LC", year_published: 2026,
          scopes: [{ description: { en: "Global" } }] }] });
        if (pathname === "/api/v4/assessment/123") return Response.json({ population_trend: { description: { en: "Stable" } }, red_list_category: { code: "LC" } });
        if (pathname.endsWith("/distribution_map/jpg")) return new Response(jpeg, { headers: { "content-type": "image/jpeg" } });
        if (hostname === "xeno-canto.org") return Response.json({ recordings: [], numPages: 1 });
        if (hostname === "commons.wikimedia.org") return Response.json({ query: { pages: {} } });
        if (hostname === "api.inaturalist.org") return Response.json({ results: [] });
        assert.fail(`Unexpected fixture host: ${hostname}${pathname}`);
      },
    }) } });
  server = f.server;
  const inputBefore = await readFile(join(f.repoRoot, "species_list.json"));
  const connected = await f.post("/api/shared-project/connect", { baseUrl: url, username: a.user.username, password: project.password });
  assert.equal(connected.status, 200); await connected.json();
  const workspace = await (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json(), [shown] = workspace.species;
  const path = `/api/shared-project/species/${id}/enrichment`;
  const request = async (action, data = {}, expectedStatus = 200) => {
    const response = await f.post(`${path}/${action}`, { sourceScope: shown.sourceScope, ...data }), value = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(value)); return value;
  };
  assert.equal((await request("status")).candidate, null);
  assert.equal(sourceRequests, 0);
  const controller = new AbortController();
  const cancelled = f.post(`${path}/prepare`, { sourceScope: shown.sourceScope, expectedRevision: shown.revision,
    expectedEditRevision: shown.editRevision, mode: "missing" }, controller.signal);
  const rejected = assert.rejects(cancelled, { name: "AbortError" });
  await opened.promise; controller.abort(); await rejected; await stopped.promise;
  let status;
  for (let attempt = 0; attempt < 50; attempt++) {
    status = await request("status");
    if (!status.busy) break;
    await delay(20);
  }
  assert.equal(status.busy, false); assert.equal(status.candidate, null);
  const dataCandidate = await request("prepare", { expectedRevision: shown.revision, expectedEditRevision: shown.editRevision, mode: "data-only" });
  assert.equal(dataCandidate.complete, true);
  assert.match(dataCandidate.candidateId, /^[a-f0-9]{64}$/);
  assert.ok(dataCandidate.changes.some(entry => entry.field === "generated.Family"));
  assert.ok(dataCandidate.changes.every(entry => !entry.field.startsWith("assets.")));
  assert.equal(sourceRequests, 3, "Nach dem getrennten Fachdatenlauf wurden nur die zwei IUCN-Fachdatenendpunkte gelesen");
  const dataQueued = await request("stage", { candidateId: dataCandidate.candidateId, targetDataHash: dataCandidate.targetDataHash });
  assert.equal((await request("sync", { changeId: dataQueued.changeId })).confirmedFiles, 0);
  const [facts] = (await (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json()).species;
  const candidate = await request("prepare", { expectedRevision: facts.revision, expectedEditRevision: facts.editRevision, mode: "manual-maps" });
  assert.equal(candidate.complete, true);
  assert.match(candidate.candidateId, /^[a-f0-9]{64}$/);
  assert.ok(candidate.changes.some(entry => entry.field === "assets.files.map.jpg"));
  assert.ok(candidate.changes.every(entry => !entry.field.startsWith("generated.") && !entry.field.startsWith("assets.credits.")));
  assert.doesNotMatch(JSON.stringify(candidate), /private-test-|sourceResult|\bmedia\b|sha256|repoRoot/);
  assert.equal(store.getObject(a.token, "species", id).revision, facts.revision);
  assert.equal((await request("status")).candidate.candidateId, candidate.candidateId);
  const previewUrl = `${f.baseUrl}${path}/${candidate.candidateId}/file/map.jpg?scope=${shown.sourceScope}`;
  const preview = await fetch(previewUrl);
  assert.equal(preview.status, 200); assert.equal(preview.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), jpeg);
  const partial = await fetch(previewUrl, { headers: { Range: "bytes=0-15" } });
  assert.equal(partial.status, 206); assert.deepEqual(Buffer.from(await partial.arrayBuffer()), jpeg.subarray(0, 16));
  const foreign = await fetch(previewUrl, { headers: { Origin: "https://foreign.invalid" } });
  assert.equal(foreign.status, 403); await foreign.text();
  await request("stage", { candidateId: candidate.candidateId, targetDataHash: "f".repeat(64) }, 409);
  const queued = await request("stage", { candidateId: candidate.candidateId, targetDataHash: candidate.targetDataHash });
  assert.equal(queued.state, "queued");
  assert.equal(store.getObject(a.token, "species", id).revision, facts.revision);
  assert.equal((await request("status")).pending.changeId, queued.changeId);
  const result = await request("sync", { changeId: queued.changeId });
  assert.equal(result.confirmedFiles, 1);
  const draft = store.getObject(a.token, "species", id);
  assert.equal(draft.revision, result.currentRevision); assert.equal(draft.approvedRevision, original.revision);
  assert.equal((await request("status")).pending, null);
  const [current] = (await (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json()).species;
  assert.equal(current.assets.map.projectFileBound, true);
  assert.equal(current.assets.map.url, "");
  assert.equal(current.assets.map.availableOnline, false);
  const fileUrl = ({ sourceScope, revision, editRevision }) => `${f.baseUrl}/api/shared-project/species/${id}/normal-content/map.jpg?${new URLSearchParams({ scope: sourceScope, revision, stamp: editRevision })}`;
  const loaded = await fetch(fileUrl(current));
  assert.equal(loaded.status, 200); assert.equal(loaded.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await loaded.arrayBuffer()), jpeg);
  const stale = await fetch(fileUrl(shown)); assert.equal(stale.status, 409); await stale.text();
  const foreignFile = await fetch(fileUrl(current), { headers: { Origin: "https://foreign.invalid" } });
  assert.equal(foreignFile.status, 403); await foreignFile.text();
  assert.deepEqual(await readFile(join(f.repoRoot, "species_list.json")), inputBefore);
});

test("gemeinsame Karte, Porträt und Tierstimme werden geprüft und als Entwurf übertragen", { timeout: 20000 }, async (t) => {
  const project = createProjectFixture(); let http, server, manualSupport = 0;
  let portraitSupport = false;
  t.after(async () => { await server?.close(); await http?.close(); project.cleanup(); });
  const { store, a, b } = await project.initialized(), id = "turdusmerula";
  const record = { type: "fn-species-record", schemaVersion: 1, id,
    input: { german: "Amsel", english: "Blackbird", genus: "Turdus", species: "merula", size: "24 cm", weight: "100 g", life_expectancy: "3 Jahre" },
    generated: null, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: "Amsel", files: {}, overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  const initial = store.createObject(a.token, { kind: "species", id, data: record });
  store.approveObject(a.token, "species", id, { expectedRevision: initial.revision });
  http = createSharedProjectHttp({ store });
  const { url } = await http.listen();
  const f = await setup(t, { sharedProjectOptions: { filename: join(project.root, "manual-client.sqlite"), localStorageConfirmed: true,
    allowLoopbackHttp: true, credentialStore: createMemoryCredentialStore(), speciesEnrichmentProviders: () => ({ fetch: globalThis.fetch }),
    fetchImpl: async (address, options) => {
      const response = await fetch(address, options);
      if (!String(address).endsWith("/capabilities") || !response.ok) return response;
      const value = await response.json();
      if (manualSupport !== 2) delete value.manualSpeciesMedia;
      if (manualSupport === 1) value.manualSpeciesMedia = 1;
      if (!portraitSupport) delete value.speciesPortraitPromptMetadata;
      return Response.json(value);
    },
  } });
  server = f.server;
  const connect = await f.post("/api/shared-project/connect", { baseUrl: url, username: a.user.username, password: project.password });
  assert.equal(connect.status, 200); await connect.json();
  const inputBefore = await readFile(join(f.repoRoot, "species_list.json")), jpeg = createTestJpeg(1600, 1200);
  const mp3 = spawnSync(resolveFfmpegPath(), ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=44100",
    "-t", "0.4", "-f", "mp3", "pipe:1"], { windowsHide: true });
  assert.equal(mp3.status, 0, mp3.stderr?.toString());
  const path = `/api/shared-project/species/${id}/enrichment`;
  const workspace = async () => (await (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json()).species[0];
  async function request(action, shown, input = {}, expected = 200) {
    const response = await f.post(`${path}/${action}`, { sourceScope: shown.sourceScope, ...input });
    const result = await response.json(); assert.equal(response.status, expected, JSON.stringify(result)); return result;
  }
  for (const [slot, mode] of [["map.jpg", "map-file"], ["portrait.webp", "portrait-file"], ["sound.mp3", "sound-file"]]) {
    const sound = slot === "sound.mp3", prepare = sound ? "prepare-manual-sound" : "prepare-manual", fileKey = sound ? "audioBase64" : "imageBase64";
    const shown = await workspace(), status = await request("status", shown);
    assert.ok(status.modes.includes(mode));
    const portrait = slot === "portrait.webp";
    const portraitInput = { additionalInstructions: "Privater Porträthinweis für die synthetische Probe", portraitOptions: { gender: "female" } };
    const soundCredits = { recordist: "Testaufnehmende Person", url: "https://example.org/audio/aufnahme", license: "https://creativecommons.org/licenses/by/4.0/" };
    const revision = { expectedRevision: shown.revision, expectedEditRevision: shown.editRevision };
    const reviewInput = { slot, source: slot === "map.jpg" ? "" : "Synthetisches Prüfmaterial", reason: "Manuelle Auswahl geprüft", careMode: "manual", originalName: sound ? "auswahl.mp3" : "auswahl.jpg",
      ...revision, [fileKey]: (sound ? mp3.stdout : jpeg).toString("base64"), ...(sound ? { soundCredits } : {}), ...(portrait ? portraitInput : {}) };
    const prompt = portrait ? await request("portrait-prompt", shown, { ...revision, ...portraitInput }) : null;
    await request(prepare, shown, { ...reviewInput, [fileKey]: "anVuaw==" }, 400);
    await request(prepare, shown, { ...reviewInput, expectedRevision: "stale" }, 409);
    if (slot === "map.jpg") {
      await request(prepare, shown, { ...reviewInput, careMode: "iucn-browser" }, 400);
      await request(prepare, shown, { ...reviewInput, originalName: "", [fileKey]: "" }, 400);
    } else if (portrait) await request(prepare, shown, { ...reviewInput, portraitOptions: { crop: "detail" } }, 400);
    const candidate = await request(prepare, shown, reviewInput);
    assert.equal(candidate.mode, "manual-media"); assert.equal(candidate.complete, true);
    assert.ok(!JSON.stringify(candidate).includes(portraitInput.additionalInstructions));
    assert.equal((await request("status", shown)).candidate.candidateId, candidate.candidateId);
    const preview = await fetch(`${f.baseUrl}${path}/${candidate.candidateId}/file/${slot}?scope=${shown.sourceScope}`);
    assert.equal(preview.status, 200);
    const bytes = Buffer.from(await preview.arrayBuffer());
    let spectrum;
    if (slot === "map.jpg") assert.deepEqual(bytes, jpeg);
    else if (sound) {
      assert.deepEqual(bytes, mp3.stdout);
      const shownSpectrum = await fetch(`${f.baseUrl}${path}/${candidate.candidateId}/file/spectrogram.webp?scope=${shown.sourceScope}`);
      assert.equal(shownSpectrum.status, 200);
      spectrum = Buffer.from(await shownSpectrum.arrayBuffer());
      assert.equal(inspectWebp(spectrum).valid, true);
    }
    else { const info = inspectWebp(bytes); assert.equal(info.width, 1280); assert.equal(info.height, 1600); }
    const selection = { candidateId: candidate.candidateId, targetDataHash: candidate.targetDataHash };
    const requiredCapability = sound ? 2 : 1;
    if (manualSupport < requiredCapability) {
      const blocked = await request("stage", shown, selection, 409);
      assert.equal(blocked.code, "species_manual_media_server_required");
      assert.equal((await request("status", shown)).candidate.candidateId, candidate.candidateId);
      manualSupport = requiredCapability;
    }
    if (portrait) {
      const blocked = await request("stage", shown, selection, 409);
      assert.equal(blocked.code, "species_portrait_metadata_server_required");
      assert.equal((await request("status", shown)).candidate.candidateId, candidate.candidateId);
      assert.equal(store.getObject(a.token, "species", id).revision, shown.revision);
      portraitSupport = true;
    }
    const staged = await request("stage", shown, selection);
    assert.equal(store.getObject(b.token, "species", id).revision, shown.revision);
    const receipt = await request("sync", shown, { changeId: staged.changeId });
    assert.equal(receipt.confirmedFiles, sound ? 2 : 1);
    const other = store.getObject(b.token, "species", id);
    assert.equal(other.revision, receipt.currentRevision);
    assert.equal(other.approvedRevision, initial.revision);
    assert.deepEqual(other.data.input, record.input);
    assert.equal(other.data.assets.files[slot].sha256, createHash("sha256").update(bytes).digest("hex"));
    if (slot === "map.jpg") {
      assert.equal(other.data.assets.overrides.map.source, "Manuell aus Datei importiert (keine Quellen-URL angegeben)");
      assert.deepEqual(other.data.assets.overrides.map.provenance, { provider: "unspecified", acquisition: "file", assurance: "unverified" });
    }
    if (portrait) {
      const metadata = other.data.assets.portraitMetadata;
      assert.equal(metadata.prompt, prompt.prompt);
      assert.equal(metadata.prompt_version, prompt.promptVersion);
      assert.equal(metadata.prompt_sha256, prompt.promptSha256);
      assert.equal(metadata.additional_instructions, portraitInput.additionalInstructions);
      assert.equal(metadata.portrait_options.gender, "female");
      assert.deepEqual([metadata.original_width, metadata.original_height, metadata.product_width, metadata.product_height], [1600, 1200, 1280, 1600]);
      assert.equal(metadata.sha256, other.data.assets.files[slot].sha256);
      assert.ok(!JSON.stringify(await workspace()).includes(portraitInput.additionalInstructions));
    }
    if (sound) {
      assert.equal(other.data.assets.files["spectrogram.webp"].sha256, createHash("sha256").update(spectrum).digest("hex"));
      assert.equal(other.data.assets.credits.license, soundCredits.license);
    }
  }
  assert.deepEqual(await readFile(join(f.repoRoot, "species_list.json")), inputBefore);
});

test("Der Explorer liest frühere Medien aus dem eingerichteten Archiv und bindet die Vorschau an dessen Nachweis", { timeout: 15000 }, async t => {
  const project = createProjectFixture();
  const { store, a } = await project.initialized(), id = "turdusmerula";
  const record = { type: "fn-species-record", schemaVersion: 1, id,
    input: { german: "Amsel", english: "Blackbird", genus: "Turdus", species: "merula", size: "24 cm", weight: "100 g", life_expectancy: "3 Jahre" },
    generated: null, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: "Amsel", files: {}, overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  const initial = store.createObject(a.token, { kind: "species", id, data: record });
  const remote = createSharedProjectHttp({ store }); let desktop;
  t.after(async () => { await desktop?.server.close(); await remote.close(); project.cleanup(); });
  const { url } = await remote.listen(), jpeg = createTestJpeg(1600, 1200);
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  let manifestFile, archiveRoot;
  desktop = await setup(t, { sharedProjectOptions: { filename: join(project.root, "media-archive-desktop.sqlite"), localStorageConfirmed: true,
    credentialStore: createMemoryCredentialStore(), allowLoopbackHttp: true }, async prepareFixture(repoRoot) {
      archiveRoot = join(repoRoot, "verified-archive");
      const relative = "asset-backups/Amsel/map", directory = join(archiveRoot, relative);
      await mkdir(directory, { recursive: true });
      const packageManifest = Buffer.from(JSON.stringify({ version: 1, assetType: "map", safeName: "Amsel", germanName: "Amsel",
        createdAt: "2026-11-28T15:00:00.000Z", sha256: digest(jpeg), override: { manual: true, reason: "Archiv" } }));
      const files = [];
      for (const [name, bytes] of [["backup.json", packageManifest], ["map.jpg", jpeg]]) {
        await writeFile(join(directory, name), bytes);
        files.push({ path: `${relative}/${name}`, bytes: bytes.length, sha256: digest(bytes) });
      }
      manifestFile = join(archiveRoot, "archiv-manifest.json");
      const manifest = JSON.stringify({ schemaVersion: 1, kind: "Arten-Explorer local editorial archive copy", files });
      await writeFile(manifestFile, manifest);
      const { german, genus, species } = record.input;
      const identity = JSON.stringify({ schemaVersion: 1, archiveManifestSha256: digest(manifest), species: [{ id, assetName: "Amsel", german, genus, species }] });
      await writeFile(join(archiveRoot, "art-identitaeten.json"), identity);
      await mkdir(join(repoRoot, "species-explorer"), { recursive: true });
      await writeFile(join(repoRoot, "species-explorer", "local-settings.json"), JSON.stringify({ localMediaArchiveRoot: archiveRoot,
        localMediaArchiveIdentitySha256: digest(identity) }));
    } });
  for (const name of ["species_list.json", "speciesData.json"]) {
    await rename(join(desktop.repoRoot, name), join(desktop.repoRoot, `${name}.outside-active-checkout`));
  }
  const post = async (route, data, status = 200) => {
    const response = await desktop.post(route, data), value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    assert.equal(JSON.stringify(value).includes("verified-archive"), false);
    return value;
  };
  await post("/api/shared-project/connect", { baseUrl: url, username: a.user.username, password: project.password });
  const publicSettings = await (await fetch(`${desktop.baseUrl}/api/settings`)).json();
  assert.equal(Object.hasOwn(publicSettings, "localMediaArchiveRoot"), false);
  assert.equal(Object.hasOwn(publicSettings, "localMediaArchiveIdentitySha256"), false);
  const { species: [shown] } = await (await fetch(`${desktop.baseUrl}/api/shared-project/species/workspace`)).json();
  const sourceScope = shown.sourceScope, base = `/api/shared-project/species/${id}/enrichment`;
  const proposal = await post(`${base}/prepare-local`, { sourceScope, expectedRevision: shown.revision,
    expectedEditRevision: shown.editRevision, archiveGroup: "map" });
  assert.ok((await post(`${base}/status`, { sourceScope })).modes.includes("local-archive-map"));
  assert.equal(proposal.mode, "local-archive-map");
  assert.ok(proposal.candidateId);
  const preview = await fetch(`${desktop.baseUrl}${base}/${proposal.candidateId}/file/map.jpg?scope=${sourceScope}`);
  assert.equal(preview.status, 200);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), jpeg);
  await rename(manifestFile, `${manifestFile}.unavailable`);
  assert.equal((await post(`${base}/stage`, { sourceScope, candidateId: proposal.candidateId, targetDataHash: proposal.targetDataHash }, 409)).code,
    "local_media_archive_unverified");
  assert.equal(store.getObject(a.token, "species", id).revision, initial.revision);
});

test("Offline vorbereitete gemeinsame Karte bleibt nach Wiederöffnung erhalten und braucht die frische Online-Fassung", { timeout: 15000 }, async t => {
  const project = createProjectFixture(); let remote, desktop, offline = false, remoteCalls = 0;
  t.after(async () => { await desktop?.server.close(); await remote?.close(); project.cleanup(); });
  const { store, a, b } = await project.initialized(), id = "turdusmerula";
  const record = { type: "fn-species-record", schemaVersion: 1, id,
    input: { german: "Amsel", english: "Blackbird", genus: "Turdus", species: "merula", size: "24 cm", weight: "100 g", life_expectancy: "3 Jahre" },
    generated: null, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: "Amsel", files: {}, overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  const initial = store.createObject(a.token, { kind: "species", id, data: record });
  remote = createSharedProjectHttp({ store });
  const { url } = await remote.listen(), jpeg = createTestJpeg(1600, 1200);
  const options = { sharedProjectOptions: { filename: join(project.root, "offline-manual.sqlite"), localStorageConfirmed: true,
    credentialStore: createMemoryCredentialStore(), allowLoopbackHttp: true, async fetchImpl(address, request) {
      remoteCalls++;
      if (offline) throw new Error("Offline-Prüffall");
      return fetch(address, request);
    } } };
  const base = `/api/shared-project/species/${id}/enrichment`;
  const request = async (route, data, status = 200) => {
    const response = await desktop.post(route, data), value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  };
  const workspace = () => fetch(`${desktop.baseUrl}/api/shared-project/species/workspace`).then(response => response.json());
  const shown = async () => (await workspace()).species[0];
  const fields = species => ({ sourceScope: species.sourceScope, expectedRevision: species.revision, expectedEditRevision: species.editRevision,
    slot: "map.jpg", source: "", reason: "Manuell ausgewählte Karte", careMode: "manual", originalName: "karte.jpg", imageBase64: jpeg.toString("base64") });
  const preview = async (candidate, scope, slot = "map.jpg", expected = jpeg) => {
    const response = await fetch(`${desktop.baseUrl}${base}/${candidate.candidateId}/file/${slot}?scope=${scope}`);
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (expected) assert.deepEqual(bytes, expected);
    return bytes;
  };
  desktop = await setup(t, options);
  await request("/api/shared-project/connect", { baseUrl: url, username: a.user.username, password: project.password });
  const onlineArt = await shown();
  const promptInput = { sourceScope: onlineArt.sourceScope, expectedRevision: onlineArt.revision, expectedEditRevision: onlineArt.editRevision,
    additionalInstructions: "Synthetischer Hinweis für die Offlineprobe", portraitOptions: { gender: "female" } };
  const onlinePrompt = await request(`${base}/portrait-prompt`, promptInput);
  offline = true;
  await request("/api/shared-project/refresh", {}, 503);
  const original = await shown(), beforeOffline = remoteCalls;
  assert.equal((await workspace()).workspace.connection, "offline");
  assert.deepEqual(await request(`${base}/portrait-prompt`, promptInput), onlinePrompt);
  assert.equal((await request(`${base}/portrait-prompt`, { ...promptInput, expectedEditRevision: "stale" }, 409)).code,
    "species_enrichment_changed");
  assert.equal((await request(`${base}/portrait-prompt`, { ...promptInput, sourceScope: "a".repeat(64) }, 409)).code,
    "species_enrichment_changed");
  assert.equal(remoteCalls, beforeOffline, "the local prompt and its binding checks do not contact the project server");
  await request(`${base}/prepare-manual`, { ...fields(original), expectedEditRevision: "stale" }, 409);
  await request(`${base}/prepare-manual`, { ...fields(original), originalName: "", source: "https://maps.example/karte.jpg", imageBase64: "" }, 409);
  const candidate = await request(`${base}/prepare-manual`, fields(original));
  assert.equal(candidate.savedOffline, true);
  const portrait = await request(`${base}/prepare-manual`, { ...fields(original), slot: "portrait.webp", source: "Eigene Illustration" });
  assert.equal(portrait.savedOffline, true);
  const portraitBytes = await preview(portrait, original.sourceScope, "portrait.webp", null);
  assert.equal(inspectWebp(portraitBytes).valid, true);
  const selection = { sourceScope: original.sourceScope, candidateId: candidate.candidateId, targetDataHash: candidate.targetDataHash };
  await request(`${base}/stage`, selection, 409);
  assert.equal(remoteCalls, beforeOffline);
  assert.equal(store.getObject(a.token, "species", id).revision, initial.revision);
  await desktop.server.close(); desktop = await setup(t, options);
  const saved = await request(`${base}/status`, { sourceScope: original.sourceScope, editorModes: ["map-file", "manual-maps"] });
  assert.equal(saved.candidate.candidateId, candidate.candidateId);
  assert.equal(saved.candidate.manualAssetSlot, "map.jpg");
  assert.equal(saved.pending, null);
  await preview(saved.candidate, original.sourceScope);
  const savedPortrait = await request(`${base}/status`, { sourceScope: original.sourceScope, editorModes: ["portrait-file", "data-only"] });
  assert.equal(savedPortrait.candidate.candidateId, portrait.candidateId);
  assert.equal(savedPortrait.candidate.manualAssetSlot, "portrait.webp");
  assert.deepEqual(await request(`${base}/portrait-prompt`, promptInput), onlinePrompt);
  await preview(savedPortrait.candidate, original.sourceScope, "portrait.webp", portraitBytes);
  assert.equal(remoteCalls, beforeOffline);

  offline = false;
  await request("/api/shared-project/refresh", {});
  const newer = structuredClone(record);
  newer.input.weight = "115 g";
  const other = store.submitChange(b.token, { changeId: "fixture-across-offline", kind: "species", id, baseRevision: initial.revision, data: newer });
  assert.equal(other.status, "applied");
  const denied = await request(`${base}/stage`, selection, 409);
  assert.equal(denied.code, "species_enrichment_candidate_changed");
  assert.match(denied.error, /gespeicherte Vorschlag bleibt/);
  await preview(saved.candidate, original.sourceScope);
  assert.equal(store.getObject(a.token, "species", id).data.assets.files["map.jpg"], undefined);

  await request("/api/shared-project/refresh", {});
  const current = await shown();
  const stale = await request(`${base}/status`, { sourceScope: current.sourceScope, editorModes: ["map-file"] });
  assert.equal(stale.candidate, null);
  assert.deepEqual(stale.staleManualFiles, [{ candidateId: candidate.candidateId, slot: "map.jpg" },
    { candidateId: portrait.candidateId, slot: "portrait.webp" }]);
  await preview(candidate, current.sourceScope);
  await preview(portrait, current.sourceScope, "portrait.webp", portraitBytes);
  const wrongSlot = await fetch(`${desktop.baseUrl}${base}/${candidate.candidateId}/file/portrait.webp?scope=${current.sourceScope}`);
  assert.equal(wrongSlot.status, 409); await wrongSlot.text();
  const reviewed = await request(`${base}/prepare-manual`, fields(current));
  const staged = await request(`${base}/stage`, { sourceScope: current.sourceScope, candidateId: reviewed.candidateId,
    targetDataHash: reviewed.targetDataHash });
  const result = await request(`${base}/sync`, { sourceScope: current.sourceScope, changeId: staged.changeId });
  assert.equal(result.confirmedFiles, 1);
  const remoteData = store.getObject(a.token, "species", id).data;
  assert.equal(remoteData.input.weight, "115 g");
  assert.equal(remoteData.assets.files["map.jpg"].sha256, createHash("sha256").update(jpeg).digest("hex"));
});

test("gemeinsamer Kartenlink prüft das JPEG und ersetzt die Karte erst nach Vorschau und Abgleich", { timeout: 15000 }, async (t) => {
  const project = createProjectFixture();
  let remote, desktop, linkSupported = false;
  t.after(async () => { await desktop?.close(); await remote?.close(); project.cleanup(); });
  const { store, a, b } = await project.initialized(), id = "turdusmerula";
  const original = store.createObject(a.token, { kind: "species", id, data: { type: "fn-species-record", schemaVersion: 1, id,
    input: { german: "Amsel", genus: "Turdus", species: "merula" }, generated: null, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: "Amsel", files: {}, overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null },
  } });
  store.approveObject(a.token, "species", id, { expectedRevision: original.revision });
  remote = createSharedProjectHttp({ store });
  const { url } = await remote.listen(), jpeg = createTestJpeg(1600, 1200), attempted = [];
  const f = await setup(t, { sharedProjectOptions: {
    filename: join(project.root, "map-link-client.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true,
    credentialStore: createMemoryCredentialStore(),
    fetchImpl: async (address, options) => {
      const response = await fetch(address, options);
      if (linkSupported || !String(address).endsWith("/capabilities") || !response.ok) return response;
      const value = await response.json(); delete value.speciesMapLink; return Response.json(value);
    },
    speciesEnrichmentProviders: () => ({ mapLink: {
      validateUrl: address => assertPublicHttpUrl(address, { lookup: async () => [{ address: "8.8.8.8", family: 4 }] }),
      async fetchImpl(address, request) {
        attempted.push(address.href);
        assert.equal(request.redirect, "manual");
        assert.equal(request.headers.Authorization, undefined);
        assert.equal(request.headers.Cookie, undefined);
        assert.equal(request.headers["User-Agent"], undefined);
        if (address.pathname === "/redirect.jpg") return new Response(null, { status: 302,
          headers: { Location: "http://127.0.0.1/local.jpg" } });
        if (address.hostname === "www.iucnredlist.org") return new Response(null, { status: 403 });
        if (address.pathname === "/truncated.jpg") return new Response(jpeg.subarray(0, 100), { headers: { "Content-Type": "image/jpeg" } });
        if (address.pathname === "/large.jpg") return new Response(null, { headers: { "Content-Length": String(21 * 1024 * 1024) } });
        if (address.pathname === "/go/map.jpg") return new Response(null, { status: 302, headers: { Location: "/served/map.jpg" } });
        assert.equal(address.href, "https://maps.example/served/map.jpg");
        return new Response(jpeg, { headers: { "Content-Type": "image/jpeg" } });
      },
    } }),
  } });
  desktop = f.server;
  const request = async (path, input, status = 200) => {
    const response = await f.post(path, input), result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  await request("/api/shared-project/connect", { baseUrl: url, username: a.user.username, password: project.password });
  const arts = (await (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json()).species;
  const shown = arts.find(art => art.id === id), base = `/api/shared-project/species/${id}/enrichment`;
  const sourceScope = shown.sourceScope, source = "https://maps.example/go/map.jpg", sourceOnly = { sourceScope };
  const values = { sourceScope, expectedRevision: shown.revision, expectedEditRevision: shown.editRevision, slot: "map.jpg",
    source, reason: "Eigene Kartenquelle geprüft", careMode: "manual", originalName: "", imageBase64: "" };
  await request(`${base}/prepare-manual`, { ...values, careMode: "iucn-browser" }, 400);
  await request(`${base}/prepare-manual`, { ...values, source: "http://127.0.0.1/map.jpg" }, 400);
  await request(`${base}/prepare-manual`, { ...values, source: "https://user:password@maps.example/map.jpg" }, 400);
  assert.deepEqual(attempted, []);
  const blockedRedirect = "https://maps.example/redirect.jpg";
  await request(`${base}/prepare-manual`, { ...values, source: blockedRedirect }, 400);
  assert.deepEqual(attempted, [blockedRedirect]);
  const restricted = "https://www.iucnredlist.org/api/v4/assessments/123/distribution_map/jpg";
  const denied = await request(`${base}/prepare-manual`, { ...values, source: restricted }, 400);
  assert.equal(denied.code, "iucn_browser_required");
  assert.match(denied.error, /HTTP 403.*im Browser herunterladen/);
  assert.deepEqual(attempted, [blockedRedirect, restricted]);
  for (const path of ["truncated.jpg", "large.jpg"]) {
    await request(`${base}/prepare-manual`, { ...values, source: `https://maps.example/${path}` }, 400);
  }
  assert.equal((await request(`${base}/status`, sourceOnly)).candidate, null);
  const candidate = await request(`${base}/prepare-manual`, values);
  assert.equal(candidate.mode, "manual-media");
  assert.ok(candidate.complete && candidate.candidateId);
  const preview = await fetch(`${f.baseUrl}${base}/${candidate.candidateId}/file/map.jpg?scope=${sourceScope}`);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), jpeg);
  const selection = { sourceScope, candidateId: candidate.candidateId, targetDataHash: candidate.targetDataHash };
  const unsupported = await request(`${base}/stage`, selection, 409);
  assert.equal(unsupported.code, "species_map_link_server_required");
  assert.equal((await request(`${base}/status`, sourceOnly)).candidate.candidateId, candidate.candidateId);
  assert.equal(store.getObject(a.token, "species", id).revision, original.revision);
  linkSupported = true;
  const staged = await request(`${base}/stage`, selection);
  assert.equal(store.getObject(a.token, "species", id).revision, original.revision);
  const receipt = await request(`${base}/sync`, { sourceScope, changeId: staged.changeId });
  assert.equal(receipt.confirmedFiles, 1);
  const synced = store.getObject(b.token, "species", id);
  assert.equal(synced.approvedRevision, original.revision);
  assert.equal(synced.revision, receipt.currentRevision);
  assert.equal(synced.data.assets.files["map.jpg"].sha256, createHash("sha256").update(jpeg).digest("hex"));
  assert.deepEqual(synced.data.assets.overrides.map.provenance, { provider: "unspecified", acquisition: "url", assurance: "unverified" });
  assert.equal(synced.data.assets.overrides.map.source, source);
  assert.equal(synced.data.assets.overrides.map.protectFromPipeline, true);
});

test("geprüfter neuer IUCN-Stand erhält die vorherige geschützte Originalkarte und ihren Schutz", { timeout: 15000 }, async (t) => {
  const project = createProjectFixture();
  let remote, desktop;
  t.after(async () => { await desktop?.close(); await remote?.close(); project.cleanup(); });
  const { store, a, b } = await project.initialized(), id = "turdusmerula", slot = "map.jpg";
  const oldMap = createTestJpeg(1600, 1200), newMap = createTestJpeg(1600, 1000);
  const original = store.createObject(a.token, { kind: "species", id, data: { type: "fn-species-record", schemaVersion: 1, id,
    input: { german: "Amsel", english: "Blackbird", genus: "Turdus", species: "merula" },
    generated: { URLSlug: id, "Wissenschaftlicher Name": "Turdus merula", "Deutscher Name": "Amsel",
      "Englischer Name": "Blackbird", "Assessment ID": 123, Genus: "Turdus", Species: "merula" },
    taxonomyOverride: null, assessmentBinding: 123,
    assets: { assetName: "Amsel", files: { [slot]: { id: "historical-map", mimeType: "image/jpeg", bytes: oldMap.length,
      sha256: createHash("sha256").update(oldMap).digest("hex") } },
    overrides: { map: { manual: true, source: "Eigene historische Karte", protectFromPipeline: true } }, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null },
  } });
  const originalBinding = normalMediaBinding(original.data, { projectId: a.projectId, slot });
  const expectedBinding = { projectId: a.projectId, userId: a.user.id, role: a.user.role };
  const stored = store.declareNormalMedia(a.token, { speciesId: id, slot, asset: originalBinding.asset,
    expectedRevision: original.revision, expectedBinding });
  await store.putNormalMedia(a.token, stored.contentId, oldMap, { expectedBinding, mimeType: originalBinding.asset.mimeType });
  remote = createSharedProjectHttp({ store });
  const { url } = await remote.listen(), attempted = [];
  const iucnSource = "https://www.iucnredlist.org/api/v4/assessments/123/distribution_map/jpg";
  const f = await setup(t, { sharedProjectOptions: {
    filename: join(project.root, "protected-map-client.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true,
    credentialStore: createMemoryCredentialStore(),
    speciesEnrichmentProviders: () => ({ iucnToken: "fixture-iucn", sleep: async () => {},
      async fetch(address) {
        attempted.push(String(address));
        assert.equal(String(address), iucnSource);
        return new Response(newMap, { headers: { "Content-Type": "image/jpeg" } });
      },
    }),
  } });
  desktop = f.server;
  const folder = join(f.repoRoot, "species-assets", "Amsel");
  await writeFile(join(folder, slot), newMap);
  const request = async (path, input, status = 200) => {
    const response = await f.post(path, input), result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  await request("/api/shared-project/connect", { baseUrl: url, username: a.user.username, password: project.password });
  const shown = (await (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json()).species.find(item => item.id === id);
  const sourceScope = shown.sourceScope, base = `/api/shared-project/species/${id}/enrichment`;
  const candidate = await request(`${base}/prepare`, { sourceScope, expectedRevision: shown.revision,
    expectedEditRevision: shown.editRevision, mode: "manual-maps" });
  assert.equal(candidate.mode, "manual-maps");
  assert.ok(candidate.complete && candidate.candidateId, JSON.stringify(candidate));
  assert.deepEqual(attempted, [iucnSource]);
  assert.deepEqual(store.readNormalMedia(a.token, originalBinding.contentId).bytes, oldMap);
  assert.equal(store.getObject(a.token, "species", id).revision, original.revision);
  const queued = await request(`${base}/stage`, { sourceScope, candidateId: candidate.candidateId, targetDataHash: candidate.targetDataHash });
  assert.deepEqual(store.readNormalMedia(a.token, originalBinding.contentId).bytes, oldMap);
  assert.equal(store.getObject(a.token, "species", id).revision, original.revision);
  const synced = await request(`${base}/sync`, { sourceScope, changeId: queued.changeId });
  assert.equal(synced.confirmedFiles, 1);
  const shared = store.getObject(b.token, "species", id);
  assert.equal(shared.data.assets.overrides.map.protectFromPipeline, true);
  assert.equal(shared.data.assets.overrides.map.provenance.acquisition, "pipeline");
  const newBinding = normalMediaBinding(shared.data, { projectId: a.projectId, slot });
  assert.deepEqual(store.readNormalMedia(a.token, newBinding.contentId).bytes, newMap);
  assert.deepEqual(store.readNormalMedia(a.token, originalBinding.contentId).bytes, oldMap);
});

test("abgelehnter gemeinsamer Tonvorschlag wird geräteübergreifend übersprungen", { timeout: 20000 }, async (t) => {
  const project = createProjectFixture();
  let remote, desktop;
  t.after(async () => { await desktop?.close(); await remote?.close(); project.cleanup(); });
  const { store, a, b } = await project.initialized(), id = "turdusmerula";
  const original = store.createObject(a.token, { kind: "species", id, data: { type: "fn-species-record", schemaVersion: 1, id,
    input: { german: "Amsel", english: "Blackbird", genus: "Turdus", species: "merula" },
    generated: null, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: "Amsel", files: {}, overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null },
  } });
  store.approveObject(a.token, "species", id, { expectedRevision: original.revision });
  const recording = (frequency) => {
    const probe = spawnSync(resolveFfmpegPath(), ["-hide_banner", "-loglevel", "error", "-f", "lavfi",
      "-i", `sine=frequency=${frequency}:sample_rate=44100`, "-t", "0.3", "-f", "mp3", "pipe:1"], { windowsHide: true });
    assert.equal(probe.status, 0, probe.stderr?.toString());
    return probe.stdout;
  };
  const audio = { 42: recording(880), 43: recording(1200) }, requests = [];
  remote = createSharedProjectHttp({ store });
  const { url } = await remote.listen();
  const f = await setup(t, { sharedProjectOptions: {
    filename: join(project.root, "sound-rejection-client.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true,
    credentialStore: createMemoryCredentialStore(),
    speciesEnrichmentProviders: () => ({ xenoToken: "fixture-xeno", sleep: async () => {},
      async fetch(address) {
        const source = new URL(address);
        if (source.hostname === "xeno-canto.org") return Response.json({ numPages: 1,
          recordings: ["42", "43"].map(id => ({ id, file: `https://audio.example/${id}.mp3`,
            lic: "https://creativecommons.org/licenses/by/4.0/", rec: `Test ${id}`, cnt: "Testland", loc: "Testort", q: "A" })) });
        assert.equal(source.hostname, "audio.example");
        const sound = source.pathname.match(/^\/(\d+)\.mp3$/)?.[1];
        requests.push(sound);
        assert.ok(audio[sound]);
        return new Response(audio[sound], { headers: { "Content-Type": "audio/mpeg" } });
      },
    }),
  } });
  desktop = f.server;
  const request = async (path, input, status = 200) => {
    const response = await f.post(path, input), result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const current = async () => (await (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json()).species.find(item => item.id === id);
  await request("/api/shared-project/connect", { baseUrl: url, username: a.user.username, password: project.password });
  const before = await current(), base = `/api/shared-project/species/${id}`;
  const sourceScope = before.sourceScope;
  const prepare = (shown) => request(`${base}/enrichment/prepare`, { sourceScope, expectedRevision: shown.revision, expectedEditRevision: shown.editRevision, mode: "nc-sounds" });
  const first = await prepare(before);
  assert.equal(first.rejectableSound, true);
  assert.deepEqual(requests, ["42"]);
  const proof = { sourceScope, expectedRevision: before.revision, type: "sound", action: "reject-proposed-source",
    candidateId: first.candidateId, targetDataHash: first.targetDataHash };
  const invalid = await request(`${base}/media-maintenance/preview`, { ...proof, targetDataHash: "f".repeat(64) }, 409);
  assert.equal(invalid.code, "species_sound_proposal_changed");
  const preview = await request(`${base}/media-maintenance/preview`, proof);
  assert.equal(store.getObject(a.token, "species", id).revision, original.revision);
  const rejected = await request(`${base}/media-maintenance/save`, { ...proof, confirmation: preview.confirmation });
  const shared = store.getObject(b.token, "species", id);
  assert.equal(shared.revision, rejected.revision);
  assert.equal(shared.approvedRevision, original.revision);
  assert.deepEqual(shared.data.assets.files, {});
  assert.deepEqual(shared.data.generated, original.data.generated);
  assert.equal(shared.data.assets.overrides.sound.rejectedSources[0].key, "xeno-canto:42");
  assert.equal((await request(`${base}/enrichment/status`, { sourceScope })).candidate, null);
  const after = await current(), next = await prepare(after);
  assert.equal(next.rejectableSound, true);
  assert.deepEqual(requests, ["42", "43"]);
  const player = await fetch(`${f.baseUrl}${base}/enrichment/${next.candidateId}/file/sound.mp3?scope=${sourceScope}`);
  assert.deepEqual(Buffer.from(await player.arrayBuffer()), audio[43]);
  assert.equal(store.getObject(a.token, "species", id).revision, rejected.revision);
});

test("echter Explorer-Grunddatenweg verwendet nur den gemeinsamen Cache und lässt lokale Artdateien bytegleich", async (t) => {
  const project = createProjectFixture(); let http, server;
  t.after(async () => { await server?.close(); await http?.close(); project.cleanup(); });
  const { store, a } = await project.initialized();
  const record = { type: "fn-species-record", schemaVersion: 1, id: "fixture-owl",
    input: { german: "Testkauz", english: "Synthetic owl", genus: "Strix", species: "fixture", size: "20 cm", weight: "400 g", life_expectancy: "10 Jahre", custom: "preserved" },
    generated: null, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: "Testkauz", files: {}, overrides: { map: { protectFromPipeline: true } }, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  store.createObject(a.token, { kind: "species", id: record.id, data: record });
  http = createSharedProjectHttp({ store }); const address = await http.listen();
  const filename = join(project.root, "explorer-personal.sqlite");
  const f = await setup(t, { sharedProjectOptions: { filename, localStorageConfirmed: true, allowLoopbackHttp: true, credentialStore: createMemoryCredentialStore() } });
  server = f.server;
  await writeFile(join(f.repoRoot, "species-assets-overrides.json"), JSON.stringify({ version: 1, assets: { Testkauz: { map: { protectFromPipeline: true } } } }), { flag: "wx" });
  const sourceFiles = ["species_list.json", "speciesData.json", "species-assets-overrides.json"];
  const original = await Promise.all(sourceFiles.map((file) => readFile(join(f.repoRoot, file))));
  let response = await f.post("/api/shared-project/connect", { baseUrl: address.url, username: a.user.username, password: project.password });
  assert.equal(response.status, 200); await response.json();
  response = await fetch(`${f.baseUrl}/api/shared-project/species/${record.id}`);
  assert.equal(response.status, 200); const shown = await response.json();
  response = await f.post(`/api/shared-project/species/${record.id}/preview`, { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision,
    values: { germanName: "Testkauz", englishName: "Synthetic owl", scientificName: "Strix fixture", size: "21 cm", weight: "400 g", lifeExpectancy: "10 Jahre" } });
  assert.equal(response.status, 200); const preview = await response.json();
  response = await f.post(`/api/shared-project/species/${record.id}/save`, { token: preview.token });
  assert.equal(response.status, 200); const saved = await response.json();
  assert.equal(saved.queued, true); assert.equal(saved.species.manual.size, "21 cm"); assert.equal(saved.externalPublication, "not-performed");
  assert.equal(store.getObject(a.token, "species", record.id).data.input.size, "20 cm", "save does not silently start synchronization");
  const approvalPath = `/api/shared-project/species/${record.id}/approval`;
  response = await f.post(`${approvalPath}/preview`, { sourceScope: saved.species.sourceScope,
    expectedEditRevision: saved.species.editRevision, expectedRevision: saved.species.revision });
  assert.equal(response.status, 409); await response.json();
  assert.equal(store.getObject(a.token, "species", record.id).approvedRevision, null, "approval never sends a pending draft");
  response = await f.post("/api/shared-project/sync"); assert.equal(response.status, 200); await response.json();
  const workspace = await (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json(), current = workspace.species[0];
  assert.equal(current.manual.size, "21 cm"); assert.equal(current.canApprove, true); assert.equal(current.approvedRevision, null);
  response = await fetch(`${f.baseUrl}${approvalPath}/preview`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(response.status, 403); await response.json();
  response = await f.post(`${approvalPath}/preview`, { sourceScope: current.sourceScope,
    expectedEditRevision: current.editRevision, expectedRevision: current.revision });
  assert.equal(response.status, 200); const release = await response.json();
  assert.equal(JSON.stringify(release).includes("custom"), false, "approval preview is curated, not the original input register");
  assert.equal(store.getObject(a.token, "species", record.id).approvedRevision, null, "preview cannot release a record");
  response = await f.post(`${approvalPath}/approve`, { token: release.token }); assert.equal(response.status, 200);
  const approved = await response.json(); assert.equal(approved.approvedRevision, current.revision);
  assert.equal(approved.reviewedRevision, current.revision); assert.equal(approved.serverConfirmed, true);
  assert.equal(approved.hasNewerLocalChanges, false); assert.equal(approved.internalOnly, true); assert.equal(approved.externalPublication, "not-performed");
  const final = (await (await fetch(`${f.baseUrl}/api/shared-project/species/workspace`)).json()).species[0];
  assert.equal(final.canApprove, false); assert.equal(final.approvedRevision, final.revision); assert.equal(final.approval, "approved");
  const readerName = "fixture-release-reader";
  await store.createUser(a.token, { username: readerName, displayName: "Synthetic reader", password: project.password, role: "reader" });
  const reader = await store.login({ username: readerName, password: project.password });
  const catalog = store.catalog(reader.token); assert.equal(catalog.species.length, 1);
  assert.equal(JSON.stringify(catalog).includes("preserved"), false, "private source fields are absent from the reader catalog");
  assert.equal(store.getObject(a.token, "species", record.id).data.input.custom, "preserved");
  response = await f.post(`${approvalPath}/approve`, { token: release.token }); assert.equal(response.status, 409); await response.json();
  assert.deepEqual(await Promise.all(sourceFiles.map((file) => readFile(join(f.repoRoot, file)))), original);
});

test("echter Explorer meldet die vollständige Importquelle und überschreibt ihren Umfang nicht mit dem öffentlichen Bündel", async (t) => {
  const project = createProjectFixture(); let remote, local;
  t.after(async () => { await local?.close(); await remote?.close(); project.cleanup(); });
  const { store, a } = await project.initialized(), assetsRoot = join(project.root, "assets");
  await mkdir(join(assetsRoot, "Testkauz"), { recursive: true });
  const sourceAdapter = createWorkingImportSource({ assetsRoot, readSources: async () => ({
    speciesList: [{ german: "Testkauz", genus: "Strix", species: "fixture" }],
    speciesData: [{ URLSlug: "fixture-owl", Genus: "Strix", Species: "fixture", "Wissenschaftlicher Name": "Strix fixture", "Deutscher Name": "Testkauz" }],
    catalog: { schemaVersion: 1, revision: "fixture", generatedAt: "2026-11-01T00:00:00.000Z", species: [{ id: "fixture-owl", scientificName: "Strix fixture", commonName: "Testkauz", taxonomy: [], sections: [], media: { sounds: [], gallery: [] } }] },
    assetOverrides: { version: 1, assets: {} }, taxonomyOverrides: { version: 1, species: {} }, assessmentBindings: {},
    bindings: [{ id: "fixture-owl", assetName: "Testkauz", generalSectionId: null, embeddedGeneralText: null }],
  }) });
  const f = await setup(t, { sharedProjectOptions: { filename: join(project.root, "client.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true },
    sharedProjectImportOptions: { filename: join(project.root, "initial-import.sqlite"), localStorageConfirmed: true, sourceAdapter } }); local = f.server;
  remote = createSharedProjectHttp({ store }); const address = await remote.listen();
  let response = await f.post("/api/shared-project/connect", { baseUrl: address.url, username: a.user.username, password: project.password }); assert.equal(response.status, 200); await response.json();
  response = await fetch(`${f.baseUrl}/api/shared-project/import`); const shown = await response.json();
  assert.equal(shown.source.kind, "working-records"); assert.equal(shown.source.sha256, undefined);
  response = await f.post("/api/shared-project/import/prepare"); assert.equal(response.status, 200);
  const plan = await response.json(); assert.equal(plan.source.kind, "working-records"); assert.equal(plan.counts.total, 1);
  assert.equal(store.listObjects(a.token).length, 0); assert.equal((await (await fetch(`${f.baseUrl}/api/species`)).json())[0].germanName, "Amsel");
});

test("echter Explorer bindet die Artkonfliktentscheidung an Sitzung und Vorschau und erhält lokale Originaldateien", async (t) => {
  const project = createProjectFixture(); let remote, local;
  t.after(async () => { await local?.close(); await remote?.close(); project.cleanup(); });
  const { store, a, b } = await project.initialized();
  const original = { type: "fn-species-record", schemaVersion: 1, id: "fixture-conflict",
    input: { german: "Testkauz", english: "Synthetic owl", genus: "Strix", species: "fixture", size: "20 cm", weight: "400 g", life_expectancy: "10 Jahre", privateOriginal: { keep: true } },
    generated: null, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: "Testkauz", files: {}, overrides: { map: { protectFromPipeline: true } }, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  const created = store.createObject(a.token, { kind: "species", id: original.id, data: original });
  remote = createSharedProjectHttp({ store }); const address = await remote.listen();
  const f = await setup(t, { sharedProjectOptions: { filename: join(project.root, "conflict-client.sqlite"), localStorageConfirmed: true,
    allowLoopbackHttp: true, credentialStore: createMemoryCredentialStore() } }); local = f.server;
  const sourceFiles = ["species_list.json", "speciesData.json"], sourceBytes = await Promise.all(sourceFiles.map((file) => readFile(join(f.repoRoot, file))));
  let response = await f.post("/api/shared-project/connect", { baseUrl: address.url, username: a.user.username, password: project.password });
  assert.equal(response.status, 200); await response.json();
  const objectPath = `/api/shared-project/objects/species/${original.id}`;
  const shown = await (await fetch(`${f.baseUrl}${objectPath}`)).json(), proposal = structuredClone(original); proposal.input.weight = "430 g";
  response = await f.post(objectPath, { expectedEditRevision: shown.editRevision, data: proposal }); assert.equal(response.status, 200); await response.json();
  const serverData = structuredClone(original); serverData.input.size = "21 cm";
  store.submitChange(b.token, { kind: "species", id: original.id, changeId: "fixture-conflict-remote", baseRevision: created.revision, data: serverData });
  response = await f.post("/api/shared-project/sync"); assert.equal(response.status, 200); await response.json();
  const list = await (await fetch(`${f.baseUrl}/api/shared-project/species/conflicts`)).json(); assert.equal(list.conflicts.length, 1);
  const path = `/api/shared-project/species/conflicts/${list.conflicts[0].id}`, review = await (await fetch(`${f.baseUrl}${path}`)).json();
  assert.equal(review.fields.find((field) => field.key === "weight").localVersions[0].value, "430 g");
  assert.equal(JSON.stringify(review).includes("privateOriginal"), false, "review does not expose the private full record");
  response = await fetch(`${f.baseUrl}${path}/preview`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(response.status, 403); await response.text();
  const { token: localToken } = await (await fetch(`${f.baseUrl}/api/session`)).json();
  response = await fetch(`${f.baseUrl}${path}/resolve`, { method: "POST", headers: { "content-type": "application/json", "x-species-explorer-session": localToken,
    origin: "https://foreign.example" }, body: "{}" }); assert.equal(response.status, 403); await response.text();
  response = await f.post(`${path}/preview`, { sourceScope: review.sourceScope, expectedReviewRevision: review.reviewRevision,
    choices: { size: { kind: "server" }, weight: { kind: "local", changeId: review.localVersions[0].changeId } } });
  assert.equal(response.status, 200); const preview = await response.json();
  assert.equal(store.getObject(a.token, "species", original.id).data.input.weight, "400 g", "preview never writes");
  response = await f.post(`${path}/resolve`, { token: preview.token }); assert.equal(response.status, 200);
  const result = await response.json(); assert.equal(result.serverConfirmed, true); assert.equal(result.externalPublication, "not-performed");
  const current = store.getObject(a.token, "species", original.id); const expected = structuredClone(original); expected.input.size = "21 cm"; expected.input.weight = "430 g";
  assert.deepEqual(current.data, expected); assert.equal(current.approvedRevision, null);
  response = await f.post(`${path}/resolve`, { token: preview.token }); assert.equal(response.status, 409); await response.text();
  assert.deepEqual(await Promise.all(sourceFiles.map((file) => readFile(join(f.repoRoot, file)))), sourceBytes);
});

test("zwei getrennte Explorer-Profile gleichen parallele und offline gespeicherte Artänderungen ohne stilles Überschreiben ab", async (t) => {
  const project = createProjectFixture();
  const { store, a, b } = await project.initialized();
  const remote = createSharedProjectHttp({ store }), desktops = [];
  t.after(async () => {
    await Promise.all(desktops.map(desktop => desktop.server.close()));
    await remote.close();
    project.cleanup();
  });
  const address = await remote.listen();
  const createSpecies = (id, german, english, genus, size, weight) => store.createObject(a.token, { kind: "species", id,
    data: { type: "fn-species-record", schemaVersion: 1, id,
      input: { german, english, genus, species: "fixture", size, weight, life_expectancy: "10 Jahre", custom: { preserve: true } },
      generated: null, taxonomyOverride: null, assessmentBinding: null,
      assets: { assetName: german, files: {}, overrides: {}, credits: null, portraitMetadata: null },
      editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } } });
  const owl = createSpecies("shared-owl", "Testkauz", "Test owl", "Strix", "20 cm", "400 g");
  const eagle = createSpecies("shared-eagle", "Testadler", "Test eagle", "Aquila", "70 cm", "3 kg");
  let offline = false;
  const profileA = { filename: join(project.root, "explorer-a.sqlite"), credentialStore: createMemoryCredentialStore(),
    localStorageConfirmed: true, allowLoopbackHttp: true,
    fetchImpl: (...args) => offline ? Promise.reject(new Error("Synthetische Netzunterbrechung")) : fetch(...args) };
  const profileB = { filename: join(project.root, "explorer-b.sqlite"), credentialStore: createMemoryCredentialStore(),
    localStorageConfirmed: true, allowLoopbackHttp: true };
  async function desktop(options) {
    const instance = await setup(t, { sharedProjectOptions: options });
    desktops.push(instance);
    return instance;
  }
  async function result(response, status = 200) {
    const received = await response;
    const value = await received.json();
    assert.equal(received.status, status, value.code || value.error);
    return value;
  }
  const base = "/api/shared-project";
  const get = (client, suffix = "", status) => result(fetch(client.baseUrl + base + suffix), status);
  const post = (client, suffix, input, status) => result(client.post(base + suffix, input), status);
  const connect = (client, account) => post(client, "/connect", { baseUrl: address.url, username: account.user.username, password: project.password });
  async function save(client, id, values) {
    const shown = await get(client, `/species/${id}`);
    const preview = await post(client, `/species/${id}/preview`, { sourceScope: shown.sourceScope, expectedEditRevision: shown.editRevision,
      values: { germanName: shown.germanName, englishName: shown.englishName, scientificName: shown.scientificName, ...shown.manual, ...values } });
    return post(client, `/species/${id}/save`, { token: preview.token });
  }
  const first = await desktop(profileA), second = await desktop(profileB);
  assert.equal((await connect(first, a)).status.user.id, a.user.id);
  assert.equal((await connect(second, b)).status.user.id, b.user.id);
  const initialA = await get(first, "/species/workspace"), initialB = await get(second, "/species/workspace");
  assert.notEqual(initialA.workspace.sourceScope, initialB.workspace.sourceScope);
  assert.deepEqual(initialA.species.map(item => item.id), initialB.species.map(item => item.id));

  offline = true;
  assert.equal((await post(first, "/refresh", {}, 503)).code, "offline");
  assert.equal((await get(first, "/species/workspace")).workspace.connection, "offline");
  await Promise.all([save(first, owl.id, { weight: "430 g" }), save(second, eagle.id, { size: "73 cm" })]);
  await post(second, "/sync");
  assert.equal(store.getObject(a.token, "species", owl.id).data.input.weight, "400 g");
  assert.equal(store.getObject(a.token, "species", eagle.id).data.input.size, "73 cm");
  await save(second, owl.id, { size: "21 cm" });
  await post(second, "/sync");
  assert.equal(store.getObject(a.token, "species", owl.id).data.input.size, "21 cm");

  await first.server.close();
  const reopened = await desktop(profileA);
  const cached = await get(reopened, `/species/${owl.id}`);
  assert.equal(cached.manual.weight, "430 g");
  assert.equal(cached.localPending, true);
  offline = false;
  await post(reopened, "/sync");
  const list = await get(reopened, "/species/conflicts");
  assert.equal(list.conflicts.length, 1);
  assert.equal(store.getObject(a.token, "species", owl.id).data.input.weight, "400 g");
  const conflict = `/species/conflicts/${list.conflicts[0].id}`;
  const review = await get(reopened, conflict);
  const weight = review.fields.find(item => item.key === "weight");
  assert.equal(weight.localVersions[0].value, "430 g");
  const decision = await post(reopened, `${conflict}/preview`, { sourceScope: review.sourceScope,
    expectedReviewRevision: review.reviewRevision,
    choices: { size: { kind: "server" }, weight: { kind: "local", changeId: weight.localVersions[0].changeId } } });
  assert.equal((await post(reopened, `${conflict}/resolve`, { token: decision.token })).serverConfirmed, true);
  await post(second, "/refresh");
  for (const client of [reopened, second]) {
    const state = await get(client, "/species/workspace");
    assert.equal(state.workspace.pending, 0);
    assert.equal(state.workspace.conflicts, 0);
    const found = state.species.find(item => item.id === owl.id);
    assert.equal(found.manual.size, "21 cm");
    assert.equal(found.manual.weight, "430 g");
    assert.equal(state.species.find(item => item.id === eagle.id).manual.size, "73 cm");
  }
  assert.deepEqual(store.getObject(a.token, "species", owl.id).data.input.custom, { preserve: true });
  assert.equal(store.getObject(a.token, "species", owl.id).approvedRevision, null);
});

test("fest gewählte lokale Arbeitsquelle bleibt bei angehaltenem Taxonomieauftrag vollständig prüfbar", async (t) => {
  const project = createProjectFixture(); let remote, local, catalog, workflowFile;
  const savedWorkflow = JSON.stringify({ schemaVersion: 1, updateRunId: "update-12345678-1234-4234-8234-1234567890ab",
    status: "failed", decision: "rebuild-master", automaticAttemptedCandidates: [],
    error: "Die vollständige FN-Katalogmenge muss einmalig registriert werden." });
  t.after(async () => { await local?.close(); await remote?.close(); project.cleanup(); });
  const { store, a } = await project.initialized();
  const f = await setup(t, { sharedProjectOptions: { filename: join(project.root, "client.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true },
    prepareFixture: async (repoRoot) => {
      const master = join(serverFixtureStoragePaths(repoRoot).taxonomyRoot, "master");
      await mkdir(master, { recursive: true });
      workflowFile = join(master, "update-workflow.json");
      await writeFile(workflowFile, savedWorkflow, { flag: "wx" });
    },
    websiteAltTextsService: { readLocalDraftStatus: async () => ({ known: true, drafts: 2, approved: 1, review: 3, text: "Unpublished caption" }),
      snapshot: async () => ({ transfer: { running: false } }), close: async () => {} },
    sharedProjectImportOptions: { filename: join(project.root, "initial-import.sqlite"), localStorageConfirmed: true, sourceKind: "working-records", readWorkingCatalog: async () => Buffer.from(JSON.stringify(catalog)) } }); local = f.server;
  const [record] = JSON.parse(await readFile(join(f.repoRoot, "speciesData.json"), "utf8"));
  catalog = { schemaVersion: 1, revision: "fixture", generatedAt: "2026-11-01T00:00:00.000Z", species: [buildSpeciesContent({ record }).data] };
  for (const [filename, value] of Object.entries({ "species-assets-overrides.json": { version: 1, assets: {} },
    "species-taxonomy-overrides.json": { version: 1, species: {} }, "lastSavedAssessmentId.json": { Amsel: 1 } })) {
    await writeFile(join(f.repoRoot, filename), JSON.stringify(value), { flag: "wx" });
  }
  assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: f.repoRoot }).status, 0);
  remote = createSharedProjectHttp({ store }); const address = await remote.listen();
  let response = await f.post("/api/shared-project/connect", { baseUrl: address.url, username: a.user.username, password: project.password }); assert.equal(response.status, 200); await response.json();
  response = await f.post("/api/shared-project/import/prepare"); assert.equal(response.status, 200);
  const plan = await response.json(); assert.equal(plan.source.kind, "working-records"); assert.equal(plan.counts.total, 1); assert.equal(plan.items[0].id, "turdusmerula");
  const editArchives = join(f.repoRoot, "species-explorer", "backups");
  const mediaArchives = join(f.repoRoot, "species-explorer", "asset-backups");
  await mkdir(editArchives, { recursive: true });
  response = await f.post("/api/shared-project/import/compare"); assert.equal(response.status, 200);
  const empty = await response.json();
  assert.deepEqual(empty.transitionWork.localEditArchives, { state: "checked", files: 0, unclassified: 0 });
  assert.deepEqual(empty.transitionWork.localMediaArchives, { state: "checked", folders: 0, unclassified: 0 });
  const exampleArchive = join(editArchives, "species_list-20261121T120000Z-Amsel-12345678.json");
  await writeFile(exampleArchive, "Private archive bytes, inventory must not read these.");
  await writeFile(join(editArchives, "unknown.old"), "Unclassified");
  await mkdir(join(mediaArchives, "Amsel", "sound"), { recursive: true });
  await writeFile(join(mediaArchives, "unknown.old"), "Unclassified");
  response = await f.post("/api/shared-project/import/compare"); assert.equal(response.status, 200);
  const compared = await response.json();
  assert.equal(compared.counts.localOnly, 1);
  assert.deepEqual(compared.transitionWork.creation, { state: "checked", open: 0 });
  assert.equal(compared.transitionWork.transfer.state, "checked");
  assert.equal(compared.transitionWork.transfer.pending, true);
  assert.deepEqual(compared.transitionWork.localCaptions, { state: "checked", drafts: 2, approved: 1, review: 3 });
  assert.deepEqual(compared.transitionWork.sharedCaptions, { state: "unknown" });
  assert.deepEqual(compared.transitionWork.artPages, { state: "unknown" });
  assert.deepEqual(compared.transitionWork.localEditArchives, { state: "checked", files: 1, unclassified: 1 });
  assert.deepEqual(compared.transitionWork.localMediaArchives, { state: "checked", folders: 1, unclassified: 1 });
  assert.doesNotMatch(JSON.stringify(compared), /Private archive|unknown\.old|12345678/);
  assert.equal(await readFile(exampleArchive, "utf8"), "Private archive bytes, inventory must not read these.");
  await rename(mediaArchives, join(f.repoRoot, "retained-test-media-archive"));
  await writeFile(mediaArchives, "Unexpected file where directory is expected.");
  response = await f.post("/api/shared-project/import/compare"); assert.equal(response.status, 200);
  const unreadable = await response.json();
  assert.deepEqual(unreadable.transitionWork.localEditArchives, { state: "checked", files: 1, unclassified: 1 });
  assert.deepEqual(unreadable.transitionWork.localMediaArchives, { state: "unknown" });
  assert.equal((await f.server.readLocalWorkState()).jobsActive, true);
  assert.equal(await readFile(workflowFile, "utf8"), savedWorkflow);
  assert.equal(store.listObjects(a.token).length, 0);
});

test("beschädigter persönlicher Cache bleibt erhalten und der vorhandene lokale Explorer startet weiter", async (t) => {
  const repoRoot = await createEditableFixture(), register = registerFixtureCleanup(t, repoRoot);
  const filename = join(repoRoot, "broken-cache.sqlite"), original = Buffer.from("synthetic damaged private cache");
  await writeFile(filename, original);
  const server = await createExplorerServer({ repoRoot, ...serverFixtureStoragePaths(repoRoot), port: 0,
    sharedProjectOptions: { filename, localStorageConfirmed: true },
    websitePagesService: { snapshot: async () => ({ pages: [] }) },
    websiteAltTextsService: { snapshot: async () => ({ transfer: { running: false } }), close: async () => {} } });
  register(server); const address = await server.listen(), baseUrl = `http://127.0.0.1:${address.port}`;
  const summary = await fetch(`${baseUrl}/api/summary`); assert.equal(summary.status, 200); await summary.json();
  const status = await (await fetch(`${baseUrl}/api/shared-project`)).json();
  assert.equal(status.available, false); assert.match(status.message, /Projektcache/);
  assert.equal((await server.readLocalWorkState()).known, false);
  await server.close();
  const preserved = join(repoRoot, "preserved-broken-cache.sqlite");
  await rename(filename, preserved);
  assert.deepEqual(await readFile(preserved), original);
});

test("Explorer schließt einen laufenden Sicherungsbesitzer vor persönlichem Cache und Tempablage", async (t) => {
  let finish, entered, receivedProvider, cacheClosed = false, bridgeClosed = false;
  const pending = new Promise((resolve) => { finish = resolve; }), started = new Promise((resolve) => { entered = resolve; });
  const provider = { prepare() { throw new Error("Keine echte NASsicherung im Integrationstest"); } };
  const f = await setup(t, { deviceBackupProvider: provider,
    sharedProjectService: { snapshot: async () => ({ busy: false, queuedChanges: 0, conflictCount: 0 }), close: async () => { cacheClosed = true; } },
    websiteAltSyncService: { close: async () => { assert.equal(cacheClosed, false); bridgeClosed = true; } },
    async backupServiceFactory(options) {
      receivedProvider = options.deviceBackupProvider;
      const service = await createBackupService(options);
      return { ...service, async close() { entered(); await pending; assert.equal(cacheClosed, false); assert.equal(bridgeClosed, false); await service.close(); } };
    } });
  assert.equal(receivedProvider, provider);
  const closing = f.server.close(); await started;
  assert.equal(cacheClosed, false);
  finish(); await closing; assert.equal(cacheClosed, true); assert.equal(bridgeClosed, true);
  await f.server.close();
});

test("vollständige persönliche Desktopverdrahtung startet ohne Anmeldung/Modelldownload und bindet echte leere Profilsnapshots", async (t) => {
  const repoRoot = await createEditableFixture(), register = registerFixtureCleanup(t, repoRoot), profileRoot = join(repoRoot, "personal-fixture");
  const device = await loadLocalDeviceProfile(profileRoot); let provider;
  const server = await createExplorerServer({ repoRoot, ...serverFixtureStoragePaths(repoRoot), port: 0,
    websitePagesService: { snapshot: async () => ({ pages: [] }) },
    websiteAltTextsService: createWebsiteAltTextsService({ repoRoot, dataRoot: join(repoRoot, "Daten") }),
    sharedProjectOptions: { filename: join(profileRoot, "project-cache.sqlite"), localStorageConfirmed: true, credentialStore: createMemoryCredentialStore() },
    sharedProjectImportOptions: { filename: join(profileRoot, "initial-import.sqlite"), localStorageConfirmed: true },
    websiteAltSyncOptions: { filename: join(profileRoot, "website-alt-sync.sqlite"), localStorageConfirmed: true },
    localAiOptions: { cacheRoot: join(profileRoot, "local-ai"), deviceId: device.id }, deviceBackupProfile: { profileRoot, deviceId: device.id },
    async backupServiceFactory(options) { provider = options.deviceBackupProvider; return createBackupService(options); } });
  register(server); const address = await server.listen(), origin = `http://127.0.0.1:${address.port}`;
  const state = await (await fetch(`${origin}/api/shared-project`)).json();
  assert.equal(state.status.connection, "disconnected"); assert.deepEqual(state.objects, []);
  const ai = await (await fetch(`${origin}/api/local-ai`)).json();
  assert.equal(ai.available, true); assert.equal(ai.installing, false); assert.equal(ai.worker.ownWorkerActive, false);
  const snapshot = await provider.prepare();
  try {
    assert.deepEqual(snapshot.summary.projectIds, []); assert.equal(snapshot.summary.pending, 0); assert.equal(snapshot.summary.fileCount, 4);
    const manifest = JSON.parse(await readFile(snapshot.manifestPath, "utf8"));
    assert.equal(manifest.files.some((entry) => entry.path.endsWith("/website-alt-sync.sqlite")), true);
    await snapshot.assertSourcesUnchanged();
  } finally { await snapshot.dispose(); }
  assert.equal((await server.readLocalWorkState()).known, true);
});

async function setupWebsiteAltProject(t, { afterChange } = {}) {
  const project = createProjectFixture(), { store, a, b } = await project.initialized(), http = createSharedProjectHttp({ store });
  let server;
  t.after(async () => { await server?.close(); await http.close(); project.cleanup(); });
  const { url } = await http.listen(), local = createWebsiteAltStore({ dataRoot: join(project.root, "alt-data") });
  const pageUrl = "https://www.fnwildlifetravel.de/reisen/2019-griechenland/athen", objectId = websiteAltObjectId(pageUrl);
  const checkedAt = "2026-11-03T14:00:00.000Z", src = "https://images.squarespace-cdn.com/content/v1/fixture/athen.jpg";
  const key = createHash("sha256").update(`${src}\ncontent\nimage`).digest("hex");
  await local.mergeScan({ pages: [{ url: pageUrl, title: "Athen", checkedAt, images: [{ key, src, previewSrc: src,
    context: "content", kind: "image", alt: "", caption: "", altPresent: true }] }], discoveredUrls: [pageUrl], completedAt: checkedAt, complete: true, errors: [] });
  const journalFile = join(project.root, "alt-bridge.sqlite");
  const f = await setup(t, { websiteAltTextsService: createWebsiteAltTextsService({ store: local }),
    sharedProjectOptions: { filename: join(project.root, "alt-client.sqlite"), localStorageConfirmed: true,
      allowLoopbackHttp: true, credentialStore: createMemoryCredentialStore(), fetchImpl: async (address, options) => {
        const response = await fetch(address, options);
        if (afterChange && response.ok && options.method === "POST" && address.endsWith("/changes")) afterChange({ store, a, objectId });
        return response;
      } },
    websiteAltSyncOptions: { filename: journalFile, localStorageConfirmed: true } });
  server = f.server;
  const connected = await f.post("/api/shared-project/connect", { baseUrl: url, username: b.user.username, password: project.password });
  assert.equal(connected.status, 200); await connected.json();
  const before = await local.exportPage({ pageUrl }), input = { pageUrl, expectedPageRevision: before.pageRevision, confirmed: true };
  async function post(action, body, status = 200) {
    const response = await f.post(`/api/website/alt-texts/shared/${action}`, body), result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result)); return result;
  }
  const read = async (action) => {
    const response = await fetch(`${f.baseUrl}/api/website/alt-texts/shared/${action}?${new URLSearchParams({ pageUrl })}`);
    assert.equal(response.status, 200); return response.json();
  };
  const saveText = async (text) => {
    const state = await local.snapshot();
    await local.draft({ revision: state.revision, pageUrl, imageKey: key, text, decorative: false });
    return local.exportPage({ pageUrl });
  };
  return { f, store, a, local, pageUrl, objectId, checkedAt, before, input, post, read, saveText, journalFile };
}

test("Explorer übernimmt Bildtexte erst nach Bestätigung der aktuellen gemeinsamen Version", async (t) => {
  const { store, a, local, pageUrl, objectId, checkedAt, before, input, post } = await setupWebsiteAltProject(t);
  const linked = await post("link", input), shown = await post("pull", input);
  assert.equal(shown.remote.revision, linked.remoteRevision);
  const next = structuredClone(shown.remote.data.page);
  Object.assign(next.images[0], { status: "draft", draftText: "Neuer gemeinsamer Bildtext", draftSavedAt: checkedAt });
  const changed = store.submitChange(a.token, { kind: "page", id: objectId, changeId: "another-editor-changed-picture-text",
    baseRevision: shown.remote.revision, data: encodeWebsiteAltPage(next) });
  assert.equal(changed.status, "applied");
  await post("import", { ...input, expectedRemoteRevision: shown.remote.revision }, 409);
  assert.deepEqual(await local.exportPage({ pageUrl }), before);
  const refreshed = await post("pull", input);
  assert.equal(refreshed.remote.revision, changed.object.revision);
  const applied = await post("import", { ...input, expectedRemoteRevision: refreshed.remote.revision });
  assert.equal(applied.imported, true); assert.equal(applied.publicCheckPerformed, false);
  assert.equal((await local.exportPage({ pageUrl })).page.images[0].draftText, "Neuer gemeinsamer Bildtext");
  assert.equal(store.getObject(a.token, "page", objectId).revision, changed.object.revision);
});

test("zentraler Projektabgleich quittiert vorgemerkte Bildtexte und erhält neuere lokale Texte und Konflikte", async (t) => {
  const { f, store, a, local, pageUrl, objectId, input, post, read, saveText, journalFile } = await setupWebsiteAltProject(t);
  await post("link", input);
  const earlier = await saveText("Vorherige Fassung in derselben Warteschlange");
  await post("queue", { pageUrl, expectedPageRevision: earlier.pageRevision });
  const sent = await saveText("Zur Übertragung vorgemerkt");
  await post("queue", { pageUrl, expectedPageRevision: sent.pageRevision });
  const newer = await saveText("Inzwischen auf diesem PC weiterbearbeitet");
  assert.equal((await read("page")).state, "queued");
  const synced = await f.post("/api/shared-project/sync"); assert.equal(synced.status, 200);
  assert.deepEqual(await local.exportPage({ pageUrl }), newer);
  const current = store.getObject(a.token, "page", objectId);
  assert.equal(current.data.page.images[0].draftText, "Zur Übertragung vorgemerkt");
  assert.equal(current.data.page.images[0].verification, null);
  const viewed = await read("page");
  assert.equal(viewed.state, "local-changed"); assert.equal(viewed.remote.revision, current.revision);
  assert.deepEqual((await synced.json()).websiteAltReconciliation, { checked: true, confirmed: 1, conflicts: 0 });
  const journal = new DatabaseSync(journalFile, { readOnly: true });
  try {
    const entry = journal.prepare("SELECT phase, remote_revision FROM operations WHERE local_hash=?");
    assert.deepEqual({ ...entry.get(earlier.pageRevision) }, { phase: "captured", remote_revision: null });
    assert.deepEqual({ ...entry.get(sent.pageRevision) }, { phase: "shared", remote_revision: current.revision });
  } finally { journal.close(); }
  await post("queue", { pageUrl, expectedPageRevision: newer.pageRevision });
  const remotePage = structuredClone(current.data.page);
  remotePage.images[0].draftText = "Zweite Person hat denselben Bildtext geändert";
  const foreign = store.submitChange(a.token, { kind: "page", id: objectId, changeId: "alt-project-sync-conflict",
    baseRevision: current.revision, data: encodeWebsiteAltPage(remotePage) }).object;
  const conflicted = await f.post("/api/shared-project/sync"); assert.equal(conflicted.status, 200);
  assert.deepEqual((await conflicted.json()).websiteAltReconciliation, { checked: true, confirmed: 0, conflicts: 1 });
  const shown = await read("page"), { conflicts } = await read("conflicts");
  assert.equal(shown.state, "conflict"); assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].currentRevision, foreign.revision);
  assert.equal(conflicts[0].current.page.images[0].draftText, remotePage.images[0].draftText);
  assert.equal(conflicts[0].proposed.page.images[0].draftText, newer.page.images[0].draftText);
  assert.deepEqual(await local.exportPage({ pageUrl }), newer);
});

test("eine Änderung direkt nach dem allgemeinen Bildtextversand verlangt einen neuen Vergleich", async (t) => {
  const { f, local, pageUrl, input, post, read, saveText } = await setupWebsiteAltProject(t, { afterChange({ store, a, objectId }) {
    const current = store.getObject(a.token, "page", objectId), page = structuredClone(current.data.page);
    page.images[0].draftText = "Neuer gemeinsamer Text nach dem Versand";
    store.submitChange(a.token, { kind: "page", id: objectId, changeId: "newer-after-alt-send", baseRevision: current.revision, data: encodeWebsiteAltPage(page) });
  } });
  await post("link", input);
  const pending = await saveText("Mein gesendeter Entwurf");
  await post("queue", { pageUrl, expectedPageRevision: pending.pageRevision });
  const response = await f.post("/api/shared-project/sync"); assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).websiteAltReconciliation, { checked: true, confirmed: 0, conflicts: 1 });
  const comparison = await read("page"), { conflicts } = await read("conflicts");
  assert.equal(comparison.state, "unrelated");
  assert.equal(conflicts[0].current.page.images[0].draftText, "Neuer gemeinsamer Text nach dem Versand");
  assert.equal(conflicts[0].proposed.page.images[0].draftText, "Mein gesendeter Entwurf");
  assert.deepEqual(await local.exportPage({ pageUrl }), pending);
});

test("unbekanntes eingerichtetes Bildtextjournal bleibt unverändert und verhindert eine unvollständige persönliche Sicherung", async (t) => {
  const repoRoot = await createEditableFixture(), register = registerFixtureCleanup(t, repoRoot), profileRoot = join(repoRoot, "personal-fixture");
  const device = await loadLocalDeviceProfile(profileRoot), filename = join(profileRoot, "website-alt-sync.sqlite");
  const original = Buffer.from("synthetic damaged personal image text journal"); let provider;
  await writeFile(filename, original);
  const server = await createExplorerServer({ repoRoot, ...serverFixtureStoragePaths(repoRoot), port: 0,
    websitePagesService: { snapshot: async () => ({ pages: [] }) },
    websiteAltTextsService: createWebsiteAltTextsService({ repoRoot, dataRoot: join(repoRoot, "Daten") }),
    sharedProjectOptions: { filename: join(profileRoot, "project-cache.sqlite"), localStorageConfirmed: true },
    sharedProjectImportOptions: { filename: join(profileRoot, "initial-import.sqlite"), localStorageConfirmed: true },
    websiteAltSyncOptions: { filename, localStorageConfirmed: true }, deviceBackupProfile: { profileRoot, deviceId: device.id },
    async backupServiceFactory(options) { provider = options.deviceBackupProvider; return createBackupService(options); } });
  register(server); const address = await server.listen(), origin = `http://127.0.0.1:${address.port}`;
  const status = await (await fetch(`${origin}/api/website/alt-texts/shared`)).json();
  assert.equal(status.available, false); assert.match(status.message, /Bildtextjournal/);
  const summary = await fetch(`${origin}/api/summary`); assert.equal(summary.status, 200); await summary.json();
  assert.equal((await server.readLocalWorkState()).known, false);
  await assert.rejects(provider.prepare(), /Bildtextjournal.*nicht vollständig lesbar/);
  await server.close();
  const preserved = join(profileRoot, "preserved-website-alt-sync.sqlite");
  await rename(filename, preserved);
  assert.deepEqual(await readFile(preserved), original);
});
