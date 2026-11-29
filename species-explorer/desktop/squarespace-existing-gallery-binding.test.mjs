import assert from "node:assert/strict";
import test from "node:test";
import { matchSquarespaceExistingGalleryBinding, readSquarespaceExistingGalleryBinding } from "./squarespace-existing-gallery-binding.mjs";
import { identifySquarespacePageAsset } from "./squarespace-page-observation.mjs";

const admin = "https://vanilla-gerbil-jwnp.squarespace.com/config/pages";
const path = "/wildlife/afrika/pantheraleo";
const url = `https://www.fnwildlifetravel.de${path}`;
const previewUrl = `https://vanilla-gerbil-jwnp.squarespace.com${path}`;
const pageId = "ab".repeat(12), sectionId = "cd".repeat(12), modalId = "m11223344-1111-2222-3333-667788991100";
const library = "67556be0338df718ea064210";
const itemIds = ["679xnasad5jabrsiqsy8lmlezu7acl", "another-public-slide-id"];
const cmsItemIds = ["11".repeat(12), "22".repeat(12)];
const assetIds = ["10000000-0000-0000-0000-000000000001", "10000000-0000-0000-0000-000000000002"];
const cdn = (assetId, route = "v1", query = "", siteLibrary = library) =>
  `https://images.squarespace-cdn.com/content/${route === "v1" ? route : "v2/namespaces/website/libraries"}/${siteLibrary}/${assetId}/photo.png${query}`;
const target = () => ({ url, collectionId: pageId,
  nativeGallery: { sectionId, items: itemIds.map((itemId, index) => ({ itemId, source: cdn(assetIds[index]) })) } });
const evidence = () => ({ status: "partial", pendingDomRead: false, modalOpen: true, page: { id: pageId, path }, reasonCodes: [],
  galleries: [{ sectionId, previewImageCount: itemIds.length, previewImages: assetIds.map(id => identifySquarespacePageAsset(cdn(id, "v1", "?format=750w"))) }],
  galleryEditor: { status: "observed", orderObserved: true, modalId, boundSectionId: null,
    items: cmsItemIds.map((cmsItemId, index) => ({ cmsItemId, index, source: identifySquarespacePageAsset(cdn(assetIds[index], "v2", "?format=300w")) })) } });
const expectedBinding = () => ({ pageId, path, sectionId, modalId,
  items: itemIds.map((itemId, index) => ({ itemId, cmsItemId: cmsItemIds[index], assetId: assetIds[index], source: cdn(assetIds[index], "v2", "?format=300w") })) });

function previewFixture({ changeTop, changeFrame, viewUrl = previewUrl } = {}) {
  let topReads = 0, frameReads = 0;
  const top = { framesInSubtree: [], async executeJavaScript(code) {
    assert.match(code, /"scope":"top"/u);
    topReads++;
    const result = { iframeCount: 1, iframeSource: viewUrl, modalOpen: true,
      galleryEditor: { status: "observed", modalId, items: cmsItemIds.map((cmsItemId, index) => ({ cmsItemId, index: String(index),
        sourceCount: 1, sourceUrl: cdn(assetIds[index], "v2", "?format=300w") })) } };
    changeTop?.(result, topReads);
    return result;
  } };
  const frame = { parent: top, url: viewUrl, async executeJavaScript(code) {
    assert.match(code, /"scope":"frame"/u);
    assert.match(code, new RegExp(`"expectedPageId":"${pageId}"`, "u"));
    frameReads++;
    const result = { status: "partial", page: { id: pageId, url: viewUrl }, reasonCodes: [],
      galleries: [{ sectionId, previewImageCount: itemIds.length, previewImages: assetIds.map(id => ({ sourceUrl: cdn(id, "v1", "?format=750w") })) }] };
    changeFrame?.(result, frameReads);
    return result;
  } };
  top.framesInSubtree = [frame];
  const contents = { mainFrame: top, getURL: () => admin,
    sendInputEvent() { assert.fail("The gallery reader must never send input."); },
    insertText() { assert.fail("The gallery reader must never replace content."); },
    loadURL() { assert.fail("The gallery reader must never navigate."); } };
  return { contents, counts: () => [topReads, frameReads] };
}

test("retains distinct public and editor item IDs across approved Squarespace CDN route and size aliases", () => {
  const observation = evidence();
  assert.deepEqual(matchSquarespaceExistingGalleryBinding(target(), observation), expectedBinding());
  observation.galleryEditor.boundSectionId = sectionId;
  assert.deepEqual(matchSquarespaceExistingGalleryBinding(target(), observation), expectedBinding());
});

