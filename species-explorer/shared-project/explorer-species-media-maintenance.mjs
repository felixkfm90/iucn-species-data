import { check } from "./errors.mjs";
import { digest, objectJson, transportJson } from "./security.mjs";
import { normalMediaBinding } from "./normal-media.mjs";
import { createEnrichmentFetch } from "./species-enrichment-transport.mjs";

const publicAssets = "https://felixkfm90.github.io/iucn-species-data/species-assets/";
const slotsByType = {
  map: ["map.jpg"],
  portrait: ["portrait.webp"],
  sound: ["sound.mp3", "spectrogram.webp"],
};
const sha256 = /^[a-f0-9]{64}$/;
const revision = /^[a-f0-9-]{36}$/;

export function createExplorerSpeciesMediaMaintenance({ withClient, fetch = globalThis.fetch }) {
  async function perform(phase, id, input, signal) {
    return withClient(async (client, state) => {
      const { status, permissions } = state;
      check(permissions.canEdit === true && status.connection === "online", 403, "forbidden",
        "Das Löschen und Wiederherstellen von Artdateien benötigt eine Verbindung mit Bearbeitungsrechten.");
      const proposedSound = input?.action === "reject-proposed-source";
      const expectedKeys = phase === "status" ? ["sourceScope", "expectedRevision"] : ["sourceScope", "expectedRevision", "type", "action",
        ...(phase === "save" ? ["confirmation"] : []), ...(proposedSound ? ["candidateId", "targetDataHash"] : [])];
      check(input && Object.keys(input).length === expectedKeys.length && expectedKeys.every(key => Object.hasOwn(input, key))
        && typeof input.expectedRevision === "string" && revision.test(input.expectedRevision)
        && (phase === "status" || Object.hasOwn(slotsByType, input.type) && (["delete", "restore"].includes(input.action)
          || input.type === "sound" && ["reject-source", "reset-rejections", "reject-proposed-source"].includes(input.action)))
        && (!proposedSound || [input.candidateId, input.targetDataHash].every(value => typeof value === "string" && sha256.test(value)))
        && (phase !== "save" || typeof input.confirmation === "string" && sha256.test(input.confirmation)), 400,
      "invalid_species_media_maintenance", "Bitte die angezeigte gemeinsame Artdatei und Fassung prüfen.");
      const { sourceScope, candidateId, targetDataHash, ...payload } = input;
      const requiredBinding = { baseUrl: status.baseUrl, projectId: status.projectId, userId: status.user.id,
        role: status.user.role, userVersion: status.user.version };
      check(sourceScope === digest(transportJson([requiredBinding.baseUrl, requiredBinding.projectId, requiredBinding.userId])),
        409, "species_media_maintenance_changed", "Projekt oder angemeldete Person wurde gewechselt. Bitte die Art erneut öffnen.");
      if (proposedSound) {
        const candidate = await client.readPreparedSpeciesEnrichment(candidateId, { expectedSpecies: id, includeMedia: false, includeSourceResult: true });
        check(candidate.targetDataHash === targetDataHash && candidate.sourceBindings.objectRevision === payload.expectedRevision
          && ["all", "missing", "nc-sounds"].includes(candidate.mode)
          && candidate.changes.some(change => change.field === "assets.files.sound.mp3"),
        409, "species_sound_proposal_changed", "Der Tonvorschlag hat sich geändert. Bitte erneut prüfen.");
        payload.proposal = { sourceBindings: candidate.sourceBindings, result: candidate.sourceResult, targetDataHash };
      }
      const request = () => client.speciesMediaMaintenance(id, phase, payload, { requiredBinding });
      signal?.throwIfAborted();
      const result = await request();
      if (phase !== "preview") return result;
      check(Array.isArray(result.needsBackup) && new Set(result.needsBackup).size === result.needsBackup.length
        && result.needsBackup.every(slot => slotsByType[payload.type].includes(slot)),
      502, "invalid_response", "Die Originaldateien konnten nicht eindeutig bestimmt werden.");
      if (!result.needsBackup.length) return result;
      const current = await client.getObject("species", id, { serverOnly: true, requiredBinding });
      check(current.revision === payload.expectedRevision && !current.localPending && !current.localConflict, 409,
        "species_media_maintenance_changed", "Die Artfassung wurde seit der Vorschau geändert.");
      const expectedDataHash = digest(objectJson(current.data));
      const { userVersion, ...mediaBinding } = requiredBinding;
      for (const slot of result.needsBackup) {
        signal?.throwIfAborted();
        const binding = normalMediaBinding(current.data, { projectId: requiredBinding.projectId, slot });
        check(binding, 502, "invalid_response", "Der Projektdienst verlangt eine nicht gebundene Artdatei.");
        let original = null;
        try { original = await client.normalMedia.readLocal({ contentId: binding.contentId, requiredBinding: mediaBinding }, { signal }); }
        catch (error) { if (error.code !== "normal_media_not_local") throw error; }
        if (!original) {
          const url = new URL(`${encodeURIComponent(current.data.assets.assetName)}/${slot}`, publicAssets).href;
          check(current.data.assets.files[slot].url === url, 409, "species_media_backup_unavailable",
            "Die Sicherung benötigt die unveränderte Originaldatei. Die Artdatei wurde nicht entfernt.");
          const readOriginal = createEnrichmentFetch({ fetch, signal, timeoutMs: 15000, assertCurrent: () => true });
          const response = await readOriginal(url, { redirect: "error", credentials: "omit", cache: "no-store" });
          check(response.status === 200 && (!response.url || response.url === url), 409, "species_media_backup_unavailable",
            "Die gebundene öffentliche Originaldatei konnte nicht gesichert werden.");
          original = { buffer: Buffer.from(await response.arrayBuffer()) };
        }
        check(original.buffer?.length === binding.asset.bytes && digest(original.buffer) === binding.asset.sha256,
          409, "species_media_backup_unavailable", "Die Originaldatei stimmt nicht mit ihrer Prüfsumme überein. Die Artdatei bleibt erhalten.");
        await client.normalMedia.upload({ speciesId: id, slot, expectedRevision: payload.expectedRevision, expectedDataHash,
          requiredBinding: mediaBinding, buffer: original.buffer }, { signal });
      }
      return request();
    });
  }
  return Object.freeze({
    status: (id, input, signal) => perform("status", id, input, signal),
    preview: (id, input, signal) => perform("preview", id, input, signal),
    save: (id, input, signal) => perform("save", id, input, signal),
  });
}
