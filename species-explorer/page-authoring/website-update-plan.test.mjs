import test from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint } from './contract.mjs';
import { initialDocument, normalizeSpeciesSnapshot } from './model.mjs';
import { CURRENT_PAGE_TEMPLATE_ID, LEGACY_PAGE_TEMPLATE_ID } from './templates.mjs';
import { prepareExistingWebsiteTextUpdate } from './website-update-plan.mjs';
import { websiteRubricEdit, websiteRubricEditOutsideMarkup } from './website-text-rubric-span.mjs';

const speciesId = 'pantheraleo';
const parentPath = '/wildlife/afrika';
const url = `https://www.fnwildlifetravel.de${parentPath}/${speciesId}`;
const paragraph = text => ({ type: 'paragraph', text });
const heading = (text, level = 4) => ({ type: 'heading', level, text });
const list = (type, ...items) => ({ type, items });

function fixture(templateId = CURRENT_PAGE_TEMPLATE_ID) {
  const species = normalizeSpeciesSnapshot({ slug: speciesId, scientificName: 'Panthera leo', commonName: 'Löwe',
    taxonomy: [], general: [], status: '', revision: 'species-revision', dataSha256: 'a'.repeat(64), runtimeReady: true, normalAssets: {} },
  'fixture-project', speciesId);
  const document = initialDocument({ templateId, species, parentPath });
  const setSection = (id, blocks, title) => {
    const section = document.sections.find(item => item.id === id);
    section.requested = true;
    section.blocks = blocks;
    if (title) section.title = title;
    return section;
  };
  const textBlocks = [], sections = [];
  const observeSection = (key, title, blocks, imported = blocks) => {
    const block = { blockId: `block-${key.repeat(24)}`, markupFingerprint: key.repeat(64),
      observedMarkupSupported: true, blocks: [heading(title), ...blocks] };
    textBlocks.push(block);
    sections.push({ heading: title, level: 4, blocks: imported });
    return block;
  };
  const target = { url, collectionId: '1234567890abcdef12345678', fingerprint: 'f'.repeat(64), textBlocks,
    observation: { url, title: document.title, introduction: [], sections, images: [], presentation: { hero: null, overview: null }, warnings: [] } };
  return { document, target, setSection, observeSection };
}

test('a selected text change binds the old heading, native block and before/after semantics independently of photo or title changes', () => {
  const f = fixture();
  f.observeSection('a', 'Aussehen', [paragraph('Der Löwe hat eine Mähne.')]);
  const before = [paragraph('Früh am Morgen.'), list('numbered-list', 'In Ruhe warten.', 'Abstand halten.')];
  const after = [paragraph('Abends lohnt es sich ebenfalls.'), heading('Abstand', 5), list('bullet-list', 'Ruhig bleiben.')];
  const block = f.observeSection('b', 'BEOBACHTUNGSTIPPS', before, [before[0], list('bullet-list', ...before[1].items)]);
  f.target.observation.sections.unshift({ heading: 'Allgemein', level: 4, blocks: [] });
  f.target.observation.sections.push({ heading: 'Verbreitungskarte', level: 4, blocks: [] });
  f.setSection('appearance', [paragraph('Männchen tragen meist eine Mähne.')]);
  f.setSection('observation', after);
  f.document.title = 'Löwen in Afrika';
  f.document.images = [{ id: 'new-photo', alt: 'Löwe im Gras', caption: '', decorative: false, asset: { attribution: '' } }];
  f.document.presentation = { hero: { imageId: 'new-photo', x: 0.6, y: 0.5 } };
  const input = { target: f.target, document: f.document, selectedRubricIds: ['observation'],
    editorialRubrics: { observation: { state: 'active', text: 'Noch nicht bestätigte getrennte Statusfassung.' } } };
  const original = structuredClone(input);
  const result = prepareExistingWebsiteTextUpdate(input);
  assert.equal(result.applicable, true);
  assert.deepEqual(result.eligible.map(({ rubricId }) => rubricId), ['appearance', 'observation']);
  const expected = { rubricId: 'observation', title: 'Beobachtungstipp', blockId: block.blockId, markupFingerprint: block.markupFingerprint,
    before: [heading('BEOBACHTUNGSTIPPS'), ...before], after: [heading('BEOBACHTUNGSTIPPS'), ...after] };
  assert.deepEqual(result.operations, [expected]);
  assert.deepEqual(result.manualChanges.map(item => item.id), ['title', 'gallery', 'hero', 'heading:observation']);
  assert.deepEqual(result.selectionBlockers, []);
  assert.equal(result.planFingerprint, fingerprint({ schemaVersion: result.schemaVersion, target: result.target, operations: [expected] }));
  assert.doesNotMatch(JSON.stringify(result), /getrennte Statusfassung/);
  assert.deepEqual(input, original);
});

