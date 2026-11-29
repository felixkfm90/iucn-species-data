import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { validatePageAuthoringJournal } from '../shared-project/project-journal-backup.mjs';
import { fingerprint, sha256 } from './contract.mjs';
import { pageWorkspaceScope } from './repository.mjs';
import { encodePageAuthoringDraft, pageAuthoringObjectId, pageAuthoringServerEvidence } from './shared.mjs';
import { CLOCK, fixture } from './test-fixture.mjs';
import { prepareWebsiteGalleryAppend, verifyWebsiteGalleryAppend } from './website-gallery-append.mjs';
import { buildWebsiteGalleryAppendDispatch, buildWebsiteGalleryAppendUpload, buildWebsiteGalleryAppendReceipt, buildWebsiteGalleryAppendRelease,
  WEBSITE_GALLERY_APPEND_DISPATCH, WEBSITE_GALLERY_APPEND_UPLOAD, WEBSITE_GALLERY_APPEND_RECEIPT, WEBSITE_GALLERY_APPEND_RELEASE,
  websiteGalleryAppendTransferSettled } from './website-gallery-append-record.mjs';

const projectId = 'project-a', actorId = 'felix', origin = 'https://project.example.org';
const sourceScope = fingerprint([origin, projectId, actorId]);
const collectionId = 'ab'.repeat(12), sectionId = 'cd'.repeat(12), browserTitle = 'Test-Art';
const cdn = 'https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210';
const sealed = (body, key) => ({ ...body, [key]: fingerprint(body) });
const imageUsageId = source => `website-image-${fingerprint(source).slice(0, 32)}`;

function inspect(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try { return validatePageAuthoringJournal(db, { deviceId: 'device-ec2d31f7-0485-4a04-96c4-b40e233b126a', projectIds: [projectId] }); }
  finally { db.close(); }
}

async function journal(t) {
  const example = fixture(t), ready = await example.ready();
  const originals = ['photo-a', 'photo-b'].map((assetId, index) => {
    const cmsAssetId = randomUUID(), sourceUrl = `${cdn}/${cmsAssetId}/photo-${index}.png`;
    return { assetId, publicId: `public-${index}`, image: { id: imageUsageId(sourceUrl), source: sourceUrl,
      alt: `Bild ${index}`, caption: `Bild ${index}`, attribution: example.metadata.get(assetId).attribution },
      native: { cmsItemId: String(index + 1).repeat(24), cmsAssetId, sourceUrl } };
  });
  const suffix = ['photo-c', 'photo-d'].map((assetId, index) => {
    const { attribution, ...metadata } = example.metadata.get('photo-b'), bytes = Buffer.from(example.bytes.get('photo-b'));
    bytes[bytes.length - 1] += 3 + index;
    example.bytes.set(assetId, bytes);
    example.metadata.set(assetId, { ...metadata, id: assetId, sha256: sha256(bytes), attribution });
    return { id: `new-image-${index}`, assetId, alt: `Neues Foto ${index}`, caption: `Neues Foto ${index}`, decorative: false };
  });
  const base = await example.save(ready, document => {
    document.galleryRequested = true;
    document.images = [...originals.map(({ assetId, image }) => ({ id: image.id, assetId, alt: image.alt, caption: image.caption, decorative: false })), ...suffix];
  });
  const repo = example.repository.scoped({ origin, actorId });
  const draft = repo.commit({ projectId, actorId, id: base.id, create: true, mutationId: randomUUID(), intentHash: fingerprint('append-create'), document: base.document }).draft;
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
  const url = `https://www.fnwildlifetravel.de${draft.document.parentPath}/${draft.document.slug}`;
  const textBlocks = [{ blockId: `block-${'aa'.repeat(12)}` }], heroSource = null;
  function target(rows = originals) {
    const observation = { url, parentPath: draft.document.parentPath, title: browserTitle, sections: [], introduction: [], warnings: [],
      images: rows.map(row => row.image), presentation: { hero: null, overview: null } };
    const fingerprintInput = { url, collectionId, browserTitle, observation, textBlocks, heroSource };
    return { ...fingerprintInput, fingerprint: fingerprint(fingerprintInput), regionOverview: null, nativeGalleryShowCaptions: true,
      nativeGallery: { sectionId, items: rows.map(({ publicId: itemId, image }) => ({ itemId, source: image.source })) } };
  }
  function dispatch(operationId = randomUUID()) {
    const plan = prepareWebsiteGalleryAppend({ target: target(), document: draft.document, operationId });
    assert.ok(plan, 'fixture must form a valid append plan');
    return record(WEBSITE_GALLERY_APPEND_DISPATCH, buildWebsiteGalleryAppendDispatch({ plan, approval, sourceScope, bindingRevision,
      remoteObjectId, remoteRevision, remoteDataHash, speciesRevision, operationId, startedAt: CLOCK, browserTitle }));
  }
  function uploadBinding(dispatch, index) {
    const { id: usageId, fileName } = dispatch.payload.plan.additions[index], cmsAssetId = randomUUID();
    return { usageId, cmsItemId: (index + 3).toString().repeat(24), cmsAssetId, sourceUrl: `${cdn}/${cmsAssetId}/${fileName}`, fileName };
  }
  function appendUpload(dispatch, binding) {
    return record(WEBSITE_GALLERY_APPEND_UPLOAD, buildWebsiteGalleryAppendUpload({ dispatch, binding, confirmedAt: CLOCK }));
  }
  function receiptFor(dispatch, bindings, phase, checkpoint) {
    const { plan } = dispatch.payload, confirmed = phase === 'before' ? [] : phase === 'after' ? bindings : bindings.slice(0, checkpoint);
    const rows = confirmed.map(({ cmsItemId, cmsAssetId, sourceUrl }, index) => ({ publicId: `published-new-${index}`,
      image: { id: imageUsageId(sourceUrl), source: sourceUrl, alt: plan.additions[index].alt, caption: plan.additions[index].caption,
        attribution: plan.additions[index].attribution }, native: { cmsItemId, cmsAssetId, sourceUrl } }));
    const editor = { pageId: collectionId, path: new URL(url).pathname, sectionId, planFingerprint: plan.planFingerprint,
      phase, items: [...originals, ...rows].map(row => row.native), uploads: confirmed };
    const publicProof = verifyWebsiteGalleryAppend({ plan, observation: target([...originals, ...rows]), receipts: confirmed, phase, checkpoint });
    return buildWebsiteGalleryAppendReceipt({ dispatch, phase, editor, publicProof, checkedAt: CLOCK, uploads: bindings });
  }
  function release(dispatch, receipt) {
    return record(WEBSITE_GALLERY_APPEND_RELEASE, buildWebsiteGalleryAppendRelease({ dispatch, receipt, confirmedAt: CLOCK }));
  }
  return { repo, draft, filename: example.filename, record, dispatch, uploadBinding, appendUpload, receiptFor, release };
}

