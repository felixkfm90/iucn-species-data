import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { inspectJpeg, inspectWebp } from "../../scripts/image-header.mjs";
import { inspectCompleteMp3Buffer } from "../../scripts/audio-format.mjs";
import { assetBackupFileNames } from "../asset-backups.mjs";
import { check, ProjectError } from "./errors.mjs";
import { preparedFile } from "./manual-species-media-preparer.mjs";
import { NORMAL_MEDIA_LIMITS } from "./normal-media.mjs";
import { digest, transportJson } from "./security.mjs";

const candidates = {
  map: { legacy: null, inspections: { "map.jpg": inspectJpeg } },
  portrait: { legacy: /^portrait(?:-deleted)?-\d{8}T\d{6}Z-[0-9a-f]{8}$/, inspections: { "portrait.webp": inspectWebp } },
  sound: { legacy: /^sound(?:-deleted|-rejected)?-\d{8}T\d{6}Z-[0-9a-f]{8}$/, inspections: { "sound.mp3": inspectCompleteMp3Buffer, "spectrogram.webp": inspectWebp } },
};
const sha256 = /^[a-f0-9]{64}$/;
const jsonLimit = 256 * 1024;
const archiveManifestName = "archiv-manifest.json";
const archiveIdentityName = "art-identitaeten.json";
const object = value => value && typeof value === "object" && !Array.isArray(value);
const key = value => typeof value === "string" ? value.trim().normalize("NFC").toLocaleLowerCase("de") : "";
const scientificName = ({ genus, species }) => `${genus} ${species}`;
const names = new Intl.Collator("de");
const fileIdentity = (left, right) => left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
const fileUnchanged = (left, right) => fileIdentity(left, right) && right.isFile() && right.nlink === 1n
  && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
const usable = condition => check(condition, 409, "local_media_archive_unverified",
  "Die frühere lokale Mediensicherung ist unvollständig, wurde geändert oder lässt sich dieser Art nicht eindeutig zuordnen.");

function json(bytes) {
  try {
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const value = JSON.parse(content);
    usable(object(value));
    return { content, value };
  } catch (error) { if (error instanceof ProjectError) throw error; usable(false); }
}

function byteLimit(slot) {
  if (slot.endsWith(".json")) return jsonLimit;
  return slot === "sound.mp3" ? NORMAL_MEDIA_LIMITS.soundBytes : NORMAL_MEDIA_LIMITS.imageBytes;
}

async function directoryChain(directory) {
  const root = path.parse(directory).root;
  let current = root;
  const parts = directory.slice(root.length).split(path.sep).filter(Boolean), output = [];
  for (const part of ["", ...parts]) {
    if (part) current = path.join(current, part);
    const info = await fs.lstat(current, { bigint: true });
    usable(info.isDirectory() && !info.isSymbolicLink() && await fs.realpath(current) === current);
    output.push({ directory: current, info });
  }
  return output;
}

async function statFile(file, maxBytes = byteLimit(path.basename(file))) {
  const info = await fs.lstat(file, { bigint: true });
  usable(info.isFile() && !info.isSymbolicLink() && info.nlink === 1n && info.size > 0n
    && info.size <= BigInt(maxBytes));
  return info;
}

async function readMember(file, info) {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    usable(fileUnchanged(info, await handle.stat({ bigint: true })));
    const buffer = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      usable(bytesRead > 0);
      offset += bytesRead;
    }
    usable(fileUnchanged(info, await handle.stat({ bigint: true })));
    return buffer;
  } finally { await handle.close(); }
}

async function readArchiveIndex(directory, identitySha256) {
  await directoryChain(directory);
  const file = path.join(directory, archiveManifestName), info = await statFile(file);
  const bytes = await readMember(file, info);
  const manifestHash = digest(bytes);
  const { value } = json(bytes);
  usable(value.schemaVersion === 1 && value.kind === "Arten-Explorer local editorial archive copy"
    && Array.isArray(value.files));
  const members = new Map();
  for (const member of value.files) {
    usable(typeof member?.path === "string" && member.path.split("/").every(part => part && part !== "." && part !== ".."
      && !/[\\:\x00-\x1f]/.test(part)) && Number.isSafeInteger(member.bytes) && member.bytes >= 0
      && sha256.test(member.sha256 ?? "") && !members.has(member.path));
    members.set(member.path, member);
  }
  const identityFile = path.join(directory, archiveIdentityName), identityInfo = await statFile(identityFile);
  const identityBytes = await readMember(identityFile, identityInfo);
  usable(sha256.test(identitySha256 ?? "") && digest(identityBytes) === identitySha256);
  const { value: index } = json(identityBytes);
  usable(index.schemaVersion === 1 && index.archiveManifestSha256 === manifestHash && Array.isArray(index.species));
  const species = new Map(), assetNames = new Set();
  for (const entry of index.species) {
    usable(typeof entry?.id === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.id) && !species.has(entry.id)
      && key(entry.assetName) && !assetNames.has(key(entry.assetName)) && key(entry.german) && key(entry.genus) && key(entry.species));
    species.set(entry.id, entry);
    assetNames.add(key(entry.assetName));
  }
  const memberFor = (filename) => members.get(path.relative(directory, filename).split(path.sep).join("/"));
  return {
    hash: digest(transportJson([manifestHash, identitySha256])),
    editBackupIds: [...members.keys()].filter(name => /^backups\/[^/]+$/.test(name)).map(name => name.slice("backups/".length)),
    checkIdentity(record) {
      const entry = species.get(record.id);
      usable(entry?.assetName === record.assets.assetName && key(entry.german) === key(record.input.german)
        && key(entry.genus) === key(record.input.genus) && key(entry.species) === key(record.input.species));
    },
    checkSize(filename, size) { usable(memberFor(filename)?.bytes === Number(size)); },
    checkBytes(filename, buffer) {
      const member = memberFor(filename);
      usable(member?.bytes === buffer.length && member.sha256 === digest(buffer));
    },
    async verify() {
      usable(fileUnchanged(info, await statFile(file)) && fileUnchanged(identityInfo, await statFile(identityFile)));
    },
  };
}

