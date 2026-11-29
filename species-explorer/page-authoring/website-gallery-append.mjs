import { canonicalWebsiteImageSource } from '../website-alt-parser.mjs';
import { websiteAltCaptionMatchesText } from '../website-alt-policy.mjs';
import { check, fingerprint } from './contract.mjs';
import { pageAuthoringTargetPath } from './model.mjs';
import { exactWebsiteGalleryRecord, isWebsiteGalleryAsset, matchesWebsiteGalleryImageTexts,
  matchesWebsiteGalleryUsage, readWebsiteGalleryObservation, websiteGalleryCdnAsset, websiteGalleryDocumentAsset,
  websiteGalleryRows, websiteGalleryUploadFileName } from './website-gallery-reorder.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const cmsItem = /^[a-f0-9]{24}$/u;
const sha = /^[a-f0-9]{64}$/u;
const format = /^(?:(?:100|200|300|500|750|1000|1500|2500)w|original)$/u;
const planKeys = ['schemaVersion', 'operationId', 'target', 'showCaptions', 'beforeFingerprint', 'surroundingsFingerprint', 'assets', 'additions', 'planFingerprint'];
const additionsKeys = ['id', 'assetId', 'sha256', 'bytes', 'mimeType', 'alt', 'caption', 'attribution', 'fileName'];
const receiptKeys = ['usageId', 'cmsItemId', 'cmsAssetId', 'sourceUrl', 'fileName'];
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const equal = (a, b) => fingerprint(a) === fingerprint(b);
const valid = condition => check(condition, 'website_gallery_append_invalid', 'Die neuen Galeriefotos gehören nicht eindeutig zum bestätigten Auftrag.', 409);
const unchanged = condition => check(condition, 'website_gallery_append_drift', 'Die öffentliche Galerie entspricht nicht der bestätigten Ergänzung und dem übrigen Seitenstand.', 409);

/** Accept only the two observed FN-CDN routes and their known image-size parameter. */
export function qualifyWebsiteGalleryAppendSource(sourceUrl) {
  if (typeof sourceUrl !== 'string' || !sourceUrl || sourceUrl.length > 4096) return null;
  try {
    const url = new URL(sourceUrl), params = [...url.searchParams];
    if (url.href !== sourceUrl || url.hash || params.length > 1 || params.some(([name, value]) => name !== 'format' || !format.test(value))) return null;
    const source = canonicalWebsiteImageSource(sourceUrl), assetId = websiteGalleryCdnAsset(source);
    return assetId ? { source, assetId, fileName: new URL(source).pathname.split('/').at(-1) } : null;
  } catch { return null; }
}

function additionFor(image, ordinal) {
  const { id, alt, caption } = image ?? {};
  const { itemId: _item, ...asset } = websiteGalleryDocumentAsset(image, id);
  const item = { id, ...asset, alt, caption, attribution: image?.asset?.attribution };
  return { ...item, fileName: websiteGalleryUploadFileName(item, ordinal) };
}

function validAddition(item, ordinal, showCaptions) {
  if (!exactWebsiteGalleryRecord(item, additionsKeys)) return false;
  const { id, assetId, sha256, bytes, mimeType, alt, caption, attribution, fileName } = item;
  return isWebsiteGalleryAsset({ itemId: id, assetId, sha256, bytes, mimeType }, id)
    && typeof fileName === 'string' && fileName === websiteGalleryUploadFileName(item, ordinal)
    && typeof alt === 'string' && alt.length > 0 && alt.length <= 250 && alt.trim() === alt && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(alt)
    && caption === (showCaptions ? alt : '') && attribution === '';
}

/** Validate plan metadata and optionally tie its retained positions and upload bytes to the approved draft. */
export function validateWebsiteGalleryAppendPlan(plan, { document } = {}) {
  valid(exactWebsiteGalleryRecord(plan, planKeys) && plan.schemaVersion === 1 && matches(uuid, plan.operationId)
    && exactWebsiteGalleryRecord(plan.target, ['url', 'collectionId', 'nativeGallery'])
    && exactWebsiteGalleryRecord(plan.target.nativeGallery, ['sectionId', 'items']) && typeof plan.showCaptions === 'boolean'
    && [plan.beforeFingerprint, plan.surroundingsFingerprint, plan.planFingerprint].every(value => matches(sha, value)));
  const rows = websiteGalleryRows(plan.target, { minimumImages: 1 });
  valid(rows);
  const previous = [...rows.byItem.values()], { assets, additions, planFingerprint, ...rest } = plan;
  valid(Array.isArray(assets) && assets.length === previous.length && previous.every(({ itemId }, index) => isWebsiteGalleryAsset(assets[index], itemId))
    && Array.isArray(additions) && additions.length > 0 && previous.length + additions.length <= 200
    && [...additions].every((image, index) => validAddition(image, index + 1, plan.showCaptions))
    && new Set(additions.map(({ id }) => id)).size === additions.length && new Set(additions.map(({ fileName }) => fileName)).size === additions.length);
  valid(additions.every(item => previous.every(({ source }) => !matchesWebsiteGalleryUsage(source, { id: item.id, asset: item })))
    && fingerprint({ ...rest, assets, additions }) === planFingerprint);
  if (document !== undefined) {
    valid(document?.galleryRequested === true && pageAuthoringTargetPath(document) === rows.path && Array.isArray(document.images)
      && document.images.length === previous.length + additions.length && new Set(document.images.map(image => image?.id)).size === document.images.length);
    valid(previous.every(({ itemId, source }, index) => {
      const image = document.images[index];
      return matchesWebsiteGalleryUsage(source, image) && image.decorative === false
        && equal(assets[index], websiteGalleryDocumentAsset(image, itemId));
    }));
    valid(additions.every((image, index) => {
      const approved = document.images[previous.length + index];
      return approved?.decorative === false && equal(image, additionFor(approved, index + 1));
    }));
  }
  return plan;
}

