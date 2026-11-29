import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { check, ProjectError } from "../shared-project/errors.mjs";
import { canonicalJson } from "../shared-project/security.mjs";
import { buildCatalog } from "../shared-project/catalog.mjs";
import { sanitizeAssetName } from "../species-model.mjs";
import { buildSpeciesContent } from "./export.mjs";
import { mobileSpeciesGeneralText } from "./general.mjs";
import { readBundledSpeciesCatalog } from "./bundled.mjs";
import { createWorkingImportSource } from "./working-import-source.mjs";
import { buildSpeciesWorkingRecords, readSpeciesWorkingMetadata } from "./working-records.mjs";
import { readWorkingEditorialRelease, validateWorkingEditorialRelease } from "./working-editorial-catalog.mjs";
import { PUBLIC_SPECIES_ALIASES_FILE, validatePublicSpeciesAliases } from "./public-identity.mjs";

const sourceFiles = Object.freeze({ speciesList: "species_list.json", speciesData: "speciesData.json", assetOverrides: "species-assets-overrides.json",
  taxonomyOverrides: "species-taxonomy-overrides.json", assessmentBindings: "lastSavedAssessmentId.json" });
const maxJsonBytes = 8 * 1024 * 1024;
const emptyWorkingCatalog = Object.freeze(buildCatalog({ revision: "local-comparison", generatedAt: "1970-01-01T00:00:00.000Z", species: [] }));
const same = (a, b) => ["dev", "ino", "size", "mtimeNs", "ctimeNs"].every((key) => a[key] === b[key]);
const changed = () => { throw new ProjectError(409, "local_working_sources_changed", "Die lokalen Artquellen wurden während des Lesens geändert. Bitte erneut prüfen."); };
function regular(stat) {
  check(stat.isFile() && !stat.isSymbolicLink(), 409, "local_working_source_unsafe", "Eine feste Artquelle ist keine reguläre, verknüpfungsfreie Datei.");
  check(stat.size > 0n && stat.size <= BigInt(maxJsonBytes), 413, "local_working_source_size", "Eine feste Artquelle ist leer oder überschreitet ihre Größenbegrenzung.");
}
async function directories(root) {
  let current = path.parse(root).root;
  const entries = [];
  for (const part of root.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current, { bigint: true });
    check(stat.isDirectory() && !stat.isSymbolicLink(), 409, "local_working_source_unsafe", "Der feste Projektpfad darf keine Verknüpfung verwenden.");
    entries.push({ filename: current, stat });
  }
  return entries;
}
function parseJson(bytes, filename) {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new ProjectError(400, "local_working_source_invalid", `Die feste Quelle ${filename} enthält kein gültiges UTF-8-JSON.`); }
}
async function readFileSnapshot(filename, before) {
  regular(before);
  const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    if (!same(before, await handle.stat({ bigint: true }))) changed();
    const parts = [], buffer = Buffer.alloc(65536); let size = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > Number(before.size) || size > maxJsonBytes) changed();
      parts.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    const after = await fs.lstat(filename, { bigint: true }); regular(after);
    if (size !== Number(before.size) || !same(before, after) || !same(before, await handle.stat({ bigint: true }))) changed();
    return Buffer.concat(parts);
  } finally { await handle.close(); }
}
async function optionalStat(filename) {
  try { return await fs.lstat(filename, { bigint: true }); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}
function bindGeneratedGeneral(speciesData, catalog, fromPublishedRelease) {
  check(Array.isArray(speciesData) && speciesData.every((entry) => entry && typeof entry === "object" && !Array.isArray(entry)),
    400, "local_working_source_invalid", "Die erzeugte Artenliste ist kein vollständiger strukturierter Bestand.");
  return catalog.species.map((species) => {
    const candidates = speciesData.filter((entry) => entry.URLSlug === species.id);
    check(candidates.length === 1, 409, "local_working_identity_ambiguous", "Eine Katalogart besitzt keine eindeutige lokale Originalzeile.");
    const record = candidates[0];
    check(typeof record["Deutscher Name"] === "string" && record["Deutscher Name"].trim(),
      409, "local_working_asset_binding_missing", "Die vorhandene lokale Assetkennung ist nicht eindeutig aus der erzeugten Artzeile gebunden.");
    const general = buildSpeciesContent({ record }).data.sections.find((section) => section.id === "structured-general")?.text;
    check(typeof general === "string" && general.length > 0, 409, "local_working_general_missing", "Die erzeugten Allgemeinwerte der Art sind nicht vollständig gebunden.");
    const mobileGeneral = fromPublishedRelease ? mobileSpeciesGeneralText(record) : "";
    const matches = species.sections.flatMap((section) => {
      const suffixes = section.title.trim().toLowerCase() === "allgemein" ? [general, mobileGeneral] : [general];
      const suffix = suffixes.find((text) => text && (section.text === text || section.text.endsWith(`\n\n${text}`)));
      return suffix ? [{ section, suffix }] : [];
    });
    check(matches.length === 1, 409, matches.length ? "local_working_general_ambiguous" : "local_working_general_missing",
      "Der vorhandene Allgemeintext benötigt genau eine exakte Bindung an seine erzeugte Artquelle.");
    const { section, suffix } = matches[0];
    // The import record binds the unformatted generated text. Leave the editorial prefix intact.
    if (suffix !== general) section.text = section.text.slice(0, -suffix.length) + general;
    return { id: species.id, assetName: sanitizeAssetName(record["Deutscher Name"]), generalSectionId: section.id, embeddedGeneralText: general,
      generatedSha256: createHash("sha256").update(canonicalJson(record, { maxBytes: maxJsonBytes, maxNodes: 300000 })).digest("hex") };
  });
}

function bindWorkingCatalog(speciesData, publicCatalog, fromPublishedRelease) {
  const bindings = bindGeneratedGeneral(speciesData, publicCatalog, fromPublishedRelease);
  const publicIds = new Set(publicCatalog.species.map((species) => species.id));
  const localSpecies = [];
  for (const record of speciesData) {
    const id = record.URLSlug;
    if (publicIds.has(id)) continue;
    const commonName = record["Deutscher Name"];
    check(typeof commonName === "string" && commonName.trim(), 409, "local_working_asset_binding_missing",
      "Die vorhandene lokale Assetkennung ist nicht eindeutig aus der erzeugten Artzeile gebunden.");
    localSpecies.push({ id, commonName, scientificName: record["Wissenschaftlicher Name"] ?? `${record.Genus} ${record.Species}`,
      taxonomy: [], sections: [], media: { sounds: [], gallery: [] } });
    bindings.push({ id, assetName: sanitizeAssetName(commonName), generalSectionId: null, embeddedGeneralText: null });
  }
  // A local-only row supplies identity and asset binding. Editorial texts and public URLs require a matching public source.
  return { catalog: buildCatalog({ ...publicCatalog, species: [...publicCatalog.species, ...localSpecies] }), bindings };
}

const nameKey = value => String(value ?? "").trim().replace(/\s+/gu, " ").normalize("NFC").toLocaleLowerCase("de");
const scientificKey = (genus, species) => nameKey(`${genus ?? ""} ${species ?? ""}`);

function editorialAliases(speciesData, aliases) {
  const localIds = new Map();
  for (const record of speciesData) {
    const rows = localIds.get(record.URLSlug) ?? [];
    rows.push(record); localIds.set(record.URLSlug, rows);
  }
  const moved = new Map(), retired = new Set();
  for (const [id, entry] of Object.entries(aliases.species)) {
    if (id === entry.slug && entry.catalogUrl === entry.url && !entry.aliases.length) continue;
    const previous = [id, ...entry.aliases].filter(slug => slug !== entry.slug);
    if (!localIds.has(entry.slug) && !previous.some(slug => localIds.has(slug))) continue;
    check(localIds.get(entry.slug)?.length === 1 && !previous.some(slug => localIds.has(slug)), 409, "working_public_catalog_invalid",
      "Die neue und frühere öffentliche Artadresse sind im lokalen Bestand nicht eindeutig gebunden.");
    moved.set(id, { ...entry, row: localIds.get(entry.slug)[0] });
    for (const slug of [id, ...previous]) retired.add(slug);
  }
  const movedFolders = new Set(Object.values(aliases.media ?? {}).map(entry => entry.folder));
  return { localIds, moved, retired, movedFolders };
}

function publishedEditorial(published, bundled, { localIds, moved, movedFolders }) {
  const bundledMedia = new Map(bundled.species.map(({ id, media }) => [id, media]));
  const locallyRekeyed = new Set([...moved].filter(([id, alias]) => id !== alias.slug).map(([, alias]) => alias.slug));
  const selected = new Map();
  for (const { media, firstPublishedAt: _firstPublishedAt, ...species } of published.species) {
    const alias = moved.get(species.id);
    const id = alias?.slug ?? species.id;
    if (!localIds.has(id)) continue;
    check(!selected.has(id) && (alias || !locallyRekeyed.has(id)), 409, "working_public_catalog_invalid",
      "Eine veröffentlichte Artadresse ist mehreren Artfassungen zugeordnet.");
    if (alias) {
      const scientific = alias.row["Wissenschaftlicher Name"] ?? `${alias.row.Genus} ${alias.row.Species}`;
      check(species.websiteUrl === alias.catalogUrl && nameKey(scientific) === nameKey(species.scientificName), 409, "working_public_catalog_invalid",
        "Die veröffentlichte Artfassung passt noch nicht zur geprüften lokalen Namensänderung.");
    }
    const { portrait, map, sounds, gallery } = media;
    const useVerifiedMedia = alias || movedFolders.has(sanitizeAssetName(localIds.get(id)[0]["Deutscher Name"]));
    const selectedMedia = useVerifiedMedia ? { ...(portrait && { portrait }), ...(map && { map }), sounds, gallery }
      : { sounds: [], ...bundledMedia.get(species.id), gallery };
    selected.set(id, { ...species, id, media: selectedMedia });
  }
  check(bundled.species.every(({ id }) => {
    const localId = moved.get(id)?.slug ?? id;
    return !localIds.has(localId) || selected.has(localId);
  }), 409, "working_public_catalog_invalid",
    "Die veröffentlichte Fassung enthält nicht alle bisher gebundenen lokalen Arten.");
  return buildCatalog({ ...published, species: [...selected.values()] });
}

/** Reads fixed local originals and the verified public editorial release; never imports or writes. */
export function createLocalWorkingImportSource({ repoRoot, readCatalog, fetchPublicCatalog } = {}) {
  check(typeof repoRoot === "string" && path.isAbsolute(repoRoot) && !/^(?:\\\\|\/\/|file:)/i.test(repoRoot) && !repoRoot.includes("\0")
    && (readCatalog === undefined || typeof readCatalog === "function") && (fetchPublicCatalog === undefined || typeof fetchPublicCatalog === "function"),
    400, "invalid_local_working_source_config", "Ein fester lokaler Projektordner und gebundener Katalogleser sind erforderlich.");
  const root = path.resolve(repoRoot);
  const usePublicRelease = !readCatalog || fetchPublicCatalog !== undefined;
  async function readSources({ editorialRelease } = {}, includeEditorial = true) {
    try {
      const chain = await directories(root), files = Object.entries(sourceFiles).map(([key, filename]) => ({ key, filename: path.join(root, filename) }));
      // Bind the whole block before reading its first member, then recheck every
      // member after catalog reading and general-text binding have completed.
      for (const file of files) { file.stat = await fs.lstat(file.filename, { bigint: true }); regular(file.stat); }
      const aliasFilename = includeEditorial ? path.join(root, PUBLIC_SPECIES_ALIASES_FILE) : null;
      const aliasStat = aliasFilename ? await optionalStat(aliasFilename) : null;
      const sources = {};
      for (const file of files) sources[file.key] = parseJson(await readFileSnapshot(file.filename, file.stat), path.basename(file.filename));
      const aliases = validatePublicSpeciesAliases(aliasStat ? parseJson(await readFileSnapshot(aliasFilename, aliasStat), PUBLIC_SPECIES_ALIASES_FILE) : undefined);
      const editorial = editorialAliases(sources.speciesData, aliases);
      let bundled = emptyWorkingCatalog, published = null;
      if (includeEditorial) {
        let catalogBytes;
        try { catalogBytes = await (readCatalog ? readCatalog() : readBundledSpeciesCatalog(root)); }
        catch { throw new ProjectError(503, "local_working_catalog_unavailable", "Der gebundene öffentliche Artkatalog ist derzeit nicht lesbar."); }
        check((Buffer.isBuffer(catalogBytes) || catalogBytes instanceof Uint8Array) && catalogBytes.length > 0 && catalogBytes.length <= 5 * 1024 * 1024,
          413, "local_working_catalog_invalid", "Der gebundene Artkatalog besitzt keine begrenzte Bytefassung.");
        const catalogValue = parseJson(catalogBytes, "öffentlicher Artkatalog");
        check(catalogValue?.schemaVersion === 1, 400, "local_working_catalog_invalid", "Der gebundene Artkatalog hat ein unbekanntes Format.");
        bundled = buildCatalog(catalogValue);
      }
      if (includeEditorial && usePublicRelease && editorialRelease !== null) {
        try {
          editorialRelease ??= await readWorkingEditorialRelease(fetchPublicCatalog);
          published = validateWorkingEditorialRelease(editorialRelease);
        } catch {
          throw new ProjectError(409, "working_public_catalog_invalid", "Der veröffentlichte Artkatalog konnte nicht sicher geprüft werden. Bitte die Übernahme erneut vorbereiten.");
        }
      }
      const { catalog, bindings } = bindWorkingCatalog(sources.speciesData,
        published ? publishedEditorial(published, bundled, editorial)
          : editorial.retired.size ? buildCatalog({ ...bundled, species: bundled.species.filter(({ id }) => !editorial.retired.has(id)) }) : bundled, Boolean(published));
      for (const file of files) { const after = await fs.lstat(file.filename, { bigint: true }); regular(after); if (!same(file.stat, after)) changed(); }
      if (aliasFilename) {
        const after = await optionalStat(aliasFilename);
        if (Boolean(aliasStat) !== Boolean(after) || after && !same(aliasStat, after)) changed();
      }
      for (const entry of chain) {
        const after = await fs.lstat(entry.filename, { bigint: true });
        if (!after.isDirectory() || after.isSymbolicLink() || after.dev !== entry.stat.dev || after.ino !== entry.stat.ino) changed();
      }
      return { ...sources, catalog, bindings, ...(editorialRelease && { editorialRelease }) };
    } catch (error) {
      if (error instanceof ProjectError) throw error;
      throw new ProjectError(503, "local_working_sources_unavailable", "Die festen lokalen Artquellen sind derzeit nicht vollständig lesbar.");
    }
  }
  const assetsRoot = path.join(root, "species-assets");
  const source = createWorkingImportSource({ readSources, assetsRoot });
  const comparison = createWorkingImportSource({ readSources: () => readSources({}, false), assetsRoot });
  async function readAdoptionSources(id) {
    const originals = await readSources({}, false);
    const catalogSpecies = originals.catalog.species.filter(entry => entry.id === id);
    const bindings = originals.bindings.filter(entry => entry.id === id);
    const speciesData = originals.speciesData.filter(entry => entry.URLSlug === id);
    const identity = scientificKey(speciesData[0]?.Genus, speciesData[0]?.Species);
    const speciesList = originals.speciesList.filter(entry => scientificKey(entry.genus, entry.species) === identity);
    check(catalogSpecies.length === 1 && speciesData.length === 1 && speciesList.length === 1 && bindings.length === 1
      && originals.bindings.filter(entry => entry.assetName.toLocaleLowerCase("de") === bindings[0].assetName.toLocaleLowerCase("de")).length === 1
      && originals.speciesData.filter(entry => scientificKey(entry.Genus, entry.Species) === identity).length === 1,
    409, "local_species_adoption_ambiguous", "Für diese Art gibt es keine eindeutige Arbeitsfassung in den festen lokalen Quellen.");
    return { ...originals, speciesList, speciesData,
      catalog: { ...originals.catalog, species: catalogSpecies }, bindings };
  }
  async function readSpeciesIdentityForAdoption(id) {
    const { speciesList: [input], bindings: [{ assetName }] } = await readAdoptionSources(id);
    return { id, input: { german: input.german, genus: input.genus, species: input.species }, assets: { assetName } };
  }
  async function readSpeciesForAdoption(id) {
    const value = await buildSpeciesWorkingRecords({ ...await readAdoptionSources(id), assetsRoot });
    check(value.complete === true && value.records.length === 1, 409, "local_species_adoption_incomplete",
      "Die lokalen Daten oder Artdateien konnten nicht vollständig und eindeutig gebunden werden.");
    const record = value.records[0];
    return { record, metadata: await readSpeciesWorkingMetadata(record, assetsRoot) };
  }
  return Object.freeze({ ...source, readForComparison: () => comparison.read(), readSpeciesForAdoption, readSpeciesIdentityForAdoption });
}