function externalArchiveDirectory(value) {
  return typeof value === "string" && value === value.trim() && path.isAbsolute(value)
    && (process.platform !== "win32" || /^[a-z]:\\/i.test(value)) && !/^[\\/]{2}/.test(value)
    && !/[\x00-\x1f]/.test(value) && value === path.normalize(value) && value !== path.parse(value).root ? value : null;
}

export function createExternalEditBackupArchive({ archiveRoot, identitySha256 }) {
  if (archiveRoot === undefined) return null;
  const directory = externalArchiveDirectory(archiveRoot);
  return async () => {
    usable(directory);
    const index = await readArchiveIndex(directory, identitySha256);
    await index.verify();
    const root = path.join(directory, "backups");
    return {
      backupIds: index.editBackupIds,
      async read(backupId, { maxBytes, budget }) {
        usable(index.editBackupIds.includes(backupId));
        const chain = await directoryChain(root), file = path.join(root, backupId);
        const info = await statFile(file, maxBytes);
        index.checkSize(file, info.size);
        if (budget) {
          usable(info.size + 1n <= BigInt(budget.remaining));
          budget.remaining -= Number(info.size) + 1;
        }
        const buffer = await readMember(file, info);
        index.checkBytes(file, buffer);
        const after = await directoryChain(root);
        usable(chain.length === after.length && chain.every((entry, position) => fileIdentity(entry.info, after[position].info))
          && fileUnchanged(info, await statFile(file, maxBytes)));
        await index.verify();
        return buffer;
      },
    };
  };
}

async function readArchivedMember({ slot, file, info }, group, archiveIndex) {
  try {
    const buffer = await readMember(file, info), inspect = candidates[group].inspections[slot];
    archiveIndex?.checkBytes(file, buffer);
    if (inspect) usable(inspect(buffer)?.valid !== false);
    return { slot, buffer };
  } catch (error) { if (error instanceof ProjectError) throw error; usable(false); }
}

async function inspectPackage(directory, { artName, assetName, scientific, group, archiveIndex }) {
  const chain = await directoryChain(directory);
  const manifestFile = path.join(directory, "backup.json"), manifestInfo = await statFile(manifestFile);
  const manifestBytes = await readMember(manifestFile, manifestInfo);
  archiveIndex?.checkBytes(manifestFile, manifestBytes);
  const { value: manifest } = json(manifestBytes);
  usable(manifest.version === 1 && manifest.safeName === assetName && manifest.assetType === group
    && key(manifest.germanName) === key(artName) && sha256.test(manifest.sha256 ?? "")
    && (!Object.hasOwn(manifest, "scientificName") || key(manifest.scientificName) === key(scientific))
    && typeof manifest.createdAt === "string" && Number.isFinite(Date.parse(manifest.createdAt)));
  // Older sound replacements wrote the spectrum with the package but hashed only the MP3 and credits.
  const soundReplacement = group === "sound" && manifest.action === "replace";
  const slots = assetBackupFileNames(group).filter(slot => !soundReplacement || slot !== "spectrogram.webp");
  const files = await Promise.all(slots.map(async slot => {
    const file = path.join(directory, slot);
    const info = await statFile(file);
    archiveIndex?.checkSize(file, info.size);
    return { slot, file, info };
  }));
  const verify = async (additional = null) => {
    const after = await directoryChain(directory);
    usable(chain.length === after.length && chain.every((entry, index) => entry.directory === after[index].directory
      && fileIdentity(entry.info, after[index].info)));
    usable(fileUnchanged(manifestInfo, await statFile(manifestFile)));
    for (const { file, info } of files) usable(fileUnchanged(info, await statFile(file)));
    if (additional) usable(fileUnchanged(additional.info, await statFile(additional.file)));
    await archiveIndex?.verify();
  };
  await verify();
  return { directory, manifest, manifestBytes, files, verify, soundReplacement, archiveIndex };
}

