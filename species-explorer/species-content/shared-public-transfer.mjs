import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { validateAssetOverridesSchema } from "../../scripts/data-schema.mjs";
import { isMapProtected } from "../../scripts/map-provenance.mjs";
import { MEDIA_LIMITS } from "../../scripts/validate-media-assets.mjs";
import { sanitizeAssetName } from "../species-model.mjs";
import { validatePublicCatalogUrl } from "../shared-project/catalog.mjs";
import { check } from "../shared-project/errors.mjs";
import { normalMediaBinding } from "../shared-project/normal-media.mjs";
import { canonicalJson, digest, transportJson } from "../shared-project/security.mjs";
import { buildSharedSpeciesPublicPreview, publicScalar } from "./shared-public-preview.mjs";
import { safePublicAssetFolder, verifyWebsiteSpeciesAlias } from "./public-identity.mjs";
import { applyWebsiteRepositoryPatch, prepareWebsiteRepositoryPatch } from "./website-repository-patch.mjs";
import { createWebsiteReleaseBindings } from "./website-release-bindings.mjs";
import { captureSpeciesPages } from "./capture.mjs";
import { observeWebsitePublicHtmlIdentity, parseWebsiteEditorialPage } from "../website-alt-parser.mjs";

const jsonBytes = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const imageSlots = ["portrait.webp", "map.jpg"];
const soundSlots = ["sound.mp3", "spectrogram.webp"];
const limits = new Map([["portrait.webp", MEDIA_LIMITS.portrait], ["map.jpg", MEDIA_LIMITS.map],
  ["sound.mp3", MEDIA_LIMITS.sound], ["spectrogram.webp", MEDIA_LIMITS.spectrogram]]);

function publicMetadata(source, allowedKeys) {
  return Object.fromEntries(allowedKeys.flatMap(key => {
    const value = source?.[key];
    if (value === undefined || value === null || value === "") return [];
    check(publicScalar(value), 409, "public_transfer_metadata", "Eine Quellenangabe enthält einen privaten oder ungültigen Wert. Bitte vor der Website-Übergabe prüfen.");
    return [[key, value]];
  }));
}

function mapFields(record, entry, sha256) {
  const map = record.assets.overrides.map;
  if (!isMapProtected(map)) return null;
  const result = { manual: true, protectFromPipeline: true, careMode: "manual", sha256 };
  const { provider, acquisition, assurance, assessmentId, taxonId, canonicalUrl } = map.provenance ?? {};
  const programRetrieval = acquisition === "pipeline" || assurance === "program-retrieved";
  if (!programRetrieval && map.careMode !== "provider") return result;

  const publicAssessmentId = String(entry["Assessment ID"]);
  const apiUrl = `https://www.iucnredlist.org/api/v4/assessments/${publicAssessmentId}/distribution_map/jpg`;
  const hasTaxon = taxonId !== undefined;
  const assessmentMatches = provider === "iucn" && typeof assessmentId === "string" && /^[1-9]\d*$/u.test(assessmentId)
    && assessmentId === publicAssessmentId && (!hasTaxon || typeof taxonId === "string" && /^[1-9]\d*$/u.test(taxonId) && taxonId === String(entry["Taxon ID"]));
  const sourceMatches = assessmentMatches && (programRetrieval
    ? map.careMode === "manual" && acquisition === "pipeline" && assurance === "program-retrieved"
      && canonicalUrl === apiUrl && map.source === apiUrl && map.sha256 === sha256
    : acquisition === "browser-file" && assurance === "user-declared" && (canonicalUrl === apiUrl
      || hasTaxon && canonicalUrl === `https://www.iucnredlist.org/species/${taxonId}/${assessmentId}/distribution_map`));
  check(sourceMatches, 409, "public_transfer_map",
    "Bewertung oder Quellenbeleg der geschützten IUCN-Karte passen nicht zur freigegebenen Artfassung. Bitte die Karte vor der Website-Übergabe prüfen.");
  return { ...result, careMode: map.careMode, source: canonicalUrl,
    provenance: { provider, acquisition, assurance, assessmentId, ...(hasTaxon ? { taxonId } : {}), canonicalUrl } };
}

