import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { validatePageAuthoringJournal } from '../shared-project/project-journal-backup.mjs';
import { fingerprint, sha256 } from './contract.mjs';
import { pageWorkspaceScope } from './repository.mjs';
import { encodePageAuthoringDraft, pageAuthoringObjectId, pageAuthoringServerEvidence } from './shared.mjs';
import { CLOCK, fixture } from './test-fixture.mjs';
import { galleryReorderTarget, prepareWebsiteGalleryReorder, verifyWebsiteGalleryReorder } from './website-gallery-reorder.mjs';
import { buildWebsiteGalleryDispatch, buildWebsiteGalleryReceipt, buildWebsiteGalleryRelease, websiteGalleryEditorScope,
  WEBSITE_GALLERY_DISPATCH, WEBSITE_GALLERY_RECEIPT, WEBSITE_GALLERY_RELEASE, websiteGalleryTransferSettled } from './website-gallery-reorder-record.mjs';
import { buildWebsiteUpdateApproval } from './website-update-approval.mjs';
import { buildWebsiteUpdateDispatch, WEBSITE_TEXT_DISPATCH } from './website-update-execution-record.mjs';

const projectId = 'project-a', actorId = 'felix', origin = 'https://project.example.org';
const sourceScope = fingerprint([origin, projectId, actorId]);
const pending = { code: 'website_update_recheck_required', status: 409 };
const repeated = { code: 'website_update_repeat_blocked', status: 409 };
function seal(body, key) { return { ...body, [key]: fingerprint(body) }; }

function inspect(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try { return validatePageAuthoringJournal(db, { deviceId: 'device-ec2d31f7-0485-4a04-96c4-b40e233b126a', projectIds: [projectId] }); }
  finally { db.close(); }
}

