import { isDeepStrictEqual } from "node:util";
import { renderRichText } from "../page-authoring/compose.mjs";
import { websiteRubricEdit, websiteRubricEditOutsideMarkup } from "../page-authoring/website-text-rubric-span.mjs";
import { observeWebsitePublicTextBlocks } from "../website-alt-parser.mjs";
import { getSquarespaceExistingTextDispatchBinding, readSquarespaceExistingTextBinding, squarespaceExistingTextBindingDom } from "./squarespace-existing-text-binding.mjs";

const active = new WeakSet();
const fail = (code, message) => Object.assign(new Error(message), { code, statusCode: 409 });
const changed = () => fail("SQUARESPACE_EXISTING_TEXT_TARGET_CHANGED", "Der ausgewählte Squarespace-Textblock stimmt nicht mehr eindeutig mit der Freigabe überein.");
const unconfirmed = () => fail("SQUARESPACE_EXISTING_TEXT_WRITE_UNCONFIRMED", "Squarespace hat den neuen Textinhalt im Editor nicht eindeutig bestätigt. Bitte prüfe die offene Seite.");

function clipboardContent(operation, edit) {
  const { start, end } = edit.beforeRange;
  const rubricRange = edit.grouped ? { from: start, to: end, count: operation.before.length, kind: edit.kind } : null;
  if (edit.kind === "remove") return { html: "", plain: "", rubricRange };
  const blocks = operation.after.slice(edit.afterRange.start, edit.afterRange.end);
  const html = renderRichText(blocks);
  if (html.length > 800_000) throw changed();
  const [safetyRead] = observeWebsitePublicTextBlocks(`<main><div id="block-00000000000000000000" class="sqs-block-html" data-sqsp-block="text" data-definition-name="website.components.html">`
    + `<div class="sqs-block-content"><div class="sqs-text-block-container"><div class="sqs-html-content" data-sqsp-text-block-content>${html}</div></div></div></div></main>`);
  // Validate the exact semantics that the independent editor readback will require after the paste.
  if (safetyRead?.observedMarkupSupported !== true || !isDeepStrictEqual(safetyRead.blocks, blocks)) throw changed();
  return { html, plain: blocks.map(block => block.text ?? block.items.join("\n")).join("\n"), rubricRange };
}

/** Dispatches in the bound preview document after the last same-node/content check. */
export function replaceSquarespaceExistingTextDom({ frameEpoch, input, evidence, blockId, html, plain, rubricRange }, inspect) {
  const snapshot = JSON.stringify(evidence);
  function matchingEditor() {
    if (performance.timeOrigin !== frameEpoch) return null;
    let editor, cell;
    const observed = inspect(input, (id, node, selectedCell) => {
      if (id === blockId) { editor = node; cell = selectedCell; }
    });
    const selected = document.querySelectorAll('[role="gridcell"][aria-selected="true"]');
    return editor?.isConnected && selected.length === 1 && selected[0] === cell && JSON.stringify(observed) === snapshot ? editor : null;
  }
  const editor = matchingEditor();
  if (!editor) return false;
  editor.focus({ preventScroll: true });
  if (document.activeElement !== editor || matchingEditor() !== editor) return false;
  const selection = document.getSelection();
  if (!selection) return false;
  const range = document.createRange();
  let startOffset = 0, endOffset = editor.childNodes.length;
  const cut = rubricRange?.kind === "remove";
  if (rubricRange) {
    const { from, to, count, kind } = rubricRange;
    const nodes = [...editor.childNodes], elements = [];
    for (const [index, node] of nodes.entries()) {
      if (node.nodeType === 1) elements.push(index);
      else if (node.nodeType !== 3 || /[^\t\n\r ]/u.test(node.nodeValue)) return false;
    }
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to > count || !count || elements.length !== count) return false;
    const tag = index => nodes[elements[index]]?.tagName ?? "";
    const topHeading = index => /^H[1-4]$/u.test(tag(index));
    if (to < count && !topHeading(to)) return false;
    // Range offsets include whitespace nodes, while the approved rubric indexes only elements.
    if (kind === "insert") {
      if (from !== to) return false;
      startOffset = endOffset = from < count ? elements[from] : elements[count - 1] + 1;
    } else {
      if (kind !== "replace" && !cut) return false;
      const heading = cut ? from : from - 1, body = heading + 1;
      if (tag(heading) !== "H4" || to <= body || cut && (to - from === count || html !== "" || plain !== "")) return false;
      for (let index = body; index < to; index++) if (topHeading(index)) return false;
      startOffset = elements[from];
      endOffset = elements[to - 1] + 1;
    }
    range.setStart(editor, startOffset);
    range.setEnd(editor, endOffset);
  } else range.selectNodeContents(editor);
  const select = () => { selection.removeAllRanges(); selection.addRange(range); };
  const dispatch = () => {
    const clipboardData = new DataTransfer();
    if (!cut) {
      clipboardData.setData("text/html", html);
      clipboardData.setData("text/plain", plain);
    }
    const editEvent = new ClipboardEvent(cut ? "cut" : "paste", { clipboardData, bubbles: true, cancelable: true, composed: false });
    const selected = selection.rangeCount === 1 && selection.getRangeAt(0);
    if (document.activeElement !== editor || !selected || selected.startContainer !== editor || selected.startOffset !== startOffset
        || selected.endContainer !== editor || selected.endOffset !== endOffset || matchingEditor() !== editor) return false;
    editor.dispatchEvent(editEvent);
    return true;
  };
  if (!cut && rubricRange?.kind !== "insert") { select(); return dispatch(); }

  // The editor may maintain its own selection. Leave a task for its native
  // selectionchange listeners before the structural input, then verify again.
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + 750;
    let dispatchTimer;
    const cleanup = () => {
      clearTimeout(timeout);
      clearTimeout(dispatchTimer);
      document.removeEventListener("selectionchange", selectionChanged);
    };
    const timeout = setTimeout(() => { cleanup(); resolve(false); }, 750);
    function selectionChanged(event) {
      if (event.isTrusted !== true) return;
      document.removeEventListener("selectionchange", selectionChanged);
      dispatchTimer = setTimeout(() => {
        cleanup();
        try { resolve(performance.now() < deadline && dispatch()); } catch (error) { reject(error); }
      }, 0);
    }
    document.addEventListener("selectionchange", selectionChanged);
    try { select(); } catch (error) { cleanup(); reject(error); }
  });
}

