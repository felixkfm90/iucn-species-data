import { performance } from "node:perf_hooks";
import { check } from "./errors.mjs";
import { canonicalJson, digest, objectJson, transportJson } from "./security.mjs";
import { createSpeciesEnrichmentPreparer } from "./species-enrichment-preparer.mjs";
import { createEnrichmentFetch } from "./species-enrichment-transport.mjs";
import { NORMAL_MEDIA_SLOTS, normalMediaBinding } from "./normal-media.mjs";
import { LOCAL_ADOPTION_MEDIA_GROUPS, projectSpeciesEnrichment, speciesEnrichmentSourceBindings } from "./species-enrichment.mjs";
import { boundSpeciesSoundTrimSource, buildManualPortraitPrompt, buildManualSpeciesSoundCredits, manualSpeciesSoundCreditsText,
  normalizeManualPortraitPrompt, normalizeManualSpeciesAsset, SPECIES_SOUND_TRIM_REASON } from "./species-manual-media.mjs";
import { prepareManualSpeciesMedia, prepareManualSpeciesSound, prepareSpeciesSoundFiles, prepareTrimmedSpeciesSound, preparedFile } from "./manual-species-media-preparer.mjs";
import { fetchSharedMapLink } from "../media-assets.mjs";
import { projectSpeciesRecordToExplorer } from "./species-view.mjs";
import { createLocalWorkingImportSource } from "../species-content/local-working-source.mjs";
import { localMediaGroups, reviewableLocalMediaGroups } from "../species-content/working-comparison.mjs";
import { createLocalMediaArchive } from "./local-media-archive.mjs";
import { currentSoundSourceRejected, proposedSoundRejectionKey } from "../../scripts/sound-rejection-key.mjs";

const publicRoot = "https://felixkfm90.github.io/iucn-species-data/";
const quiet = { log() {}, warn() {}, error() {} };
const archiveModes = Object.fromEntries(Object.keys(localMediaGroups).map(group => [`local-archive-${group}`, group]));
const editorModes = new Set(["all", "missing", "data-only", "manual-maps", "nc-sounds", "portrait-file", "map-file", "sound-file", "sound-trim", "local-exact",
  ...Object.keys(archiveModes)]);
const scope = status => digest(transportJson([status.baseUrl || "", status.projectId || "", status.user?.id || ""]));
const stamp = ({ kind, id, revision, data }) => digest(transportJson({ kind, id, revision, data }));
const actor = status => ({ baseUrl: status.baseUrl, projectId: status.projectId, userId: status.user.id,
  role: status.user.role, userVersion: status.user.version });
const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const changed = condition => check(condition, 409, "species_enrichment_changed", "Artfassung oder Projektanmeldung wurde geändert. Bitte die Art neu öffnen.");
const validHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validChangeId = value => typeof value === "string" && /^[A-Za-z0-9_-]{8,120}$/.test(value);
const fields = (input, keys) => check(input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).length === keys.length
  && keys.every(key => Object.hasOwn(input, key)), 400, "invalid_species_enrichment", "Bitte die angezeigte Art und Vorschlagsauswahl verwenden.");

function displayValue(value) {
  if (value === null) return null;
  if (["string", "number"].includes(typeof value)) return String(value);
  if (Number.isSafeInteger(value.bytes) && typeof value.mimeType === "string") return { bytes: value.bytes, mimeType: value.mimeType };
  return "Vorhanden";
}

function review(value) {
  if (!value) return null;
  const { candidateId = null, targetDataHash = null, mode, complete, issues, changes, data } = value;
  const rejectableSound = candidateId && ["all", "missing", "nc-sounds"].includes(mode)
    && changes.some(change => change.field === "assets.files.sound.mp3") && proposedSoundRejectionKey(data?.assets?.credits);
  return { candidateId, targetDataHash: candidateId ? targetDataHash : null, mode, complete, issues: issues.map(({ code, message, blocking }) => ({ code, message, blocking })),
    ...(rejectableSound ? { rejectableSound: true } : {}),
    ...(value.manualAssetSlot ? { manualAssetSlot: value.manualAssetSlot } : {}),
    ...(value.manualSoundTrim ? { manualSoundTrim: true } : {}),
    changes: changes.map(({ field, before, after }) => ({ field, before: displayValue(before), after: displayValue(after) })) };
}