async function journal(t, { photoCount = 2 } = {}) {
  const example = fixture(t), ready = await example.ready();
  const assetIds = ['photo-a', 'photo-b'];
  while (assetIds.length < photoCount) {
    const index = assetIds.length, assetId = `photo-${index}`, bytes = Buffer.from(example.bytes.get('photo-b'));
    bytes[bytes.length - 1] += index;
    example.bytes.set(assetId, bytes);
    example.metadata.set(assetId, { ...example.metadata.get('photo-b'), id: assetId, sha256: sha256(bytes) });
    assetIds.push(assetId);
  }
  const gallery = assetIds.map((assetId, index) => {
    const source = `https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210/${randomUUID()}/photo-${index}.png`;
    const id = `website-image-${fingerprint(source).slice(0, 32)}`;
    return { assetId, image: { id, source, alt: `Bild ${index}`, caption: '', attribution: example.metadata.get(assetId).attribution },
      item: { itemId: `item-${index}`, source } };
  });
  const base = await example.save(ready, document => {
    document.galleryRequested = true;
    document.images = gallery.toReversed().map(({ assetId, image }) => ({ id: image.id, assetId, alt: image.alt, caption: '', decorative: false }));
  });
  const repo = example.repository.scoped({ origin, actorId });
  const draft = repo.commit({ projectId, actorId, id: base.id, create: true, mutationId: randomUUID(), intentHash: fingerprint('gallery-create'), document: base.document }).draft;
  const service = example.build(repo), request = { draftId: draft.id, expectedRevision: draft.revision };
  const preview = await service.preview('publisher', { ...request, mutationId: randomUUID() });
  const { artifact: approval } = await service.approve('publisher', { ...request, mutationId: randomUUID(), previewId: preview.artifact.id,
    reportHash: preview.report.reportHash, review: { texts: true, images: true, layout: true }, missingAltAcknowledged: [] });
  const remoteObjectId = pageAuthoringObjectId(draft.id), remoteRevision = randomUUID(), speciesRevision = randomUUID(), objectOrdinal = 1;
  const data = encodePageAuthoringDraft(draft, { approval: approval.payload, adoptUnlinkedApprovals: true });
  const existingApproval = { ...approval.payload, kind: 'approval', actorRole: 'publisher', actorId,
    objectId: remoteObjectId, objectOrdinal, objectRevision: remoteRevision };
  const pageAuthoringEvidence = pageAuthoringServerEvidence({ objectId: remoteObjectId, objectRevision: remoteRevision,
    objectOrdinal, data, receipts: [existingApproval] });
  const remote = { kind: 'page', id: remoteObjectId, revision: remoteRevision, ordinal: objectOrdinal, data, pageAuthoringEvidence };
  const remoteDataHash = fingerprint(data);
  const { bindingRevision } = repo.putWorkspaceLink({ projectId, draftId: draft.id, expectedBindingRevision: null,
    binding: { origin, actorId, projectId, draftId: draft.id, baseLocalRevision: draft.revision, remoteRevision, remoteDataHash,
      remoteObject: remote, confirmedObject: remote, frameLocalRevision: null, frameHash: null, approvalId: null, state: 'synced', errorCode: null } });
  const record = (kind, payload) => repo.recordArtifact({ projectId, actorId, draftId: draft.id, expectedRevision: draft.revision,
    expectedBindingRevision: bindingRevision, mutationId: randomUUID(), intentHash: fingerprint(payload), kind, payload }).artifact;
  const url = `https://www.fnwildlifetravel.de${draft.document.parentPath}/${draft.document.slug}`, collectionId = 'ab'.repeat(12);
  const browserTitle = 'Test-Art', textBlocks = [{ blockId: `block-${'ad'.repeat(12)}` }], heroSource = null;
  function target(rows) {
    const observation = { url, parentPath: draft.document.parentPath, title: browserTitle, sections: [], introduction: [], warnings: [],
      images: rows.map(row => row.image), presentation: { hero: null, overview: null } };
    const fingerprintInput = { url, collectionId, browserTitle, observation, textBlocks, heroSource };
    return { ...fingerprintInput, fingerprint: fingerprint(fingerprintInput), regionOverview: null,
      nativeGallery: { sectionId: 'cd'.repeat(12), items: rows.map(row => row.item) } };
  }
  const plan = prepareWebsiteGalleryReorder({ target: target(gallery), document: draft.document });
  assert.deepEqual(galleryReorderTarget(plan, 'after').nativeGallery.items, gallery.toReversed().map(row => row.item));
  const bindings = { sourceScope, bindingRevision, remoteObjectId, remoteRevision, remoteDataHash, speciesRevision };
  function dispatch(operationId = randomUUID()) {
    return record(WEBSITE_GALLERY_DISPATCH, buildWebsiteGalleryDispatch({ plan, approval, ...bindings, operationId, startedAt: CLOCK, browserTitle }));
  }
  function makeReceipt(dispatch, phase, checkpoint) {
    const rowsById = new Map(gallery.map(row => [row.item.itemId, row]));
    const expected = galleryReorderTarget(plan, phase, checkpoint);
    const observation = target(expected.nativeGallery.items.map(({ itemId }) => rowsById.get(itemId)));
    const publicProof = verifyWebsiteGalleryReorder({ plan, observation, phase, checkpoint });
    const editor = websiteGalleryEditorScope(plan, phase, checkpoint);
    return buildWebsiteGalleryReceipt({ dispatch, phase, editor, publicProof, checkedAt: CLOCK });
  }
  function writeReceipt(dispatch, phase, checkpoint) { return record(WEBSITE_GALLERY_RECEIPT, makeReceipt(dispatch, phase, checkpoint)); }
  function release(dispatch, receipt) { return record(WEBSITE_GALLERY_RELEASE, buildWebsiteGalleryRelease({ dispatch, receipt, confirmedAt: CLOCK })); }
  function textDispatch(operationId = randomUUID()) {
    const textTarget = { url, collectionId, fingerprint: plan.beforeFingerprint };
    const heading = { type: 'heading', level: 4, text: 'Aussehen' };
    const operations = [{ rubricId: 'appearance', title: 'Aussehen', blockId: textBlocks[0].blockId, markupFingerprint: fingerprint('markup'),
      before: [heading, { type: 'paragraph', text: 'Alt' }], after: [heading, { type: 'paragraph', text: 'Neu' }] }];
    const body = { schemaVersion: 1, target: textTarget, operations };
    const textPlan = { ...body, applicable: true, planFingerprint: fingerprint(body) };
    const textApproval = record('website-text-approval', buildWebsiteUpdateApproval({ draft, approval, ...bindings,
      actor: { id: actorId, projectId, role: 'publisher', userVersion: 1 }, target: textTarget, plan: textPlan, approvedAt: CLOCK }));
    const baseline = seal({ schemaVersion: 1, url, collectionId, planFingerprint: textPlan.planFingerprint, beforeFingerprint: textTarget.fingerprint,
      unchangedFingerprint: fingerprint('other public contents'), regionalOverviewObserved: false, selectedBlocks: textApproval.payload.selectedBlocks }, 'baselineHash');
    return record(WEBSITE_TEXT_DISPATCH, buildWebsiteUpdateDispatch({ approval: textApproval, plan: textPlan, baseline,
      browserTitle, startedAt: CLOCK, operationId }));
  }
  return { repo, draft, filename: example.filename, dispatch, makeReceipt, writeReceipt, release, textDispatch, record };
}

