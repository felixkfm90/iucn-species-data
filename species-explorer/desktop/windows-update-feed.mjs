import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { isWindowsProjectUpdatePackagePath, WINDOWS_UPDATE_PROJECT_MANIFEST_PATH, WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH } from "../shared-project/windows-update-paths.mjs";
import { assertNoTempLinks } from "../temp-session.mjs";
import {
  assertVerifiedWindowsUpdateRelease,
  verifyWindowsUpdateManifest,
  WINDOWS_UPDATE_MANIFEST_MAX_BYTES,
  WINDOWS_UPDATE_SIGNATURE_BYTES,
} from "./windows-update-candidate.mjs";
import {
  isWindowsUpdateStagePath, makeWindowsUpdateStageReceipt, WINDOWS_UPDATE_SETUP_NAME, WINDOWS_UPDATE_STAGE_PREFIX,
  WINDOWS_UPDATE_STAGE_RECEIPT,
} from "./windows-update-stage-cleanup.mjs";
import { assertWindowsUpdateProjectSource } from "./windows-update-policy.mjs";

export { cleanupInstalledWindowsUpdateStages } from "./windows-update-stage-cleanup.mjs";

const CHECK_TIMEOUT_MS = 10_000;
const PROJECT_CHECK_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const protectedUpdateSources = new WeakMap();

class WindowsUpdateProjectAccessError extends Error {
  constructor() {
    super("Für das Windows-Update bitte am gemeinsamen Projekt anmelden.");
    this.code = "WINDOWS_UPDATE_PROJECT_AUTH";
  }
}

function updateUrl(value) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.href !== value || url.protocol !== "https:" || url.username || url.password
    || value.includes("?") || value.includes("#")) {
    throw new Error("Die Adresse der Windows-Updatequelle ist ungültig.");
  }
  return url.href;
}

function updateFetch(fetchImpl, projectOrigin, getProjectAccess) {
  if (!projectOrigin) return fetchImpl;
  return async (url, options) => {
    const target = new URL(updateUrl(url));
    if (target.origin !== projectOrigin || !(
      target.pathname === WINDOWS_UPDATE_PROJECT_MANIFEST_PATH || target.pathname === WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH
      || isWindowsProjectUpdatePackagePath(target.pathname)
    )) {
      throw new Error("Diese Adresse gehört nicht zum geschützten Windows-Updatekanal.");
    }
    const { signal } = options;
    signal.throwIfAborted();
    const token = await getProjectAccess?.(projectOrigin, { signal });
    signal.throwIfAborted();
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{1,100}(?![\s\S])/u.test(token)) {
      throw new WindowsUpdateProjectAccessError();
    }
    return fetchImpl(url, { ...options, headers: { ...options.headers, authorization: `Bearer ${token}` } });
  };
}

function requestScope(signal, timeoutMs) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > DOWNLOAD_TIMEOUT_MS) {
    throw new Error("Die Prüffrist für das Windows-Update ist ungültig.");
  }
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("Die Windows-Updatequelle antwortet nicht rechtzeitig.")), timeoutMs);
  return {
    signal: controller.signal,
    close() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      controller.abort();
    },
  };
}

function abortable(pending, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(pending).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

async function readBytes(url, { fetchImpl, signal, maximum, exact, protectedRequest = false }, consume) {
  signal.throwIfAborted();
  const response = await abortable(fetchImpl(url, {
    method: "GET", redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
    headers: { "accept-encoding": "identity" }, signal,
  }), signal);
  let reader;
  try {
    if (protectedRequest && (response?.status === 401 || response?.status === 403)) {
      throw new WindowsUpdateProjectAccessError();
    }
    if (response?.status !== 200 || !response.body || response.redirected || response.url && response.url !== url) {
      throw new Error("Die Windows-Updatequelle hat keine gültige Antwort geliefert.");
    }
    const encoding = response.headers.get("content-encoding");
    const declared = response.headers.get("content-length");
    if (encoding && encoding.toLowerCase() !== "identity" || declared !== null
      && (!/^\d+$/.test(declared) || Number(declared) < 1 || Number(declared) > maximum
        || exact !== undefined && Number(declared) !== exact)) {
      throw new Error("Die Dateigröße oder Übertragungskodierung des Windows-Updates stimmt nicht.");
    }
    reader = response.body.getReader();
    let received = 0;
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      if (!(value instanceof Uint8Array) || received + value.byteLength > maximum) {
        throw new Error("Die Dateigröße des Windows-Updates überschreitet die bestätigte Grenze.");
      }
      received += value.byteLength;
      await consume(value, received);
    }
    if (received < 1 || exact !== undefined && received !== exact || declared !== null && received !== Number(declared)) {
      throw new Error("Die Dateigröße des Windows-Updates ist unvollständig.");
    }
  } finally {
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    } else {
      void response?.body?.cancel().catch(() => {});
    }
  }
}

