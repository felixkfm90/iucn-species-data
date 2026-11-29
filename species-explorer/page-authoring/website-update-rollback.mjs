import { check, clone, fingerprint, identifier } from './contract.mjs';
import { SPECIES_RUBRICS, validateSpeciesRubrics } from '../shared-project/species-rubrics.mjs';
import { websiteRubricEdit } from './website-text-rubric-span.mjs';
import { buildWebsiteUpdateReadbackBaseline, verifyWebsiteUpdateReadback } from './website-update-readback.mjs';
import { isWebsiteTextRollbackSource, validateWebsiteUpdateDispatch,
  validateWebsiteUpdateReceipt, validateWebsiteUpdateRelease } from './website-update-execution-record.mjs';

const titles = new Map(SPECIES_RUBRICS.map(({ id, title }) => [id, title]));
const same = (a, b) => fingerprint(a) === fingerprint(b);
const available = condition => check(condition, 'website_update_rollback_unavailable',
  'Für diese Rücknahme wird eine bestätigte veröffentlichte Textübertragung mit gemeinsamem Abschlussbeleg benötigt.', 409);
const bound = condition => check(condition, 'website_update_rollback_binding',
  'Die gespeicherten Freigabe- und Abschlussbelege gehören nicht eindeutig zur ursprünglichen Textübertragung.', 409);
const unchanged = condition => check(condition, 'website_update_rollback_drift',
  'Die öffentliche Artseite stimmt nicht mehr vollständig mit dem bestätigten Stand nach der Übertragung überein.', 409);

function checkedTransfer(transfer) {
  const { dispatch, receipt, release, approval } = transfer ?? {};
  available(isWebsiteTextRollbackSource(transfer)
    && approval?.kind === 'website-text-approval' && approval.payload
    && !Object.hasOwn(approval.payload, 'rollbackOf') && !Object.hasOwn(approval.payload, 'rollbackReceiptHash'));
  const entries = [dispatch, receipt, release, approval];
  bound(new Set(entries.map(item => identifier(item.id))).size === entries.length
    && entries.slice(1).every(item => item.draftId === dispatch.draftId && item.actorId === dispatch.actorId
      && item.revision === dispatch.revision));
  bound(approval.payload.draftId === dispatch.draftId && approval.payload.revision === dispatch.revision
    && approval.payload.actor?.id === dispatch.actorId);
  validateWebsiteUpdateDispatch(dispatch.payload, approval);
  validateWebsiteUpdateReceipt(receipt.payload, dispatch);
  validateWebsiteUpdateRelease(release.payload, dispatch, receipt);
  return { dispatch, receipt, release };
}

/** A new text-only plan using the current native markup and the verified prior receipt. */
export function prepareWebsiteTextRollback({ transfer, current, editorialRubrics = {} } = {}) {
  const { dispatch, receipt, release } = checkedTransfer(transfer);
  const published = dispatch.payload.plan;
  const { publicProof } = receipt.payload;
  unchanged(current?.fingerprint === publicProof.afterFingerprint);
  let observed;
  try { observed = verifyWebsiteUpdateReadback({ baseline: dispatch.payload.baseline, after: current, plan: published }); }
  catch { unchanged(false); }
  unchanged(same(observed, publicProof));

  const rubrics = validateSpeciesRubrics(editorialRubrics);
  const currentBlocks = new Map(current.textBlocks.map(block => [block.blockId, block]));
  const changes = [];
  const operations = published.operations.map(previous => {
    const { rubricId, blockId } = previous, title = titles.get(rubricId);
    const block = currentBlocks.get(blockId);
    unchanged(block?.observedMarkupSupported === true && same(block.blocks, previous.after));
    const reversal = websiteRubricEdit(previous.after, previous.before, rubricId);
    bound(reversal && reversal.kind !== 'remove');
    const status = rubrics[rubricId]?.state;
    check(status === 'active' || !status && reversal.kind === 'replace', 'website_update_rollback_rubric_inactive',
      'Die Rücknahme benötigt eine aktive Fachrubrik im gemeinsamen Artbestand.', 409, { rubricId, title });
    changes.push({ rubricId, title, before: clone(reversal.before), after: clone(reversal.after),
      ...(reversal.kind === 'insert' && { kind: reversal.kind }) });
    return { rubricId, title, blockId, markupFingerprint: block.markupFingerprint,
      before: clone(previous.after), after: clone(previous.before) };
  });
  const target = { url: current.url, collectionId: current.collectionId, fingerprint: current.fingerprint };
  const schemaVersion = 1, body = { schemaVersion, target, operations };
  const plan = { ...body, applicable: true, planFingerprint: fingerprint(body) };
  buildWebsiteUpdateReadbackBaseline({ before: current, plan });
  const original = Object.freeze({ dispatchId: dispatch.id, dispatchHash: dispatch.payload.dispatchHash,
    receiptId: receipt.id, receiptHash: receipt.payload.receiptHash, releaseId: release.id, releaseHash: release.payload.releaseHash });
  return { plan, changes, original };
}