/** The read source is fixed at startup. A configured archive has its own manifest. */
export function createLocalMediaArchive({ repoRoot, archiveRoot, identitySha256 }) {
  const external = archiveRoot !== undefined, externalDirectory = externalArchiveDirectory(archiveRoot);
  const root = external ? externalDirectory && path.join(externalDirectory, "asset-backups")
    : path.join(repoRoot, "species-explorer", "asset-backups");
  async function find(record, group) {
    if (!Object.hasOwn(candidates, group)) return null;
    usable(root);
    const { assetName } = record.assets, artName = record.input.german, scientific = scientificName(record.input);
    usable(typeof assetName === "string" && assetName.length > 0 && assetName.length <= 180 && !/[\\/:*?"<>|\x00-\x1f]/.test(assetName)
      && !/(?:^\.{1,2}$|[. ]$)/.test(assetName) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(assetName));
    const base = path.join(root, assetName, group), legacy = candidates[group].legacy;
    try { await directoryChain(base); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
    const archiveIndex = external ? await readArchiveIndex(externalDirectory, identitySha256) : null;
    archiveIndex?.checkIdentity(record);
    const alternatives = [];
    if (legacy) {
      const handle = await fs.opendir(base);
      let scanned = 0;
      for await (const entry of handle) {
        usable(++scanned <= 128);
        if (entry.isDirectory() && legacy.test(entry.name)) alternatives.push(entry.name);
      }
    }
    const listed = [];
    for (const directory of [base, ...alternatives.sort(names.compare).map(item => path.join(base, item))]) {
      try { listed.push(await inspectPackage(directory, { artName, assetName, scientific, group, archiveIndex })); }
      catch (error) { if (!["ENOENT", "local_media_archive_unverified"].includes(error.code)) throw error; }
    }
    return listed.sort((left, right) => Date.parse(right.manifest.createdAt) - Date.parse(left.manifest.createdAt))[0] ?? null;
  }

  return Object.freeze({
    usesExternal: external,
    async describe(record, group) {
      try {
        const found = await find(record, group);
        return found ? { group, createdAt: found.manifest.createdAt } : null;
      } catch (error) {
        if (external || ["local_media_archive_unverified", "ENOENT", "EACCES", "EPERM", "ENOTDIR"].includes(error.code)) return null;
        throw error;
      }
    },
    async read(record, group) {
      let found;
      try { found = await find(record, group); }
      catch (error) { if (error instanceof ProjectError) throw error; usable(false); }
      usable(found);
      const { directory, manifest, manifestBytes, files, verify, soundReplacement, archiveIndex } = found;
      const buffers = await Promise.all(files.map(file => readArchivedMember(file, group, archiveIndex)));
      const matchesManifest = () => digest(Buffer.concat(buffers.map(({ buffer }) => buffer))) === manifest.sha256;
      const rebuildSpectrogram = soundReplacement && matchesManifest();
      let additional = null;
      try {
        if (soundReplacement && !rebuildSpectrogram) {
          const slot = "spectrogram.webp", file = path.join(directory, slot);
          additional = { slot, file, info: await statFile(file) };
          buffers.push(await readArchivedMember(additional, group, archiveIndex));
        }
        await verify(additional);
      } catch (error) { if (error instanceof ProjectError) throw error; usable(false); }
      usable(rebuildSpectrogram || matchesManifest());
      const metadata = Object.fromEntries(buffers.filter(({ slot }) => slot.endsWith(".json")).map(({ slot, buffer }) => {
        const { content, value } = json(buffer);
        usable(!value.scientific_name || key(value.scientific_name) === key(scientificName(record.input)));
        return [slot, { text: content, sha256: digest(buffer), bytes: buffer.length }];
      }));
      usable([manifest.override, manifest.spectrogramOverride].every(item => item == null || object(item)));
      const media = buffers.filter(({ slot }) => slot !== "portrait.json").map(({ slot, buffer }) => preparedFile(slot, buffer));
      // Older map proposals included an unverified current assessment. They must be prepared again.
      const proofType = group === "map" ? "local-media-archive-map-v2" : "local-media-archive";
      const sourceHash = digest(transportJson([proofType, record.id, record.assets.assetName, scientificName(record.input), group,
        ...(archiveIndex ? [archiveIndex.hash] : []), digest(manifestBytes), ...buffers.map(({ slot, buffer }) => [slot, digest(buffer)])]));
      return { media, metadata, sourceHash, rebuildSpectrogram, overrides: { ...(manifest.override && { [group]: manifest.override }),
        ...(group === "sound" && !rebuildSpectrogram && manifest.spectrogramOverride && { spectrogram: manifest.spectrogramOverride }) } };
    },
  });
}
