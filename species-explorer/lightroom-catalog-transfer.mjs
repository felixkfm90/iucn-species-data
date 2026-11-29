import { execFile } from "node:child_process";
import { constants, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { sha256File } from "./lightroom-search-storage.mjs";
import { availableTaxonomySpace } from "./taxonomy-space-budget.mjs";

const execute = promisify(execFile);
const manifestName = "fn-catalog-transfer.json";
const workReceiptName = "fn-catalog-workspace.json";
export const manualLightroomCatalogFolder = "Lightroom Katalog";
const workingSuffixes = [".lock", "-wal", "-shm", "-journal"];
const hash = /^[a-f0-9]{64}$/u;
const id = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const missing = error => error.code === "ENOENT";
const comparePath = (left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
const json = value => JSON.stringify(value);
const digest = value => createHash("sha256").update(json(value)).digest("hex");
const companion = name => name.slice(0, -".lrcat".length) + ".lrcat-data";
export function lightroomPreviewFolders(name) {
  const stem = name.slice(0, -".lrcat".length);
  return [`${stem} Previews.lrdata`, `${stem} Smart Previews.lrdata`];
}
const stampOf = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);

function absolute(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new Error("Ein absoluter Dateipfad ist erforderlich.");
  return path.resolve(value);
}

function safeName(value) {
  return typeof value === "string" && value.length > 0 && value !== "." && value !== ".."
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(value)
    && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/u.test(value);
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return !relative || !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

async function statMaybe(filename) {
  try { return await fs.lstat(filename, { bigint: true }); }
  catch (error) { if (!missing(error)) throw error; return null; }
}

async function directory(filename) {
  const stat = await statMaybe(filename);
  const resolved = stat?.isDirectory() && await fs.realpath(filename);
  if (!resolved || path.relative(filename, resolved)) throw new Error("Die Ablage muss ein vorhandener Ordner ohne Verknüpfung sein.");
}

async function windowsCatalogStatus(filename) {
  if (process.platform !== "win32") throw new Error("Die lokale Lightroom- und Laufwerksprüfung ist für Windows vorgesehen.");
  const script = "$ErrorActionPreference='Stop'; $drive=[System.IO.DriveInfo]::new($env:FN_CATALOG_TRANSFER_DRIVE); "
    + "$lr=@(Get-Process | Where-Object { $_.ProcessName -in 'Lightroom','Adobe Lightroom Classic' }); "
    + "@{local=($drive.IsReady -and $drive.DriveType -in 'Fixed','Removable'); lightroomOpen=($lr.Count -gt 0)} | ConvertTo-Json -Compress";
  const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, FN_CATALOG_TRANSFER_DRIVE: path.parse(filename).root }, windowsHide: true, timeout: 10000,
  });
  return JSON.parse(stdout);
}

async function collect(root, relative, entries) {
  const filename = path.join(root, relative);
  const stat = await fs.lstat(filename, { bigint: true });
  const stamp = stampOf(stat);
  if (stat.isDirectory()) {
    entries.push({ path: relative, kind: "directory", stamp });
    for (const name of await fs.readdir(filename)) {
      if (!safeName(name)) throw new Error("Eine Katalogdatei besitzt einen ungültigen Namen.");
      await collect(root, `${relative}/${name}`, entries);
    }
  } else if (stat.isFile() && Number.isSafeInteger(Number(stat.size))) {
    entries.push({ path: relative, kind: "file", bytes: Number(stat.size), stamp });
  } else throw new Error("Der Katalogbestand enthält eine Verknüpfung oder unzulässige Datei.");
}

async function catalogTree(filename) {
  const root = path.dirname(filename), name = path.basename(filename);
  if (!safeName(name) || !/\.lrcat$/iu.test(name)) throw new Error("Bitte die gewünschte .lrcat-Datei auswählen.");
  await directory(root);
  for (const suffix of workingSuffixes) {
    if (await statMaybe(filename + suffix)) throw new Error("Lightroom normal schließen. Neben dem Katalog liegen noch Arbeitsdateien.");
  }
  const entries = [];
  await collect(root, name, entries);
  if (entries[0].kind !== "file" || !entries[0].bytes) throw new Error("Die ausgewählte Katalogdatei ist leer oder ungültig.");
  const sidecar = companion(name);
  if (await statMaybe(path.join(root, sidecar))) await collect(root, sidecar, entries);
  return entries.sort(comparePath);
}

