import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { fingerprint } from "../page-authoring/contract.mjs";
import { confirmSquarespaceExistingTextPageStatus, qualifySquarespaceExistingTextBinding, readSquarespaceExistingTextBinding } from "./squarespace-existing-text-binding.mjs";

const admin = "https://vanilla-gerbil-jwnp.squarespace.com/config/pages";
const path = "/wildlife/afrika/pantheraleo";
const pageUrl = new URL(path, admin).href;
const collectionId = "c".repeat(24);
const firstId = "block-" + "b".repeat(20), secondId = "block-yui_3_17_2_1_1765559140871_2894";
const failure = { code: "SQUARESPACE_EXISTING_TEXT_TARGET_CHANGED", statusCode: 409 };
const operation = (rubricId, title, blockId, before, after) => ({ rubricId, title, blockId, markupFingerprint: "a".repeat(64),
  before: [{ type: "heading", level: 4, text: title }, ...before], after: [{ type: "heading", level: 4, text: title }, ...after] });
const paragraph = text => ({ type: "paragraph", text });
const list = { type: "numbered-list", items: ["Savanne", "Buschland"] };
function usePlan(operations = [operation("appearance", "Aussehen", firstId, [paragraph("Alte Zeile\nZweite Zeile")], [paragraph("Neuer Text")]),
  operation("distribution", "Verbreitung", secondId, [list], [paragraph("Südliches Afrika")])]) {
  const value = { schemaVersion: 1, target: { url: `https://www.fnwildlifetravel.de${path}`, collectionId, fingerprint: "d".repeat(64) }, operations };
  return { ...value, applicable: true, planFingerprint: fingerprint(value) };
}

