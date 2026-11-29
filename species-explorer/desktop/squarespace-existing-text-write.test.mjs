import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { renderRichText } from "../page-authoring/compose.mjs";
import { fingerprint } from "../page-authoring/contract.mjs";
import { observeWebsitePublicTextBlocks } from "../website-alt-parser.mjs";
import { confirmSquarespaceExistingTextPageStatus } from "./squarespace-existing-text-binding.mjs";
import { replaceSquarespaceExistingTextBlock, replaceSquarespaceExistingTextDom } from "./squarespace-existing-text-write.mjs";

const admin = "https://vanilla-gerbil-jwnp.squarespace.com/config/pages";
const path = "/wildlife/afrika/pantheraleo", frameUrl = new URL(path, admin).href, collectionId = "b".repeat(24);
const ids = ["block-" + "c".repeat(24), "block-yui_3_17_2_1_1765559140871_2894"];
const changed = { code: "SQUARESPACE_EXISTING_TEXT_TARGET_CHANGED", statusCode: 409 };
const unconfirmed = { code: "SQUARESPACE_EXISTING_TEXT_WRITE_UNCONFIRMED", statusCode: 409 };
const wrapBlock = (blockId, html) => `<div id="${blockId}" class="sqs-block-html" data-sqsp-block="text" data-definition-name="website.components.html">`
  + `<div class="sqs-block-content"><div class="sqs-text-block-container"><div class="sqs-html-content" data-sqsp-text-block-content>${html}</div></div></div></div>`;
const makeBlock = (blockId, blocks) => wrapBlock(blockId, renderRichText(blocks));

function domDispatch({ changeOnFocus, changeOnSelect, finalSelection, selectOther, changeWhileCreatingEvent, wrongEpoch, expectedContent,
  rubricRange, childNodes = [{}, {}], selectionEvent = "trusted", changeAfterSelection, changeFrameAfterSelection } = {}) {
  const selectedCell = {}, allSelected = selectOther ? [selectedCell, {}] : [selectedCell];
  const cut = rubricRange?.kind === "remove";
  const payload = { frameEpoch: 180, input: { frameUrl, collectionId, blockIds: ids },
    evidence: { frameUrl, collectionId, rows: [{ id: ids[0], source: "editor", html: "same old content" }] },
    blockId: ids[0], html: cut ? "" : "<h4>Aussehen</h4><p>Neuer Text</p>", plain: cut ? "" : "Aussehen\nNeuer Text", rubricRange };
  const editor = { isConnected: true, childNodes, focus() {
    document.activeElement = this;
    if (changeOnFocus) drift = true;
  }, dispatchEvent(event) { events.push(event); } };
  let savedRange, drift = Boolean(expectedContent);
  let time = 0, timerId = 0, selectionListener;
  const performance = { timeOrigin: wrongEpoch ? 181 : 180, now: () => time };
  const timers = new Map();
  const setTimeout = (callback, delay = 0) => { timers.set(++timerId, { callback, at: time + delay }); return timerId; };
  const clearTimeout = id => timers.delete(id);
  const flush = () => {
    while (timers.size) {
      const [id, entry] = [...timers].sort(([, first], [, second]) => first.at - second.at)[0];
      timers.delete(id); time = entry.at; entry.callback();
    }
  };
  const selection = { get rangeCount() { return savedRange ? 1 : 0; },
    getRangeAt: () => finalSelection ? { ...savedRange, endContainer: {} } : savedRange,
    removeAllRanges() { savedRange = undefined; }, addRange(value) {
      savedRange = value; if (changeOnSelect) drift = true;
      if (selectionListener && selectionEvent !== "missing") setTimeout(() => {
        selectionListener?.({ isTrusted: selectionEvent === "trusted" });
        if (changeAfterSelection) drift = true;
        if (changeFrameAfterSelection) performance.timeOrigin++;
      });
    } };
  const events = [], document = { activeElement: null, getSelection: () => selection, querySelectorAll(selector) {
    assert.equal(selector, '[role="gridcell"][aria-selected="true"]'); return allSelected;
  }, createRange() {
    return {
      selectNodeContents(node) { this.setStart(node, 0); this.setEnd(node, node.childNodes.length); },
      setStart(node, offset) { assert.equal(node, editor); this.startContainer = node; this.startOffset = offset; },
      setEnd(node, offset) { assert.equal(node, editor); this.endContainer = node; this.endOffset = offset; },
    };
  }, addEventListener(type, listener) { assert.equal(type, "selectionchange"); selectionListener = listener; },
  removeEventListener(type, listener) { assert.equal(type, "selectionchange"); if (selectionListener === listener) selectionListener = undefined; } };
  class ClipboardEvent {
    constructor(type, details) { this.type = type; this.details = details; if (changeWhileCreatingEvent) drift = true; }
  }
  class DataTransfer {
    contents = new Map();
    setData(format, value) { this.contents.set(format, value); }
  }
  const inspect = (input, select) => {
    assert.equal(input, payload.input);
    select(ids[0], editor, selectedCell);
    return drift ? { ...payload.evidence, rows: [] } : payload.evidence;
  };
  const dispatched = runInNewContext(`(${replaceSquarespaceExistingTextDom.toString()})(payload, inspect)`,
    { payload, inspect, document, ClipboardEvent, DataTransfer, setTimeout, clearTimeout, performance });
  return { payload, editor, selection, events, dispatched, flush, listening: () => Boolean(selectionListener) };
}

