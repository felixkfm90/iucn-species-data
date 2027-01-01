import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { tmpdir } from "../../scripts/test-temp.mjs";
import { BUNDLED_SPECIES_SOURCE, readBundledSpeciesCatalog } from "../../species-explorer/species-content/bundled.mjs";
import { captureSpeciesPages } from "../../species-explorer/species-content/capture.mjs";
import { exportSpeciesCatalog, PAGES_ASSET_BASE, selectSpeciesPageUrls } from "../../species-explorer/species-content/export.mjs";
import { decodePublicAppCatalogManifest, decodePublicAppCatalogPayload, PUBLIC_APP_CATALOG_MANIFEST_MAX_BYTES,
  PUBLIC_APP_CATALOG_MAX_BYTES, PUBLIC_CATALOG_RAW_BASE, publicCatalogAssetLocation, validatePublicAppCatalog, validPublicOverviewText }
  from "../../species-explorer/species-content/public-app-catalog.mjs";
import { validateSpeciesSnapshot } from "../../species-explorer/species-content/validate.mjs";
import { bindPublicSpeciesCatalogIdentity, PUBLIC_SPECIES_ALIASES_FILE, validatePublicSpeciesAliases, verifyWebsiteSpeciesAlias }
  from "../../species-explorer/species-content/public-identity.mjs";
import { createWebsiteSpeciesPagesService } from "../../species-explorer/website-species-pages.mjs";
import { observeWebsitePublicHtmlIdentity, parseWebsiteEditorialPage, parseWebsiteGeneratedSpeciesOverviewText,
  parseWebsiteSpeciesOverviewTexts, PUBLIC_HTML_IDENTITY_BYTE_LIMIT, websiteCrawlerExcluded }
  from "../../species-explorer/website-alt-parser.mjs";
import { verifyRegionalWebsiteSpecies, websiteSpeciesSlug } from "../../species-explorer/website-regional-species.mjs";
import { sanitizeAssetName } from "../../species-explorer/species-model.mjs";
import { matchesPublicSoundBinding } from "../../scripts/public-sound-binding.mjs";
import { normalizeMobileCatalogGeneral, reviewedMobileCatalog } from "./catalog-editorial.mjs";

const pagesRoot = new URL("../", `${PAGES_ASSET_BASE}/`);
const manifestUrl = new URL("mobile/catalog/manifest.json", pagesRoot);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const catalogDigest = /^[a-f0-9]{64}$/u;
const gitCommit = /^[a-f0-9]{40}$/u;
const jsonBytes = value => Buffer.from(`${JSON.stringify(value)}\n`);
const coreMedia = media => [media.portrait, media.map, ...media.sounds, media.spectrogram].filter(Boolean);
const execGit = promisify(execFile);
// Verified first-publication dates for releases that predate the optional art field.
const verifiedFirstPublications = new Map([
  ["hippotragusniger", "2026-11-12T18:51:24.919Z"],
  ["dendrocoptesmedius", "2026-11-12T18:51:24.919Z"],
  ["pantheraleo", "2026-11-21T08:01:51.815Z"],
]);

async function readGit(args, maxBuffer = 16 * 1024) {
  const { stdout } = await execGit("git", args, { cwd: repo, windowsHide: true, timeout: 10_000, encoding: "buffer", maxBuffer });
  return stdout;
}

function aliasesBySourceSlug(aliases) {
  return new Map(Object.entries(aliases.species).map(([id, record]) => [record.slug, { id, record }]));
}

