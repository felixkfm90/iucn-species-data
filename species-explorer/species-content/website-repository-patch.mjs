import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateAssetOverridesSchema, validateMissingReportSchema, validateSpeciesDataSchema, validateSpeciesListSchema } from "../../scripts/data-schema.mjs";
import { syncProjectStatus } from "../../scripts/project-status.mjs";
import { checkPublicSpeciesSoundBinding } from "../../scripts/public-sound-binding.mjs";
import { validateProjectState } from "../../scripts/validate-project-state.mjs";
import { validateTaxonomyOverrideRegistry } from "../../scripts/taxonomy-overrides.mjs";
import { buildExplorerRevision } from "../explorer-model.mjs";
import { sanitizeAssetName } from "../species-model.mjs";
import { check } from "../shared-project/errors.mjs";
import { digest } from "../shared-project/security.mjs";
import { PUBLIC_SPECIES_ALIASES_FILE, safePublicAssetFolder, validatePublicSpeciesAliases } from "./public-identity.mjs";

const updateScript = fileURLToPath(new URL("../../update.mjs", import.meta.url));
const list = "species_list.json", data = "speciesData.json", overrides = "species-assets-overrides.json";
const assessments = "lastSavedAssessmentId.json", report = "fehlende_elemente_report.json";
const mapDocumentation = "docs/manual-map-overrides.md", taxonomyOverrides = "species-taxonomy-overrides.json";
const projectStatus = "docs/project-status.md";
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const coreFiles = [list, data, overrides, assessments, report, mapDocumentation];
const supportedAssets = ["map.jpg", "portrait.webp", "portrait.json", "sound.mp3", "credits.json", "spectrogram.webp"];
const managedOverrides = [["map", "map.jpg"], ["portrait", "portrait.webp"], ["sound", "sound.mp3"], ["spectrogram", "spectrogram.webp"]];
const normal = value => String(value ?? "").trim().toLocaleLowerCase("de");
const encode = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const decode = buffer => JSON.parse(buffer.toString("utf8"));
const inputSlug = row => normal(`${row.genus}${row.species}`);
const outputSlug = row => normal(row.URLSlug);
const equal = (a, b) => a === null || b === null ? a === b : a.equals(b);
const fileEvidence = bytes => ({ bytes: bytes.length, sha256: digest(bytes) });

async function plain(path, expected, missing = false) {
  let stat;
  try { stat = await lstat(path); } catch (error) {
    if (missing && error.code === "ENOENT") return null;
    throw error;
  }
  check(expected === "directory" ? stat.isDirectory() : stat.isFile(), 409, "website_repository_path", "Ein FN-Datenpfad ist keine reguläre Datei oder kein regulärer Ordner.");
  return stat;
}

async function currentBytes(root, path) {
  const file = join(root, path);
  if (path.startsWith("species-assets/")) {
    await plain(join(root, "species-assets"), "directory");
    if (!await plain(dirname(file), "directory", true)) return null;
  }
  return await plain(file, "file", true) ? readFile(file) : null;
}

function mergeRows(rows, entry, slugOf, nameOf, index, slug, safeName) {
  check(rows.every((row, i) => i === index || (slugOf(row) !== slug && normal(sanitizeAssetName(nameOf(row))) !== normal(safeName))),
    409, "website_repository_collision", "Eine andere Art verwendet bereits diese öffentliche Adresse oder diesen Medienordner.");
  return index < 0 ? [...rows, entry] : rows.map((row, i) => i === index ? { ...row, ...entry } : row);
}

