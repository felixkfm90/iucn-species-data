import test from 'node:test';
import assert from 'node:assert/strict';
import { initialDocument, normalizeSpeciesSnapshot } from './model.mjs';
import { CURRENT_PAGE_TEMPLATE_ID } from './templates.mjs';
import { reviewExistingWebsiteUpdate } from './website-update-review.mjs';
import { websiteGalleryUploadFileName } from './website-gallery-reorder.mjs';
import { WEBSITE_OVERVIEW_WARNING } from './website-import.mjs';

const speciesId = 'hippotragusniger';
const parentPath = '/wildlife/afrika';
const url = `https://www.fnwildlifetravel.de${parentPath}/${speciesId}`;
const paragraph = text => ({ type: 'paragraph', text });

function fixture() {
  const species = normalizeSpeciesSnapshot({ slug: speciesId, scientificName: 'Hippotragus niger', commonName: 'Rappenantilope',
    taxonomy: [], general: [], status: '', revision: 'species-revision', dataSha256: 'a'.repeat(64), runtimeReady: true, normalAssets: {} },
  'project-fixture', speciesId);
  const document = initialDocument({ templateId: CURRENT_PAGE_TEMPLATE_ID, species, parentPath });
  const appearance = document.sections.find(section => section.id === 'appearance');
  appearance.requested = true;
  appearance.blocks = [paragraph('Dunkles Fell und lange Hörner.')];
  const images = [
    { id: 'website-image-first', source: 'https://images.squarespace-cdn.com/content/v1/example/first.jpg',
      alt: 'Antilope auf einer Lichtung', caption: 'Blick von der Piste', attribution: 'FN Wildlife & Travel' },
    { id: 'website-image-second', source: 'https://images.squarespace-cdn.com/content/v1/example/second.jpg',
      alt: 'Antilope im Profil', caption: 'Seitliche Ansicht', attribution: 'Ein weiterer Bildnachweis' },
  ];
  document.images = images.map(({ id, alt, caption, attribution }, index) => ({ id, alt, caption, decorative: false,
    assetId: `image-fixture-${index}`, asset: { attribution } }));
  const hero = { imageId: images[0].id, x: 0.4, y: 0.6 };
  const overview = { imageId: images[1].id, x: 0.25, y: 0.75, text: 'In der Savanne Afrikas' };
  document.presentation = { hero: { ...hero }, overview: { ...overview } };
  const observation = { url, title: document.title, introduction: [],
    sections: document.sections.filter(section => section.kind !== 'editorial' || section.requested).map(section =>
      ({ heading: section.title, blocks: structuredClone(section.blocks) })),
    images, presentation: { hero, overview: null }, warnings: [] };
  const target = { url, collectionId: 'a1'.repeat(12), observation,
    regionOverview: { ...overview, url: 'https://www.fnwildlifetravel.de/wildlife/afrika', collectionId: 'b2'.repeat(12) } };
  return { target, document };
}

test('compares actual published and proposed text, title image and regional tile independently', () => {
  const { target, document } = fixture();
  assert.deepEqual(reviewExistingWebsiteUpdate({ target, document }).changes, []);
  document.title = 'Rappenantilope im Porträt';
  document.sections.find(section => section.id === 'appearance').blocks = [paragraph('Lange, nach hinten gebogene Hörner.')];
  document.presentation.hero = { imageId: document.images[0].id, x: 0.6, y: 0.25 };
  document.presentation.overview = { ...document.presentation.overview, text: 'Die Rappenantilope in Afrika' };
  const original = structuredClone({ target, document });

  const result = reviewExistingWebsiteUpdate({ target, document });
  assert.deepEqual(result.target, { url, collectionId: target.collectionId });
  assert.deepEqual(result.changes.map(change => change.id), ['title', 'section:appearance:1', 'hero', 'overview']);
  const [, appearance, hero, overview] = result.changes;
  assert.deepEqual(appearance.before, ['Aussehen', 'Dunkles Fell und lange Hörner.']);
  assert.deepEqual(appearance.after, ['Aussehen', 'Lange, nach hinten gebogene Hörner.']);
  assert.deepEqual(hero.before, ['Galeriebild 1', 'Fokus: 40 % horizontal, 60 % vertikal']);
  assert.deepEqual(hero.after, ['Galeriebild 1', 'Fokus: 60 % horizontal, 25 % vertikal']);
  assert.deepEqual(overview.before, ['Galeriebild 2', 'Fokus: 25 % horizontal, 75 % vertikal', 'In der Savanne Afrikas']);
  assert.deepEqual(overview.after, ['Galeriebild 2', 'Fokus: 25 % horizontal, 75 % vertikal', 'Die Rappenantilope in Afrika']);
  assert.deepEqual({ target, document }, original);
});

