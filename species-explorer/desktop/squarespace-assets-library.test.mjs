import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createCmsDispatchBinding } from "../page-authoring/cms-dispatch.mjs";
import { findSquarespaceLibraryImage, uploadSquarespaceLibraryImage } from "./squarespace-assets-library.mjs";

const libraryUrl = "https://vanilla-gerbil-jwnp.squarespace.com/config/asset-library";
const cdn = "https://images.squarespace-cdn.com";
const library = "67556be0338df718ea064210", cmsAssetId = "96379ea8-ec7f-45b3-bbbe-0b1f70c6357e";
const pageId = "6ae89f789cf13b0c388e4ccf", targetPath = "/wildlife/heimische-tierwelt/pruefart";
const fileName = "fn-a1b2c3d4e5f6a1b2c3d4e5f6-1.png";
const approved = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlQLn8AAAAASUVORK5CYII=", "base64");
const failed = { code: "SQUARESPACE_ASSET_UPLOAD_UNCONFIRMED", statusCode: 409 };

function fixture(mode = "ready") {
  let query = "", focused = false, searches = 0, uploads = 0, epoch = 100, reads = 0, starts = 0, authorized = true;
  const events = [], approvals = [], keys = [];
  const binding = createCmsDispatchBinding({ projectId: "project-fixture", attemptId: "attempt-fixture", dispatchId: "dispatch-fixture",
    planHash: "a".repeat(64), targetPath });
  const opts = { fileName, bytes: Buffer.from(approved), pageId, dispatchBinding: binding, waitMs: 1, readinessTimeoutMs: 150, timeoutMs: 150,
    image: { id: "usage-1", assetId: "asset-1", order: 0, mimeType: "image/png", bytes: approved.length,
      sha256: createHash("sha256").update(approved).digest("hex") },
    assertWritable: async scope => { approvals.push(scope); return authorized; },
  };
  const top = { async executeJavaScript(code) {
    const request = JSON.parse(code.slice(code.lastIndexOf(")(") + 2, -1));
    assert.equal(request.fileName, fileName);
    switch (request.operation) {
      case "start": return mode === "unknown-root" || query || (mode === "loading-root" && ++starts === 1) ? null : { epoch };
      case "focus-search": {
        if (request.epoch !== epoch || request.previousQuery !== query) return false;
        focused = true;
        return true;
      }
      case "search-ready": return request.epoch === epoch && focused && query === fileName;
      case "submit-file":
        assert.equal(request.epoch, epoch);
        assert.equal(searches, 1);
        assert.deepEqual(request.file, { name: fileName, type: "image/png", size: approved.length, base64: approved.toString("base64") });
        if (mode === "field-changed") return false;
        events.push("upload");
        uploads++;
        if (mode === "document-reloaded") epoch++;
        if (mode === "refreshed") focused = false;
        return true;
      case undefined: {
        if (!searches || query !== fileName || mode === "no-baseline") return null;
        reads++;
        if (mode === "revoked" && reads === 4) authorized = false;
        const match = ["collision", "find-unstable", "find-foreign"].includes(mode) || mode === "find-late" && reads > 3
          || uploads && !["unconfirmed", "refreshed"].includes(mode) || uploads && searches > 1 && mode === "refreshed";
        const id = ["foreign-library", "find-foreign"].includes(mode) ? "f".repeat(24) : library;
        const observedId = mode === "find-unstable" && reads % 2 === 0 ? "67c40fca-379e-44ac-95e6-f59c56f4b15c" : cmsAssetId;
        return { epoch, status: match ? "match" : "empty", fileName, uploadReady: mode !== "file-not-ready",
          sourceUrl: match ? `${cdn}/content/${id}/${observedId}/${fileName}?content-type=image%2Fpng` : null };
      }
      default: throw new Error(`Unexpected Assets operation: ${request.operation}`);
    }
  } };
  const contents = { getURL: () => libraryUrl, isDestroyed: () => false, mainFrame: top, insertText(value) {
    assert.equal(focused, true);
    query = value;
    events.push("type");
  }, sendInputEvent({ type, keyCode }) {
    assert.equal(keyCode, "Enter");
    keys.push(type);
    if (type === "char") {
      assert.equal(focused, true);
      assert.equal(query, fileName);
      searches++;
      events.push("search");
    }
  } };
  return { contents, events, approvals, keys, opts, run: options => uploadSquarespaceLibraryImage(contents, { ...opts, ...options }),
    find: options => findSquarespaceLibraryImage(contents, { fileName, assertWritable: opts.assertWritable, timeoutMs: 150, pollMs: 1, ...options }),
    reload: () => { epoch++; } };
}

