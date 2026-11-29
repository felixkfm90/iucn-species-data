import { fileURLToPath } from "node:url";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import {
  isAllowedArtifactPath,
  listPublicCatalogFiles,
  listPublicSpeciesAliasFiles,
  listPublishableSourceFiles,
  normalizeArtifactPath,
  PAGE_GENERATED_FILES,
} from "./pages-artifact-policy.mjs";
import { decodePublicAppCatalogManifest, decodePublicAppCatalogPayload } from "../species-explorer/species-content/public-app-catalog.mjs";
import { readWorkingEditorialRelease, validateWorkingEditorialRelease } from "../species-explorer/species-content/working-editorial-catalog.mjs";

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

export async function validatePagesArtifact({
  repoRoot = process.cwd(),
  artifactRoot = path.join(repoRoot, "_site"),
  verifyPublishedCatalog = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const errors = [];
  const actualFiles = await collectArtifactFiles(artifactRoot, errors);
  const expectedFiles = new Set([
    ...(await listPublishableSourceFiles(repoRoot)),
    ...PAGE_GENERATED_FILES,
  ]);
  const actualSet = new Set(actualFiles);

  for (const relativePath of actualFiles) {
    if (!isAllowedArtifactPath(relativePath)) {
      errors.push(`Nicht freigegebene Datei im Pages-Artefakt: ${relativePath}`);
    }
  }
  for (const relativePath of expectedFiles) {
    if (!actualSet.has(relativePath)) errors.push(`Erwartete Pages-Datei fehlt: ${relativePath}`);
  }
  for (const relativePath of actualSet) {
    if (!expectedFiles.has(relativePath)) errors.push(`Unerwartete Pages-Datei: ${relativePath}`);
  }
  let catalogFiles = [];
  try { catalogFiles = await listPublicCatalogFiles(artifactRoot); }
  catch (error) { errors.push(`Ungültiger App-Katalog im Pages-Artefakt: ${error.message}`); }
  try {
    for (const file of await listPublicSpeciesAliasFiles(artifactRoot)) {
      const [source, published] = await Promise.all([readFile(path.join(repoRoot, file)), readFile(path.join(artifactRoot, file))]);
      if (!source.equals(published)) errors.push("Das Artadressenregister im Pages-Artefakt weicht von der geprüften Quelle ab.");
    }
  } catch (error) { errors.push(`Ungültige Artadressen oder frühere Medienpfade im Pages-Artefakt: ${error.message}`); }
  let catalogContinuity;
  if (verifyPublishedCatalog && errors.length === 0) {
    try { catalogContinuity = await checkPublishedCatalog(artifactRoot, catalogFiles, fetchImpl); }
    catch (error) { errors.push(`Öffentlicher App-Katalog kann nicht freigegeben werden: ${error.message}`); }
  }

  return {
    ok: errors.length === 0,
    artifactRoot,
    expectedFileCount: expectedFiles.size,
    actualFileCount: actualFiles.length,
    errors,
    ...(catalogContinuity && { catalogContinuity }),
  };
}

async function checkPublishedCatalog(artifactRoot, catalogFiles, fetchImpl) {
  if (catalogFiles.length !== 2) throw new Error("Der App-Katalog fehlt im Pages-Artefakt.");
  const [manifestPath, payloadPath] = catalogFiles;
  const manifest = decodePublicAppCatalogManifest(await readFile(path.join(artifactRoot, manifestPath)));
  const source = await readWorkingEditorialRelease(fetchImpl);
  if (source.kind !== "public-release") throw new Error("Der aktuell veröffentlichte App-Katalog konnte nicht bestätigt werden.");
  const published = source.manifest;
  if (manifest.catalogSha256 !== published.catalogSha256) {
    if (Date.parse(manifest.generatedAt) <= Date.parse(published.generatedAt)) {
      throw new Error(`Der Kandidat mit ${manifest.speciesCount} Arten ist älter oder gleich alt wie die andere veröffentlichte Fassung mit ${published.speciesCount} Arten. Bitte vom aktuellen GitHub-Stand bauen.`);
    }
    const candidate = decodePublicAppCatalogPayload(await readFile(path.join(artifactRoot, payloadPath)), manifest);
    const candidateIds = new Set(candidate.species.map(species => species.id));
    const missing = validateWorkingEditorialRelease(source).species.filter(species => !candidateIds.has(species.id)).map(species => species.id);
    if (missing.length > 0) throw new Error(`Veröffentlichte Arten fehlen im neuen Katalog: ${missing.sort().join(", ")}.`);
  }
  return { publishedSha256: published.catalogSha256, candidateSha256: manifest.catalogSha256,
    publishedSpeciesCount: published.speciesCount, candidateSpeciesCount: manifest.speciesCount };
}

async function collectArtifactFiles(artifactRoot, errors) {
  const rootInfo = await lstat(artifactRoot).catch(() => null);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) {
    errors.push(`Pages-Artefakt fehlt oder ist kein reguläres Verzeichnis: ${artifactRoot}`);
    return [];
  }

  const files = [];
  await walk(artifactRoot, artifactRoot, files, errors);
  return files.sort((left, right) => left.localeCompare(right, "en"));
}

async function walk(root, currentDir, files, errors) {
  for (const entry of await readdir(currentDir, { withFileTypes: true })) {
    const fullPath = path.join(currentDir, entry.name);
    const relativePath = normalizeArtifactPath(path.relative(root, fullPath));
    if (entry.isSymbolicLink()) {
      errors.push(`Symbolischer Link im Pages-Artefakt: ${relativePath}`);
    } else if (entry.isDirectory()) {
      await walk(root, fullPath, files, errors);
    } else if (entry.isFile()) {
      files.push(relativePath);
    } else {
      errors.push(`Nicht unterstützter Eintrag im Pages-Artefakt: ${relativePath}`);
    }
  }
}

if (isCli) {
  const repoRootArg = process.argv.find((arg) => arg.startsWith("--repo-root="));
  const artifactRootArg = process.argv.find((arg) => arg.startsWith("--artifact-root="));
  const repoRoot = path.resolve(repoRootArg ? repoRootArg.slice("--repo-root=".length) : process.cwd());
  const artifactRoot = path.resolve(
    artifactRootArg ? artifactRootArg.slice("--artifact-root=".length) : path.join(repoRoot, "_site"),
  );
  const result = await validatePagesArtifact({ repoRoot, artifactRoot, verifyPublishedCatalog: process.argv.includes("--verify-published-catalog") });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
