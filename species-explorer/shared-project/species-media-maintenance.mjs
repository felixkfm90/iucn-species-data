import { randomBytes } from "node:crypto";
import { NORMAL_MEDIA_SLOTS, normalMediaBinding } from "./normal-media.mjs";
import { canonicalJson, digest, objectJson } from "./security.mjs";
import { check } from "./errors.mjs";
import { SPECIES_RECORD_TYPE, validateSpeciesRecord } from "./species-record.mjs";
import { speciesNormalAssetMetadata } from "./species-editorial.mjs";
import { knownSoundRejectionKey, normalizeSoundRejectionKey, proposedSoundRejectionKey } from "../../scripts/sound-rejection-key.mjs";
import { projectSpeciesEnrichment } from "./species-enrichment.mjs";

const groups = Object.freeze({
  map: { slots: { map: "map.jpg" }, overrides: ["map"], metadata: null },
  portrait: { slots: { portrait: "portrait.webp", portraitDetails: "portrait.json" }, overrides: ["portrait"], metadata: "portraitMetadata" },
  sound: { slots: { sound: "sound.mp3", spectrogram: "spectrogram.webp", credits: "credits.json" },
    overrides: ["sound", "spectrogram"], metadata: "credits" },
});
const types = Object.keys(groups);
const writers = ["admin", "publisher", "contributor"];
const actions = ["delete", "restore"];
const soundActions = ["reject-source", "reject-proposed-source", "reset-rejections"];
const hash = /^[a-f0-9]{64}$/;
const revision = /^[a-f0-9-]{36}$/;
const lifetime = 5 * 60 * 1000;

function validateInput(input, phase) {
  const proposedSound = input?.action === "reject-proposed-source";
  const keys = phase === "status" ? ["expectedRevision"] : ["expectedRevision", "type", "action",
    ...(phase === "save" ? ["confirmation"] : []), ...(proposedSound ? ["proposal"] : [])];
  check(input && Object.getPrototypeOf(input) === Object.prototype
    && Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key))
    && typeof input.expectedRevision === "string" && revision.test(input.expectedRevision)
    && (phase === "status" || types.includes(input.type) && (actions.includes(input.action)
      || input.type === "sound" && soundActions.includes(input.action)))
    && (!proposedSound || input.proposal && Object.getPrototypeOf(input.proposal) === Object.prototype
      && Object.keys(input.proposal).length === 3 && ["sourceBindings", "result", "targetDataHash"].every(key => Object.hasOwn(input.proposal, key))
      && typeof input.proposal.targetDataHash === "string" && hash.test(input.proposal.targetDataHash))
    && (phase !== "save" || typeof input.confirmation === "string" && hash.test(input.confirmation)),
  400, "invalid_species_media_maintenance", "Bitte die gewählte Artdatei und ihre angezeigte Fassung prüfen.");
}

function rejections(data) { return Array.isArray(data.assets.overrides.sound?.rejectedSources) ? data.assets.overrides.sound.rejectedSources : []; }

function groupState(data, { slots, overrides, metadata }) {
  return {
    files: Object.fromEntries(Object.values(slots).map(slot => {
      const file = data.assets.files[slot];
      return [slot, file ? { id: file.id, bytes: file.bytes, sha256: file.sha256, mimeType: file.mimeType } : null];
    })),
    overrides: Object.fromEntries(overrides.map(key => {
      const value = data.assets.overrides[key] ?? null;
      if (key !== "sound" || !value) return [key, value];
      const { rejectedSources, ...fileCare } = value;
      return [key, fileCare];
    })),
    metadata: metadata ? data.assets[metadata] : null,
  };
}

function hasMedia(value) {
  return Object.values(value.files).some(file => file && file.bytes > 0) || value.metadata !== null;
}

function assertSameSpecies(before, candidate) {
  check(candidate.type === SPECIES_RECORD_TYPE && before.id === candidate.id && before.assets.assetName === candidate.assets.assetName,
    409, "species_media_history_changed", "Diese frühere Dateifassung gehört zu einer anderen Artablage.");
}

