import test from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint } from './contract.mjs';
import { initialDocument, normalizeSpeciesSnapshot } from './model.mjs';
import { pageAuthoringObjectId, pageImagesHash } from './shared.mjs';
import { CURRENT_PAGE_TEMPLATE_ID } from './templates.mjs';
import { buildWebsiteUpdateApproval, validateWebsiteUpdateApproval } from './website-update-approval.mjs';

const approvedAt = '2026-11-21T10:15:00.000Z';
const createdAt = '2026-11-21T10:15:00.010Z';
const badShape = { code: 'website_update_approval_invalid', status: 400 };
const wrongBinding = { code: 'website_update_approval_changed', status: 409 };

function reseal(value) {
  const { approvalHash: _prior, ...body } = value;
  return { ...body, approvalHash: fingerprint(body) };
}

function planFor(target, operations, applicable = true) {
  const body = { schemaVersion: 1, target, operations };
  return { ...body, applicable, planFingerprint: fingerprint(body) };
}

function fixture() {
  const id = 'website-review-test', projectId = 'project-test', speciesId = 'hippotragusniger';
  const species = normalizeSpeciesSnapshot({ slug: speciesId, scientificName: 'Hippotragus niger', commonName: 'Rappenantilope',
    taxonomy: [], general: [], status: '', revision: 'r1-species', dataSha256: fingerprint('species'), runtimeReady: true, normalAssets: {} },
  projectId, speciesId);
  const parentPath = '/wildlife/afrika';
  const document = initialDocument({ templateId: CURRENT_PAGE_TEMPLATE_ID, parentPath, species });
  const appearance = document.sections.find(section => section.id === 'appearance');
  appearance.blocks = [{ type: 'paragraph', text: 'Vertrauliche Entwurfsfassung' }];
  const draft = { id, projectId, revision: fingerprint('erste Seitenfassung'), contentHash: fingerprint(document), document };
  const reviewed = { revision: draft.revision, contentHash: draft.contentHash, imagesHash: pageImagesHash(document),
    reportHash: fingerprint('interner Prüfbericht'), previewHash: fingerprint('interne Vorschau'),
    review: { texts: true, images: true, layout: true }, missingAltAcknowledged: [] };
  const approval = { id: 'core-approval-test', kind: 'approval', draftId: id, revision: draft.revision,
    createdAt: '2026-11-21T10:12:00.000Z', payload: { ...reviewed, approvalHash: fingerprint(reviewed) } };
  const target = { url: `https://www.fnwildlifetravel.de${parentPath}/${speciesId}`, collectionId: 'ab'.repeat(12), fingerprint: fingerprint('öffentliche Beobachtung') };
  const operation = (rubricId, title, marker, after) => {
    const heading = { type: 'heading', level: 4, text: title };
    return { rubricId, title, blockId: `block-${marker.repeat(20)}`, markupFingerprint: fingerprint(marker),
      before: [heading, { type: 'paragraph', text: `Veröffentlichter Inhalt ${marker}` }],
      after: [heading, { type: 'paragraph', text: after }] };
  };
  const operations = [operation('appearance', 'Aussehen', 'a', 'Vertrauliche Entwurfsfassung'),
    operation('food', 'Nahrung', 'b', 'Vertraulicher Nahrungstext')];
  const sourceScope = fingerprint(['https://project.invalid', projectId, 'publisher-test']);
  return { draft, approval, sourceScope, bindingRevision: fingerprint('abgeglichener Seitenstand'), remoteObjectId: pageAuthoringObjectId(id),
    remoteRevision: 'remote-42', remoteDataHash: fingerprint('gemeinsamer Seitenstand'), speciesRevision: 'r3-species',
    actor: { id: 'publisher-test', projectId, role: 'publisher', userVersion: 3 },
    target: { ...target, observation: { html: 'Vertraulicher Rohtext' } }, plan: planFor(target, operations), approvedAt };
}

test('creates a private text-free receipt for exactly the selected block operations in order', () => {
  const input = fixture(), result = buildWebsiteUpdateApproval(input);
  assert.equal(result.planFingerprint, input.plan.planFingerprint);
  assert.equal(result.revision, input.draft.revision);
  assert.equal(result.coreApproval.reportHash, input.approval.payload.reportHash);
  assert.equal(result.remoteRevision, input.remoteRevision);
  assert.equal(result.speciesRevision, input.speciesRevision);
  assert.deepEqual(result.selectedBlocks, input.plan.operations.map(({ blockId, rubricId, markupFingerprint, before, after }) =>
    ({ blockId, rubricId, markupFingerprint, beforeHash: fingerprint(before), afterHash: fingerprint(after) })));
  assert.deepEqual(result.target, input.plan.target);
  assert.doesNotMatch(JSON.stringify(result), /Vertraulich|Veröffentlicht|Aussehen|Nahrung|https:\/\/project\.invalid/);
  const stored = JSON.parse(JSON.stringify(result));
  assert.deepEqual(validateWebsiteUpdateApproval(stored, { draft: input.draft, approval: input.approval,
    actorId: input.actor.id, sourceScope: input.sourceScope, createdAt }), result);
});

