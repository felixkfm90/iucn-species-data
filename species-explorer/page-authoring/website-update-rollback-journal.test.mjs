import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { validatePageAuthoringJournal } from '../shared-project/project-journal-backup.mjs';
import { fingerprint } from './contract.mjs';
import { pageWorkspaceScope } from './repository.mjs';
import { encodePageAuthoringDraft, pageAuthoringObjectId, pageAuthoringServerEvidence } from './shared.mjs';
import { CLOCK, fixture } from './test-fixture.mjs';
import { buildWebsiteUpdateApproval } from './website-update-approval.mjs';
import { buildWebsiteUpdateDispatch, buildWebsiteUpdateReceipt, buildWebsiteUpdateRelease,
  WEBSITE_TEXT_DISPATCH, WEBSITE_TEXT_RECEIPT, WEBSITE_TEXT_RELEASE, websiteUpdateEditorScope } from './website-update-execution-record.mjs';

const projectId = 'project-a';
const actorId = 'felix';
const origin = 'https://project.example.org';
const sourceScope = fingerprint([origin, projectId, actorId]);
const revised = { code: 'website_update_rollback_changed', status: 409 };

function sealed(body, hashField) { return { ...body, [hashField]: fingerprint(body) }; }
function inspect(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try { return validatePageAuthoringJournal(db, { deviceId: 'device-ec2d31f7-0485-4a04-96c4-b40e233b126a', projectIds: [projectId] }); }
  finally { db.close(); }
}

async function journal(t) {
  const example = fixture(t), template = await example.ready();
  const repo = example.repository.scoped({ origin, actorId });
  const draft = repo.commit({ projectId, actorId, id: template.id, create: true,
    mutationId: randomUUID(), intentHash: fingerprint('scoped-create'), document: template.document }).draft;
  const service = example.build(repo), request = { draftId: draft.id, expectedRevision: draft.revision };
  const preview = await service.preview('publisher', { ...request, mutationId: randomUUID() });
  const { artifact: coreApproval } = await service.approve('publisher', { ...request, mutationId: randomUUID(),
    previewId: preview.artifact.id, reportHash: preview.report.reportHash,
    review: { texts: true, images: true, layout: true }, missingAltAcknowledged: [] });
  const remoteObjectId = pageAuthoringObjectId(draft.id), remoteRevision = randomUUID(), objectOrdinal = 1;
  const data = encodePageAuthoringDraft(draft, { approval: coreApproval.payload, adoptUnlinkedApprovals: true });
  const existingApproval = { ...coreApproval.payload, kind: 'approval', actorRole: 'publisher', actorId,
    objectId: remoteObjectId, objectOrdinal, objectRevision: remoteRevision };
  const pageAuthoringEvidence = pageAuthoringServerEvidence({ objectId: remoteObjectId, objectRevision: remoteRevision,
    objectOrdinal, data, receipts: [existingApproval] });
  const remote = { kind: 'page', id: remoteObjectId, revision: remoteRevision, ordinal: objectOrdinal, data, pageAuthoringEvidence };
  const remoteDataHash = fingerprint(data);
  const { bindingRevision } = repo.putWorkspaceLink({ projectId, draftId: draft.id, expectedBindingRevision: null,
    binding: { origin, actorId, projectId, draftId: draft.id, baseLocalRevision: draft.revision, remoteRevision, remoteDataHash,
      remoteObject: remote, confirmedObject: remote, frameLocalRevision: null, frameHash: null, approvalId: null, state: 'synced', errorCode: null } });
  const record = (kind, payload) => repo.recordArtifact({ projectId, actorId, draftId: draft.id,
    expectedRevision: draft.revision, expectedBindingRevision: bindingRevision, mutationId: randomUUID(),
    intentHash: fingerprint(payload), kind, payload }).artifact;
  const url = `https://www.fnwildlifetravel.de${draft.document.parentPath}/${draft.document.slug}`;
  const collectionId = 'ab'.repeat(12), speciesRevision = randomUUID();
  const beforeBlocks = [{ type: 'heading', level: 4, text: 'Aussehen' }, { type: 'paragraph', text: 'Öffentlicher Altstand.' }];
  const afterBlocks = [{ type: 'heading', level: 4, text: 'Aussehen' }, { type: 'paragraph', text: 'Geprüfte Neufassung.' }];
  const beforeFingerprint = fingerprint('observable-before'), publishedFingerprint = fingerprint('observable-after');
  const unchangedFingerprint = fingerprint('same surrounding article');
  function plan(reversing, after = reversing ? beforeBlocks : afterBlocks) {
    const target = { url, collectionId, fingerprint: reversing ? publishedFingerprint : beforeFingerprint };
    const operations = [{ rubricId: 'appearance', title: 'Aussehen', blockId: `block-${'ab'.repeat(12)}`,
      markupFingerprint: fingerprint(reversing ? 'new markup' : 'old markup'), before: reversing ? afterBlocks : beforeBlocks, after }];
    const body = { schemaVersion: 1, target, operations };
    return { ...body, applicable: true, planFingerprint: fingerprint(body) };
  }
  function approve(plan, original) {
    const rollback = original && { dispatchId: original.dispatch.id, receiptHash: original.receipt.payload.receiptHash };
    return record('website-text-approval', buildWebsiteUpdateApproval({ draft, approval: coreApproval, sourceScope,
      bindingRevision, remoteObjectId, remoteRevision, remoteDataHash, speciesRevision, actor: { id: actorId, projectId, role: 'publisher', userVersion: 1 },
      target: plan.target, plan, approvedAt: CLOCK, rollback }));
  }
  function dispatch(approval, plan, surroundings = unchangedFingerprint, legacy = false) {
    const baseline = sealed({ schemaVersion: 1, url, collectionId, planFingerprint: plan.planFingerprint,
      beforeFingerprint: plan.target.fingerprint, unchangedFingerprint: surroundings, regionalOverviewObserved: false,
      selectedBlocks: approval.payload.selectedBlocks }, 'baselineHash');
    const { dispatchHash, operationId, ...body } = buildWebsiteUpdateDispatch({ approval, plan, baseline,
      browserTitle: 'Artseite', startedAt: CLOCK, operationId: randomUUID() });
    const payload = legacy ? sealed({ ...body, schemaVersion: 1 }, 'dispatchHash') : { ...body, dispatchHash, operationId };
    return record(WEBSITE_TEXT_DISPATCH, payload);
  }
  function finish(dispatch, state) {
    const { plan, baseline } = dispatch.payload, published = state === 'published';
    const editor = { ...websiteUpdateEditorScope(plan), phase: published ? 'after' : 'before', saved: true, reopened: true };
    const publicProof = published ? sealed({ schemaVersion: 1, url, collectionId, planFingerprint: plan.planFingerprint,
      beforeFingerprint: baseline.beforeFingerprint, afterFingerprint: dispatch.payload.rollbackOf ? beforeFingerprint : publishedFingerprint,
      unchangedFingerprint, regionalOverviewObserved: false, selectedBlocks: plan.operations.map(({ rubricId, blockId, after }) =>
        ({ rubricId, blockId, afterHash: fingerprint(after) })) }, 'proofHash')
      : { baselineHash: baseline.baselineHash, beforeFingerprint: baseline.beforeFingerprint };
    const receipt = record(WEBSITE_TEXT_RECEIPT, buildWebsiteUpdateReceipt({ dispatch, state, editor, publicProof, checkedAt: CLOCK }));
    if (dispatch.payload.schemaVersion === 1) return { dispatch, receipt };
    const release = record(WEBSITE_TEXT_RELEASE, buildWebsiteUpdateRelease({ dispatch, receipt, confirmedAt: CLOCK }));
    return { dispatch, receipt, release };
  }
  return { repo, draft, plan, approve, dispatch, finish, filename: example.filename };
}

