import { isProxy } from 'node:util/types';
import { canonicalWebsiteImageSource, normalizeWebsitePageUrl, websiteTextBlockIdentity } from '../website-alt-parser.mjs';
import { websiteAltCaptionMatchesText } from '../website-alt-policy.mjs';
import { check, fingerprint } from './contract.mjs';
import { pageAuthoringTargetPath } from './model.mjs';

const pathPattern = /^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const collectionPattern = /^[a-f0-9]{24}$/u;
const publicItemPattern = /^[a-z0-9_-]{1,80}$/iu;
const assetPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/u;
const squarespaceLibraryPath = /^\/content\/v1\/67556be0338df718ea064210\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/[^/]+$/u;
const mimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const imageExtensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const uploadedName = /^fn-[a-f0-9]{24}-([1-9][0-9]{0,2})\.(?:jpg|png|webp)$/u;
const planKeys = ['schemaVersion', 'target', 'order', 'beforeFingerprint', 'surroundingsFingerprint', 'assets', 'planFingerprint'];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const pattern = (value, expression) => typeof value === 'string' && expression.test(value);
const equal = (left, right) => fingerprint(left) === fingerprint(right);
const usageId = source => `website-image-${fingerprint(source).slice(0, 32)}`;
const valid = condition => check(condition, 'website_gallery_reorder_invalid', 'Die Galeriereihenfolge gehört nicht eindeutig zum bestätigten Auftrag.', 409);
const unchanged = condition => check(condition, 'website_gallery_reorder_drift', 'Die öffentliche Galerie oder andere beobachtete Inhalte haben sich seit der Prüfung geändert.', 409);

