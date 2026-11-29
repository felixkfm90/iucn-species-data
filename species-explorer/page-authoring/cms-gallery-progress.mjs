import { isProxy } from 'node:util/types';
import { canonical, check, identifier, digest, sha256 } from './contract.mjs';

export const CMS_GALLERY_LIBRARY_ID = '67556be0338df718ea064210';
const extensions = Object.freeze({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' });
const collectionId = /^[a-f0-9]{24}$/;
const cmsAssetId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxImages = 200;

const qualified = condition => check(condition, 'cms_gallery_progress_changed',
  'Der gespeicherte Bildfortschritt gehört nicht zum bestätigten Squarespace-Entwurf oder zu seiner Bildreihenfolge.', 409);

function data(value, keys) {
  qualified(value && !isProxy(value) && Object.getPrototypeOf(value) === Object.prototype);
  const fields = Object.getOwnPropertyDescriptors(value);
  qualified(Reflect.ownKeys(fields).length === keys.length
    && keys.every(key => fields[key]?.enumerable && Object.hasOwn(fields[key], 'value')));
  return value;
}

export function cmsGalleryFileName(dispatchId, index, mimeType) {
  identifier(dispatchId);
  qualified(Number.isSafeInteger(index) && index >= 0 && index < maxImages
    && typeof mimeType === 'string' && Object.hasOwn(extensions, mimeType));
  return `fn-${sha256(dispatchId).slice(0, 24)}-${index + 1}.${extensions[mimeType]}`;
}

export const cmsGalleryItemId = fileName => `fn-figure-${sha256(fileName).slice(0, 24)}`;
export const cmsGalleryAssetUrl = (assetId, fileName) =>
  `https://images.squarespace-cdn.com/content/v1/${CMS_GALLERY_LIBRARY_ID}/${assetId}/${fileName}`;

export function validateCmsGalleryProgress(raw, { attempt, plan }) {
  const value = data(raw, ['pageId', 'items']);
  qualified(typeof value.pageId === 'string' && collectionId.test(value.pageId)
    && (attempt.draftContinuation === undefined || attempt.draftContinuation.pageId === value.pageId));
  qualified(plan?.schemaVersion === 2 && plan.publish === false && Array.isArray(plan.structure?.slots));
  const galleries = plan.structure.slots.filter(slot => slot?.type === 'gallery'), planned = galleries[0]?.items;
  qualified(galleries.length === 1 && Array.isArray(planned) && planned.length <= maxImages);
  const rows = value.items;
  qualified(Array.isArray(rows) && !isProxy(rows) && Object.getPrototypeOf(rows) === Array.prototype
    && rows.length > 0 && rows.length <= planned.length && Reflect.ownKeys(rows).length === rows.length + 1);
  const usageIds = new Set(), assets = new Map();
  const items = Array.from({ length: rows.length }, (_, index) => {
    const property = Object.getOwnPropertyDescriptor(rows, String(index));
    qualified(property?.enumerable && Object.hasOwn(property, 'value'));
    const row = property.value;
    qualified(row && !isProxy(row));
    const confirmation = Object.hasOwn(row, 'receipt');
    data(row, confirmation ? ['fileName', 'receipt'] : ['fileName']);
    const expected = planned[index];
    qualified(expected?.order === index && typeof expected.id === 'string' && !usageIds.has(expected.id)
      && Number.isSafeInteger(expected.bytes) && expected.bytes > 0 && expected.bytes <= 32 * 1024 * 1024);
    const physical = canonical([digest(expected.sha256), expected.bytes, expected.mimeType]);
    const fileName = cmsGalleryFileName(attempt.dispatchId, index, expected.mimeType);
    qualified(row.fileName === fileName && (confirmation || index === rows.length - 1));
    usageIds.add(expected.id);
    if (!confirmation) return { fileName };

    const receipt = data(row.receipt, ['fileName', 'assetId', 'sourceUrl']);
    qualified(receipt.fileName === fileName && typeof receipt.assetId === 'string' && cmsAssetId.test(receipt.assetId)
      && receipt.sourceUrl === cmsGalleryAssetUrl(receipt.assetId, fileName));
    qualified(!assets.has(receipt.assetId) || assets.get(receipt.assetId) === physical);
    assets.set(receipt.assetId, physical);
    return { fileName, receipt: { fileName, assetId: receipt.assetId, sourceUrl: receipt.sourceUrl } };
  });
  return { pageId: value.pageId, items };
}

/** Require the saved page and every eventual image binding to match the complete upload journal. */
export function assertCmsGallerySaveProgress(progress, result, { attempt, plan }) {
  const { pageId, items } = validateCmsGalleryProgress(progress, { attempt, plan });
  const planned = plan.structure.slots.find(slot => slot.type === 'gallery').items;
  qualified(result.pageId === pageId && items.length === planned.length && items.every(item => item.receipt)
    && Array.isArray(result.mediaBindings) && result.mediaBindings.length === items.length);
  for (const [index, item] of items.entries()) {
    const { id: usageId, assetId, sha256, bytes, mimeType } = planned[index];
    const expected = { usageId, assetId, sha256, bytes, mimeType, cmsAssetId: item.receipt.assetId, cmsItemId: cmsGalleryItemId(item.fileName) };
    qualified(canonical(result.mediaBindings[index]) === canonical(expected));
  }
}
