import assert from 'node:assert/strict';
import test from 'node:test';
import { fingerprint } from './contract.mjs';
import { classifyWebsiteGalleryReorderObservation, galleryReorderCheckpoints, galleryReorderTarget, prepareWebsiteGalleryReorder,
  validateWebsiteGalleryReorderPlan, verifyWebsiteGalleryReorder } from './website-gallery-reorder.mjs';

const parentPath = '/wildlife/heimische-tierwelt', slug = 'alcedoatthis';
const url = `https://www.fnwildlifetravel.de${parentPath}/${slug}`;
const paragraph = text => ({ type: 'paragraph', text });
const invalid = { code: 'website_gallery_reorder_invalid', status: 409 };
const drift = { code: 'website_gallery_reorder_drift', status: 409 };

function refreshArticleFingerprint(target) {
  const { url, collectionId, browserTitle, observation, textBlocks, heroSource } = target;
  target.fingerprint = fingerprint({ url, collectionId, browserTitle, observation, textBlocks, heroSource });
  return target;
}

function fixture(order = [2, 0, 1]) {
  const images = [1, 2, 3].map(number => {
    const uuid = `${String(number).repeat(8)}-abcd-4000-8000-112233445566`;
    const source = `https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210/${uuid}/bild-${number}.jpg`;
    return { id: `website-image-${fingerprint(source).slice(0, 32)}`, source, alt: `Alternativtext ${number}`,
      caption: `Beschreibung ${number}`, attribution: `Bildnachweis ${number}` };
  });
  const { id: heroId, source: heroUrl } = images[0];
  const hero = { imageId: heroId, x: 0.2, y: 0.7 }, overview = { imageId: images[1].id, x: 0.4, y: 0.3, text: 'Eisvogel am Wasser' };
  const ordinaryBlocks = [paragraph('Ufer und Bäche.')];
  const target = refreshArticleFingerprint({ url, collectionId: 'a'.repeat(24), browserTitle: 'Eisvogel · FN Wildlife & Travel',
    nativeGallery: { sectionId: 'b'.repeat(24), items: images.map(({ source }, index) => ({ itemId: `public-item-${index + 1}`, source })) },
    observation: { url, parentPath, title: 'Eisvogel', introduction: [], sections: [{ heading: 'Lebensraum', level: 4, blocks: ordinaryBlocks }],
      images: structuredClone(images), presentation: { hero, overview: null }, warnings: [] },
    textBlocks: [{ blockId: `block-${'d'.repeat(24)}`, blocks: ordinaryBlocks, observedMarkupSupported: true, markupFingerprint: fingerprint('Text') }],
    heroSource: { source: heroUrl, x: hero.x, y: hero.y }, regionOverview: { url: new URL(parentPath, url).href, collectionId: 'c'.repeat(24), ...overview } });
  const document = { parentPath, slug, galleryRequested: true, presentation: structuredClone({ hero, overview }),
    images: order.map(index => {
      const { id, alt, caption, attribution } = images[index], assetId = `draft-media-${index + 1}`;
      return { id, alt, caption, decorative: false, assetId, asset: { id: assetId, sha256: fingerprint(assetId), bytes: 123 + index, mimeType: 'image/jpeg', attribution } };
    }) };
  return { target, document, order };
}

function publishedAfter(target, order) {
  const next = structuredClone(target);
  next.nativeGallery.items = order.map(index => next.nativeGallery.items[index]);
  next.observation.images = order.map(index => next.observation.images[index]);
  return refreshArticleFingerprint(next);
}

function sealPlan(plan) {
  const { planFingerprint: previous, ...body } = plan;
  return { ...body, planFingerprint: fingerprint(body) };
}

