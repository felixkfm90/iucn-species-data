import { check, clone, fingerprint, https, slug, text } from "./contract.mjs";
import { currentPageSectionId, editableDocument } from "./model.mjs";
import { CURRENT_PAGE_TEMPLATE_ID, LEGACY_PAGE_TEMPLATE_ID, getPageTemplate } from "./templates.mjs";
import { captureSpeciesPages } from "../species-content/capture.mjs";
import { verifyWebsiteSpeciesAlias } from "../species-content/public-identity.mjs";
import { speciesRubricId } from "../shared-project/species-rubrics.mjs";
import { createWebsiteSpeciesPagesService } from "../website-species-pages.mjs";
import { IMAGE_DECODE_LIMITS } from "../../scripts/image-validation.mjs";
import { normalizeWebsiteImageUrl, normalizeWebsitePageUrl, observeWebsitePublicFluidGrid, observeWebsitePublicHtmlIdentity,
  observeWebsitePublicTextBlocks, parseWebsiteAltPage, parseWebsiteEditorialPage, websiteTextBlockIdentity,
  parseWebsiteSpeciesOverviewCard, parseWebsiteSpeciesPresentation, websiteCrawlerExcluded } from "../website-alt-parser.mjs";

const legacyLabels = new Map([
  ["allgemein", "general"], ["aussehen", "appearance"], ["verbreitung", "distribution"], ["lebensraum", "habitat"],
  ["fortpflanzung", "reproduction"], ["brut", "reproduction"], ["entwicklung", "development"], ["nahrung", "food"],
  ["besonderheiten", "features"], ["beobachtungstipp", "observation"], ["beobachtungstipps", "observation"], ["verbreitungskarte", "map"],
]);
const labelKey = title => title?.trim().toLowerCase();
const imageId = source => `website-image-${fingerprint(source).slice(0, 32)}`;
const TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const IMAGE_LIMIT = IMAGE_DECODE_LIMITS.bytes;
export const WEBSITE_OVERVIEW_WARNING = "Die Website liefert für die Regionskachel keine eindeutige Zuordnung. Übersichtsbild, Fokus und Kurztext bleiben im Entwurf bearbeitbar.";

function blocksFor(paragraphs) {
  const blocks = [];
  for (const part of paragraphs) {
    if (part.kind === "list-item") {
      const previous = blocks.at(-1);
      if (previous?.type === "bullet-list" && previous.items.length < 100) previous.items.push(part.text);
      else blocks.push({ type: "bullet-list", items: [part.text] });
    } else blocks.push({ type: "paragraph", text: part.text });
  }
  return blocks;
}

export function parsePublishedSpeciesPage({ url, html }, speciesId) {
  return publishedSpeciesArticle({ url, html }, speciesId, observeWebsitePublicHtmlIdentity(html)).observation;
}