function body({ catalogId, baseRevision, catalogName, entries }) {
  return { schemaVersion: 1, catalogId, baseRevision, catalogName, entries };
}

function checkIdentity(catalogId, baseRevision) {
  if (typeof catalogId !== "string" || !id.test(catalogId)
    || baseRevision !== null && (typeof baseRevision !== "string" || !hash.test(baseRevision))) {
    throw new Error("Katalogkennung oder Ausgangsrevision ist ungültig.");
  }
}

async function readManifestBytes(filename) {
  const stat = await statMaybe(filename);
  if (!stat?.isFile() || stat.size < 1n || stat.size > 16n * 1024n ** 2n) {
    throw new Error("Die geprüfte Katalogfassung fehlt oder ist unvollständig.");
  }
  const expected = json(stampOf(stat));
  const same = value => value?.isFile() && json(stampOf(value)) === expected;
  const opened = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!same(await opened.stat({ bigint: true }))) throw new Error("Der Katalognachweis wurde beim Öffnen geändert.");
    const bytes = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await opened.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Der Katalognachweis wurde beim Lesen geändert.");
      offset += bytesRead;
    }
    if (!same(await opened.stat({ bigint: true })) || !same(await statMaybe(filename))) {
      throw new Error("Der Katalognachweis wurde beim Lesen geändert.");
    }
    return bytes;
  } finally { await opened.close(); }
}

function recordShape({ path, kind, bytes }) {
  return kind === "file" ? { path, kind, bytes } : { path, kind };
}

function checkManifest(value) {
  const { catalogName, catalogId, baseRevision, entries, revision } = value ?? {};
  checkIdentity(catalogId, baseRevision);
  if (value.schemaVersion !== 1 || !safeName(catalogName) || !/\.lrcat$/iu.test(catalogName) || !Array.isArray(entries)) {
    throw new Error("Die Katalogbeschreibung ist ungültig.");
  }
  const sidecar = companion(catalogName), known = new Map();
  for (const entry of entries) {
    const parts = typeof entry?.path === "string" ? entry.path.split("/") : [];
    if (!parts.length || !parts.every(safeName) || known.has(entry.path.toLowerCase())
      || entry.path !== catalogName && parts[0] !== sidecar
      || parts.length > 1 && known.get(parts.slice(0, -1).join("/").toLowerCase()) !== "directory"
      || !["file", "directory"].includes(entry.kind)
      || entry.path === catalogName && entry.bytes === 0
      || entry.kind === "file" && (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !hash.test(entry.sha256 ?? ""))) {
      throw new Error("Die Katalogbeschreibung enthält ungültige Dateieinträge.");
    }
    known.set(entry.path.toLowerCase(), entry.kind);
  }
  if (known.get(catalogName.toLowerCase()) !== "file" || revision !== digest(body(value))) {
    throw new Error("Die Katalogbeschreibung passt nicht zur angegebenen Revision.");
  }
  return value;
}

function needed(entries) {
  const bytes = entries.reduce((total, item) => item.kind === "file" ? total + item.bytes : total, 0);
  if (!Number.isSafeInteger(bytes)) throw new Error("Die Größe des Katalogstands ist nicht eindeutig bestimmbar.");
  return bytes;
}

function trackByteProgress(phase, total, onProgress) {
  if (!onProgress) return null;
  let bytes = 0;
  let lastPercent = 0;
  onProgress({ phase, bytes, total });
  return {
    add(count) {
      bytes += count;
      const percent = Math.floor(bytes / total * 100);
      if (percent > lastPercent && percent < 100) {
        lastPercent = percent;
        onProgress({ phase, bytes, total });
      }
    },
    finish() { onProgress({ phase, bytes: total, total }); },
  };
}