function driverFixture({ sharedTextBlock, changeNeighbor, structuralKind } = {}) {
  const headings = [{ type: "heading", level: 4, text: "Aussehen" }, { type: "heading", level: 4, text: "Nahrung" }];
  const operations = ids.map((blockId, index) => ({ rubricId: ["appearance", "food"][index], title: headings[index].text, blockId,
    markupFingerprint: "a".repeat(64), before: [headings[index], { type: "paragraph", text: `Alter Text ${index}` }],
    after: [headings[index], { type: "paragraph", text: `Neuer Text ${index} mit <i>Zeichen</i>` }] }));
  if (sharedTextBlock) {
    const leading = [
      { type: "heading", level: 4, text: "Verbreitung" },
      { type: "paragraph", text: "Vorkommen bleibt gleich." },
    ];
    const trailing = [
      { type: "heading", level: 4, text: "Lebensraum" },
      { type: "bullet-list", items: ["Savanne", "Lichte Wälder"] },
    ];
    if (structuralKind) {
      const without = [...leading], withRubric = [...leading, ...operations[0].before];
      operations[0].before = structuralKind === "remove" ? withRubric : without;
      operations[0].after = structuralKind === "remove" ? without : withRubric;
    } else {
      operations[0].before = [...leading, ...operations[0].before, ...trailing];
      operations[0].after = [...structuredClone(leading), ...operations[0].after, ...structuredClone(trailing)];
      if (changeNeighbor) operations[0].after[5].items[0] = "Unbeauftragte Änderung";
    }
  }
  const unsigned = { schemaVersion: 1, target: { url: `https://www.fnwildlifetravel.de${path}`, collectionId, fingerprint: "1".repeat(64) }, operations };
  const plan = { ...unsigned, applicable: true, planFingerprint: fingerprint(unsigned) };
  const blocks = operations.map(operation => structuredClone(operation.before)), writes = [], hooks = [];
  const state = { activeBlock: ids[0], apply: true, report: true, modal: true };
  function readBlock(index) {
    const html = makeBlock(ids[index], blocks[index]);
    if (!sharedTextBlock || index !== 0 || state.removeFormatting) return html;
    return html.replace("<p>Vorkommen bleibt gleich.", '<p style="white-space: pre-wrap;">Vorkommen bleibt gleich.');
  }
  const top = { url: admin, async executeJavaScript(source, gesture) {
    assert.equal(gesture, false);
    const evidence = source.includes('({"scope":"settings"') ? { title: "Löwe", slug: path.slice(1), displayedEnabled: true,
      modalId: "m12345678-1234-1234-1234-1234567890ab", previewSource: frameUrl }
      : { iframeCount: 1, iframeSource: frameUrl, modalOpen: state.modal };
    return { epoch: 100, evidence };
  } };
  const frame = { url: frameUrl, parent: top, async executeJavaScript(source, gesture) {
    if (gesture) {
      const start = source.indexOf("})({") + 3, end = source.lastIndexOf("}, function squarespaceExistingTextBindingDom") + 1;
      const payload = JSON.parse(source.slice(start, end));
      writes.push(payload);
      const index = ids.indexOf(payload.blockId);
      assert.ok(index >= 0);
      assert.deepEqual(payload.input.blockIds, ids);
      assert.equal(payload.frameEpoch, 180);
      assert.equal(payload.evidence.rows[index].html, readBlock(index));
      if (state.apply) {
        let html = payload.html;
        if (payload.rubricRange) {
          const { from, to } = payload.rubricRange;
          html = renderRichText(blocks[index].slice(0, from)) + html + renderRichText(blocks[index].slice(to));
        }
        const [pasted] = observeWebsitePublicTextBlocks(`<main>${wrapBlock(payload.blockId, html)}</main>`);
        assert.equal(pasted?.observedMarkupSupported, true);
        blocks[index] = pasted.blocks;
        if (state.degradeRetainedMarkup) state.removeFormatting = true;
      }
      if (state.degradeOther) blocks[1 - index][1].text += "!";
      return state.report;
    }
    const selected = source.includes('"blockIds":');
    const evidence = { collectionId, frameUrl, ...(selected && { rows: blocks.map((body, index) => ({ id: ids[index],
      source: state.activeBlock === ids[index] ? "editor" : "rendered", html: readBlock(index) })) }) };
    return { epoch: 180, evidence };
  } };
  top.framesInSubtree = [top, frame];
  const contents = { mainFrame: top, getURL: () => admin };
  async function prepare() {
    const pageStatus = await confirmSquarespaceExistingTextPageStatus(contents, { plan }); state.modal = false;
    return (options = {}) => replaceSquarespaceExistingTextBlock(contents, { plan, pageStatus, blockId: ids[0],
      assertWritable: async data => { hooks.push({ name: "authority", count: writes.length, data }); return true; },
      markWriteStarted: async data => { hooks.push({ name: "attempted", count: writes.length, data }); return true; }, ...options });
  }
  return { plan, blocks, writes, hooks, state, prepare };
}

