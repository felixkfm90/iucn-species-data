import { isProxy } from 'node:util/types';
import { normalizeWebsitePageUrl } from '../website-alt-parser.mjs';
import { SPECIES_RUBRICS } from '../shared-project/species-rubrics.mjs';
import { check, fingerprint } from './contract.mjs';
import { pageAuthoringTargetPath } from './model.mjs';
import { websiteRubricEdit } from './website-text-rubric-span.mjs';
import { pageAuthoringObjectId, pageImagesHash } from './shared.mjs';

const bodyKeys = ['schemaVersion', 'draftId', 'revision', 'sourceScope', 'bindingRevision', 'remoteObjectId', 'remoteRevision',
  'remoteDataHash', 'speciesRevision', 'actor', 'coreApproval', 'target', 'planFingerprint', 'selectedBlocks', 'approvedAt'];
const rollbackKeys = ['rollbackOf','rollbackReceiptHash'];
const actorKeys = ['id', 'projectId', 'role', 'userVersion'];
const coreHashKeys = ['approvalHash', 'reportHash', 'contentHash', 'imagesHash', 'previewHash'];
const targetKeys = ['url', 'collectionId', 'fingerprint'];
const selectedKeys = ['rubricId', 'blockId', 'markupFingerprint', 'beforeHash', 'afterHash'];
const operationKeys = ['rubricId', 'title', 'blockId', 'markupFingerprint', 'before', 'after'];
const rubricIds = new Set(SPECIES_RUBRICS.map(({ id }) => id));
const blockIdPattern = /^block-(?:[a-f0-9]{20}|[a-f0-9]{24}|yui_3_17_2_1_[0-9]{13}_[0-9]{1,12})$/u;
const pathPattern = /^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/u;

const invalid = condition => check(condition, 'website_update_approval_invalid', 'Der Beleg für die Website-Textfreigabe ist ungültig oder unvollständig.');
const matches = condition => check(condition, 'website_update_approval_changed', 'Die Website-Textfreigabe gehört nicht exakt zur geprüften Artseite oder Textauswahl.', 409);
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const isIdentifier = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/u.test(value);
const isUuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value);

function ownData(value, key) {
  const property = Object.getOwnPropertyDescriptor(value, key);
  invalid(property?.enumerable && Object.hasOwn(property, 'value'));
  return property.value;
}

function exactRecord(value, keys) {
  invalid(value && typeof value === 'object' && !isProxy(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Reflect.ownKeys(value).length === keys.length);
  return Object.fromEntries(keys.map(key => [key, ownData(value, key)]));
}

function selectedList(value, read) {
  invalid(Array.isArray(value) && !isProxy(value) && Object.getPrototypeOf(value) === Array.prototype && value.length > 0
    && value.length <= rubricIds.size && Reflect.ownKeys(value).length === value.length + 1);
  return Array.from({ length: value.length }, (_, index) => read(ownData(value, String(index))));
}

function time(value) {
  invalid(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value));
  const moment = Date.parse(value);
  invalid(Number.isFinite(moment) && new Date(moment).toISOString() === value);
  return moment;
}

function targetBinding(raw) {
  const target = exactRecord(raw, targetKeys);
  invalid(typeof target.url === 'string' && target.url.length <= 512 && typeof target.collectionId === 'string'
    && /^[a-f0-9]{24}$/u.test(target.collectionId) && isDigest(target.fingerprint));
  let path;
  try { if (normalizeWebsitePageUrl(target.url) === target.url) path = new URL(target.url).pathname; }
  catch { /* An address without an exact FN public binding is invalid. */ }
  invalid(path && pathPattern.test(path));
  return target;
}

function selectedBlock(raw) {
  const value = exactRecord(raw, selectedKeys);
  invalid(rubricIds.has(value.rubricId) && typeof value.blockId === 'string' && blockIdPattern.test(value.blockId)
    && [value.markupFingerprint, value.beforeHash, value.afterHash].every(isDigest) && value.beforeHash !== value.afterHash);
  return value;
}