function dom(url, bodyId = "") {
  const matches = (node, selector) => {
    const tag = selector.match(/^[a-z][a-z0-9-]*/iu)?.[0], id = selector.match(/#([a-z0-9_-]+)/iu)?.[1];
    if (tag && tag.toUpperCase() !== node.tagName || id && node.id !== id) return false;
    return [...selector.matchAll(/\[([a-z0-9_-]+)(\^=|=)?(?:"([^"]*)")?\]/giu)].every(([, key, operator, expected]) => {
      const actual = node.getAttribute(key);
      return actual !== null && (!operator || (operator === "=" ? actual === expected : actual.startsWith(expected)));
    });
  };
  const escape = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  function element(name, attrs = {}, ...values) {
    const node = { nodeType: 1, tagName: name.toUpperCase(), attrs, parentElement: null, childNodes: [],
      css: { display: "block", visibility: "visible", opacity: "1" },
      get id() { return this.getAttribute("id") || ""; }, get src() { return this.getAttribute("src"); },
      get isContentEditable() { return this.getAttribute("contenteditable") === "true"; },
      get children() { return this.childNodes.filter(child => child.nodeType === 1); },
      get textContent() { return this.childNodes.map(child => child.nodeValue ?? child.textContent).join(""); },
      get innerHTML() { return this.childNodes.map(child => child.nodeType === 3 ? escape(child.nodeValue) : child.outerHTML).join(""); },
      get outerHTML() {
        const attrs = Object.entries(this.attrs).map(([key, value]) => ` ${key}="${escape(value)}"`).join("");
        return `<${name}${attrs}>${["br", "input"].includes(name) ? "" : `${this.innerHTML}</${name}>`}`;
      },
      getAttribute(key) { return this.attrs[key] ?? null; }, getClientRects() { return this.css.display === "none" ? [] : [{}]; },
      append(...children) {
        for (const value of children) {
          const child = typeof value === "string" ? { nodeType: 3, nodeValue: value } : value;
          child.parentElement = this; this.childNodes.push(child);
        }
      },
      querySelectorAll(selector) { return this.children.flatMap(child => [...(selector.split(",").some(part => matches(child, part)) ? [child] : []), ...child.querySelectorAll(selector)]); },
      querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
      closest(selector) { for (let parent = this; parent; parent = parent.parentElement) if (selector.split(",").some(part => matches(parent, part))) return parent; return null; },
      contains(target) { return this === target || this.children.some(child => child.contains(target)); },
    };
    node.append(...values); return node;
  }
  const body = element("body", { id: bodyId }), document = { URL: url, readyState: "complete", body, querySelectorAll: selector => body.querySelectorAll(selector) };
  return { body, document, element };
}

function fixture() {
  const topDom = dom(admin), frameDom = dom(pageUrl, `collection-${collectionId}`), { element } = frameDom, hooks = {};
  const iframe = topDom.element("iframe", { id: "sqs-site-frame", src: pageUrl });
  const title = topDom.element("input", { type: "text", "aria-label": "Seitentitel" }); title.value = "Löwe";
  const slug = topDom.element("input", { type: "text", "aria-label": "URL-Slug" }); slug.value = path.slice(1);
  const enabled = topDom.element("input", { type: "checkbox", "aria-labelledby": ":r1:" }); enabled.checked = true;
  const dialog = topDom.element("div", { role: "dialog", "data-modal-id": "m12345678-1234-1234-1234-1234567890ab" }, title, slug,
    topDom.element("label", { id: ":r1:" }, "Seite aktivieren"), enabled);
  topDom.body.append(iframe, dialog);
  function nativeBlock(id, ...nodes) {
    const richContent = element("div", { class: "sqs-html-content", "data-sqsp-text-block-content": "" }, ...nodes);
    const native = element("div", { id, class: "sqs-block sqs-block-html", "data-definition-name": "website.components.html",
      "data-sqsp-block": "text", "data-block-type": "1337" }, element("div", { class: "sqs-block-content" },
      element("div", { class: "sqs-text-block-container" }, richContent)));
    return { native, richContent };
  }
  const first = nativeBlock(firstId, element("h4", {}, "Aussehen"), element("p", {}, "Alte Zeile", element("br"), "Zweite Zeile"));
  const second = nativeBlock(secondId, element("h4", {}, "Verbreitung"), element("ol", { start: "1" },
    element("li", {}, element("p", {}, "Savanne")), element("li", {}, "Buschland")));
  const article = element("article", {}, first.native, second.native);
  frameDom.body.append(element("main", {}, article));
  function observedFrame(surface, label) {
    const frame = { url: surface.document.URL, epoch: 100, reads: 0, async executeJavaScript(source, gesture) {
      assert.equal(gesture, false);
      frame.reads++;
      await hooks[label]?.(frame.reads);
      return JSON.parse(JSON.stringify(runInNewContext(source, { document: surface.document,
        getComputedStyle: node => node.css, performance: { timeOrigin: frame.epoch } })));
    } };
    return frame;
  }
  const top = observedFrame(topDom, "top"), frame = observedFrame(frameDom, "frame");
  frame.parent = top; top.framesInSubtree = [top, frame];
  const contents = { mainFrame: top, getURL: () => top.url, isDestroyed: () => false }, plan = usePlan();
  async function confirm() {
    const proof = await confirmSquarespaceExistingTextPageStatus(contents, { plan });
    dialog.css.display = "none"; return proof;
  }
  const read = (pageStatus, extra) => readSquarespaceExistingTextBinding(contents, { plan, pageStatus, ...extra });
  return { topDom, frameDom, element, top, frame, article, first, second, contents, plan, iframe, slug, enabled, dialog, hooks, confirm, read };
}

test("binds all chosen IDs to exact public semantics using a genuine enabled-page observation", async () => {
  const f = fixture(), proof = await f.confirm();
  const observed = await f.read(proof);
  const { blocks, ...binding } = observed;
  assert.deepEqual(binding, { path, collectionId, planFingerprint: f.plan.planFingerprint, blockIds: [firstId, secondId], phase: "before" });
  assert.deepEqual(blocks.map(({ elementFingerprints: _evidence, ...block }) => block),
    f.plan.operations.map(({ blockId, before }) => ({ blockId, source: "rendered", blocks: before })));
  for (const row of blocks) {
    assert.equal(row.elementFingerprints.length, row.blocks.length);
    assert.ok(row.elementFingerprints.every(hash => /^[a-f0-9]{64}$/u.test(hash)));
  }
  await assert.rejects(f.read({ ...proof }), failure);
  await assert.rejects(f.read(proof, { phase: "after" }), failure);
  f.first.richContent.childNodes.splice(1); f.first.richContent.append(f.element("p", {}, "Neuer Text"));
  f.second.richContent.childNodes.splice(1); f.second.richContent.append(f.element("p", {}, "Südliches Afrika"));
  const after = (await f.read(proof, { phase: "after" })).blocks;
  assert.deepEqual(after.map(row => row.blocks), f.plan.operations.map(row => row.after));
  for (const [index, row] of after.entries()) {
    assert.equal(row.elementFingerprints[0], blocks[index].elementFingerprints[0]);
    assert.notEqual(row.elementFingerprints[1], blocks[index].elementFingerprints[1]);
  }
});

test("requires stored enabled settings and the exact loaded collection while settings are open", async () => {
  for (const mutate of [f => { f.enabled.checked = false; }, f => { f.slug.value = "wildlife/afrika/andere-art"; },
    f => { f.frameDom.body.attrs.id = "collection-" + "x".repeat(24); },
    f => { f.topDom.body.append(f.topDom.element("iframe", { id: "sqs-site-frame", src: pageUrl })); },
    f => { f.dialog.append(f.topDom.element("button", {}, "Speichern")); },
    f => { f.hooks.frame = count => { if (count === 2) f.frame.epoch++; }; }]) {
    const f = fixture(); mutate(f); await assert.rejects(f.confirm(), failure);
  }
});

test("rejects duplicate hidden IDs, foreign blocks, pending modals and unreproducible text or markup", async () => {
  for (const mutate of [
    f => f.frameDom.body.append(f.element("div", { id: firstId, "aria-hidden": "true" })),
    f => { f.first.native.attrs["data-definition-name"] = "website.components.code"; },
    f => { f.first.richContent.children[1].attrs.style = "font-weight:bold"; },
    f => { f.first.richContent.children[1].css.visibility = "hidden"; },
    f => { f.second.richContent.children[1].attrs.start = "2"; },
    f => { f.first.richContent.children[0].childNodes[0].nodeValue = "Aussehen!"; },
    f => { f.frameDom.body.append(f.element("main", {}, f.element("article"))); },
    f => { f.dialog.css.display = "block"; },
    f => { f.frame.epoch++; },
    f => { f.top.epoch++; },
    f => { f.iframe.attrs.src = `${pageUrl}?unrelated=1`; },
    f => { f.hooks.frame = count => { if (count === 4) f.first.richContent.children[0].childNodes[0].nodeValue += "!"; }; },
  ]) {
    const f = fixture(), proof = await f.confirm(); mutate(f); await assert.rejects(f.read(proof), failure);
  }
});

test("a live editor needs the expected native wrapper, a unique binding and lossless semantic content", async () => {
  const f = fixture(), proof = await f.confirm(), { element, first } = f;
  const editor = element("div", { class: "tiptap ProseMirror", contenteditable: "true", role: "textbox" }, ...first.richContent.children);
  delete first.richContent.attrs["data-sqsp-text-block-content"];
  first.richContent.childNodes = [];
  first.richContent.append(element("div", { "data-test": "rte-input" }, editor));
  f.article.childNodes.shift(); f.article.append(element("div", { role: "gridcell", "data-block-id": firstId.slice(6) }, first.native));
  assert.equal((await f.read(proof)).blocks[0].source, "editor");
  editor.append(element("p", {}, "Spätere ungespeicherte Änderung"));
  await assert.rejects(f.read(proof), failure);
  editor.childNodes.pop();
  f.article.append(element("div", { role: "gridcell", "data-block-id": firstId.slice(6), "aria-hidden": "true" }));
  await assert.rejects(f.read(proof), failure);
});

test("pure qualification requires matching release evidence and checks the full plan hash and ID set", () => {
  const plan = usePlan(), evidence = { modalOpen: false, page: { id: collectionId, path, enabled: true },
    pageSettings: { path, status: "preview-path-matched", displayedEnabled: true }, textBlocks: plan.operations.map(({ blockId, before }) =>
      ({ cmsBlockId: blockId, source: "editor", observedMarkupSupported: true, blocks: before })).reverse() };
  assert.deepEqual(qualifySquarespaceExistingTextBinding(plan, evidence).blockIds, [firstId, secondId]);
  for (const wrong of [{ ...plan, applicable: false }, { ...plan, planFingerprint: "0".repeat(64) },
    usePlan([plan.operations[0], plan.operations[0]])]) assert.throws(() => qualifySquarespaceExistingTextBinding(wrong, evidence), failure);
  for (const wrong of [{ ...evidence, page: { ...evidence.page, enabled: null } },
    { ...evidence, pageSettings: { ...evidence.pageSettings, displayedEnabled: false } },
    { ...evidence, textBlocks: [evidence.textBlocks[0], evidence.textBlocks[0]] }])
    assert.throws(() => qualifySquarespaceExistingTextBinding(plan, wrong), failure);
});
