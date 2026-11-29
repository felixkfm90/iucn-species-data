import { check, digest, fields, fingerprint, identifier, text } from './contract.mjs';
import { validateWebsiteUpdateApproval } from './website-update-approval.mjs';
import { websiteRubricEdit } from './website-text-rubric-span.mjs';

export const WEBSITE_TEXT_DISPATCH = 'website-text-dispatch';
export const WEBSITE_TEXT_RECEIPT = 'website-text-receipt';
export const WEBSITE_TEXT_RELEASE = 'website-text-release';
const dispatchFields = ['schemaVersion','approvalId','approvalHash','plan','baseline','browserTitle','startedAt'];
const receiptFields = ['schemaVersion','dispatchId','dispatchHash','state','editor','publicProof','checkedAt'];
const releaseFields = ['schemaVersion','dispatchId','receiptId','receiptHash','outcome','confirmedAt'];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const valid = condition => check(condition, 'website_update_evidence_invalid',
  'Die gespeicherte Website-Übertragung gehört nicht eindeutig zum bestätigten Auftrag.', 409);
function timestamp(value) {
  const moment = Date.parse(value);
  valid(typeof value === 'string' && Number.isFinite(moment) && new Date(moment).toISOString() === value);
  return moment;
}
function envelope(input, keys, hashKey) {
  fields(input, [...keys, hashKey]);
  valid(Object.keys(input).length === keys.length + 1);
  const { [hashKey]:hash,...body } = input;
  valid(digest(hash) === fingerprint(body));
  return body;
}

export function compactWebsiteTextPlan(value) {
  const { schemaVersion, target, applicable, operations, planFingerprint } = value;
  return { schemaVersion, target, applicable, operations, planFingerprint };
}

export function validateWebsiteUpdateDispatch(input, approval) {
  const optional = input?.schemaVersion === 2 ? ['operationId',...(Object.hasOwn(input,'rollbackOf') ? ['rollbackOf'] : [])] : [];
  const { schemaVersion, approvalId, approvalHash, plan, baseline, browserTitle, startedAt, operationId,rollbackOf } =
    envelope(input, [...dispatchFields,...optional], 'dispatchHash');
  const approved = validateWebsiteUpdateApproval(approval?.payload, { actorId:approval?.actorId, createdAt:approval?.createdAt });
  valid(approval.kind === 'website-text-approval' && identifier(approvalId) === approval.id && approved.approvalHash === approvalHash
    && (schemaVersion === 1 || schemaVersion === 2 && typeof operationId === 'string' && uuid.test(operationId))
    && rollbackOf === approved.rollbackOf
    && timestamp(startedAt) >= timestamp(approved.approvedAt));
  text(browserTitle, 1000);
  fields(plan, ['schemaVersion','target','applicable','operations','planFingerprint']);
  valid(plan.schemaVersion === 1 && plan.applicable === true && fingerprint(plan.target) === fingerprint(approved.target)
    && Array.isArray(plan.operations) && plan.operations.length === approved.selectedBlocks.length
    && plan.planFingerprint === approved.planFingerprint
    && plan.planFingerprint === fingerprint({ schemaVersion:1, target:plan.target, operations:plan.operations }));
  for (const [index, operation] of plan.operations.entries()) {
    const selected = approved.selectedBlocks[index];
    const edit = websiteRubricEdit(operation.before, operation.after, operation.rubricId);
    valid(edit && (edit.kind !== 'insert' || rollbackOf) && selected.rubricId === operation.rubricId && selected.blockId === operation.blockId
      && selected.markupFingerprint === operation.markupFingerprint
      && selected.beforeHash === fingerprint(operation.before) && selected.afterHash === fingerprint(operation.after));
  }
  const baselineBody = envelope(baseline, ['schemaVersion','url','collectionId','planFingerprint','beforeFingerprint',
    'unchangedFingerprint','regionalOverviewObserved','selectedBlocks'], 'baselineHash');
  digest(baselineBody.unchangedFingerprint);
  valid(baseline.schemaVersion === 1 && typeof baseline.regionalOverviewObserved === 'boolean'
    && fingerprint(baseline.selectedBlocks) === fingerprint(approved.selectedBlocks) && baseline.planFingerprint === plan.planFingerprint
    && baseline.url === plan.target.url && baseline.collectionId === plan.target.collectionId
    && baseline.beforeFingerprint === plan.target.fingerprint);
  return input;
}

export function buildWebsiteUpdateDispatch({ approval, plan, baseline, browserTitle, startedAt, operationId }) {
  const body = { schemaVersion:2, approvalId:approval.id, approvalHash:approval.payload.approvalHash,
    plan:compactWebsiteTextPlan(plan), baseline, browserTitle, startedAt, operationId,
    ...(approval.payload.rollbackOf && {rollbackOf:approval.payload.rollbackOf}) };
  return validateWebsiteUpdateDispatch({ ...body, dispatchHash:fingerprint(body) }, approval);
}

