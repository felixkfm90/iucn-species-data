import { isDeepStrictEqual } from "node:util";
import { clone, fingerprint } from "../page-authoring/contract.mjs";
import { websiteRubricEdit, websiteRubricEditOutsideMarkup } from "../page-authoring/website-text-rubric-span.mjs";

const PUBLIC = "https://www.fnwildlifetravel.de";
const COLLECTION_ID = /^[a-f0-9]{24}$/u;
const BLOCK_ID = /^block-(?:[a-f0-9]{20}|[a-f0-9]{24}|yui_3_17_2_1_[0-9]{13}_[0-9]{1,12})$/u;
const HASH = /^[a-f0-9]{64}$/u;
const SPECIES_PATH = /^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/u;

function error(code, message, stage, cause) {
  return Object.assign(new Error(message, { cause }), { code, statusCode: 409, stage });
}
const denied = stage => error("SQUARESPACE_EXISTING_TEXT_NOT_AUTHORIZED", "Der freigegebene Textauftrag ist nicht mehr aktuell.", stage);
const changed = (stage, cause) => error("SQUARESPACE_EXISTING_TEXT_TARGET_CHANGED",
  "Alttext, Seite oder Seitenbearbeitung stimmt nicht eindeutig mit dem Textauftrag überein.", stage, cause);
const uncertain = (stage, cause) => error("SQUARESPACE_EXISTING_TEXT_SAVE_UNCONFIRMED",
  "Der aktuelle Speichervorgang ist unklar. Bitte zuerst die Seite und den Editor getrennt wieder einlesen.", stage, cause);

function bindPlan(raw) {
  let plan, url;
  try { plan = clone(raw); url = new URL(plan.target.url); }
  catch (cause) { throw changed("bind-plan", cause); }
  const { schemaVersion, target, operations, planFingerprint } = plan;
  if (schemaVersion !== 1 || plan.applicable !== true || url.origin !== PUBLIC || url.href !== target.url || url.username || url.password
      || url.search || url.hash || !SPECIES_PATH.test(url.pathname) || typeof target.collectionId !== "string" || !COLLECTION_ID.test(target.collectionId)
      || typeof target.fingerprint !== "string" || !HASH.test(target.fingerprint) || !Array.isArray(operations) || operations.length < 1 || operations.length > 10
      || operations.some(item => typeof item?.blockId !== "string" || !BLOCK_ID.test(item.blockId) || typeof item.markupFingerprint !== "string"
        || !HASH.test(item.markupFingerprint) || !Array.isArray(item.before) || !item.before.length || !Array.isArray(item.after) || !item.after.length)
      || new Set(operations.map(item => item.blockId)).size !== operations.length
      || planFingerprint !== fingerprint({ schemaVersion, target, operations })) throw changed("bind-plan");
  const edits = operations.map(operation => websiteRubricEdit(operation.before, operation.after, operation.rubricId));
  if (edits.some(edit => !edit)) throw changed("bind-plan");
  const scope = Object.freeze({ pageId: target.collectionId, path: url.pathname, planFingerprint,
    blockIds: Object.freeze(operations.map(item => item.blockId)) });
  return { plan, scope, edits };
}