// Temporary public Squarespace acceptance test. Remove after the final Wolf teardown.
const testSpecies = "canislupus";
export function selectPublicCatalogSpecies(speciesData, sitemapPages, baseline, aliases = validatePublicSpeciesAliases()) {
  assert.ok(Array.isArray(speciesData) && speciesData.length > 0, "Die veröffentlichte Artendatei ist leer oder ungültig.");
  const sourceIds = new Set(speciesData.map(record => record?.URLSlug));
  assert.ok(sourceIds.size === speciesData.length && [...sourceIds].every(id => typeof id === "string" && websiteSpeciesSlug.test(id)),
    "Ungültige oder doppelte Artkennungen in der veröffentlichten Artendatei.");
  const previous = new Map(baseline.species.map(entry => [entry.id, entry]));
  const publicAliases = aliasesBySourceSlug(aliases);
  assert.ok(!previous.has(testSpecies) && !publicAliases.has(testSpecies), "Die Testart darf keinen bestehenden Katalogeintrag ersetzen.");
  speciesData = speciesData.filter(record => record.URLSlug !== testSpecies);
  const effectiveIds = new Set([...sourceIds].map(slug => publicAliases.get(slug)?.id ?? slug));
  const { selected, issues } = selectSpeciesPageUrls(speciesData, [], sitemapPages);
  const pending = sourceIds.has(testSpecies) ? [testSpecies] : [], blocked = [];
  for (const issue of issues) {
    if (issue.code === "missing-species-page" && !previous.has(issue.slug) && !publicAliases.has(issue.slug)) pending.push(issue.slug);
    else blocked.push(issue);
  }
  for (const { id, record } of publicAliases.values()) {
    const historical = new Set([id, ...record.aliases]);
    historical.delete(record.slug);
    if ([...historical].some(slug => sourceIds.has(slug)) || selected.get(record.slug) !== record.url) {
      blocked.push({ code: "public-species-alias-source-mismatch", slug: record.slug });
    }
    const old = previous.get(id);
    if (old?.websiteUrl && old.websiteUrl !== record.catalogUrl) {
      blocked.push({ code: "public-species-alias-baseline-mismatch", slug: id });
    }
  }
  for (const slug of previous.keys()) {
    if (!effectiveIds.has(slug)) blocked.push({ code: "previous-public-species-missing-from-data", slug });
  }
  assert.deepEqual(blocked, [], "Der zuletzt veröffentlichte Bestand oder eine neue Seitenzuordnung ist nicht eindeutig bestätigt.");
  assert.ok(selected.size > 0, "Keine öffentlich bestätigte Art für den App-Katalog vorhanden.");
  return { selected, speciesData: speciesData.filter(record => selected.has(record.URLSlug)), pending: pending.sort() };
}

function decidePublicCatalogRelease(catalog, baseline) {
  const previous = new Map(baseline.catalog.species.map(entry => [entry.id, entry]));
  const addedSpecies = [], changedSpecies = [];
  for (const entry of catalog.species) {
    const existing = previous.get(entry.id);
    if (!existing) addedSpecies.push(entry.id);
    else if (!isDeepStrictEqual(entry, existing)) changedSpecies.push(entry.id);
    previous.delete(entry.id);
  }
  assert.deepEqual([...previous.keys()].sort(), [], "Bereits erfasste Arten fehlen im geprüften App-Katalog.");
  const status = baseline.source === "published" && addedSpecies.length === 0 && changedSpecies.length === 0
    ? "unchanged" : "candidate";
  if (status === "candidate") {
    assert.ok(Date.parse(catalog.generatedAt) > Date.parse(baseline.catalog.generatedAt),
      "Der geänderte App-Katalog muss neuer als die veröffentlichte Fassung sein.");
  }
  return { status, addedSpecies: addedSpecies.sort(), changedSpecies: changedSpecies.sort(),
    baseline: { source: baseline.source, sha256: baseline.sha256, revision: baseline.catalog.revision,
      generatedAt: baseline.catalog.generatedAt, speciesCount: baseline.catalog.species.length } };
}

function pinCatalogMedia(catalog, commit, baseline) {
  assert.ok(typeof commit === "string" && gitCommit.test(commit), "Die vollständige Git-Kennung für den App-Medienstand fehlt.");
  const previous = new Map(baseline?.catalog.species.map(entry => [entry.id, entry.media]));
  const pinned = [];
  for (const entry of catalog.species) {
    const oldMedia = previous.get(entry.id);
    const oldFiles = new Map(oldMedia && coreMedia(oldMedia).map(file => [file.id, file]));
    for (const file of coreMedia(entry.media)) {
      const current = publicCatalogAssetLocation(file.url);
      assert.ok(current && !current.commit, "Nur die geprüften öffentlichen Pages-Medien dürfen fest gebunden werden.");
      const old = oldFiles.get(file.id);
      const oldLocation = old && publicCatalogAssetLocation(old.url);
      const reuse = oldLocation?.commit && oldLocation.folder === current.folder && oldLocation.filename === current.filename
        && old.sha256 === file.sha256 && old.bytes === file.bytes && old.mimeType === file.mimeType;
      file.url = reuse ? old.url : `${PUBLIC_CATALOG_RAW_BASE}${commit}/species-assets/${current.folder}/${current.filename}`;
      pinned.push({ media: { ...file, pinned: true }, reused: Boolean(reuse),
        sameAttribution: reuse && old.attribution === file.attribution });
    }
  }
  return pinned;
}

function bindFirstPublications(catalog, baseline, newSpeciesPublishedAt) {
  if (!baseline) return;
  const previous = new Map(baseline.catalog.species.map(entry => [entry.id, entry]));
  for (const entry of catalog.species) {
    const historical = verifiedFirstPublications.get(entry.id);
    const firstPublishedAt = previous.has(entry.id)
      ? previous.get(entry.id).firstPublishedAt ?? (historical && historical <= baseline.catalog.generatedAt ? historical : undefined)
      : newSpeciesPublishedAt;
    if (firstPublishedAt !== undefined) entry.firstPublishedAt = firstPublishedAt;
  }
}

