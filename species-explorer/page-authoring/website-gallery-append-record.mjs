import { check, digest, fields, fingerprint, identifier, text } from './contract.mjs';
import { pageAuthoringObjectId, pageImagesHash } from './shared.mjs';
import { qualifyWebsiteGalleryAppendSource, validateWebsiteGalleryAppendPlan, validateWebsiteGalleryAppendReceipts } from './website-gallery-append.mjs';

export const WEBSITE_GALLERY_APPEND_DISPATCH = 'website-gallery-append-dispatch';
export const WEBSITE_GALLERY_APPEND_UPLOAD = 'website-gallery-append-upload';
export const WEBSITE_GALLERY_APPEND_RECEIPT = 'website-gallery-append-receipt';
export const WEBSITE_GALLERY_APPEND_RELEASE = 'website-gallery-append-release';
const dispatchFields = ['schemaVersion', 'approvalId', 'approvalHash', 'plan', 'sourceScope', 'bindingRevision', 'remoteObjectId',
  'remoteRevision', 'remoteDataHash', 'speciesRevision', 'operationId', 'startedAt', 'browserTitle'];
const uploadFields = ['schemaVersion', 'dispatchId', 'dispatchHash', 'binding', 'confirmedAt'];
const receiptFields = ['schemaVersion', 'dispatchId', 'dispatchHash', 'state', 'editor', 'publicProof', 'checkedAt'];
const releaseFields = ['schemaVersion', 'dispatchId', 'receiptId', 'receiptHash', 'outcome', 'confirmedAt'];
const itemFields = ['cmsItemId', 'cmsAssetId', 'sourceUrl'];
const bindingFields = ['usageId', ...itemFields, 'fileName'];
const stateByPhase = new Map([['before', 'unchanged'], ['after', 'published'], ['partial', 'partial']]);
const phaseByState = new Map([...stateByPhase].map(([phase, state]) => [state, phase]));
const valid = condition => check(condition, 'website_gallery_append_evidence_invalid',
  'Der Galeriebeleg gehört nicht eindeutig zum bestätigten Auftrag für neue Fotos.', 409);

function timestamp(value) {
  const moment = typeof value === 'string' ? Date.parse(value) : NaN;
  valid(Number.isFinite(moment) && new Date(moment).toISOString() === value);
  return moment;
}

function exact(input, keys) {
  fields(input, keys);
  valid(Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key)));
}

function seal(body, hashKey) { return { ...body, [hashKey]: fingerprint(body) }; }

function envelope(input, keys, hashKey) {
  exact(input, [...keys, hashKey]);
  const { [hashKey]: hash, ...body } = input;
  valid(digest(hash) === fingerprint(body));
  return body;
}

export function validateWebsiteGalleryAppendDispatch(input, approval, { draft, sourceScope } = {}) {
  const value = envelope(input, dispatchFields, 'dispatchHash');
  valid(value.schemaVersion === 1 && approval?.kind === 'approval' && identifier(value.approvalId) === approval.id
    && digest(value.approvalHash) === approval.payload?.approvalHash && approval.revision === approval.payload?.revision
    && value.remoteObjectId === pageAuthoringObjectId(approval.draftId) && value.operationId === value.plan?.operationId
    && timestamp(value.startedAt) >= timestamp(approval.createdAt));
  for (const hash of [value.sourceScope, value.bindingRevision, value.remoteDataHash]) digest(hash);
  for (const revision of [value.remoteRevision, value.speciesRevision]) identifier(revision);
  text(value.browserTitle, 1000);
  if (sourceScope !== undefined) valid(value.sourceScope === sourceScope);
  if (draft !== undefined) {
    valid(approval.draftId === draft.id && approval.revision === draft.revision && approval.payload.contentHash === draft.contentHash
      && draft.contentHash === fingerprint(draft.document) && approval.payload.imagesHash === pageImagesHash(draft.document));
  }
  validateWebsiteGalleryAppendPlan(value.plan, { document: draft?.document });
  return input;
}

export function buildWebsiteGalleryAppendDispatch({ plan, approval, sourceScope, bindingRevision, remoteObjectId, remoteRevision,
  remoteDataHash, speciesRevision, operationId, startedAt, browserTitle }) {
  return validateWebsiteGalleryAppendDispatch(seal({ schemaVersion: 1, approvalId: approval?.id, approvalHash: approval?.payload?.approvalHash,
    plan, sourceScope, bindingRevision, remoteObjectId, remoteRevision, remoteDataHash, speciesRevision, operationId, startedAt,
    browserTitle }, 'dispatchHash'), approval);
}

function boundDispatch(value, dispatch) {
  valid(value.schemaVersion === 1 && dispatch?.kind === WEBSITE_GALLERY_APPEND_DISPATCH && identifier(value.dispatchId) === dispatch.id
    && value.dispatchHash === dispatch.payload.dispatchHash);
  return dispatch.payload.plan;
}

function sourceForNativeGalleryItem(item) {
  const source = qualifyWebsiteGalleryAppendSource(item.sourceUrl);
  valid(source && source.assetId === item.cmsAssetId && typeof item.cmsItemId === 'string' && /^[a-f0-9]{24}$/u.test(item.cmsItemId));
  return source;
}

function bindingsBefore(uploads, dispatch, time) {
  valid(Array.isArray(uploads));
  return uploads.map(upload => {
    if (upload?.kind !== WEBSITE_GALLERY_APPEND_UPLOAD) return upload;
    const value = upload.payload;
    boundDispatch(value, dispatch);
    valid(timestamp(value.confirmedAt) <= time);
    return value.binding;
  });
}

