import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { assertNoTempLinks } from "../temp-session.mjs";

export const WINDOWS_UPDATE_STAGE_PREFIX = "fn-windows-update-";
export const WINDOWS_UPDATE_SETUP_NAME = "Arten-Explorer-Setup.exe";
export const WINDOWS_UPDATE_STAGE_RECEIPT = ".fn-windows-update-stage.json";
const stageName = /^fn-windows-update-[a-z0-9]{6}$/i;
const fileFields = ["dev", "ino", "size", "mtimeNs", "ctimeNs"];
const directoryFields = ["dev", "ino"];
const maxReceiptBytes = 8192;
const maxPackageBytes = 4 * 1024 ** 3;

export function isWindowsUpdateStagePath(value) {
  return typeof value === "string" && path.isAbsolute(value) && path.resolve(value) === value
    && path.parse(value).root !== value && !value.includes("\0")
    && (process.platform !== "win32" || /^[a-z]:\\/i.test(value) && !value.slice(3).includes(":"));
}

function installationBinding(installRoot) {
  const canonical = process.platform === "win32" ? installRoot.toLowerCase() : installRoot;
  return createHash("sha256").update(canonical).digest("hex");
}

function identity(stat, fields) {
  return Object.fromEntries(fields.map(field => [field, stat[field].toString()]));
}

function sameIdentity(record, stat, fields) {
  return record && Object.keys(record).length === fields.length && stat.ino !== 0n
    && fields.every(field => record[field] === stat[field].toString());
}

export function makeWindowsUpdateStageReceipt({ installRoot, installedSequence, release, rootStat, stageStat, fileStat }) {
  // A volume without stable file identities still supports installation. Its
  // download is left alone on later starts rather than adopted by path alone.
  if ([rootStat, stageStat, fileStat].some(stat => stat.ino === 0n)) return null;
  return `${JSON.stringify({ schemaVersion: 1, owner: "fn-windows-update", installation: installationBinding(installRoot),
    installedBefore: installedSequence, sequence: release.sequence, bytes: release.package.bytes, sha256: release.package.sha256,
    root: identity(rootStat, directoryFields), stage: identity(stageStat, directoryFields), file: identity(fileStat, fileFields) })}\n`;
}

async function directoryStat(root, folder = root) {
  await assertNoTempLinks(root, folder);
  const stat = await lstat(folder, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Die Windows-Updateablage ist kein gewöhnliches Verzeichnis.");
  return stat;
}

async function readOwnershipReceipt(stagingRoot) {
  const file = path.join(stagingRoot, WINDOWS_UPDATE_STAGE_RECEIPT);
  await assertNoTempLinks(stagingRoot, file);
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n || stat.size < 1n || stat.size > BigInt(maxReceiptBytes)) return null;
  const fingerprint = identity(stat, fileFields);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let bytes;
  try {
    if (!sameIdentity(fingerprint, await handle.stat({ bigint: true }), fileFields)) return null;
    const buffer = Buffer.alloc(Number(stat.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== Number(stat.size) || !sameIdentity(fingerprint, await handle.stat({ bigint: true }), fileFields)) return null;
    bytes = buffer.subarray(0, offset).toString("utf8");
  } finally { await handle.close(); }
  const receipt = JSON.parse(bytes);
  return bytes === `${JSON.stringify(receipt)}\n` ? { receipt, file, fingerprint } : null;
}

async function matchesPackage(stagingRoot, packagePath, { file, bytes, sha256 }, signal) {
  await assertNoTempLinks(stagingRoot, packagePath);
  const current = await lstat(packagePath, { bigint: true });
  if (!current.isFile() || current.nlink !== 1n || current.size !== BigInt(bytes) || !sameIdentity(file, current, fileFields)) return false;
  const handle = await open(packagePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameIdentity(file, await handle.stat({ bigint: true }), fileFields)) return false;
    const hash = createHash("sha256");
    let received = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, end: bytes })) {
      signal?.throwIfAborted();
      received += chunk.length;
      if (received > bytes) return false;
      hash.update(chunk);
    }
    return received === bytes && hash.digest("hex") === sha256 && sameIdentity(file, await handle.stat({ bigint: true }), fileFields);
  } finally { await handle.close(); }
}