function projectMedia(before, projectId, type, oldRecord) {
  const group = groups[type];
  const result = structuredClone(before);
  for (const [role, slot] of Object.entries(group.slots)) {
    const file = oldRecord?.assets.files[slot];
    if (file) {
      result.assets.files[slot] = { ...file };
      // The public path can already refer to later bytes. A restored normal file
      // uses the immutable project copy checked against the historical hash.
      if (NORMAL_MEDIA_SLOTS.includes(slot)) delete result.assets.files[slot].url;
    } else delete result.assets.files[slot];
    if (result.schemaVersion === 2 && Object.hasOwn(result.editorial.normalAssets, role)) {
      const metadata = oldRecord?.schemaVersion === 2 ? oldRecord.editorial.normalAssets[role]
        : file?.bytes > 0 ? speciesNormalAssetMetadata(oldRecord, projectId, role) : null;
      check(!metadata || !result.editorial.gallery.some(image => image.asset.id === metadata.id
        && canonicalJson(image.asset) !== canonicalJson(metadata)),
      409, "species_media_gallery_changed", "Die Dateikennung wird bereits mit einer anderen Fassung in der Galerie verwendet.");
      result.editorial.normalAssets[role] = metadata;
    }
  }
  for (const key of group.overrides) {
    if (Object.hasOwn(oldRecord?.assets.overrides ?? {}, key)) result.assets.overrides[key] = oldRecord.assets.overrides[key];
    else delete result.assets.overrides[key];
  }
  if (type === "sound" && !oldRecord) {
    const rejectedSources = rejections(before);
    if (rejectedSources.length) result.assets.overrides.sound = {
      rejectedSources, manual: false, protectFromPipeline: false,
      reason: "Soundpaket wurde manuell gelöscht; bereits abgelehnte Quellen bleiben gespeichert.",
    };
  }
  if (type === "sound" && oldRecord && rejections(before).length) {
    const entries = new Map([...rejections(oldRecord), ...rejections(before)].map(entry => [normalizeSoundRejectionKey(entry?.key), entry]));
    result.assets.overrides.sound = { ...result.assets.overrides.sound, rejectedSources: [...entries.values()] };
  }
  if (group.metadata) result.assets[group.metadata] = oldRecord?.assets[group.metadata] ?? null;
  return result;
}