test("selects the whole bound editor and dispatches an HTML/plain paste only to that node", () => {
  const f = domDispatch();
  assert.equal(f.dispatched, true); assert.equal(f.events.length, 1);
  const [event] = f.events;
  assert.equal(event.type, "paste");
  assert.equal(event.details.composed, false);
  assert.deepEqual([...event.details.clipboardData.contents], [["text/html", f.payload.html], ["text/plain", f.payload.plain]]);
  assert.equal(f.selection.getRangeAt(0).startContainer, f.editor);
  assert.equal(f.selection.getRangeAt(0).endContainer, f.editor);
});

test("the synchronous check refuses any focus, selection, document or text drift before the event", () => {
  for (const scenario of ["changeOnFocus", "changeOnSelect", "finalSelection", "selectOther", "changeWhileCreatingEvent", "wrongEpoch", "expectedContent"]) {
    const f = domDispatch({ [scenario]: true });
    assert.equal(f.dispatched, false, scenario);
    assert.equal(f.events.length, 0, scenario);
  }
});

test("the DOM selection covers only the rubric body between unaffected siblings", () => {
  const childNodes = ["H4", "P", "H4", "\n", "P", "\n", "UL", "\n", "H4", "P"].map(value => value === "\n"
    ? { nodeType: 3, nodeValue: value } : { nodeType: 1, tagName: value });
  const rubricRange = { from: 3, to: 5, count: 7, kind: "replace" };
  const f = domDispatch({ rubricRange, childNodes });
  assert.equal(f.dispatched, true);
  assert.equal(f.events.length, 1);
  const selected = f.selection.getRangeAt(0);
  assert.equal(selected.startContainer, f.editor);
  assert.equal(selected.startOffset, 4);
  assert.equal(selected.endContainer, f.editor);
  assert.equal(selected.endOffset, 7);
  const crossedBoundary = domDispatch({ rubricRange: { ...rubricRange, to: 7 }, childNodes });
  assert.equal(crossedBoundary.events.length, 0);
  assert.equal(crossedBoundary.dispatched, false);
});