test('structural insertion cannot be approved by the ordinary website text transfer', () => {
  const input = fixture(), { target, operations } = input.plan;
  const [appearance, food] = operations;
  const insert = { ...appearance, before: food.before, after: [...food.before, ...appearance.before] };
  const plan = planFor(target, [insert]);
  assert.throws(() => buildWebsiteUpdateApproval({ ...input, plan }), badShape);
  const spec = { dispatchId: '12345678-1234-4234-8234-1234567890ab', receiptHash: fingerprint('confirmed receipt') };
  const allowed = buildWebsiteUpdateApproval({ ...input, plan, rollback: spec });
  assert.equal(allowed.rollbackOf, spec.dispatchId);
  assert.equal(allowed.rollbackReceiptHash, spec.receiptHash);
});

test('requires an applicable plan with unchanged operations and the same observed target', () => {
  const input = fixture();
  assert.throws(() => buildWebsiteUpdateApproval({ ...input, plan: { ...input.plan, applicable: false } }), badShape);
  assert.throws(() => buildWebsiteUpdateApproval({ ...input, plan: planFor(input.plan.target, []) }), badShape);
  const reordered = { ...input.plan, operations: [...input.plan.operations].reverse() };
  assert.throws(() => buildWebsiteUpdateApproval({ ...input, plan: reordered }), wrongBinding);
  const mutated = structuredClone(input.plan);
  mutated.operations[0].after[1].text = 'Seit der Auswahl geändert';
  assert.throws(() => buildWebsiteUpdateApproval({ ...input, plan: mutated }), wrongBinding);
  assert.throws(() => buildWebsiteUpdateApproval({ ...input,
    target: { ...input.target, fingerprint: fingerprint('geänderte Beobachtung') } }), wrongBinding);
});

test('rejects duplicate rubrics, duplicate CMS blocks and no-op selections even when the input plan is rehashed', () => {
  const input = fixture();
  const [first, second] = input.plan.operations;
  for (const invalid of [{ ...second, rubricId: first.rubricId }, { ...second, blockId: first.blockId }, { ...second, after: second.before }]) {
    assert.throws(() => buildWebsiteUpdateApproval({ ...input, plan: planFor(input.plan.target, [first, invalid]) }), badShape);
  }
});

test('stored receipts fail for modified bindings, hidden fields, foreign actors and stale internal approvals', () => {
  const input = fixture(), value = buildWebsiteUpdateApproval(input);
  const foreignPath = value.target.url.replace('/afrika/', '/island/');
  const altered = reseal({ ...value, target: { ...value.target, url: foreignPath } });
  assert.throws(() => validateWebsiteUpdateApproval(altered, { draft: input.draft }), wrongBinding);
  const changedActor = reseal({ ...value, actor: { ...value.actor, id: 'another-publisher' } });
  assert.throws(() => validateWebsiteUpdateApproval(changedActor, { actorId: input.actor.id }), wrongBinding);
  assert.throws(() => validateWebsiteUpdateApproval(value, { sourceScope: fingerprint('fremde Projektanmeldung') }), wrongBinding);
  const stale = { ...input.approval, payload: { ...input.approval.payload, reportHash: fingerprint('späterer Bericht') } };
  assert.throws(() => validateWebsiteUpdateApproval(value, { approval: stale }), wrongBinding);
  const changed = { ...value, selectedBlocks: [...value.selectedBlocks].reverse() };
  assert.throws(() => validateWebsiteUpdateApproval(changed), wrongBinding);
  const extraText = reseal({ ...value, selectedBlocks: [{ ...value.selectedBlocks[0], raw: 'Vertraulicher Text' }] });
  assert.throws(() => validateWebsiteUpdateApproval(extraText), badShape);
  assert.throws(() => buildWebsiteUpdateApproval({ ...input, actor: { ...input.actor, role: 'contributor' } }), badShape);
});

test('binds canonical time to the core approval and journal insertion', () => {
  const input = fixture(), value = buildWebsiteUpdateApproval(input);
  for (const time of ['2026-11-31T10:12:00.000Z', '21.11.2026', '2026-11-21T10:15:00Z']) {
    assert.throws(() => buildWebsiteUpdateApproval({ ...input, approvedAt: time }), badShape);
  }
  assert.throws(() => buildWebsiteUpdateApproval({ ...input, approvedAt: '2026-11-21T10:11:00.000Z' }), wrongBinding);
  assert.throws(() => validateWebsiteUpdateApproval(value, { createdAt: '2026-11-21T10:14:59.999Z' }), wrongBinding);
});