/** Build public files for one checked work record, with no filesystem changes. */
export async function buildSharedSpeciesPublicTransfer(object, selection, { projectId, readMedia, identityHistory } = {}) {
  const preview = buildSharedSpeciesPublicPreview(object, selection, { identityHistory });
  const record = object.data, { speciesDataEntry: entry } = preview;
  const safeName = sanitizeAssetName(entry["Deutscher Name"]);
  check(safePublicAssetFolder(safeName) && (safeName === record.assets.assetName || identityHistory?.previous.length > 0),
    409, "public_transfer_asset_name", "Für die neue öffentliche Medienablage wird die bestätigte gemeinsame Namenshistorie benötigt.");

  const audioPresent = [...soundSlots, "credits.json"].some(name => Object.hasOwn(record.assets.files, name)) || record.assets.credits != null;
  const presentImages = imageSlots.filter(slot => Object.hasOwn(record.assets.files, slot));
  check(presentImages.includes("map.jpg") || !isMapProtected(record.assets.overrides.map), 409, "public_transfer_map",
    "Die geschützte Karte ist in dieser Artfassung als fehlend eingetragen. Bitte ihren Pflegestand zuerst prüfen.");
  const slots = audioPresent ? [...presentImages, ...soundSlots] : presentImages;
  const bindings = slots.map(slot => normalMediaBinding(record, { projectId, slot }));
  check(bindings.every(Boolean) && (!audioPresent || record.assets.credits && record.assets.files["credits.json"]),
    409, "public_transfer_media_required", "Die vorhandenen Artdateien oder das Tonpaket sind unvollständig gebunden. Bitte die betroffenen Medien zuerst prüfen.");
  const assetFiles = new Map();
  for (const binding of bindings) {
    check(binding.asset.bytes <= limits.get(binding.slot), 409, "public_transfer_media_size", `Die Datei ${binding.slot} überschreitet die Grenze für Website-Medien.`);
    const bytes = await readMedia(binding, preview.sourceDataHash);
    check(Buffer.isBuffer(bytes) && bytes.length === binding.asset.bytes && digest(bytes) === binding.asset.sha256,
      409, "public_transfer_media_changed", "Eine Artdatei passt nicht zu den geprüften Bytes der freigegebenen Artfassung.");
    assetFiles.set(binding.slot, bytes);
  }

  const hashes = new Map(bindings.map(({ asset, slot }) => [slot, asset.sha256]));
  const portrait = hashes.get("portrait.webp"), map = hashes.get("map.jpg");
  const names = { german_name: entry["Deutscher Name"], scientific_name: entry["Wissenschaftlicher Name"] };
  const overrides = {};
  if (portrait) {
    const portraitMetadata = jsonBytes({ version: 1, ...names,
      ...publicMetadata(record.assets.portraitMetadata, ["type", "source", "generation_method"]), sha256: portrait });
    assetFiles.set("portrait.json", portraitMetadata);
    overrides.portrait = { sha256: portrait, metadataSha256: digest(portraitMetadata) };
  }
  const mapOverride = mapFields(record, entry, map);
  if (mapOverride) overrides.map = mapOverride;
  if (audioPresent) {
    const sound = hashes.get("sound.mp3"), spectrogram = hashes.get("spectrogram.webp");
    const current = record.assets.credits;
    const tracked = record.assets.overrides.spectrogram;
    check(tracked?.soundSha256 === sound && tracked.spectrogramSha256 === spectrogram && tracked.stale !== true,
      409, "public_transfer_spectrogram", "Das Spektrogramm ist noch nicht eindeutig an die Tierstimme gebunden.");
    const credits = { ...names, ...publicMetadata(current, ["source", "recordist", "quality", "country"]),
      url: validatePublicCatalogUrl(current.url), license: validatePublicCatalogUrl(current.license) };
    check(typeof credits.recordist === "string" && credits.recordist.trim(), 409, "public_transfer_credits", "Für die Tierstimme fehlt die Urheberangabe.");
    assetFiles.set("credits.json", jsonBytes(credits));
    if (record.assets.overrides.sound?.manual === true) overrides.sound = { manual: true, protectFromPipeline: true };
    overrides.spectrogram = { stale: false, soundSha256: sound, spectrogramSha256: spectrogram };
  }
  const assetOverrides = { version: 1, assets: Object.keys(overrides).length ? { [safeName]: overrides } : {} };
  check(validateAssetOverridesSchema(assetOverrides).length === 0, 409, "public_transfer_overrides", "Die öffentlichen Medienbindungen konnten nicht eindeutig geprüft werden.");
  check([...assetFiles.values()].reduce((bytes, file) => bytes + file.length, 0) <= MEDIA_LIMITS.speciesPackage,
    409, "public_transfer_media_size", "Die Artdateien überschreiten zusammen die Grenze für das Website-Paket.");
  const assessmentId = Number(entry["Assessment ID"]);
  const assessmentIds = map && !mapOverride && Number.isSafeInteger(assessmentId) && assessmentId > 0 ? { [safeName]: assessmentId } : {};
  const files = new Map([
    ["species_list.json", jsonBytes([preview.speciesListEntry])], ["speciesData.json", jsonBytes([entry])],
    ["species-assets-overrides.json", jsonBytes(assetOverrides)], ["lastSavedAssessmentId.json", jsonBytes(assessmentIds)],
    ...[...assetFiles].map(([name, bytes]) => [`species-assets/${safeName}/${name}`, bytes]),
  ]);
  return { ...preview, safeName, soundIncluded: audioPresent, files,
    previousIdentities: identityHistory?.previous ?? [], websiteUrl: record.editorial.websiteUrl };
}

