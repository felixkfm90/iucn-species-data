import assert from 'node:assert/strict';
import test from 'node:test';
import { fingerprint } from './contract.mjs';
import { prepareWebsiteGalleryAppend, qualifyWebsiteGalleryAppendSource, validateWebsiteGalleryAppendPlan,
  validateWebsiteGalleryAppendReceipts, verifyWebsiteGalleryAppend } from './website-gallery-append.mjs';
import { matchesWebsiteGalleryUsage, prepareWebsiteGalleryReorder } from './website-gallery-reorder.mjs';

const operationId = '11111111-aaaa-4000-8000-123456789abc', nextOperation = operationId.replace(/^1/u, '2');
const parentPath = '/wildlife/heimische-tierwelt', slug = 'alcedoatthis', url = `https://www.fnwildlifetravel.de${parentPath}/${slug}`;
const invalid = { code: 'website_gallery_append_invalid', status: 409 }, drift = { code: 'website_gallery_append_drift', status: 409 };
const assetId = character => `${character.repeat(8)}-cccc-4000-8000-123456789abc`;
const cdn = (asset, fileName) => `https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210/${asset}/${fileName}`;
const v2 = source => source.replace('/content/v1/', '/content/v2/namespaces/website/libraries/');
const usageId = source => `website-image-${fingerprint(source).slice(0,32)}`;
const proofFingerprint = target => {
  const { url, collectionId, browserTitle, observation, textBlocks, heroSource } = target;
  target.fingerprint = fingerprint({ url, collectionId, browserTitle, observation, textBlocks, heroSource });
  return target;
};

function draftImage(id, alt, caption, attribution = '') {
  const localId = `media-${id}`;
  return { id, alt, caption, decorative: false, assetId: localId,
    asset: { id: localId, sha256: fingerprint(localId), mimeType: 'image/jpeg', bytes: 100, attribution } };
}

function fixture(show = true) {
  const source = cdn(assetId('a'), 'Originalbild.jpg'), id = usageId(source);
  const original = { id, source, alt: 'Vorhandenes Bild', caption: show ? 'Vorhandenes Bild' : '', attribution: 'Eigener Nachweis' };
  const hero = { imageId: id, x: 0.3, y: 0.5 }, heroSource = { source, x: hero.x, y: hero.y };
  const overview = { imageId: id, x: 0.5, y: 0.4, text: 'Ein Eisvogel auf der Übersicht' };
  const target = proofFingerprint({ url, collectionId: 'a'.repeat(24), browserTitle: 'Eisvogel · FN Wildlife & Travel',
    nativeGallery: { sectionId: 'b'.repeat(24), items: [{ itemId: 'original-public', source }] }, nativeGalleryShowCaptions: show,
    observation: { url, parentPath, title: 'Eisvogel', introduction: [], sections: [], images: [original],
      presentation: { hero, overview: null }, warnings: [] }, textBlocks: [{ blockId: 'native-text', blocks: [] }], heroSource,
    regionOverview: { ...overview, url: new URL(parentPath,url).href, collectionId: 'd'.repeat(24) } });
  const document = { parentPath, slug, galleryRequested: true, images: [draftImage(id, original.alt, original.caption, original.attribution),
    draftImage('eigenes-foto-a', 'Eisvogel beim Fischen', show ? 'Eisvogel beim Fischen' : ''),
    draftImage('eigenes-foto-b', 'Eisvogel  am Ufer', show ? 'Eisvogel  am Ufer' : '')], presentation: structuredClone({ hero, overview }) };
  return { target, document, operationId };
}

function nativeReceipts(plan) {
  return plan.additions.map((image,index) => {
    const cmsAssetId = assetId(String(index+1));
    return { usageId: image.id, cmsItemId: String(index+1).repeat(24), cmsAssetId, fileName: image.fileName,
      sourceUrl: `${v2(cdn(cmsAssetId, image.fileName))}?format=750w` };
  });
}

function withAppendedPhotos(target, plan, receipts) {
  const result = structuredClone(target);
  for (const [index, receipt] of receipts.entries()) {
    const { source } = qualifyWebsiteGalleryAppendSource(receipt.sourceUrl), addition = plan.additions[index];
    result.nativeGallery.items.push({ itemId: `andere-public-kennung-${index}`, source });
    result.observation.images.push({ id: usageId(source), source, alt: addition.alt, caption: addition.caption.replace(/ {2,}/gu,' '), attribution: '' });
  }
  return proofFingerprint(result);
}

