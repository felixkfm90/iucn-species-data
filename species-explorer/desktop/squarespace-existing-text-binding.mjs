import { isDeepStrictEqual } from "node:util";
import { fingerprint } from "../page-authoring/contract.mjs";
import { observeWebsitePublicTextBlocks } from "../website-alt-parser.mjs";
import { squarespacePageObservationDom } from "./squarespace-page-observation.mjs";

const ADMIN = "https://vanilla-gerbil-jwnp.squarespace.com";
const PUBLIC = "https://www.fnwildlifetravel.de";
const SITE_ORIGINS = new Set([ADMIN, PUBLIC, "https://fnwildlifetravel.de"]);
const TARGET_PATH = /^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const COLLECTION = /^[a-f0-9]{24}$/u;
const BLOCK = /^block-(?:[a-f0-9]{20}|[a-f0-9]{24}|yui_3_17_2_1_[0-9]{13}_[0-9]{1,12})$/u;
const HASH = /^[a-f0-9]{64}$/u;
const statusProofs = new WeakMap();
const nativeReads = new WeakMap();
const PROOF_LIFETIME_MS = 60_000;
const DOM_TIMEOUT_MS = 5_000;

const changed = () => Object.assign(new Error("Seite, Freigabestatus oder ausgewählte Textblöcke stimmen im Squarespace-Editor nicht eindeutig mit der Prüfung überein."),
  { code: "SQUARESPACE_EXISTING_TEXT_TARGET_CHANGED", statusCode: 409 });

function address(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const url = new URL(value);
    return SITE_ORIGINS.has(url.origin) && !url.username && !url.password && !url.hash && value === url.href ? url : null;
  } catch { return null; }
}

function planTarget(plan) {
  const target = plan?.target, url = address(target?.url), operations = plan?.operations;
  if (plan?.schemaVersion !== 1 || plan.applicable !== true || url?.origin !== PUBLIC || url.search || !TARGET_PATH.test(url.pathname)
      || !COLLECTION.test(target.collectionId || "") || !HASH.test(target.fingerprint || "") || !HASH.test(plan.planFingerprint || "")
      || !Array.isArray(operations) || !operations.length || operations.length > 20
      || operations.some(operation => !BLOCK.test(operation?.blockId || "") || !HASH.test(operation.markupFingerprint || "")
        || !Array.isArray(operation.before) || !operation.before.length || !Array.isArray(operation.after) || !operation.after.length)
      || new Set(operations.map(operation => operation.blockId)).size !== operations.length
      || fingerprint({ schemaVersion: 1, target, operations }) !== plan.planFingerprint) throw changed();
  return { path: url.pathname, collectionId: target.collectionId, planFingerprint: plan.planFingerprint, blockIds: operations.map(operation => operation.blockId) };
}

function checkPhase(target, phase, completedBlockIds) {
  if (!["before", "after"].includes(phase) || !Array.isArray(completedBlockIds)
      || phase === "after" && completedBlockIds.length || completedBlockIds.length > target.blockIds.length
      || completedBlockIds.some(id => !target.blockIds.includes(id)) || new Set(completedBlockIds).size !== completedBlockIds.length) throw changed();
}

/** Compare trusted native observations. Unrelated modules may keep a page observation partial. */
export function qualifySquarespaceExistingTextBinding(plan, evidence, { phase = "before", completedBlockIds = [] } = {}) {
  const target = planTarget(plan), textBlocks = evidence?.textBlocks;
  checkPhase(target, phase, completedBlockIds);
  if (evidence?.modalOpen !== false || evidence.page?.id !== target.collectionId
      || evidence.page.path !== target.path || evidence.page.enabled !== true || evidence.pageSettings?.status !== "preview-path-matched"
      || evidence.pageSettings.path !== target.path || evidence.pageSettings.displayedEnabled !== true
      || !Array.isArray(textBlocks) || textBlocks.length !== target.blockIds.length
      || new Set(textBlocks.map(block => block?.cmsBlockId)).size !== textBlocks.length) throw changed();
  const byId = new Map(textBlocks.map(block => [block?.cmsBlockId, block]));
  const blocks = plan.operations.map(operation => {
    const block = byId.get(operation.blockId);
    if (block?.observedMarkupSupported !== true || !["editor", "rendered"].includes(block.source)
        || !isDeepStrictEqual(block.blocks, operation[completedBlockIds.includes(operation.blockId) ? "after" : phase])) throw changed();
    return { blockId: operation.blockId, source: block.source, blocks: structuredClone(block.blocks),
      ...(block.elementFingerprints && { elementFingerprints: [...block.elementFingerprints] }) };
  });
  return { ...target, phase, blocks };
}