function companionKind(catalogName, entries) {
  return entries.find(entry => entry.path === companion(catalogName))?.kind ?? "absent";
}

function summary({ catalogName, catalogId, revision, baseRevision, entries }) {
  return { catalogId, revision, baseRevision, companion: companionKind(catalogName, entries), bytes: needed(entries) };
}

async function sourceReceipt(root, catalogName) {
  if (await statMaybe(path.join(root, manifestName))) {
    throw new Error("Das Übergabepaket zuerst als neue lokale Arbeitskopie bereitstellen.");
  }
  const filename = path.join(root, workReceiptName);
  if (!await statMaybe(filename)) return null;
  const receipt = checkManifest(JSON.parse((await readManifestBytes(filename)).toString("utf8")));
  if (receipt.catalogName !== catalogName) throw new Error("Die lokale Herkunftsquittung gehört zu einem anderen Katalog.");
  return receipt;
}

async function packageTree(packageRoot, manualFolder = false) {
  const parent = absolute(packageRoot);
  const root = path.join(parent, manualFolder ? manualLightroomCatalogFolder : "catalog");
  await directory(root);
  const manifestBytes = await readManifestBytes(path.join(manualFolder ? parent : root, manifestName));
  const manifest = checkManifest(JSON.parse(manifestBytes.toString("utf8")));
  const snapshot = await catalogTree(path.join(root, manifest.catalogName));
  const extras = manualFolder ? lightroomPreviewFolders(manifest.catalogName) : [manifestName];
  if (manualFolder) for (const name of extras) await directory(path.join(root, name));
  const expectedNames = [...extras, ...new Set(snapshot.map(entry => entry.path.split("/")[0]))].sort();
  if (json((await fs.readdir(root)).sort()) !== json(expectedNames)
    || json(snapshot.map(recordShape)) !== json(manifest.entries.map(recordShape))) {
    throw new Error("Dateien und Ordner der Katalogfassung weichen von ihrer Beschreibung ab.");
  }
  return { root, manifest, manifestBytes, snapshot, manualFolder };
}

async function packageRevision(packageRoot, expectedRevision, manualFolder) {
  if (typeof expectedRevision !== "string" || !hash.test(expectedRevision)) throw new Error("Die geprüfte Zielrevision muss ausgewählt werden.");
  const inspected = await packageTree(packageRoot, manualFolder);
  if (inspected.manifest.revision !== expectedRevision) throw new Error("Die bereitgestellte Katalogfassung passt nicht zur gewählten Revision.");
  return inspected;
}

async function copyFile(input, output, entry, expected, onBytes) {
  await directory(path.dirname(input));
  const current = await statMaybe(input);
  const same = stat => stat?.isFile() && json(stampOf(stat)) === json(entry.stamp);
  if (!same(current)) throw new Error("Eine Katalogdatei wurde vor dem Kopieren geändert.");
  const handle = await fs.open(input, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const checksum = createHash("sha256");
  let bytes = 0;
  try {
    if (!same(await handle.stat({ bigint: true }))) throw new Error("Eine Katalogdatei wurde beim Öffnen geändert.");
    async function* observe(chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        checksum.update(chunk);
        onBytes?.(chunk.length);
        yield chunk;
      }
    }
    await pipeline(handle.createReadStream({ autoClose: false }), observe, createWriteStream(output, { flags: "wx" }));
    if (!same(await handle.stat({ bigint: true })) || !same(await statMaybe(input))) {
      throw new Error("Eine Katalogdatei wurde während des Kopierens geändert.");
    }
  } finally { await handle.close(); }
  const sha256 = checksum.digest("hex");
  const pending = await fs.open(output, "r+");
  try { await pending.sync(); }
  finally { await pending.close(); }
  if (bytes !== entry.bytes || expected && sha256 !== expected || await sha256File(output, { onBytes }) !== sha256) {
    throw new Error("Die Prüfsumme der Katalogkopie stimmt nicht.");
  }
  return { ...recordShape(entry), sha256 };
}