export async function buildPublicCatalogRelease({ snapshot, speciesData, pages, mediaRegistry, missingMediaReport, verifyMedia, baseline, commit,
  verifyGalleryPhoto, verifyUnchangedMedia = true, publicAliases = validatePublicSpeciesAliases(),
  newSpeciesPublishedAt = snapshot.catalog.generatedAt, overviewTexts = new Map() }) {
  const parity = await validateSpeciesSnapshot({ snapshot, speciesData, pages, missingMediaReport });
  assert.ok(parity.passed && parity.sourcePagesChecked === speciesData.length,
    `Der öffentliche Katalog weicht von seinen Quellen ab: ${JSON.stringify(parity.issues)}`);
  const { catalog, changes } = reviewedMobileCatalog(snapshot.catalog);
  normalizeMobileCatalogGeneral(catalog, speciesData);
  const evidence = new Map(snapshot.results.map(row => [row.slug, row.evidence]));
  const assetFolders = new Map(speciesData.map(row => [row.URLSlug, sanitizeAssetName(row["Deutscher Name"])]));
  const publicMedia = [], metadataFiles = [];
  let spectrograms = 0;
  const aliasMap = aliasesBySourceSlug(publicAliases);
  for (const [slug, { record }] of aliasMap) {
    const page = pages.get(slug);
    assert.ok(page?.url === record.url && observeWebsitePublicHtmlIdentity(page.html).canonicalUrl === record.url,
      `Die neue Artseite bestätigt ihre öffentliche Adresse nicht: ${record.url}`);
  }
  for (const entry of catalog.species) {
    const { media } = entry;
    const core = coreMedia(media);
    publicMedia.push(...core.map(file => ({ ...file })));
    const files = evidence.get(entry.id).assetFiles;
    const folder = assetFolders.get(entry.id);
    for (const filename of ["portrait.json", "credits.json"]) {
      const metadata = files.find(file => file.path === `${folder}/${filename}`);
      if (metadata) {
        const associated = filename === "portrait.json" ? media.portrait : media.sounds[0];
        metadataFiles.push({ file: { id: `${entry.id}:${filename}`, url: `${PAGES_ASSET_BASE}/${encodeURIComponent(folder)}/${filename}`,
          bytes: metadata.bytes, sha256: metadata.sha256, mimeType: "application/json" }, assetUrl: associated?.url });
      }
    }
    const [sound] = media.sounds;
    const spectrum = files.find(file => file.role === "derived-spectrogram-not-in-v1-media-schema");
    if (!spectrum) continue;
    assert.ok(sound, `Spektrogramm ohne Aufnahme: ${entry.id}`);
    const soundUrl = new URL(sound.url);
    const binding = mediaRegistry.assets?.[folder]?.spectrogram;
    assert.ok(spectrum.path === `${folder}/spectrogram.webp` && spectrum.bytes > 0 && spectrum.bytes <= 512 * 1024
      && matchesPublicSoundBinding(binding, sound.sha256, spectrum.sha256),
    `Spektrogramm und Aufnahme stimmen nicht mit dem öffentlichen Register überein: ${entry.id}`);
    media.spectrogram = { id: `${entry.id}:spectrogram`, url: new URL("spectrogram.webp", soundUrl).href,
      bytes: spectrum.bytes, sha256: spectrum.sha256, mimeType: "image/webp", alt: "Spektrogramm der Tierstimme" };
    publicMedia.push({ ...media.spectrogram });
    spectrograms++;
  }
  const previous = new Map(baseline?.catalog.species.map(entry => [entry.id, entry.overviewText]));
  for (const entry of catalog.species) {
    const checkedOverview = overviewTexts.get(entry.id);
    const alias = aliasMap.get(entry.id);
    if (alias) bindPublicSpeciesCatalogIdentity(entry, alias.id, alias.record);
    const overviewText = checkedOverview ?? previous.get(entry.id);
    if (overviewText !== undefined && overviewText !== "") entry.overviewText = overviewText;
  }
  bindFirstPublications(catalog, baseline, newSpeciesPublishedAt);
  const pinned = commit === undefined ? [] : pinCatalogMedia(catalog, commit, baseline);
  catalog.revision = digest(jsonBytes(catalog.species));
  validatePublicAppCatalog(catalog);
  const decision = baseline ? decidePublicCatalogRelease(catalog, baseline) : null;
  const incremental = !verifyUnchangedMedia && baseline?.source === "published" && commit !== undefined;
  const checkedPins = pinned.filter(({ reused }) => !incremental || !reused).map(({ media }) => media);
  const reusedUrls = new Map(pinned.filter(({ reused }) => incremental && reused)
    .map(({ media, sameAttribution }) => {
      const { folder, filename } = publicCatalogAssetLocation(media.url);
      return [`${folder}/${filename}`, { sameAttribution }];
    }));
  const reusedFile = url => {
    if (!url) return undefined;
    const { folder, filename } = publicCatalogAssetLocation(url);
    return reusedUrls.get(`${folder}/${filename}`);
  };
  const checkedPublic = publicMedia.filter(file => !reusedFile(file.url));
  const checkedMetadata = metadataFiles.filter(({ assetUrl }) => !reusedFile(assetUrl)?.sameAttribution).map(({ file }) => file);
  assert.ok([...publicMedia, ...metadataFiles.map(({ file }) => file)].every(media =>
    catalogDigest.test(media.sha256 ?? "") && Number.isSafeInteger(media.bytes)
    && media.bytes > 0 && media.bytes <= 32 * 1024 * 1024), "Ungültiger Größen- oder Hashbeleg für eine öffentliche Mediendatei.");
  const mediaChecks = [...checkedPublic, ...checkedMetadata, ...checkedPins];
  await verifyInParallel(mediaChecks, verifyMedia);
  const galleryChecks = verifyGalleryPhoto ? changedGalleryUrls(catalog, incremental ? baseline.catalog : null) : [];
  await verifyInParallel(galleryChecks, verifyGalleryPhoto);
  const bytes = jsonBytes(catalog);
  assert.ok(bytes.length <= PUBLIC_APP_CATALOG_MAX_BYTES && catalog.species.length > 0 && catalog.species.length <= 20_000,
    "Der öffentliche Katalog überschreitet das App-Format.");
  const checks = { parity, editorialCorrections: changes, publishedMediaChecked: checkedPublic.length,
    publishedMetadataChecked: checkedMetadata.length, pinnedMediaChecked: checkedPins.length,
    reusedMedia: publicMedia.length - checkedPublic.length, gallerySourcesChecked: galleryChecks.length, spectrograms };
  if (decision?.status === "unchanged") return { bytes: null, manifest: null, decision, ...checks };
  const manifest = { schemaVersion: 1, kind: "fn-public-catalog", catalogSha256: digest(bytes),
    catalogBytes: bytes.length, revision: catalog.revision, generatedAt: catalog.generatedAt, speciesCount: catalog.species.length };
  return { bytes, manifest, decision, ...checks };
}