function publishedSpeciesArticle({ url, html }, speciesId, identity, options) {
  const path = new URL(url).pathname;
  check(path.endsWith(`/${speciesId}`) && /^\/wildlife\/[a-z0-9-]+\/[a-z0-9-]+$/.test(path)
    && identity.canonicalUrl && normalizeWebsitePageUrl(identity.canonicalUrl) === url,
  "website_identity_changed", "Die öffentliche Seite konnte dieser Art nicht eindeutig zugeordnet werden.", 409);
  const editorial = parseWebsiteEditorialPage(html, url, options), inventory = parseWebsiteAltPage(html, url);
  check(editorial.complete && editorial.blocks.length > 0 && editorial.gallerySources.length <= 200,
    "website_page_incomplete", "Die Textblöcke oder Bilder der öffentlichen Artseite konnten nicht vollständig gelesen werden.", 409);
  const images = editorial.gallerySources.map(source => {
    const image = inventory.images.find(item => item.sourceUrl === source && item.context === "content" && item.kind === "image");
    check(image && image.altVariants.length === 1 && image.captionVariants.length <= 1 && (image.attributionVariants?.length ?? 0) <= 1,
      "website_page_incomplete", "Für ein Galeriebild gibt es widersprüchliche Texte oder Quellenangaben.", 409);
    return { id: imageId(source), source, alt: text(image.alt, 3000, true), caption: text(image.caption || "", 3000, true),
      attribution: text(image.attributionVariants?.[0] || "", 8000, true) };
  });
  const presentation = parseWebsiteSpeciesPresentation(html, url, editorial.gallerySources);
  const warnings = [];
  if (!presentation.overview) warnings.push(WEBSITE_OVERVIEW_WARNING);
  const toPlacement = (item, overview) => {
    if (!item) return null;
    const image = images.find(image => image.source === item.source);
    if (!image) {
      warnings.push("Das Titelbild ist kein Galeriefoto. Das bisherige Titelbild bleibt erhalten, soweit es im Entwurf vorhanden ist.");
      return null;
    }
    return { imageId: image.id, x: item.x, y: item.y, ...(overview && { text: text(item.text, 1500, true) }) };
  };
  const sections = editorial.sections.map(({ heading, level, paragraphs }) => ({ heading, level, blocks: blocksFor(paragraphs) }));
  const titleEntry = sections.find(section => section.level && section.level <= 3 && section.heading);
  const title = text(titleEntry?.heading || identity.title.replace(/\s+[–—|]\s+FN Wildlife\s*&\s*Travel\s*$/iu, "").trim(), 300);
  const observation = { url, parentPath: path.slice(0, path.lastIndexOf("/")), title,
    sections: sections.filter(section => section !== titleEntry), introduction: titleEntry?.blocks || [], images,
    presentation: { hero: toPlacement(presentation.hero, false), overview: toPlacement(presentation.overview, true) },
    warnings };
  return { observation, nativeGallery: editorial.nativeGallery ?? null,
    ...(typeof editorial.nativeGalleryShowCaptions === "boolean" && { nativeGalleryShowCaptions: editorial.nativeGalleryShowCaptions }) };
}

export function websiteDraftFields(observation, speciesId, prior = null, { templateId = prior?.templateId || LEGACY_PAGE_TEMPLATE_ID } = {}) {
  const previous = prior ? editableDocument(prior) : null;
  const template = getPageTemplate(templateId);
  const currentRubrics = template.id === CURRENT_PAGE_TEMPLATE_ID;
  const upgrading = currentRubrics && previous && previous.templateId !== template.id;
  const priorSections = new Map(previous?.sections.map(section => [upgrading ? currentPageSectionId(section) : section.id, section]));
  const sections = template.sections.map(({ id, title }) => ({
    id, title, requested: false, blocks: [], sources: clone(priorSections.get(id)?.sources || []),
  }));
  const introduction = clone(observation.introduction), byId = new Map(sections.map(section => [section.id, section]));
  let active = null;
  for (const section of observation.sections) {
    const targetId = currentRubrics ? speciesRubricId(section.heading) : legacyLabels.get(labelKey(section.heading));
    const target = section.heading && (byId.get(targetId)
      || sections.find(item => labelKey(item.title) === labelKey(section.heading)));
    if (target && !target.requested) {
      active = target;
      active.title = section.heading;
      active.requested = true;
      active.blocks.push(...clone(section.blocks));
    } else {
      const destination = active?.blocks || introduction;
      if (section.heading) destination.push({ type: "heading", level: section.level === 6 ? 6 : 5, text: section.heading });
      destination.push(...clone(section.blocks));
    }
  }
  for (const section of sections.filter(item => !item.requested)) {
    const priorSection = priorSections.get(section.id);
    if (priorSection?.requested === false) {
      section.title = priorSection.title;
      if (!currentRubrics) section.blocks = priorSection.blocks;
    }
  }
  const images = observation.images.map(({ id, alt, caption }) => ({ id, alt, caption, decorative: false }));
  const presentation = clone(observation.presentation);
  for (const role of ["hero", "overview"]) {
    const placement = previous?.presentation?.[role];
    if (!presentation[role] && placement && images.some(image => image.id === placement.imageId)) presentation[role] = clone(placement);
  }
  const source = { id: "public-fn-artseite", label: "Öffentliche FN-Artseite", url: observation.url, sha256: fingerprint(observation) };
  return { templateId: template.id, slug: speciesId, parentPath: observation.parentPath, title: observation.title, introduction, sections,
    images,
    galleryRequested: observation.images.length > 0,
    sources: [...(previous?.sources || []).filter(item => item.id !== source.id), source],
    presentation };
}