/** Reclaim only this Explorer profile's downloads at or below its confirmed installed release. */
export async function cleanupInstalledWindowsUpdateStages({ downloadRoot, installRoot, installedSequence, signal } = {}) {
  const result = { removedStages: 0, removedBytes: 0, skippedStages: 0 };
  if (!isWindowsUpdateStagePath(downloadRoot) || !isWindowsUpdateStagePath(installRoot)
    || !Number.isSafeInteger(installedSequence) || installedSequence <= 0) return result;
  signal?.throwIfAborted();
  const rootStat = await directoryStat(downloadRoot).catch(() => null);
  if (!rootStat) return result;
  const owner = installationBinding(installRoot);
  for (const name of await readdir(downloadRoot).catch(() => [])) {
    if (!stageName.test(name)) continue;
    signal?.throwIfAborted();
    const stagingRoot = path.join(downloadRoot, name), packagePath = path.join(stagingRoot, WINDOWS_UPDATE_SETUP_NAME);
    try {
      const stageStat = await directoryStat(downloadRoot, stagingRoot);
      const marker = await readOwnershipReceipt(stagingRoot);
      const receipt = marker?.receipt;
      if (!receipt || Object.keys(receipt).length !== 10 || receipt.schemaVersion !== 1
        || receipt.owner !== "fn-windows-update" || receipt.installation !== owner
        || !Number.isSafeInteger(receipt.installedBefore) || receipt.installedBefore < 1 || !Number.isSafeInteger(receipt.sequence)
        || receipt.sequence <= receipt.installedBefore || receipt.sequence > installedSequence
        || !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0 || receipt.bytes > maxPackageBytes
        || !/^[a-f0-9]{64}$/.test(receipt.sha256) || !sameIdentity(receipt.root, rootStat, directoryFields)
        || !sameIdentity(receipt.stage, stageStat, directoryFields)) {
        result.skippedStages++;
        continue;
      }
      const files = await readdir(stagingRoot);
      const hasPackage = files.includes(WINDOWS_UPDATE_SETUP_NAME);
      if (!files.includes(WINDOWS_UPDATE_STAGE_RECEIPT) || files.length !== (hasPackage ? 2 : 1)
        || hasPackage && !await matchesPackage(stagingRoot, packagePath, receipt, signal)) {
        result.skippedStages++;
        continue;
      }
      // Revalidate parent identities and known names immediately before touching
      // any file. Never walk into or remove an unexpected directory entry.
      if (!sameIdentity(receipt.root, await directoryStat(downloadRoot), directoryFields)
        || !sameIdentity(receipt.stage, await directoryStat(downloadRoot, stagingRoot), directoryFields)
        || JSON.stringify(files.sort()) !== JSON.stringify((await readdir(stagingRoot)).sort())) throw new Error("Stage changed.");
      await assertNoTempLinks(stagingRoot, marker.file);
      const markerStat = await lstat(marker.file, { bigint: true });
      if (!markerStat.isFile() || markerStat.nlink !== 1n || !sameIdentity(marker.fingerprint, markerStat, fileFields)) throw new Error("Receipt changed.");
      signal?.throwIfAborted();
      if (hasPackage) {
        await assertNoTempLinks(stagingRoot, packagePath);
        const packageStat = await lstat(packagePath, { bigint: true });
        if (!packageStat.isFile() || packageStat.nlink !== 1n || !sameIdentity(receipt.file, packageStat, fileFields)) throw new Error("Package changed.");
        signal?.throwIfAborted();
        await unlink(packagePath);
        result.removedBytes += receipt.bytes;
      }
      await assertNoTempLinks(stagingRoot, marker.file);
      if (!sameIdentity(marker.fingerprint, await lstat(marker.file, { bigint: true }), fileFields)) throw new Error("Receipt changed.");
      await unlink(marker.file);
      if (!sameIdentity(receipt.stage, await directoryStat(downloadRoot, stagingRoot), directoryFields)) throw new Error("Stage changed.");
      await rmdir(stagingRoot);
      result.removedStages++;
    } catch {
      signal?.throwIfAborted();
      // Missing, locked, replaced or foreign entries are available for later
      // inspection. In particular, do not remove the receipt when unlink fails.
      result.skippedStages++;
    }
  }
  return result;
}