/** Serialized into the exact preview frame. Reads rendered evidence without focus, navigation or input. */
export function squarespaceExistingTextBindingDom({ frameUrl, collectionId, blockIds }, observeEditor) {
  if (document.URL !== frameUrl || document.body?.id !== `collection-${collectionId}` || document.readyState === "loading") return null;
  if (blockIds === undefined) return { frameUrl, collectionId };
  const visible = node => {
    if (!node?.getClientRects().length) return false;
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (parent.hidden || parent.inert || parent.getAttribute("inert") !== null || parent.getAttribute("aria-hidden") === "true"
          || parent.getAttribute("aria-disabled") === "true" || style.display === "none" || ["hidden", "collapse"].includes(style.visibility)
          || Number(style.opacity) === 0 || style.contentVisibility === "hidden") return false;
    }
    return true;
  };
  const match = (node, className) => node.tagName === "DIV" && (node.getAttribute("class") || "").split(/\s+/u).includes(className);
  const children = node => [...node.childNodes].filter(child => child.nodeType !== 3 || /[^\t\n\r ]/u.test(child.nodeValue));
  const mains = [...document.querySelectorAll("main")], articles = mains[0]?.querySelectorAll("article");
  if (mains.length !== 1 || articles?.length !== 1 || !visible(articles[0])
      || [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],[aria-modal="true"]')].some(visible)) return null;
  const [article] = articles, rows = [];
  let totalLength = 0;
  for (const id of blockIds) {
    // Count all occurrences, including offscreen elements, before qualifying this native block.
    if (!/^block-(?:[a-f0-9]{20}|[a-f0-9]{24}|yui_3_17_2_1_[0-9]{13}_[0-9]{1,12})$/u.test(id)) return null;
    const nodes = document.querySelectorAll(`[id="${id}"]`), [block] = nodes;
    if (nodes.length !== 1 || !article.contains(block) || !visible(block) || !match(block, "sqs-block-html")
        || block.getAttribute("data-sqsp-block") !== "text" || block.getAttribute("data-definition-name") !== "website.components.html"
        || ![null, "1337"].includes(block.getAttribute("data-block-type")) || block.querySelector('[id^="block-"]')
        || block.parentElement.closest('[id^="block-"],header,footer,nav,template')) return null;
    const editors = [...block.querySelectorAll('[contenteditable="true"]')];
    let source = "rendered", html = block.outerHTML;
    if (editors.length) {
      const [editor] = editors, cell = block.closest('[role="gridcell"]');
      if (editors.length !== 1 || editor.getAttribute("role") !== "textbox" || editor.getAttribute("aria-readonly") === "true" || !editor.isContentEditable
          || !visible(editor) || !match(editor, "ProseMirror") || !match(editor, "tiptap") || !editor.closest('[data-test="rte-input"]')
          || !cell || cell.getAttribute("data-block-id") !== id.slice(6)
          || document.querySelectorAll(`[role="gridcell"][data-block-id="${id.slice(6)}"]`).length !== 1) return null;
      let content = block;
      for (const className of ["sqs-block-content", "sqs-text-block-container", "sqs-html-content"]) {
        const [child, ...siblings] = children(content);
        if (!child || !match(child, className) || siblings.length || !visible(child)) return null;
        content = child;
      }
      // Refuse a second body whose text, links or media would not be covered by this editor.
      let nested = editor;
      while (nested !== content && nested.parentElement && children(nested.parentElement).every(child => child === nested)) nested = nested.parentElement;
      if (nested !== content) return null;
      source = "editor";
      html = `<div id="${id}" class="sqs-block-html" data-sqsp-block="text" data-definition-name="website.components.html">`
        + `<div class="sqs-block-content"><div class="sqs-text-block-container"><div class="sqs-html-content" data-sqsp-text-block-content>`
        + editor.innerHTML + "</div></div></div></div>";
      observeEditor?.(id, editor, cell);
    }
    if (typeof html !== "string" || (totalLength += html.length) > 1_000_000) return null;
    if ([...block.querySelectorAll("h1,h2,h3,h4,h5,h6,p,ol,ul,li,br")].some(node => !visible(node))) return null;
    rows.push({ id, source, html });
  }
  return { frameUrl, collectionId, rows };
}

function directFrame(top, url) {
  const matches = (top.framesInSubtree || []).filter(frame => frame.parent === top && !frame.detached && !frame.isDestroyed?.() && frame.url === url);
  return matches.length === 1 ? matches[0] : null;
}

function observe(webContents, signal, knownEpochs) {
  const top = webContents?.mainFrame, adminUrl = webContents?.getURL(), admin = address(adminUrl);
  if (!top || webContents.isDestroyed?.() || admin?.origin !== ADMIN || admin.pathname !== "/config/pages") throw changed();
  const current = () => !webContents.isDestroyed?.() && webContents.mainFrame === top && webContents.getURL() === adminUrl;
  const deadline = performance.now() + DOM_TIMEOUT_MS;
  const epochs = new Map(knownEpochs);
  async function read(frame, observer, payload) {
    signal?.throwIfAborted();
    if (!current() || performance.now() >= deadline) throw changed();
    let timer, abort;
    try {
      const source = `({ epoch: performance.timeOrigin, evidence: (${observer.toString()})(${JSON.stringify(payload)}) })`;
      const value = await Promise.race([frame.executeJavaScript(source, false),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(changed()), Math.max(1, Math.ceil(deadline - performance.now())));
          abort = () => reject(signal.reason);
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
        })]);
      signal?.throwIfAborted();
      if (!current() || !Number.isFinite(value?.epoch) || value.epoch <= 0 || epochs.has(frame) && epochs.get(frame) !== value.epoch) throw changed();
      epochs.set(frame, value.epoch);
      return value.evidence;
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
  }
  return { top, adminUrl, epochs, read };
}

