import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import path from "node:path";
import { fixture } from "./test-fixtures.mjs";
import { editorialIntegrationFixture } from "./editorial-integration-fixtures.mjs";
import { createSharedProjectHttp } from "./http.mjs";
import { createMemoryCredentialStore, createSharedProjectClient } from "./client.mjs";
import { createExplorerSpeciesMediaMaintenance } from "./explorer-species-media-maintenance.mjs";
import { createExplorerSpeciesEnrichment } from "./explorer-species-enrichment.mjs";
import { createLocalNormalMediaReader } from "./local-normal-media.mjs";
import { normalMediaBinding } from "./normal-media.mjs";
import { speciesNormalAssetMetadata } from "./species-editorial.mjs";
import { buildPageEditorialAdoption } from "./species-editorial-adoption.mjs";
import { encodePageAuthoringDraft } from "../page-authoring/shared.mjs";
import { fingerprint } from "../page-authoring/contract.mjs";
import { digest, objectJson, transportJson } from "./security.mjs";
import { createTestJpeg, createTestWebp } from "../server-test-fixtures.mjs";
import { resolveFfmpegPath } from "../../scripts/spectrogram-renderer.mjs";
import { createSharedProjectSnapshot, validateAndRestoreSharedProjectSnapshot } from "../../nas/snapshot.mjs";

const normalId = "image-19191919-1919-4191-8191-191919191919";
const binding = a => ({ projectId: a.projectId, userId: a.user.id, role: a.user.role });
const denied = code => error => error.code === code;
const uploadHeaders = (a, mimeType) => ({ "Content-Type": mimeType, "X-Shared-Project-Id": a.projectId,
  "X-Shared-User-Id": a.user.id, "X-Shared-Role": a.user.role });
function originalMp3() {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  const result = spawnSync(resolveFfmpegPath({ repoRoot }), ["-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "1",
    "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=44100:duration=0.3", "-c:a", "libmp3lame", "-threads", "1",
    "-b:a", "128k", "-id3v2_version", "0", "-write_xing", "0", "-f", "mp3", "pipe:1"],
  { windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024 });
  assert.equal(result.status, 0, result.stderr?.toString()); return result.stdout;
}
async function scoped(fn, { slot = "portrait.webp", bytes = createTestWebp(), id = normalId, storeOptions = {}, httpOptions = {} } = {}) {
  const f = fixture(); let adapter;
  try {
    const initialized = await f.initialized(storeOptions);
    const mimeType = slot === "sound.mp3" ? "audio/mpeg" : slot === "map.jpg" ? "image/jpeg" : "image/webp";
    const source = editorialIntegrationFixture(initialized.store, initialized.a, { files: { [slot]: { id, sha256: digest(bytes), bytes: bytes.length, mimeType } } });
    adapter = createSharedProjectHttp({ store: initialized.store, ...httpOptions }); const address = await adapter.listen();
    const role = slot === "sound.mp3" ? "sound" : slot === "map.jpg" ? "map" : "portrait";
    const asset = speciesNormalAssetMetadata(source.speciesObject.data, initialized.a.projectId, role);
    await fn({ ...initialized, ...source, f, bytes, asset, slot, mimeType, address, adapter });
  } finally { await adapter?.close(); f.cleanup(); }
}
function declaration(source, extra = {}) {
  return { speciesId: source.speciesObject.id, slot: source.slot, expectedRevision: source.speciesObject.revision,
    asset: source.asset, expectedBinding: binding(source.a), ...extra };
}
async function api(source, pathname, { token = source.a.token, method = "GET", data, bytes, headers = {} } = {}) {
  const response = await fetch(`${source.address.url}/api/v1/${pathname}`, { method, headers: {
    ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { "Content-Type": "application/json" } : {}), ...headers },
  body: data ? JSON.stringify(data) : bytes });
  const value = response.headers.get("content-type")?.startsWith("application/json") ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { response, value };
}
async function complete(source) {
  const intent = await api(source, "normal-media", { method: "POST", data: declaration(source) });
  assert.equal(intent.response.status, 200, JSON.stringify(intent.value));
  const ready = await api(source, `normal-media/${intent.value.contentId}/content`, { method: "PUT", bytes: source.bytes,
    headers: uploadHeaders(source.a, source.mimeType) });
  assert.equal(ready.response.status, 200, JSON.stringify(ready.value)); return ready.value;
}
function approve(source, current = source.speciesObject) {
  const preview = source.store.previewReaderApproval(source.a.token, current.id, { expectedRevision: current.revision });
  return source.store.approveObject(source.a.token, "species", current.id, { expectedRevision: current.revision, readerCatalogVersion: 2,
    expectedReview: binding(source.a), expectedReaderHash: preview.readerHash });
}