export function websiteUpdateEditorScope(plan) {
  return { pageId:plan.target.collectionId, path:new URL(plan.target.url).pathname, planFingerprint:plan.planFingerprint,
    blockIds:plan.operations.map(operation=>operation.blockId) };
}

export function validateWebsiteUpdateEditorProof(raw, plan, phase) {
  const scope = websiteUpdateEditorScope(plan);
  fields(raw, [...Object.keys(scope),'phase','saved','reopened']);
  const body = { ...scope, phase, saved:true, reopened:true };
  valid(fingerprint(raw) === fingerprint(body));
  return body;
}

export function validateWebsiteUpdateReceipt(input, dispatch) {
  const { schemaVersion,dispatchId,dispatchHash,state,editor,publicProof,checkedAt } = envelope(input, receiptFields, 'receiptHash');
  const { plan, baseline, startedAt }=dispatch.payload;
  valid(schemaVersion === 1 && dispatch?.kind === WEBSITE_TEXT_DISPATCH && identifier(dispatchId) === dispatch.id
    && dispatchHash === dispatch.payload.dispatchHash && ['published','unchanged'].includes(state)
    && timestamp(checkedAt) >= timestamp(startedAt));
  validateWebsiteUpdateEditorProof(editor, plan, state === 'published' ? 'after' : 'before');
  if (state === 'unchanged') {
    valid(fingerprint(publicProof) === fingerprint({ baselineHash:baseline.baselineHash, beforeFingerprint:baseline.beforeFingerprint }));
  } else {
    envelope(publicProof, ['schemaVersion','url','collectionId','planFingerprint','beforeFingerprint','afterFingerprint',
      'unchangedFingerprint','regionalOverviewObserved','selectedBlocks'], 'proofHash');
    valid(publicProof.schemaVersion === 1 && publicProof.regionalOverviewObserved === baseline.regionalOverviewObserved
      && publicProof.url === plan.target.url && publicProof.collectionId === plan.target.collectionId
      && publicProof.planFingerprint === plan.planFingerprint && publicProof.beforeFingerprint === baseline.beforeFingerprint
      && publicProof.unchangedFingerprint === baseline.unchangedFingerprint
      && digest(publicProof.afterFingerprint) !== baseline.beforeFingerprint && Array.isArray(publicProof.selectedBlocks)
      && fingerprint(publicProof.selectedBlocks) === fingerprint(plan.operations.map(operation=>({ rubricId:operation.rubricId,
        blockId:operation.blockId,afterHash:fingerprint(operation.after) }))));
  }
  return input;
}

export function buildWebsiteUpdateReceipt({ dispatch, state, editor, publicProof, checkedAt }) {
  const body = { schemaVersion:1, dispatchId:dispatch.id, dispatchHash:dispatch.payload.dispatchHash, state, editor, publicProof, checkedAt };
  return validateWebsiteUpdateReceipt({ ...body, receiptHash:fingerprint(body) }, dispatch);
}

export function validateWebsiteUpdateRelease(input, dispatch, receipt) {
  const { schemaVersion,dispatchId,receiptId,receiptHash,outcome,confirmedAt } = envelope(input, releaseFields, 'releaseHash');
  valid(schemaVersion === 1 && dispatch?.kind === WEBSITE_TEXT_DISPATCH && dispatch.payload.schemaVersion === 2
    && receipt?.kind === WEBSITE_TEXT_RECEIPT && identifier(dispatchId) === dispatch.id && identifier(receiptId) === receipt.id
    && receipt.payload.dispatchId === dispatch.id && receipt.payload.receiptHash === receiptHash
    && outcome === receipt.payload.state && timestamp(confirmedAt) >= timestamp(receipt.payload.checkedAt));
  return input;
}

export function buildWebsiteUpdateRelease({ dispatch, receipt, confirmedAt }) {
  const body = { schemaVersion:1,dispatchId:dispatch.id,receiptId:receipt.id,receiptHash:receipt.payload.receiptHash,
    outcome:receipt.payload.state,confirmedAt };
  return validateWebsiteUpdateRelease({ ...body,releaseHash:fingerprint(body) },dispatch,receipt);
}

export function websiteTextTransferSettled(transfer) {
  return Boolean(transfer?.receipt && (transfer.dispatch.payload.schemaVersion === 1 || transfer.release));
}

export function isWebsiteTextRollbackSource(transfer) {
  const { dispatch, receipt, release } = transfer ?? {};
  return dispatch?.kind === WEBSITE_TEXT_DISPATCH && dispatch.payload?.schemaVersion === 2
    && !Object.hasOwn(dispatch.payload, 'rollbackOf')
    && receipt?.kind === WEBSITE_TEXT_RECEIPT && receipt.payload?.state === 'published'
    && release?.kind === WEBSITE_TEXT_RELEASE && release.payload?.outcome === 'published';
}