/** Squarespace can serve a complete WebP frame with a malformed EXIF block. Keep its image chunks intact. */
export function withoutWebsiteWebpExif(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 20 || bytes.length > IMAGE_LIMIT
    || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP"
    || bytes.readUInt32LE(4) + 8 !== bytes.length) return null;
  const chunks = [];
  let position = 12, exifCount = 0, extended = false;
  while (position + 8 <= bytes.length) {
    if (chunks.length > 512 || exifCount > 1) return null;
    const kind = bytes.toString("ascii", position, position + 4);
    const length = bytes.readUInt32LE(position + 4);
    const end = position + 8 + length + length % 2;
    if (end > bytes.length) return null;
    const chunk = bytes.subarray(position, end);
    if (kind === "EXIF") {
      exifCount++;
    } else if (kind === "VP8X") {
      if (position !== 12 || length !== 10 || (chunk[8] & 0x08) === 0) return null;
      const header = Buffer.from(chunk);
      header[8] &= ~0x08;
      extended = true;
      chunks.push(header);
    } else {
      chunks.push(chunk);
    }
    position = end;
  }
  if (position !== bytes.length || !extended || exifCount !== 1) return null;
  const result = Buffer.concat([bytes.subarray(0, 12), ...chunks]);
  result.writeUInt32LE(result.length - 8, 4);
  return result;
}

async function captureExactPublicPage(speciesId, url, fetchImpl, signal, timeoutMs) {
  signal?.throwIfAborted();
  const result = await captureSpeciesPages(new Map([[speciesId, url]]), { timeoutMs, concurrency: 1,
    async fetchImpl(address, request) {
      const response = await fetchImpl(address, { ...request, cache: "no-store",
        signal: signal ? AbortSignal.any([signal, request.signal]) : request.signal });
      const valid = response?.status === 200 && response.url === url && response.redirected === false
        && response.type !== "opaqueredirect" && ["location", "www-authenticate", "proxy-authenticate"].every(name => !response.headers.has(name))
        && !websiteCrawlerExcluded(response.headers.get("x-robots-tag"));
      if (!valid) {
        void response?.body?.cancel().catch(() => {});
        check(false, "website_page_unavailable", "Die öffentliche Zielseite antwortet nicht direkt als Artseite.", 409);
      }
      return response;
    },
  });
  signal?.throwIfAborted();
  return result.pages.get(speciesId);
}

async function readBoundPublicArticle(speciesId, url, fetchImpl, { expectedCollectionId, signal } = {}) {
  const captured = await captureExactPublicPage(speciesId, url, fetchImpl, signal, 15000);
  check(captured, "website_page_unavailable", "Die öffentliche Artseite antwortet gerade nicht direkt und lesbar.", 409);
  let identity;
  try { identity = observeWebsitePublicHtmlIdentity(captured.html); }
  catch { check(false, "website_identity_changed", "Die öffentliche HTML-Seitenkennung ist nicht eindeutig.", 409); }
  check(identity.collectionId && identity.canonicalUrl === url && !identity.robotsExcluded
    && (expectedCollectionId === undefined || identity.collectionId === expectedCollectionId),
  "website_identity_changed", "Die öffentliche Artseite stimmt nicht mit der Adresse und Squarespace-Seitenkennung überein.", 409);
  return { captured, identity };
}

async function readPublicRegionOverview(speciesId, article, fetchImpl, signal) {
  const { observation, collectionId } = article;
  const regionUrl = new URL(observation.parentPath, observation.url).href;
  const regional = await captureExactPublicPage(speciesId, regionUrl, fetchImpl, signal, 8000);
  if (!regional) return null;
  try {
    const identity = observeWebsitePublicHtmlIdentity(regional.html);
    if (!identity.collectionId || identity.collectionId === collectionId || identity.canonicalUrl !== regionUrl || identity.robotsExcluded) return null;
    const card = parseWebsiteSpeciesOverviewCard(regional.html, regionUrl, observation.url, { requireUnambiguous: true });
    const selected = card && observation.images.find(image => image.source === card.source);
    return selected && card.text.length <= 1500
      ? { url: regionUrl, collectionId: identity.collectionId, imageId: selected.id, x: card.x, y: card.y, text: text(card.text, 1500, true) }
      : null;
  } catch { return null; }
}