test('plans a complete native permutation with separate public usage IDs and imported asset proofs', () => {
  const { target, document, order } = fixture();
  const original = structuredClone({ target, document });
  const plan = prepareWebsiteGalleryReorder({ target, document });
  assert.deepEqual(plan.order, ['public-item-3', 'public-item-1', 'public-item-2']);
  assert.deepEqual(plan.assets.map(({ itemId, assetId, sha256, bytes, mimeType }) => [itemId, assetId, sha256, bytes, mimeType]), [1, 2, 3].map((value, index) => {
    const assetId = `draft-media-${value}`;
    return [`public-item-${value}`, assetId, fingerprint(assetId), 123 + index, 'image/jpeg'];
  }));
  assert.deepEqual(validateWebsiteGalleryReorderPlan(plan, { document }), plan);
  const before = verifyWebsiteGalleryReorder({ plan, observation: target, phase: 'before' });
  const moved = publishedAfter(target, order), after = verifyWebsiteGalleryReorder({ plan, observation: moved, phase: 'after' });
  for (const proof of [before, after]) {
    const { proofHash, ...body } = proof;
    assert.equal(proofHash, fingerprint(body));
    assert.equal(proof.planFingerprint, plan.planFingerprint);
  }
  assert.notEqual(after.pageFingerprint, before.pageFingerprint);
  assert.deepEqual(galleryReorderTarget(plan, 'after'), { url, collectionId: moved.collectionId, nativeGallery: moved.nativeGallery });
  assert.deepEqual({ target, document }, original);
});

test('declines additions, removals, unsupported galleries and edits that would change photo metadata or placements', () => {
  assert.equal(prepareWebsiteGalleryReorder(fixture([0, 1, 2])), null);
  for (const change of [
    ({ document }) => { document.images[1] = { ...document.images[0] }; },
    ({ document }) => { document.images[1].id = 'new-usage-id'; },
    ({ document }) => { document.images.pop(); },
    ({ document }) => { document.images[0].caption += ' ergänzt'; },
    ({ document }) => { document.images[0].alt = 'Neuer Alternativtext'; },
    ({ document }) => { document.images[0].asset.attribution = ''; },
    ({ document }) => { document.images[0].decorative = true; },
    ({ document }) => { document.images[0].asset.id = 'andere-datei'; },
    ({ document }) => { document.presentation.hero.x = 0.1; },
    ({ document }) => { document.presentation.overview = null; },
    ({ target }) => { target.nativeGallery = null; },
    ({ target }) => { target.fingerprint = 'a'.repeat(64); },
    ({ target }) => { target.nativeGallery.items[1].itemId = target.nativeGallery.items[0].itemId; },
    ({ target }) => { delete target.heroSource; },
    ({ target }) => { delete target.regionOverview; },
  ]) {
    const input = fixture(); change(input);
    assert.equal(prepareWebsiteGalleryReorder(input), null);
  }
});

test('keeps a positional regional image marker pointing to the same photo after every durable drop', () => {
  const safe = fixture([0, 2, 1]);
  safe.target.observation.presentation.overview = { ...safe.document.presentation.overview, imageId: safe.target.observation.images[0].id };
  refreshArticleFingerprint(safe.target);
  assert.ok(prepareWebsiteGalleryReorder(safe));
  safe.document.images.unshift(...safe.document.images.splice(1, 1));
  assert.equal(prepareWebsiteGalleryReorder(safe), null);

  const flickering = fixture([2, 1, 0]);
  flickering.target.observation.presentation.overview = structuredClone(flickering.document.presentation.overview);
  refreshArticleFingerprint(flickering.target);
  assert.equal(flickering.target.observation.images[1].id, flickering.document.images[1].id);
  assert.equal(prepareWebsiteGalleryReorder(flickering), null);
});

test('binds the only possible partially saved permutation to the deterministic left-drop checkpoint', () => {
  const { target, document, order } = fixture([2, 1, 0]);
  const plan = prepareWebsiteGalleryReorder({ target, document });
  const moves = galleryReorderCheckpoints(plan);
  assert.deepEqual(moves, [['public-item-3', 'public-item-1', 'public-item-2'], ['public-item-3', 'public-item-2', 'public-item-1']]);
  const intermediate = publishedAfter(target, [2, 0, 1]), complete = publishedAfter(target, order);
  assert.deepEqual(galleryReorderTarget(plan, 'partial', 1).nativeGallery, intermediate.nativeGallery);
  assert.deepEqual(classifyWebsiteGalleryReorderObservation({ plan, observation: target }), { phase: 'before' });
  assert.deepEqual(classifyWebsiteGalleryReorderObservation({ plan, observation: intermediate }), { phase: 'partial', checkpoint: 1 });
  assert.deepEqual(classifyWebsiteGalleryReorderObservation({ plan, observation: complete }), { phase: 'after' });
  const { proofHash, ...partial } = verifyWebsiteGalleryReorder({ plan, observation: intermediate, phase: 'partial', checkpoint: 1 });
  assert.deepEqual(partial, { schemaVersion: 1, planFingerprint: plan.planFingerprint,
    phase: 'partial', pageFingerprint: intermediate.fingerprint, checkpoint: 1 });
  assert.equal(proofHash, fingerprint(partial));
  assert.equal(Object.hasOwn(verifyWebsiteGalleryReorder({ plan, observation: complete, phase: 'after' }), 'checkpoint'), false);
});