test("die Bibliothek erhält die geprüfte Datei einmal und bestätigt exakt die neue FN-Bildadresse", async () => {
  for (const mode of ["ready", "loading-root", "refreshed"]) {
    const f = fixture(mode);
    const assertWritable = f.opts.assertWritable;
    const proof = await f.run({ assertWritable: async scope => {
      // Once the workflow starts, an outside mutation of the caller's buffer cannot replace the selected bytes.
      f.opts.bytes.fill(0);
      return assertWritable(scope);
    } });
    assert.deepEqual(proof, { fileName, assetId: cmsAssetId, sourceUrl: `${cdn}/content/v1/${library}/${cmsAssetId}/${fileName}` });
    assert.deepEqual(f.events, ["type", "search", "upload", ...(mode === "refreshed" ? ["search"] : [])]);
    const enter = ["keyDown", "char", "keyUp"];
    assert.deepEqual(f.keys, mode === "refreshed" ? [...enter, ...enter] : enter);
    assert.ok(f.approvals.length > 3);
    assert.ok(f.approvals.every(scope => scope.pageId === pageId && scope.path === targetPath
      && scope.usageId === "usage-1" && scope.assetId === "asset-1"));
  }
});

test("eine spät gerenderte Bibliothek verkürzt das Zeitfenster für die bestätigte Dateiübertragung nicht", async t => {
  const f = fixture(), top = f.contents.mainFrame;
  const observe = top.executeJavaScript.bind(top);
  const now = performance.now.bind(performance);
  let elapsed = 0, startChecks = 0;
  t.mock.method(performance, "now", () => now() + elapsed);
  top.executeJavaScript = code => {
    if (!code.includes('"operation":"start"') || ++startChecks > 1) return observe(code);
    elapsed += 300;
    return { diagnostic: "visible-blocker" };
  };
  const saved = await f.run({ readinessTimeoutMs: 600 });
  assert.equal(saved.assetId, cmsAssetId);
  assert.equal(startChecks, 2);
  assert.deepEqual(f.events, ["type", "search", "upload"]);
});

test("vor der Dateiübergabe stoppen falsche Bytes, ein vorhandener Name, unklare Auswahl und entzogene Freigabe", async () => {
  for (const [mode, stage, assetDiagnostic, events] of [
    ["unknown-root", "wait-for-library", "library-readiness-unobserved", []],
    ["collision", "check-upload-baseline", "filename-already-exists", ["type", "search"]],
    ["file-not-ready", "check-upload-baseline", "upload-field-unconfirmed", ["type", "search"]],
    ["no-baseline", "check-upload-baseline", "filename-result-unobserved", ["type", "search"]],
    ["revoked", "submit-file", "write-authorization-unconfirmed", ["type", "search"]],
    ["field-changed", "submit-file", "file-input-unconfirmed", ["type", "search"]],
  ]) {
    const f = fixture(mode);
    await assert.rejects(f.run(), { ...failed, stage, assetDiagnostic }, mode);
    assert.deepEqual(f.events, events, mode);
  }
  const altered = fixture();
  await assert.rejects(altered.run({ bytes: Buffer.alloc(approved.length) }),
    { ...failed, stage: "bind-upload", assetDiagnostic: "file-hash-mismatch" });
  await assert.rejects(altered.run({ image: { ...altered.opts.image, order: 1 } }),
    { ...failed, stage: "bind-upload", assetDiagnostic: "filename-unbound" });
  assert.deepEqual(altered.events, []);
});

test("ein unklarer Upload oder ein anderes Dokument lässt dieselbe Bildverwendung ohne erneute Dateiübergabe offen", async () => {
  for (const [mode, assetDiagnostic] of [["unconfirmed", "uploaded-asset-unobserved"],
    ["document-reloaded", "library-epoch-changed"], ["foreign-library", "uploaded-asset-unobserved"]]) {
    const f = fixture(mode);
    await assert.rejects(f.run(), { ...failed, stage: "confirm-upload", assetDiagnostic });
    assert.equal(f.events.filter(event => event === "upload").length, 1);
    const otherWindow = fixture();
    await assert.rejects(otherWindow.run({ dispatchBinding: f.opts.dispatchBinding }),
      { ...failed, stage: "bind-upload", assetDiagnostic: "submission-already-attempted" });
    assert.deepEqual(otherWindow.events, []);
  }
});

test("unbekannte Rendererfehler liefern nur die fest benannte Uploadphase", async () => {
  const f = fixture();
  const diagnostic = "lokaler Renderertext";
  f.contents.mainFrame.executeJavaScript = async () => { throw Object.assign(new Error(diagnostic), { assetDiagnostic: diagnostic }); };
  await assert.rejects(f.run(), { ...failed, stage: "wait-for-library", assetDiagnostic: "operation-failed" });
  assert.deepEqual(f.events, []);
});

test("ein Abbruch nach der Dateinamenssuche verhindert jede Dateiübergabe", async () => {
  const f = fixture();
  const abort = new AbortController(), reason = new Error("Abgebrochen");
  const assertWritable = f.opts.assertWritable;
  await assert.rejects(f.run({ signal: abort.signal, assertWritable: async scope => {
    if (f.events.includes("search")) abort.abort(reason);
    return assertWritable(scope);
  } }), error => error === reason);
  assert.deepEqual(f.events, ["type", "search"]);
});