/** Candidate for appending complete approved images without changing the existing gallery settings. */
export function prepareWebsiteGalleryAppend({ target, document, operationId }) {
  const before = readWebsiteGalleryObservation(target, { minimumImages: 1 });
  const showCaptions = target?.nativeGalleryShowCaptions;
  if (!before || typeof showCaptions !== 'boolean' || !matches(uuid, operationId) || document?.galleryRequested !== true
      || pageAuthoringTargetPath(document) !== before.path || !Array.isArray(document.images) || document.images.length <= before.byItem.size
      || document.images.length > 200
      || new Set(document.images.map(image => image?.id)).size !== document.images.length) return null;
  const previous = [...before.byItem.values()], assets = [];
  for (const [index, { itemId, source }] of previous.entries()) {
    const image = document.images[index], published = target.observation.images[index];
    if (!matchesWebsiteGalleryUsage(source, image) || !matchesWebsiteGalleryImageTexts(image, published)) return null;
    const asset = websiteGalleryDocumentAsset(image, itemId);
    if (!isWebsiteGalleryAsset(asset, itemId)) return null;
    assets.push(asset);
  }
  const additions = [];
  for (const [index, image] of document.images.slice(previous.length).entries()) {
    const item = additionFor(image, index + 1);
    if (image?.decorative !== false || !validAddition(item, index + 1, showCaptions)
        || previous.some(({ source }) => matchesWebsiteGalleryUsage(source, image))) return null;
    additions.push(item);
  }
  const { url, collectionId } = target;
  const body = { schemaVersion: 1, operationId, target: { url, collectionId, nativeGallery: { sectionId: before.sectionId, items: previous } },
    showCaptions, beforeFingerprint: target.fingerprint, surroundingsFingerprint: before.surroundingsFingerprint, assets, additions };
  return validateWebsiteGalleryAppendPlan({ ...body, planFingerprint: fingerprint(body) }, { document });
}

/** Bind independent native editor rows to the planned approved files and fresh CDN assets. */
export function validateWebsiteGalleryAppendReceipts(plan, receipts, { allowPrefix = false } = {}) {
  validateWebsiteGalleryAppendPlan(plan);
  valid(Array.isArray(receipts) && (allowPrefix ? receipts.length <= plan.additions.length : receipts.length === plan.additions.length));
  const assets = new Set(plan.target.nativeGallery.items.map(({ source }) => websiteGalleryCdnAsset(source))), cmsItems = new Set();
  for (const [index, receipt] of receipts.entries()) {
    valid(exactWebsiteGalleryRecord(receipt, receiptKeys));
    const { id, fileName } = plan.additions[index], bound = qualifyWebsiteGalleryAppendSource(receipt.sourceUrl);
    valid(bound && bound.assetId === receipt.cmsAssetId && receipt.usageId === id && bound.fileName === fileName && receipt.fileName === fileName
      && matches(cmsItem, receipt.cmsItemId) && !assets.has(bound.assetId) && !cmsItems.has(receipt.cmsItemId));
    assets.add(bound.assetId);
    cmsItems.add(receipt.cmsItemId);
  }
  return receipts;
}

/** Proof covers the old gallery and a fully described ordered prefix of the added files. */
export function verifyWebsiteGalleryAppend({ plan, observation, receipts = [], phase, checkpoint }) {
  valid(phase === 'partial' || ['before', 'after'].includes(phase) && checkpoint === undefined);
  validateWebsiteGalleryAppendReceipts(plan, receipts, { allowPrefix: phase !== 'after' });
  valid((phase !== 'before' || receipts.length === 0) && (phase !== 'partial'
    || Number.isSafeInteger(checkpoint) && checkpoint > 0 && checkpoint === receipts.length && checkpoint < plan.additions.length));
  const { url, collectionId, nativeGallery } = plan.target, retainedCount = nativeGallery.items.length;
  const current = readWebsiteGalleryObservation(observation, { minimumImages: 1, retainedCount });
  unchanged(current && observation.url === url && observation.collectionId === collectionId && current.sectionId === nativeGallery.sectionId
    && observation.nativeGalleryShowCaptions === plan.showCaptions && current.byItem.size === retainedCount + receipts.length
    && (phase === 'before') === (observation.fingerprint === plan.beforeFingerprint)
    && current.surroundingsFingerprint === plan.surroundingsFingerprint
    && equal([...current.byItem.values()].slice(0, retainedCount), nativeGallery.items));
  for (const [index, receipt] of receipts.entries()) {
    const image = observation.observation.images[retainedCount + index], addition = plan.additions[index];
    const { source } = qualifyWebsiteGalleryAppendSource(receipt.sourceUrl);
    unchanged(image.source === source && image.alt === addition.alt && image.attribution === addition.attribution
      && websiteAltCaptionMatchesText(image.caption, addition.caption));
  }
  const body = { schemaVersion: 1, planFingerprint: plan.planFingerprint, phase, pageFingerprint: observation.fingerprint,
    galleryFingerprint: fingerprint(observation.nativeGallery), ...(phase === 'partial' && { checkpoint }) };
  return { ...body, proofHash: fingerprint(body) };
}