async function verifyInParallel(files, check) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, async () => {
    while (next < files.length) await check(files[next++]);
  }));
}

function changedGalleryUrls(catalog, previous) {
  const phoneUrls = value => new Set(value.species.flatMap(({ media }) => media.gallery.map(photo => {
    const url = new URL(photo.url);
    url.searchParams.set("format", "750w");
    return url.href;
  })));
  const known = previous ? phoneUrls(previous) : new Set();
  return [...phoneUrls(catalog)].filter(url => !known.has(url));
}

export async function fetchPublicCatalogSource(url, options, fetchImpl = globalThis.fetch) {
  const retryDelays = [0, 750, 2_000];
  for (const [index, delay] of retryDelays.entries()) {
    if (delay) await wait(delay, undefined, { signal: options.signal });
    const lastAttempt = index === retryDelays.length - 1;
    try {
      const response = await fetchImpl(url, options);
      if (lastAttempt || ![408, 429, 500, 502, 503, 504].includes(response.status)) return response;
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      const networkFailure = error instanceof TypeError && ["ECONNRESET", "EAI_AGAIN", "ETIMEDOUT", "UND_ERR_SOCKET",
        "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"].includes(error.cause?.code);
      if (lastAttempt || !networkFailure || options.signal?.aborted) throw error;
    }
  }
}

async function readPublic(url, maxBytes, type, { fetchImpl = globalThis.fetch, allowMissing = false, pinned = false } = {}) {
  const accepted = Array.isArray(type) ? [...type] : type === "audio/mpeg" ? ["audio/mpeg", "audio/mp3"] : [type];
  if (pinned) accepted.push("application/octet-stream");
  const response = await fetchPublicCatalogSource(url, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(20_000),
    headers: { Accept: accepted.join(", "), "Cache-Control": "no-cache" } }, fetchImpl);
  const reader = response.body?.getReader(), chunks = [];
  let length = 0;
  try {
    assert.ok(!response.redirected && (!response.url || response.url === String(url)),
      `Unerwartete Weiterleitung beim öffentlichen Abruf: ${url}`);
    if (allowMissing && response.status === 404 && !response.headers.has("location")) return null;
    assert.equal(response.status, 200, `Öffentlicher Abruf fehlgeschlagen: ${url}`);
    assert.ok(reader, `Öffentliche Datei fehlt: ${url}`);
    assert.ok(accepted.includes(response.headers.get("content-type")?.split(";")[0]), `Unerwarteter Dateityp: ${url}`);
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      assert.ok(length <= maxBytes, `Öffentliche Datei überschreitet die erwartete Größe: ${url}`);
      chunks.push(value);
    }
  } finally { await reader?.cancel().catch(() => {}); }
  return Buffer.concat(chunks, length);
}