export function validateWebsiteGalleryAppendUpload(input, dispatch, uploads) {
  const value = envelope(input, uploadFields, 'uploadHash'), plan = boundDispatch(value, dispatch);
  const time = timestamp(value.confirmedAt);
  valid(time >= timestamp(dispatch.payload.startedAt));
  exact(value.binding, bindingFields);
  const source = sourceForNativeGalleryItem(value.binding);
  const addition = plan.additions.find(item => item.id === value.binding.usageId);
  valid(addition && addition.fileName === value.binding.fileName && source.fileName === value.binding.fileName
    && plan.target.nativeGallery.items.every(item => qualifyWebsiteGalleryAppendSource(item.source)?.assetId !== source.assetId));
  if (uploads !== undefined) {
    const prefix = bindingsBefore(uploads, dispatch, time);
    validateWebsiteGalleryAppendReceipts(plan, [...prefix, value.binding], { allowPrefix: true });
  }
  return input;
}

export function buildWebsiteGalleryAppendUpload({ dispatch, binding, confirmedAt, uploads }) {
  return validateWebsiteGalleryAppendUpload(seal({ schemaVersion: 1, dispatchId: dispatch.id,
    dispatchHash: dispatch.payload.dispatchHash, binding, confirmedAt }, 'uploadHash'), dispatch, uploads);
}

function validateEditor(input, plan, phase, uploads) {
  exact(input, ['pageId', 'path', 'sectionId', 'planFingerprint', 'phase', 'items', 'uploads']);
  const { url, collectionId, nativeGallery } = plan.target;
  valid(input.pageId === collectionId && input.path === new URL(url).pathname && input.sectionId === nativeGallery.sectionId
    && input.planFingerprint === plan.planFingerprint && input.phase === phase && Array.isArray(input.items)
    && input.items.length === nativeGallery.items.length + uploads.length && Array.isArray(input.uploads)
    && fingerprint(input.uploads) === fingerprint(uploads));
  const itemIds = new Set(), assetIds = new Set();
  for (const [index, item] of input.items.entries()) {
    exact(item, itemFields);
    const { source, assetId } = sourceForNativeGalleryItem(item);
    valid(!itemIds.has(item.cmsItemId) && !assetIds.has(assetId));
    itemIds.add(item.cmsItemId); assetIds.add(assetId);
    if (index < nativeGallery.items.length) {
      valid(source === nativeGallery.items[index].source);
    } else {
      const upload = uploads[index - nativeGallery.items.length];
      valid(item.cmsItemId === upload.cmsItemId && assetId === upload.cmsAssetId
        && source === qualifyWebsiteGalleryAppendSource(upload.sourceUrl)?.source);
    }
  }
}

export function validateWebsiteGalleryAppendReceipt(input, dispatch, uploads = []) {
  const value = envelope(input, receiptFields, 'receiptHash'), plan = boundDispatch(value, dispatch);
  const phase = phaseByState.get(value.state), partial = phase === 'partial', time = timestamp(value.checkedAt);
  valid(phase !== undefined && time >= timestamp(dispatch.payload.startedAt));
  const proof = envelope(value.publicProof, ['schemaVersion', 'planFingerprint', 'phase', 'pageFingerprint', 'galleryFingerprint',
    ...(partial ? ['checkpoint'] : [])], 'proofHash');
  const count = partial ? proof.checkpoint : phase === 'after' ? plan.additions.length : 0;
  valid(proof.schemaVersion === 1 && proof.planFingerprint === plan.planFingerprint && proof.phase === phase
    && (!partial || Number.isSafeInteger(count) && count > 0 && count < plan.additions.length)
    && ((digest(proof.pageFingerprint) === plan.beforeFingerprint) === (phase === 'before'))
    && ((digest(proof.galleryFingerprint) === fingerprint(plan.target.nativeGallery)) === (phase === 'before')));
  const known = bindingsBefore(uploads, dispatch, time);
  valid(known.length >= count);
  validateWebsiteGalleryAppendReceipts(plan, known, { allowPrefix: true });
  validateEditor(value.editor, plan, phase, known.slice(0, count));
  return input;
}

export function buildWebsiteGalleryAppendReceipt({ dispatch, phase, editor, publicProof, checkedAt, uploads }) {
  const state = stateByPhase.get(phase);
  valid(state !== undefined);
  return validateWebsiteGalleryAppendReceipt(seal({ schemaVersion: 1, dispatchId: dispatch.id, dispatchHash: dispatch.payload.dispatchHash,
    state, editor, publicProof, checkedAt }, 'receiptHash'), dispatch, uploads);
}

export function validateWebsiteGalleryAppendRelease(input, dispatch, receipt) {
  const value = envelope(input, releaseFields, 'releaseHash');
  valid(value.schemaVersion === 1 && dispatch?.kind === WEBSITE_GALLERY_APPEND_DISPATCH && receipt?.kind === WEBSITE_GALLERY_APPEND_RECEIPT
    && identifier(value.dispatchId) === dispatch.id && identifier(value.receiptId) === receipt.id && receipt.payload.dispatchId === dispatch.id
    && value.receiptHash === receipt.payload.receiptHash && value.outcome === receipt.payload.state
    && timestamp(value.confirmedAt) >= timestamp(receipt.payload.checkedAt));
  return input;
}

export function buildWebsiteGalleryAppendRelease({ dispatch, receipt, confirmedAt }) {
  return validateWebsiteGalleryAppendRelease(seal({ schemaVersion: 1, dispatchId: dispatch.id, receiptId: receipt.id,
    receiptHash: receipt.payload.receiptHash, outcome: receipt.payload.state, confirmedAt }, 'releaseHash'), dispatch, receipt);
}

export function websiteGalleryAppendTransferSettled(transfer) {
  return Boolean(transfer?.dispatch && transfer.receipt && transfer.release);
}