/** Capture the actual saved enabled switch while the bound page settings are open. */
export async function confirmSquarespaceExistingTextPageStatus(webContents, { plan, signal }) {
  const target = planTarget(plan), { top, adminUrl, epochs, read } = observe(webContents, signal);
  const settingsRequest = { scope: "settings", requirePreviewBinding: true };
  const settings = await read(top, squarespacePageObservationDom, settingsRequest);
  if (settings?.displayedEnabled !== true || `/${settings.slug}` !== target.path || address(settings.previewSource)?.pathname !== target.path) throw changed();
  const frameUrl = settings.previewSource, frame = directFrame(top, frameUrl);
  if (!frame) throw changed();
  const identity = { frameUrl, collectionId: target.collectionId };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!isDeepStrictEqual(await read(frame, squarespaceExistingTextBindingDom, identity), identity)
        || !isDeepStrictEqual(await read(top, squarespacePageObservationDom, settingsRequest), settings)
        || directFrame(top, frameUrl) !== frame) throw changed();
  }
  if (!isDeepStrictEqual(planTarget(plan), target)) throw changed();
  const proof = Object.freeze({});
  statusProofs.set(proof, { webContents, top, adminUrl, epochs, frame, frameUrl, target, expires: performance.now() + PROOF_LIFETIME_MS });
  return proof;
}

/** Use only the in-memory settings proof and observe identical text twice on the same bound frame. */
export async function readSquarespaceExistingTextBinding(webContents, { plan, pageStatus, phase = "before", completedBlockIds = [], signal }) {
  const target = planTarget(plan), status = statusProofs.get(pageStatus), { top, adminUrl, read } = observe(webContents, signal, status?.epochs);
  checkPhase(target, phase, completedBlockIds);
  completedBlockIds = [...completedBlockIds];
  const bound = () => status && status.webContents === webContents && status.top === top && status.adminUrl === adminUrl
    && status.expires > performance.now() && isDeepStrictEqual(status.target, target) && directFrame(top, status.frameUrl) === status.frame;
  if (!bound()) throw changed();
  const request = { frameUrl: status.frameUrl, collectionId: target.collectionId, blockIds: target.blockIds };
  let evidence;
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await read(top, squarespacePageObservationDom, { scope: "top" });
    if (current?.modalOpen !== false || current.iframeCount !== 1 || current.iframeSource !== status.frameUrl || !bound()) throw changed();
    const row = await read(status.frame, squarespaceExistingTextBindingDom, request);
    if (row?.frameUrl !== status.frameUrl || row.collectionId !== target.collectionId || !Array.isArray(row.rows)
        || (evidence && !isDeepStrictEqual(row, evidence)) || !bound()) throw changed();
    evidence = row;
  }
  const last = await read(top, squarespacePageObservationDom, { scope: "top" });
  if (last?.modalOpen !== false || last.iframeCount !== 1 || last.iframeSource !== status.frameUrl || !bound()
      || !isDeepStrictEqual(planTarget(plan), target)) throw changed();
  const textBlocks = evidence.rows.map(({ id, source, html }) => {
    let observed;
    try { [observed] = observeWebsitePublicTextBlocks(`<main>${html}</main>`); } catch { throw changed(); }
    if (observed?.blockId !== id) throw changed();
    return { ...observed, cmsBlockId: id, source };
  });
  const observation = qualifySquarespaceExistingTextBinding(plan, { page: { id: target.collectionId, path: target.path, enabled: true },
    pageSettings: { status: "preview-path-matched", path: target.path, displayedEnabled: true }, modalOpen: false, textBlocks }, { phase, completedBlockIds });
  nativeReads.set(observation, { status, phase, completedBlockIds, input: request, evidence, expires: performance.now() + DOM_TIMEOUT_MS });
  return observation;
}

/** Main-process only. Retrieve the binding for an exact, freshly observed, still-open editor. */
export function getSquarespaceExistingTextDispatchBinding(webContents, { plan, pageStatus, observation, blockId }) {
  const status = statusProofs.get(pageStatus), proof = nativeReads.get(observation), target = planTarget(plan);
  const row = proof?.evidence.rows.find(row => row.id === blockId);
  if (!status || proof?.status !== status || proof.phase !== "before" || proof.completedBlockIds.includes(blockId) || row?.source !== "editor"
      || status.webContents !== webContents || webContents.isDestroyed?.() || status.top !== webContents.mainFrame || status.adminUrl !== webContents.getURL()
      || status.expires <= performance.now() || proof.expires <= performance.now() || !isDeepStrictEqual(status.target, target)
      || directFrame(status.top, status.frameUrl) !== status.frame) throw changed();
  return { frame: status.frame, frameEpoch: status.epochs.get(status.frame), input: structuredClone(proof.input), evidence: structuredClone(proof.evidence) };
}