export function createPublishedSpeciesPageReader({ fetchImpl = globalThis.fetch,
  sitemap = createWebsiteSpeciesPagesService({ fetchImpl }) } = {}) {
  return Object.freeze({
    async observeExistingTarget(speciesId, boundUrl, { publicSlug = speciesId, expectedPath, expectedCollectionId, signal,
      includeRegionOverview = true, fluidGridTarget } = {}) {
      slug(speciesId);
      slug(publicSlug);
      const pathMatches = path => typeof path === "string" && /^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(path)
        && path.endsWith(`/${publicSlug}`);
      check(expectedPath === undefined ? boundUrl !== undefined : pathMatches(expectedPath),
        "website_identity_changed", "Für die Art muss der genaue freigegebene Websitepfad vorliegen.", 409);
      check(expectedCollectionId === undefined || typeof expectedCollectionId === "string" && /^[a-f0-9]{24}$/u.test(expectedCollectionId),
        "website_identity_changed", "Die gespeicherte Squarespace-Seitenkennung ist ungültig.", 409);
      signal?.throwIfAborted();
      if (boundUrl === undefined) {
        const snapshot = await sitemap.snapshot({ refresh: true });
        signal?.throwIfAborted();
        check(snapshot.status === "ready", "website_page_unavailable", "Die öffentliche Seitenliste ist gerade nicht überprüfbar.", 409);
        const candidates = snapshot.pages.filter(page => page.slug === publicSlug);
        check(candidates.length === 1, "website_identity_changed", "Die Art hat keine eindeutige Adresse in der öffentlichen Seitenliste.", 409);
        boundUrl = candidates[0].url;
      }
      let url, path;
      try { url = normalizeWebsitePageUrl(boundUrl); path = new URL(url).pathname; } catch { /* Checked below. */ }
      check(pathMatches(path) && url === boundUrl && (expectedPath === undefined || path === expectedPath),
        "website_identity_changed", "Für die Art muss die genaue veröffentlichte FN-Adresse vorliegen.", 409);
      const { captured, identity } = await readBoundPublicArticle(speciesId, url, fetchImpl, { expectedCollectionId, signal });
      let observation, nativeGallery, nativeGalleryShowCaptions, textBlocks;
      try {
        ({ observation, nativeGallery, nativeGalleryShowCaptions } = publishedSpeciesArticle(captured, publicSlug, identity, { requireDistinctGalleryImages: true }));
        textBlocks = observeWebsitePublicTextBlocks(captured.html);
      } catch {
        check(false, "website_page_incomplete", "Die öffentlichen Texte oder Medien der Artseite sind nicht eindeutig lesbar.", 409);
      }
      const binding = { url, collectionId: identity.collectionId, observation, textBlocks };
      const regionOverview = includeRegionOverview && observation.images.length
        ? await readPublicRegionOverview(speciesId, binding, fetchImpl, signal) : null;
      const { hero: heroSource } = parseWebsiteSpeciesPresentation(captured.html, url, observation.images.map(image => image.source));
      const publicBinding = { ...binding, browserTitle: identity.title, heroSource };
      const fluidGrid = fluidGridTarget && observeWebsitePublicFluidGrid(captured.html, fluidGridTarget);
      return { ...publicBinding, fingerprint: fingerprint({ ...publicBinding, textBlocks: textBlocks.map(websiteTextBlockIdentity) }), regionOverview, nativeGallery,
        ...(fluidGridTarget && { fluidGrid }),
        ...(typeof nativeGalleryShowCaptions === "boolean" && { nativeGalleryShowCaptions }) };
    },
    async observe(speciesId, boundUrl, { publicSlug = speciesId, originalUrl } = {}) {
      const snapshot = await sitemap.snapshot({ knownSlugs: [speciesId, publicSlug] });
      let entries = snapshot.pages.filter(page => page.slug === speciesId), observedSlug = speciesId;
      if (publicSlug !== speciesId && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(publicSlug)) {
        const prior = originalUrl || boundUrl;
        const targets = snapshot.pages.filter(page => page.slug === publicSlug);
        if (originalUrl && originalUrl === boundUrl && new URL(originalUrl).pathname.endsWith(`/${publicSlug}`)) {
          observedSlug = publicSlug;
          entries = targets;
        } else if (prior && new URL(prior).pathname.endsWith(`/${speciesId}`)) {
          const fallback = new URL(prior);
          fallback.pathname = `${fallback.pathname.slice(0, fallback.pathname.lastIndexOf("/") + 1)}${publicSlug}`;
          const target = targets.length === 1 ? normalizeWebsitePageUrl(targets[0].url) : fallback.href;
          if (targets.length <= 1 && await verifyWebsiteSpeciesAlias({ catalogUrl: prior, url: target }, { fetchImpl }).catch(() => false)) {
            observedSlug = publicSlug;
            boundUrl = target;
            entries = targets;
          }
        }
      }
      check(snapshot.status === "ready" || boundUrl || entries.length, "website_page_unavailable", "Die öffentliche Website konnte gerade nicht eindeutig geprüft werden.", 409);
      const urls = [...new Set([...entries.map(entry => entry.url), ...(boundUrl ? [boundUrl] : [])].map(normalizeWebsitePageUrl))];
      if (urls.length === 0) {
        check(!snapshot.uncheckedSlugs?.includes(observedSlug), "website_page_unavailable", "Die öffentliche Regionsseite konnte gerade nicht eindeutig geprüft werden.", 409);
        return null;
      }
      check(urls.length === 1, "website_identity_changed", "Für diese Art sind mehrere öffentliche FN-Adressen vorhanden. Bitte die Zuordnung prüfen.", 409);
      const [url] = urls;
      check(new URL(url).pathname.endsWith(`/${observedSlug}`), "website_identity_changed", "Die gespeicherte Websiteadresse gehört zu einer anderen Art.", 409);
      const { captured, identity } = await readBoundPublicArticle(speciesId, url, fetchImpl);
      const { observation } = publishedSpeciesArticle(captured, observedSlug, identity);
      if (!observation.presentation.overview && observation.images.length) {
        const overview = await readPublicRegionOverview(speciesId, { observation, collectionId: identity.collectionId }, fetchImpl);
        if (overview) {
          const { imageId, x, y, text } = overview;
          observation.presentation.overview = { imageId, x, y, text };
          observation.warnings = observation.warnings.filter(warning => warning !== WEBSITE_OVERVIEW_WARNING);
        }
      }
      return { ...observation, collectionId: identity.collectionId };
    },
    async readImage(source, maximum = IMAGE_LIMIT, variant = "1500w", { signal } = {}) {
      const url = new URL(https(normalizeWebsiteImageUrl(source)));
      check(["1500w", "original", "1000w"].includes(variant), "website_image_unavailable",
        "Für das Galeriebild wurde keine gültige Bildfassung gewählt.", 409);
      if (url.hostname === "images.squarespace-cdn.com") url.searchParams.set("format", variant);
      const limit = Math.min(maximum, IMAGE_LIMIT);
      const timeout = AbortSignal.timeout(15000);
      const response = await fetchImpl(url.href, { redirect: "error", credentials: "omit", cache: "no-store",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { Accept: "image/jpeg,image/png,image/webp" } });
      const reader = response.body?.getReader(), parts = [];
      let length = 0;
      try {
        check(response.status === 200 && !response.redirected && (!response.url || response.url === url.href)
          && TYPES.has(response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()) && reader,
        "website_image_unavailable", "Ein Galeriefoto ist nicht als öffentliche Bilddatei abrufbar.", 409);
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          length += part.value.byteLength;
          check(length <= limit, "website_image_overflow", "Die Galeriebilder überschreiten den Speicherrahmen für diese Übernahme.", 413);
          parts.push(Buffer.from(part.value));
        }
        check(length > 0, "website_image_unavailable", "Ein Galeriefoto enthält keine lesbaren Bilddaten.", 409);
        return Buffer.concat(parts, length);
      } finally {
        if (reader) {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
    },
  });
}