test('keeps the exact existing order and plans supported caption modes for the new image sources', () => {
  for (const show of [true, false]) {
    const input = fixture(show), original = structuredClone(input);
    const plan = prepareWebsiteGalleryAppend(input);
    assert.equal(plan.showCaptions, show);
    assert.equal(plan.operationId, operationId);
    assert.equal(plan.assets.length, 1);
    assert.deepEqual(plan.additions.map(({alt,caption})=>[alt,caption]), input.document.images.slice(1).map(({alt,caption})=>[alt,caption]));
    assert.deepEqual(validateWebsiteGalleryAppendPlan(plan,{document:input.document}),plan);
    assert.deepEqual(input, original);
    for (const [index, addition] of plan.additions.entries()) {
      assert.equal(addition.fileName, `fn-${fingerprint([addition.id,addition.sha256]).slice(0,24)}-${index+1}.jpg`);
    }
    const other = prepareWebsiteGalleryAppend({ ...input, operationId: nextOperation });
    assert.deepEqual(other.additions, plan.additions);
    assert.notEqual(other.planFingerprint, plan.planFingerprint);
  }
});

test('declines missing caption mode, changes to previous photos and unrepresentable new text', () => {
  for (const change of [
    ({ target }) => { delete target.nativeGalleryShowCaptions; },
    ({ target }) => { target.nativeGalleryShowCaptions = false; },
    ({ target }) => { target.nativeGallery = null; },
    ({ document }) => { document.images.unshift(document.images.pop()); },
    ({ document }) => { document.images[0].alt = 'Andere Beschreibung'; },
    ({ document }) => { document.images[2].caption = 'Separater Text'; },
    ({ document }) => { document.images[2].asset.attribution = 'Zusätzlicher sichtbarer Nachweis'; },
    ({ document }) => { document.images[2].decorative = true; },
    ({ document }) => { document.images[2].alt = document.images[2].caption = 'Mehrere\nZeilen'; },
    ({ document }) => { document.images[2].alt = document.images[2].caption = 'x'.repeat(251); },
    ({ document }) => { document.images[1].id = document.images[0].id; },
    input => { input.operationId = 'wrong'; },
  ]) {
    const input = fixture(); change(input);
    assert.equal(prepareWebsiteGalleryAppend(input), null);
  }
});

test('publishes only the approved photo additions when the draft also proposes a different title image and regional card', () => {
  const input = fixture();
  input.document.presentation.hero = { imageId: input.document.images[1].id, x: 0.1, y: 0.3 };
  input.document.presentation.overview = { imageId: input.document.images[2].id, x: 0.5, y: 0.6, text: 'Entwurf der neuen Regionskarte' };
  const plan = prepareWebsiteGalleryAppend(input), receipts = nativeReceipts(plan);
  const observation = withAppendedPhotos(input.target, plan, receipts);
  assert.equal(verifyWebsiteGalleryAppend({ plan, observation, receipts, phase: 'after' }).phase, 'after');
  observation.observation.presentation.hero = { imageId: observation.observation.images[1].id, x: 0.1, y: 0.3 };
  observation.heroSource = { source: observation.observation.images[1].source, x: 0.1, y: 0.3 };
  assert.throws(() => verifyWebsiteGalleryAppend({ plan, observation: proofFingerprint(observation), receipts, phase: 'after' }), drift);
});

test('proves the completed gallery or an authorized fully described prefix with distinct editor and public item IDs', () => {
  const input = fixture(), plan = prepareWebsiteGalleryAppend(input), receipts = nativeReceipts(plan);
  for (const [phase, count] of [['before',0],['partial',1],['after',2]]) {
    const prefix = receipts.slice(0,count), observation = withAppendedPhotos(input.target,plan,prefix);
    const fields = { plan, observation, receipts: prefix, phase, ...(phase === 'partial' && { checkpoint: count }) };
    const { proofHash, ...proof } = verifyWebsiteGalleryAppend(fields);
    assert.equal(proofHash, fingerprint(proof));
    assert.equal(proof.galleryFingerprint, fingerprint(observation.nativeGallery));
    assert.equal(proof.phase, phase);
    assert.equal(proof.checkpoint, phase === 'partial' ? count : undefined);
  }
  const partial = withAppendedPhotos(input.target,plan,receipts.slice(0,1));
  partial.observation.images[1].alt = receipts[0].fileName;
  proofFingerprint(partial);
  assert.throws(() => verifyWebsiteGalleryAppend({ plan, observation: partial, receipts: receipts.slice(0,1), phase:'partial',checkpoint:1 }), drift);
});