async function privatePackageRoot(root) {
  const folder = resolve(root, "website-transfer");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  for (let path = folder;; path = dirname(path)) {
    check(!(await lstat(path)).isSymbolicLink(), 409, "public_transfer_storage", "Der Ablageort der Website-Übergabe darf keine Verzeichnisverknüpfungen enthalten.");
    if (dirname(path) === path) break;
  }
  return folder;
}

/** Publish the completed private package in one same-directory rename. */
async function savePackage(folder, value, verifyCurrent) {
  const temporary = await mkdtemp(join(folder, "pending-"));
  const destination = join(folder, `${value.speciesId}-${randomUUID()}`);
  const written = [], directories = [];
  try {
    const files = [...value.files].map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: digest(bytes) }));
    for (const [path, bytes] of [...value.files, ["transfer.json", jsonBytes({ schemaVersion: 1, speciesId: value.speciesId,
      revision: value.revision, sourceDataHash: value.sourceDataHash, soundIncluded: value.soundIncluded, files,
      ...(value.transition ? { transition: value.transition } : {}) })]]) {
      const target = join(temporary, path);
      const directory = dirname(target);
      if (directory !== temporary && !directories.includes(directory)) {
        const parent = dirname(directory);
        if (!directories.includes(parent)) { await mkdir(parent); directories.push(parent); }
        await mkdir(directory); directories.push(directory);
      }
      await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
      written.push(target);
    }
    await verifyCurrent();
    await rename(temporary, destination);
    return { folder: destination, speciesId: value.speciesId, revision: value.revision, soundIncluded: value.soundIncluded, files };
  } catch (error) {
    for (const path of written.reverse()) await unlink(path).catch(() => {});
    for (const path of [...directories.reverse(), temporary]) await rmdir(path).catch(() => {});
    throw error;
  }
}