test("desktop media maintenance secures the original, restores it and keeps the reader version until separate approval", () => scoped(async source => {
  const client = createSharedProjectClient({ filename: path.join(source.f.root, "media-maintenance-desktop.sqlite"),
    localStorageConfirmed: true, allowLoopbackHttp: true });
  try {
    const { store, a, speciesObject } = source;
    const read = await store.login({ username: a.user.username, password: source.f.password, scope: "read" });
    const connected = await client.connect({ baseUrl: source.address.url, username: a.user.username, password: source.f.password });
    assert.equal((await client.capabilities()).speciesMediaMaintenance, 1);
    const sourceScope = digest(transportJson([connected.baseUrl, a.projectId, a.user.id]));
    const maintenance = createExplorerSpeciesMediaMaintenance({
      withClient: async operation => operation(client, { status: await client.status(), permissions: { canEdit: true } }),
    });
    const input = { sourceScope, expectedRevision: speciesObject.revision }, action = { ...input, type: "portrait", action: "delete" };
    const before = await maintenance.status(speciesObject.id, input);
    assert.deepEqual(before.availability.portrait, { delete: true, restore: false });
    const denied = await api(source, `species/${speciesObject.id}/media-maintenance/preview`, { method: "POST", token: read.token,
      data: { expectedRevision: speciesObject.revision, type: "portrait", action: "delete" } });
    assert.equal(denied.response.status, 403);
    await complete(source);
    const preview = await maintenance.preview(speciesObject.id, action);
    assert.match(preview.confirmation, /^[a-f0-9]{64}$/);
    assert.deepEqual(preview.needsBackup, []);
    approve(source);
    const deleted = await maintenance.save(speciesObject.id, { ...action, confirmation: preview.confirmation });
    const current = await client.getObject("species", speciesObject.id);
    assert.equal(current.revision, deleted.revision);
    assert.deepEqual(current.data.assets.files, {});
    assert.deepEqual(current.data.editorial, speciesObject.data.editorial);
    assert.equal(store.getObject(read.token, "species", speciesObject.id).revision, speciesObject.revision);
    const restore = { ...action, expectedRevision: deleted.revision, action: "restore" };
    const availability = await maintenance.status(speciesObject.id, { ...input, expectedRevision: deleted.revision });
    assert.deepEqual(availability.availability.portrait, { delete: false, restore: true });
    const target = await maintenance.preview(speciesObject.id, restore);
    assert.ok(target.backupDate);
    await maintenance.save(speciesObject.id, { ...restore, confirmation: target.confirmation });
    assert.deepEqual((await client.getObject("species", speciesObject.id)).data, speciesObject.data);
  } finally { await client.close(); }
}));

test("shared map removal requires matching bytes, one person's confirmation and the current art revision", () => scoped(async source => {
  const { store, a, b, speciesObject } = source, id = speciesObject.id;
  const input = { expectedRevision: speciesObject.revision, type: "map", action: "delete" };
  const before = store.speciesMediaMaintenance.preview(a.token, id, input);
  assert.deepEqual(before, { revision: speciesObject.revision, needsBackup: ["map.jpg"] });
  await complete(source);
  const { confirmation } = store.speciesMediaMaintenance.preview(a.token, id, input);
  assert.throws(() => store.speciesMediaMaintenance.save(b.token, id, { ...input, confirmation }), denied("species_media_confirmation_expired"));
  const next = structuredClone(speciesObject.data); next.input.english = "Concurrent art edit";
  const changed = store.submitChange(b.token, { changeId: "media-cas-fixture", kind: "species", id, baseRevision: speciesObject.revision, data: next }).object;
  assert.throws(() => store.speciesMediaMaintenance.save(a.token, id, { ...input, confirmation }), denied("species_media_maintenance_changed"));
  const fresh = { ...input, expectedRevision: changed.revision };
  const reviewed = store.speciesMediaMaintenance.preview(a.token, id, fresh);
  const applied = store.speciesMediaMaintenance.save(a.token, id, { ...fresh, confirmation: reviewed.confirmation });
  assert.equal(store.speciesMediaMaintenance.save(a.token, id, { ...fresh, confirmation: reviewed.confirmation }).revision, applied.revision);
  assert.equal(store.getObject(a.token, "species", id).data.input.english, next.input.english);
}, { slot: "map.jpg", bytes: createTestJpeg() }));