function publicWebsitePageFetcher(fetchImpl) {
  return async (url, init) => {
    const response = await fetchPublicCatalogSource(url, { ...init, headers: { ...init.headers, "Cache-Control": "no-cache" } }, fetchImpl);
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url)
        || ["location", "www-authenticate", "proxy-authenticate"].some(name => response.headers.has(name))
        || websiteCrawlerExcluded(response.headers.get("x-robots-tag"))) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Die Website-Seite ist nicht direkt öffentlich abrufbar.");
    }
    return response;
  };
}

/** Capture each region once. Incomplete or ambiguous reads leave the previous text available. */
export async function readPublicCatalogOverviewTexts(pages, { fetchImpl, timeoutMs = 20_000 } = {}) {
  const regions = new Map();
  for (const [slug, page] of pages) {
    const url = new URL(page.url);
    if (url.origin !== "https://www.fnwildlifetravel.de" || url.search || url.hash
        || !/^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(url.pathname)) continue;
    const region = url.href.slice(0, url.href.lastIndexOf("/"));
    if (!regions.has(region)) regions.set(region, []);
    regions.get(region).push([slug, page]);
  }
  const observed = await captureSpeciesPages(new Map([...regions.keys()].map(url => [url, url])), {
    timeoutMs, maximumHtmlBytes: PUBLIC_HTML_IDENTITY_BYTE_LIMIT, fetchImpl: publicWebsitePageFetcher(fetchImpl),
  });
  const texts = new Map();
  for (const { url: region, html } of observed.pages.values()) {
    const members = regions.get(region);
    let native;
    try { native = parseWebsiteSpeciesOverviewTexts(html, region, members.map(([, page]) => page.url)); }
    catch { continue; }
    if (!native) continue;
    for (const [slug, page] of members) {
      let text = native.get(page.url);
      // An existing native card takes precedence, including its intentionally empty description.
      if (!native.has(page.url) && page.html?.includes("data-fn-region-card")) {
        try { text = parseWebsiteGeneratedSpeciesOverviewText(page.html, page.url); }
        catch { continue; }
      }
      if (text === "" || validPublicOverviewText(text)) texts.set(slug, text);
    }
  }
  return texts;
}

export async function discoverPublicCatalogSources(speciesData, sitemapPages, baseline, aliases = validatePublicSpeciesAliases(), options) {
  const aliasSlugs = aliasesBySourceSlug(aliases);
  const previous = new Map(baseline.species.map(entry => [entry.id, entry.websiteUrl]));
  const { issues } = selectSpeciesPageUrls(speciesData, [], sitemapPages);
  const missing = issues.filter(issue => issue.code === "missing-species-page" && issue.slug !== testSpecies && !aliasSlugs.has(issue.slug));
  const fetchImpl = (url, init) => fetchPublicCatalogSource(url, init, options?.fetchImpl);
  // Previous URLs only locate regional overviews; they never confirm the current detail page.
  const regionHints = [...sitemapPages, ...baseline.species.filter(entry => entry.websiteUrl)
    .map(entry => ({ url: entry.websiteUrl }))];
  const regional = await verifyRegionalWebsiteSpecies(regionHints, missing.map(issue => issue.slug), {
    // The catalog supplies the finite candidate list; detail fetches use at most four workers.
    timeoutMs: 20_000, ...options, maximumPending: speciesData.length, fetchImpl,
  });
  for (const [slug, { url }] of regional) {
    if (previous.has(slug) && previous.get(slug) !== url) regional.delete(slug);
  }
  const { selected } = selectPublicCatalogSpecies(speciesData, [...sitemapPages, ...regional.values()], baseline, aliases);
  const sitemapSelected = new Map([...selected].filter(([slug]) => !regional.has(slug)));

  const captured = await captureSpeciesPages(sitemapSelected, {
    timeoutMs: options?.timeoutMs ?? 20_000,
    fetchImpl: publicWebsitePageFetcher(options?.fetchImpl),
  });
  const pages = new Map(regional);
  for (const [slug, page] of captured.pages) {
    try {
      const identity = observeWebsitePublicHtmlIdentity(page.html);
      if (identity.canonicalUrl !== page.url || identity.robotsExcluded) continue;
      const editorial = parseWebsiteEditorialPage(page.html, page.url);
      if (editorial.sections.some(section => section.heading && section.paragraphs.length > 0)) pages.set(slug, page);
    } catch { /* Unconfirmed sitemap entries are handled by the final selection. */ }
  }
  // Reuse the selection rules: unconfirmed new entries wait, while prior species and aliases must be present.
  const selection = selectPublicCatalogSpecies(speciesData, [...pages.values()], baseline, aliases);
  return { ...selection, pages, regional };
}

