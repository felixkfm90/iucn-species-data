import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { reviewedMobileCatalog } from './catalog-editorial.mjs';

const id = 'alcedoatthis';
const after = 'Eisvogel – Der blaue, pfeilschnelle Jäger unserer Flüsse';
const source = title => ({ revision: 'a'.repeat(64), species: [{ id, sections: [{ title }] }] });

test('Both reviewed kingfisher headings keep the app title and record the actual website wording', () => {
  for (const before of [
    'Eisvogel – blauer, pfeilschnelle Jäger unserer Flüsse',
    'Eisvogel – blauer, pfeilschneller Jäger unserer Flüsse',
  ]) {
    const input = source(before);
    const { catalog, changes } = reviewedMobileCatalog(input);
    assert.deepEqual(input, source(before));
    assert.deepEqual(changes, [{ id, before, after }]);
    assert.equal(catalog.species[0].sections[0].title, after);
    assert.equal(catalog.revision, createHash('sha256').update(JSON.stringify([input.revision, changes])).digest('hex'));
    assert.deepEqual(reviewedMobileCatalog(catalog), { catalog, changes: [] });
  }
});

test('Unreviewed or missing website headings still block publication', () => {
  for (const title of [undefined, 'Eisvogel – Ein Jäger unserer Flüsse']) {
    assert.throws(() => reviewedMobileCatalog(source(title)), /Website-Überschrift für alcedoatthis/);
  }
});