test("shared sound restoration recovers the exact package including attribution and spectrogram", () => scoped(async source => {
  const { store, a, speciesObject } = source, record = structuredClone(speciesObject.data);
  const id = "fixture-sound-package";
  record.id = id; record.input.german = record.assets.assetName = "Testsound";
  record.input.species = "testaudio";
  const credits = { recordist: "Testaufnahme", license: "https://creativecommons.org/licenses/by-nc/4.0/",
    source: "xeno-canto.org", url: "https://xeno-canto.org/43" };
  const sound = originalMp3(), spectrum = source.bytes, creditBytes = Buffer.from(JSON.stringify(credits));
  function file(slot, buffer, mimeType) { return { id: `${id}:${slot}`, bytes: buffer.length, sha256: digest(buffer), mimeType }; }
  record.assets = { ...record.assets, files: {
    "sound.mp3": file("sound.mp3", sound, "audio/mpeg"),
    "spectrogram.webp": file("spectrogram.webp", spectrum, "image/webp"),
    "credits.json": file("credits.json", creditBytes, "application/json"),
  }, overrides: { sound: { manual: true, protectFromPipeline: true, rejectedSources: [{ key: "xeno-canto:42", reason: "Rauschen" }] }, spectrogram: {
    stale: false, soundSha256: digest(sound), spectrogramSha256: digest(spectrum),
  } }, credits };
  const current = store.createObject(a.token, { kind: "species", id, data: record });
  const originals = [["sound", "sound.mp3", sound, "audio/mpeg"], ["spectrogram", "spectrogram.webp", spectrum, "image/webp"]];
  for (const [role, slot, bytes, mimeType] of originals) {
    const asset = speciesNormalAssetMetadata(current.data, a.projectId, role);
    const declared = store.declareNormalMedia(a.token, { speciesId: id, slot, expectedRevision: current.revision, asset, expectedBinding: binding(a) });
    await store.putNormalMedia(a.token, declared.contentId, bytes, { expectedBinding: binding(a), mimeType });
  }
  const remove = { expectedRevision: current.revision, type: "sound", action: "delete" };
  const removed = store.speciesMediaMaintenance.save(a.token, id, { ...remove,
    confirmation: store.speciesMediaMaintenance.preview(a.token, id, remove).confirmation });
  const remaining = store.getObject(a.token, "species", id).data.assets;
  assert.deepEqual(remaining.files, {});
  assert.equal(remaining.credits, null);
  assert.equal(remaining.overrides.sound.manual, false);
  assert.deepEqual(remaining.overrides.sound.rejectedSources, record.assets.overrides.sound.rejectedSources);
  assert.equal(remaining.overrides.spectrogram, undefined);
  const restore = { ...remove, expectedRevision: removed.revision, action: "restore" };
  const proposal = store.speciesMediaMaintenance.preview(a.token, id, restore);
  const restored = store.speciesMediaMaintenance.save(a.token, id, { ...restore, confirmation: proposal.confirmation });
  const restoredObject = store.getObject(a.token, "species", id);
  assert.deepEqual(restoredObject.data, current.data);
  approve(source, restoredObject);
  const reject = { ...remove, expectedRevision: restored.revision, action: "reject-source" };
  const rejected = store.speciesMediaMaintenance.save(a.token, id,
    { ...reject, confirmation: store.speciesMediaMaintenance.preview(a.token, id, reject).confirmation });
  const rejectedObject = store.getObject(a.token, "species", id);
  assert.equal(rejectedObject.approvedRevision, restored.revision);
  assert.deepEqual(rejectedObject.data.assets.files, current.data.assets.files);
  assert.deepEqual(rejectedObject.data.assets.credits, credits);
  assert.ok(rejectedObject.data.assets.overrides.sound.rejectedSources.some(entry => entry.key === "xeno-canto:43"));
  assert.throws(() => store.speciesMediaMaintenance.preview(a.token, id, { ...reject, expectedRevision: rejected.revision }),
    denied("species_sound_source_unavailable"));
  const reset = { ...reject, expectedRevision: rejected.revision, action: "reset-rejections" };
  store.speciesMediaMaintenance.save(a.token, id,
    { ...reset, confirmation: store.speciesMediaMaintenance.preview(a.token, id, reset).confirmation });
  const resetObject = store.getObject(a.token, "species", id).data;
  assert.deepEqual(resetObject.assets.files, current.data.assets.files);
  assert.equal(resetObject.assets.overrides.sound.rejectedSources, undefined);
}));