test('rollback history preserves its published source across unchanged attempts and blocks a second restored write', async t => {
  const f = await journal(t), forward = f.plan(false);
  const inFlight = f.dispatch(f.approve(forward), forward);
  const candidate = options => f.repo.websiteTextRollbackCandidate(projectId, f.draft.id, options);
  assert.equal(candidate(), null);
  const original = f.finish(inFlight, 'published'), inverse = f.plan(true);
  assert.deepEqual(candidate(), original);
  assert.throws(() => f.approve(f.plan(true, [{ type: 'heading', level: 4, text: 'Aussehen' }, { type: 'paragraph', text: 'Fremder Text.' }]), original), revised);
  const firstApproval = f.approve(inverse, original);
  assert.throws(() => f.dispatch(firstApproval, inverse, fingerprint('changed surrounding layout')), revised);
  const first = f.dispatch(firstApproval, inverse);
  assert.equal(candidate(), null);
  assert.equal(candidate({ ongoingApprovalId: randomUUID() }), null);
  assert.deepEqual(candidate({ ongoingApprovalId: firstApproval.id }), original);
  assert.throws(() => f.approve(inverse, original), revised);
  inspect(f.filename);
  f.finish(first, 'unchanged');
  assert.deepEqual(candidate(), original);
  const secondApproval = f.approve(inverse, original);
  f.finish(f.dispatch(secondApproval, inverse), 'published');
  assert.equal(candidate(), null);
  assert.throws(() => f.approve(inverse, original), revised);
  inspect(f.filename);

  const db = new DatabaseSync(f.filename);
  try {
    const { approvalHash: _oldHash, ...body } = secondApproval.payload;
    const wrongReceipt = sealed({ ...body, rollbackReceiptHash: fingerprint('another source receipt') }, 'approvalHash');
    const scoped = pageWorkspaceScope(origin, actorId);
    db.prepare(`UPDATE artifacts_${scoped} SET payload_json=? WHERE id=?`).run(JSON.stringify(wrongReceipt), secondApproval.id);
  } finally { db.close(); }
  assert.throws(() => inspect(f.filename), /Website-Rücknahme verweist auf keine passende letzte bestätigte Originalübertragung/u);
});

test('a legacy publication is readable and blocks rollback to an older modern publication', async t => {
  const f = await journal(t), forward = f.plan(false), inverse = f.plan(true);
  const modern = f.finish(f.dispatch(f.approve(forward), forward), 'published');
  assert.deepEqual(f.repo.websiteTextRollbackCandidate(projectId, f.draft.id), modern);
  const legacy = f.finish(f.dispatch(f.approve(forward), forward, undefined, true), 'published');
  assert.equal(f.repo.websiteTextTransfer(projectId, f.draft.id).dispatch.id, legacy.dispatch.id);
  assert.equal(f.repo.websiteTextRollbackCandidate(projectId, f.draft.id), null);
  assert.throws(() => f.approve(inverse, legacy), revised);
  assert.throws(() => f.approve(inverse, modern), revised);
  inspect(f.filename);
});