function rebindRows(oldList, oldData, transfer, input, output) {
  const slug = outputSlug(output);
  const previous = transfer.previousIdentities ?? [];
  const owned = new Set([slug, transfer.speciesId, ...previous.map(identity => identity.slug)]);
  const indices = (rows, slugOf) => rows.flatMap((row, index) => owned.has(slugOf(row)) ? [index] : []);
  const sources = indices(oldList, inputSlug), generated = indices(oldData, outputSlug);
  check(sources.length <= 1 && generated.length === sources.length, 409, "website_repository_incomplete",
    "Die gemeinsame Art hat mehrere oder unvollständige Einträge in den FN-Dateien. Bitte die Zuordnung prüfen.");
  const [listIndex = -1] = sources, [dataIndex = -1] = generated;
  let before;
  if (listIndex >= 0) {
    const original = oldList[listIndex], previousOutput = oldData[dataIndex];
    const previousSlug = outputSlug(previousOutput), previousAssetFolder = sanitizeAssetName(previousOutput["Deutscher Name"]);
    check(previousSlug === inputSlug(original) && original.german === previousOutput["Deutscher Name"]
      && normal(`${original.genus} ${original.species}`) === normal(`${previousOutput.Genus} ${previousOutput.Species}`)
      && safePublicAssetFolder(previousAssetFolder), 409, "website_repository_incomplete",
    "Die bisherige FN-Artadresse und ihre Medienablage sind zwischen den FN-Dateien nicht eindeutig.");
    before = { slug: previousSlug, assetFolder: previousAssetFolder };
    if (previousSlug !== slug || previousAssetFolder !== transfer.safeName) {
      const historical = previous.find(identity => identity.slug === previousSlug && identity.assetFolder === previousAssetFolder
        && normal(identity.scientificName) === normal(`${original.genus} ${original.species}`));
      check(historical, 409, "website_repository_rename",
        "Die bisherige FN-Artadresse mit ihrem Medienordner gehört nicht zur bestätigten Namenshistorie dieser Art.");
      before.websiteUrl = historical.websiteUrl ?? transfer.websiteUrl;
    }
  }
  return { before, slug,
    mergedList: mergeRows(oldList, input, inputSlug, row => row.german, listIndex, slug, transfer.safeName),
    mergedData: mergeRows(oldData, output, outputSlug, row => row["Deutscher Name"], dataIndex, slug, transfer.safeName) };
}

function websiteMigration(aliases, previous, slug, assetFolder) {
  if (!previous || previous.slug === slug && previous.assetFolder === assetFolder) return { aliases };
  const transition = { previousSlug: previous.slug, previousAssetFolder: previous.assetFolder, slug, assetFolder };
  if (previous.slug === slug) return { aliases, transition };
  const known = Object.entries(aliases.species).filter(([id, item]) =>
    id === previous.slug || item.slug === previous.slug || item.aliases.includes(previous.slug));
  check(!known.length || known.length === 1 && known[0][1].slug === previous.slug,
    409, "website_repository_alias_changed", "Die bisherige FN-Adresse ist im öffentlichen Adressregister nicht mehr aktuell.");
  const [catalogId, recorded] = known[0] ?? [previous.slug, undefined];
  const previousUrl = recorded?.url ?? previous.websiteUrl;
  check(typeof previousUrl === "string", 409, "public_species_website_binding_required",
    "Vor dem Abgleich braucht die bisherige Artadresse einen bestätigten öffentlichen Website-Verweis.");
  let url;
  try {
    const target = new URL(previousUrl);
    check(target.pathname.split("/").at(-1) === previous.slug, 409, "public_species_website_binding_required",
      "Der bestätigte Website-Verweis passt nicht zur bisherigen FN-Artadresse.");
    target.pathname = `${target.pathname.slice(0, target.pathname.lastIndexOf("/") + 1)}${slug}`;
    url = target.href;
  } catch (error) {
    if (error.code) throw error;
    check(false, 409, "public_species_website_binding_required", "Die bisherige FN-Artadresse ist ungültig.");
  }
  const entry = { slug, url, catalogUrl: recorded?.catalogUrl ?? previousUrl,
    aliases: [...new Set([...(recorded?.aliases ?? []), previous.slug])].filter(id => id !== catalogId && id !== slug).sort() };
  const next = validatePublicSpeciesAliases({ ...aliases, species: withRecord(aliases.species, catalogId, entry) });
  return { aliases: next, transition: { ...transition, previousUrl, url, catalogUrl: entry.catalogUrl, catalogId } };
}