test("shared sound cut reuses bound originals and reviewed segments, preserves credits, and synchronizes only after staging", () => scoped(async source => {
  const { store, a, speciesObject } = source, record = structuredClone(speciesObject.data);
  const id = "fixture-sound-cut";
  record.id = id; record.input.german = record.assets.assetName = "Schnitttest";
  record.input.species = "testcut";
  const credits = { recordist: "Synthetischer Urheber", source: "Synthetische Tonquelle",
    license: "https://creativecommons.org/licenses/by-nc/4.0/", url: "https://example.org/original",
    country: "Deutschland", extraAttribution: { keep: true } };
  const bytes = originalMp3(), sourceHash = digest(bytes);
  const publicSoundUrl = "https://felixkfm90.github.io/iucn-species-data/species-assets/Schnitttest/sound.mp3";
  record.assets.files = { "sound.mp3": { id: "synthetic-original", bytes: bytes.length, sha256: sourceHash, mimeType: "audio/mpeg", url: publicSoundUrl } };
  record.assets.credits = credits;
  const current = store.createObject(a.token, { kind: "species", id, data: record });
  const client = createSharedProjectClient({ filename: path.join(source.f.root, "sound-cut-desktop.sqlite"),
    localStorageConfirmed: true, allowLoopbackHttp: true });
  let enrichment;
  try {
    const connected = await client.connect({ baseUrl: source.address.url, username: a.user.username, password: source.f.password });
    const sourceScope = digest(transportJson([connected.baseUrl, a.projectId, a.user.id]));
    const expectedEditRevision = digest(transportJson(Object.fromEntries(["kind", "id", "revision", "data"].map(key => [key, current[key]]))));
    const withClient = async operation => operation(client, { status: await client.status(), permissions: { canEdit: true } });
    enrichment = createExplorerSpeciesEnrichment({ withClient, repoRoot: source.f.root,
      normalMediaReader: { read: () => assert.fail("Der normale Schnitt darf keine Originale aus der Arbeitskopie lesen.") },
      providerOptions: () => ({ fetch: async (url) => {
        assert.equal(String(url), publicSoundUrl);
        return new Response(bytes);
      } }) });
    const displayedBinding = { sourceScope, expectedRevision: current.revision, expectedEditRevision };
    const prompt = await enrichment.portraitPrompt(id, { ...displayedBinding, additionalInstructions: "Synthetischer Porträthinweis",
      portraitOptions: { motif: "pair" } });
    assert.match(prompt.prompt, /Strix testcut/);
    assert.match(prompt.prompt, /Synthetischer Porträthinweis/);
    assert.equal(prompt.promptSha256, digest(prompt.prompt));
    assert.deepEqual(store.getObject(a.token, "species", id).data, current.data);
    assert.ok((await enrichment.status(id, { sourceScope })).modes.includes("sound-trim"));
    const options = { ...displayedBinding, segments: [{ start: 0.01, end: 0.19 }] };
    await assert.rejects(enrichment.prepareTrim(id, { ...options, expectedEditRevision: "a".repeat(64) }), denied("species_enrichment_changed"));
    const displayed = await enrichment.prepareTrim(id, options);
    assert.ok(displayed.candidateId);
    assert.deepEqual(store.getObject(a.token, "species", id).data, current.data);
    const original = { speciesId: id, slot: "sound.mp3", expectedRevision: current.revision, expectedDataHash: digest(objectJson(current.data)),
      requiredBinding: { baseUrl: source.address.url, ...binding(a) } };
    assert.equal((await client.normalMedia.status(original)).available, false, "preview is read-only at the project service");
    const cut = await enrichment.file(id, { sourceScope, candidateId: displayed.candidateId, slot: "sound.mp3" });
    assert.notEqual(digest(cut.buffer), sourceHash);
    const queued = await enrichment.stage(id, { sourceScope, candidateId: displayed.candidateId, targetDataHash: displayed.targetDataHash });
    assert.deepEqual(store.getObject(a.token, "species", id).data, current.data);
    const { contentId } = normalMediaBinding(current.data, { projectId: a.projectId, slot: "sound.mp3" });
    assert.equal(store.getNormalMedia(a.token, contentId).complete, true, "stage secures the bound original before synchronization");
    await enrichment.sync(id, { sourceScope, changeId: queued.changeId });
    const next = store.getObject(a.token, "species", id);
    assert.deepEqual(next.data.assets.credits, credits);
    assert.deepEqual(next.data.assets.overrides.sound.edit, { sourceSha256: sourceHash, originalDuration: next.data.assets.overrides.sound.edit.originalDuration,
      outputDuration: 0.18, segments: [{ start: 0.01, end: 0.19, duration: 0.18 }] });
    assert.equal(next.data.assets.files["sound.mp3"].sha256, digest(cut.buffer));
    const restore = { expectedRevision: next.revision, type: "sound", action: "restore" };
    assert.ok(store.speciesMediaMaintenance.preview(a.token, id, restore).confirmation, "both original packages were secured");
    await assert.rejects(enrichment.prepareTrim(id, options), denied("species_enrichment_changed"));
  } finally { await enrichment?.close(); await client.close(); }
}));

