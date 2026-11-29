import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { validateCmsDispatchBinding } from "../page-authoring/cms-dispatch.mjs";
import { squarespaceAssetsLibraryDom } from "./squarespace-assets-library-dom.mjs";
import { identifySquarespaceLibraryImageSource } from "./squarespace-page-observation.mjs";

export const SQUARESPACE_ASSET_LIBRARY_URL = "https://vanilla-gerbil-jwnp.squarespace.com/config/asset-library";
const inputSource = `(${squarespaceAssetsLibraryDom.toString()})`;
const extensions = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const identifier = /^[a-z0-9][a-z0-9._:-]{0,159}$/i;
const validLibraryFilename = name => typeof name === "string"
  && /^[a-z0-9][a-z0-9_-]{0,150}\.(?:png|jpe?g|webp)$/i.exec(name)?.[0] === name;
const active = new WeakSet(), submittedByDispatch = new WeakMap();
const startupDiagnostics = new Set(["document-unbound", "visible-blocker", "library-heading-unconfirmed", "library-search-unconfirmed",
  "library-search-active", "library-root-unconfirmed", "library-upload-field-unconfirmed"]);
class SquarespaceAssetUploadError extends Error {}
export const createSquarespaceAssetUploadError = (stage, assetDiagnostic,
  message = "Der Upload in die Squarespace-Inhaltsbibliothek konnte nicht eindeutig bestätigt werden.") =>
  Object.assign(new SquarespaceAssetUploadError(message), { code: "SQUARESPACE_ASSET_UPLOAD_UNCONFIRMED", statusCode: 409, stage, assetDiagnostic });

function bindAssetLibrary(webContents, signal, readTimeoutMs) {
  if (typeof webContents?.getURL !== "function" || webContents.isDestroyed?.() || webContents.getURL() !== SQUARESPACE_ASSET_LIBRARY_URL
      || typeof webContents.mainFrame?.executeJavaScript !== "function") return null;
  const top = webContents.mainFrame;
  const current = () => !webContents.isDestroyed?.() && webContents.mainFrame === top && webContents.getURL() === SQUARESPACE_ASSET_LIBRARY_URL;
  const run = payload => top.executeJavaScript(`${inputSource}(${JSON.stringify(payload)})`, true);
  async function request(payload, timeoutMs) {
    signal?.throwIfAborted();
    if (!current()) return null;
    let timer;
    try {
      const observed = await Promise.race([run(payload), new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })]);
      signal?.throwIfAborted();
      return current() ? observed : null;
    } finally { clearTimeout(timer); }
  }
  return { current, read: payload => request(payload, readTimeoutMs),
    submit: (payload, remainingMs) => request(payload, remainingMs) };
}

async function readStableFile(doc, fileName) {
  const first = await doc.read({ fileName });
  if (!first || first.fileName !== fileName || typeof first.uploadReady !== "boolean"
      || !Number.isFinite(first.epoch) || first.epoch <= 0 || !isDeepStrictEqual(first, await doc.read({ fileName }))) return null;
  const { epoch, status, uploadReady } = first;
  if (status === "empty" && first.sourceUrl === null) return { epoch, status, fileName, uploadReady, assetId: null, sourceUrl: null };
  const source = status === "match" && identifySquarespaceLibraryImageSource(first.sourceUrl, fileName);
  return source ? { epoch, status, fileName, uploadReady, ...source } : null;
}

export async function inspectSquarespaceAssetLibrary(webContents, fileName, { signal, timeoutMs = 2000 } = {}) {
  signal?.throwIfAborted();
  if (!validLibraryFilename(fileName)) return null;
  const doc = bindAssetLibrary(webContents, signal, timeoutMs);
  return doc ? readStableFile(doc, fileName) : null;
}