export function createSpeciesMediaMaintenance({ db, actor, transaction, audit, normalMedia, objectRow, version, insertVersion, payload, clock = Date.now }) {
  const confirmations = new Map();
  const projectId = () => db.prepare("SELECT value FROM meta WHERE key='project_id'").get().value;

  function context(token, id, input, phase) {
    const user = actor(token, writers, { write: true });
    validateInput(input, phase);
    const row = objectRow("species", id);
    check(row.current_revision === input.expectedRevision, 409, "species_media_maintenance_changed",
      "Die gemeinsame Artfassung wurde inzwischen geändert. Bitte erneut öffnen.");
    const object = version("species", id, row.current_revision), { data } = object;
    check(data.type === SPECIES_RECORD_TYPE, 409, "species_media_record_required", "Diese Art besitzt noch keine bearbeitbare gemeinsame Medienfassung.");
    return { row, user, object, ordinal: object.ordinal, data: validateSpeciesRecord(data, id), projectId: projectId() };
  }

  function history(current, selectedTypes = types) {
    const previous = new Map();
    const fingerprints = new Map(selectedTypes.map(type => [type, canonicalJson(groupState(current.data, groups[type]))]));
    for (const entry of db.prepare("SELECT revision,created_at,data FROM versions WHERE kind='species' AND id=? AND ordinal<? ORDER BY ordinal DESC")
      .iterate(current.data.id, current.ordinal)) {
      const candidate = JSON.parse(entry.data);
      if (candidate.type !== SPECIES_RECORD_TYPE || candidate.assets.assetName !== current.data.assets.assetName) continue;
      for (const type of selectedTypes) {
        if (previous.has(type)) continue;
        const values = groupState(candidate, groups[type]);
        if (hasMedia(values) && canonicalJson(values) !== fingerprints.get(type)) previous.set(type, { ...entry, data: candidate });
      }
      if (previous.size === selectedTypes.length) break;
    }
    return previous;
  }

  function eligible(current, input) {
    if (input.action === "reject-source") {
      const key = knownSoundRejectionKey(current.data.assets.credits);
      check(current.data.assets.files["sound.mp3"]?.bytes > 0 && key && key.length <= 1000
        && !rejections(current.data).some(item => normalizeSoundRejectionKey(item?.key) === key),
      409, "species_sound_source_unavailable", "Die aktuelle Tonquelle ist nicht eindeutig vorhanden oder wurde bereits abgelehnt.");
      return null;
    }
    if (input.action === "reset-rejections") {
      check(rejections(current.data).length > 0, 409, "species_sound_no_rejections", "Für diese Art wurden keine Tonquellen abgelehnt.");
      return null;
    }
    if (input.action === "reject-proposed-source") {
      check(!db.prepare("SELECT 1 FROM conflicts WHERE kind='species' AND object_id=? AND resolved_at IS NULL LIMIT 1").get(current.data.id),
        409, "species_sound_proposal_changed", "Bitte zuerst den offenen Artkonflikt prüfen.");
      return null;
    }
    if (input.action === "restore") {
      const previous = history(current, [input.type]).get(input.type);
      check(previous, 409, "species_media_no_backup", "Für diese Artdatei liegt noch keine frühere Fassung vor.");
      assertSameSpecies(current.data, previous.data);
      return previous;
    }
    check(hasMedia(groupState(current.data, groups[input.type])), 409, "species_media_already_missing",
      "Diese Artdatei ist bereits entfernt.");
    return null;
  }

  function project(current, input, previous) {
    if (actions.includes(input.action)) return projectMedia(current.data, current.projectId, input.type, previous?.data);
    const data = structuredClone(current.data);
    if (input.action === "reset-rejections") {
      delete data.assets.overrides.sound.rejectedSources;
    } else {
      let credits = data.assets.credits;
      if (input.action === "reject-proposed-source") {
        const { sourceBindings, result, targetDataHash } = input.proposal;
        check(result && !Object.hasOwn(result, "manualAsset") && !Object.hasOwn(result, "localAdoption"),
          409, "species_sound_proposal_changed", "Es können nur geprüfte Suchvorschläge abgelehnt werden.");
        const proposal = projectSpeciesEnrichment({ speciesObject: current.object, projectId: current.projectId, expectedSourceBindings: sourceBindings, result });
        const proposedCredits = proposal.data.assets.credits, key = proposedSoundRejectionKey(proposedCredits);
        check(proposal.complete && proposal.changes.some(change => change.field === "assets.files.sound.mp3")
          && digest(objectJson(proposal.data)) === targetDataHash && key
          && !rejections(data).some(item => normalizeSoundRejectionKey(item?.key) === key),
        409, "species_sound_proposal_changed", "Der Tonvorschlag ist veraltet oder die Quelle ist bereits abgelehnt. Bitte erneut prüfen.");
        credits = proposedCredits;
      }
      const source = Object.fromEntries(["source", "url", "recordist", "license"].flatMap(key =>
        typeof credits[key] === "string" ? [[key, credits[key]]] : []));
      data.assets.overrides.sound = { ...data.assets.overrides.sound, rejectedSources: [...rejections(data),
        { ...source, key: knownSoundRejectionKey(credits), rejectedAt: new Date(clock()).toISOString() }] };
    }
    return data;
  }

  function missingBackup(token, data, type, projectId) {
    return Object.values(groups[type].slots).filter(slot => {
      if (!NORMAL_MEDIA_SLOTS.includes(slot)) return false;
      const binding = normalMediaBinding(data, { projectId, slot });
      if (!binding) return false;
      try {
        return !normalMedia.get(token, binding.contentId).complete;
      } catch (error) {
        if (error.code !== "normal_media_not_found") throw error;
        return true;
      }
    });
  }

  function requestHash(id, user, input) {
    return digest(canonicalJson({ kind: "species-media-maintenance", id, userVersion: user.version, ...input }));
  }

  return Object.freeze({
    status(token, id, input) {
      return transaction(() => {
        const current = context(token, id, input, "status");
        const sources = history(current);
        const rejected = rejections(current.data), key = knownSoundRejectionKey(current.data.assets.credits);
        return { revision: current.row.current_revision, availability: Object.fromEntries(types.map(type => [type,
          { delete: hasMedia(groupState(current.data, groups[type])), restore: sources.has(type), ...(type === "sound" ? {
            "reject-source": Boolean(current.data.assets.files["sound.mp3"]?.bytes > 0 && key && key.length <= 1000
              && !rejected.some(item => normalizeSoundRejectionKey(item?.key) === key)),
            "reset-rejections": rejected.length > 0,
          } : {}) }])) };
      }, { readOnly: true });
    },
    preview(token, id, input) {
      return transaction(() => {
        const current = context(token, id, input, "preview");
        const previous = eligible(current, input);
        const needsBackup = ["reset-rejections", "reject-proposed-source"].includes(input.action)
          ? [] : missingBackup(token, current.data, input.type, current.projectId);
        if (previous) check(!missingBackup(token, previous.data, input.type, current.projectId).length,
          409, "species_media_backup_unavailable", "Für die frühere Fassung fehlen geprüfte Originaldateien im Projektdienst.");
        if (needsBackup.length) return { revision: input.expectedRevision, needsBackup };
        payload("species", id, project(current, input, previous));
        const now = clock();
        for (const [key, value] of confirmations) if (value.deadline <= now) confirmations.delete(key);
        while (confirmations.size >= 128) confirmations.delete(confirmations.keys().next().value);
        const confirmation = randomBytes(32).toString("hex");
        confirmations.set(confirmation, { actorId: current.user.id, session: current.user.session_hash,
          deadline: now + lifetime, requestHash: requestHash(id, current.user, { ...input, confirmation }) });
        return { revision: input.expectedRevision, confirmation, needsBackup: [], backupDate: previous?.created_at ?? null };
      }, { readOnly: true });
    },
    save(token, id, input) {
      return transaction(() => {
        const user = actor(token, writers, { write: true });
        validateInput(input, "save");
        const request = requestHash(id, user, input);
        const prior = db.prepare("SELECT request_hash,result FROM changes WHERE author_id=? AND change_id=?").get(user.id, input.confirmation);
        if (prior) {
          check(prior.request_hash === request, 409, "species_media_maintenance_changed", "Die Bestätigung gehört zu einer anderen Aktion.");
          return { ...JSON.parse(prior.result), replayed: true };
        }
        const current = context(token, id, input, "save");
        const saved = confirmations.get(input.confirmation);
        check(saved && saved.actorId === user.id && saved.session === user.session_hash && saved.deadline > clock() && saved.requestHash === request,
          409, "species_media_confirmation_expired", "Bitte die aktuelle Dateivorschau erneut prüfen und bestätigen.");
        const previous = eligible(current, input);
        check((["reset-rejections", "reject-proposed-source"].includes(input.action) || !missingBackup(token, current.data, input.type, current.projectId).length)
          && (!previous || !missingBackup(token, previous.data, input.type, current.projectId).length), 409,
        "species_media_backup_unavailable", "Geprüfte Originaldateien fehlen im Projektdienst. Die Artfassung bleibt erhalten.");
        const data = project(current, input, previous);
        const nextRevision = insertVersion(user, current.row, payload("species", id, data));
        db.prepare("UPDATE objects SET current_revision=? WHERE kind='species' AND id=?").run(nextRevision, id);
        const result = { revision: nextRevision, speciesId: id, action: input.action, type: input.type, applied: true };
        db.prepare("INSERT INTO changes VALUES (?,?,?,?)").run(user.id, input.confirmation, request, canonicalJson(result));
        audit(user, `species-media-${input.action}`, `${id}/${input.type}`);
        return result;
      });
    },
  });
}