function exactRecord(value, keys) {
  if (!value || typeof value !== 'object' || isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const properties = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(properties).length === keys.length && keys.every(key => properties[key]?.enumerable
    && Object.hasOwn(properties[key], 'value'));
}

function canonicalGalleryAsset(source) {
  if (typeof source !== 'string' || source.length > 4096) return null;
  try {
    const url = new URL(source);
    return url.origin === 'https://images.squarespace-cdn.com' && !url.search && canonicalWebsiteImageSource(source) === source
      ? squarespaceLibraryPath.exec(url.pathname)?.[1] ?? null : null;
  } catch { return null; }
}

export function websiteGalleryUploadFileName({ id, sha256, mimeType }, ordinal) {
  if (!pattern(id, assetPattern) || !digest(sha256) || !Object.hasOwn(imageExtensions, mimeType)
      || !Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > 200) return null;
  return `fn-${fingerprint([id, sha256]).slice(0, 24)}-${ordinal}.${imageExtensions[mimeType]}`;
}

export function matchesWebsiteGalleryUsage(source, documentImage) {
  if (typeof source !== 'string' || !documentImage || !canonicalGalleryAsset(source)) return false;
  if (documentImage.id === usageId(source)) return true;
  const fileName = new URL(source).pathname.split('/').at(-1), ordinal = uploadedName.exec(fileName)?.[1];
  const { sha256, mimeType } = documentImage.asset ?? {};
  return Boolean(ordinal && fileName === websiteGalleryUploadFileName({ id: documentImage.id, sha256, mimeType }, Number(ordinal)));
}

function galleryRows(target, { minimumImages = 2 } = {}) {
  const { url, collectionId, nativeGallery } = target ?? {};
  let path;
  try { if (normalizeWebsitePageUrl(url) === url) path = new URL(url).pathname; }
  catch { return null; }
  const { sectionId, items } = nativeGallery ?? {};
  if (!pathPattern.test(path ?? '') || !pattern(collectionId, collectionPattern) || !pattern(sectionId, collectionPattern)
      || !Array.isArray(items) || items.length < minimumImages || items.length > 200) return null;
  const byItem = new Map(), squarespaceAssets = new Set();
  for (const item of items) {
    if (!exactRecord(item, ['itemId', 'source'])) return null;
    const { itemId, source } = item, asset = canonicalGalleryAsset(source);
    if (!pattern(itemId, publicItemPattern) || !asset || byItem.has(itemId) || squarespaceAssets.has(asset)) return null;
    byItem.set(itemId, { itemId, source });
    squarespaceAssets.add(asset);
  }
  return { path, sectionId, byItem };
}

function qualifiedAsset(asset, itemId) {
  return exactRecord(asset, ['itemId', 'assetId', 'sha256', 'bytes', 'mimeType']) && asset.itemId === itemId
    && pattern(asset.assetId, assetPattern) && digest(asset.sha256) && Number.isSafeInteger(asset.bytes)
    && asset.bytes > 0 && asset.bytes <= 32 * 1024 * 1024 && mimeTypes.has(asset.mimeType);
}

function documentAsset(image, itemId) {
  const { id, sha256, bytes, mimeType } = image?.asset ?? {};
  return { itemId, assetId: image?.assetId === id ? id : null, sha256, bytes, mimeType };
}

/** Validate a retained order and, when available, the exact approved draft media behind it. */
export function validateWebsiteGalleryReorderPlan(plan, { document } = {}) {
  valid(exactRecord(plan, planKeys) && plan.schemaVersion === 1 && exactRecord(plan.target, ['url', 'collectionId', 'nativeGallery'])
    && exactRecord(plan.target.nativeGallery, ['sectionId', 'items']) && digest(plan.beforeFingerprint)
    && digest(plan.surroundingsFingerprint) && digest(plan.planFingerprint));
  const rows = galleryRows(plan.target);
  valid(rows);
  const originalOrder = [...rows.byItem.keys()];
  const { order, assets, planFingerprint, ...body } = plan;
  valid(Array.isArray(order) && order.length === originalOrder.length && new Set(order).size === originalOrder.length
    && order.every(itemId => rows.byItem.has(itemId)) && order.some((itemId, index) => itemId !== originalOrder[index])
    && Array.isArray(assets) && assets.length === originalOrder.length && originalOrder.every((itemId, index) => qualifiedAsset(assets[index], itemId)));
  valid(fingerprint({ ...body, order, assets }) === planFingerprint);
  if (document !== undefined) {
    valid(document?.galleryRequested === true && pageAuthoringTargetPath(document) === rows.path
      && Array.isArray(document.images) && document.images.length === order.length);
    const byAsset = new Map(assets.map(asset => [asset.itemId, asset]));
    valid(order.every((itemId, index) => {
      const image = document.images[index], asset = documentAsset(image, itemId);
      return matchesWebsiteGalleryUsage(rows.byItem.get(itemId).source, image) && image.decorative === false
        && qualifiedAsset(asset, itemId) && equal(asset, byAsset.get(itemId));
    }));
  }
  return plan;
}

function point(value) { return Number.isFinite(value) && value >= 0 && value <= 1; }

function placement(value, images, isOverview) {
  if (value === null) return true;
  return images.has(value?.imageId) && point(value.x) && point(value.y)
    && (!isOverview || typeof value.text === 'string' && value.text.length <= 1500);
}

/** Public fingerprints retain all observed article content, including unsorted per-image texts. */
function publicGallery(target, { minimumImages = 2, retainedCount } = {}) {
  const rows = galleryRows(target, { minimumImages });
  if (!rows) return null;
  const { url, collectionId, browserTitle, observation, textBlocks, heroSource, regionOverview } = target;
  const { images, presentation, ...article } = observation ?? {};
  if (article.url !== url || article.parentPath !== rows.path.slice(0, rows.path.lastIndexOf('/')) || typeof article.title !== 'string'
      || !Array.isArray(article.sections) || !Array.isArray(article.introduction) || !Array.isArray(article.warnings)
      || !Array.isArray(textBlocks) || !textBlocks.length || typeof browserTitle !== 'string' || !digest(target.fingerprint)
      || !Array.isArray(images) || images.length !== rows.byItem.size) return null;
  const byUsage = new Map(), mapped = [...rows.byItem.values()];
  for (const [index, image] of images.entries()) {
    const { source, itemId } = mapped[index];
    if (!exactRecord(image, ['id', 'source', 'alt', 'caption', 'attribution']) || image.id !== usageId(source) || image.source !== source
        || byUsage.has(image.id) || ![image.alt, image.caption, image.attribution].every(value => typeof value === 'string')) return null;
    byUsage.set(image.id, { image, itemId });
  }
  if (!exactRecord(presentation, ['hero', 'overview']) || !placement(presentation.hero, byUsage, false)
      || !placement(presentation.overview, byUsage, true) || !placement(regionOverview, byUsage, true)) return null;
  if (regionOverview !== null && (!exactRecord(regionOverview, ['url', 'collectionId', 'imageId', 'x', 'y', 'text'])
      || regionOverview.url !== new URL(article.parentPath, url).href || !pattern(regionOverview.collectionId, collectionPattern)
      || regionOverview.collectionId === collectionId)) return null;
  if (heroSource !== null && (!exactRecord(heroSource, ['source', 'x', 'y']) || typeof heroSource.source !== 'string'
      || !point(heroSource.x) || !point(heroSource.y))) return null;
  if (presentation.hero !== null) {
    const { imageId, x, y } = presentation.hero;
    if (heroSource?.source !== byUsage.get(imageId).image.source || heroSource.x !== x || heroSource.y !== y) return null;
  }
  try {
    const stableTextBlocks = textBlocks.map(websiteTextBlockIdentity);
    if (fingerprint({ url, collectionId, browserTitle, observation, textBlocks: stableTextBlocks, heroSource }) !== target.fingerprint) return null;
    const surroundings = { url, collectionId, browserTitle, article, textBlocks: stableTextBlocks, heroSource, regionOverview, presentation,
      galleryImages: Object.fromEntries(images.slice(0, retainedCount ?? images.length).map(image => [image.id, image])) };
    return { ...rows, byUsage, surroundingsFingerprint: fingerprint(surroundings) };
  } catch { return null; }
}

function samePresentation(target, document) {
  const { hero, overview } = target.observation.presentation;
  const compare = (published, draft) => {
    if (!published || !draft) return (published ?? null) === (draft ?? null);
    const previous = target.observation.images.find(image => image.id === published.imageId);
    const image = document.images.find(image => image?.id === draft.imageId);
    return published.x === draft.x && published.y === draft.y && published.text === draft.text
      && matchesWebsiteGalleryUsage(previous?.source, image);
  };
  return compare(hero, document.presentation?.hero) && compare(target.regionOverview ?? overview, document.presentation?.overview);
}

function sameImageTexts(image, published) {
  return image?.decorative === false && image.alt === published.alt && (image.caption === published.caption
    || image.caption === image.alt && uploadedName.test(new URL(published.source).pathname.split('/').at(-1))
      && websiteAltCaptionMatchesText(published.caption, image.caption))
    && image.asset?.attribution === published.attribution;
}

// Each keyboard drop takes the next desired item left into its final position.
// Only a completed drop can leave a durable order.
function checkpointOrders(before, desired) {
  const order = [...before], checkpoints = [];
  for (const [to, item] of desired.entries()) {
    const from = order.indexOf(item, to);
    if (from === to) continue;
    order.splice(from, 1);
    order.splice(to, 0, item);
    checkpoints.push([...order]);
  }
  return checkpoints;
}

/** Prepare a permutation of existing native images. Upload, removal and content edits require their own approval. */
export function prepareWebsiteGalleryReorder({ target, document }) {
  const before = publicGallery(target);
  if (!before || document?.galleryRequested !== true || pageAuthoringTargetPath(document) !== before.path
      || !Array.isArray(document.images) || document.images.length !== before.byItem.size) return null;
  const marker = target.observation.presentation.overview;
  if (!samePresentation(target, document)) return null;
  const order = [], boundAssets = new Map();
  for (const image of document.images) {
    const matches = [...before.byUsage.values()].filter(published => matchesWebsiteGalleryUsage(published.image.source, image));
    const [published] = matches;
    if (matches.length !== 1 || boundAssets.has(published.itemId) || !sameImageTexts(image, published.image)) return null;
    const asset = documentAsset(image, published.itemId);
    if (!qualifiedAsset(asset, published.itemId)) return null;
    order.push(published.itemId);
    boundAssets.set(published.itemId, asset);
  }
  const originalOrder = [...before.byItem.keys()];
  if (order.every((id, index) => id === originalOrder[index])) return null;
  if (marker) {
    const markerItem = before.byUsage.get(marker.imageId).itemId, index = originalOrder.indexOf(markerItem);
    if (checkpointOrders(originalOrder, order).some(checkpoint => checkpoint[index] !== markerItem)) return null;
  }
  const { url, collectionId } = target;
  const body = { schemaVersion: 1, target: { url, collectionId, nativeGallery: { sectionId: before.sectionId, items: [...before.byItem.values()] } },
    order, beforeFingerprint: target.fingerprint, surroundingsFingerprint: before.surroundingsFingerprint,
    assets: originalOrder.map(itemId => boundAssets.get(itemId)) };
  return validateWebsiteGalleryReorderPlan({ ...body, planFingerprint: fingerprint(body) }, { document });
}

export { canonicalGalleryAsset as websiteGalleryCdnAsset, exactRecord as exactWebsiteGalleryRecord, galleryRows as websiteGalleryRows,
  publicGallery as readWebsiteGalleryObservation, documentAsset as websiteGalleryDocumentAsset, qualifiedAsset as isWebsiteGalleryAsset,
  sameImageTexts as matchesWebsiteGalleryImageTexts };

export function galleryReorderCheckpoints(plan) {
  validateWebsiteGalleryReorderPlan(plan);
  return checkpointOrders(plan.target.nativeGallery.items.map(({ itemId }) => itemId), plan.order);
}

export function galleryReorderTarget(plan, phase, checkpoint) {
  validateWebsiteGalleryReorderPlan(plan);
  valid(phase === 'partial' || ['before', 'after'].includes(phase) && checkpoint === undefined);
  const { url, collectionId, nativeGallery: { sectionId, items } } = plan.target;
  const byItem = new Map(items.map(item => [item.itemId, item]));
  let order = phase === 'before' ? [...byItem.keys()] : plan.order;
  if (phase === 'partial') {
    const checkpoints = checkpointOrders([...byItem.keys()], plan.order);
    valid(Number.isSafeInteger(checkpoint) && checkpoint > 0 && checkpoint < checkpoints.length);
    order = checkpoints[checkpoint - 1];
  }
  return { url, collectionId, nativeGallery: { sectionId, items: order.map(itemId => ({ ...byItem.get(itemId) })) } };
}

function samePublicGallery(plan, observation) {
  const current = publicGallery(observation), { url, collectionId, nativeGallery } = plan.target;
  if (!current || observation.url !== url || observation.collectionId !== collectionId || current.sectionId !== nativeGallery.sectionId
      || current.byItem.size !== nativeGallery.items.length || current.surroundingsFingerprint !== plan.surroundingsFingerprint
      || nativeGallery.items.some(({ itemId, source }) => current.byItem.get(itemId)?.source !== source)) return null;
  return [...current.byItem.keys()];
}

/** Find the exact saved phase without interpreting unrelated published permutations as progress. */
export function classifyWebsiteGalleryReorderObservation({ plan, observation }) {
  validateWebsiteGalleryReorderPlan(plan);
  const seen = samePublicGallery(plan, observation);
  if (!seen) return null;
  const before = plan.target.nativeGallery.items.map(({ itemId }) => itemId);
  if (observation.fingerprint === plan.beforeFingerprint) return equal(seen, before) ? { phase: 'before' } : null;
  if (equal(seen, plan.order)) return { phase: 'after' };
  const checkpoints = checkpointOrders(before, plan.order);
  const intermediate = checkpoints.slice(0, -1).findIndex(order => equal(seen, order));
  return intermediate === -1 ? null : { phase: 'partial', checkpoint: intermediate + 1 };
}

/** Return proof only for an exact observed order with the same other content and presentation. */
export function verifyWebsiteGalleryReorder({ plan, observation, phase, checkpoint }) {
  const expected = galleryReorderTarget(plan, phase, checkpoint), seen = samePublicGallery(plan, observation);
  unchanged(seen && (phase === 'before') === (observation.fingerprint === plan.beforeFingerprint)
    && equal(seen, expected.nativeGallery.items.map(({ itemId }) => itemId)));
  const body = { schemaVersion: 1, planFingerprint: plan.planFingerprint, phase, pageFingerprint: observation.fingerprint,
    ...(phase === 'partial' && { checkpoint }) };
  return { ...body, proofHash: fingerprint(body) };
}