async function metadataBytes(url, options) {
  const chunks = [];
  await readBytes(url, options, (chunk) => chunks.push(Buffer.from(chunk)));
  return Buffer.concat(chunks);
}

/** Read only the two small signed metadata files, without staging the executable. */
export async function checkWindowsUpdate(policy, { fetchImpl = fetch, getProjectAccess, signal,
  timeoutMs = policy.projectAuthentication === true ? PROJECT_CHECK_TIMEOUT_MS : CHECK_TIMEOUT_MS } = {}) {
  const { manifestUrl, signatureUrl, allowedPackageOrigin, publicKeyPem, installedSequence } = policy;
  const manifest = updateUrl(manifestUrl), signatureFile = updateUrl(signatureUrl);
  if (manifest === signatureFile || !Number.isSafeInteger(installedSequence) || installedSequence < 0) {
    throw new Error("Der installierte Veröffentlichungsstand oder die Windows-Updatequelle ist ungültig.");
  }
  const projectOrigin = policy.projectAuthentication === true ? allowedPackageOrigin : null;
  if (projectOrigin !== null) assertWindowsUpdateProjectSource(policy);
  const request = requestScope(signal, timeoutMs);
  try {
    const common = { fetchImpl: updateFetch(fetchImpl, projectOrigin, getProjectAccess), signal: request.signal, protectedRequest: projectOrigin !== null };
    const [manifestBytes, signature] = await Promise.all([
      metadataBytes(manifest, { ...common, maximum: WINDOWS_UPDATE_MANIFEST_MAX_BYTES }),
      metadataBytes(signatureFile, { ...common, maximum: WINDOWS_UPDATE_SIGNATURE_BYTES, exact: WINDOWS_UPDATE_SIGNATURE_BYTES }),
    ]);
    request.signal.throwIfAborted();
    // Apply the installed release floor after the complete signature and schema
    // check so a malformed response cannot pass as "already up to date".
    const release = verifyWindowsUpdateManifest({ manifestBytes, signature, publicKey: publicKeyPem, installedSequence: 0, allowedPackageOrigin });
    if (projectOrigin !== null) {
      if (!isWindowsProjectUpdatePackagePath(new URL(release.package.url).pathname)) {
        throw new Error("Das Windows-Paket liegt außerhalb des geschützten Updatekanals.");
      }
      protectedUpdateSources.set(release, projectOrigin);
    }
    return release.sequence > installedSequence ? release : null;
  } catch (error) {
    if (projectOrigin !== null && error instanceof WindowsUpdateProjectAccessError && !request.signal.aborted) return null;
    throw error;
  } finally {
    request.close();
  }
}

function sameIdentity(before, current) {
  return before.dev === current.dev && before.ino === current.ino;
}

async function readStagingDirectory(root, directory = root) {
  await assertNoTempLinks(root, directory);
  const state = await lstat(directory, { bigint: true });
  if (!state.isDirectory()) throw new Error("Der Ablageort für das Windows-Update ist kein Verzeichnis.");
  return state;
}