export function createLightroomCatalogTransfer({ inspectDevice = windowsCatalogStatus, available = availableTaxonomySpace } = {}) {
  async function inspectLocal(filename) {
    const state = await inspectDevice(filename);
    if (state?.local !== true) throw new Error("Lightroom Classic benötigt für den Arbeitskatalog ein lokales Laufwerk.");
    return state;
  }

  async function ensureClosed(filename) {
    const state = await inspectLocal(filename);
    if (state.lightroomOpen !== false) throw new Error("Lightroom Classic bitte normal schließen. Der Prozessabschluss muss eindeutig sein.");
  }

  async function stage(destination, entries, write, { receiptName = manifestName, receiptBytes, folderName = "catalog" } = {}) {
    const target = absolute(destination);
    await directory(path.dirname(target));
    if (await available(target) < needed(entries)) throw new Error("Zu wenig freier Speicher für die geprüfte Katalogkopie.");
    await fs.mkdir(target);
    const pending = path.join(target, ".pending");
    await fs.mkdir(pending);
    const manifest = await write(pending);
    const marker = await fs.open(path.join(pending, receiptName), "wx");
    try { await marker.writeFile(receiptBytes ?? `${json(manifest)}\n`); await marker.sync(); }
    finally { await marker.close(); }
    await fs.rename(pending, path.join(target, folderName));
    return { ...manifest, catalogPath: path.join(target, folderName, manifest.catalogName) };
  }

  async function copyFiles(source, destination, entries, expected = [], onBytes) {
    const result = [];
    const bindings = new Map(expected.map(entry => [entry.path, entry]));
    for (const entry of entries) {
      const output = path.join(destination, entry.path);
      if (entry.kind === "directory") {
        await fs.mkdir(output);
        result.push(recordShape(entry));
      } else {
        result.push(await copyFile(path.join(source, entry.path), output, entry, bindings.get(entry.path)?.sha256, onBytes));
      }
    }
    return result;
  }

  async function copySealedFiles(packageRoot, pending, { root, manifest, manifestBytes, snapshot, manualFolder }, beforeCommit) {
    const entries = await copyFiles(root, pending, snapshot, manifest.entries);
    await beforeCommit?.();
    const current = await packageTree(packageRoot, manualFolder);
    if (json(current.snapshot) !== json(snapshot) || !current.manifestBytes.equals(manifestBytes)
      || json(entries) !== json(manifest.entries)) {
      throw new Error("Die bereitgestellte Katalogfassung hat sich während des Lesens geändert.");
    }
    return manifest;
  }

  return {
    async validateLocalDestination({ directory: workRoot, requireClosed = false, minimumBytes = 0 }) {
      const root = absolute(workRoot);
      await directory(root);
      if (requireClosed) await ensureClosed(root);
      else await inspectLocal(root);
      if (!Number.isSafeInteger(minimumBytes) || minimumBytes < 0) throw new Error("Die benötigte Größe der Katalogkopie ist nicht eindeutig.");
      if (minimumBytes && await available(root) < minimumBytes) throw new Error("Zu wenig freier Speicher für die geprüfte Katalogkopie.");
    },
    async inspectSource({ catalogPath }) {
      const filename = absolute(catalogPath);
      await ensureClosed(filename);
      const entries = await catalogTree(filename);
      const catalogName = path.basename(filename);
      const receipt = await sourceReceipt(path.dirname(filename), catalogName);
      return { catalogName, companion: companionKind(catalogName, entries),
        files: entries.filter(entry => entry.kind === "file").length, bytes: needed(entries),
        ...(receipt && { catalogId: receipt.catalogId, baseRevision: receipt.revision }) };
    },
    async prepare({ catalogPath, packageRoot, catalogId, baseRevision, allowMissingCompanion = false, onProgress }) {
      const filename = absolute(catalogPath), source = path.dirname(filename), catalogName = path.basename(filename), destination = absolute(packageRoot);
      if (inside(path.join(source, companion(catalogName)), destination)) {
        throw new Error("Das Übergabepaket muss außerhalb des Lightroom-Begleitordners liegen.");
      }
      await ensureClosed(filename);
      const snapshot = await catalogTree(filename);
      const receipt = await sourceReceipt(source, catalogName);
      const previous = receipt?.revision ?? null;
      const identity = catalogId ?? receipt?.catalogId;
      checkIdentity(identity, previous);
      if (receipt && receipt.catalogId !== identity || baseRevision !== undefined && baseRevision !== previous) {
        throw new Error("Katalogkennung oder Ausgangsrevision passt nicht zur lokalen Herkunftsquittung.");
      }
      const expectedCompanion = receipt ? companionKind(catalogName, receipt.entries) !== "absent" : allowMissingCompanion !== true;
      if (companionKind(catalogName, snapshot) === "absent" && expectedCompanion) {
        throw new Error("Der .lrcat-data-Begleitstand fehlt. Bitte seine Abwesenheit für diesen Katalog prüfen und ausdrücklich bestätigen.");
      }
      let progress;
      const written = await stage(destination, snapshot, async pending => {
        // Each file is streamed to the destination, then read back for its first checksum.
        progress = trackByteProgress("copy", needed(snapshot) * 2, onProgress);
        const entries = await copyFiles(source, pending, snapshot, [], progress?.add);
        await ensureClosed(filename);
        if (json(await catalogTree(filename)) !== json(snapshot) || json(await sourceReceipt(source, catalogName)) !== json(receipt)) {
          throw new Error("Der Lightroom-Katalog wurde während der Kopie geändert.");
        }
        const manifest = body({ catalogId: identity, baseRevision: previous, catalogName, entries });
        return checkManifest({ ...manifest, revision: digest(manifest) });
      });
      progress?.finish();
      return summary(written);
    },
    async inspectPackage({ packageRoot, manualFolder = false }) {
      const { manifest } = await packageTree(packageRoot, manualFolder);
      return summary(manifest);
    },
    async verify({ packageRoot, onProgress, manualFolder = false }) {
      const { root, manifest, manifestBytes, snapshot } = await packageTree(packageRoot, manualFolder);
      const progress = trackByteProgress("verify", needed(snapshot), onProgress);
      for (const entry of manifest.entries) if (entry.kind === "file"
        && await sha256File(path.join(root, entry.path), { onBytes: progress?.add }) !== entry.sha256) {
        throw new Error("Die Prüfsumme der bereitgestellten Katalogfassung stimmt nicht.");
      }
      const current = await packageTree(packageRoot, manualFolder);
      if (json(current.snapshot) !== json(snapshot) || !current.manifestBytes.equals(manifestBytes)) {
        throw new Error("Die bereitgestellte Katalogfassung hat sich während der Prüfung geändert.");
      }
      progress?.finish();
      return summary(manifest);
    },
    async copyArchivePackage({ packageRoot, destination, expectedRevision }) {
      const source = absolute(packageRoot), target = absolute(destination);
      if (inside(source, target) || inside(target, source)) {
        throw new Error("Archivquelle und Sicherungskopie benötigen getrennte Ordner.");
      }
      const inspected = await packageRevision(source, expectedRevision);
      const installed = await stage(target, inspected.snapshot, pending => copySealedFiles(source, pending, inspected),
        { receiptBytes: inspected.manifestBytes });
      return summary(installed);
    },
    async restore({ packageRoot, destination, expectedRevision, manualFolder = false }) {
      const inspected = await packageRevision(packageRoot, expectedRevision, manualFolder);
      const target = absolute(destination);
      if (inside(absolute(packageRoot), target)) throw new Error("Die lokale Arbeitskopie muss außerhalb des Übergabepakets liegen.");
      await ensureClosed(target);
      const installed = await stage(target, inspected.snapshot,
        pending => copySealedFiles(packageRoot, pending, inspected, () => ensureClosed(target)), {
          receiptName: workReceiptName, folderName: manualFolder ? manualLightroomCatalogFolder : "catalog",
        });
      return { ...summary(installed), catalogPath: installed.catalogPath };
    },
  };
}
