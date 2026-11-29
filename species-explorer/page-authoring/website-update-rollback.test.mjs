import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fingerprint } from './contract.mjs';
import { renderRichText } from './compose.mjs';
import { observeWebsitePublicTextBlocks, websiteTextBlockIdentity } from '../website-alt-parser.mjs';
import { initialDocument, normalizeSpeciesSnapshot } from './model.mjs';
import { pageAuthoringObjectId, pageImagesHash } from './shared.mjs';
import { CURRENT_PAGE_TEMPLATE_ID } from './templates.mjs';
import { buildWebsiteUpdateApproval } from './website-update-approval.mjs';
import { buildWebsiteUpdateDispatch, buildWebsiteUpdateReceipt, buildWebsiteUpdateRelease, websiteUpdateEditorScope } from './website-update-execution-record.mjs';
import { buildWebsiteUpdateReadbackBaseline, verifyWebsiteUpdateReadback } from './website-update-readback.mjs';
import { prepareWebsiteTextRollback } from './website-update-rollback.mjs';

const url = 'https://www.fnwildlifetravel.de/wildlife/afrika/pantheraleo';
const collectionId = 'ab'.repeat(12);
const paragraph = text => ({ type: 'paragraph', text });
const heading = (text, level = 4) => ({ type: 'heading', level, text });
const time = minute => `2026-11-21T10:${minute}:00.000Z`;
const unavailable = { code: 'website_update_rollback_unavailable', status: 409 };
const drift = { code: 'website_update_rollback_drift', status: 409 };

function observed(textBlocks) {
  const sections = [];
  for (const block of textBlocks.flatMap(item => item.blocks)) {
    if (block.type === 'heading') sections.push({ heading: block.text, level: block.level, blocks: [] });
    else sections.at(-1).blocks.push(block.type === 'numbered-list' ? { type: 'bullet-list', items: block.items } : block);
  }
  const heroSource = { source: 'https://images.squarespace-cdn.com/content/v1/test/cover.jpg', x: 0.3, y: 0.6 };
  const observation = { url, title: 'Löwe', parentPath: '/wildlife/afrika', sections, introduction: [], warnings: [], images: [],
    presentation: { hero: null, overview: null } };
  const article = { url, collectionId, browserTitle: 'Löwe — FN Wildlife & Travel', observation, textBlocks, heroSource };
  const regionOverview = { url: url.slice(0, url.lastIndexOf('/')), collectionId: 'cd'.repeat(12), text: 'Löwe in Afrika', x: 0.5, y: 0.5 };
  return structuredClone({ ...article, fingerprint: fingerprint({ ...article, textBlocks: textBlocks.map(websiteTextBlockIdentity) }), regionOverview });
}

function native(id, blocks, phase) {
  return { blockId: `block-${id.repeat(24)}`, blocks, observedMarkupSupported: true, markupFingerprint: fingerprint([id, phase, blocks]) };
}

function nativeGrouped(blocks, styled = true) {
  let contents = renderRichText(blocks);
  if (styled) contents = contents.replace('<p>Unveränderte Besonderheiten.', '<p style="white-space: pre-wrap;">Unveränderte Besonderheiten.');
  return observeWebsitePublicTextBlocks(`<main><section><div id="block-${'a'.repeat(24)}" class="sqs-block-html"
    data-sqsp-block="text" data-definition-name="website.components.html"><div class="sqs-block-content">
    <div class="sqs-text-block-container"><div class="sqs-html-content" data-sqsp-text-block-content>${contents}</div>
    </div></div></div></section></main>`)[0];
}

