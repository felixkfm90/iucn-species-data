import { cmsNeutralDraftPath, cmsTargetPath, validateCmsDispatchBinding } from "../page-authoring/cms-dispatch.mjs";
import { observeWebsitePublicHtmlIdentity, PUBLIC_HTML_IDENTITY_BYTE_LIMIT } from "../website-alt-parser.mjs";

const FN_ORIGIN = "https://www.fnwildlifetravel.de";
const MAX_TARGET_HTML_BYTES = 4 * 1024 * 1024;
const PUBLIC_TIMEOUT_MS = 22_000;
const PUBLIC_RETRY_TIMEOUT_MS = 25_000;
const retryableReasons = new Set(["timeout", "network-interrupted", "temporary-http-status"]);
const transientNetworkCodes = new Set(["EAI_AGAIN", "ECONNABORTED", "ECONNRESET", "EPIPE", "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"]);
class PublicTargetFailure extends Error {
  constructor(reasonCode) {
    super("Zielpfad und Elternseite konnten öffentlich nicht eindeutig geprüft werden.");
    this.code = "SQUARESPACE_PUBLIC_TARGET_UNCONFIRMED";
    this.statusCode = 409;
    this.reasonCode = reasonCode;
  }
}
const retryable = error => error instanceof PublicTargetFailure && retryableReasons.has(error.reasonCode);

async function readPublicHtml(url, status, maxBytes, { fetchImpl, signal, aborted }) {
  let response, reader;
  try {
    response = await Promise.race([fetchImpl(url, { method: "GET", signal, redirect: "manual", credentials: "omit",
      cache: "no-store", headers: { Accept: "text/html" } }), aborted]);
    const header = name => response?.headers?.get(name);
    if (response?.url !== url || response.redirected !== false
        || response.type === "opaqueredirect" || header("location") !== null || header("www-authenticate") !== null
        || header("proxy-authenticate") !== null) throw new PublicTargetFailure("response-envelope");
    const length = header("content-length"), encoding = header("content-encoding");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) throw new PublicTargetFailure("response-size");
    if (response.status !== status) {
      const temporary = [408, 429].includes(response.status)
        || Number.isInteger(response.status) && response.status >= 500 && response.status <= 599;
      throw new PublicTargetFailure(temporary ? "temporary-http-status" : "response-status");
    }
    if (header("content-type")?.split(";")[0].trim().toLowerCase() !== "text/html") throw new PublicTargetFailure("response-type");
    if (length !== null && Number(length) === 0) throw new PublicTargetFailure("response-size");
    reader = response.body?.getReader();
    if (!reader) throw new PublicTargetFailure("response-body");
    const chunks = [];
    let size = 0;
    while (true) {
      const part = await Promise.race([reader.read(), aborted]);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) throw new PublicTargetFailure("response-size");
      chunks.push(Buffer.from(part.value));
    }
    // Fetch decompresses encoded HTTP bodies before exposing the byte stream.
    if (!size || length !== null && (encoding === null || encoding.toLowerCase() === "identity") && Number(length) !== size) {
      throw new PublicTargetFailure("response-size");
    }
    try {
      return observeWebsitePublicHtmlIdentity(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
    } catch {
      throw new PublicTargetFailure("html-identity");
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PublicTargetFailure) throw error;
    if (transientNetworkCodes.has(error?.code) || transientNetworkCodes.has(error?.cause?.code)) {
      throw new PublicTargetFailure("network-interrupted");
    }
    throw new PublicTargetFailure("response-read");
  } finally {
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    } else void response?.body?.cancel().catch(() => {});
  }
}

/** A public 404 can describe an unpublished page as well as an unused path. */
export async function observeSquarespacePublicTarget(value, options) {
  const path = cmsTargetPath(value), parentPath = path.slice(0, path.lastIndexOf("/"));
  await observePublicVacancy(path, parentPath, options);
  return { path, parentPath, publicTarget: "unavailable", parentPublic: true };
}

export async function observeSquarespacePublicNeutralDraft(binding, options) {
  const dispatch = validateCmsDispatchBinding(binding);
  const path = cmsNeutralDraftPath(dispatch), controlPath = dispatch.targetPath.slice(0, dispatch.targetPath.lastIndexOf("/"));
  await observePublicVacancy(path, controlPath, options);
  return { path };
}

async function observePublicVacancy(path, controlPath, { signal, fetchImpl = globalThis.fetch } = {}) {
  signal?.throwIfAborted();
  if (typeof fetchImpl !== "function") throw new PublicTargetFailure("reader-unavailable");
  const controlUrl = FN_ORIGIN + controlPath;
  const checks = [
    async options => {
      const target = await readPublicHtml(FN_ORIGIN + path, 404, MAX_TARGET_HTML_BYTES, options);
      if (target.title !== "FN Wildlife & Travel" || target.collectionId !== null || target.canonicalUrl !== null) {
        throw new PublicTargetFailure("html-identity");
      }
    },
    async options => {
      const control = await readPublicHtml(controlUrl, 200, PUBLIC_HTML_IDENTITY_BYTE_LIMIT, options);
      if (!control.collectionId || control.canonicalUrl !== controlUrl) throw new PublicTargetFailure("html-identity");
    },
  ];
  const first = await observePublicAttempt(checks, fetchImpl, signal, PUBLIC_TIMEOUT_MS);
  const pending = checks.filter((_, index) => first[index].status === "rejected");
  if (pending.length) {
    const second = await observePublicAttempt(pending, fetchImpl, signal, PUBLIC_RETRY_TIMEOUT_MS);
    const failure = second.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }
}

async function observePublicAttempt(checks, fetchImpl, signal, timeoutMs) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", forwardAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new PublicTargetFailure("timeout")), timeoutMs);
  let rejectAbort;
  const aborted = new Promise((_resolve, reject) => { rejectAbort = () => reject(controller.signal.reason); });
  void aborted.catch(() => {});
  controller.signal.addEventListener("abort", rejectAbort, { once: true });
  try {
    const options = { fetchImpl, signal: controller.signal, aborted };
    const stopOnMismatch = error => {
      if (!retryable(error)) controller.abort(error);
      throw error;
    };
    const results = await Promise.allSettled(checks.map(check => check(options).catch(stopOnMismatch)));
    signal?.throwIfAborted();
    // A proved mismatch takes precedence over a transient result from the other GET.
    const mismatch = results.find(result => result.status === "rejected" && !retryable(result.reason));
    if (mismatch) throw mismatch.reason;
    return results;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", forwardAbort);
    controller.abort();
    controller.signal.removeEventListener("abort", rejectAbort);
  }
}