function checkedBody(raw) {
  const actor = exactRecord(raw.actor, actorKeys), coreApproval = exactRecord(raw.coreApproval, ['id', ...coreHashKeys]);
  invalid(raw.schemaVersion === 1 && [raw.draftId, raw.remoteRevision, raw.speciesRevision, actor.id, actor.projectId, coreApproval.id].every(isIdentifier)
    && [raw.revision, raw.sourceScope, raw.bindingRevision, raw.remoteDataHash, raw.planFingerprint, ...coreHashKeys.map(key => coreApproval[key])].every(isDigest)
    && ['admin', 'publisher'].includes(actor.role) && Number.isSafeInteger(actor.userVersion) && actor.userVersion > 0);
  matches(raw.remoteObjectId === pageAuthoringObjectId(raw.draftId));
  if (rollbackKeys.some(key => Object.hasOwn(raw,key))) invalid(isUuid(raw.rollbackOf) && isDigest(raw.rollbackReceiptHash));
  time(raw.approvedAt);
  const target = targetBinding(raw.target), selectedBlocks = selectedList(raw.selectedBlocks, selectedBlock);
  invalid(new Set(selectedBlocks.map(({ rubricId }) => rubricId)).size === selectedBlocks.length
    && new Set(selectedBlocks.map(({ blockId }) => blockId)).size === selectedBlocks.length);
  return { ...raw, actor, coreApproval, target, selectedBlocks };
}

/** Revalidate a stored journal entry without loading public HTML or the private proposed text. */
export function validateWebsiteUpdateApproval(raw, { draft, approval, actorId, createdAt, sourceScope } = {}) {
  const rollback = raw && typeof raw === 'object' && !isProxy(raw) && rollbackKeys.some(key => Object.hasOwn(raw,key));
  const { approvalHash, ...body } = exactRecord(raw, [...bodyKeys, ...(rollback ? rollbackKeys : []), 'approvalHash']);
  invalid(isDigest(approvalHash));
  const value = checkedBody(body);
  matches(approvalHash === fingerprint(value));
  if (actorId !== undefined) matches(value.actor.id === actorId);
  if (sourceScope !== undefined) matches(value.sourceScope === sourceScope);
  if (createdAt !== undefined) matches(time(value.approvedAt) <= time(createdAt));
  if (draft !== undefined) {
    matches(value.draftId === draft.id && value.revision === draft.revision && value.actor.projectId === draft.projectId
      && value.coreApproval.contentHash === draft.contentHash && value.coreApproval.contentHash === fingerprint(draft.document)
      && value.coreApproval.imagesHash === pageImagesHash(draft.document)
      && new URL(value.target.url).pathname === pageAuthoringTargetPath(draft.document));
  }
  if (approval !== undefined) {
    matches(approval?.kind === 'approval' && approval.id === value.coreApproval.id && approval.draftId === value.draftId
      && approval.revision === value.revision && approval.payload?.revision === value.revision
      && coreHashKeys.every(key => value.coreApproval[key] === approval.payload[key])
      && time(approval.createdAt) <= time(value.approvedAt));
  }
  return { ...value, approvalHash };
}

/** Reduce the exact applicable text plan to its private, text-free approval record. */
export function buildWebsiteUpdateApproval({ draft, approval, sourceScope, bindingRevision, remoteObjectId, remoteRevision,
  remoteDataHash, speciesRevision, actor, target, plan, approvedAt, rollback }) {
  invalid(plan?.schemaVersion === 1 && plan.applicable === true && isDigest(plan.planFingerprint));
  const destination = targetBinding({ url: target?.url, collectionId: target?.collectionId, fingerprint: target?.fingerprint });
  const plannedTarget = targetBinding(plan.target);
  const operations = selectedList(plan.operations, operation => exactRecord(operation, operationKeys));
  matches(fingerprint(destination) === fingerprint(plannedTarget)
    && plan.planFingerprint === fingerprint({ schemaVersion: 1, target: plannedTarget, operations }));
  const selectedBlocks = operations.map(({ rubricId, blockId, markupFingerprint, before, after }) => {
    invalid(Array.isArray(before) && before.length > 0 && Array.isArray(after) && after.length > 0);
    const edit = websiteRubricEdit(before, after, rubricId);
    invalid(edit && (edit.kind !== 'insert' || rollback));
    return { rubricId, blockId, markupFingerprint, beforeHash: fingerprint(before), afterHash: fingerprint(after) };
  });
  invalid(draft && approval?.payload && actor);
  const actorBinding = Object.fromEntries(actorKeys.map(key => [key, actor[key]]));
  const coreApproval = { id: approval.id, ...Object.fromEntries(coreHashKeys.map(key => [key, approval.payload[key]])) };
  const body = checkedBody({ schemaVersion: 1, draftId: draft.id, revision: draft.revision, sourceScope, bindingRevision,
    remoteObjectId, remoteRevision, remoteDataHash, speciesRevision, actor: actorBinding, coreApproval, target: destination,
    planFingerprint: plan.planFingerprint, selectedBlocks, approvedAt,
    ...(rollback && {rollbackOf:rollback.dispatchId,rollbackReceiptHash:rollback.receiptHash}) });
  return validateWebsiteUpdateApproval({ ...body, approvalHash: fingerprint(body) }, { draft, approval });
}
