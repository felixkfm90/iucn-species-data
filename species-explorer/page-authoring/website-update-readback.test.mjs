import test from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint } from './contract.mjs';
import { renderRichText } from './compose.mjs';
import { parsePublishedSpeciesPage } from './website-import.mjs';
import { observeWebsitePublicTextBlocks, websiteTextBlockIdentity } from '../website-alt-parser.mjs';
import { buildWebsiteUpdateReadbackBaseline, verifyWebsiteUpdateReadback } from './website-update-readback.mjs';

const speciesId = 'pantheraleo';
const url = `https://www.fnwildlifetravel.de/wildlife/afrika/${speciesId}`;
const collectionId = 'ab'.repeat(12);
const browserTitle = 'Löwe — FN Wildlife & Travel';
const paragraph = text => ({ type: 'paragraph', text });
const heading = (text, level = 4) => ({ type: 'heading', text, level });
const numberedList = items => ({ type: 'numbered-list', items });
const list = items => ({ type: 'bullet-list', items });
const mismatch = { code: 'website_update_readback_mismatch', status: 409 };
const wrongBinding = { code: 'website_update_readback_binding', status: 409 };

function sealTarget({ url, collectionId, browserTitle, observation, textBlocks, ...extra }) {
  const binding = { url, collectionId, browserTitle, observation, textBlocks: textBlocks.map(websiteTextBlockIdentity),
    ...(Object.hasOwn(extra, 'heroSource') && { heroSource: extra.heroSource }) };
  return { ...extra, ...binding, textBlocks, fingerprint: fingerprint(binding) };
}

function planFor(source, operations) {
  const { url, collectionId, fingerprint: targetFingerprint } = source;
  const target = { url, collectionId, fingerprint: targetFingerprint };
  const body = { schemaVersion: 1, target, operations };
  return { ...body, applicable: true, planFingerprint: fingerprint(body) };
}

function nativeBlock(id, blocks, markup = id) {
  return { blockId: `block-${id.repeat(24)}`, observedMarkupSupported: true,
    markupFingerprint: fingerprint(markup), blocks };
}

function outlineSections(blocks) {
  const result = [];
  for (const block of blocks) {
    if (block.type === 'heading') result.push({ heading: block.text, level: block.level, blocks: [] });
    else result.at(-1).blocks.push(block.type === 'numbered-list' ? list(block.items) : block);
  }
  return result;
}

function fixture() {
  const oldAppearance = [heading('Aussehen'), paragraph('Die erste öffentliche Textfassung.')];
  const newAppearance = [heading('Aussehen'), paragraph('Geprüfte sichtbare Fassung.'), heading('Mähne', 5),
    numberedList(['Fellfarbe', 'Körperbau'])];
  const oldFood = [heading('Nahrung'), paragraph('Bisherige öffentliche Nahrung.')];
  const newFood = [heading('Nahrung'), paragraph('Freigegebener Nahrungstext.')];
  const habitat = [heading('Lebensraum'), paragraph('Unveränderter Lebensraum.')];
  const introduction = [paragraph('Öffentliche Einleitung.')];
  const opaque = { blockId: null, blocks: [], observedMarkupSupported: false, markupFingerprint: fingerprint('unbekannte Struktur') };
  const images = [
    { id: 'website-image-first', source: 'https://images.squarespace-cdn.com/content/v1/example/first.jpg', alt: 'Löwe im Gras', caption: 'Savanne', attribution: 'FN Wildlife & Travel' },
    { id: 'website-image-second', source: 'https://images.squarespace-cdn.com/content/v1/example/second.jpg', alt: 'Löwe im Profil', caption: 'Profil', attribution: 'FN Wildlife & Travel' },
  ];
  const hero = { imageId: images[0].id, x: 0.3, y: 0.7 };
  const regionOverview = { collectionId: 'cd'.repeat(12), url: 'https://www.fnwildlifetravel.de/wildlife/afrika',
    imageId: images[1].id, x: 0.15, y: 0.25, text: 'Beobachtung aus Afrika' };
  const observation = { url, parentPath: '/wildlife/afrika', title: 'Löwe', introduction, images,
    presentation: { hero, overview: null }, warnings: [] };
  const target = { url, collectionId, browserTitle, regionOverview };
  const appearanceBlock = nativeBlock('a', oldAppearance), foodBlock = nativeBlock('c', oldFood);
  const stable = [nativeBlock('0', [heading('Löwe', 3), ...introduction]), opaque];
  const before = sealTarget({ ...target, observation: { ...observation, sections: outlineSections([...oldAppearance, ...habitat, ...oldFood]) },
    textBlocks: [...stable, appearanceBlock, nativeBlock('b', habitat), foodBlock] });
  const after = sealTarget(structuredClone({ ...target, observation: { ...observation, sections: outlineSections([...newAppearance, ...habitat, ...newFood]) },
    textBlocks: [...stable, nativeBlock('a', newAppearance, 'changed-a'), nativeBlock('b', habitat), nativeBlock('c', newFood, 'changed-c')] }));
  const plan = planFor(before, [
    { rubricId: 'food', title: 'Nahrung', blockId: foodBlock.blockId, markupFingerprint: foodBlock.markupFingerprint, before: oldFood, after: newFood },
    { rubricId: 'appearance', title: 'Aussehen', blockId: appearanceBlock.blockId, markupFingerprint: appearanceBlock.markupFingerprint, before: oldAppearance, after: newAppearance },
  ]);
  return { before, after, plan };
}