test('append records the exact approved upload prefix and settles a confirmed partial publication after the current draft changes', async t => {
  const f = await journal(t), operationId = randomUUID(), dispatch = f.dispatch(operationId);
  assert.equal(f.repo.websiteGalleryAppendTransfer(projectId, f.draft.id, randomUUID()), null);
  assert.equal(f.repo.websiteGalleryAppendTransfer(projectId, f.draft.id, operationId).dispatch.id, dispatch.id);
  assert.throws(() => f.dispatch(operationId), { code: 'website_update_repeat_blocked' });
  assert.throws(() => f.dispatch(), { code: 'website_update_recheck_required' });
  const first = f.uploadBinding(dispatch, 0), second = f.uploadBinding(dispatch, 1);
  assert.throws(() => f.appendUpload(dispatch, second));
  const firstUpload = f.appendUpload(dispatch, first);
  assert.throws(() => f.appendUpload(dispatch, { ...second, cmsItemId: first.cmsItemId }));
  const secondUpload = f.appendUpload(dispatch, second);
  const loaded = f.repo.websiteGalleryAppendTransferFromDispatch(projectId, dispatch);
  assert.deepEqual(loaded.uploads, [firstUpload, secondUpload]);
  inspect(f.filename);

  f.repo.commit({ projectId, actorId, id: f.draft.id, expectedRevision: f.draft.revision, mutationId: randomUUID(),
    intentHash: fingerprint('edit-after-append'), document: { ...f.draft.document, title: 'Nach der Übertragung bearbeitet' } });
  const receipt = f.record(WEBSITE_GALLERY_APPEND_RECEIPT, f.receiptFor(dispatch, [first, second], 'partial', 1));
  assert.equal(receipt.payload.state, 'partial');
  assert.deepEqual(receipt.payload.editor.uploads, [first]);
  assert.equal(websiteGalleryAppendTransferSettled(f.repo.websiteGalleryAppendTransferFromDispatch(projectId, dispatch)), false);
  const release = f.release(dispatch, receipt);
  assert.equal(release.payload.outcome, 'partial');
  assert.equal(websiteGalleryAppendTransferSettled(f.repo.websiteGalleryAppendTransferFromDispatch(projectId, dispatch)), true);
  assert.throws(() => f.appendUpload(dispatch, second), { code: 'website_gallery_append_evidence_invalid' });
  inspect(f.filename);
});

test('private replay rejects a forged native photo association even after resealing an older upload', async t => {
  const f = await journal(t), dispatch = f.dispatch();
  const first = f.uploadBinding(dispatch, 0), firstRow = f.appendUpload(dispatch, first);
  const second = f.uploadBinding(dispatch, 1);
  f.appendUpload(dispatch, second);
  const receipt = f.record(WEBSITE_GALLERY_APPEND_RECEIPT, f.receiptFor(dispatch, [first, second], 'after'));
  f.release(dispatch, receipt);
  inspect(f.filename);

  const db = new DatabaseSync(f.filename);
  try {
    const { uploadHash: _hash, ...valid } = firstRow.payload;
    const altered = sealed({ ...valid, binding: { ...first, cmsItemId: second.cmsItemId } }, 'uploadHash');
    const scoped = pageWorkspaceScope(origin, actorId);
    db.prepare(`UPDATE artifacts_${scoped} SET payload_json=? WHERE id=?`).run(JSON.stringify(altered), firstRow.id);
  } finally { db.close(); }
  assert.throws(() => inspect(f.filename));
});