function fixture({ unchanged = false, unsupportedHistory = false, grouped = false, removed = false } = {}) {
  const oldParagraph = { ...paragraph('Ursprünglicher Absatz.'), ...(unsupportedHistory && { unsupportedFormat: true }) };
  const preceding = grouped ? [heading('Verbreitung'), paragraph('Unverändertes Vorkommen.')] : [];
  const following = grouped ? [heading('Besonderheiten'), paragraph('Unveränderte Besonderheiten.')] : [];
  const appearance = (blocks, phase) => grouped ? nativeGrouped(blocks) : native('a', blocks, phase);
  const previous = [appearance([...preceding, heading('AUSSEHEN'), oldParagraph, ...following], 'old'),
    native('b', [heading('Lebensraum'), paragraph('Unveränderte Savanne.')], 'stable'),
    native('c', [heading('Nahrung'), { type: 'numbered-list', items: ['Alt eins', 'Alt zwei'] }], 'old')];
  const latestAppearance = removed ? [...preceding, ...following]
    : [...preceding, heading('AUSSEHEN'), heading('Details', 5), paragraph('Veröffentlichter Absatz.'), ...following];
  const latest = [appearance(latestAppearance, 'new'), previous[1],
    native('c', [heading('Nahrung'), paragraph('Veröffentlichte Nahrung.')], 'new')];
  const before = observed(previous), current = observed(latest);
  const operations = [[0, 'appearance', 'Aussehen'], [2, 'food', 'Nahrung']].map(([index, rubricId, title]) => ({
    rubricId, title, blockId: previous[index].blockId, markupFingerprint: previous[index].markupFingerprint,
    before: previous[index].blocks, after: latest[index].blocks }));
  const planBody = { schemaVersion: 1, target: { url, collectionId, fingerprint: before.fingerprint }, operations };
  const plan = { ...planBody, applicable: true, planFingerprint: fingerprint(planBody) };
  const draftId = 'verified-rollback-fixture', actorId = 'publisher-fixture', projectId = 'project-fixture';
  const species = normalizeSpeciesSnapshot({ slug: 'pantheraleo', scientificName: 'Panthera leo', commonName: 'Löwe', assetName: 'Löwe',
    taxonomy: [], general: [], status: '', revision: 'species-1', dataSha256: fingerprint('species'), runtimeReady: true, normalAssets: {} },
  projectId, 'pantheraleo');
  const document = initialDocument({ templateId: CURRENT_PAGE_TEMPLATE_ID, species, parentPath: '/wildlife/afrika' });
  const revision = fingerprint(document), draft = { id: draftId, projectId, revision, contentHash: fingerprint(document), document };
  const core = { revision, contentHash: draft.contentHash, imagesHash: pageImagesHash(document), reportHash: fingerprint('report'),
    previewHash: fingerprint('preview'), review: { texts: true, images: true, layout: true }, missingAltAcknowledged: [] };
  const artifact = (kind, payload, createdAt) => ({ id: randomUUID(), kind, payload, createdAt, draftId, revision, actorId });
  const internal = artifact('approval', { ...core, approvalHash: fingerprint(core) }, time(11));
  const approvalContext = { draft, approval: internal, sourceScope: fingerprint('scope'),
    bindingRevision: fingerprint('binding'), remoteObjectId: pageAuthoringObjectId(draftId), remoteRevision: randomUUID(),
    remoteDataHash: fingerprint('remote'), speciesRevision: randomUUID(), actor: { id: actorId, projectId, role: 'publisher', userVersion: 1 } };
  const approval = artifact('website-text-approval', buildWebsiteUpdateApproval({ ...approvalContext,
    target: before, plan, approvedAt: time(12) }), time(12));
  const baseline = buildWebsiteUpdateReadbackBaseline({ before, plan });
  const dispatch = artifact('website-text-dispatch', buildWebsiteUpdateDispatch({ approval, plan, baseline,
    browserTitle: before.browserTitle, startedAt: time(13), operationId: randomUUID() }), time(13));
  const publicProof = unchanged ? { baselineHash: baseline.baselineHash, beforeFingerprint: before.fingerprint }
    : verifyWebsiteUpdateReadback({ baseline, after: current, plan });
  const editor = { ...websiteUpdateEditorScope(plan), phase: unchanged ? 'before' : 'after', saved: true, reopened: true };
  const receipt = artifact('website-text-receipt', buildWebsiteUpdateReceipt({ dispatch, state: unchanged ? 'unchanged' : 'published',
    editor, publicProof, checkedAt: time(14) }), time(14));
  const release = artifact('website-text-release', buildWebsiteUpdateRelease({ dispatch, receipt, confirmedAt: time(15) }), time(15));
  return { transfer: { approval, dispatch, receipt, release }, current, before, plan, approvalContext };
}

