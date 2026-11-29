import { check, digest, fields, fingerprint, identifier, text } from './contract.mjs';
import { pageAuthoringObjectId, pageImagesHash } from './shared.mjs';
import { galleryReorderTarget, validateWebsiteGalleryReorderPlan } from './website-gallery-reorder.mjs';

export const WEBSITE_GALLERY_DISPATCH = 'website-gallery-dispatch';
export const WEBSITE_GALLERY_RECEIPT = 'website-gallery-receipt';
export const WEBSITE_GALLERY_RELEASE = 'website-gallery-release';
const dispatchFields = ['schemaVersion', 'approvalId', 'approvalHash', 'plan', 'sourceScope', 'bindingRevision', 'remoteObjectId',
  'remoteRevision', 'remoteDataHash', 'speciesRevision', 'operationId', 'startedAt', 'browserTitle'];
const receiptFields = ['schemaVersion', 'dispatchId', 'dispatchHash', 'state', 'editor', 'publicProof', 'checkedAt'];
const releaseFields = ['schemaVersion', 'dispatchId', 'receiptId', 'receiptHash', 'outcome', 'confirmedAt'];
const stateByPhase = new Map([['before', 'unchanged'], ['after', 'published'], ['partial', 'partial']]);
const phaseByState = new Map([...stateByPhase].map(([phase, state]) => [state, phase]));
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const valid = condition => check(condition, 'website_gallery_evidence_invalid',
  'Der Galeriebeleg gehört nicht eindeutig zum bestätigten Reihenfolgeauftrag.', 409);

function timestamp(value) {
  const moment = typeof value === 'string' ? Date.parse(value) : NaN;
  valid(Number.isFinite(moment) && new Date(moment).toISOString() === value);
  return moment;
}

function seal(body, hashKey) { return { ...body, [hashKey]: fingerprint(body) }; }

function envelope(input, keys, hashKey) {
  fields(input, [...keys, hashKey]);
  valid(Object.keys(input).length === keys.length + 1 && keys.every(key => Object.hasOwn(input, key)));
  const { [hashKey]: hash, ...body } = input;
  valid(digest(hash) === fingerprint(body));
  return body;
}

export function validateWebsiteGalleryDispatch(input, approval, { draft, sourceScope } = {}) {
  const value = envelope(input, dispatchFields, 'dispatchHash');
  valid(value.schemaVersion === 1 && approval?.kind === 'approval' && identifier(value.approvalId) === approval.id
    && digest(value.approvalHash) === approval.payload?.approvalHash && approval.revision === approval.payload?.revision
    && value.remoteObjectId === pageAuthoringObjectId(approval.draftId)
    && typeof value.operationId === 'string' && uuid.test(value.operationId)
    && timestamp(value.startedAt) >= timestamp(approval.createdAt));
  for (const hash of [value.sourceScope, value.bindingRevision, value.remoteDataHash]) digest(hash);
  for (const revision of [value.remoteRevision, value.speciesRevision]) identifier(revision);
  text(value.browserTitle, 1000);
  if (sourceScope !== undefined) valid(value.sourceScope === sourceScope);
  if (draft !== undefined) {
    valid(approval.draftId === draft.id && approval.revision === draft.revision
      && approval.payload.contentHash === draft.contentHash && draft.contentHash === fingerprint(draft.document)
      && approval.payload.imagesHash === pageImagesHash(draft.document));
  }
  validateWebsiteGalleryReorderPlan(value.plan, { document: draft?.document });
  return input;
}

export function buildWebsiteGalleryDispatch({ plan, approval, sourceScope, bindingRevision, remoteObjectId, remoteRevision,
  remoteDataHash, speciesRevision, operationId, startedAt, browserTitle }) {
  return validateWebsiteGalleryDispatch(seal({ schemaVersion: 1, approvalId: approval?.id, approvalHash: approval?.payload?.approvalHash,
    plan, sourceScope, bindingRevision, remoteObjectId, remoteRevision, remoteDataHash, speciesRevision, operationId, startedAt,
    browserTitle }, 'dispatchHash'), approval);
}

export function websiteGalleryEditorScope(plan, phase, checkpoint) {
  const { url, collectionId, nativeGallery } = galleryReorderTarget(plan, phase, checkpoint);
  return { pageId: collectionId, path: new URL(url).pathname, sectionId: nativeGallery.sectionId, planFingerprint: plan.planFingerprint,
    phase, order: nativeGallery.items.map(({ itemId }) => itemId) };
}

export function validateWebsiteGalleryEditorProof(input, plan, phase, checkpoint) {
  const expected = websiteGalleryEditorScope(plan, phase, checkpoint);
  fields(input, Object.keys(expected));
  valid(fingerprint(input) === fingerprint(expected));
  return expected;
}

export function validateWebsiteGalleryReceipt(input, dispatch) {
  const value = envelope(input, receiptFields, 'receiptHash');
  const phase = phaseByState.get(value.state), partial = phase === 'partial';
  valid(value.schemaVersion === 1 && dispatch?.kind === WEBSITE_GALLERY_DISPATCH && identifier(value.dispatchId) === dispatch.id
    && value.dispatchHash === dispatch.payload.dispatchHash && phase !== undefined
    && timestamp(value.checkedAt) >= timestamp(dispatch.payload.startedAt));
  const { plan } = dispatch.payload;
  const proof = envelope(value.publicProof, ['schemaVersion', 'planFingerprint', 'phase', 'pageFingerprint', ...(partial ? ['checkpoint'] : [])], 'proofHash');
  valid(proof.schemaVersion === 1 && proof.planFingerprint === plan.planFingerprint && proof.phase === phase
    && (!partial || Number.isSafeInteger(proof.checkpoint) && proof.checkpoint > 0)
    && ((digest(proof.pageFingerprint) === plan.beforeFingerprint) === (phase === 'before')));
  validateWebsiteGalleryEditorProof(value.editor, plan, phase, proof.checkpoint);
  return input;
}

export function buildWebsiteGalleryReceipt({ dispatch, phase, editor, publicProof, checkedAt }) {
  const state = stateByPhase.get(phase);
  valid(state !== undefined);
  return validateWebsiteGalleryReceipt(seal({ schemaVersion: 1, dispatchId: dispatch.id, dispatchHash: dispatch.payload.dispatchHash,
    state, editor, publicProof, checkedAt }, 'receiptHash'), dispatch);
}

export function validateWebsiteGalleryRelease(input, dispatch, receipt) {
  const value = envelope(input, releaseFields, 'releaseHash');
  valid(value.schemaVersion === 1 && dispatch?.kind === WEBSITE_GALLERY_DISPATCH && receipt?.kind === WEBSITE_GALLERY_RECEIPT
    && identifier(value.dispatchId) === dispatch.id && identifier(value.receiptId) === receipt.id && receipt.payload.dispatchId === dispatch.id
    && value.receiptHash === receipt.payload.receiptHash && value.outcome === receipt.payload.state
    && timestamp(value.confirmedAt) >= timestamp(receipt.payload.checkedAt));
  return input;
}

export function buildWebsiteGalleryRelease({ dispatch, receipt, confirmedAt }) {
  return validateWebsiteGalleryRelease(seal({ schemaVersion: 1, dispatchId: dispatch.id, receiptId: receipt.id,
    receiptHash: receipt.payload.receiptHash, outcome: receipt.payload.state, confirmedAt }, 'releaseHash'), dispatch, receipt);
}

export function websiteGalleryTransferSettled(transfer) {
  return Boolean(transfer?.dispatch && transfer.receipt && transfer.release);
}