test("Wiederfinden startet eine exakte Suche und liefert nur einen stabilen Bibliothekseintrag", async () => {
  for (const mode of ["collision", "find-late"]) {
    const f = fixture(mode);
    assert.deepEqual(await f.find(), { fileName, assetId: cmsAssetId, sourceUrl: `${cdn}/content/v1/${library}/${cmsAssetId}/${fileName}` });
    assert.deepEqual(f.events, ["type", "search"]);
    assert.ok(f.approvals.every(scope => scope.fileName === fileName));
  }
  const empty = fixture();
  assert.equal(await empty.find({ timeoutMs: 40 }), null);
  assert.deepEqual(empty.events, ["type", "search"]);
  for (const mode of ["no-baseline", "find-unstable", "find-foreign"]) {
    const f = fixture(mode);
    await assert.rejects(f.find({ timeoutMs: 40 }), { ...failed, stage: "check-filename-result", assetDiagnostic: "filename-result-unobserved" });
    assert.deepEqual(f.events, ["type", "search"]);
  }
});

test("Wiederfinden stoppt bei bestehender Suche, geänderter Bibliothek oder entzogener Berechtigung", async () => {
  const alreadySearched = fixture("collision");
  assert.equal((await alreadySearched.find()).assetId, cmsAssetId);
  await assert.rejects(alreadySearched.find({ timeoutMs: 40 }), { ...failed, stage: "wait-for-library", assetDiagnostic: "library-readiness-unobserved" });
  assert.deepEqual(alreadySearched.events, ["type", "search"]);
  const changed = fixture("collision");
  await assert.rejects(changed.find({ assertWritable: async () => {
    if (changed.events.includes("search")) changed.contents.mainFrame = {};
    return true;
  } }), { ...failed, stage: "check-filename-result", assetDiagnostic: "document-changed" });
  const revoked = fixture("collision");
  await assert.rejects(revoked.find({ assertWritable: async () => !revoked.events.includes("search") }),
    { ...failed, stage: "check-filename-result", assetDiagnostic: "write-authorization-unconfirmed" });
  assert.deepEqual(changed.events, ["type", "search"]);
  assert.deepEqual(revoked.events, ["type", "search"]);
});

test("Dateiübergabe wartet genau einmal auf die gebundene Vorabfreigabe", async () => {
  const f = fixture(), calls = [];
  const resume = Promise.withResolvers(), entered = Promise.withResolvers();
  const running = f.run({ beforeSubmit: async scope => {
    calls.push(scope);
    entered.resolve();
    await resume.promise;
    f.events.push("pre-authorized");
  } });
  await entered.promise;
  assert.deepEqual(f.events, ["type", "search"]);
  resume.resolve();
  await running;
  assert.deepEqual(f.events, ["type", "search", "pre-authorized", "upload"]);
  assert.deepEqual(calls, [{ pageId, path: targetPath, usageId: "usage-1", assetId: "asset-1", fileName }]);
});

test("abgelehnte Vorabfreigabe, Neuladen und Rechtewechsel verhindern die Dateiübergabe", async () => {
  const denied = fixture(), reason = new Error("Lokaler Journalauftrag wurde entzogen");
  await assert.rejects(denied.run({ beforeSubmit: async () => { throw reason; } }), error => error === reason);
  assert.deepEqual(denied.events, ["type", "search"]);
  const retry = fixture();
  await retry.run({ dispatchBinding: denied.opts.dispatchBinding });
  assert.deepEqual(retry.events, ["type", "search", "upload"]);

  const revoked = fixture();
  let authorized = true;
  await assert.rejects(revoked.run({ assertWritable: async () => authorized, beforeSubmit: async () => { authorized = false; } }),
    { ...failed, stage: "submit-file", assetDiagnostic: "write-authorization-unconfirmed" });
  assert.deepEqual(revoked.events, ["type", "search"]);

  const changed = fixture();
  await assert.rejects(changed.run({ beforeSubmit: async () => { changed.contents.mainFrame = {}; } }),
    { ...failed, stage: "submit-file", assetDiagnostic: "document-changed" });
  assert.deepEqual(changed.events, ["type", "search"]);

  const reloaded = fixture();
  await assert.rejects(reloaded.run({ beforeSubmit: async () => reloaded.reload() }),
    { ...failed, stage: "submit-file", assetDiagnostic: "library-epoch-changed" });
  assert.deepEqual(reloaded.events, ["type", "search"]);

  const collision = fixture("collision");
  await assert.rejects(collision.run({ beforeSubmit: async () => assert.fail("unexpected authorization after collision") }),
    { ...failed, stage: "check-upload-baseline", assetDiagnostic: "filename-already-exists" });

  const aborted = fixture(), abort = new AbortController();
  await assert.rejects(aborted.run({ signal: abort.signal, beforeSubmit: async () => { abort.abort(reason); } }), error => error === reason);
  assert.deepEqual(aborted.events, ["type", "search"]);
});