test('meldet eine fehlende Regionskachel nur ohne eindeutige Beobachtung auf der Regionsseite', () => {
  const { target, document } = fixture();
  const otherWarning = 'Separater Hinweis auf ein nicht gebundenes Titelbild.';
  target.observation.warnings = [WEBSITE_OVERVIEW_WARNING, otherWarning];
  assert.deepEqual(reviewExistingWebsiteUpdate({ target, document }).warnings, [otherWarning]);
  assert.deepEqual(reviewExistingWebsiteUpdate({ target: { ...target, regionOverview: null }, document }).warnings,
    [WEBSITE_OVERVIEW_WARNING, otherWarning]);
  assert.deepEqual(target.observation.warnings, [WEBSITE_OVERVIEW_WARNING, otherWarning]);
});

test('excludes nonactive proposal text and retains already public content in the before column', () => {
  const { target, document } = fixture();
  const editorialRubrics = Object.fromEntries([
    ['appearance', 'in-preparation'], ['habitat', 'not-relevant'], ['food', 'missing'], ['observation', 'active'],
  ].map(([id, state]) => [id, { state, text: state === 'active' ? 'Frühmorgens beobachten.' : `Private Statusnotiz ${id}` }]));
  for (const [id, { state, text }] of Object.entries(editorialRubrics)) {
    const section = document.sections.find(section => section.id === id);
    section.requested = true;
    section.blocks = [paragraph(state === 'active' ? text : `Privater Entwurfstext ${id}`)];
    if (state !== 'active') section.sources = [{ id: `source-${id}`, label: `Privater Quellenbeleg ${id}` }];
  }

  const { changes, warnings } = reviewExistingWebsiteUpdate({ target, document, editorialRubrics });
  assert.deepEqual(changes.map(change => change.id), ['section:appearance:1', 'section:observation:1']);
  assert.deepEqual(changes[0].before, ['Aussehen', 'Dunkles Fell und lange Hörner.']);
  assert.equal(changes[0].after, null);
  assert.deepEqual(changes[1].after, ['Beobachtungstipp', 'Frühmorgens beobachten.']);
  assert.doesNotMatch(JSON.stringify({ changes, warnings }), /Privat(?:er|e)/);
});

test('a custom heading cannot expose an inactive rubric or its editorial heading and sources', () => {
  const { target, document } = fixture();
  const section = document.sections.find(section => section.id === 'appearance');
  section.title = 'Vertrauliche neue Zwischenüberschrift';
  section.blocks = [paragraph('Vertraulicher neuer Inhalt')];
  section.sources = [{ id: 'source-private', label: 'Vertrauliche neue Quelle' }];
  const review = reviewExistingWebsiteUpdate({ target, document,
    editorialRubrics: { appearance: { state: 'in-preparation', text: 'Vertraulicher Statusinhalt' } } });

  assert.deepEqual(review.changes.map(change => change.id), ['section:appearance:1']);
  assert.deepEqual(review.changes[0].before, ['Aussehen', 'Dunkles Fell und lange Hörner.']);
  assert.equal(review.changes[0].after, null);
  assert.doesNotMatch(JSON.stringify(review), /Vertraulich/);
});

test('detects section and gallery reordering and keeps image text and attribution tied to each image', () => {
  const { target, document } = fixture();
  const habitat = document.sections.find(section => section.id === 'habitat');
  habitat.requested = true;
  habitat.blocks = [paragraph('Offene Wälder und Savannen.')];
  target.observation.sections.splice(1, 0, { heading: 'Lebensraum', blocks: structuredClone(habitat.blocks) });
  document.images.reverse();
  const reordered = reviewExistingWebsiteUpdate({ target, document }).changes.find(change => change.id === 'gallery');
  assert.match(reordered.after[0], /^1\. Websitefoto 2\n/);
  assert.match(reordered.after[1], /^2\. Websitefoto 1\n/);
  document.images[0].caption = 'Neu beschriebene Seitenansicht';
  document.images[0].asset.attribution = 'Neuer Bildnachweis';

  const { changes } = reviewExistingWebsiteUpdate({ target, document });
  const order = changes.find(change => change.id === 'section-order');
  assert.deepEqual(order.before, ['Allgemein', 'Lebensraum', 'Aussehen', 'Verbreitungskarte']);
  assert.deepEqual(order.after, ['Allgemein', 'Aussehen', 'Lebensraum', 'Verbreitungskarte']);
  const gallery = changes.find(change => change.id === 'gallery');
  assert.match(gallery.before[0], /^1\. Websitefoto 1\nAlternativtext: Antilope auf einer Lichtung/m);
  assert.match(gallery.before[1], /Beschreibung: Seitliche Ansicht\nQuelle: Ein weiterer Bildnachweis/);
  assert.match(gallery.after[0], /^1\. Websitefoto 2\nAlternativtext: Antilope im Profil\nBeschreibung: Neu beschriebene Seitenansicht\nQuelle: Neuer Bildnachweis$/);
  assert.match(gallery.after[1], /^2\. Websitefoto 1\nAlternativtext: Antilope auf einer Lichtung/m);
});

