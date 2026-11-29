import { createHash, createPublicKey, KeyObject, verify } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { assertNoTempLinks } from "../temp-session.mjs";

export const WINDOWS_UPDATE_MANIFEST_MAX_BYTES = 4096;
export const WINDOWS_UPDATE_SIGNATURE_BYTES = 64;
const maxPackageBytes = 4 * 1024 ** 3;
const verifiedReleases = new WeakSet();

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function httpsUrl(value) {
  requireCondition(typeof value === "string", "Die Adresse des Windows-Updates fehlt.");
  const url = URL.parse(value);
  requireCondition(url && url.protocol === "https:" && url.href === value && !url.username && !url.password
    && !value.includes("?") && !value.includes("#"), "Die Adresse des Windows-Updates ist ungültig.");
  return url;
}

/** Check the exact publisher-signed bytes against trust configured by the installed application. */
export function verifyWindowsUpdateManifest({ manifestBytes, signature, publicKey, installedSequence, allowedPackageOrigin }) {
  requireCondition(manifestBytes instanceof Uint8Array && manifestBytes.byteLength > 0 && manifestBytes.byteLength <= WINDOWS_UPDATE_MANIFEST_MAX_BYTES
    && signature instanceof Uint8Array && signature.byteLength === WINDOWS_UPDATE_SIGNATURE_BYTES, "Die signierte Windows-Updatebeschreibung ist unvollständig.");
  requireCondition(Number.isSafeInteger(installedSequence) && installedSequence >= 0, "Der installierte Veröffentlichungsstand fehlt.");
  const expectedOrigin = httpsUrl(`${allowedPackageOrigin}/`);
  requireCondition(expectedOrigin.origin === allowedPackageOrigin, "Die freigegebene Updatequelle fehlt.");
  const key = publicKey instanceof KeyObject ? publicKey : createPublicKey(publicKey);
  requireCondition(key.type === "public" && key.asymmetricKeyType === "ed25519", "Der öffentliche Signaturschlüssel für Windows-Updates ist ungültig.");

  const raw = Buffer.from(manifestBytes);
  requireCondition(verify(null, raw, key, Buffer.from(signature)), "Die Signatur der Windows-Updatebeschreibung stimmt nicht.");
  const input = JSON.parse(raw.toString("utf8"));
  requireCondition(input?.schemaVersion === 1 && input.productId === "FN.ArtenExplorer"
    && input.platform === "win32-x64" && input.channel === "stable", "Die Beschreibung gehört nicht zur regulären Windows-Ausgabe des Arten-Explorers.");
  requireCondition(Number.isSafeInteger(input.sequence) && input.sequence > installedSequence, "Dieses Windows-Update ist nicht neuer als der installierte Stand.");
  requireCondition(!Object.hasOwn(input, "version") || typeof input.version === "string"
    && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(input.version), "Die Versionsanzeige des Windows-Updates ist ungültig.");

  const recordedPackage = input.package;
  requireCondition(Number.isSafeInteger(recordedPackage?.bytes) && recordedPackage.bytes > 0 && recordedPackage.bytes <= maxPackageBytes
    && typeof recordedPackage.sha256 === "string" && /^[a-f0-9]{64}$/.test(recordedPackage.sha256), "Die Dateibindung des Windows-Updates ist ungültig.");
  const packageUrl = httpsUrl(recordedPackage.url);
  requireCondition(packageUrl.origin === allowedPackageOrigin && packageUrl.pathname !== "/", "Das Windows-Paket liegt außerhalb der freigegebenen Updatequelle.");
  const release = Object.freeze({ schemaVersion: 1, productId: input.productId, platform: input.platform,
    channel: input.channel, sequence: input.sequence, ...(Object.hasOwn(input, "version") && { version: input.version }),
    package: Object.freeze({ url: packageUrl.href, bytes: recordedPackage.bytes, sha256: recordedPackage.sha256 }) });
  requireCondition(raw.equals(Buffer.from(JSON.stringify(release))), "Die Windows-Updatebeschreibung verwendet kein eindeutiges Format.");
  verifiedReleases.add(release);
  return release;
}

function samePath(a, b) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function sameFile(a, b) {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs && a.nlink === 1n && b.nlink === 1n && a.size === b.size;
}

async function stagedFile(root, target) {
  await assertNoTempLinks(root, target);
  requireCondition(samePath(await realpath(target), target), "Die Datei für das Windows-Update wird umgeleitet.");
  return lstat(target, { bigint: true });
}

/** Verify staged bytes without executing them. The caller owns and protects the staging directory. */
export async function verifyStagedWindowsUpdatePackage(release, { stagingRoot, packagePath }) {
  assertVerifiedWindowsUpdateRelease(release);
  requireCondition(typeof stagingRoot === "string" && path.isAbsolute(stagingRoot)
    && typeof packagePath === "string" && path.isAbsolute(packagePath), "Der absolute Aufbewahrungsort des Windows-Pakets fehlt.");
  const root = path.resolve(stagingRoot), target = path.resolve(packagePath), relative = path.relative(root, target);
  requireCondition(Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative) && path.extname(target).toLowerCase() === ".exe"
    && (process.platform !== "win32" || /^[a-z]:\\/i.test(root) && !target.slice(3).includes(":")),
    "Das Windows-Paket liegt außerhalb seines eigenen Aufbewahrungsorts.");
  const before = await stagedFile(root, target);
  requireCondition(before.isFile() && before.nlink === 1n && before.size === BigInt(release.package.bytes),
    "Dateigröße oder Dateityp des bereitgestellten Windows-Pakets stimmt nicht.");

  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    requireCondition(sameFile(before, await handle.stat({ bigint: true })), "Die Datei für das Windows-Update hat sich während der Prüfung geändert.");
    let bytes = 0;
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false, end: release.package.bytes })) {
      bytes += chunk.length;
      requireCondition(bytes <= release.package.bytes, "Die Größe des bereitgestellten Windows-Pakets hat sich geändert.");
      hash.update(chunk);
    }
    const sha256 = hash.digest("hex");
    requireCondition(bytes === release.package.bytes && sha256 === release.package.sha256, "Die bereitgestellte Datei stimmt nicht mit dem signierten Windows-Paket überein.");
    requireCondition(sameFile(before, await handle.stat({ bigint: true })) && sameFile(before, await stagedFile(root, target)),
      "Die Datei für das Windows-Update hat sich während der Prüfung geändert.");
    return Object.freeze({ packagePath: target, sequence: release.sequence, bytes, sha256 });
  } finally {
    await handle.close();
  }
}

export function assertVerifiedWindowsUpdateRelease(release) {
  requireCondition(verifiedReleases.has(release), "Die Signatur der zugehörigen Updatebeschreibung muss zuerst geprüft werden.");
}
