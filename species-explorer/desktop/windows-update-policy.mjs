import { createHash, createPublicKey } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { WINDOWS_UPDATE_PROJECT_MANIFEST_PATH, WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH } from "../shared-project/windows-update-paths.mjs";

export const WINDOWS_UPDATE_POLICY_PATH = "program/windows-update-policy.json";
const productId = "FN.ArtenExplorer";
const policyKeys = ["schemaVersion", "productId", "platform", "channel", "installedSequence", "manifestUrl", "signatureUrl",
  "allowedPackageOrigin", "publicKeyPem"];
const maxPolicyBytes = 8192;
const maxReceiptBytes = 8 * 1024 * 1024;
const sha256 = /^[a-f0-9]{64}$/;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function requirePolicy(condition, message) {
  if (!condition) throw new Error(message);
}

function httpsUrl(value) {
  const url = typeof value === "string" && URL.parse(value);
  requirePolicy(url && url.protocol === "https:" && url.href === value && !url.username && !url.password
    && !value.includes("?") && !value.includes("#"), "Die Windows-Update-Richtlinie benötigt eindeutige HTTPS-Adressen.");
  return url;
}

export function assertWindowsUpdateProjectSource({ allowedPackageOrigin, manifestUrl, signatureUrl }) {
  const origin = httpsUrl(`${allowedPackageOrigin}/`);
  requirePolicy(origin.origin === allowedPackageOrigin && manifestUrl === `${origin.origin}${WINDOWS_UPDATE_PROJECT_MANIFEST_PATH}`
    && signatureUrl === `${origin.origin}${WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH}`,
  "Der geschützte Windows-Updatekanal benötigt die festen Pfade desselben Projektdienstes.");
}

export function decodeWindowsUpdatePolicy(bytes) {
  requirePolicy(bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= maxPolicyBytes,
    "Die Windows-Update-Richtlinie besitzt keine zulässige Größe.");
  const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const value = JSON.parse(json);
  const projectAuthentication = value && Object.hasOwn(value, "projectAuthentication");
  const lightroomArchive = value && Object.hasOwn(value, "lightroomCatalogArchive");
  requirePolicy(value && Object.keys(value).length === policyKeys.length + Number(Boolean(projectAuthentication)) + Number(Boolean(lightroomArchive))
    && policyKeys.every(key => Object.hasOwn(value, key)) && (!projectAuthentication || value.projectAuthentication === true)
    && value.schemaVersion === 1 && value.productId === productId && value.platform === "win32-x64" && value.channel === "stable"
    && Number.isSafeInteger(value.installedSequence) && value.installedSequence > 0,
  "Die Windows-Update-Richtlinie gehört nicht zu einer regulären Arten-Explorer-Ausgabe.");
  // Whitespace may be edited in the supplied file. Duplicate members and
  // alternate escaped spellings must not survive the release configuration.
  const compact = json.replace(/("(?:[^"\\]|\\[\s\S])*")|[ \t\r\n]+/g, (_, literal) => literal ?? "");
  requirePolicy(compact === JSON.stringify(value), "Die Windows-Update-Richtlinie ist mehrdeutig.");

  const origin = httpsUrl(`${value.allowedPackageOrigin}/`);
  const manifest = httpsUrl(value.manifestUrl);
  const signature = httpsUrl(value.signatureUrl);
  requirePolicy(origin.origin === value.allowedPackageOrigin && manifest.origin === origin.origin && signature.origin === origin.origin
    && manifest.pathname !== "/" && signature.pathname !== "/" && manifest.href !== signature.href,
  "Die Updatebeschreibung und ihre Signatur müssen getrennte Dateien an der freigegebenen Quelle sein.");
  if (projectAuthentication) assertWindowsUpdateProjectSource(value);
  if (lightroomArchive) {
    const archive = value.lightroomCatalogArchive;
    requirePolicy(projectAuthentication && archive && Object.keys(archive).length === 2
      && typeof archive.projectId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(archive.projectId)
      && typeof archive.uncPath === "string" && /^[\\]{2}[a-z0-9][a-z0-9.-]*(?:\\[a-z0-9][a-z0-9_-]*){2,8}$/iu.test(archive.uncPath),
    "Die Lightroom-Katalogablage benötigt eine Projektkennung und einen eindeutigen privaten Windows-Netzwerkpfad.");
    Object.freeze(archive);
  }
  const pem = typeof value.publicKeyPem === "string" && value.publicKeyPem.replaceAll("\r\n", "\n");
  requirePolicy(pem && /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=]+\n-----END PUBLIC KEY-----\n?$/.test(pem),
    "Die Windows-Update-Richtlinie benötigt einen öffentlichen Ed25519-Schlüssel.");
  const key = createPublicKey(pem);
  const publicKeyPem = key.export({ format: "pem", type: "spki" });
  requirePolicy(key.type === "public" && key.asymmetricKeyType === "ed25519" && publicKeyPem === `${pem.trimEnd()}\n`,
    "Die Windows-Update-Richtlinie benötigt einen eindeutigen öffentlichen Ed25519-Schlüssel.");
  return Object.freeze({ ...value, publicKeyPem });
}