test("structural cuts select exactly the first, middle or final rubric and wait for the real selection event", async () => {
  const childNodes = ["H4", "P", "\n", "H4", "\n", "P", "UL", "\n", "H4", "P", "\n"].map(value => value === "\n"
    ? { nodeType: 3, nodeValue: value } : { nodeType: 1, tagName: value });
  for (const [from, to, startOffset, endOffset] of [[0, 2, 0, 2], [2, 5, 3, 7], [5, 7, 8, 10]]) {
    const f = domDispatch({ rubricRange: { from, to, count: 7, kind: "remove" }, childNodes });
    assert.equal(f.events.length, 0);
    const selected = f.selection.getRangeAt(0);
    assert.equal(selected.startOffset, startOffset);
    assert.equal(selected.endOffset, endOffset);
    f.flush(); assert.equal(await f.dispatched, true);
    assert.deepEqual(f.events.map(event => event.type), ["cut"]);
    assert.equal(f.events[0].details.clipboardData.contents.size, 0);
    assert.equal(f.events[0].details.composed, false);
    assert.equal(f.listening(), false);
  }
  for (const [from, to] of [[0, 7], [2, 7], [3, 5]]) {
    const f = domDispatch({ rubricRange: { from, to, count: 7, kind: "remove" }, childNodes });
    assert.equal(await f.dispatched, false);
    assert.equal(f.events.length, 0);
  }
});

test("restoring a rubric inserts at an exact collapsed boundary and refuses stale or unconfirmed selection", async () => {
  const childNodes = ["H4", "P", "\n", "H4", "P", "\n"].map(value => value === "\n"
    ? { nodeType: 3, nodeValue: value } : { nodeType: 1, tagName: value });
  for (const [from, offset] of [[0, 0], [2, 3], [4, 5]]) {
    const f = domDispatch({ rubricRange: { from, to: from, count: 4, kind: "insert" }, childNodes });
    assert.equal(f.events.length, 0);
    assert.equal(f.selection.getRangeAt(0).startOffset, offset);
    assert.equal(f.selection.getRangeAt(0).endOffset, offset);
    f.flush(); assert.equal(await f.dispatched, true);
    assert.deepEqual(f.events.map(event => event.type), ["paste"]);
    assert.match(f.events[0].details.clipboardData.contents.get("text/html"), /<h4>Aussehen<\/h4>/);
  }
  const rubricRange = { from: 2, to: 2, count: 4, kind: "insert" };
  for (const options of [{ selectionEvent: "missing" }, { selectionEvent: "synthetic" }, { changeAfterSelection: true },
    { changeFrameAfterSelection: true }, { finalSelection: true }]) {
    const f = domDispatch({ rubricRange, childNodes, ...options });
    f.flush(); assert.equal(await f.dispatched, false);
    assert.equal(f.events.length, 0);
    assert.equal(f.listening(), false);
  }
  const insideAnotherRubric = domDispatch({ rubricRange: { ...rubricRange, from: 3, to: 3 }, childNodes });
  assert.equal(await insideAnotherRubric.dispatched, false);
});

test("native writer binds authorization, journals before input, escapes text and handles mixed progress", async () => {
  const f = driverFixture(), write = await f.prepare();
  const expected = { pageId: collectionId, path, blockId: ids[0], blocks: f.plan.operations[0].after };
  assert.deepEqual(await write(), expected);
  assert.deepEqual(f.hooks.map(row => [row.name, row.count]), [["authority", 0], ["attempted", 0], ["authority", 0]]);
  assert.deepEqual(f.hooks[0].data, { pageId: collectionId, path, blockId: ids[0], planFingerprint: f.plan.planFingerprint });
  assert.match(f.writes[0].html, /&lt;i&gt;Zeichen&lt;\/i&gt;/);
  assert.doesNotMatch(f.writes[0].html, /<i>/);
  f.state.activeBlock = ids[1];
  await assert.rejects(write({ blockId: ids[1] }), changed);
  assert.deepEqual(await write({ blockId: ids[1], completedBlockIds: [ids[0]] }), { ...expected, blockId: ids[1], blocks: f.plan.operations[1].after });
  assert.equal(f.writes.length, 2);
});