test('refuses unrelated permutations, narrowed checkpoints and additional changes in a partial recovery', () => {
  const { target, document } = fixture([2, 1, 0]), plan = prepareWebsiteGalleryReorder({ target, document });
  for (const checkpoint of [undefined, 0, 2, '1']) assert.throws(() => galleryReorderTarget(plan, 'partial', checkpoint), invalid);
  assert.throws(() => galleryReorderTarget(plan, 'before', 1), invalid);
  const different = publishedAfter(target, [1, 0, 2]);
  const changed = publishedAfter(target, [2, 0, 1]);
  changed.regionOverview.text = 'Andere Regionskachel';
  for (const observation of [different, changed]) {
    assert.equal(classifyWebsiteGalleryReorderObservation({ plan, observation }), null);
    assert.throws(() => verifyWebsiteGalleryReorder({ plan, observation, phase: 'partial', checkpoint: 1 }), drift);
  }

  const oneDrop = fixture(), singlePlan = prepareWebsiteGalleryReorder(oneDrop);
  assert.equal(galleryReorderCheckpoints(singlePlan).length, 1);
  assert.throws(() => galleryReorderTarget(singlePlan, 'partial', 1), invalid);
});

test('rejects changed surrounding content, order, occurrence IDs and camera asset references in public readback', () => {
  const { target, document, order } = fixture(), plan = prepareWebsiteGalleryReorder({ target, document });
  assert.throws(() => verifyWebsiteGalleryReorder({ plan, observation: target, phase: 'after' }), drift);
  assert.throws(() => verifyWebsiteGalleryReorder({ plan, observation: publishedAfter(target, order), phase: 'before' }), drift);
  for (const mutate of [
    observed => { observed.collectionId = 'e'.repeat(24); },
    observed => { observed.nativeGallery.sectionId = 'e'.repeat(24); },
    observed => { observed.nativeGallery.items[0].itemId = 'changed-usage'; },
    observed => { observed.nativeGallery.items[0].source = observed.nativeGallery.items[1].source; },
    observed => { observed.observation.images[0].caption = 'Nachträglich bearbeitet'; },
    observed => { observed.observation.sections[0].blocks.push(paragraph('Anderer Website-Text.')); },
    observed => { observed.textBlocks[0].markupFingerprint = fingerprint('änderte Formatierung'); },
    observed => { observed.regionOverview.text = 'Fremder Text der Regionskachel'; },
    observed => { observed.observation.presentation.hero.x = observed.heroSource.x = 0.5; },
    observed => { observed.regionOverview = null; },
  ]) {
    const observed = publishedAfter(target, order); mutate(observed); refreshArticleFingerprint(observed);
    assert.throws(() => verifyWebsiteGalleryReorder({ plan, observation: observed, phase: 'after' }), drift);
  }
});

test('retained plans reject tampered shapes and cannot certify a different draft source or draft order', () => {
  const { target, document } = fixture(), plan = prepareWebsiteGalleryReorder({ target, document });
  for (const mutate of [
    value => { value.order = ['public-item-1', 'public-item-2', 'public-item-3']; },
    value => { value.order[1] = value.order[0]; },
    value => { value.assets.reverse(); },
    value => { value.assets[0].bytes = 100 * 1024 ** 2; },
    value => { value.target.nativeGallery.items[0].source += '?format=750w'; },
    value => { value.target.nativeGallery.items[0].source = value.target.nativeGallery.items[1].source.replace('bild-2', 'andere-datei'); },
    value => { value.target.callback = 'unexpected'; },
  ]) {
    const malformed = structuredClone(plan); mutate(malformed);
    assert.throws(() => validateWebsiteGalleryReorderPlan(sealPlan(malformed)), invalid);
  }
  const tamperedBytes = structuredClone(plan);
  tamperedBytes.assets[0].sha256 = fingerprint('andere-fotodatei');
  assert.throws(() => validateWebsiteGalleryReorderPlan(sealPlan(tamperedBytes), { document }), invalid);
  document.images.reverse();
  assert.throws(() => validateWebsiteGalleryReorderPlan(plan, { document }), invalid);
});
