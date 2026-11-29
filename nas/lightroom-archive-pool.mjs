import fs from "node:fs/promises";
import path from "node:path";
import { createLightroomCatalogTransfer } from "../species-explorer/lightroom-catalog-transfer.mjs";

const revision = /^[a-f0-9]{64}$/u;
const name = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const summaryFields = ["catalogId", "revision", "baseRevision", "bytes", "companion"];
const descriptorFields = [...summaryFields, "packageName"];

function absolute(filename) {
  if (typeof filename !== "string" || !path.isAbsolute(filename) || filename.includes("\0")) {
    throw new Error("Ein absoluter Lightroom-Archivpfad ist erforderlich.");
  }
  return path.resolve(filename);
}

function contains(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function assertSeparate(left, right) {
  if (contains(left, right) || contains(right, left)) {
    throw new Error("Lightroom-Archiv, Sicherungspool und Wiederherstellungsziel müssen getrennt sein.");
  }
}

function matches(pattern, value) {
  return typeof value === "string" && pattern.test(value);
}

export function validateLightroomArchiveDescriptor(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).length !== descriptorFields.length || !descriptorFields.every(key => Object.hasOwn(input, key))) {
    throw new Error("Der Lightroom-Archivnachweis ist ungültig.");
  }
  const descriptor = Object.fromEntries(descriptorFields.map(key => [key, input[key]]));
  if (!matches(name, descriptor.catalogId) || !matches(name, descriptor.packageName) || !matches(revision, descriptor.revision)
    || (descriptor.baseRevision !== null && !matches(revision, descriptor.baseRevision))
    || descriptor.baseRevision === descriptor.revision || !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes <= 0
    || !["absent", "file", "directory"].includes(descriptor.companion)) {
    throw new Error("Der Lightroom-Archivnachweis ist ungültig.");
  }
  return descriptor;
}

async function statMaybe(filename) {
  try { return await fs.lstat(filename, { bigint: true }); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}

async function directory(filename, before) {
  const first = await statMaybe(filename);
  const resolved = first?.isDirectory() && await fs.realpath(filename);
  const current = resolved && await statMaybe(filename);
  if (!current?.isDirectory() || path.relative(filename, resolved) || current.dev !== first.dev || current.ino !== first.ino
    || before && (current.dev !== before.dev || current.ino !== before.ino)) {
    throw new Error("Ein Lightroom-Archivordner fehlt, ist verknüpft oder wurde ausgetauscht.");
  }
  return current;
}

function assertSummary(actual, descriptor) {
  if (!actual || summaryFields.some(key => actual[key] !== descriptor[key])) {
    throw new Error("Das Lightroom-Archivpaket stimmt nicht mit dem gebundenen Katalogstand überein.");
  }
  return actual;
}

export function createLightroomArchivePool({ root, transfer = createLightroomCatalogTransfer() } = {}) {
  const poolRoot = absolute(root);
  const pendingByRevision = new Map();

  async function inspectEntry(packageRoot, descriptor, inspect) {
    const identity = await directory(packageRoot);
    const summary = assertSummary(await inspect({ packageRoot }), descriptor);
    await directory(packageRoot, identity);
    return summary;
  }

  async function ensureEntry(descriptor, sourceRoot, poolIdentity) {
    const target = path.join(poolRoot, descriptor.revision);
    if (await statMaybe(target)) {
      await inspectEntry(target, descriptor, transfer.inspectPackage);
      await directory(poolRoot, poolIdentity);
      return { copied: false };
    }
    const sourceIdentity = await directory(sourceRoot);
    const packageRoot = path.join(sourceRoot, descriptor.packageName);
    const staging = await fs.mkdtemp(path.join(poolRoot, ".pending-"));
    const stagingIdentity = await directory(staging);
    const copiedPackage = path.join(staging, "package");
    try {
      await inspectEntry(packageRoot, descriptor, transfer.inspectPackage);
      assertSummary(await transfer.copyArchivePackage({ packageRoot, destination: copiedPackage, expectedRevision: descriptor.revision }), descriptor);
      await directory(sourceRoot, sourceIdentity);
      await directory(poolRoot, poolIdentity);
      await directory(staging, stagingIdentity);
      const samePresentEntry = async () => {
        await inspectEntry(target, descriptor, transfer.inspectPackage);
        await directory(poolRoot, poolIdentity);
        return { copied: false };
      };
      if (await statMaybe(target)) return await samePresentEntry();
      try {
        await fs.rename(copiedPackage, target);
      } catch (error) {
        if (["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code) && await statMaybe(target)) return await samePresentEntry();
        throw error;
      }
      await inspectEntry(target, descriptor, transfer.inspectPackage);
      await directory(poolRoot, poolIdentity);
      return { copied: true };
    } finally {
      // Only this invocation's checked staging directory can be removed.
      await directory(poolRoot, poolIdentity);
      await directory(staging, stagingIdentity);
      await fs.rm(staging, { recursive: true, maxRetries: 3, retryDelay: 50 });
    }
  }

  return {
    async ensure({ descriptor: input, sourceArchiveRoot }) {
      const descriptor = validateLightroomArchiveDescriptor(input);
      const sourceRoot = absolute(sourceArchiveRoot);
      assertSeparate(poolRoot, sourceRoot);
      const poolIdentity = await directory(poolRoot);
      const inFlight = pendingByRevision.get(descriptor.revision);
      if (inFlight) {
        await inFlight;
        await inspectEntry(path.join(poolRoot, descriptor.revision), descriptor, transfer.inspectPackage);
        await directory(poolRoot, poolIdentity);
        return { copied: false };
      }
      const promise = ensureEntry(descriptor, sourceRoot, poolIdentity);
      pendingByRevision.set(descriptor.revision, promise);
      try { return await promise; }
      finally { pendingByRevision.delete(descriptor.revision); }
    },
    async verify({ descriptor: input }) {
      const descriptor = validateLightroomArchiveDescriptor(input);
      const poolIdentity = await directory(poolRoot);
      const verified = await inspectEntry(path.join(poolRoot, descriptor.revision), descriptor, transfer.verify);
      await directory(poolRoot, poolIdentity);
      return verified;
    },
    async restore({ descriptor: input, destination }) {
      const descriptor = validateLightroomArchiveDescriptor(input);
      const target = absolute(destination);
      assertSeparate(poolRoot, target);
      const poolIdentity = await directory(poolRoot);
      const packageRoot = path.join(poolRoot, descriptor.revision);
      await inspectEntry(packageRoot, descriptor, transfer.inspectPackage);
      const restored = assertSummary(await transfer.copyArchivePackage({ packageRoot, destination: target, expectedRevision: descriptor.revision }), descriptor);
      await directory(poolRoot, poolIdentity);
      return restored;
    },
  };
}