export function createSquarespaceExistingTextDriver({ openVerifiedPreview, openEditor, isBoundEditor, activateBlock,
  readBinding, replaceBlock, dispatchSave, exitEditor }) {
  const activeJobs = new WeakSet();
  const begin = webContents => {
    if (!webContents || typeof webContents !== "object" || activeJobs.has(webContents)) {
      throw error("SQUARESPACE_BUSY", "Die Squarespace-Seitenbearbeitung wird gerade verwendet.", "bind-session");
    }
    activeJobs.add(webContents);
  };

  async function verify(webContents, { plan, scope, pageStatus, phase, completedBlockIds = [], signal, stage }) {
    signal?.throwIfAborted();
    const result = await readBinding(webContents, { plan, pageStatus, phase, completedBlockIds, signal });
    const completed = new Set(completedBlockIds);
    if (result?.collectionId !== scope.pageId || result?.path !== scope.path || result?.phase !== phase
        || result?.planFingerprint !== scope.planFingerprint || !isDeepStrictEqual(result.blockIds, scope.blockIds)
        || !Array.isArray(result.blocks) || result.blocks.length !== plan.operations.length
        || plan.operations.some((operation, index) => result.blocks[index]?.blockId !== operation.blockId ||
          !isDeepStrictEqual(result.blocks[index]?.blocks, operation[completed.has(operation.blockId) ? "after" : phase]))) throw changed(stage);
    signal?.throwIfAborted();
    return result;
  }

  async function recheck(webContents, context, { phase, fresh }) {
    const { plan, scope, pageTitle, signal } = context;
    const preview = await openVerifiedPreview(webContents, { plan, scope, pageTitle, signal, fresh });
    if (!preview?.pageStatus) throw changed("verify-page-settings");
    const settings = { pageStatus: preview.pageStatus, phase };
    const binding = await verify(webContents, { ...context, ...settings, stage: "verify-public-text" });
    if (binding.blocks.some(block => block.source !== "rendered")) throw changed("verify-public-text");
    return { ...settings, pageTitle: preview.pageTitle ?? pageTitle, binding };
  }

  async function updateExistingText(webContents, supplied, { pageTitle, signal, beforeWrite, beforeSave, assertWritable: assertPlanWritable } = {}) {
    const { plan, scope, edits } = bindPlan(supplied);
    if (typeof beforeWrite !== "function" || typeof beforeSave !== "function"
        || assertPlanWritable !== undefined && typeof assertPlanWritable !== "function") throw denied("bind-authority");
    begin(webContents);
    let stage = "verify-existing-preview", writeStarted = false, saveDispatched = false;
    const context = { plan, scope, pageTitle, signal };
    const completedBlockIds = [];
    try {
      const preview = await recheck(webContents, context, { phase: "before", fresh: false });
      const markup = new Map();
      for (const [index, edit] of edits.entries()) {
        if (!edit.grouped) continue;
        const row = preview.binding.blocks[index];
        const rendered = websiteRubricEditOutsideMarkup(row.blocks, edit, "before", row.elementFingerprints);
        if (!Array.isArray(rendered)) throw changed(stage);
        markup.set(row.blockId, { edit, rendered });
      }
      function verifyMarkup(observation, activatedBlockId) {
        for (const row of observation.blocks) {
          const retained = markup.get(row.blockId);
          if (!retained) continue;
          const phase = observation.phase === "after" || completedBlockIds.includes(row.blockId) ? "after" : "before";
          const actual = websiteRubricEditOutsideMarkup(row.blocks, retained.edit, phase, row.elementFingerprints);
          if (!Array.isArray(actual)) throw changed(stage);
          if (row.source === "editor" && row.blockId === activatedBlockId && !retained.editor) retained.editor = actual;
          const expected = row.source === "editor" ? retained.editor : row.source === "rendered" ? retained.rendered : null;
          if (!isDeepStrictEqual(actual, expected)) throw changed(stage);
        }
      }
      stage = "open-existing-editor";
      await openEditor(webContents, { ...context, pageTitle: preview.pageTitle });
      const assertEditor = saveDisabled => isBoundEditor(webContents, { scope, pageUrl: plan.target.url, saveDisabled, signal });
      if (await assertEditor(true) !== true) throw changed(stage);
      const binding = async (phase = "before", activatedBlockId) => {
        const observation = await verify(webContents, { ...context, pageStatus: preview.pageStatus, phase,
          ...(phase === "before" && { completedBlockIds: [...completedBlockIds] }), stage });
        verifyMarkup(observation, activatedBlockId);
        return observation;
      };
      await binding();
      for (const operation of plan.operations) {
        stage = "activate-text-block";
        const blockId = operation.blockId, dirty = completedBlockIds.length > 0;
        const assertWritable = () => assertEditor(undefined);
        await binding();
        if (await assertEditor(!dirty) !== true || await activateBlock(webContents, { ...context, blockId, assertWritable }) !== true) throw changed(stage);
        const activated = await binding("before", blockId);
        if (activated.blocks.find(block => block.blockId === blockId)?.source !== "editor") throw changed(stage);
        stage = "replace-text-block";
        let marked = false;
        const markWriteStarted = async () => {
          if (marked) throw denied("record-block-write");
          marked = true;
          if (!writeStarted) {
            if (await beforeWrite(scope) !== true) throw denied("record-first-write");
            writeStarted = true;
          } else if (assertPlanWritable && await assertPlanWritable(scope) !== true) {
            throw denied("verify-next-block-authority");
          }
          signal?.throwIfAborted();
          return await assertWritable();
        };
        const written = await replaceBlock(webContents, { plan, blockId, pageStatus: preview.pageStatus,
          completedBlockIds: [...completedBlockIds], assertWritable, markWriteStarted, signal });
        if (!marked || !writeStarted || written?.pageId !== scope.pageId || written?.path !== scope.path || written?.blockId !== blockId
            || !isDeepStrictEqual(written.blocks, operation.after)) throw changed(stage);
        completedBlockIds.push(blockId);
        await binding();
      }
      stage = "confirm-save-authority";
      const assertAfter = async () => {
        if (await assertEditor(false) !== true) throw changed(stage);
        await binding("after");
        return true;
      };
      await assertAfter();
      if (await beforeSave(scope) !== true) throw denied(stage);
      stage = "dispatch-save";
      if (await dispatchSave(webContents, { ...context, assertAfter, markSaveDispatched: () => { saveDispatched = true; } }) !== true
          || !saveDispatched) throw changed(stage);
      stage = "exit-saved-editor";
      await exitEditor(webContents, context);
      stage = "reopen-saved-page";
      const reopened = await recheck(webContents, { ...context, pageTitle: preview.pageTitle }, { phase: "after", fresh: true });
      verifyMarkup(reopened.binding);
      return { ...scope, phase: "after", saved: true, reopened: true };
    } catch (cause) {
      if (saveDispatched) throw uncertain(stage, cause);
      signal?.throwIfAborted();
      if (cause?.code === "SQUARESPACE_EXISTING_TEXT_NOT_AUTHORIZED") throw cause;
      throw changed(stage, cause);
    } finally { activeJobs.delete(webContents); }
  }

  async function recheckExistingText(webContents, supplied, { pageTitle, signal, phase = "after" } = {}) {
    const { plan, scope } = bindPlan(supplied);
    if (phase !== "before" && phase !== "after") throw changed("bind-recheck-phase");
    begin(webContents);
    try {
      await recheck(webContents, { plan, scope, pageTitle, signal }, { phase, fresh: true });
      return { ...scope, phase, saved: true, reopened: true };
    } catch (cause) { signal?.throwIfAborted(); throw changed("reopen-existing-page", cause); }
    finally { activeJobs.delete(webContents); }
  }

  return Object.freeze({ updateExistingText, recheckExistingText });
}