async function makeStage(downloadRoot) {
  if (!isWindowsUpdateStagePath(downloadRoot)) {
    throw new Error("Der lokale Ablageort für das Windows-Update ist ungültig.");
  }
  await assertNoTempLinks(downloadRoot);
  await mkdir(downloadRoot, { recursive: true, mode: 0o700 });
  const rootIdentity = await readStagingDirectory(downloadRoot);
  const stagingRoot = await mkdtemp(path.join(downloadRoot, WINDOWS_UPDATE_STAGE_PREFIX));
  const stageIdentity = await readStagingDirectory(downloadRoot, stagingRoot);
  const packagePath = path.join(stagingRoot, WINDOWS_UPDATE_SETUP_NAME);
  const receiptPath = path.join(stagingRoot, WINDOWS_UPDATE_STAGE_RECEIPT);
  let fileIdentity, receiptIdentity, disposing;
  async function checkDirectories() {
    if (!sameIdentity(rootIdentity, await readStagingDirectory(downloadRoot))
      || !sameIdentity(stageIdentity, await readStagingDirectory(downloadRoot, stagingRoot))) {
      throw new Error("Der Ablageort für das Windows-Update wurde während der Prüfung geändert.");
    }
  }
  async function checkFile(filename = packagePath, expected = fileIdentity) {
    await assertNoTempLinks(stagingRoot, filename);
    const current = await lstat(filename, { bigint: true });
    if (!current.isFile() || current.nlink !== 1n || !sameIdentity(expected, current)) {
      throw new Error("Die abgelegte Setup-Datei wurde während der Prüfung geändert.");
    }
    return current;
  }
  async function remember(release, { installRoot, installedSequence }) {
    await checkDirectories();
    const fileStat = await checkFile();
    const receipt = makeWindowsUpdateStageReceipt({ installRoot, installedSequence, release,
      rootStat: rootIdentity, stageStat: stageIdentity, fileStat });
    if (!receipt) return;
    const handle = await open(receiptPath, "wx", 0o600);
    try {
      receiptIdentity = await handle.stat({ bigint: true });
      await handle.writeFile(receipt, "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    await checkDirectories();
    await checkFile(receiptPath, receiptIdentity);
  }
  function dispose() {
    disposing ??= (async () => {
      await checkDirectories();
      if (fileIdentity) {
        try {
          await checkFile();
          await unlink(packagePath);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      if (receiptIdentity) {
        try { await checkFile(receiptPath, receiptIdentity); await unlink(receiptPath); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      // Never traverse or delete unexpected entries of a staging directory.
      await rmdir(stagingRoot);
    })().catch((error) => { disposing = undefined; throw error; });
    return disposing;
  }
  return {
    stagingRoot, packagePath, dispose, checkDirectories, checkFile, remember,
    ownFile(identity) { fileIdentity = identity; },
  };
}

/** Stream the exact file into its own stage after the desktop gets consent. */
export async function stageWindowsUpdate(release, {
  downloadRoot, installRoot, installedSequence, fetchImpl = fetch, getProjectAccess, signal, onProgress = () => {}, timeoutMs = DOWNLOAD_TIMEOUT_MS,
} = {}) {
  assertVerifiedWindowsUpdateRelease(release);
  const projectOrigin = protectedUpdateSources.get(release);
  const bindInstallation = installRoot !== undefined || installedSequence !== undefined;
  if (bindInstallation && (!isWindowsUpdateStagePath(installRoot) || !Number.isSafeInteger(installedSequence)
    || installedSequence < 1 || installedSequence >= release.sequence)) {
    throw new Error("Der installierte Veröffentlichungsstand oder das Ziel der Windows-Aktualisierung ist ungültig.");
  }
  const request = requestScope(signal, timeoutMs);
  let stage;
  try {
    request.signal.throwIfAborted();
    stage = await makeStage(downloadRoot);
    await stage.checkDirectories();
    const handle = await open(stage.packagePath, "wx", 0o600);
    try {
      stage.ownFile(await handle.stat({ bigint: true }));
      const { url, bytes: totalBytes, sha256 } = release.package;
      const hash = createHash("sha256");
      onProgress({ receivedBytes: 0, totalBytes });
      await readBytes(url, { fetchImpl: updateFetch(fetchImpl, projectOrigin, getProjectAccess), signal: request.signal,
        maximum: totalBytes, exact: totalBytes, protectedRequest: projectOrigin !== undefined }, async (chunk, receivedBytes) => {
        for (let offset = 0; offset < chunk.byteLength;) {
          request.signal.throwIfAborted();
          const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
          if (!bytesWritten) throw new Error("Das Windows-Update konnte nicht vollständig gespeichert werden.");
          offset += bytesWritten;
        }
        hash.update(chunk);
        onProgress({ receivedBytes, totalBytes });
      });
      if (hash.digest("hex") !== sha256) throw new Error("Die heruntergeladene Datei stimmt nicht mit dem signierten Windows-Paket überein.");
      await handle.sync();
    } finally {
      await handle.close();
    }
    request.signal.throwIfAborted();
    await stage.checkDirectories();
    await stage.checkFile();
    if (bindInstallation) await stage.remember(release, { installRoot, installedSequence });
    request.signal.throwIfAborted();
    return Object.freeze({ stagingRoot: stage.stagingRoot, packagePath: stage.packagePath, dispose: stage.dispose });
  } catch (error) {
    if (stage) {
      try { await stage.dispose(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], "Das Windows-Update wurde angehalten. Die eigene Ablage konnte nicht vollständig entfernt werden."); }
    }
    throw error;
  } finally {
    request.close();
  }
}