/** Private, per-species desktop workflow over the existing project cache and queue. */
export function createExplorerSpeciesEnrichment({ withClient, repoRoot, localMediaArchiveRoot, localMediaArchiveIdentitySha256, normalMediaReader, retireLocalWorkspace = false,
  providerOptions = () => ({ fetch: globalThis.fetch, iucnToken: process.env.IUCN_TOKEN, xenoToken: process.env.XENO_TOKEN }) } = {}) {
  const lifecycle = new AbortController();
  let activePreparation = null;
  const workingSource = repoRoot && !retireLocalWorkspace ? createLocalWorkingImportSource({ repoRoot }) : null;
  const localArchive = repoRoot && (!retireLocalWorkspace || localMediaArchiveRoot)
    ? createLocalMediaArchive({ repoRoot, archiveRoot: localMediaArchiveRoot, identitySha256: localMediaArchiveIdentitySha256 }) : null;
  function access(state, id, sourceScope, { online = false } = {}) {
    check(!lifecycle.signal.aborted, 409, "client_closed", "Die gemeinsame Projektverbindung wird geschlossen.");
    check(typeof id === "string" && id.length <= 120 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) && validHash(sourceScope),
      400, "invalid_species_enrichment", "Bitte eine gemeinsame Art wählen.");
    check(state.permissions.canEdit, 403, "forbidden", "Der Artvorschlag benötigt eine volle Bearbeitungsberechtigung.");
    changed(sourceScope === scope(state.status));
    check(!online || state.status.connection === "online", 409, "online_required", "Bitte zuerst mit dem gemeinsamen Projekt verbinden.");
  }
  function modes(options) {
    const hasIucn = typeof options.iucnToken === "string" && Boolean(options.iucnToken.trim());
    const hasXeno = typeof options.xenoToken === "string" && Boolean(options.xenoToken.trim());
    return [...(hasIucn && hasXeno ? ["missing", "all"] : []), ...(hasIucn ? ["data-only", "manual-maps"] : []), ...(hasXeno ? ["nc-sounds"] : [])];
  }
  function checkBinding(source, expected) {
    changed(same(source.sourceBindings, expected.sourceBindings) && same(source.actor, expected.actor));
  }
  async function archiveIdentity(object) {
    // The explicitly configured archive binds the shared record to its pinned identity file on read.
    if (localArchive.usesExternal) return object.data;
    const local = await workingSource.readSpeciesIdentityForAdoption(object.id);
    const identity = ({ genus, species }) => `${genus} ${species}`.normalize("NFC").toLocaleLowerCase("de");
    check(local.assets.assetName === object.data.assets.assetName && identity(local.input) === identity(object.data.input),
      409, "local_media_archive_identity_changed", "Lokale Mediensicherung und gemeinsame Art lassen sich nicht eindeutig zusammenführen.");
    return local;
  }
  async function verifyLocalSource(client, id, candidate) {
    if (!candidate.localSourceHash) return;
    const archiveGroup = Object.hasOwn(archiveModes, candidate.mode) ? archiveModes[candidate.mode] : null;
    const sourceHash = archiveGroup && localArchive
      ? (await localArchive.read(await archiveIdentity(await client.getObject("species", id, { serverOnly: true })), archiveGroup)).sourceHash
      : !archiveGroup && workingSource ? digest(objectJson((await workingSource.readSpeciesForAdoption(id)).record)) : null;
    check(sourceHash === candidate.localSourceHash, 409, "local_species_adoption_changed",
      archiveGroup ? "Die lokale Mediensicherung wurde seit der Vorschau geändert. Bitte erneut prüfen."
        : "Der lokale Artstand wurde seit der Vorschau geändert. Bitte die Übernahme erneut prüfen.");
  }
  async function capture(id, input, { allowCachedArt = false } = {}) {
    return withClient(async (client, state) => {
      const cached = allowCachedArt && state.status.connection === "offline";
      access(state, id, input.sourceScope, { online: !cached });
      let source;
      if (cached) {
        const expected = actor(state.status);
        const object = await client.getObject("species", id, { serverOnly: true, requiredBinding: expected });
        source = { object, sourceBindings: speciesEnrichmentSourceBindings(object, expected.projectId), actor: expected };
      } else source = await client.checkSpeciesEnrichmentSource(id);
      changed(source.object.revision === input.expectedRevision && stamp(source.object) === input.expectedEditRevision);
      return { ...source, cached };
    });
  }
  async function readOriginal(captured, slot, checkpoint, sourceScope, signal, fetchOptions) {
    const { object, sourceBindings, actor: expected } = captured;
    const binding = normalMediaBinding(object.data, { projectId: expected.projectId, slot });
    check(binding, 409, "species_enrichment_original_missing", "Für diese Art ist keine passende Originaldatei gebunden.");
    const { userVersion, ...requiredBinding } = expected;
    const result = await withClient(async (client, state) => {
      access(state, object.id, sourceScope, { online: true }); changed(same(actor(state.status), expected));
      try { return await client.normalMedia.readLocal({ contentId: binding.contentId, requiredBinding }, { signal }); }
      catch (error) { if (error.code !== "normal_media_not_local") throw error; }
      try { return await client.normalMedia.read({ speciesId: object.id, slot, expectedRevision: object.revision,
        expectedDataHash: sourceBindings.dataHash, requiredBinding }, { signal }); }
      catch (error) { if (!["normal_media_missing", "normal_media_incomplete", "normal_media_server_required"].includes(error.code)) throw error; }
      return null;
    });
    if (result) return result.buffer;
    const file = object.data.assets.files[slot];
    const url = new URL(`species-assets/${encodeURIComponent(object.data.assets.assetName)}/${slot}`, publicRoot).href;
    check(file.url === url, 409, "species_enrichment_original_missing", "Eine gebundene Artdatei fehlt auf diesem PC und im Projektdienst.");
    const fetchOriginal = createEnrichmentFetch({ fetch: fetchOptions, assertCurrent: checkpoint, signal, timeoutMs: 15000 });
    const response = await fetchOriginal(url, { credentials: "omit", redirect: "error", cache: "no-store" });
    check(response.status === 200 && (!response.url || response.url === url), 409, "species_enrichment_original_missing",
      "Die öffentliche Originaldatei konnte nicht gelesen werden.");
    return Buffer.from(await response.arrayBuffer());
  }
  async function prepare(id, input, signal) {
    fields(input, ["sourceScope", "expectedRevision", "expectedEditRevision", "mode"]);
    check(repoRoot, 503, "species_enrichment_unavailable", "Die Artvorbereitung ist auf diesem Gerät noch nicht eingerichtet.");
    check(!activePreparation, 409, "species_enrichment_busy", "Auf diesem Gerät kann jeweils eine gemeinsame Art vorbereitet werden.");
    const options = providerOptions();
    check(modes(options).includes(input.mode), 409, "species_source_access_required", "Die gewählte Aktualisierung benötigt die eingerichteten Quellenzugänge.");
    const combined = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
    const running = (async () => {
      const captured = await capture(id, input);
      const { object, sourceBindings, actor: expected } = captured;
      let lastRemoteCheck = performance.now();
      const checkpoint = () => withClient(async (client, state) => {
        access(state, id, input.sourceScope, { online: true });
        changed(same(actor(state.status), expected));
        const local = await client.getObject("species", id, { serverOnly: true });
        changed(same(speciesEnrichmentSourceBindings(local, expected.projectId), sourceBindings));
        if (performance.now() - lastRemoteCheck >= 1500) {
          checkBinding(await client.checkSpeciesEnrichmentSource(id), captured); lastRemoteCheck = performance.now();
        }
        return true;
      });
      const fetchOriginal = createEnrichmentFetch({ fetch: options.fetch, assertCurrent: checkpoint, signal: combined, timeoutMs: 15000 });
      const readNormalFile = ({ slot }) => readOriginal(captured, slot, checkpoint, input.sourceScope, combined, options.fetch);
      const preparer = createSpeciesEnrichmentPreparer({ logger: quiet, ...options, repoRoot, assertCurrent: async value => {
        changed(same(value, sourceBindings)); return checkpoint();
      }, readNormalFile });
      try {
        const value = await preparer.prepare({ speciesObject: object, projectId: expected.projectId, expectedSourceBindings: sourceBindings,
          mode: input.mode, signal: combined });
        check(!combined.aborted, 409, "species_enrichment_cancelled", "Die Artvorbereitung wurde abgebrochen.");
        if (!value.complete || !value.changes.length) return review(value);
        return withClient(async (client, state) => {
          access(state, id, input.sourceScope, { online: true }); changed(same(actor(state.status), expected));
          check(!combined.aborted, 409, "species_enrichment_cancelled", "Die Artvorbereitung wurde abgebrochen.");
          return review(await client.savePreparedSpeciesEnrichment(value, expected, { signal: combined }));
        });
      } finally { await preparer.close(); }
    })();
    activePreparation = running;
    try { return await running; } finally { activePreparation = null; }
  }

  async function prepareManual(id, input, signal, sound = false) {
    const portraitPrompt = !sound && input?.slot === "portrait.webp"
      && (Object.hasOwn(input, "additionalInstructions") || Object.hasOwn(input, "portraitOptions"));
    fields(input, ["sourceScope", "expectedRevision", "expectedEditRevision", "slot", "source", "reason", "careMode", "originalName",
      ...(sound ? ["audioBase64", "soundCredits"] : ["imageBase64"]),
      ...(portraitPrompt ? ["additionalInstructions", "portraitOptions"] : [])]);
    check(sound ? input.slot === "sound.mp3" : ["portrait.webp", "map.jpg"].includes(input.slot),
      400, "invalid_manual_species_media", "Die Dateiauswahl passt nicht zur Artdatei.");
    const mapLink = input.slot === "map.jpg" && input.imageBase64 === "";
    const localFile = typeof (sound ? input.audioBase64 : input.imageBase64) === "string" && !mapLink;
    check(!mapLink || input.careMode === "manual" && input.originalName === "", 400, "invalid_manual_species_map_link",
      "Ein direkter Kartenlink ist für eigene Pflege vorgesehen. Die IUCN-Browserangabe benötigt eine lokale Datei.");
    check(repoRoot, 503, "species_enrichment_unavailable", "Die Artvorbereitung ist auf diesem Gerät noch nicht eingerichtet.");
    check(!activePreparation, 409, "species_enrichment_busy", "Auf diesem Gerät kann jeweils eine gemeinsame Art vorbereitet werden.");
    const combined = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
    const running = (async () => {
      const captured = await capture(id, input, { allowCachedArt: localFile });
      const { object, sourceBindings, actor: expected } = captured;
      const uploadedOwnMap = input.slot === "map.jpg" && !mapLink && input.careMode === "manual";
      const source = uploadedOwnMap && typeof input.source === "string" && !input.source.trim()
        ? "Manuell aus Datei importiert (keine Quellen-URL angegeben)" : input.source;
      const portraitInstructions = portraitPrompt ? normalizeManualPortraitPrompt(input) : null;
      let manualAsset = normalizeManualSpeciesAsset({ slot: input.slot, source, importedAt: new Date().toISOString(),
        ...(input.slot === "map.jpg" ? { reason: input.reason, careMode: input.careMode,
          ...(mapLink ? { acquisition: "url" } : { originalName: input.originalName }) } : {}),
        ...(sound ? { reason: input.reason, originalName: input.originalName } : {}) });
      const credits = sound ? { text: manualSpeciesSoundCreditsText(buildManualSpeciesSoundCredits(object.data, manualAsset, input.soundCredits)) } : null;
      check(!combined.aborted, 409, "species_enrichment_cancelled", "Die Artvorbereitung wurde abgebrochen.");
      let media;
      if (mapLink) {
        try {
          const { buffer, originalName } = await fetchSharedMapLink(manualAsset.source, { ...providerOptions().mapLink, repoRoot, signal: combined });
          manualAsset.originalName = originalName;
          media = [preparedFile("map.jpg", buffer)];
        } catch (error) {
          check(!combined.aborted, 409, "species_enrichment_cancelled", "Die Artvorbereitung wurde abgebrochen.");
          check(false, 400, error.code === "IUCN_BROWSER_REQUIRED" ? "iucn_browser_required" : "invalid_manual_species_map_link",
            error.message || "Der direkte Kartenlink konnte nicht geprüft werden.");
        }
      } else {
        if (sound) media = await prepareManualSpeciesSound({ audioBase64: input.audioBase64, originalName: input.originalName, repoRoot, signal: combined });
        else {
          const { portraitDimensions, ...file } = await prepareManualSpeciesMedia({ slot: manualAsset.slot, imageBase64: input.imageBase64,
            originalName: input.originalName, repoRoot });
          media = [file];
          if (portraitInstructions) manualAsset = normalizeManualSpeciesAsset({ ...manualAsset,
            portraitDetails: { originalName: input.originalName, ...portraitDimensions, ...portraitInstructions } });
        }
      }
      if (credits) media.push(preparedFile("credits.json", Buffer.from(credits.text, "utf8")));
      const sourceResult = { generated: null, files: Object.fromEntries(media.map(file => [file.slot, file.metadata])), credits, assessmentBinding: null, manualAsset };
      const result = { ...projectSpeciesEnrichment({ speciesObject: object, projectId: expected.projectId, expectedSourceBindings: sourceBindings, result: sourceResult }),
        mode: "manual-media", sourceResult, media, proposedOnly: true, persistentCandidate: false };
      if (!result.complete || !result.changes.length) return review(result);
      return withClient(async (client, state) => {
        const cachedManualFile = localFile && state.status.connection === "offline";
        access(state, id, input.sourceScope, { online: !cachedManualFile });
        changed(same(actor(state.status), expected));
        check(!combined.aborted, 409, "species_enrichment_cancelled", "Die Artvorbereitung wurde abgebrochen.");
        const saved = await client.savePreparedSpeciesEnrichment(result, expected, { signal: combined, cachedManualFile });
        return { ...review({ ...saved, manualAssetSlot: input.slot }), ...(cachedManualFile ? { savedOffline: true } : {}) };
      });
    })();
    activePreparation = running;
    try { return await running; } finally { activePreparation = null; }
  }

  async function prepareTrim(id, input, signal) {
    fields(input, ["sourceScope", "expectedRevision", "expectedEditRevision", "segments"]);
    check(Array.isArray(input.segments) && input.segments.length >= 1 && input.segments.length <= 20, 400,
      "invalid_species_sound_trim", "Bitte einen bis zwanzig Soundabschnitte wählen.");
    for (const segment of input.segments) {
      fields(segment, ["start", "end"]);
      check(Number.isFinite(segment.start) && (segment.end === null || Number.isFinite(segment.end)), 400,
        "invalid_species_sound_trim", "Start und Ende müssen gültige Zeitangaben sein.");
    }
    check(repoRoot && !activePreparation, 409, "species_enrichment_busy", "Auf diesem Gerät kann jeweils eine gemeinsame Art vorbereitet werden.");
    const combined = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
    const running = (async () => {
      const captured = await capture(id, input, { allowCachedArt: true });
      const { object, sourceBindings, actor: expected, cached } = captured;
      const files = object.data.assets.files, sourceMedia = files["sound.mp3"];
      check(sourceMedia?.bytes > 0 && object.data.assets.credits, 409, "species_enrichment_original_missing",
        "Für diese Art ist keine Aufnahme mit Quellen- und Lizenzangaben gebunden.");
      const checkpoint = () => withClient(async (client, state) => {
        access(state, id, input.sourceScope, { online: true }); changed(same(actor(state.status), expected));
        const current = await client.getObject("species", id, { serverOnly: true });
        changed(same(speciesEnrichmentSourceBindings(current, expected.projectId), sourceBindings));
        return true;
      });
      const original = cached ? await withClient(async (client, state) => {
        access(state, id, input.sourceScope); changed(same(actor(state.status), expected));
        const current = await client.getObject("species", id, { serverOnly: true, requiredBinding: expected });
        changed(same(speciesEnrichmentSourceBindings(current, expected.projectId), sourceBindings));
        const binding = normalMediaBinding(current.data, { projectId: expected.projectId, slot: "sound.mp3" });
        check(binding, 409, "species_enrichment_original_missing", "Für diese Fassung ist keine Aufnahme gebunden.");
        const { userVersion, ...requiredBinding } = expected;
        try { return (await client.normalMedia.readLocal({ contentId: binding.contentId, requiredBinding }, { signal: combined })).buffer; }
        catch (error) {
          if (error.code !== "normal_media_not_local") throw error;
          check(false, 409, "species_sound_trim_original_not_offline", "Bitte die Originalaufnahme zuerst über „Artdateien offline verwenden“ herunterladen.");
        }
      }) : await readOriginal(captured, "sound.mp3", checkpoint, input.sourceScope, combined, providerOptions().fetch ?? globalThis.fetch);
      check(Buffer.isBuffer(original) && original.length === sourceMedia.bytes && digest(original) === sourceMedia.sha256, 409,
        "species_sound_trim_source_changed", "Die Quelldatei stimmt nicht mit der gebundenen Aufnahme überein.");
      const { media, originalDuration, outputDuration, segments } = await prepareTrimmedSpeciesSound({
        original, segments: input.segments, repoRoot, signal: combined,
      });
      const credits = { text: manualSpeciesSoundCreditsText(object.data.assets.credits) };
      media.push(preparedFile("credits.json", Buffer.from(credits.text, "utf8")));
      const sourceResult = { generated: null, files: Object.fromEntries(media.map(file => [file.slot, file.metadata])), credits, assessmentBinding: null,
        manualAsset: { slot: "sound.mp3", source: boundSpeciesSoundTrimSource(object.data), reason: SPECIES_SOUND_TRIM_REASON, importedAt: new Date().toISOString(),
          edit: { sourceSha256: sourceMedia.sha256, originalDuration, outputDuration, segments } } };
      const candidate = { ...projectSpeciesEnrichment({ speciesObject: object, projectId: expected.projectId, expectedSourceBindings: sourceBindings, result: sourceResult }),
        mode: "manual-media", sourceResult, media, proposedOnly: true, persistentCandidate: false };
      if (!candidate.complete || !candidate.changes.length) return review(candidate);
      return withClient(async (client, state) => {
        const cachedManualFile = cached && state.status.connection === "offline";
        access(state, id, input.sourceScope, { online: !cachedManualFile }); changed(same(actor(state.status), expected));
        combined.throwIfAborted();
        const saved = await client.savePreparedSpeciesEnrichment(candidate, expected, { signal: combined, cachedManualFile });
        return { ...review({ ...saved, manualAssetSlot: "sound.mp3", manualSoundTrim: true }), ...(cachedManualFile ? { savedOffline: true } : {}) };
      });
    })();
    activePreparation = running;
    try { return await running; } finally { activePreparation = null; }
  }

  async function prepareLocal(id, input, signal) {
    const restricted = input && Object.hasOwn(input, "mediaGroup");
    const fromArchive = input && Object.hasOwn(input, "archiveGroup");
    const replacement = input?.replaceExisting === true;
    fields(input, ["sourceScope", "expectedRevision", "expectedEditRevision", ...(restricted ? ["mediaGroup", "expectedLocalSourceHash"] : []),
      ...(restricted && replacement ? ["replaceExisting"] : []), ...(fromArchive ? ["archiveGroup"] : [])]);
    check(!restricted || validHash(input.expectedLocalSourceHash), 400, "invalid_species_enrichment",
      "Die Medienauswahl benötigt ihre geprüfte lokale Originalfassung.");
    check(!fromArchive || !restricted && typeof input.archiveGroup === "string" && Object.hasOwn(localMediaGroups, input.archiveGroup),
      400, "invalid_species_enrichment", "Bitte eine der drei festen lokalen Mediensicherungen der Art wählen.");
    check(fromArchive ? localArchive : workingSource && normalMediaReader, 503, "local_species_adoption_unavailable", "Die gewählte Artquelle ist auf diesem Gerät nicht eingerichtet.");
    check(!activePreparation, 409, "species_enrichment_busy", "Auf diesem Gerät kann jeweils eine gemeinsame Art vorbereitet werden.");
    const combined = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
    const running = (async () => {
      const captured = await capture(id, input);
      const { object, sourceBindings, actor: expected } = captured;
      if (replacement || fromArchive) await withClient(async (client, state) => {
        access(state, id, input.sourceScope, { online: true }); changed(same(actor(state.status), expected));
        check((await client.capabilities()).speciesLocalMediaReplacement === 1, 409, "species_local_media_replacement_server_required",
          "Der Projektdienst benötigt zuerst das Update für den geprüften Austausch lokaler Artdateien.");
      });
      if (fromArchive) {
        const { archiveGroup } = input, identity = await archiveIdentity(object);
        const old = await localArchive.read(identity, archiveGroup);
        if (old.rebuildSpectrogram) {
          const sound = old.media.find(file => file.slot === "sound.mp3");
          const [, spectrum] = await prepareSpeciesSoundFiles({ sound: sound.buffer, repoRoot, signal: combined });
          old.media.push(spectrum);
          old.overrides.spectrogram = { stale: false, soundSha256: sound.metadata.sha256,
            spectrogramSha256: spectrum.metadata.sha256, generatedAt: new Date().toISOString() };
        }
        const sourceResult = { generated: null, files: Object.fromEntries(old.media.map(file => [file.slot, file.metadata])),
          credits: old.metadata["credits.json"] ? { text: old.metadata["credits.json"].text } : null, assessmentBinding: null,
          localAdoption: { assetName: identity.assets.assetName, scientificName: `${identity.input.genus} ${identity.input.species}`,
            // The old local package contains no separately verified IUCN assessment binding.
            sourceHash: old.sourceHash, assessmentBinding: null, portraitDetails: old.metadata["portrait.json"] ?? null,
            replaceMediaGroup: archiveGroup, overrides: old.overrides } };
        const candidate = { ...projectSpeciesEnrichment({ speciesObject: object, projectId: expected.projectId,
          expectedSourceBindings: sourceBindings, result: sourceResult }), mode: `local-archive-${archiveGroup}`,
          sourceResult, media: old.media, proposedOnly: true, persistentCandidate: false };
        if (!candidate.complete || !candidate.changes.length) return review(candidate);
        return withClient(async (client, state) => {
          access(state, id, input.sourceScope, { online: true }); changed(same(actor(state.status), expected));
          combined.throwIfAborted();
          return review(await client.savePreparedSpeciesEnrichment(candidate, expected, { signal: combined }));
        });
      }
      const local = await workingSource.readSpeciesForAdoption(id), source = local.record;
      const sourceHash = digest(objectJson(source));
      check(!restricted || sourceHash === input.expectedLocalSourceHash, 409, "local_species_adoption_changed",
        "Die lokalen Originaldateien oder ihre Zuordnung wurden seit dem Vergleich geändert.");
      const group = restricted && reviewableLocalMediaGroups(source, object.data, { allowReplacement: replacement })
        .find(({ key, replacesExisting }) => key === input.mediaGroup && Boolean(replacesExisting) === replacement);
      check(!restricted || group, 409, "local_species_adoption_media_conflict",
        "Diese Mediengruppe ist lokal unvollständig, unverändert oder weicht von der bestätigten Auswahl ab.");
      const slots = group ? localMediaGroups[group.key].slots : [...NORMAL_MEDIA_SLOTS, "credits.json", "portrait.json"];
      if (slots.includes("sound.mp3") && source.assets.files["sound.mp3"]) {
        check(!currentSoundSourceRejected(source.assets.credits, object.data.assets.overrides.sound?.rejectedSources),
          409, "local_species_adoption_rejected_sound", "Diese lokale Tonquelle wurde im gemeinsamen Bestand bereits abgelehnt.");
      }
      const media = [];
      for (const slot of NORMAL_MEDIA_SLOTS) {
        if (!slots.includes(slot) || !source.assets.files[slot]?.bytes) continue;
        combined.throwIfAborted();
        const original = await normalMediaReader.read(source, { projectId: expected.projectId, slot });
        media.push(preparedFile(slot, original.buffer));
      }
      const credits = slots.includes("credits.json") && local.metadata["credits.json"] !== undefined ? { text: local.metadata["credits.json"] } : null;
      if (credits) media.push(preparedFile("credits.json", Buffer.from(credits.text, "utf8")));
      const portrait = slots.includes("portrait.json") && source.assets.files["portrait.json"];
      const portraitDetails = portrait ? { text: local.metadata["portrait.json"], sha256: portrait.sha256, bytes: portrait.bytes } : null;
      const overrides = Object.fromEntries(["map", "portrait", "sound", "spectrogram"].flatMap(role =>
        Object.hasOwn(source.assets.overrides, role) ? [[role, source.assets.overrides[role]]] : []));
      if (replacement && group.key === "portrait" && portraitDetails && !object.data.assets.portraitMetadata
        && !object.data.assets.files["portrait.json"]
        && object.data.assets.files["portrait.webp"]?.sha256 === source.assets.files["portrait.webp"]?.sha256) {
        // Adding details to the very same image must retain its shared provenance and protection.
        overrides.portrait = { ...object.data.assets.overrides.portrait, metadataSha256: portraitDetails.sha256 };
      }
      const sourceResult = { generated: restricted ? null : source.generated, files: Object.fromEntries(media.map(file => [file.slot, file.metadata])),
        credits, assessmentBinding: null, localAdoption: { assetName: source.assets.assetName, scientificName: `${source.input.genus} ${source.input.species}`,
          sourceHash, assessmentBinding: source.assessmentBinding, portraitDetails, overrides,
          ...(replacement && { replaceMediaGroup: group.key }) } };
      const candidate = { ...projectSpeciesEnrichment({ speciesObject: object, projectId: expected.projectId, expectedSourceBindings: sourceBindings, result: sourceResult }),
        mode: "local-exact", sourceResult, media, proposedOnly: true, persistentCandidate: false };
      if (!candidate.complete || !candidate.changes.length) return review(candidate);
      return withClient(async (client, state) => {
        access(state, id, input.sourceScope, { online: true }); changed(same(actor(state.status), expected));
        combined.throwIfAborted();
        return review(await client.savePreparedSpeciesEnrichment(candidate, expected, { signal: combined }));
      });
    })();
    activePreparation = running;
    try { return await running; } finally { activePreparation = null; }
  }

  async function stage(id, input) {
    fields(input, ["sourceScope", "candidateId", "targetDataHash"]);
    check(validHash(input.candidateId) && validHash(input.targetDataHash), 400, "invalid_species_enrichment", "Bitte den gespeicherten Vorschlag zuerst prüfen.");
    const stageCurrent = client => client.stagePreparedSpeciesEnrichment(input.candidateId, input.targetDataHash);
    const result = await withClient(async (client, state) => {
      access(state, id, input.sourceScope, { online: true });
      const candidate = await client.readPreparedSpeciesEnrichment(input.candidateId, { expectedSpecies: id, includeMedia: false });
      changed(candidate?.candidateId === input.candidateId && candidate.targetDataHash === input.targetDataHash);
      await verifyLocalSource(client, id, candidate);
      const previousSlots = candidate.replaceMediaGroup ? LOCAL_ADOPTION_MEDIA_GROUPS[candidate.replaceMediaGroup]
        : candidate.protectedMapReview ? ["map.jpg"] : candidate.manualSoundTrim ? ["sound.mp3", "spectrogram.webp"] : [];
      if (previousSlots.length) {
        const captured = await client.checkSpeciesEnrichmentSource(id);
        changed(same(captured.sourceBindings, candidate.sourceBindings));
        const originals = previousSlots.filter(slot => NORMAL_MEDIA_SLOTS.includes(slot)
          && normalMediaBinding(captured.object.data, { projectId: captured.actor.projectId, slot }));
        if (originals.length) return { captured, originals, candidate };
      }
      return { queued: await stageCurrent(client) };
    });
    if (result.captured) {
      const { actor: expected, object, sourceBindings } = result.captured;
      const { userVersion, ...requiredBinding } = expected;
      const signal = lifecycle.signal;
      const originals = [];
      for (const slot of result.originals) {
        const available = await withClient(async (client, state) => {
          access(state, id, input.sourceScope, { online: true }); changed(same(actor(state.status), expected));
          return (await client.normalMedia.status({ speciesId: id, slot, expectedRevision: object.revision,
            expectedDataHash: sourceBindings.dataHash, requiredBinding }, { signal })).available;
        });
        if (available) continue;
        const buffer = await readOriginal(result.captured, slot, () => !signal.aborted, input.sourceScope, signal,
          providerOptions().fetch ?? globalThis.fetch);
        originals.push({ slot, buffer });
      }
      result.queued = await withClient(async (client, state) => {
        access(state, id, input.sourceScope, { online: true }); changed(same(actor(state.status), expected));
        for (const { slot, buffer } of originals) await client.normalMedia.upload({ speciesId: id, slot, buffer,
          expectedRevision: object.revision, expectedDataHash: sourceBindings.dataHash, requiredBinding }, { signal });
        if (Object.hasOwn(archiveModes, result.candidate.mode)) await verifyLocalSource(client, id, result.candidate);
        return stageCurrent(client);
      });
    }
    return { candidateId: result.queued.candidateId, changeId: result.queued.changeId, state: "queued", acceptedRevision: null };
  }

  return Object.freeze({
    get busy() { return activePreparation !== null; },
    status: (id, input) => withClient(async (client, state) => {
      const selectedModes = input?.editorModes;
      fields(input, selectedModes === undefined ? ["sourceScope"] : ["sourceScope", "editorModes"]);
      check(selectedModes === undefined || Array.isArray(selectedModes) && selectedModes.length > 0 && selectedModes.length <= editorModes.size
        && new Set(selectedModes).size === selectedModes.length && selectedModes.every(mode => editorModes.has(mode)),
      400, "invalid_species_enrichment", "Bitte einen gültigen Arteditor für die Vorschlagsprüfung verwenden.");
      access(state, id, input.sourceScope);
      const { candidate, pending, hasPendingChanges, staleManualFiles } = await client.speciesEnrichmentStatus(id, selectedModes);
      const object = await client.getObject("species", id, { serverOnly: true });
      const archived = [];
      const applicableArchives = Object.entries(archiveModes).filter(([mode]) => !selectedModes || selectedModes.includes(mode));
      if (localArchive && state.status.connection === "online" && applicableArchives.length) {
        try {
          const identity = await archiveIdentity(object);
          for (const [mode, group] of applicableArchives) if (await localArchive.describe(identity, group)) archived.push(mode);
        } catch (error) {
          if (!["local_species_adoption_ambiguous", "local_working_sources_unavailable", "local_media_archive_identity_changed",
            "local_media_archive_unverified"].includes(error.code)) throw error;
        }
      }
      const canTrim = object.data.assets?.files?.["sound.mp3"]?.bytes > 0 && Boolean(object.data.assets.credits);
      const offlineSound = { sound: false, spectrogram: false };
      const offlineImages = { map: false, portrait: false };
      if (state.status.connection === "offline" && typeof client.normalMedia?.describeLocal === "function") {
        const { userVersion, ...requiredBinding } = actor(state.status);
        for (const [availability, role, slot] of [
          [offlineImages, "map", "map.jpg"],
          [offlineImages, "portrait", "portrait.webp"],
          ...(canTrim ? [[offlineSound, "sound", "sound.mp3"], [offlineSound, "spectrogram", "spectrogram.webp"]] : []),
        ]) {
          const binding = normalMediaBinding(object.data, { projectId: requiredBinding.projectId, slot });
          if (!binding) continue;
          try {
            const value = await client.normalMedia.describeLocal({ contentId: binding.contentId, requiredBinding });
            availability[role] = value.localAvailable === true && value.metadata?.complete === true
              && value.metadata.contentId === binding.contentId;
          } catch (error) { if (error.code !== "normal_media_not_local") throw error; }
        }
      }
      return { candidate: review(candidate), pending, hasPendingChanges, ...(staleManualFiles?.length ? { staleManualFiles } : {}),
        ...(state.status.connection === "offline" ? { offlineSound, offlineImages } : {}),
        modes: repoRoot ? [...modes(providerOptions()), "portrait-file", "map-file", "sound-file",
          ...(canTrim && (state.status.connection === "online" || offlineSound.sound) ? ["sound-trim"] : []),
          ...(workingSource && normalMediaReader ? ["local-exact"] : []), ...archived] : [], busy: activePreparation !== null };
    }),
    prepare, prepareManual, prepareTrim, prepareLocal, prepareManualSound: (id, input, signal) => prepareManual(id, input, signal, true),
    async portraitPrompt(id, input) {
      fields(input, ["sourceScope", "expectedRevision", "expectedEditRevision", "additionalInstructions", "portraitOptions"]);
      const instructions = normalizeManualPortraitPrompt(input);
      const { object } = await capture(id, input, { allowCachedArt: true });
      const species = projectSpeciesRecordToExplorer(object);
      const { prompt, promptVersion, promptSha256 } = buildManualPortraitPrompt(species, instructions);
      return { prompt, promptVersion, promptSha256, fileName: `${species.safeName}.png` };
    },
    file: (id, { sourceScope, candidateId, slot }) => withClient(async (client, state) => {
      access(state, id, sourceScope);
      return client.readPreparedSpeciesEnrichmentFile(id, candidateId, slot);
    }),
    stage,
    sync: (id, input) => withClient(async (client, state) => {
      fields(input, ["sourceScope", "changeId"]); access(state, id, input.sourceScope, { online: true });
      check(validChangeId(input.changeId), 400, "invalid_species_enrichment", "Bitte einen vorgemerkten Artvorschlag auswählen.");
      const { pending } = await client.speciesEnrichmentStatus(id);
      changed(pending?.changeId === input.changeId);
      const result = await client.sync({ kind: "species", id });
      const receipt = result.speciesEnrichmentResults?.find(value => value.changeId === input.changeId);
      check(receipt, 502, "invalid_response", "Der Abgleich dieses Artvorschlags wurde nicht eindeutig bestätigt.");
      return receipt;
    }),
    async close() { lifecycle.abort(); await Promise.allSettled(activePreparation ? [activePreparation] : []); },
  });
}
