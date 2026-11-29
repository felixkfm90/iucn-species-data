import test from 'node:test';
import assert from 'node:assert/strict';
import { editableDocument, emptySectionHash, initialDocument, normalizeDocument } from './model.mjs';
import { CURRENT_PAGE_TEMPLATE_ID, LEGACY_PAGE_TEMPLATE_ID } from './templates.mjs';
import { applyDraftRubrics, compareDraftRubrics } from './website-draft-rubric-sync.mjs';

const paragraph = text => ({ type: 'paragraph', text });
const source = id => ({ id, label: `Quelle ${id}`, url: `https://example.org/${id}` });
const species = { slug: 'testart', scientificName: 'Testus testus', commonName: 'Testart' };
const draft = (templateId = CURRENT_PAGE_TEMPLATE_ID) => initialDocument({ templateId, species, parentPath: '/wildlife/afrika' });
const section = (document, id) => document.sections.find(value => value.id === id);
const richSection = (id, title, blocks, sources = []) => ({ id, title, kind: 'editorial', blocks, sources });
const art = (sections, editorialRubrics = {}) => ({ id: species.slug, schemaVersion: 2, editorial: { sections }, editorialRubrics });

test('selected replacements and explicitly inactive omissions preserve every other part of the saved draft', () => {
  const stored = draft();
  Object.assign(stored, { title: 'Der eigene Seitentitel', introduction: [paragraph('Eigener Einstieg')], sources: [source('artseite')],
    images: [{ id: 'foto', assetId: 'asset-foto', alt: 'Testbild', caption: 'Beschriftung', decorative: false }],
    presentation: { hero: { imageId: 'foto', x: 0.25, y: 0.75 }, overview: { imageId: 'foto', x: 0.5, y: 0.5, text: 'Kachel' } } });
  Object.assign(section(stored, 'appearance'), { title: 'Mein Abschnitt zum Aussehen', requested: true,
    blocks: [paragraph('Eigenes Aussehen')], sources: [source('alt')] });
  Object.assign(section(stored, 'food'), { requested: true, blocks: [paragraph('Eigener Text zur Nahrung')] });
  Object.assign(section(stored, 'habitat'), { requested: true, sources: [source('lebensraum')] });
  Object.assign(section(stored, 'features'), { requested: true, blocks: [paragraph('Eigenständige Besonderheiten')] });
  const intentional = section(stored, 'migration');
  stored.emptyConfirmations.migration = { sectionHash: emptySectionHash(intentional), reason: 'Bewusst leer' };
  const list = { type: 'numbered-list', items: ['Merkmal 1', 'Merkmal 2'] };
  const record = art([richSection('a', 'Aussehen', [paragraph('Neuer Arttext'), list], [source('neu')]),
    richSection('f', 'Nahrung', [paragraph('Anderer Text zur Nahrung')]), richSection('m', 'Zugverhalten', [paragraph('Zugroute')])],
  { habitat: { state: 'in-preparation', text: 'Privater Text' }, features: { state: 'active', text: 'Eigenständige Besonderheiten' } });
  const baseline = structuredClone(stored), rows = compareDraftRubrics(stored, record);
  assert.deepEqual(rows.map(({ id, title, change }) => [id, title, change]), [
    ['appearance', 'Mein Abschnitt zum Aussehen', 'replace'], ['habitat', 'Lebensraum', 'omit'],
    ['migration', 'Zugverhalten', 'replace'], ['food', 'Nahrung', 'replace'],
  ]);
  assert.deepEqual(rows[1].before, { blocks: [], sources: [source('lebensraum')] });
  assert.deepEqual(rows[1].after, { blocks: [], sources: [] });
  assert.doesNotMatch(JSON.stringify(rows), /Privater Text/);

  const applied = applyDraftRubrics(stored, rows, ['habitat', 'appearance']);
  const wanted = editableDocument(baseline);
  Object.assign(section(wanted, 'appearance'), { blocks: [paragraph('Neuer Arttext'), list], sources: [source('neu')] });
  Object.assign(section(wanted, 'habitat'), { requested: false, blocks: [], sources: [] });
  assert.deepEqual(applied, wanted);
  assert.deepEqual(stored, baseline);
  const normalized = normalizeDocument(applied, { species, previous: stored });
  assert.deepEqual(normalized.emptyConfirmations, baseline.emptyConfirmations);
});