// Transport retries cannot see a successful but incomplete Sitemap or HTML response.
export async function confirmPublicCatalogDiscovery(speciesData, baseline, aliases, {
  readSitemap, fetchImpl, timeoutMs = 20_000, pause = wait, warn = console.warn,
}) {
  const prior = new Set(baseline.species.map(entry => entry.id));
  const read = async refresh => {
    const sitemap = await readSitemap({ refresh });
    assert.equal(sitemap.status, "ready", sitemap.error);
    return discoverPublicCatalogSources(speciesData, sitemap.pages, baseline, aliases, { fetchImpl, timeoutMs });
  };
  try { return await read(false); }
  catch (error) {
    const issues = error.actual;
    // Do not retry conflicting identities, missing source data, or a broad outage.
    if (!(error instanceof assert.AssertionError) || !Array.isArray(issues) || issues.length < 1
        || issues.length > 3 || !issues.every(issue => issue?.code === "missing-species-page" && prior.has(issue.slug))) throw error;
    warn(`Öffentliche Artseite vorübergehend nicht bestätigt; erneute vollständige Quellprüfung: ${issues.map(issue => issue.slug).join(", ")}`);
    await pause(2_000);
    // New evidence only: re-fetch the Sitemap and discard all partial reads from the first pass.
    return read(true);
  }
}

export async function readPublicCatalogBaseline({ fetchImpl = globalThis.fetch } = {}) {
  const manifestBytes = await readPublic(manifestUrl, PUBLIC_APP_CATALOG_MANIFEST_MAX_BYTES, "application/json", { fetchImpl, allowMissing: true });
  if (manifestBytes === null) {
    const bytes = await readBundledSpeciesCatalog(fileURLToPath(new URL("../../", import.meta.url)));
    const catalog = JSON.parse(bytes);
    assert.ok(catalog.schemaVersion === 1 && catalog.generatedAt === BUNDLED_SPECIES_SOURCE.generatedAt
      && catalog.species.length === BUNDLED_SPECIES_SOURCE.speciesCount, "Der geprüfte App-Anfangsbestand passt nicht zu seinem Nachweis.");
    return { source: "bundled", sha256: BUNDLED_SPECIES_SOURCE.sha256, catalog };
  }
  const manifest = decodePublicAppCatalogManifest(manifestBytes);
  const catalogUrl = new URL(`${manifest.catalogSha256}.json`, manifestUrl);
  const bytes = await readPublic(catalogUrl, manifest.catalogBytes, "application/json", { fetchImpl });
  return { source: "published", sha256: manifest.catalogSha256, catalog: decodePublicAppCatalogPayload(bytes, manifest) };
}

export function verifyPublicCatalogCandidate({ manifestBytes, catalogBytes, expectedBaselineSha256, checkoutCatalogSha256, currentRelease }) {
  assert.ok(typeof expectedBaselineSha256 === "string" && catalogDigest.test(expectedBaselineSha256),
    "Die Prüfsumme der freigegebenen Ausgangsfassung fehlt oder ist ungültig.");
  const { decision, bytes, manifest: currentManifest } = currentRelease;
  assert.equal(decision.baseline.sha256, expectedBaselineSha256,
    "Die öffentliche Ausgangsfassung hat sich seit der Vorbereitung geändert. Bitte einen neuen Kandidaten prüfen.");
  assert.equal(checkoutCatalogSha256, decision.baseline.source === "bundled" ? null : expectedBaselineSha256,
    "Im Git-Zielstand liegt eine andere App-Katalogfassung. Bitte den laufenden Veröffentlichungsstand prüfen.");
  assert.equal(decision.status, "candidate", "Die öffentliche Katalogprüfung ergibt keinen zu veröffentlichenden Kandidaten mehr.");

  const manifest = decodePublicAppCatalogManifest(manifestBytes);
  const candidate = decodePublicAppCatalogPayload(catalogBytes, manifest);
  const current = decodePublicAppCatalogPayload(bytes, currentManifest);
  assert.ok(Date.parse(candidate.generatedAt) <= Date.parse(current.generatedAt)
    && Date.parse(candidate.generatedAt) > Date.parse(decision.baseline.generatedAt),
    "Der Zeitpunkt des Kandidaten passt nicht zur öffentlich geprüften Ausgangsfassung.");
  assert.ok(isDeepStrictEqual(candidate.species, current.species),
    "Die öffentlichen Artinhalte oder Medien haben sich seit der Vorbereitung geändert. Bitte einen neuen Kandidaten prüfen.");
  return { status: "verified-candidate", catalogSha256: manifest.catalogSha256, revision: manifest.revision,
    speciesCount: manifest.speciesCount, baselineSha256: decision.baseline.sha256 };
}