test('reverses only the original selected paragraphs and lists using their current native markup and the settled proof', () => {
  const originalInput = fixture(), prior = structuredClone(originalInput);
  const result = prepareWebsiteTextRollback(originalInput);
  const { plan, changes, original } = result;
  assert.deepEqual(plan.target, { url, collectionId, fingerprint: originalInput.current.fingerprint });
  const expected = originalInput.plan.operations.map(operation => ({ ...operation,
    markupFingerprint: originalInput.current.textBlocks.find(block => block.blockId === operation.blockId).markupFingerprint,
    before: operation.after, after: operation.before }));
  assert.deepEqual(plan.operations, expected);
  const { schemaVersion, target, operations } = plan;
  assert.equal(plan.planFingerprint, fingerprint({ schemaVersion, target, operations }));
  assert.deepEqual(changes, expected.map(({ rubricId, title, before, after }) => ({ rubricId, title, before, after })));
  assert.ok(Object.isFrozen(original));
  const { dispatch, receipt, release } = originalInput.transfer;
  assert.deepEqual(original, { dispatchId: dispatch.id, dispatchHash: dispatch.payload.dispatchHash,
    receiptId: receipt.id, receiptHash: receipt.payload.receiptHash, releaseId: release.id, releaseHash: release.payload.releaseHash });
  assert.deepEqual(originalInput, prior);
  changes[0].before[0].text = 'Anzeige versehentlich geändert';
  assert.equal(plan.operations[0].before[0].text, 'AUSSEHEN');
  assert.equal(verifyWebsiteUpdateReadback({ before: originalInput.current, after: originalInput.before, plan }).afterFingerprint,
    originalInput.before.fingerprint);
});

test('reverses a grouped native text block and shows only the selected rubric in the rollback review', () => {
  const input = fixture({ grouped: true });
  const { plan, changes } = prepareWebsiteTextRollback(input);
  const [original] = input.plan.operations;
  assert.deepEqual(plan.operations[0], { ...original, markupFingerprint: input.current.textBlocks[0].markupFingerprint,
    before: original.after, after: original.before });
  assert.deepEqual(changes[0], { rubricId: 'appearance', title: 'Aussehen',
    before: original.after.slice(2, -2), after: original.before.slice(2, -2) });
  assert.equal(verifyWebsiteUpdateReadback({ before: input.current, after: input.before, plan }).afterFingerprint,
    input.before.fingerprint);

  const driftedBlocks = structuredClone(input.current.textBlocks);
  driftedBlocks[0].blocks.at(-1).text = 'Geänderter Nachbarabschnitt.';
  assert.throws(() => prepareWebsiteTextRollback({ ...input, current: observed(driftedBlocks) }), drift);
  const changedMarkup = [nativeGrouped(original.after, false), ...input.current.textBlocks.slice(1)];
  assert.throws(() => prepareWebsiteTextRollback({ ...input, current: observed(changedMarkup) }), drift);
});

test('restores a removed rubric at its former position only in the separately approved, released rollback flow', () => {
  const input = fixture({ grouped: true, removed: true });
  const rubric = { state: 'active', text: 'Aktuelle redaktionelle Fassung' };
  const { plan, changes, original } = prepareWebsiteTextRollback({ ...input, editorialRubrics: { appearance: rubric } });
  const [removed] = input.plan.operations;
  assert.deepEqual(plan.operations[0], { ...removed, markupFingerprint: input.current.textBlocks[0].markupFingerprint,
    before: removed.after, after: removed.before });
  assert.deepEqual(changes[0], { rubricId: 'appearance', title: 'Aussehen', kind: 'insert', before: [], after: removed.before.slice(2, -2) });
  const approvedAt = time(16), approval = { ...input.transfer.approval, id: randomUUID(), createdAt: approvedAt,
    payload: buildWebsiteUpdateApproval({ ...input.approvalContext, target: input.current, plan, approvedAt, rollback: original }) };
  const baseline = buildWebsiteUpdateReadbackBaseline({ before: input.current, plan });
  const dispatch = buildWebsiteUpdateDispatch({ approval, plan, baseline, browserTitle: input.current.browserTitle,
    startedAt: time(17), operationId: randomUUID() });
  assert.equal(dispatch.rollbackOf, input.transfer.dispatch.id);
  assert.equal(approval.payload.rollbackReceiptHash, input.transfer.receipt.payload.receiptHash);
  assert.equal(verifyWebsiteUpdateReadback({ baseline, after: input.before, plan }).afterFingerprint, input.before.fingerprint);

  assert.throws(() => prepareWebsiteTextRollback({ ...input, transfer: { ...input.transfer, release: null } }), unavailable);
  assert.throws(() => prepareWebsiteTextRollback({ ...input, editorialRubrics: {} }),
    { code: 'website_update_rollback_rubric_inactive', details: { rubricId: 'appearance', title: 'Aussehen' } });
  assert.throws(() => prepareWebsiteTextRollback({ ...input, editorialRubrics: { appearance: { ...rubric, state: 'in-preparation' } } }),
    { code: 'website_update_rollback_rubric_inactive', details: { rubricId: 'appearance', title: 'Aussehen' } });
  const drifted = [nativeGrouped(removed.after, false), ...input.current.textBlocks.slice(1)];
  assert.throws(() => prepareWebsiteTextRollback({ ...input, current: observed(drifted) }), drift);
  const unstyledRestoration = observed([nativeGrouped(removed.before, false), ...input.before.textBlocks.slice(1)]);
  assert.throws(() => verifyWebsiteUpdateReadback({ baseline, after: unstyledRestoration, plan }),
    { code: 'website_update_readback_mismatch', status: 409 });
});