/** One scoped text edit. The native caller maintains project authority and records the attempted write. */
export async function replaceSquarespaceExistingTextBlock(webContents, { plan, pageStatus, blockId, completedBlockIds = [], assertWritable, markWriteStarted, signal }) {
  if (!webContents || typeof blockId !== "string" || typeof assertWritable !== "function" || typeof markWriteStarted !== "function"
      || !Array.isArray(completedBlockIds) || completedBlockIds.includes(blockId) || active.has(webContents)) throw changed();
  const completed = [...completedBlockIds];
  const observe = () => readSquarespaceExistingTextBinding(webContents, { plan, pageStatus, completedBlockIds: completed, signal });
  const bind = observation => getSquarespaceExistingTextDispatchBinding(webContents, { plan, pageStatus, observation, blockId });
  signal?.throwIfAborted();
  active.add(webContents);
  try {
    const before = await observe();
    const initial = bind(before);
    const operation = plan.operations.find(item => item.blockId === blockId);
    const edit = operation && websiteRubricEdit(operation.before, operation.after, operation.rubricId);
    if (!edit) throw changed();
    const clipboard = clipboardContent(operation, edit);
    const outsideMarkup = (observation, phase) => {
      const row = observation.blocks.find(block => block.blockId === blockId);
      return row && websiteRubricEditOutsideMarkup(row.blocks, edit, phase, row.elementFingerprints);
    };
    const retained = outsideMarkup(before, "before");
    if (edit.grouped && !Array.isArray(retained)) throw changed();
    const request = Object.freeze({ pageId: before.collectionId, path: before.path, blockId, planFingerprint: before.planFingerprint });
    if (await assertWritable(request) !== true) throw changed();
    signal?.throwIfAborted();
    if (await markWriteStarted(request) !== true) throw changed();
    const ready = await observe();
    if (ready.planFingerprint !== before.planFingerprint || await assertWritable(request) !== true) throw changed();
    signal?.throwIfAborted();
    const { frame, ...binding } = bind(ready);
    if (edit.grouped && !isDeepStrictEqual(initial.evidence, binding.evidence)) throw changed();
    const payload = { ...binding, blockId, ...clipboard };
    const source = `(${replaceSquarespaceExistingTextDom.toString()})(${JSON.stringify(payload)}, ${squarespaceExistingTextBindingDom.toString()})`;
    let dispatched;
    try { dispatched = await frame.executeJavaScript(source, true); } catch { throw unconfirmed(); }
    if (dispatched === false) throw changed();
    if (dispatched !== true) throw unconfirmed();
    try {
      const after = await readSquarespaceExistingTextBinding(webContents, { plan, pageStatus, completedBlockIds: [...completed, blockId], signal });
      const observed = after.blocks.find(block => block.blockId === blockId);
      if (after.planFingerprint !== before.planFingerprint || observed?.source !== "editor"
          || edit.grouped && !isDeepStrictEqual(retained, outsideMarkup(after, "after"))) throw unconfirmed();
      return { pageId: after.collectionId, path: after.path, blockId, blocks: observed.blocks };
    } catch { throw unconfirmed(); }
  } finally { active.delete(webContents); }
}