test("offline sound cut reopens with exact cached bytes and requires a newly reviewed server revision after drift", () => scoped(async source => {
  const { store, a, b, speciesObject } = source, record = structuredClone(speciesObject.data), id = "fixture-offline-cut";
  const original = originalMp3(), spectrum = createTestWebp(75), sourceHash = digest(original);
  record.id = id; record.input.german = record.assets.assetName = "Offline-Schnitttest"; record.input.species = "offlinecut";
  const credits = { recordist: "Testaufnahme", source: "Synthetische Quelle", url: "https://example.org/original",
    license: "https://creativecommons.org/licenses/by-nc/4.0/" };
  record.assets.files = { "sound.mp3": { id: "synthetic-original", bytes: original.length, sha256: sourceHash, mimeType: "audio/mpeg" },
    "spectrogram.webp": { id: "synthetic-spectrum", bytes: spectrum.length, sha256: digest(spectrum), mimeType: "image/webp" } };
  record.assets.credits = credits;
  const initial = store.createObject(a.token, { kind: "species", id, data: record });
  let client, enrichment, offline = false, remoteCalls = 0;
  const options = { filename: path.join(source.f.root, "offline-cut.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true,
    credentialStore: createMemoryCredentialStore(), async fetchImpl(...args) {
      remoteCalls++;
      if (offline) throw new Error("Synthetische Netzunterbrechung");
      return fetch(...args);
    } };
  const open = () => {
    client = createSharedProjectClient(options);
    enrichment = createExplorerSpeciesEnrichment({ repoRoot: source.f.root,
      withClient: async operation => operation(client, { status: await client.status(), permissions: { canEdit: true } }) });
  };
  const close = async () => { await enrichment?.close(); await client?.close(); };
  const sourceScope = digest(transportJson([source.address.url, a.projectId, a.user.id]));
  const status = () => enrichment.status(id, { sourceScope, editorModes: ["sound-trim", "sound-file"] });
  const review = object => ({ sourceScope, expectedRevision: object.revision,
    expectedEditRevision: digest(transportJson(Object.fromEntries(["kind", "id", "revision", "data"].map(key => [key, object[key]])))),
    segments: [{ start: 0.01, end: 0.19 }] });
  const select = result => ({ sourceScope, candidateId: result.candidateId, targetDataHash: result.targetDataHash });
  const prepareOffline = async object => {
    offline = true;
    await assert.rejects(client.refresh(), denied("offline"));
    const calls = remoteCalls;
    const candidate = await enrichment.prepareTrim(id, review(object));
    assert.equal(candidate.savedOffline, true); assert.equal(candidate.manualSoundTrim, true);
    assert.equal((await status()).candidate.candidateId, candidate.candidateId);
    assert.equal(remoteCalls, calls);
    return candidate;
  };
  try {
    open();
    await client.connect({ baseUrl: source.address.url, username: a.user.username, password: source.f.password });
    offline = true;
    await assert.rejects(client.refresh(), denied("offline"));
    const beforeDownload = remoteCalls;
    assert.ok(!(await status()).modes.includes("sound-trim"));
    await assert.rejects(enrichment.prepareTrim(id, review(initial)), denied("species_sound_trim_original_not_offline"));
    assert.equal(remoteCalls, beforeDownload);
    offline = false; await client.refresh();
    const mediaInput = slot => ({ speciesId: id, slot, expectedRevision: initial.revision, expectedDataHash: digest(objectJson(initial.data)),
      requiredBinding: { baseUrl: source.address.url, ...binding(a) } });
    await client.normalMedia.upload({ ...mediaInput("sound.mp3"), buffer: original });
    await client.normalMedia.upload({ ...mediaInput("spectrogram.webp"), buffer: spectrum });
    await client.normalMedia.download(mediaInput("sound.mp3"));

    const candidate = await prepareOffline(initial), stop = remoteCalls;
    assert.deepEqual((await status()).offlineSound, { sound: true, spectrogram: false });
    const preview = await enrichment.file(id, { sourceScope, candidateId: candidate.candidateId, slot: "sound.mp3" });
    assert.notEqual(digest(preview.buffer), sourceHash);
    await close(); open();
    assert.equal((await status()).candidate.candidateId, candidate.candidateId);
    await assert.rejects(enrichment.stage(id, select(candidate)), denied("online_required"));
    assert.equal(remoteCalls, stop);

    const concurrent = structuredClone(record); concurrent.input.weight = "420 g";
    const changed = store.submitChange(b.token, { changeId: "fixture-offline-cut-concurrent", kind: "species", id, baseRevision: initial.revision, data: concurrent });
    assert.equal(changed.status, "applied");
    offline = false; await client.refresh();
    assert.equal((await status()).candidate, null);
    assert.deepEqual((await status()).staleManualFiles, [{ candidateId: candidate.candidateId, slot: "sound.mp3" }]);
    assert.deepEqual((await enrichment.file(id, { sourceScope, candidateId: candidate.candidateId, slot: "sound.mp3" })).buffer, preview.buffer);
    await assert.rejects(enrichment.stage(id, select(candidate)), denied("species_enrichment_changed"));
    const refreshed = store.getObject(a.token, "species", id), nextCandidate = await prepareOffline(refreshed);
    offline = false; await client.refresh();
    const queued = await enrichment.stage(id, select(nextCandidate));
    assert.equal(store.getObject(a.token, "species", id).revision, refreshed.revision);
    const result = await enrichment.sync(id, { sourceScope, changeId: queued.changeId });
    const next = store.getObject(a.token, "species", id);
    assert.equal(result.confirmedFiles, 2);
    assert.deepEqual(next.data.assets.credits, credits);
    assert.equal(next.data.input.weight, "420 g");
    assert.equal(next.data.assets.overrides.sound.edit.sourceSha256, sourceHash);
    assert.ok(store.speciesMediaMaintenance.preview(a.token, id, { expectedRevision: next.revision, type: "sound", action: "restore" }).confirmation);
  } finally { await close(); }
}));

test("exact existing-draft adoption verifies fixed local data, transfers untouched originals and leaves editorial content untouched", () => scoped(async source => {
  const { store, a, speciesObject } = source, record = structuredClone(speciesObject.data);
  const id = "fixture-exact";
  record.id = id; record.input.german = record.assets.assetName = "Testtransfer";
  record.input.species = "testtransfer"; record.assessmentBinding = null; record.assets.files = {};
  const repoRoot = path.join(source.f.root, "local-source");
  const assets = path.join(repoRoot, "species-assets", record.assets.assetName);
  await fs.mkdir(assets, { recursive: true });
  const generated = { URLSlug: id, "Deutscher Name": record.input.german, "Englischer Name": record.input.english,
    "Wissenschaftlicher Name": "Strix testtransfer", Genus: "Strix", Species: "testtransfer", Class: "Aves",
    "Assessment ID": 700, Status: "LC", Kategorie: "Ungefährdet", Trend: "Stabil", "Taxon ID": "99" };
  const map = createTestJpeg(), sound = originalMp3(), spectrum = createTestWebp(75);
  const credits = { source: "Synthetische Quelle", recordist: "Test", license: "https://creativecommons.org/licenses/by-nc-sa/4.0/",
    url: "https://example.org/original", notes: "Unverändert" };
  const portrait = { source: "Eigene synthetische Grafik", prompt: "Erhaltener Herkunftsbeleg" };
  const creditBytes = Buffer.from(JSON.stringify(credits, null, 2));
  const portraitBytes = Buffer.from(JSON.stringify(portrait, null, 2));
  const localFiles = { "map.jpg": map, "sound.mp3": sound, "spectrogram.webp": spectrum, "portrait.webp": source.bytes,
    "credits.json": creditBytes, "portrait.json": portraitBytes };
  const override = { map: { manual: true, reason: "Eigene Karte", sha256: digest(map) }, sound: { manual: true, sha256: digest(sound) },
    spectrogram: { stale: false, soundSha256: digest(sound), spectrogramSha256: digest(spectrum) } };
  await Promise.all(Object.entries(localFiles).map(([slot, bytes]) => fs.writeFile(path.join(assets, slot), bytes)));
  const localData = { "species_list.json": [record.input], "speciesData.json": [generated],
    "species-assets-overrides.json": { version: 1, assets: { [record.assets.assetName]: override } },
    "species-taxonomy-overrides.json": { version: 1, species: {} }, "lastSavedAssessmentId.json": {} };
  await Promise.all(Object.entries(localData).map(([file, data]) => fs.writeFile(path.join(repoRoot, file), JSON.stringify(data))));
  const current = store.createObject(a.token, { kind: "species", id, data: record });
  const client = createSharedProjectClient({ filename: path.join(source.f.root, "exact-adoption.sqlite"), localStorageConfirmed: true,
    allowLoopbackHttp: true });
  let enrichment;
  try {
    const connected = await client.connect({ baseUrl: source.address.url, username: a.user.username, password: source.f.password });
    const sourceScope = digest(transportJson([connected.baseUrl, a.projectId, a.user.id]));
    const expectedEditRevision = digest(transportJson(Object.fromEntries(["kind", "id", "revision", "data"].map(key => [key, current[key]]))));
    enrichment = createExplorerSpeciesEnrichment({ repoRoot, normalMediaReader: createLocalNormalMediaReader({ repoRoot }),
      withClient: async operation => operation(client, { status: await client.status(), permissions: { canEdit: true } }) });
    const preview = await enrichment.prepareLocal(id, { sourceScope, expectedRevision: current.revision, expectedEditRevision });
    assert.ok(preview.candidateId);
    assert.equal(preview.mode, "local-exact");
    assert.deepEqual(store.getObject(a.token, "species", id).data, current.data, "Vorschau ändert den Dienst nicht");
    const confirm = { sourceScope, candidateId: preview.candidateId, targetDataHash: preview.targetDataHash };
    await fs.writeFile(path.join(repoRoot, "speciesData.json"), JSON.stringify([{ ...generated, Status: "VU" }]));
    await assert.rejects(enrichment.stage(id, confirm), denied("local_species_adoption_changed"));
    await fs.writeFile(path.join(repoRoot, "speciesData.json"), JSON.stringify([generated]));
    const stage = await enrichment.stage(id, confirm);
    const receipt = await enrichment.sync(id, { sourceScope, changeId: stage.changeId });
    assert.equal(receipt.confirmedFiles, 4);
    const adopted = store.getObject(a.token, "species", id);
    assert.deepEqual(adopted.data.editorial, current.data.editorial);
    assert.deepEqual(adopted.data.input, current.data.input);
    assert.equal(adopted.data.generated["Assessment ID"], 700);
    assert.equal(adopted.data.assessmentBinding, null, "manuelle Karte erfindet keine automatische Bindung");
    assert.deepEqual(adopted.data.assets.credits, credits);
    assert.deepEqual(adopted.data.assets.portraitMetadata, portrait);
    assert.deepEqual(adopted.data.assets.overrides, override);
    for (const [slot, bytes] of Object.entries(localFiles)) assert.equal(adopted.data.assets.files[slot].sha256, digest(bytes));
    assert.equal(adopted.approvedRevision, null);
  } finally { await enrichment?.close(); await client.close(); }
}));

test("HTTP normal bytes keep their original image-looking ID and become readable only for their approved species binding", () => scoped(async source => {
  const ready = await complete(source); assert.equal(ready.complete, true); assert.equal(ready.asset.id, normalId); assert.equal(ready.width, 8);
  assert.deepEqual(Object.keys(ready).sort(), ["contentId", "projectId", "speciesId", "slot", "asset", "width", "height", "complete"].sort());
  const read = await source.store.login({ username: source.a.user.username, password: source.f.password, scope: "read" });
  const pathname = `normal-media/${ready.contentId}/content`;
  assert.equal((await api(source, pathname, { token: null })).response.status, 401);
  assert.equal((await api(source, pathname, { token: read.token })).response.status, 404);
  approve(source);
  const result = await api(source, pathname, { token: read.token });
  assert.equal(result.response.status, 200); assert.deepEqual(result.value, source.bytes);
  assert.equal(result.response.headers.get("x-content-sha256"), source.asset.sha256);
  assert.equal(result.response.headers.get("content-type"), "image/webp"); assert.equal(result.response.headers.get("cache-control"), "no-store");
  assert.equal(result.response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(source.store.readerCatalog(read.token).species[0].media.portrait.kind, "project-normal");
  const capabilities = await api(source, "capabilities"); assert.equal(capabilities.value.normalMedia, 1);
}));

test("HTTP declaration binds the actual immutable source version and rejects stale or substituted metadata", () => scoped(async source => {
  for (const extra of [{ expectedRevision: "33333333-3333-4333-8333-333333333333" },
    { asset: { ...source.asset, attribution: "Different source" } }, { unknown: true }, { expectedBinding: { ...binding(source.a), userId: source.b.user.id } }]) {
    const result = await api(source, "normal-media", { method: "POST", data: declaration(source, extra) });
    assert.ok([400, 409].includes(result.response.status), JSON.stringify(result.value));
  }
  const first = source.store.declareNormalMedia(source.a.token, declaration(source));
  assert.equal(first.complete, false); assert.equal(first.width, null); assert.deepEqual(source.store.declareNormalMedia(source.a.token, declaration(source)), first);
  const read = await source.store.login({ username: source.a.user.username, password: source.f.password, scope: "read" });
  assert.equal((await api(source, "normal-media", { method: "POST", token: read.token, data: declaration(source) })).response.status, 403);
  assert.equal((await api(source, "normal-media/not-a-content-id", {})).response.status, 404);
}));

test("normal HTTP transfer rejects MIME changes, byte truncation and an incorrect person before completing a file", () => scoped(async source => {
  const metadata = source.store.declareNormalMedia(source.a.token, declaration(source)), pathname = `normal-media/${metadata.contentId}/content`;
  const wrongType = await api(source, pathname, { method: "PUT", bytes: source.bytes, headers: uploadHeaders(source.a, "image/jpeg") });
  assert.equal(wrongType.response.status, 415);
  const short = await api(source, pathname, { method: "PUT", bytes: source.bytes.subarray(0, source.bytes.length - 1), headers: uploadHeaders(source.a, source.mimeType) });
  assert.equal(short.response.status, 413);
  const incorrect = await api(source, pathname, { method: "PUT", bytes: source.bytes,
    headers: { ...uploadHeaders(source.a, source.mimeType), "X-Shared-User-Id": source.b.user.id } });
  assert.equal(incorrect.response.status, 409); assert.equal(source.store.getNormalMedia(source.a.token, metadata.contentId).complete, false);
}));

test("a registered image with the same UUID cannot claim availability of a normal file, and an exact gallery reuse keeps the normal binding", () => scoped(async source => {
  const { projectId, ...image } = source.asset;
  source.store.declareImageMedia(source.a.token, { ...image, expectedBinding: binding(source.a) });
  await source.store.putImageMedia(source.a.token, image.id, source.bytes, { expectedBinding: binding(source.a), mimeType: image.mimeType });
  let preview = source.store.previewReaderApproval(source.a.token, source.speciesObject.id, { expectedRevision: source.speciesObject.revision });
  assert.equal(preview.readerSpecies.media.portrait.kind, "unavailable");
  assert.equal(preview.missingMedia[0].id, image.id);
  const ready = await complete(source);
  const document = structuredClone(source.pageObject.data.document);
  document.images = [{ id: "normal-as-gallery", assetId: image.id, asset: source.asset, alt: "Testkauz im Porträt", caption: "Eigene Bildunterschrift", decorative: false }];
  const page = encodePageAuthoringDraft({ id: source.pageObject.data.pageId, revision: fingerprint("normal-gallery-source"), document });
  source.pageObject = source.store.submitChange(source.a.token, { changeId: "normal-gallery-page-update", kind: "page", id: source.pageObject.id,
    baseRevision: source.pageObject.revision, data: page }).object;
  const candidate = buildPageEditorialAdoption(source), current = source.store.submitChange(source.a.token, { changeId: "normal-gallery-adoption", kind: "species",
    id: source.speciesObject.id, baseRevision: source.speciesObject.revision, data: candidate.data, intent: candidate.intent }).object;
  preview = source.store.previewReaderApproval(source.a.token, current.id, { expectedRevision: current.revision });
  assert.equal(preview.missingMedia.length, 0); approve(source, current);
  const result = source.store.readerCatalog(source.a.token).species[0];
  assert.equal(result.media.portrait.kind, "project-normal"); assert.equal(result.media.gallery[0].asset.kind, "project-normal");
  assert.equal(result.media.gallery[0].asset.contentId, ready.contentId); assert.equal(result.media.gallery[0].caption, "Eigene Bildunterschrift");
}));

test("real normal image bytes and immutable source versions survive a separate snapshot and restore", () => scoped(async source => {
  const ready = await complete(source), snapshotDirectory = path.join(source.f.root, "normal-snapshot"), destination = path.join(source.f.root, "normal-restored.sqlite");
  const manifest = await createSharedProjectSnapshot({ filename: source.f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
  assert.equal(manifest.databaseSchema, 6); assert.equal(manifest.counts.normal_media_assets, 1); assert.equal(manifest.counts.normal_media_blobs, 1);
  await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination, localStorageConfirmed: true });
  const db = new DatabaseSync(destination, { readOnly: true });
  try {
    const asset = db.prepare("SELECT * FROM normal_media_assets WHERE content_id=?").get(ready.contentId);
    assert.equal(asset.source_id, normalId); assert.equal(asset.source_revision, source.speciesObject.revision);
    assert.deepEqual(Buffer.from(db.prepare("SELECT data FROM normal_media_blobs WHERE sha256=?").get(source.asset.sha256).data), source.bytes);
  } finally { db.close(); }
}));

test("a same-length corrupted normal blob produces no backup evidence and remains available for diagnosis", () => scoped(async source => {
  await complete(source);
  const db = new DatabaseSync(source.f.filename);
  try {
    const damaged = Buffer.from(source.bytes); damaged[damaged.length - 1] ^= 1;
    db.prepare("UPDATE normal_media_blobs SET data=? WHERE sha256=?").run(damaged, source.asset.sha256);
  } finally { db.close(); }
  const destination = path.join(source.f.root, "invalid-normal-snapshot");
  await assert.rejects(createSharedProjectSnapshot({ filename: source.f.filename, destination, localStorageConfirmed: true }), denied("invalid_normal_media"));
  await assert.rejects(fs.stat(destination), { code: "ENOENT" });
  assert.throws(() => source.store.readNormalMedia(source.a.token, source.store.declareNormalMedia(source.a.token, declaration(source)).contentId), denied("normal_media_changed"));
}));

test("the normal sound route fully decodes unchanged MP3 bytes and a restored snapshot preserves the complete recording", async () => {
  const bytes = originalMp3();
  await scoped(async source => {
    const ready = await complete(source); assert.equal(ready.width, null); assert.equal(ready.height, null); assert.equal(ready.asset.mimeType, "audio/mpeg");
    approve(source);
    assert.equal(source.store.readerCatalog(source.a.token).species[0].media.sounds[0].kind, "project-normal");
    const read = await api(source, `normal-media/${ready.contentId}/content`); assert.deepEqual(read.value, bytes);
    const snapshotDirectory = path.join(source.f.root, "sound-snapshot"), destination = path.join(source.f.root, "sound-restored.sqlite");
    await createSharedProjectSnapshot({ filename: source.f.filename, destination: snapshotDirectory, localStorageConfirmed: true });
    await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination, localStorageConfirmed: true });
    const db = new DatabaseSync(destination, { readOnly: true });
    try { assert.deepEqual(Buffer.from(db.prepare("SELECT data FROM normal_media_blobs").get().data), bytes); } finally { db.close(); }
  }, { slot: "sound.mp3", bytes, id: "original-recording-id" });
});
