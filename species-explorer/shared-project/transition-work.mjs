import { lstat, opendir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const unknown = Object.freeze({ state: "unknown" });
const busy = Object.freeze({ state: "busy" });

async function readArea(read, countKeys, flagKeys = []) {
  try {
    const value = await read?.();
    if (value?.known === false) return unknown;
    if (value?.busy === true) return busy;
    if (value?.known !== true) return unknown;
    if (!countKeys.every(key => Number.isSafeInteger(value[key]) && value[key] >= 0)
      || !flagKeys.every(key => typeof value[key] === "boolean")) return unknown;
    return { state: "checked", ...Object.fromEntries([...countKeys, ...flagKeys].map(key => [key, value[key]])) };
  } catch {
    return unknown;
  }
}

/** Inventory only: do not open archive bytes, follow links, or infer restorability. */
export async function readLocalArchiveInventory(repoRoot, directory, entryType) {
  const root = resolve(repoRoot), target = resolve(directory), suffix = relative(root, target);
  if (!suffix || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)
    || !["files", "folders"].includes(entryType)) return { known: false };

  async function directoryIdentity() {
    const paths = [root];
    for (const part of suffix.split(sep)) paths.push(join(paths.at(-1), part));
    const identity = [];
    for (const path of paths) {
      const stat = await lstat(path, { bigint: true }).catch(error => {
        if (error.code === "ENOENT" && path === target) return null;
        throw error;
      });
      if (!stat) return { present: false, identity };
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Archivpfad ist kein verknüpfungsfreier Ordner.");
      identity.push(stat.dev, stat.ino);
      if (path === target) identity.push(stat.mtimeNs, stat.ctimeNs);
    }
    return { present: true, identity };
  }

  const before = await directoryIdentity();
  const counts = { known: true, [entryType]: 0, unclassified: 0 };
  if (before.present) {
    const entries = await opendir(target);
    for await (const entry of entries) {
      const recognized = !entry.isSymbolicLink() && (entryType === "folders" ? entry.isDirectory()
        : entry.isFile() && entry.name.toLowerCase().endsWith(".json"));
      counts[recognized ? entryType : "unclassified"]++;
    }
  }
  const after = await directoryIdentity();
  if (before.present !== after.present || before.identity.some((value, index) => value !== after.identity[index])) {
    return { known: false };
  }
  return counts;
}

/** Counts for the current Windows device. These observations do not authorize a stock switch. */
export async function readTransitionWork({
  readCreation, readTransfer, readLocalCaptions, readSharedCaptions, readArtPages, readLocalEditArchives, readLocalMediaArchives,
}) {
  const [creation, transfer, localCaptions, sharedCaptions, artPages, localEditArchives, localMediaArchives] = await Promise.all([
    readArea(readCreation, ["open"]),
    readArea(readTransfer, ["files", "species"], ["pending"]),
    readArea(readLocalCaptions, ["drafts", "approved", "review"]),
    readArea(readSharedCaptions, ["pending", "conflicts"]),
    readArea(readArtPages, ["pending", "localOnly", "conflicts", "unassigned"]),
    readArea(readLocalEditArchives, ["files", "unclassified"]),
    readArea(readLocalMediaArchives, ["folders", "unclassified"]),
  ]);
  return { creation, transfer, localCaptions, sharedCaptions, artPages, localEditArchives, localMediaArchives };
}