test("native writer pastes only the rubric body and verifies the complete shared text block", async () => {
  const f = driverFixture({ sharedTextBlock: true }), write = await f.prepare();
  const [operation] = f.plan.operations;
  assert.deepEqual(await write(), { pageId: collectionId, path, blockId: ids[0], blocks: operation.after });
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.writes[0].rubricRange, { from: 3, to: 4, count: 6, kind: "replace" });
  assert.equal(f.writes[0].html, "<p>Neuer Text 0 mit &lt;i&gt;Zeichen&lt;/i&gt;</p>");
  assert.equal(f.writes[0].plain, "Neuer Text 0 mit <i>Zeichen</i>");
  assert.deepEqual(f.hooks.map(row => [row.name, row.count]), [["authority", 0], ["attempted", 0], ["authority", 0]]);
});

test("native writer binds structural cut and inverse paste while preserving the sole remaining rubric", async () => {
  for (const structuralKind of ["remove", "insert"]) {
    const f = driverFixture({ sharedTextBlock: true, structuralKind }), write = await f.prepare();
    const [operation] = f.plan.operations;
    assert.deepEqual(await write(), { pageId: collectionId, path, blockId: ids[0], blocks: operation.after });
    const [request] = f.writes;
    assert.deepEqual(request.rubricRange, { from: 2, to: structuralKind === "remove" ? 4 : 2, count: operation.before.length, kind: structuralKind });
    assert.equal(request.html, structuralKind === "remove" ? "" : "<h4>Aussehen</h4>\n<p>Alter Text 0</p>");
    assert.deepEqual(f.hooks.map(row => [row.name, row.count]), [["authority", 0], ["attempted", 0], ["authority", 0]]);
  }
});

test("native writer requires unchanged markup around the rubric immediately before and after the paste", async () => {
  const before = driverFixture({ sharedTextBlock: true }), writeBefore = await before.prepare();
  await assert.rejects(writeBefore({ markWriteStarted: async () => { before.state.removeFormatting = true; return true; } }), changed);
  assert.equal(before.writes.length, 0);

  const after = driverFixture({ sharedTextBlock: true }), writeAfter = await after.prepare();
  after.state.degradeRetainedMarkup = true;
  await assert.rejects(writeAfter(), unconfirmed);
  assert.equal(after.writes.length, 1);
  assert.deepEqual(after.blocks[0], after.plan.operations[0].after);
});

test("native writer refuses collateral changes in a shared text block before starting the write", async () => {
  const f = driverFixture({ sharedTextBlock: true, changeNeighbor: true }), write = await f.prepare();
  await assert.rejects(write(), changed);
  assert.deepEqual(f.hooks, []);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.blocks[0], f.plan.operations[0].before);
});

test("missing active editor, unconfirmed authority, stale content and refused journal stay before writing", async () => {
  for (const choose of [f => { f.state.activeBlock = ids[1]; }, () => ({ assertWritable: async () => false }),
    () => ({ markWriteStarted: async () => false }),
    f => ({ markWriteStarted: async () => { f.blocks[0][1].text += "!"; return true; } })]) {
    const f = driverFixture(), write = await f.prepare();
    await assert.rejects(write(choose(f)), changed);
    assert.equal(f.writes.length, 0);
  }
});

test("after an attempted write missing readback, collateral changes and ambiguous dispatch stay unconfirmed", async () => {
  for (const state of [{ apply: false }, { degradeOther: true }, { report: null }]) {
    const f = driverFixture(), write = await f.prepare(); Object.assign(f.state, state);
    await assert.rejects(write(), unconfirmed);
    assert.equal(f.writes.length, 1);
  }
});