function changedAfter(source, alter) {
  const candidate = structuredClone(source);
  alter(candidate);
  return sealTarget(candidate);
}

function renderedTextTarget(blocks, { styled = true, blockId = `block-${'a'.repeat(24)}` } = {}) {
  let contents = renderRichText(blocks);
  if (styled) contents = contents.replace('<p>Nachfolgender Abschnitt.', '<p style="white-space: pre-wrap;">Nachfolgender Abschnitt.');
  const html = `<!doctype html><html><head><title>Löwe</title><link rel="canonical" href="${url}"></head><body><main>
    <section data-section-id="${'e'.repeat(24)}"><div id="${blockId}" class="sqs-block-html" data-sqsp-block="text" data-definition-name="website.components.html">
    <div class="sqs-block-content"><div class="sqs-text-block-container"><div class="sqs-html-content" data-sqsp-text-block-content>${contents}</div></div></div>
    </div></section></main></body></html>`;
  return sealTarget({ url, collectionId, browserTitle: 'Löwe', regionOverview: null,
    observation: parsePublishedSpeciesPage({ url, html }, speciesId), textBlocks: observeWebsitePublicTextBlocks(html) });
}

test('proves only the selected native changes and resumes with a compact text-free baseline', () => {
  const input = fixture(), { before, after, plan } = input, original = structuredClone(input);
  const baseline = buildWebsiteUpdateReadbackBaseline({ before, plan });
  const proof = verifyWebsiteUpdateReadback(input);
  assert.deepEqual(verifyWebsiteUpdateReadback({ baseline: JSON.parse(JSON.stringify(baseline)), after, plan }), proof);
  assert.equal(proof.url, url);
  assert.equal(proof.collectionId, collectionId);
  assert.equal(proof.beforeFingerprint, before.fingerprint);
  assert.equal(proof.afterFingerprint, after.fingerprint);
  assert.equal(proof.unchangedFingerprint, baseline.unchangedFingerprint);
  assert.equal(proof.regionalOverviewObserved, true);
  assert.deepEqual(proof.selectedBlocks, plan.operations.map(({ blockId, rubricId, after }) =>
    ({ blockId, rubricId, afterHash: fingerprint(after) })));
  const { proofHash, ...body } = proof;
  assert.equal(proofHash, fingerprint(body));
  assert.doesNotMatch(JSON.stringify({ baseline, proof }), /Textfassung|Aussehen|Nahrung|Bild|Savanne|Fellfarbe/);
  assert.deepEqual(input, original);
});

test('optional element markup on an unrelated block preserves previously stored public identities and baselines', () => {
  const { before, after, plan } = fixture();
  const baseline = buildWebsiteUpdateReadbackBaseline({ before, plan });
  const observed = changedAfter(after, current => {
    current.textBlocks[3].elementFingerprints = current.textBlocks[3].blocks.map(fingerprint);
  });
  assert.equal(after.fingerprint, observed.fingerprint);
  assert.deepEqual(verifyWebsiteUpdateReadback({ baseline, after: observed, plan }), verifyWebsiteUpdateReadback({ baseline, after, plan }));
});

test('refuses a cached pre-edit page, partial application and any differing selected native semantics', () => {
  const input = fixture(), { before, after } = input;
  assert.throws(() => verifyWebsiteUpdateReadback({ ...input, after: before }), mismatch);
  for (const alter of [
    current => { current.textBlocks[2] = structuredClone(before.textBlocks[2]); },
    current => { current.textBlocks[2].blocks[3].type = 'bullet-list'; },
    current => { current.textBlocks[2].markupFingerprint = before.textBlocks[2].markupFingerprint; },
    current => { current.textBlocks[2].blockId = `block-${'d'.repeat(24)}`; },
    current => { current.textBlocks[2].observedMarkupSupported = false; },
    current => { current.textBlocks.push(structuredClone(current.textBlocks[2])); },
    current => { current.observation.sections[0].blocks[0].text = 'Abweichender sichtbarer Text'; },
    current => { current.observation.sections.splice(1, 1); },
  ]) assert.throws(() => verifyWebsiteUpdateReadback({ ...input, after: changedAfter(after, alter) }), mismatch);
});