test('gallery and text share the open-operation and UUID guards, and historical gallery proof can settle after a local edit', async t => {
  const f = await journal(t), operationId = randomUUID(), dispatch = f.dispatch(operationId);
  assert.equal(f.repo.websiteGalleryTransfer(projectId, f.draft.id, randomUUID()), null);
  assert.equal(f.repo.websiteGalleryTransfer(projectId, f.draft.id, operationId).dispatch.id, dispatch.id);
  assert.deepEqual(f.repo.websiteGalleryTransferFromDispatch(projectId, dispatch), { dispatch, receipt: null, release: null });
  assert.throws(() => f.dispatch(operationId), repeated);
  assert.throws(() => f.dispatch(), pending);
  assert.throws(() => f.textDispatch(), pending);
  inspect(f.filename);

  const unchanged = f.writeReceipt(dispatch, 'before');
  assert.equal(websiteGalleryTransferSettled(f.repo.websiteGalleryTransfer(projectId, f.draft.id)), false);
  assert.throws(() => f.writeReceipt(dispatch, 'before'), { code: 'website_gallery_evidence_invalid' });
  f.release(dispatch, unchanged);
  assert.throws(() => f.textDispatch(operationId), repeated);
  const next = f.dispatch();
  f.repo.commit({ projectId, actorId, id: f.draft.id, expectedRevision: f.draft.revision,
    mutationId: randomUUID(), intentHash: fingerprint('edit-after-dispatch'), document: { ...f.draft.document, title: 'Neue lokale Fassung' } });
  assert.throws(() => f.dispatch(), { code: 'draft_conflict' });
  const published = f.writeReceipt(next, 'after');
  const release = f.release(next, published);
  assert.deepEqual(f.repo.websiteGalleryTransfer(projectId, f.draft.id), { dispatch: next, receipt: published, release });
  inspect(f.filename);
});

test('gallery cannot start with unresolved text, and backup rejects forged editor order even with a fresh receipt digest', async t => {
  const pendingText = await journal(t);
  pendingText.textDispatch();
  assert.throws(() => pendingText.dispatch(), pending);
  inspect(pendingText.filename);

  const f = await journal(t), dispatch = f.dispatch();
  const { receiptHash: _discard, ...valid } = f.makeReceipt(dispatch, 'after');
  const invalid = seal({ ...valid, editor: { ...valid.editor, order: valid.editor.order.toReversed() } }, 'receiptHash');
  assert.throws(() => f.record(WEBSITE_GALLERY_RECEIPT, invalid), { code: 'website_gallery_evidence_invalid' });
  const receipt = f.writeReceipt(dispatch, 'after');
  inspect(f.filename);
  const db = new DatabaseSync(f.filename);
  try {
    const scoped = pageWorkspaceScope(origin, actorId);
    db.prepare(`UPDATE artifacts_${scoped} SET payload_json=? WHERE id=?`).run(JSON.stringify(invalid), receipt.id);
  } finally { db.close(); }
  assert.throws(() => inspect(f.filename), /Galeriebeleg gehört nicht eindeutig/u);
});

test('gallery dispatch requires the latest local approval and the current confirmed shared page', async t => {
  const f = await journal(t);
  const workspace = f.repo.workspaceLink(projectId, f.draft.id);
  const { binding } = workspace;
  const changed = f.repo.putWorkspaceLink({ projectId, draftId: f.draft.id, expectedBindingRevision: workspace.bindingRevision,
    binding: { ...binding, confirmedObject: { ...binding.confirmedObject, localConflict: true } } });
  assert.throws(() => f.dispatch(), { code: 'website_gallery_approval_changed' });
  f.repo.putWorkspaceLink({ projectId, draftId: f.draft.id, expectedBindingRevision: changed.bindingRevision, binding });
  const approval = f.repo.latestArtifact(projectId, f.draft.id, 'approval', f.draft.revision);
  f.record('approval', approval.payload);
  assert.throws(() => f.dispatch(), { code: 'website_gallery_approval_changed' });
  inspect(f.filename);
});

test('a confirmed whole-drop checkpoint can settle, while backup and repository reject a false checkpoint', async t => {
  const f = await journal(t, { photoCount: 4 }), dispatch = f.dispatch();
  const { receiptHash: _receiptHash, ...valid } = f.makeReceipt(dispatch, 'partial', 1);
  const { proofHash: _proofHash, ...proof } = valid.publicProof;
  const wrongCheckpoint = seal({ ...valid, publicProof: seal({ ...proof, checkpoint: 2 }, 'proofHash') }, 'receiptHash');
  assert.throws(() => f.record(WEBSITE_GALLERY_RECEIPT, wrongCheckpoint), { code: 'website_gallery_evidence_invalid' });

  const receipt = f.writeReceipt(dispatch, 'partial', 1);
  assert.equal(receipt.payload.state, 'partial');
  assert.equal(receipt.payload.publicProof.checkpoint, 1);
  assert.throws(() => f.dispatch(), pending);
  const release = f.release(dispatch, receipt);
  assert.equal(release.payload.outcome, 'partial');
  assert.equal(websiteGalleryTransferSettled(f.repo.websiteGalleryTransfer(projectId, f.draft.id)), true);
  f.textDispatch();
  inspect(f.filename);

  const db = new DatabaseSync(f.filename);
  try {
    const scoped = pageWorkspaceScope(origin, actorId);
    db.prepare(`UPDATE artifacts_${scoped} SET payload_json=? WHERE id=?`).run(JSON.stringify(wrongCheckpoint), receipt.id);
  } finally { db.close(); }
  assert.throws(() => inspect(f.filename), /Galeriebeleg gehört nicht eindeutig/u);
});