test('native collapsible spacing does not suggest updates but exact writing content and significant spacing are retained', () => {
  const f = fixture();
  f.observeSection('a', 'Verbreitung', [paragraph(' In Deutschland.')], [paragraph('In Deutschland.')]);
  f.observeSection('b', 'Beobachtungstipp', [paragraph('An Binnengewässern  zu finden.')], [paragraph('An Binnengewässern zu finden.')]);
  const appearance = f.observeSection('c', 'Aussehen', [paragraph(' Das Weibchen ist etwas  größer')],
    [paragraph('Das Weibchen ist etwas größer')]);
  f.observeSection('d', 'Lebensraum', [paragraph('Offene Waldgebiete.')]);
  f.setSection('distribution', [paragraph('In Deutschland.')]);
  f.setSection('observation', [paragraph('An Binnengewässern zu finden.')]);
  f.setSection('appearance', [paragraph('Das Weibchen ist etwas größer.')]);
  f.setSection('habitat', [paragraph('Offene\u00a0Waldgebiete.')]);

  const result = prepareExistingWebsiteTextUpdate({ target: f.target, document: f.document, selectedRubricIds: ['appearance'] });
  assert.deepEqual(result.eligible.map(item => item.rubricId), ['appearance', 'habitat']);
  assert.ok(!result.manualChanges.some(({ id }) => ['section:distribution:1', 'section:observation:1'].includes(id)));
  assert.equal(result.applicable, true);
  assert.deepEqual(result.operations[0].before, appearance.blocks);
  assert.deepEqual(result.operations[0].after, [heading('Aussehen'), paragraph('Das Weibchen ist etwas größer.')]);
});

test('inactive, missing and non-existing rubrics remain separately visible and a partial selection performs zero operations', () => {
  const f = fixture();
  f.observeSection('a', 'Aussehen', [paragraph('Schon öffentlich.')]);
  f.observeSection('b', 'Nahrung', [paragraph('Bisher öffentlich, soll entfallen.')]);
  f.setSection('appearance', [paragraph('Freigegebener Text.')]);
  f.setSection('food', [paragraph('Vertraulicher Entwurfstext')]);
  f.setSection('habitat', [paragraph('Erscheint bislang noch nicht.')]);
  const input = { target: f.target, document: f.document, editorialRubrics: { food: { state: 'in-preparation', text: 'Vertraulicher Statusinhalt' } } };
  let result = prepareExistingWebsiteTextUpdate({ ...input, selectedRubricIds: ['appearance', 'food'] });
  assert.deepEqual(result.eligible.map(item => item.rubricId), ['appearance']);
  assert.deepEqual(result.blockers.map(({ rubricId, code }) => [rubricId, code]),
    [['habitat', 'rubric-addition-requires-layout'], ['food', 'rubric-removal-requires-layout']]);
  assert.deepEqual(result.selectionBlockers, [result.blockers[1]]);
  assert.equal(result.applicable, false);
  assert.deepEqual(result.operations, []);
  assert.doesNotMatch(JSON.stringify(result), /Vertraulich/);

  result = prepareExistingWebsiteTextUpdate({ ...input, selectedRubricIds: ['appearance'] });
  assert.equal(result.applicable, true);
  assert.deepEqual(result.operations.map(item => item.rubricId), ['appearance']);
  assert.equal(result.blockers.length, 2);
});