async function readPublicCatalogCandidate(directory) {
  assert.ok((await lstat(directory)).isDirectory(), "Der Katalogkandidat muss in einem regulären Ordner liegen.");
  const read = async (filename, maximum) => {
    const filepath = path.join(directory, filename);
    const info = await lstat(filepath);
    assert.ok(info.isFile() && info.size > 0 && info.size <= maximum, `Ungültige Datei im Katalogkandidaten: ${filename}`);
    return readFile(filepath);
  };
  const manifestBytes = await read("manifest.json", PUBLIC_APP_CATALOG_MANIFEST_MAX_BYTES);
  const manifest = decodePublicAppCatalogManifest(manifestBytes), filename = `${manifest.catalogSha256}.json`;
  assert.deepEqual((await readdir(directory)).sort(), [filename, "manifest.json"].sort(),
    "Der Katalogkandidat muss genau aus Freigabedatei und gebundener Katalogdatei bestehen.");
  const catalogBytes = await read(filename, manifest.catalogBytes);
  return { manifestBytes, catalogBytes };
}

async function readGitCatalogSha256(commit) {
  const directory = "mobile/catalog", manifestPath = `${directory}/manifest.json`;
  const tracked = (await readGit(["ls-tree", "-z", "--name-only", commit, "--", directory])).toString("utf8");
  if (!tracked) return null;
  const manifest = decodePublicAppCatalogManifest(await readGit(["show", `${commit}:${manifestPath}`]));
  const payload = await readGit(["show", `${commit}:${directory}/${manifest.catalogSha256}.json`], manifest.catalogBytes + 1);
  decodePublicAppCatalogPayload(payload, manifest);
  return manifest.catalogSha256;
}

async function readPublicSpeciesAliases(commit, maximum) {
  const filename = PUBLIC_SPECIES_ALIASES_FILE;
  const listed = await readGit(["ls-tree", "-z", "--name-only", commit, "--", filename]);
  const [published, tracked] = await Promise.all([
    readPublic(new URL(filename, pagesRoot), maximum, "application/json", { allowMissing: true }),
    listed.length ? readGit(["show", `${commit}:${filename}`], maximum) : null,
  ]);
  assert.ok(published === null ? tracked === null : tracked && published.equals(tracked),
    "Pages und Git enthalten unterschiedliche Artadressenregister.");
  return { value: validatePublicSpeciesAliases(published === null ? undefined : JSON.parse(published)), bytes: published };
}