test('refuses an original that never published, has no joint release, or already represents a rollback', () => {
  const input = fixture();
  assert.throws(() => prepareWebsiteTextRollback(fixture({ unchanged: true })), unavailable);
  for (const omit of ['approval', 'receipt', 'release']) {
    assert.throws(() => prepareWebsiteTextRollback({ ...input, transfer: { ...input.transfer, [omit]: null } }), unavailable);
  }
  for (const part of ['approval', 'dispatch']) {
    const marked = structuredClone(input);
    marked.transfer[part].payload.rollbackOf = randomUUID();
    assert.throws(() => prepareWebsiteTextRollback(marked), unavailable);
  }
  const historical = structuredClone(input);
  historical.transfer.dispatch.payload.schemaVersion = 1;
  assert.throws(() => prepareWebsiteTextRollback(historical), unavailable);
});

test('validates exact stored approval, dispatch, receipt, and release bindings, including their owning draft and account', () => {
  const input = fixture();
  for (const alter of [
    value => { value.transfer.approval.payload.remoteDataHash = fingerprint('different synchronized source'); },
    value => { value.transfer.dispatch.payload.browserTitle = 'Anderer Browser-Titel'; },
    value => { value.transfer.receipt.payload.checkedAt = time(16); },
    value => { value.transfer.release.payload.receiptId = randomUUID(); },
    value => { value.transfer.receipt.actorId = 'someone-else'; },
    value => { value.transfer.release.draftId = 'different-draft'; },
  ]) {
    const changed = structuredClone(input);
    alter(changed);
    assert.throws(() => prepareWebsiteTextRollback(changed), value => value.status === 409);
  }
});

test('a fresh public hash and the prior full output proof must still agree, including changes external to the native text', () => {
  const input = fixture();
  const stale = { ...input, current: input.before };
  assert.throws(() => prepareWebsiteTextRollback(stale), drift);
  for (const alter of [
    value => { value.current.heroSource.x = 0.9; },
    value => { value.current.regionOverview.text = 'Die getrennte Regionsübersicht wurde geändert.'; },
    value => { value.current.regionOverview = null; },
    value => { value.current.collectionId = 'ee'.repeat(12); },
    value => { value.current.textBlocks[1].blocks[1].text = 'Eine unabhängige Rubrik wurde inzwischen geändert.'; },
    value => { value.current.textBlocks[0].observedMarkupSupported = false; },
  ]) {
    const changed = structuredClone(input);
    alter(changed);
    assert.throws(() => prepareWebsiteTextRollback(changed), drift);
  }
});

test('explicitly inactive editorial rubrics block the complete rollback and active overlay text does not replace the prior published blocks', () => {
  const input = fixture();
  for (const state of ['in-preparation', 'not-relevant', 'missing']) {
    assert.throws(() => prepareWebsiteTextRollback({ ...input, editorialRubrics: { food: { state, text: 'Privater Text' } } }),
      error => error.code === 'website_update_rollback_rubric_inactive' && error.details?.rubricId === 'food'
        && !JSON.stringify(error.details).includes('Privater Text'));
  }
  const selected = prepareWebsiteTextRollback({ ...input, editorialRubrics: { food: { state: 'active', text: 'Anderer aktueller Redaktionsstand' } } });
  assert.deepEqual(selected.plan.operations[1].after, input.plan.operations[1].before);
});

test('unsupported native markup cannot be approved or qualify for rollback', () => {
  assert.throws(() => fixture({ unsupportedHistory: true }), {
    code: 'website_update_approval_invalid', status: 400,
  });
});