test('an explicitly inactive rubric omitted in the approved draft can be removed from a retained native block', () => {
  const f = fixture();
  const first = f.observeSection('a', 'Aussehen', [paragraph('Das Aussehen bleibt.')]);
  const inactive = f.observeSection('b', 'Nahrung', [paragraph('Dieser öffentliche Abschnitt soll entfallen.')]);
  const following = f.observeSection('c', 'Beobachtungstipp', [paragraph('Unveränderter Hinweis.')]);
  const shared = { ...first, blocks: [...first.blocks, ...inactive.blocks, ...following.blocks] };
  shared.elementFingerprints = shared.blocks.map(fingerprint);
  f.target.textBlocks = [shared];
  f.setSection('appearance', [paragraph('Das Aussehen bleibt.')]);
  f.setSection('observation', [paragraph('Unveränderter Hinweis.')]);
  const input = { target: f.target, document: f.document, selectedRubricIds: ['food'],
    editorialRubrics: { food: { state: 'not-relevant', text: 'Private Redaktionsnotiz.' } } };
  const result = prepareExistingWebsiteTextUpdate(input);
  assert.equal(result.applicable, true);
  const [operation] = result.operations;
  assert.deepEqual(operation.before, shared.blocks);
  assert.deepEqual(operation.after, [...first.blocks, ...following.blocks]);
  assert.equal(result.manualChanges.some(({ id }) => id === 'section:food:1'), false);
  assert.doesNotMatch(JSON.stringify(result), /Private Redaktionsnotiz/);

  const edit = websiteRubricEdit(operation.before, operation.after, 'food');
  assert.equal(edit.kind, 'remove');
  assert.deepEqual(edit.before, inactive.blocks);
  assert.deepEqual(edit.after, []);
  assert.deepEqual(websiteRubricEditOutsideMarkup(operation.before, edit, 'before', shared.elementFingerprints),
    operation.after.map(fingerprint));
  assert.deepEqual(websiteRubricEditOutsideMarkup(operation.after, edit, 'after', operation.after.map(fingerprint)),
    operation.after.map(fingerprint));
  assert.equal(websiteRubricEdit(operation.after, operation.before, 'food').kind, 'insert');
  assert.equal(websiteRubricEdit(operation.before, [first.blocks[0], paragraph('Fremde Änderung.'), ...following.blocks], 'food'), null);

  assert.equal(prepareExistingWebsiteTextUpdate({ ...input, editorialRubrics: {} }).applicable, false);
  const section = f.document.sections.find(({ id }) => id === 'food');
  section.requested = true;
  assert.equal(prepareExistingWebsiteTextUpdate(input).applicable, false);
  section.requested = false;
  f.target.textBlocks = [first, inactive, following];
  assert.equal(prepareExistingWebsiteTextUpdate(input).selectionBlockers[0].code, 'rubric-removal-requires-layout');
});

test('a unique whole heading and every paragraph below it must be in one qualified native block', () => {
  const f = fixture();
  const body = [paragraph('Erster Absatz.'), heading('Sommerfell', 5), paragraph('Zweiter Absatz.')];
  const block = f.observeSection('a', 'Aussehen', body, [body[0]]);
  f.target.observation.sections.push({ heading: 'Sommerfell', level: 5, blocks: [body[2]] });
  const appearance = f.setSection('appearance', [paragraph('Neuer Text.')]);
  const input = { target: f.target, document: f.document, selectedRubricIds: ['appearance'] };
  assert.equal(prepareExistingWebsiteTextUpdate(input).applicable, true);

  f.target.textBlocks.push({ blockId: `block-${'c'.repeat(24)}`, markupFingerprint: 'c'.repeat(64), observedMarkupSupported: true,
    blocks: [paragraph('Unveränderter unabhängiger Block.')] });
  assert.equal(prepareExistingWebsiteTextUpdate(input).applicable, true);
  f.target.observation.sections[1].blocks.push(paragraph('Fortsetzung in einem anderen Block.'));
  assert.equal(prepareExistingWebsiteTextUpdate(input).selectionBlockers[0].code, 'rubric-split-across-blocks');
  f.target.observation.sections[1].blocks.pop();
  f.target.textBlocks[1].blockId = block.blockId;
  assert.equal(prepareExistingWebsiteTextUpdate(input).selectionBlockers[0].code, 'rubric-block-ambiguous');
  f.target.textBlocks.pop();
  f.target.observation.sections.push({ heading: 'Aussehen', level: 4, blocks: [paragraph('Andere Stelle.')] });
  assert.equal(prepareExistingWebsiteTextUpdate(input).selectionBlockers[0].code, 'rubric-heading-ambiguous');
  f.target.observation.sections.pop();
  block.observedMarkupSupported = false;
  assert.equal(prepareExistingWebsiteTextUpdate(input).selectionBlockers[0].code, 'rubric-block-unqualified');
  block.observedMarkupSupported = true;
  appearance.sources = [{ id: 'source-1', label: 'Quellenangabe' }];
  assert.equal(prepareExistingWebsiteTextUpdate(input).selectionBlockers[0].code, 'rubric-sources-require-manual-update');
});