async function prepareFromPublicSources({ verifyUnchangedMedia = false, newSpeciesPublishedAt } = {}) {
  const assetsRoot = fileURLToPath(new URL("../../species-assets/", import.meta.url));
  const filenames = ["speciesData.json", "species_list.json", "species-assets-overrides.json", "fehlende_elemente_report.json"];
  const inputLimit = 4 * 1024 * 1024;
  const commit = (await readGit(["rev-parse", "--verify", "HEAD^{commit}"])).toString("utf8").trim();
  const sitemapService = createWebsiteSpeciesPagesService({ timeoutMs: 20_000, fetchImpl: fetchPublicCatalogSource });
  const [inputs, initialSitemap, baseline, checkoutCatalogSha256, aliases] = await Promise.all([
    Promise.all(filenames.map(async name => {
      const [published, tracked] = await Promise.all([
        readPublic(new URL(name, pagesRoot), inputLimit, "application/json"),
        readGit(["show", `${commit}:${name}`], inputLimit),
      ]);
      assert.ok(published.equals(tracked), `Pages und der geprüfte Git-Stand enthalten unterschiedliche Daten: ${name}.`);
      return published;
    })),
    sitemapService.snapshot(),
    readPublicCatalogBaseline(),
    readGitCatalogSha256(commit),
    readPublicSpeciesAliases(commit, inputLimit),
  ]);
  assert.equal(checkoutCatalogSha256, baseline.source === "published" ? baseline.sha256 : null,
    "Die öffentliche Katalogfassung und der geprüfte Git-Stand stimmen nicht überein.");
  const [sourceSpeciesData, speciesList, mediaRegistry, missingMediaReport] = inputs.map(bytes => JSON.parse(bytes));
  const { speciesData, pending, pages } = await confirmPublicCatalogDiscovery(sourceSpeciesData, baseline.catalog, aliases.value,
    { readSitemap: options => options.refresh ? sitemapService.snapshot(options) : initialSitemap });
  await verifyInParallel(Object.values(aliases.value.species), async record => {
    assert.ok(await verifyWebsiteSpeciesAlias(record, { fetchImpl: fetchPublicCatalogSource }),
      `Die alte Website-Adresse leitet nicht direkt auf die geprüfte Artseite weiter: ${record.catalogUrl}`);
  });
  const snapshot = await exportSpeciesCatalog({ speciesData, speciesList, pages, assetsRoot, missingMediaReport });
  const overviewTexts = await readPublicCatalogOverviewTexts(pages);
  const release = await buildPublicCatalogRelease({ snapshot, speciesData, pages, mediaRegistry, missingMediaReport, baseline, commit, verifyUnchangedMedia,
    publicAliases: aliases.value, newSpeciesPublishedAt, overviewTexts,
    async verifyMedia(media) {
      const bytes = await readPublic(media.url, media.bytes, media.mimeType, { pinned: media.pinned === true });
      assert.ok(bytes.length === media.bytes && digest(bytes) === media.sha256,
        `Veröffentlichte Medienbytes weichen vom Export ab: ${media.id}`);
    },
    async verifyGalleryPhoto(url) {
      const bytes = await readPublic(url, 32 * 1024 * 1024, ["image/jpeg", "image/png", "image/webp"]);
      assert.ok(bytes.length > 0, `Öffentliches Galeriefoto ist leer: ${url}`);
    } });
  assert.equal((await readGit(["rev-parse", "--verify", "HEAD^{commit}"])).toString("utf8").trim(), commit,
    "Der Git-Zielstand hat sich während der Prüfung geändert.");
  if (aliases.bytes !== null) { filenames.push(PUBLIC_SPECIES_ALIASES_FILE); inputs.push(aliases.bytes); }
  return { release, pending, filenames, inputs, pages, commit, checkoutCatalogSha256 };
}

async function stageFromPublicSources({ verifyUnchangedMedia }) {
  const { release, pending, filenames, inputs, pages, commit } = await prepareFromPublicSources({ verifyUnchangedMedia });
  const directory = tmpdir();
  const { bytes, manifest, decision, parity, ...checks } = release;
  if (decision.status === "candidate") {
    const payload = path.join(directory, "catalog");
    await mkdir(payload);
    await writeFile(path.join(payload, `${manifest.catalogSha256}.json`), bytes, { flag: "wx" });
    await writeFile(path.join(payload, "manifest.json"), jsonBytes(manifest), { flag: "wx" });
  }
  await writeFile(path.join(directory, "public-catalog-check.json"), jsonBytes({ ...decision, manifest, parity, ...checks,
    sourceCommit: commit,
    pendingWebsiteSpecies: pending,
    publicSources: Object.fromEntries(filenames.map((name, index) => [name, digest(inputs[index])])),
    pages: [...pages].map(([slug, { url, sha256, checkedAt, overviewUrl }]) => ({ slug, url, sha256, checkedAt, ...(overviewUrl && { overviewUrl }) })) }), { flag: "wx" });
  process.stdout.write(JSON.stringify({ directory, ...decision, ...manifest, sourceCommit: commit, mediaChecked: checks.publishedMediaChecked,
    pinnedMediaChecked: checks.pinnedMediaChecked, metadataChecked: checks.publishedMetadataChecked,
    reusedMedia: checks.reusedMedia, gallerySourcesChecked: checks.gallerySourcesChecked,
    spectrograms: checks.spectrograms, galleryImages: parity.galleryImagesChecked,
    pendingWebsiteSpecies: pending.length }) + "\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.length === 1 && ["--scheduled", "--full-media-check"].includes(args[0])) {
    await stageFromPublicSources({ verifyUnchangedMedia: args[0] === "--full-media-check" });
  }
  else {
    const [mode, directory, expectedBaselineSha256] = args;
    assert.ok(args.length === 3 && mode === "--verify-candidate" && catalogDigest.test(expectedBaselineSha256),
      "Aufruf: node mobile/tool/stage-public-catalog.mjs --verify-candidate <Katalogordner> <SHA-256 der Ausgangsfassung>");
    const candidate = await readPublicCatalogCandidate(directory);
    const { generatedAt } = decodePublicAppCatalogManifest(candidate.manifestBytes);
    const { release: currentRelease, checkoutCatalogSha256 } = await prepareFromPublicSources({ newSpeciesPublishedAt: generatedAt });
    process.stdout.write(`${JSON.stringify(verifyPublicCatalogCandidate({ ...candidate, expectedBaselineSha256, checkoutCatalogSha256, currentRelease }))}\n`);
  }
}