function createExactLibrarySearch({ doc, webContents, fileName, assertWritable, scope, signal, pollMs, reject, setStage }) {
  function assertDocument() {
    signal?.throwIfAborted();
    if (!doc.current()) throw reject("document-changed");
  }
  async function authorize() {
    assertDocument();
    if (await assertWritable(scope) !== true) throw reject("write-authorization-unconfirmed");
    assertDocument();
  }
  async function waitFor(observe, deadline, expired) {
    do {
      await authorize();
      const state = await observe();
      assertDocument();
      if (state) return state;
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await delay(Math.min(pollMs, remaining), undefined, { signal });
    } while (performance.now() < deadline);
    if (expired) throw expired();
    return null;
  }
  async function start(deadline, unreadyMessage) {
    setStage("wait-for-library");
    let diagnostic = "library-readiness-unobserved";
    const { epoch } = await waitFor(async () => {
      const observed = await doc.read({ operation: "start", fileName, diagnoseStart: true });
      if (Number.isFinite(observed?.epoch) && observed.epoch > 0) return observed;
      if (startupDiagnostics.has(observed?.diagnostic)) diagnostic = observed.diagnostic;
      return null;
    }, deadline, () => reject(diagnostic, unreadyMessage));
    return epoch;
  }
  async function read(epoch) {
    const observed = await readStableFile(doc, fileName);
    if (observed && observed.epoch !== epoch) throw reject("library-epoch-changed");
    return observed;
  }
  async function submitSearch(epoch, previousQuery, deadline) {
    setStage(previousQuery === "" ? "search-filename" : "refresh-upload-search");
    await authorize();
    if (await doc.read({ operation: "focus-search", fileName, epoch, previousQuery }) !== true) throw reject("search-focus-unconfirmed");
    assertDocument();
    if (previousQuery === "") await webContents.insertText(fileName);
    const ready = () => doc.read({ operation: "search-ready", fileName, epoch });
    await waitFor(ready, deadline, () => reject("search-text-unconfirmed"));
    await authorize();
    if (await ready() !== true) throw reject("search-text-changed");
    assertDocument();
    if (performance.now() >= deadline) throw reject("search-deadline-exceeded");
    for (const type of ["keyDown", "char", "keyUp"]) webContents.sendInputEvent({ type, keyCode: "Enter" });
  }
  return { assertDocument, authorize, waitFor, start, read, submitSearch };
}

function preserveAssetLibraryError(error) {
  return error instanceof SquarespaceAssetUploadError
    || ["SQUARESPACE_ASSET_DRAFT_SETTINGS_CHANGED", "cms_binding_changed", "forbidden"].includes(error?.code);
}

/** Fresh exact-name search. A null observation is no evidence that an earlier upload failed. */
export async function findSquarespaceLibraryImage(webContents, { fileName, assertWritable, signal, timeoutMs = 12_000, pollMs = 250 } = {}) {
  signal?.throwIfAborted();
  let stage = "bind-library-search";
  const reject = (reason, message = "Der bestehende Squarespace-Bibliothekseintrag konnte nicht eindeutig bestätigt werden.") =>
    createSquarespaceAssetUploadError(stage, reason, message);
  if (!validLibraryFilename(fileName) || typeof assertWritable !== "function") throw reject("search-scope-unbound");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(pollMs) || pollMs <= 0) throw reject("search-time-unbound");
  const doc = bindAssetLibrary(webContents, signal, Math.min(timeoutMs, 2000));
  if (!doc) throw reject("document-unbound");
  if (typeof webContents.insertText !== "function" || typeof webContents.sendInputEvent !== "function") throw reject("native-input-unavailable");
  if (active.has(webContents)) throw reject("upload-already-active");
  const scope = Object.freeze({ fileName });
  const search = createExactLibrarySearch({ doc, webContents, fileName, assertWritable, scope, signal, pollMs, reject,
    setStage: next => { stage = next; } });
  const deadline = performance.now() + timeoutMs;
  active.add(webContents);
  try {
    const epoch = await search.start(deadline);
    await search.submitSearch(epoch, "", deadline);
    stage = "check-filename-result";
    let last = null;
    const found = await search.waitFor(async () => {
      last = await search.read(epoch);
      return last?.status === "match" ? last : null;
    }, deadline);
    await search.authorize();
    if (!found && last?.status !== "empty") throw reject("filename-result-unobserved");
    if (!isDeepStrictEqual(await search.read(epoch), found ?? last)) throw reject("filename-result-changed");
    search.assertDocument();
    return found && { fileName, assetId: found.assetId, sourceUrl: found.sourceUrl };
  } catch (error) {
    signal?.throwIfAborted();
    if (preserveAssetLibraryError(error)) throw error;
    throw reject("operation-failed");
  } finally { active.delete(webContents); }
}