function samePath(a, b) {
  return typeof a === "string" && typeof b === "string"
    && (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
}

function ordinaryPath(filename) {
  return typeof filename === "string" && path.isAbsolute(filename) && filename === path.resolve(filename)
    && filename !== path.parse(filename).root && !filename.includes("\0")
    && (process.platform !== "win32" || /^[a-z]:\\/i.test(filename)
      && filename.slice(3).split("\\").every(part => part.length && !/[\u0000-\u001f:<>"|?*]|[. ]$/.test(part)));
}

async function ordinaryFile(filename) {
  requirePolicy(ordinaryPath(filename), "Die Windows-Update-Richtlinie benötigt einen eindeutigen lokalen Pfad.");
  const file = await lstat(filename, { bigint: true });
  requirePolicy(file.isFile() && file.nlink === 1n, "Eine verknüpfte Windows-Update-Datei ist unzulässig.");
  for (let directory = path.dirname(filename);;) {
    requirePolicy((await lstat(directory)).isDirectory(), "Ein verknüpfter Windows-Update-Ordner ist unzulässig.");
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  requirePolicy(samePath(filename, await realpath(filename)), "Eine umgeleitete Windows-Update-Datei ist unzulässig.");
  return file;
}

function sameFile(first, second) {
  return second.isFile() && second.nlink === 1n && first.dev === second.dev && first.ino === second.ino
    && first.size === second.size && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

async function readBoundFile(filename, maximumBytes) {
  const first = await ordinaryFile(filename);
  requirePolicy(first.size > 0n && first.size <= BigInt(maximumBytes), "Eine Windows-Update-Datei besitzt keine zulässige Größe.");
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const changed = "Eine gebundene Windows-Update-Datei wurde während der Prüfung verändert.";
  try {
    requirePolicy(sameFile(first, await handle.stat({ bigint: true })), changed);
    const buffer = Buffer.alloc(Number(first.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    requirePolicy(offset === Number(first.size) && sameFile(first, await handle.stat({ bigint: true }))
      && sameFile(first, await ordinaryFile(filename)), changed);
    return { bytes: buffer.subarray(0, offset), identity: first };
  } finally { await handle.close(); }
}

export async function readWindowsUpdatePolicyFile(filename) {
  const { bytes } = await readBoundFile(filename, maxPolicyBytes);
  return decodeWindowsUpdatePolicy(bytes);
}

/** For a package or an installed tree, only trust the exact manifest entry. */
export async function readManifestWindowsUpdatePolicy({ root, manifest }) {
  const matches = manifest.files.filter(entry => typeof entry?.path === "string" && entry.path.toLowerCase() === WINDOWS_UPDATE_POLICY_PATH);
  if (matches.length === 0) return null;
  const [entry] = matches;
  requirePolicy(matches.length === 1 && manifest.preview === false && entry.path === WINDOWS_UPDATE_POLICY_PATH && entry.kind === "program"
    && Number.isSafeInteger(entry.bytes) && entry.bytes > 0 && entry.bytes <= maxPolicyBytes && sha256.test(entry.sha256 || ""),
  "Die Windows-Update-Richtlinie besitzt keine gültige Bindung an das reguläre Installationspaket.");
  const { bytes } = await readBoundFile(path.join(root, WINDOWS_UPDATE_POLICY_PATH), maxPolicyBytes);
  requirePolicy(bytes.length === entry.bytes && digest(bytes) === entry.sha256,
    "Die Windows-Update-Richtlinie stimmt nicht mit dem Installationsnachweis überein.");
  return decodeWindowsUpdatePolicy(bytes);
}

export async function readInstalledWindowsUpdatePolicy({ installRoot } = {}) {
  if (!ordinaryPath(installRoot)) return null;
  try {
    const filename = path.join(installRoot, "installation.json");
    const receipt = await readBoundFile(filename, maxReceiptBytes);
    const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(receipt.bytes));
    if (manifest?.schemaVersion !== 1 || manifest.productId !== productId || manifest.status !== "installed"
      || manifest.nativeRegistration !== "registered-current-user" || manifest.preview !== false
      || !samePath(manifest.base, installRoot) || !Array.isArray(manifest.files)) return null;
    const policy = await readManifestWindowsUpdatePolicy({ root: installRoot, manifest });
    if (!policy || !sameFile(receipt.identity, await ordinaryFile(filename))) return null;
    return Object.freeze(Object.defineProperty({ ...policy }, "installationSha256", { value: digest(receipt.bytes) }));
  } catch { return null; }
}