test('selection is explicit, deterministic and a plan digest changes with native markup drift', () => {
  const f = fixture();
  const block = f.observeSection('a', 'Aussehen', [paragraph('Vorher')]);
  f.observeSection('b', 'Nahrung', [paragraph('Vorher')]);
  f.observeSection('c', 'Lebensraum', [paragraph('Unverändert')]);
  f.setSection('appearance', [paragraph('Nachher')]);
  f.setSection('food', [paragraph('Nachher')]);
  f.setSection('habitat', [paragraph('Unverändert')]);
  const input = { target: f.target, document: f.document };
  const preview = prepareExistingWebsiteTextUpdate(input);
  assert.equal(preview.applicable, false);
  assert.equal(preview.eligible.length, 2);
  assert.deepEqual(preview.operations, []);
  for (const [selectedRubricIds, code] of [
    [['appearance', 'injected-secret-text'], 'rubric-selection-unknown'],
    [['appearance', 'appearance'], 'rubric-selection-duplicate'],
    [['appearance', 'habitat'], 'rubric-no-qualified-change'],
    [{ appearance: true }, 'rubric-selection-invalid'],
  ]) {
    const result = prepareExistingWebsiteTextUpdate({ ...input, selectedRubricIds });
    assert.equal(result.applicable, false);
    assert.deepEqual(result.operations, []);
    assert.equal(result.selectionBlockers[0].code, code);
    assert.doesNotMatch(JSON.stringify(result), /injected-secret-text/);
  }
  const a = prepareExistingWebsiteTextUpdate({ ...input, selectedRubricIds: ['appearance', 'food'] });
  const b = prepareExistingWebsiteTextUpdate({ ...input, selectedRubricIds: ['food', 'appearance'] });
  assert.equal(a.planFingerprint, b.planFingerprint);
  assert.deepEqual(a.operations.map(({ rubricId }) => rubricId), ['appearance', 'food']);
  block.markupFingerprint = 'd'.repeat(64);
  assert.notEqual(prepareExistingWebsiteTextUpdate({ ...input, selectedRubricIds: ['appearance', 'food'] }).planFingerprint, a.planFingerprint);
});

test('a single selected rubric can change inside a shared native block while its neighbors remain intact', () => {
  const f = fixture();
  const appearance = f.observeSection('a', 'Aussehen', [paragraph('Ursprüngliches Aussehen.')]);
  const habitat = f.observeSection('b', 'Lebensraum', [paragraph('Ursprünglicher Lebensraum.')]);
  const food = f.observeSection('c', 'Nahrung', [paragraph('Unveränderte Nahrung.')]);
  const title = [heading('Löwe – Kurzporträt', 3), paragraph('Bestehende Einleitung.')];
  const sharedBlock = { ...appearance, blocks: [...title, ...appearance.blocks, ...habitat.blocks, ...food.blocks] };
  sharedBlock.elementFingerprints = sharedBlock.blocks.map(fingerprint);
  f.target.textBlocks = [sharedBlock];
  f.target.observation.sections.unshift({ heading: title[0].text, level: 3, blocks: [title[1]] });
  f.setSection('appearance', [paragraph('Anderer Entwurf für das Aussehen.')]);
  f.setSection('habitat', [paragraph('Neuer Lebensraum.'), list('bullet-list', 'Savanne', 'Buschland')]);
  f.setSection('food', [food.blocks[1]]);

  const request = { target: f.target, document: f.document };
  const result = prepareExistingWebsiteTextUpdate({ ...request, selectedRubricIds: ['habitat'] });
  assert.equal(result.applicable, true);
  assert.deepEqual(result.eligible.map(row => row.rubricId), ['appearance', 'habitat']);
  assert.deepEqual(result.operations[0].before, sharedBlock.blocks);
  assert.deepEqual(result.operations[0].after, [...title, ...appearance.blocks, habitat.blocks[0],
    paragraph('Neuer Lebensraum.'), list('bullet-list', 'Savanne', 'Buschland'), ...food.blocks]);

  const combined = prepareExistingWebsiteTextUpdate({ ...request, selectedRubricIds: ['appearance', 'habitat'] });
  assert.equal(combined.applicable, false);
  assert.deepEqual(combined.operations, []);
  assert.equal(combined.selectionBlockers[0].code, 'rubrics-share-native-block');

  const missingEvidence = { ...sharedBlock };
  delete missingEvidence.elementFingerprints;
  assert.equal(prepareExistingWebsiteTextUpdate({ ...request, target: { ...f.target, textBlocks: [missingEvidence] },
    selectedRubricIds: ['habitat'] }).selectionBlockers[0].code, 'rubric-block-unqualified');

  sharedBlock.blocks[1] = { ...title[1], unsupportedFormat: true };
  const unqualified = prepareExistingWebsiteTextUpdate({ ...request, selectedRubricIds: ['habitat'] });
  assert.equal(unqualified.applicable, false);
  assert.equal(unqualified.selectionBlockers[0].code, 'rubric-block-unqualified');
});

test('legacy Brut uses the stable breeding identifier and a mismatched target cannot be planned', () => {
  const f = fixture(LEGACY_PAGE_TEMPLATE_ID);
  f.observeSection('a', 'Brut', [paragraph('Vorher')]);
  f.setSection('reproduction', [paragraph('Nachher')], 'Brut');
  const input = { target: f.target, document: f.document, selectedRubricIds: ['breeding'] };
  assert.equal(prepareExistingWebsiteTextUpdate(input).operations[0].rubricId, 'breeding');
  f.target.collectionId = 'different-page';
  assert.throws(() => prepareExistingWebsiteTextUpdate(input), { code: 'website_update_target_changed' });
});
