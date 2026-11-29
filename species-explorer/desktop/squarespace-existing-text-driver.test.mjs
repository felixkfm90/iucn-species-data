import test from "node:test";
import assert from "node:assert/strict";
import { fingerprint } from "../page-authoring/contract.mjs";
import { createSquarespaceExistingTextDriver } from "./squarespace-existing-text-driver.mjs";
import { createSquarespaceGalleryDriver } from "./squarespace-gallery-driver.mjs";

const path = "/wildlife/afrika/pantheraleo";
const target = { url: `https://www.fnwildlifetravel.de${path}`, collectionId: "a".repeat(24), fingerprint: "2".repeat(64) };
const operation = (id, title, blockId) => ({ rubricId: id, title, blockId, markupFingerprint: "3".repeat(64),
  before: [{ type: "heading", level: 4, text: title }, { type: "paragraph", text: `Alter Text ${title}` }],
  after: [{ type: "heading", level: 4, text: title }, { type: "paragraph", text: `Neuer Text ${title}` }] });

function fixture({ groupedAt, structuralKind } = {}) {
  const operations = [operation("appearance", "Aussehen", `block-${"b".repeat(24)}`), operation("food", "Nahrung", `block-${"c".repeat(20)}`)];
  if (groupedAt !== undefined) {
    const grouped = operations[groupedAt];
    const retained = [{ type: "heading", level: 4, text: "Besonderheiten" }, { type: "paragraph", text: "Text bleibt gleich." }];
    if (structuralKind) {
      const full = [...grouped.before, ...retained];
      grouped.before = structuralKind === "remove" ? full : retained;
      grouped.after = structuralKind === "remove" ? retained : full;
    } else {
      grouped.before.push(...retained);
      grouped.after.push({ type: "paragraph", text: "Ergänzung" }, ...retained);
    }
  }
  const payload = { schemaVersion: 1, target, operations };
  const plan = structuredClone({ ...payload, applicable: true, planFingerprint: fingerprint(payload) });
  const webContents = {}, trace = [], blockIds = operations.map(({ blockId }) => blockId);
  const scope = { pageId: target.collectionId, path, planFingerprint: plan.planFingerprint, blockIds };
  let mode = "preview", pageStatus, active = null;
  const editor = new Map(), saved = new Map();
  for (const row of operations) saved.set(row.blockId, row.before);
  const faults = {};
  const driver = createSquarespaceExistingTextDriver({
    async openVerifiedPreview(contents, { scope: request, fresh, pageTitle }) {
      assert.equal(contents, webContents);
      assert.deepEqual(request, scope);
      assert.ok(pageTitle);
      assert.equal(mode, "preview");
      trace.push(fresh ? "fresh-preview" : "existing-preview", "active-settings");
      await faults.waitForPreview?.();
      pageStatus = {};
      return { pageStatus, pageTitle };
    },
    async readBinding(contents, { phase, completedBlockIds, pageStatus: proof }) {
      assert.equal(contents, webContents);
      trace.push(`read:${phase}:${completedBlockIds.join(",")}`);
      if (faults.staleProof && mode === "editor") return {};
      assert.equal(proof, pageStatus);
      return { collectionId: target.collectionId, path, planFingerprint: plan.planFingerprint, blockIds, phase,
        blocks: operations.map(({ blockId }, index) => {
          const source = active === blockId ? "editor" : "rendered";
          const blocks = (mode === "editor" ? editor : saved).get(blockId);
          const row = { blockId, source, blocks };
          if (index === groupedAt) {
            // Squarespace may use different markup for the same retained text in its editor and preview.
            const drift = source === "editor" ? faults.editorMarkupChanged
              : faults.renderedMarkupChanged || faults.reopenedMarkupChanged && phase === "after" && mode === "preview";
            row.elementFingerprints = blocks.map((block, offset) => fingerprint({ block, source,
              formattingChanged: Boolean(drift && offset === blocks.length - 1) }));
          }
          return row;
        }) };
    },
    async openEditor() {
      trace.push("open-editor");
      mode = "editor";
      for (const [key, value] of saved) editor.set(key, value);
    },
    async isBoundEditor(_contents, { saveDisabled }) {
      const dirty = operations.some(({ blockId }) => editor.get(blockId) !== saved.get(blockId));
      return mode === "editor" && (saveDisabled === undefined || saveDisabled === !dirty);
    },
    async activateBlock(_contents, { blockId, assertWritable }) {
      assert.equal(await assertWritable(), true);
      trace.push(`activate:${blockId}`);
      if (!faults.unselected) active = blockId;
      if (faults.changeRenderedOnSwitch && blockId === blockIds[1]) faults.renderedMarkupChanged = true;
      return true;
    },
    async replaceBlock(_contents, { blockId, markWriteStarted, assertWritable, completedBlockIds }) {
      assert.equal(await assertWritable(), true);
      assert.equal(await markWriteStarted(), true);
      assert.equal(active, blockId);
      assert.deepEqual(completedBlockIds, blockIds.slice(0, blockIds.indexOf(blockId)));
      trace.push(`replace:${blockId}`);
      const blocks = operations.find(row => row.blockId === blockId).after;
      editor.set(blockId, blocks);
      return { pageId: target.collectionId, path, blockId, blocks };
    },
    async dispatchSave(_contents, { assertAfter, markSaveDispatched }) {
      assert.equal(await assertAfter(), true);
      trace.push("save");
      markSaveDispatched();
      if (faults.lostSave) return false;
      for (const [key, value] of editor) saved.set(key, value);
      return true;
    },
    async exitEditor() { trace.push("exit-saved-editor"); active = null; mode = "preview"; },
  });
  const options = { pageTitle: "Löwe", async beforeWrite(request) {
    assert.deepEqual(request, scope); trace.push("record-first-write"); return !faults.denyWrite;
  }, async beforeSave(request) { assert.deepEqual(request, scope); trace.push("authorise-save"); return !faults.denySave; } };
  return { driver, webContents, plan, blockIds, scope, options, trace, faults, saved };
}