test('rejects wrong collection, captions, new photo or modified retained material after upload', () => {
  const { target,document } = fixture(), plan = prepareWebsiteGalleryAppend({ target,document,operationId }), receipts = nativeReceipts(plan);
  for (const change of [
    observation => { observation.nativeGalleryShowCaptions = false; },
    observation => { observation.collectionId = 'f'.repeat(24); },
    observation => { observation.nativeGallery.items[0].itemId = 'wrong-public-item'; },
    observation => { observation.observation.images[0].caption = 'Vorhandenes Bild verändert'; },
    observation => { observation.observation.images.at(-1).caption = 'Falsche Bildunterschrift'; },
    observation => { observation.observation.images.at(-1).attribution = 'Ungeplanter Nachweis'; },
    observation => { observation.observation.introduction.push({ type:'paragraph',text:'Zweiter Beitrag' }); },
    observation => { observation.regionOverview.text = 'Andere Übersicht'; },
    observation => { observation.nativeGallery.items.splice(-2,2,...observation.nativeGallery.items.slice(-2).reverse()); },
  ]) {
    const observation = withAppendedPhotos(target,plan,receipts); change(observation); proofFingerprint(observation);
    assert.throws(() => verifyWebsiteGalleryAppend({ plan, observation, receipts, phase:'after' }), drift);
  }
});

test('binds upload URLs strictly to their known CDN variants, fresh asset IDs and approved filenames', () => {
  const plan = prepareWebsiteGalleryAppend(fixture()), receipts = nativeReceipts(plan);
  assert.deepEqual(validateWebsiteGalleryAppendReceipts(plan,receipts),receipts);
  for (const change of [
    rows => { rows[0].sourceUrl = rows[0].sourceUrl.replace('format=750w','format=unknown'); },
    rows => { rows[0].sourceUrl += '&unexpected=yes'; },
    rows => { rows[0].sourceUrl += '#anchor'; },
    rows => { rows[0].sourceUrl = rows[0].sourceUrl.replace('67556be0338df718ea064210','ff55'.repeat(6)); },
    rows => { rows[0].sourceUrl = rows[0].sourceUrl.replace(rows[0].fileName,'unrelated.jpg'); },
    rows => { rows[0].cmsAssetId = rows[1].cmsAssetId; },
    rows => { rows[0].cmsItemId = rows[1].cmsItemId; },
    rows => { rows[0].sourceUrl = rows[0].sourceUrl.replace(rows[0].cmsAssetId,assetId('a')); rows[0].cmsAssetId = assetId('a'); },
    rows => { rows.reverse(); },
  ]) {
    const changed = structuredClone(receipts); change(changed);
    assert.throws(() => validateWebsiteGalleryAppendReceipts(plan,changed),invalid);
  }
  assert.throws(() => validateWebsiteGalleryAppendReceipts(plan,receipts.slice(0,1)),invalid);
  assert.throws(() => validateWebsiteGalleryAppendReceipts(plan,receipts.slice(1),{allowPrefix:true}),invalid);
  assert.throws(() => verifyWebsiteGalleryAppend({plan,observation:fixture().target,receipts,phase:'partial',checkpoint:2}),invalid);
});

test('retains already uploaded approved usages in a postponed append and in a later reorder', () => {
  const input = fixture(), initial = prepareWebsiteGalleryAppend(input), receipts = nativeReceipts(initial);
  const part = withAppendedPhotos(input.target,initial,receipts.slice(0,1));
  const { source } = part.nativeGallery.items[1];
  assert.notEqual(part.observation.images[1].id,input.document.images[1].id);
  assert.equal(matchesWebsiteGalleryUsage(source,input.document.images[1]),true);
  assert.equal(matchesWebsiteGalleryUsage(source,draftImage('another-usage','Text','Text')),false);
  const remaining = prepareWebsiteGalleryAppend({ ...input, target:part,operationId:nextOperation });
  assert.equal(remaining.additions[0].id,initial.additions[1].id);
  const final = withAppendedPhotos(input.target,initial,receipts);
  const document = structuredClone(input.document);
  document.images.reverse();
  const orderPlan = prepareWebsiteGalleryReorder({target:final,document});
  assert.deepEqual(orderPlan.order,final.nativeGallery.items.toReversed().map(({itemId})=>itemId));
  document.images[0].asset.sha256 = fingerprint('changed file');
  assert.equal(prepareWebsiteGalleryReorder({target:final,document}),null);
});