test('refuses modifications to any unaffected block, visible article structure or presentation', () => {
  const input = fixture(), { after } = input;
  for (const alter of [
    current => { [current.textBlocks[1], current.textBlocks[2]] = [current.textBlocks[2], current.textBlocks[1]]; },
    current => { current.textBlocks[1].markupFingerprint = fingerprint('abweichender unbekannter Block'); },
    current => { current.textBlocks[3].blocks[1].text = 'Unbeabsichtigte Änderung'; },
    current => { current.observation.sections[2].blocks[0].text = 'Anderer Lebensraum'; },
    current => { current.observation.sections.reverse(); },
    current => { current.observation.images.reverse(); },
    current => { current.observation.images[0].caption = 'Andere Bildunterschrift'; },
    current => { current.observation.presentation.hero.x = 0.1; },
    current => { current.regionOverview.text = 'Anderer Kacheltext'; },
    current => { current.regionOverview = null; },
    current => { current.browserTitle = 'Anderer Browser-Titel'; },
    current => { current.observation.introduction.push(paragraph('Neu in der Einleitung.')); },
  ]) assert.throws(() => verifyWebsiteUpdateReadback({ ...input, after: changedAfter(after, alter) }), mismatch);
});

test('refuses a different public collection, stale source, edited approval and invalid baseline', () => {
  const input = fixture(), baseline = buildWebsiteUpdateReadbackBaseline(input);
  const { before, after, plan } = input;
  const otherCollection = changedAfter(after, current => { current.collectionId = 'c'.repeat(24); });
  assert.throws(() => verifyWebsiteUpdateReadback({ ...input, after: otherCollection }), wrongBinding);
  const altered = changedAfter(before, current => { current.browserTitle = 'Alter vorbereiteter Stand'; });
  assert.throws(() => verifyWebsiteUpdateReadback({ ...input, before: altered }), wrongBinding);
  const unbound = { ...plan, operations: [...plan.operations].reverse() };
  assert.throws(() => verifyWebsiteUpdateReadback({ ...input, plan: unbound }), wrongBinding);
  assert.throws(() => verifyWebsiteUpdateReadback({ baseline: { ...baseline, unchangedFingerprint: '0'.repeat(64) }, after, plan }), wrongBinding);
  assert.throws(() => verifyWebsiteUpdateReadback({ ...input, baseline }), wrongBinding);
});

test('identifies the evidence limit when a separate regional overview could not be observed', () => {
  const input = fixture();
  input.before.regionOverview = null;
  input.after.regionOverview = null;
  const proof = verifyWebsiteUpdateReadback(input);
  assert.equal(proof.regionalOverviewObserved, false);
});

test('binds a title image outside the gallery into the observed and unchanged hashes', () => {
  const input = fixture(), heroSource = { source: 'https://images.squarespace-cdn.com/content/v1/example/cover.jpg', x: 0.3, y: 0.6 };
  const bindHero = source => changedAfter(source, current => {
    current.heroSource = { ...heroSource };
    current.observation.presentation.hero = null;
  });
  const before = bindHero(input.before), after = bindHero(input.after), plan = planFor(before, input.plan.operations);
  assert.equal(verifyWebsiteUpdateReadback({ before, after, plan }).afterFingerprint, after.fingerprint);
  const moved = changedAfter(after, current => { current.heroSource.x = 0.4; });
  assert.throws(() => verifyWebsiteUpdateReadback({ before, after: moved, plan }), mismatch);
  const missing = changedAfter(after, current => { current.heroSource = null; });
  assert.throws(() => verifyWebsiteUpdateReadback({ before, after: missing, plan }), mismatch);
  const forged = { ...after, heroSource: { ...heroSource, y: 0.2 } };
  assert.throws(() => verifyWebsiteUpdateReadback({ before, after: forged, plan }), wrongBinding);
});