test("existing text is authorised once, applied by selected native block, and independently verified after reopening", async () => {
  const f = fixture();
  const result = await f.driver.updateExistingText(f.webContents, f.plan, f.options);
  assert.deepEqual(result, { ...f.scope, phase: "after", saved: true, reopened: true });
  assert.deepEqual(f.trace.filter(step => !step.startsWith("read:")), ["existing-preview", "active-settings", "open-editor",
    `activate:${f.blockIds[0]}`, "record-first-write", `replace:${f.blockIds[0]}`, `activate:${f.blockIds[1]}`, `replace:${f.blockIds[1]}`,
    "authorise-save", "save", "exit-saved-editor", "fresh-preview", "active-settings"]);
  assert.equal(f.trace.at(-1), "read:after:");
  assert.ok(f.trace.includes(`read:before:${f.blockIds[0]}`));
});

test("grouped text preserves independent editor and rendered witnesses through block switch and reopen", async () => {
  const f = fixture({ groupedAt: 0 });
  assert.deepEqual(await f.driver.updateExistingText(f.webContents, f.plan, f.options),
    { ...f.scope, phase: "after", saved: true, reopened: true });
  assert.ok(f.trace.includes("save"));
  assert.ok(f.trace.includes("fresh-preview"));
});

test("structural rubric cut and inverse insertion preserve a retained witness before Save and after reopening", async () => {
  for (const structuralKind of ["remove", "insert"]) {
    const f = fixture({ groupedAt: 0, structuralKind });
    assert.deepEqual(await f.driver.updateExistingText(f.webContents, f.plan, f.options),
      { ...f.scope, phase: "after", saved: true, reopened: true });
    assert.deepEqual(f.saved.get(f.blockIds[0]), f.plan.operations[0].after);
    assert.ok(f.trace.includes("fresh-preview"));

    const drift = fixture({ groupedAt: 1, structuralKind });
    const options = { ...drift.options, async beforeSave(scope) {
      drift.faults.editorMarkupChanged = true;
      return drift.options.beforeSave(scope);
    } };
    await assert.rejects(drift.driver.updateExistingText(drift.webContents, drift.plan, options),
      { code: "SQUARESPACE_EXISTING_TEXT_TARGET_CHANGED", stage: "dispatch-save" });
    assert.ok(!drift.trace.includes("save"));
    assert.deepEqual(drift.saved.get(drift.blockIds[1]), drift.plan.operations[1].before);
  }
});

test("format-only drift after paste stops save dispatch and drift during a block switch stops the next paste", async () => {
  const beforeSave = fixture({ groupedAt: 1 });
  const options = { ...beforeSave.options, async beforeSave(scope) {
    beforeSave.faults.editorMarkupChanged = true;
    return beforeSave.options.beforeSave(scope);
  } };
  await assert.rejects(beforeSave.driver.updateExistingText(beforeSave.webContents, beforeSave.plan, options),
    { code: "SQUARESPACE_EXISTING_TEXT_TARGET_CHANGED", stage: "dispatch-save" });
  assert.ok(beforeSave.trace.includes(`replace:${beforeSave.blockIds[1]}`));
  assert.ok(beforeSave.trace.includes("authorise-save"));
  assert.ok(!beforeSave.trace.includes("save"));

  const afterSwitch = fixture({ groupedAt: 0 });
  afterSwitch.faults.changeRenderedOnSwitch = true;
  await assert.rejects(afterSwitch.driver.updateExistingText(afterSwitch.webContents, afterSwitch.plan, afterSwitch.options),
    { code: "SQUARESPACE_EXISTING_TEXT_TARGET_CHANGED", stage: "activate-text-block" });
  assert.deepEqual(afterSwitch.trace.filter(step => step.startsWith("replace:")), [`replace:${afterSwitch.blockIds[0]}`]);
  assert.ok(!afterSwitch.trace.includes("save"));
});