function sourceScope(status) {
  return digest(transportJson([status.baseUrl || "", status.projectId || "", status.user?.id || ""]));
}

export function sharedWebsiteProjectBinding(status) {
  return digest(transportJson([status.baseUrl, status.projectId]));
}

export function createSharedSpeciesPublicTransfer({ withClient, storageRoot, repoRoot, fetchImpl = globalThis.fetch,
  releaseBindings = repoRoot && createWebsiteReleaseBindings({ repoRoot, storageRoot }) }) {
  let pending;

  async function checkWebsiteTransition(transition) {
    if (!transition?.url) return true;
    try {
      const sources = new Set([transition.catalogUrl, transition.previousUrl]);
      const verified = await Promise.all([...sources].map(catalogUrl =>
        verifyWebsiteSpeciesAlias({ catalogUrl, url: transition.url }, { fetchImpl })));
      if (!verified.every(Boolean)) return false;
      const captured = await captureSpeciesPages(new Map([[transition.slug, transition.url]]), {
        concurrency: 1, timeoutMs: 8000, async fetchImpl(url, options) {
          const response = await fetchImpl(url, { ...options, cache: "no-store" });
          if (!response.redirected && (!response.url || response.url === url)) return response;
          await response.body?.cancel().catch(() => {});
          throw new Error("Die Zielseite ist unter ihrer bestätigten direkten Adresse nicht erreichbar.");
        },
      });
      const target = captured.pages.get(transition.slug);
      if (!target || captured.issues.length || observeWebsitePublicHtmlIdentity(target.html).canonicalUrl !== transition.url) return false;
      const editorial = parseWebsiteEditorialPage(target.html, transition.url);
      return editorial.complete && editorial.blocks.length > 0;
    } catch { return false; }
  }

  function currentReader(client, state, speciesId, selection) {
    const before = state.status;
    check(state.permissions.canApprove === true && before.connection === "online" && before.readOnlySession === false,
      403, "forbidden", "Die Website-Übergabe benötigt eine volle Online-Anmeldung mit Freigaberecht.");
    check(selection && Object.keys(selection).length === 2 && selection.sourceScope === sourceScope(before)
      && typeof selection.expectedRevision === "string", 409, "public_transfer_selection", "Bitte die ausgewählte Artfassung neu laden.");
    const { projectId, baseUrl, user } = before;
    const requiredBinding = { baseUrl, projectId, userId: user.id, role: user.role };
    async function fresh() {
      await client.refresh();
      const status = await client.status();
      check(status.connection === "online" && status.readOnlySession === false && sourceScope(status) === selection.sourceScope
        && status.user.role === user.role && status.user.version === user.version,
      409, "public_transfer_changed", "Projektanmeldung oder Berechtigung wurde geändert. Bitte die Artfassung neu laden.");
      return client.getObject("species", speciesId, { requiredBinding: { ...requiredBinding, userVersion: user.version } });
    }
    return { projectId, requiredBinding, selected: { speciesId, revision: selection.expectedRevision }, fresh };
  }

  const prepare = (speciesId, selection) => withClient(async (client, state) => {
    pending = undefined;
    const { projectId, requiredBinding, selected, fresh } = currentReader(client, state, speciesId, selection);
    const object = await fresh();
    const identityHistory = object.approval === "approved" && !object.localPending && !object.localConflict
      ? await client.readSpeciesPublicLineage?.(speciesId, { requiredBinding }) : undefined;
    const transfer = await buildSharedSpeciesPublicTransfer(object, selected, { projectId, identityHistory, async readMedia(binding, expectedDataHash) {
      const { metadata, buffer } = await client.normalMedia.read({ speciesId, slot: binding.slot,
        expectedRevision: selected.revision, expectedDataHash, requiredBinding });
      check(metadata?.complete === true, 409, "public_transfer_media_changed", "Der Projektdienst hat eine unvollständige Artdatei geliefert.");
      const receipt = Object.fromEntries(Object.keys(binding).map(key => [key, metadata[key]]));
      check(canonicalJson(receipt) === canonicalJson(binding), 409, "public_transfer_media_changed", "Der Projektdienst hat eine abweichende Artdatei geliefert.");
      return buffer;
    } });
    const verifyCurrent = async () => {
      const current = buildSharedSpeciesPublicPreview(await fresh(), selected, { identityHistory });
      check(current.sourceDataHash === transfer.sourceDataHash, 409, "public_transfer_changed", "Die freigegebene Artfassung hat sich geändert. Bitte erneut prüfen.");
    };
    const scratchRoot = await privatePackageRoot(storageRoot);
    const preview = await prepareWebsiteRepositoryPatch({ repoRoot, scratchRoot, transfer });
    const redirectVerified = await checkWebsiteTransition(preview.transition);
    const transition = preview.transition && { ...preview.transition, ...(preview.transition.url ? { redirectVerified } : {}) };
    const result = await savePackage(scratchRoot, { ...transfer, transition }, verifyCurrent);
    const binding = { speciesId, revision: selected.revision, sourceDataHash: transfer.sourceDataHash,
      projectBinding: sharedWebsiteProjectBinding(state.status) };
    let operation = preview.operation;
    if (preview.patch.length) {
      await writeFile(join(result.folder, "fn-daten.patch"), preview.patch, { flag: "wx", mode: 0o600 });
    } else {
      const { bindings } = await releaseBindings.read();
      const existing = bindings.find(entry => entry.speciesId === speciesId && entry.projectBinding === binding.projectBinding);
      if (!existing || existing.revision === binding.revision && existing.sourceDataHash === binding.sourceDataHash) {
        return { ...result, repository: { operation, files: [] } };
      }
      operation = "renew";
    }
    const repository = { operation, files: preview.files, sha256: digest(preview.patch), ...(transition ? { transition } : {}) };
    if (!redirectVerified) return { ...result, repository };
    const token = randomUUID();
    pending = { token, speciesId, selection: { ...selection }, userVersion: state.status.user.version, binding, operation, preview, identityHistory };
    return { ...result, repository: { ...repository, token } };
  });

  const apply = (speciesId, input) => withClient(async (client, state) => {
    const work = pending;
    check(work && work.speciesId === speciesId && input && Object.keys(input).length === 1 && input.token === work.token
      && state.status.user?.version === work.userVersion, 409, "public_transfer_plan_required", "Bitte die Website-Daten erneut vorbereiten und die aktuelle Vorschau bestätigen.");
    const { selected, fresh } = currentReader(client, state, speciesId, work.selection);
    let intentId;
    let result;
    try {
      result = await applyWebsiteRepositoryPatch({ repoRoot, preview: work.preview,
        async verifyCurrent() {
          const current = buildSharedSpeciesPublicPreview(await fresh(), selected, { identityHistory: work.identityHistory });
          check(current.sourceDataHash === work.binding.sourceDataHash, 409, "public_transfer_changed", "Die freigegebene Artfassung wurde geändert. Bitte erneut prüfen.");
          check(await checkWebsiteTransition(work.preview.transition), 409, "public_species_redirect_changed",
            "Weiterleitung oder öffentliche Zielseite stimmen nicht mehr mit der geprüften neuen Artadresse überein. Bitte die Vorschau erneut öffnen.");
        },
        async beforeWrite() {
          intentId = await releaseBindings.begin({ binding: work.binding, originals: work.preview.originals, changed: work.preview.changed });
        },
        afterWrite: () => releaseBindings.complete(intentId),
      });
    } catch (error) {
      if (intentId) await releaseBindings.cancel(intentId);
      throw error;
    }
    pending = undefined;
    return { ...result, operation: work.operation, speciesId, revision: selected.revision };
  });
  return { prepare, apply };
}