function command(binary, args, cwd, { diff = false, input } = {}) {
  const env = { ...process.env };
  if (binary === "git") {
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    env.GIT_CEILING_DIRECTORIES = dirname(resolve(cwd));
  }
  return new Promise((resolve, reject) => {
    const commandArgs = binary === "git" ? ["-c", "core.autocrlf=false", "-c", "core.eol=lf", ...args] : args;
    const child = execFile(binary, commandArgs, { cwd, env, encoding: "buffer", maxBuffer: 48 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (!error || diff && error.code === 1) resolve(stdout);
      else reject(new Error(`${binary === "git" ? "Git" : "FN-Datenprüfung"} hat die Übernahme angehalten. ${stderr?.toString("utf8").trim() || error.message}`, { cause: error }));
    });
    child.stdin.on("error", error => { if (error.code !== "EPIPE") reject(error); });
    child.stdin.end(input);
  });
}

async function writePaths(root, files) {
  await mkdir(root, { recursive: true });
  for (const [path, bytes] of files) {
    if (bytes === null) continue;
    const destination = join(root, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
  }
}

function withRecord(registry, key, record) {
  const value = { ...registry };
  if (record === undefined) delete value[key];
  else Object.defineProperty(value, key, { value: record, enumerable: true });
  return value;
}

function changeJson(original, value) {
  return original && JSON.stringify(decode(original)) === JSON.stringify(value) ? original : encode(value);
}

function rebindMapDocument(original, oldFolder, newFolder, germanName) {
  if (oldFolder === newFolder) return original;
  const previousPath = `\`species-assets/${oldFolder}/map.jpg\``;
  const nextPath = `\`species-assets/${newFolder}/map.jpg\``;
  const updated = original.toString("utf8").split(/(?<=\n)/u).map(line => {
    const cells = line.split("|");
    if (!line.startsWith("|") || cells[3]?.trim() !== previousPath) return line;
    cells[1] = ` ${germanName.replace(/\|/g, "/")} `;
    cells[2] = ` ${newFolder} `;
    cells[3] = ` ${nextPath} `;
    return cells.join("|");
  }).join("");
  return Buffer.from(updated);
}

async function assertSameFiles(repoRoot, files) {
  for (const [path, before] of files) {
    const current = await currentBytes(repoRoot, path);
    check(equal(current, before), 409, "website_repository_changed",
      "Die FN-Daten wurden seit der Vorschau geändert. Bitte die Website-Daten erneut vorbereiten.");
  }
}

/** Build and validate a Git worktree patch. Neither the live files nor the Git index are written. */
export async function prepareWebsiteRepositoryPatch({ repoRoot, scratchRoot, transfer }) {
  const { safeName, files } = transfer;
  const repositoryRevision = await buildExplorerRevision(repoRoot);
  const prefix = `species-assets/${safeName}/`;
  const assetPaths = supportedAssets.map(name => `${prefix}${name}`);
  const originals = new Map();
  for (const path of [...coreFiles, projectStatus, taxonomyOverrides, PUBLIC_SPECIES_ALIASES_FILE, ...assetPaths]) {
    originals.set(path, await currentBytes(repoRoot, path));
  }
  check(coreFiles.every(path => originals.get(path) !== null), 409, "website_repository_missing", "Der vollständige FN-Datenbestand fehlt auf diesem PC.");
  const oldList = decode(originals.get(list)), oldData = decode(originals.get(data));
  check(validateSpeciesListSchema(oldList).length === 0 && validateSpeciesDataSchema(oldData).length === 0,
    409, "website_repository_schema", "Die bestehenden FN-Artdaten sind ungültig. Bitte zuerst die Datenprüfung öffnen.");
  const [input] = decode(files.get(list)), [output] = decode(files.get(data));
  check(slugPattern.test(outputSlug(output)) && outputSlug(output) === inputSlug(input) && safePublicAssetFolder(safeName),
    409, "website_repository_incomplete", "Die neue Artadresse oder ihre Medienablage ist aus den FN-Daten nicht eindeutig ableitbar.");
  const { before, slug, mergedList, mergedData } = rebindRows(oldList, oldData, transfer, input, output);
  const aliasesPath = originals.get(PUBLIC_SPECIES_ALIASES_FILE);
  const oldAliases = validatePublicSpeciesAliases(aliasesPath ? decode(aliasesPath) : { version: 1, species: {} });
  for (const [id, record] of Object.entries(oldAliases.species)) {
    if (![id, record.slug, ...record.aliases].includes(slug)) continue;
    check(before && record.slug === before.slug, 409, "website_repository_collision",
      "Die neue FN-Adresse ist bereits für eine andere Art oder ihre Weiterleitung reserviert.");
  }
  const { aliases, transition } = websiteMigration(oldAliases, before, slug, safeName);
  const oldFolder = before?.assetFolder ?? safeName, moveFolder = oldFolder !== safeName;
  check(!moveFolder || normal(oldFolder) !== normal(safeName), 409, "website_repository_media_case_change",
    "Für einen Pfadwechsel muss sich der Medienordner auch ohne Groß- und Kleinschreibung unterscheiden. Die bisherige Dateiablage bleibt erreichbar.");
  const previousPrefix = `species-assets/${oldFolder}/`;
  const oldOverrides = decode(originals.get(overrides)), oldAssessments = decode(originals.get(assessments));
  let nextAliases = aliases;
  if (!before || moveFolder) {
    const existingFolder = await plain(join(repoRoot, "species-assets", safeName), "directory", true);
    const occupiedFolder = existingFolder ? await readdir(join(repoRoot, "species-assets", safeName)) : [];
    const retainedName = Object.keys(aliases.media ?? {}).find(folder => normal(folder) === normal(safeName));
    const retained = retainedName && aliases.media[retainedName];
    const ownsRetained = retainedName === safeName && moveFolder && retained?.folder === oldFolder
      && transfer.previousIdentities.some(identity => identity.assetFolder === safeName);
    check(!Object.hasOwn(oldOverrides.assets, safeName) && !Object.hasOwn(oldAssessments, safeName)
      && (retained ? ownsRetained : occupiedFolder.length === 0),
    409, "website_repository_media_collision", "Der Zielordner für die Artmedien enthält bereits andere Dateien oder Registrierungen.");
    if (ownsRetained) {
      check(occupiedFolder.length === Object.keys(retained.files).length && occupiedFolder.every(name => {
        const bytes = originals.get(`${prefix}${name}`), expected = retained.files[name];
        return bytes && expected && bytes.length === expected.bytes && digest(bytes) === expected.sha256;
      }), 409, "website_repository_media_changed", "Der frühere Zielordner passt nicht mehr zu seinen geprüften öffentlichen Dateien.");
    }
  }
  if (moveFolder) {
    const oldAssetDirectory = join(repoRoot, "species-assets", oldFolder);
    const oldFiles = (await plain(oldAssetDirectory, "directory", true)) ? await readdir(oldAssetDirectory) : [];
    check(oldFiles.every(name => supportedAssets.includes(name)), 409, "website_repository_media_collision",
      "Im bisherigen Artmedienordner liegen zusätzliche Dateien. Bitte die Ablage vor dem Pfadwechsel prüfen.");
    const retained = {};
    for (const name of supportedAssets) {
      const previousPath = `${previousPrefix}${name}`;
      const bytes = await currentBytes(repoRoot, previousPath);
      originals.set(previousPath, bytes);
      check(!bytes || files.has(`${prefix}${name}`), 409, "website_repository_media_missing",
        `Die bisherige Datei ${name} fehlt in der freigegebenen Artfassung. Bitte vor dem Pfadwechsel übernehmen.`);
      if (bytes) retained[name] = fileEvidence(bytes);
    }
    const media = Object.fromEntries(Object.entries(aliases.media ?? {}).filter(([name]) => name !== safeName)
      .map(([name, prior]) => [name, prior.folder === oldFolder ? { ...prior, folder: safeName } : prior]));
    if (Object.keys(retained).length) media[oldFolder] = { folder: safeName, files: retained };
    nextAliases = validatePublicSpeciesAliases({ ...aliases, media });
  }

  const oldAssetCare = Object.hasOwn(oldOverrides.assets, oldFolder) ? oldOverrides.assets[oldFolder] : {};
  const transferredCare = decode(files.get(overrides)).assets;
  const incomingCare = Object.hasOwn(transferredCare, safeName) ? transferredCare[safeName] : {};
  const nextCare = { ...oldAssetCare };
  for (const [key, filename] of managedOverrides) {
    const path = `${prefix}${filename}`;
    if (!files.has(path)) continue;
    const previousBytes = originals.get(`${previousPrefix}${filename}`), incoming = incomingCare[key];
    if (!incoming && previousBytes?.equals(files.get(path))) continue;
    delete nextCare[key];
    if (incoming) {
      const existing = oldAssetCare[key];
      const sameCare = key !== "map" || !existing?.careMode || existing.careMode === incoming.careMode;
      nextCare[key] = sameCare && previousBytes?.equals(files.get(path)) ? { ...existing, ...incoming } : incoming;
    }
    if (key === "sound" && oldAssetCare.sound?.rejectedSources) {
      nextCare.sound = { ...incoming, rejectedSources: oldAssetCare.sound.rejectedSources };
    }
  }
  if (moveFolder && Object.hasOwn(nextCare.map ?? {}, "germanName")) nextCare.map = { ...nextCare.map, germanName: input.german };
  const baselineOverrides = moveFolder ? withRecord(oldOverrides.assets, oldFolder, undefined) : oldOverrides.assets;
  const mergedOverrides = { ...oldOverrides, assets: withRecord(baselineOverrides, safeName, Object.keys(nextCare).length ? nextCare : undefined) };
  let mergedAssessments = moveFolder ? withRecord(oldAssessments, oldFolder, undefined) : oldAssessments;
  if (files.has(`${prefix}map.jpg`)) mergedAssessments = withRecord(mergedAssessments, safeName, decode(files.get(assessments))[safeName]);
  check(validateAssetOverridesSchema(mergedOverrides).length === 0, 409, "website_repository_schema", "Das zusammengeführte Medienregister ist ungültig.");

  const next = new Map([[list, changeJson(originals.get(list), mergedList)], [data, changeJson(originals.get(data), mergedData)],
    [overrides, changeJson(originals.get(overrides), mergedOverrides)], [assessments, changeJson(originals.get(assessments), mergedAssessments)],
    ...assetPaths.map(path => [path, files.get(path) ?? originals.get(path)])]);
  if (moveFolder) {
    next.set(mapDocumentation, rebindMapDocument(originals.get(mapDocumentation), oldFolder, safeName, input.german));
  }
  if (before && before.slug !== slug && originals.get(taxonomyOverrides)) {
    const registry = decode(originals.get(taxonomyOverrides));
    check(validateTaxonomyOverrideRegistry(registry).length === 0 && !Object.hasOwn(registry.species, slug),
      409, "website_repository_collision", "Die neue FN-Adresse ist im Taxonomie-Register bereits belegt oder das Register ist ungültig.");
    if (Object.hasOwn(registry.species, before.slug)) {
      const species = withRecord(withRecord(registry.species, before.slug, undefined), slug, registry.species[before.slug]);
      next.set(taxonomyOverrides, changeJson(originals.get(taxonomyOverrides), { ...registry, species }));
    }
  }
  if (transition?.url || moveFolder) next.set(PUBLIC_SPECIES_ALIASES_FILE, changeJson(aliasesPath, nextAliases));
  if ([...next].every(([path, bytes]) => equal(originals.get(path), bytes))) {
    return { operation: "unchanged", files: [], patch: Buffer.alloc(0), originals, changed: [], repositoryRevision };
  }

  const directory = await mkdtemp(join(scratchRoot, "merge-"));
  try {
    const candidate = join(directory, "candidate");
    await mkdir(candidate);
    const assetsRoot = join(repoRoot, "species-assets");
    await cp(assetsRoot, join(candidate, "species-assets"), { recursive: true, async filter(path) {
      const stat = await lstat(path);
      check(stat.isDirectory() || stat.isFile(), 409, "website_repository_path", "Die Medienprüfung hat eine Verknüpfung im FN-Dateibestand gefunden.");
      return true;
    } });
    await writePaths(candidate, [[mapDocumentation, originals.get(mapDocumentation)], [taxonomyOverrides, originals.get(taxonomyOverrides)]]);
    await writePaths(candidate, next);
    const soundIssue = await checkPublicSpeciesSoundBinding(candidate, safeName, mergedOverrides.assets[safeName]?.spectrogram);
    check(!soundIssue, 409, "website_repository_spectrogram", soundIssue);
    await command(process.execPath, [updateScript, "--report-only", "--quiet-report"], candidate);
    const newReport = await readFile(join(candidate, report));
    check(validateMissingReportSchema(decode(newReport)).length === 0, 409, "website_repository_report", "Der aktualisierte Fehlstellenbericht ist ungültig.");
    next.set(report, newReport);
    const audit = await validateProjectState(candidate);
    check(audit.ok, 409, "website_repository_audit", `Die FN-Datenprüfung meldet: ${audit.errors.slice(0, 6).join(" ")}`);
    await syncProjectStatus({ repoRoot: candidate, output: projectStatus });
    next.set(projectStatus, await readFile(join(candidate, projectStatus)));
    const changed = [...next].filter(([path, bytes]) => !equal(originals.get(path), bytes));
    await writePaths(join(directory, "before"), changed.map(([path]) => [path, originals.get(path)]));
    await writePaths(join(directory, "after"), changed);
    const patch = await command("git", ["diff", "--no-index", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/",
      "--dst-prefix=b/", "--", "before", "after"], directory, { diff: true });
    check(patch.length > 0, 409, "website_repository_patch", "Für die geprüften FN-Änderungen konnte keine vollständige Übernahme erzeugt werden.");
    await assertRepositoryRevision(repoRoot, repositoryRevision);
    await assertSameFiles(repoRoot, originals);
    await command("git", ["apply", "-p2", "--check", "--binary", "--whitespace=nowarn", "-"], repoRoot, { input: patch });
    return { operation: transition ? "rename" : before ? "update" : "create", transition,
      files: changed.map(([path]) => path), patch, originals, changed, repositoryRevision };
  } finally {
    if (dirname(resolve(directory)) === resolve(scratchRoot) && await plain(directory, "directory")) await rm(directory, { recursive: true, force: true });
  }
}

async function assertRepositoryRevision(repoRoot, expected) {
  check(await buildExplorerRevision(repoRoot) === expected, 409, "website_repository_changed",
    "Der FN-Bestand wurde seit der Vorschau geändert. Bitte die Website-Daten erneut vorbereiten.");
}

async function rollbackWrite(repoRoot, path, before, written) {
  const actual = await currentBytes(repoRoot, path);
  if (equal(actual, before)) return;
  if (!equal(actual, written)) throw new Error("Datei wurde anderweitig geändert.");
  const destination = join(repoRoot, path);
  if (before === null) {
    await unlink(destination);
    return;
  }
  const temporary = `${destination}.recovery-${randomUUID()}`;
  try {
    await writeFile(temporary, before, { flag: "wx" });
    if (!equal(await currentBytes(repoRoot, path), written)) throw new Error("Datei wurde anderweitig geändert.");
    await rename(temporary, destination);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function applyWebsiteRepositoryPatch({ repoRoot, preview, verifyCurrent, beforeWrite, afterWrite }) {
  await assertRepositoryRevision(repoRoot, preview.repositoryRevision);
  await assertSameFiles(repoRoot, preview.originals);
  await verifyCurrent();
  await assertRepositoryRevision(repoRoot, preview.repositoryRevision);
  await assertSameFiles(repoRoot, preview.originals);
  await beforeWrite?.();
  try {
    if (preview.patch.length) await command("git", ["apply", "-p2", "--binary", "--whitespace=nowarn", "-"], repoRoot, { input: preview.patch });
    await assertSameFiles(repoRoot, preview.changed);
    await afterWrite?.();
  } catch (error) {
    const unresolved = [];
    for (const [path, bytes] of [...preview.changed].reverse()) {
      try { await rollbackWrite(repoRoot, path, preview.originals.get(path), bytes); }
      catch { unresolved.push(path); }
    }
    check(!unresolved.length, 409, "website_repository_recovery_required", `Die Übernahme wurde unterbrochen. Bitte den erhaltenen FN-Stand und das private Paket prüfen. Offen: ${unresolved.join(", ")}`);
    throw error;
  }
  return { operation: preview.operation, files: preview.files, sha256: digest(preview.patch) };
}