test('source absence, explicit inactivity on a legacy template and conflicting titles never propose an accidental deletion or replacement', () => {
  const stored = draft(LEGACY_PAGE_TEMPLATE_ID);
  Object.assign(section(stored, 'reproduction'), { title: 'Brut', blocks: [paragraph('Bisherige Brut')] });
  Object.assign(section(stored, 'appearance'), { title: 'Nahrung', blocks: [paragraph('Anders eingeordneter Text')] });
  Object.assign(section(stored, 'habitat'), { blocks: [paragraph('Bisheriger Lebensraum')] });
  Object.assign(section(stored, 'observation'), { blocks: [paragraph('Eigener Hinweis bleibt')] });
  const record = art([richSection('one', 'Fortpflanzung', [paragraph('Falsche Zuordnung')]),
    richSection('two', 'Brut', [paragraph('Richtige historische Zuordnung')]),
    richSection('three', 'Aussehen', [paragraph('Zum Aussehen')])], { habitat: { state: 'missing', text: '' } });
  const rows = compareDraftRubrics(stored, record);
  assert.deepEqual(rows.map(({ id, title, change }) => [id, title, change]), [['reproduction', 'Brut', 'replace']]);
  assert.deepEqual(rows[0].after.blocks, [paragraph('Richtige historische Zuordnung')]);
  assert.deepEqual(section(applyDraftRubrics(stored, rows, ['reproduction']), 'habitat'), section(editableDocument(stored), 'habitat'));
});

test('invalid selections and stale comparisons do not overwrite saved draft content', () => {
  const stored = draft();
  const record = art([richSection('a', 'Aussehen', [paragraph('Bestätigter Arttext')])]);
  const rows = compareDraftRubrics(stored, record);
  for (const selected of [[], ['appearance', 'appearance'], ['general'], ['foo'], null]) {
    assert.throws(() => applyDraftRubrics(stored, rows, selected), { code: 'page_rubric_selection_invalid' });
  }
  assert.throws(() => compareDraftRubrics(stored, { ...record, id: 'andere-art' }), { code: 'species_changed' });
  const newer = structuredClone(stored);
  section(newer, 'appearance').sources = [source('neue-lokale-quelle')];
  assert.throws(() => applyDraftRubrics(newer, rows, ['appearance']), { code: 'page_rubric_review_changed' });
  section(newer, 'appearance').sources = [];
  section(newer, 'appearance').title = 'Geänderte Überschrift';
  assert.throws(() => applyDraftRubrics(newer, rows, ['appearance']), { code: 'page_rubric_review_changed' });
  assert.throws(() => applyDraftRubrics(stored, [{ ...rows[0], change: 'omit' }], ['appearance']),
    { code: 'page_rubric_selection_invalid' });
  assert.deepEqual(section(stored, 'appearance').blocks, []);
});

test('replacing a confirmed empty rubric needs an explicit selection and the former confirmation then expires', () => {
  const stored = draft(), rubric = section(stored, 'appearance');
  stored.emptyConfirmations.appearance = { sectionHash: emptySectionHash(rubric), reason: 'Bewusst leer' };
  const record = art([richSection('a', 'Aussehen', [paragraph('Inzwischen ergänzt')])]);
  const rows = compareDraftRubrics(stored, record);
  assert.deepEqual(rows[0].before, { blocks: [], sources: [] });
  assert.ok(stored.emptyConfirmations.appearance);
  const selected = applyDraftRubrics(stored, rows, ['appearance']);
  assert.equal(normalizeDocument(selected, { species, previous: stored }).emptyConfirmations.appearance, undefined);
});

test('an inactive source can explicitly release a planned blank slot and preserves an already confirmed empty slot', () => {
  const stored = draft(), planned = section(stored, 'appearance'), intentional = section(stored, 'habitat');
  planned.requested = true;
  intentional.requested = true;
  stored.emptyConfirmations.habitat = { sectionHash: emptySectionHash(intentional), reason: 'Bewusst leer' };
  const record = art([], { appearance: { state: 'in-preparation', text: 'Nur interne Planung' }, habitat: { state: 'missing', text: '' } });
  const rows = compareDraftRubrics(stored, record);
  assert.deepEqual(rows, [{ id: 'appearance', title: 'Aussehen', change: 'omit', before: { blocks: [], sources: [] }, after: { blocks: [], sources: [] } }]);
  const edited = applyDraftRubrics(stored, rows, ['appearance']);
  assert.equal(section(edited, 'appearance').requested, false);
  assert.equal(section(edited, 'habitat').requested, true);
  assert.deepEqual(normalizeDocument(edited, { species, previous: stored }).emptyConfirmations, stored.emptyConfirmations);
});
