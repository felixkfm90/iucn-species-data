import test from 'node:test';
import assert from 'node:assert/strict';
import { CURRENT_PAGE_TEMPLATE_ID, getPageTemplate } from './templates.mjs';
import { websiteNewPageTexts } from './website-new-page-texts.mjs';

const paragraph = text => ({ type: 'paragraph', text });
const source = id => ({ id, label: `Quelle ${id}` });
const legacySection = (id, title, text) => ({ id, title, text, intentionallyEmpty: !text });
const richSection = (id, title, blocks, sources = [], kind = 'editorial') => ({ id, title, blocks, sources, kind, requested: true, emptyDecision: null });
const current = getPageTemplate(CURRENT_PAGE_TEMPLATE_ID);

test('the initial website projection retains original rich structure and active rubric changes without copying private or blank material', () => {
  const originalRich = [
    { type: 'heading', level: 5, text: 'Federkleid' },
    { type: 'bullet-list', items: ['Schopf', 'Flügel'] },
    paragraph('Ein gespeicherter Absatz\n\nmit Zeilenumbrüchen.'),
  ];
  const record = {
    schemaVersion: 2,
    editorial: { sections: [
      richSection('general', 'Aussehen', [paragraph('Systemdaten bleiben gebunden.')], [], 'general-module'),
      richSection('appearance', 'Aussehen', originalRich, [source('feder')]),
      richSection('habitat', 'Lebensraum', [paragraph('Alter Lebensraum')]),
      richSection('food', 'Nahrung', [paragraph('Alter Text')], [source('nahrung')]),
      richSection('features', 'Besonderheiten', [paragraph('   ')], [source('vertraulich')]),
      richSection('observation-a', 'Beobachtungstipp', [paragraph('Früh aufbrechen.')], [source('tipp')]),
      richSection('observation-b', 'Beobachtungstipps', [paragraph('Leise bleiben.')], [source('tipp'), source('leise')]),
      richSection('map', 'Verbreitung', [paragraph('Die Karte gehört ins eigene Modul.')], [], 'map-module'),
    ] },
    editorialRubrics: {
      appearance: { state: 'active', text: 'Federkleid\n\n• Schopf\n• Flügel\n\nEin gespeicherter Absatz\n\nmit Zeilenumbrüchen.' },
      habitat: { state: 'in-preparation', text: 'Leser sollen den Entwurf noch nicht sehen.' },
      food: { state: 'active', text: 'Erste Beobachtung.\r\n\t \r\nZweite Beobachtung.\r\nEine ergänzende Zeile.' },
      reproduction: { state: 'missing', text: 'Offener Recherchehinweis.' },
      migration: { state: 'not-relevant', text: 'Die alte Notiz bleibt nur im Artbestand.' },
      development: { state: 'active', text: 'Neu erfasste Entwicklung.' },
    },
  };
  const stored = structuredClone(record);
  const texts = websiteNewPageTexts(record, current);
  assert.deepEqual(Object.fromEntries(texts), {
    appearance: { blocks: originalRich, sources: [source('feder')] },
    development: { blocks: [paragraph('Neu erfasste Entwicklung.')], sources: [] },
    food: { blocks: [paragraph('Erste Beobachtung.'), paragraph('Zweite Beobachtung.\nEine ergänzende Zeile.')], sources: [source('nahrung')] },
    observation: { blocks: [paragraph('Früh aufbrechen.'), paragraph('Leise bleiben.')], sources: [source('tipp'), source('leise')] },
  });
  texts.get('appearance').blocks[1].items[0] = 'Entwurfsänderung';
  texts.get('food').sources[0].label = 'Entwurfsänderung';
  assert.deepEqual(record, stored);
});

test('legacy paragraphs seed only matching editorial slots and keep Brut distinct from Fortpflanzung', () => {
  const record = {
    schemaVersion: 1,
    editorial: { generalSectionId: 'legacy-general', sections: [
      legacySection('legacy-general', 'Lebensraum', 'Gebundene Systemdaten.'),
      legacySection('1', 'Aussehen', 'Schopf\r\n\r\nFlügel'),
      legacySection('2', 'Fortpflanzung', 'Paarbildung im Frühjahr.'),
      legacySection('3', 'Brut', 'Brütet in Baumhöhlen.'),
      legacySection('4', 'Beobachtungstipps', ''),
    ] },
    editorialRubrics: { migration: { state: 'active', text: 'Zugroute im Herbst.' } },
  };
  assert.deepEqual(Object.fromEntries(websiteNewPageTexts(record, current)), {
    appearance: { blocks: [paragraph('Schopf'), paragraph('Flügel')], sources: [] },
    migration: { blocks: [paragraph('Zugroute im Herbst.')], sources: [] },
    reproduction: { blocks: [paragraph('Paarbildung im Frühjahr.')], sources: [] },
    breeding: { blocks: [paragraph('Brütet in Baumhöhlen.')], sources: [] },
  });
  const compact = getPageTemplate('fn-compact-20261031');
  assert.deepEqual(Object.fromEntries(websiteNewPageTexts(record, compact)), {
    appearance: { blocks: [paragraph('Schopf'), paragraph('Flügel')], sources: [] },
    reproduction: { blocks: [paragraph('Brütet in Baumhöhlen.')], sources: [] },
  });
});

test('aggregating multiple observed sections cannot silently trim real sources or content to fit a slot', () => {
  const record = { schemaVersion: 2, editorial: { sections: [
    richSection('1', 'Nahrung', [paragraph('Nahrungsteil 1')], Array.from({ length: 30 }, (_, index) => source(`quelle-${index}`))),
    richSection('2', 'Nahrung', [paragraph('Nahrungsteil 2')], [source('weitere-quelle')]),
  ] } };
  assert.throws(() => websiteNewPageTexts(record, current), { code: 'page_seed_too_large', message: /„Nahrung“/ });
  record.editorial.sections[0].sources = [];
  record.editorial.sections[0].blocks = Array.from({ length: 300 }, (_, index) => paragraph(`Nahrungsteil ${index}`));
  assert.throws(() => websiteNewPageTexts(record, current), { code: 'page_seed_too_large', message: /„Nahrung“/ });
});