test("rejects invalid public gallery targets and repeated occurrence or media IDs", () => {
  for (const change of [
    value => { value.url = "https://fnwildlifetravel.de" + path; },
    value => { value.url += "?preview=1"; },
    value => { value.url += "/"; },
    value => { value.collectionId = 111; },
    value => { value.nativeGallery.sectionId = "other"; },
    value => { value.nativeGallery.items = []; },
    value => { value.nativeGallery.items[0].itemId += "/invalid"; },
    value => { value.nativeGallery.items[0].itemId = "a".repeat(81); },
    value => { value.nativeGallery.items[1].itemId = itemIds[0]; },
    value => { value.nativeGallery.items[1].source = cdn(assetIds[0], "v2", "?format=750w"); },
    value => { value.nativeGallery.items[0].source = cdn(assetIds[0], "v1", "", "99".repeat(12)); },
    value => { value.nativeGallery.items[0].source = cdn(assetIds[0], "v1", "?stage=unknown"); },
  ]) {
    const malformed = target();
    change(malformed);
    assert.equal(matchSquarespaceExistingGalleryBinding(malformed, evidence()), null);
  }
});

test("rejects mismatched pages, gallery sections, media identity, dialog and ordered occurrence IDs", () => {
  for (const change of [
    value => { value.modalOpen = false; },
    value => { value.pendingDomRead = true; },
    value => { value.page.path = "/wildlife/afrika/gepard"; },
    value => { value.page.id = "00".repeat(12); },
    value => { value.reasonCodes.push("gallery-section-identity-unqualified"); },
    value => { value.galleries.push(structuredClone(value.galleries[0])); },
    value => { value.galleries[0].sectionId = "00".repeat(12); },
    value => { value.galleries[0].blockId = `block-${sectionId}`; },
    value => { value.galleries[0].previewImages.reverse(); },
    value => { value.galleryEditor.modalId = "unknown"; },
    value => { value.galleryEditor.boundSectionId = "00".repeat(12); },
    value => { value.galleryEditor.orderObserved = false; },
    value => { value.galleryEditor.items.reverse(); },
    value => { value.galleryEditor.items[0].cmsItemId = itemIds[0]; },
    value => { value.galleryEditor.items[0].cmsItemId = cmsItemIds[1]; },
    value => { value.galleryEditor.items[0].source.originalSource = cdn(assetIds[1]); },
    value => { value.galleryEditor.items[0].source = identifySquarespacePageAsset(cdn(assetIds[1])); },
  ]) {
    const observed = evidence();
    change(observed);
    assert.equal(matchSquarespaceExistingGalleryBinding(target(), observed), null);
  }
});

test("reads the live frame and gallery manager twice without input or navigation", async () => {
  const browser = previewFixture();
  assert.deepEqual(await readSquarespaceExistingGalleryBinding(browser.contents, { target: target() }), expectedBinding());
  assert.deepEqual(browser.counts(), [2, 2]);
});

test("declines live drift in preview, dialog, source target and editor rows", async () => {
  for (const options of [
    { viewUrl: `https://vanilla-gerbil-jwnp.squarespace.com${path}-anders` },
    { changeFrame(value, count) { if (count === 2) value.galleries[0].previewImages.reverse(); } },
    { changeTop(value, count) { if (count === 2) value.galleryEditor.modalId = "m11223344-1111-2222-3333-667788991111"; } },
    { changeTop(value, count) { if (count === 2) value.galleryEditor.items[0].cmsItemId = "33".repeat(12); } },
    { changeFrame(value) { value.page.id = "00".repeat(12); } },
  ]) {
    const browser = previewFixture(options);
    assert.equal(await readSquarespaceExistingGalleryBinding(browser.contents, { target: target() }), null);
  }
  const pendingTarget = target();
  const browser = previewFixture({ changeFrame(_value, count) {
    if (count === 1) pendingTarget.nativeGallery.items[0].source = cdn(assetIds[0], "v2");
  } });
  assert.equal(await readSquarespaceExistingGalleryBinding(browser.contents, { target: pendingTarget }), null);
});

test("does not read the browser when the target is malformed or the action was cancelled", async () => {
  const browser = previewFixture();
  assert.equal(await readSquarespaceExistingGalleryBinding(browser.contents, { target: {} }), null);
  await assert.rejects(readSquarespaceExistingGalleryBinding(browser.contents, { target: target(), signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(browser.counts(), [0, 0]);
});