test("format-only drift detected on fresh reopen leaves the save unconfirmed", async () => {
  const f = fixture({ groupedAt: 0 });
  f.faults.reopenedMarkupChanged = true;
  await assert.rejects(f.driver.updateExistingText(f.webContents, f.plan, f.options),
    { code: "SQUARESPACE_EXISTING_TEXT_SAVE_UNCONFIRMED", stage: "reopen-saved-page" });
  assert.equal(f.trace.filter(step => step === "save").length, 1);
  assert.ok(f.trace.includes("fresh-preview"));
});

test("wrong plan fingerprint, old text, staged frame or selected block prevents the first native input", async () => {
  for (const mode of ["bad-plan", "different-public", "frame-changed", "other-selection"]) {
    const f = fixture();
    if (mode === "bad-plan") f.plan.operations[0].after[1].text = "Ungebundene Fassung";
    if (mode === "different-public") f.saved.set(f.blockIds[1], f.plan.operations[1].after);
    if (mode === "frame-changed") f.faults.staleProof = true;
    if (mode === "other-selection") f.faults.unselected = true;
    await assert.rejects(f.driver.updateExistingText(f.webContents, f.plan, f.options), { code: "SQUARESPACE_EXISTING_TEXT_TARGET_CHANGED" });
    assert.ok(!f.trace.includes("record-first-write"));
    assert.ok(!f.trace.includes("save"));
  }
});

test("missing write or save authorisation never causes publication and a lost save result never retries", async () => {
  for (const mode of ["denyWrite", "denySave", "lostSave"]) {
    const f = fixture();
    f.faults[mode] = true;
    await assert.rejects(f.driver.updateExistingText(f.webContents, f.plan, f.options),
      { code: mode === "lostSave" ? "SQUARESPACE_EXISTING_TEXT_SAVE_UNCONFIRMED" : "SQUARESPACE_EXISTING_TEXT_NOT_AUTHORIZED" });
    assert.equal(f.trace.filter(step => step === "save").length, mode === "lostSave" ? 1 : 0);
    assert.ok(!f.trace.includes("fresh-preview"));
    assert.deepEqual(f.saved.get(f.blockIds[0]), f.plan.operations[0].before);
  }
});

test("revoked authority after the initial journal entry blocks later native input and Save", async () => {
  const f = fixture();
  let rechecks = 0;
  const options = { ...f.options, async assertWritable(scope) {
    rechecks++;
    assert.deepEqual(scope, f.scope);
    assert.equal(f.trace.at(-1), `read:before:${f.blockIds[0]}`);
    return false;
  } };
  await assert.rejects(f.driver.updateExistingText(f.webContents, f.plan, options),
    { code: "SQUARESPACE_EXISTING_TEXT_NOT_AUTHORIZED", stage: "verify-next-block-authority" });
  assert.equal(rechecks, 1);
  assert.deepEqual(f.trace.filter(step => step.startsWith("replace:")), [`replace:${f.blockIds[0]}`]);
  assert.ok(!f.trace.includes("authorise-save"));
  assert.ok(!f.trace.includes("save"));
});

test("read-only recovery proves only the requested phase from a fresh page and allows no concurrent action", async () => {
  const f = fixture();
  let release;
  f.faults.waitForPreview = () => new Promise(resolve => { release = resolve; });
  const pending = f.driver.recheckExistingText(f.webContents, f.plan, { pageTitle: "Löwe", phase: "before" });
  await assert.rejects(f.driver.updateExistingText(f.webContents, f.plan, f.options), { code: "SQUARESPACE_BUSY" });
  f.faults.waitForPreview = null;
  release();
  assert.deepEqual(await pending, { ...f.scope, phase: "before", saved: true, reopened: true });
  await assert.rejects(f.driver.recheckExistingText(f.webContents, f.plan, { pageTitle: "Löwe", phase: "after" }),
    { code: "SQUARESPACE_EXISTING_TEXT_TARGET_CHANGED" });
  assert.deepEqual(f.trace, ["fresh-preview", "active-settings", "read:before:", "fresh-preview", "active-settings", "read:after:"]);
});

test("native driver exposes the existing text lifecycle only with page authoring enabled", () => {
  const standard = createSquarespaceGalleryDriver();
  const authoring = createSquarespaceGalleryDriver({ enablePageAuthoring: true });
  assert.equal(standard.updateExistingText, undefined);
  assert.equal(standard.recheckExistingText, undefined);
  assert.equal(typeof authoring.updateExistingText, "function");
  assert.equal(typeof authoring.recheckExistingText, "function");
});