test('proves a rubric replacement inside a rendered Squarespace block while holding siblings fixed', () => {
  const blockId = `block-${'a'.repeat(24)}`;
  const preceding = [heading('Verbreitung'), paragraph('Vorhergehender Abschnitt.')];
  const following = [heading('Lebensraum'), paragraph('Nachfolgender Abschnitt.')];
  const beforeBlocks = [...preceding, heading('Aussehen'), paragraph('Öffentlicher Altstand.'), ...following];
  const afterBlocks = [...preceding, heading('Aussehen'), paragraph('Löwe & Löwin\nMit Abstand.'), heading('Mähne', 6),
    numberedList(['Erster Punkt', 'Zweiter Punkt']), ...following];
  const before = renderedTextTarget(beforeBlocks), after = renderedTextTarget(afterBlocks);
  const operation = { blockId, rubricId: 'appearance', title: 'Aussehen', markupFingerprint: before.textBlocks[0].markupFingerprint,
    before: beforeBlocks, after: afterBlocks };
  const plan = planFor(before, [operation]);
  const baseline = buildWebsiteUpdateReadbackBaseline({ before, plan });
  assert.equal(verifyWebsiteUpdateReadback({ baseline, after, plan }).selectedBlocks[0].afterHash, fingerprint(afterBlocks));

  const changedSiblingBlocks = [...afterBlocks.slice(0, -1), paragraph('Versehentlich geänderter Nachbarabschnitt.')];
  const changedSibling = renderedTextTarget(changedSiblingBlocks);
  assert.throws(() => verifyWebsiteUpdateReadback({ baseline, after: changedSibling, plan }), mismatch);
  assert.throws(() => verifyWebsiteUpdateReadback({ baseline, plan,
    after: sealTarget({ ...after, textBlocks: changedSibling.textBlocks }) }), mismatch);
  assert.throws(() => verifyWebsiteUpdateReadback({ baseline, plan,
    after: sealTarget({ ...after, observation: changedSibling.observation }) }), mismatch);
  const forgedPlan = planFor(before, [{ ...operation, after: changedSiblingBlocks }]);
  assert.throws(() => buildWebsiteUpdateReadbackBaseline({ before, plan: forgedPlan }), wrongBinding);

  const styleRemoved = renderedTextTarget(afterBlocks, { styled: false });
  assert.deepEqual(styleRemoved.textBlocks[0].blocks, after.textBlocks[0].blocks);
  assert.notEqual(styleRemoved.textBlocks[0].elementFingerprints.at(-1), after.textBlocks[0].elementFingerprints.at(-1));
  assert.throws(() => verifyWebsiteUpdateReadback({ baseline, after: styleRemoved, plan }), mismatch);
  const withoutWitness = target => changedAfter(target, value => { delete value.textBlocks[0].elementFingerprints; });
  assert.throws(() => buildWebsiteUpdateReadbackBaseline({ before: withoutWitness(before), plan }), mismatch);
  assert.throws(() => verifyWebsiteUpdateReadback({ baseline, after: withoutWitness(after), plan }), mismatch);
});

test('proves removal of a complete rubric from a still-populated block, including a styled standalone remainder', () => {
  const removed = [heading('Aussehen'), paragraph('Sichtbarer Abschnitt entfällt.'), heading('Details', 5), numberedList(['Alte Merkmale'])];
  const kept = [heading('Lebensraum'), paragraph('Nachfolgender Abschnitt. Zwei  Leerzeichen.')];
  const oldBlocks = [...removed, ...kept];
  const before = renderedTextTarget(oldBlocks), after = renderedTextTarget(kept);
  const { blockId, markupFingerprint } = before.textBlocks[0];
  const operation = { blockId, rubricId: 'appearance', title: 'Aussehen', markupFingerprint, before: oldBlocks, after: kept };
  const plan = planFor(before, [operation]);
  const baseline = buildWebsiteUpdateReadbackBaseline({ before, plan });
  const proof = verifyWebsiteUpdateReadback({ baseline: structuredClone(baseline), after, plan });
  assert.equal(proof.afterFingerprint, after.fingerprint);
  assert.deepEqual(proof.selectedBlocks, [{ rubricId: 'appearance', blockId, afterHash: fingerprint(kept) }]);
  assert.doesNotMatch(JSON.stringify({ baseline, proof }), /Sichtbarer Abschnitt|Nachfolgender Abschnitt|Alte Merkmale/);

  const emptyHeading = changedAfter(after, current => {
    current.observation.sections.unshift({ heading: 'Aussehen', level: 4, blocks: [] });
  });
  const duplicatedBefore = changedAfter(before, current => {
    current.observation.sections.push(structuredClone(current.observation.sections[0]));
  });
  assert.throws(() => buildWebsiteUpdateReadbackBaseline({ before: duplicatedBefore, plan: planFor(duplicatedBefore, [operation]) }), mismatch);
  assert.throws(() => verifyWebsiteUpdateReadback({ baseline, after: emptyHeading, plan }), mismatch);
  for (const unexpected of [before, renderedTextTarget(kept, { styled: false }),
    renderedTextTarget(kept, { blockId: `block-${'b'.repeat(24)}` }),
    changedAfter(after, current => { delete current.textBlocks[0].elementFingerprints; }),
    changedAfter(after, current => { current.observation.sections = structuredClone(before.observation.sections); })]) {
    assert.throws(() => verifyWebsiteUpdateReadback({ baseline, after: unexpected, plan }), mismatch);
  }
});
