import { isDeepStrictEqual } from "node:util";
import { identifySquarespacePageAsset, readSquarespacePageObservation } from "./squarespace-page-observation.mjs";

const PUBLIC = "https://www.fnwildlifetravel.de";
const PATH = /^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PUBLIC_ITEM = /^[a-z0-9_-]{1,80}$/iu;
const ID = /^[a-f0-9]{24}$/u;
const MODAL = /^m[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const validId = value => typeof value === "string" && ID.test(value);

/** @typedef {{url: string, collectionId: string, nativeGallery: {sectionId: string, items: {itemId: string, source: string}[]}}} PublicGalleryTarget */
/** @typedef {{pageId: string, path: string, sectionId: string, modalId: string, items: {itemId: string, cmsItemId: string, assetId: string, source: string}[]}} GalleryBinding */

export function qualifySquarespaceExistingGalleryTarget(target) {
  if (typeof target?.url !== "string" || target.url.length > 1024 || !validId(target.collectionId)
      || !validId(target.nativeGallery?.sectionId)) return null;
  let address;
  try { address = new URL(target.url); } catch { return null; }
  if (address.origin !== PUBLIC || address.username || address.password || address.search || address.hash
      || address.href !== target.url || !PATH.test(address.pathname)) return null;
  const { sectionId, items } = target.nativeGallery;
  if (!Array.isArray(items) || items.length < 1 || items.length > 200) return null;
  const byItem = new Set(), byAsset = new Set(), confirmed = [];
  for (const item of items) {
    const media = identifySquarespacePageAsset(item?.source);
    if (typeof item?.itemId !== "string" || !PUBLIC_ITEM.test(item.itemId) || media.status !== "observed"
        || byItem.has(item.itemId) || byAsset.has(media.identity.assetId)) return null;
    byItem.add(item.itemId);
    byAsset.add(media.identity.assetId);
    confirmed.push({ itemId: item.itemId, media });
  }
  return { pageId: target.collectionId, path: address.pathname, sectionId, items: confirmed };
}

function matchingAsset(media, expected) {
  if (media?.status !== "observed") return false;
  const observed = identifySquarespacePageAsset(media.originalSource);
  return observed.status === "observed" && isDeepStrictEqual(observed.identity, expected.identity)
    && isDeepStrictEqual(media.identity, observed.identity);
}

function matchPreview(target, observation, modalOpen) {
  if (!target || observation?.status !== "partial" || observation.pendingDomRead || observation.modalOpen !== modalOpen
      || observation.page?.id !== target.pageId || observation.page.path !== target.path
      || !Array.isArray(observation.reasonCodes) || observation.reasonCodes.some(reason => typeof reason !== "string" || reason.startsWith("gallery-"))
      || !Array.isArray(observation.galleries) || observation.galleries.length !== 1) return null;
  const [gallery] = observation.galleries;
  if (gallery?.blockId !== undefined || gallery?.sectionId !== target.sectionId
      || gallery.previewImageCount !== target.items.length || !Array.isArray(gallery.previewImages) || gallery.previewImages.length !== target.items.length
      || !target.items.every(({ media }, index) => matchingAsset(gallery.previewImages[index], media))) return null;
  return gallery.previewImages;
}

/** Supply the live preview anchor only when the same native section and all its assets are visible. */
export function findSquarespaceExistingGalleryPreviewSource(target, observation) {
  return matchPreview(qualifySquarespaceExistingGalleryTarget(target), observation, false)?.[0].originalSource ?? null;
}

function match(target, observation) {
  if (!matchPreview(target, observation, true)) return null;
  const dialog = observation.galleryEditor;
  if (dialog?.status !== "observed" || dialog.orderObserved !== true || !MODAL.test(dialog.modalId || "")
      || dialog.boundSectionId !== null && dialog.boundSectionId !== target.sectionId
      || !Array.isArray(dialog.items) || dialog.items.length !== target.items.length) return null;
  const seenCmsItems = new Set(), items = [];
  for (const [index, expected] of target.items.entries()) {
    const row = dialog.items[index];
    if (!validId(row?.cmsItemId) || seenCmsItems.has(row.cmsItemId) || row.index !== index || !matchingAsset(row.source, expected.media)) return null;
    seenCmsItems.add(row.cmsItemId);
    items.push({ itemId: expected.itemId, cmsItemId: row.cmsItemId, assetId: expected.media.identity.assetId, source: row.source.originalSource });
  }
  return { pageId: target.pageId, path: target.path, sectionId: target.sectionId, modalId: dialog.modalId, items };
}

/** Join independent public and manager occurrence IDs by their unique ordered assets. */
export function matchSquarespaceExistingGalleryBinding(target, observation) {
  return match(qualifySquarespaceExistingGalleryTarget(target), observation);
}

/**
 * Observe an already open gallery manager for a trusted public gallery target. This reader does
 * not open the manager or grant write authority. A writer must bind its opening to this section
 * and revalidate the same gallery, modal and rows immediately before its own native input.
 * @param {object} webContents
 * @param {{target?: PublicGalleryTarget, signal?: AbortSignal}} options
 * @returns {Promise<GalleryBinding | null>}
 */
export async function readSquarespaceExistingGalleryBinding(webContents, { target, signal } = {}) {
  signal?.throwIfAborted();
  const expected = qualifySquarespaceExistingGalleryTarget(target);
  if (!expected) return null;
  const observation = await readSquarespacePageObservation(webContents, {
    expectedPageId: expected.pageId, expectedPath: expected.path, signal,
  });
  signal?.throwIfAborted();
  return isDeepStrictEqual(expected, qualifySquarespaceExistingGalleryTarget(target)) ? match(expected, observation) : null;
}