test('lists published and draft gallery positions and flags affected title and regional choices', () => {
  const { target, document } = fixture();
  const oldFirst = document.images.shift();
  const newImage = { ...oldFirst, id: 'new-photo', assetId: 'new-asset' };
  document.images.unshift(newImage);
  document.presentation.hero.imageId = newImage.id;
  document.presentation.overview.imageId = newImage.id;
  const { galleryReview } = reviewExistingWebsiteUpdate({ target, document });
  assert.deepEqual(galleryReview.before.map(row => [row.id, row.draftPosition]), [['website-image-first', null], ['website-image-second', 2]]);
  assert.deepEqual(galleryReview.after.map(row => [row.id, row.assetId, row.websitePosition]),
    [['new-photo', 'new-asset', null], ['website-image-second', 'image-fixture-1', 2]]);
  assert.equal(galleryReview.before[0].source, target.observation.images[0].source);
  assert.equal(galleryReview.orderChanged, false);
  assert.equal(galleryReview.heroAffected, true);
  assert.equal(galleryReview.regionAffected, true);
});

test('distinguishes a new position from a changed relative order of retained photos', () => {
  const { target, document } = fixture();
  const newImage = { ...document.images[0], id: 'new-photo', assetId: 'new-asset' };
  document.images.unshift(newImage);
  let galleryReview = reviewExistingWebsiteUpdate({ target, document }).galleryReview;
  assert.equal(galleryReview.orderChanged, false);
  assert.equal(galleryReview.heroAffected, false);
  assert.equal(galleryReview.regionAffected, false);
  assert.deepEqual(galleryReview.before.map(row => row.draftPosition), [2, 3]);
  document.images.reverse();
  galleryReview = reviewExistingWebsiteUpdate({ target, document }).galleryReview;
  assert.equal(galleryReview.orderChanged, true);
  assert.deepEqual(galleryReview.after.map(row => row.websitePosition), [2, 1, null]);
});

test('retains a previously uploaded draft photo even when Squarespace gives it a new public usage ID', () => {
  const { target, document } = fixture(), image = document.images[0];
  Object.assign(image.asset, { sha256: 'a'.repeat(64), mimeType: 'image/jpeg' });
  const filename = websiteGalleryUploadFileName({ id: image.id, ...image.asset }, 2);
  const published = target.observation.images[0];
  published.source = `https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210/11111111-abcd-4000-8000-112233445566/${filename}`;
  published.id = 'public-usage-of-upload';
  target.observation.presentation.hero.imageId = published.id;
  assert.deepEqual(reviewExistingWebsiteUpdate({ target, document }).changes, []);
  document.images.push({ ...document.images[1], id: 'next-photo', assetId: 'next-asset' });
  const { galleryReview } = reviewExistingWebsiteUpdate({ target, document });
  assert.deepEqual(galleryReview.before.map(row => row.draftPosition), [1, 2]);
  assert.deepEqual(galleryReview.after.map(row => row.websitePosition), [1, 2, null]);
  assert.equal(galleryReview.before[0].id, image.id);
  assert.equal(galleryReview.heroAffected, false);
});

test('rejects a target with a different path, observation address, or invalid Squarespace identity', () => {
  const { target, document } = fixture();
  const wrongPath = url.replace('/afrika/', '/island/');
  for (const wrongTarget of [
    { ...target, url: wrongPath, observation: { ...target.observation, url: wrongPath } },
    { ...target, observation: { ...target.observation, url: url.replace(speciesId, 'pantheraleo') } },
    { ...target, collectionId: 'different-collection' },
  ]) {
    assert.throws(() => reviewExistingWebsiteUpdate({ target: wrongTarget, document }),
      { code: 'website_update_target_changed', status: 409 });
  }
});