/** One approved usage, one native submission, and a new filename/asset observation in the same library. */
export async function uploadSquarespaceLibraryImage(webContents, { fileName, bytes, image, dispatchBinding, pageId,
  assertWritable, beforeSubmit, signal, waitMs = 250, readinessTimeoutMs = 45_000, timeoutMs = 30_000 } = {}) {
  signal?.throwIfAborted();
  let stage = "bind-upload";
  const reject = (reason, message) => createSquarespaceAssetUploadError(stage, reason, message);
  let dispatch;
  try { dispatch = validateCmsDispatchBinding(dispatchBinding); }
  catch { throw reject("dispatch-unbound"); }
  const extension = Object.hasOwn(extensions, image?.mimeType) && extensions[image.mimeType];
  const name = typeof fileName === "string" && /^fn-[a-f0-9]{24}-([1-9][0-9]{0,2})\.(png|jpg|webp)$/.exec(fileName);
  if (!name || name[0] !== fileName || extension !== name[2] || !Number.isSafeInteger(image.order) || Number(name[1]) !== image.order + 1) {
    throw reject("filename-unbound");
  }
  if (typeof image.id !== "string" || !identifier.test(image.id) || typeof image.assetId !== "string" || !identifier.test(image.assetId)
      || typeof pageId !== "string" || !/^[a-f0-9]{24}$/.test(pageId) || typeof assertWritable !== "function"
      || beforeSubmit !== undefined && typeof beforeSubmit !== "function") throw reject("upload-scope-unbound");
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 32 * 1024 * 1024 || bytes.length !== image.bytes) throw reject("file-size-mismatch");
  if (createHash("sha256").update(bytes).digest("hex") !== image.sha256) throw reject("file-hash-mismatch");
  const doc = bindAssetLibrary(webContents, signal, Math.min(Math.max(readinessTimeoutMs, timeoutMs), 2000));
  if (!doc) throw reject("document-unbound");
  if (typeof webContents.insertText !== "function" || typeof webContents.sendInputEvent !== "function") throw reject("native-input-unavailable");
  if (active.has(webContents)) throw reject("upload-already-active");
  const scope = Object.freeze({ pageId, path: dispatch.targetPath, usageId: image.id, assetId: image.assetId });
  const file = { name: fileName, type: image.mimeType, size: bytes.length, base64: bytes.toString("base64") };
  const issued = submittedByDispatch.get(dispatchBinding) || new Set();
  submittedByDispatch.set(dispatchBinding, issued);
  const repeat = () => reject("submission-already-attempted", "Für diese Bildverwendung wurde bereits ein Upload versucht. Bitte prüfe die Bibliothek.");
  if (issued.has(scope.usageId)) throw repeat();
  const { assertDocument, authorize, waitFor, start, read, submitSearch } = createExactLibrarySearch({ doc, webContents,
    fileName, assertWritable, scope, signal, pollMs: waitMs, reject, setStage: next => { stage = next; } });
  let callbackFailed = false;
  active.add(webContents);
  try {
    const epoch = await start(performance.now() + readinessTimeoutMs, "Die Squarespace-Inhaltsbibliothek ist für den Upload noch nicht eindeutig bereit.");
    const deadline = performance.now() + timeoutMs;
    const state = () => read(epoch);
    await submitSearch(epoch, "", deadline);
    stage = "check-upload-baseline";
    const baseline = await waitFor(state, deadline, () =>
      reject("filename-result-unobserved", "Der neue Upload-Dateiname konnte in Squarespace nicht eindeutig geprüft werden."));
    const occupied = "Der Upload-Dateiname oder das Dateifeld ist in Squarespace nicht eindeutig frei.";
    if (baseline.status !== "empty") throw reject("filename-already-exists", occupied);
    if (!baseline.uploadReady) throw reject("upload-field-unconfirmed", occupied);
    if (!isDeepStrictEqual(await state(), baseline)) throw reject("filename-result-changed");
    stage = "submit-file";
    await authorize();
    if (performance.now() >= deadline) throw reject("upload-deadline-exceeded");
    if (beforeSubmit) {
      try { await beforeSubmit(Object.freeze({ ...scope, fileName })); }
      catch (error) { callbackFailed = true; throw error; }
      assertDocument();
      if (!isDeepStrictEqual(await state(), baseline)) throw reject("filename-result-changed");
      await authorize();
    }
    if (issued.has(scope.usageId)) throw repeat();
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw reject("upload-deadline-exceeded");
    // The change event may already have started an upload even when its outcome stays unclear.
    issued.add(scope.usageId);
    const submitted = await doc.submit({ operation: "submit-file", fileName, epoch, file }, remaining);
    assertDocument();
    if (submitted !== true) throw reject(submitted === false ? "file-input-unconfirmed" : "file-submission-unobserved");
    stage = "confirm-upload";
    const refreshAfter = performance.now() + Math.min(1500, timeoutMs / 3);
    let refreshed = false;
    const confirmed = await waitFor(async () => {
      const observed = await state();
      if (observed?.status === "match") return observed;
      if (!refreshed && observed?.uploadReady && performance.now() >= refreshAfter) {
        refreshed = true;
        await submitSearch(epoch, fileName, deadline);
        stage = "confirm-upload";
      }
      return null;
    }, deadline, () => reject("uploaded-asset-unobserved", "Squarespace hat für die übergebene Datei keinen eindeutigen neuen Bibliothekseintrag angezeigt."));
    await authorize();
    if (!isDeepStrictEqual(await state(), confirmed)) throw reject("uploaded-asset-changed");
    return { fileName, assetId: confirmed.assetId, sourceUrl: confirmed.sourceUrl };
  } catch (error) {
    signal?.throwIfAborted();
    if (callbackFailed || preserveAssetLibraryError(error)) throw error;
    throw reject("operation-failed");
  } finally { active.delete(webContents); }
}
