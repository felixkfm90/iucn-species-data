import { randomUUID } from "node:crypto";
import { check } from "./errors.mjs";
import { digest, objectJson, transportJson } from "./security.mjs";
import { SPECIES_RECORD_TYPE, validateSpeciesRecord, applySpeciesManualEdit, applySpeciesTaxonomyEdit, assertSharedSpeciesDisplayNameCorrection, canRestoreSpeciesTaxonomy,
  sharedSpeciesCollisionKeys, projectSpeciesRecordToCatalog } from "./species-record.mjs";
import { projectStructuredSpeciesSections, readSpeciesRubrics, validateSpeciesRubrics } from "./species-rubrics.mjs";
import { EDITABLE_TAXONOMY_FIELDS, normalizeTaxonomyFields } from "../../scripts/taxonomy-overrides.mjs";
import { sanitizeAssetName } from "../species-model.mjs";

const fields = [
  ["german", "germanName", "Deutscher Name"], ["english", "englishName", "Englischer Name"],
  ["size", "size", "Größe"], ["weight", "weight", "Gewicht"], ["life_expectancy", "lifeExpectancy", "Lebenserwartung"],
];
const stamp = (object) => digest(transportJson({ kind: object.kind, id: object.id, revision: object.revision, data: object.data }));
const scope = (status) => digest(transportJson([status.baseUrl || "", status.projectId || "", status.user?.id || ""]));
const accountVersion = ({ status }) => digest(transportJson([status.user?.role ?? null, status.user?.version ?? null, status.readOnlySession === true]));
const modes = ["manual", "rubrics", "taxonomy"];
const requiredBinding = ({ status }) => ({ baseUrl: status.baseUrl, projectId: status.projectId, userId: status.user.id, role: status.user.role });
const hash = /^[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

function view(object, state, { includeRubrics = false } = {}) {
  const record = validateSpeciesRecord(object.data, object.id), input = record.input;
  return { id: object.id, source: "shared-project", sourceScope: scope(state.status), editRevision: stamp(object),
    germanName: input.german, englishName: input.english, scientificName: `${input.genus} ${input.species}`,
    manual: { size: input.size, weight: input.weight, lifeExpectancy: input.life_expectancy },
    assetName: record.assets.assetName, revision: object.revision, ordinal: object.ordinal,
    localPending: Boolean(object.localPending), localConflict: Boolean(object.localConflict),
    canEdit: state.permissions.canEdit === true, externalPublication: "not-performed",
    ...(includeRubrics && state.permissions.canEdit === true ? { rubrics: readSpeciesRubrics(record) } : {}) };
}

function rubricProposal(record, values) {
  const input = validateSpeciesRubrics(values), before = readSpeciesRubrics(record);
  const updated = Object.fromEntries(before.filter(({ id, state, text }) => Object.hasOwn(input, id)
    && (input[id].state !== state || input[id].text !== text)).map(({ id }) => [id, input[id]]));
  const proposed = validateSpeciesRecord({ ...record, editorialRubrics: { ...record.editorialRubrics, ...updated } }, record.id);
  if (proposed.schemaVersion === 2) projectStructuredSpeciesSections(proposed);
  else projectSpeciesRecordToCatalog(proposed);
  const after = readSpeciesRubrics(proposed), oldById = new Map(before.map(entry => [entry.id, entry]));
  const changes = after.filter(({ id }) => Object.hasOwn(updated, id)).map(({ id, title, state, text }) => {
    const old = oldById.get(id), previous = old.state === "active" ? old.text : null, next = state === "active" ? text : null;
    return { key: id, field: title, before: previous, after: next, beforeState: old.state, afterState: state,
      publicationChange: previous === next ? "unchanged" : previous === null ? "added" : next === null ? "removed" : "updated" };
  });
  const missing = after.filter(({ state }) => state === "missing").map(({ title }) => title);
  const warning = missing.length === 1 ? `1 Rubrik fehlt: ${missing[0]}.` : `${missing.length} Rubriken fehlen: ${missing.join(", ")}.`;
  return { proposed, changes, missingCount: missing.length, warnings: missing.length ? [warning] : [] };
}

function taxonomyProposal(record, input, clock) {
  check(input.restoreAutomatic === undefined || typeof input.restoreAutomatic === "boolean", 400, "invalid_species_taxonomy",
    "Bitte die gewünschten Taxonomiewerte prüfen.");
  const restoreAutomatic = input.restoreAutomatic === true;
  const proposed = applySpeciesTaxonomyEdit(record, { fields: input.fields, reason: input.reason, restoreAutomatic,
    updatedAt: new Date(clock()).toISOString() });
  const before = normalizeTaxonomyFields(record.generated), after = normalizeTaxonomyFields(proposed.generated);
  const changes = EDITABLE_TAXONOMY_FIELDS.filter(({ key }) => before[key] !== after[key])
    .map(({ key, label }) => ({ key, label, before: before[key] || "Nicht vorhanden", after: after[key] || "Nicht vorhanden" }));
  if (!record.taxonomyOverride || restoreAutomatic) changes.push({
    key: "taxonomyMode", label: "Taxonomiepflege", before: restoreAutomatic ? "Manueller Override" : "Automatische Taxonomie",
    after: restoreAutomatic ? "Automatische Taxonomie" : "Manueller Override",
  });
  if (!restoreAutomatic && record.taxonomyOverride?.reason !== proposed.taxonomyOverride.reason) changes.push({
    key: "taxonomyReason", label: "Begründung", before: record.taxonomyOverride?.reason || "Nicht vorhanden", after: proposed.taxonomyOverride.reason,
  });
  return { proposed, changes, restoreAutomatic };
}

function needsRename(before, next) {
  return before.input.genus !== next.input.genus || before.input.species !== next.input.species
    || before.input.german !== next.input.german && [before.input.german, next.input.german]
      .some(name => sanitizeAssetName(name) !== before.assets.assetName);
}

function requireRenameContext(object, state) {
  check(state.status.connection === "online" && state.status.readOnlySession !== true, 409, "online_required",
    "Zum gemeinsamen Umbenennen bitte mit dem Projektdienst verbinden.");
  check(!object.localPending && !object.localConflict, 409, "species_rename_pending",
    "Bitte vorgemerkte Änderungen und Konflikte dieser Art vor dem Umbenennen abgleichen.");
}

async function previewRename(client, object, prospective, input, state) {
  const current = object.data.input, next = prospective.input;
  check(!(current.genus !== next.genus || current.species !== next.species) || input.values?.scientificNameUnlocked === true,
    409, "species_identity_adapter_required", "Bitte den wissenschaftlichen Namen vor der Prüfung ausdrücklich entsperren.");
  check(typeof client.previewSpeciesRename === "function" && typeof client.applySpeciesRename === "function",
    409, "species_identity_adapter_required", "Der Projektdienst unterstützt das geprüfte gemeinsame Umbenennen noch nicht.");
  requireRenameContext(object, state);
  const plan = await client.previewSpeciesRename(object.id, { expectedRevision: object.revision, values: {
    germanName: next.german, englishName: next.english, scientificName: `${next.genus} ${next.species}`,
    size: next.size, weight: next.weight, lifeExpectancy: next.life_expectancy,
    scientificNameUnlocked: input.values?.scientificNameUnlocked === true,
  } }, { requiredBinding: requiredBinding(state) });
  check(typeof plan?.confirmation === "string" && uuid.test(plan.confirmation) && plan.species?.id === object.id
    && plan.species?.revision === object.revision && Array.isArray(plan.changes)
    && plan.changes.every(change => change && [change.key, change.field, change.after].every(value => typeof value === "string")
      && (change.before === null || typeof change.before === "string" || Number.isFinite(change.before)))
    && plan.bindings && [plan.bindings.previousAssetName, plan.bindings.assetName, plan.bindings.previousSlug, plan.bindings.slug].every(value => typeof value === "string")
    && Array.isArray(plan.effects) && plan.effects.every(effect => typeof effect === "string"),
  502, "invalid_response", "Der Dienst konnte die geprüfte Namensvorschau nicht eindeutig zuordnen.");
  const { previousAssetName, assetName, previousSlug, slug, retainedAssetName } = plan.bindings;
  const changes = plan.changes.map(({ key, field, before, after }) => ({ key, field, before: before === null ? "Nicht erfasst" : String(before), after }));
  for (const [key, field, before, after] of [["assetName", "Medienordner für die Website", previousAssetName, assetName], ["slug", "Artseiten-Slug", previousSlug, slug]]) {
    if (before !== after && !changes.some(change => change.key === key)) changes.push({ key, field, before, after });
  }
  const warnings = [...plan.effects, ...(typeof retainedAssetName === "string" && assetName !== retainedAssetName
    ? [`Die vorhandenen Artdateien bleiben intern unter „${retainedAssetName}“ gebunden.`] : []),
  "Speichern übernimmt die geprüfte Umbenennung als neue gemeinsame Arbeitsfassung. Die veröffentlichte Website wird dabei nicht geändert."];
  return { confirmation: plan.confirmation, changes, warnings };
}

/** Normal basic data and rubric editing share the serialized personal project client. */
export function createExplorerSpeciesEditor({ withClient, clock = Date.now, tokenId = randomUUID, ttlMs = 15 * 60 * 1000 } = {}) {
  check(typeof withClient === "function", 500, "species_editor_unavailable", "Der gemeinsame Arteditor ist nicht eingerichtet.");
  const previews = new Map(); let closed = false;
  function active() {
    check(!closed, 409, "client_closed", "Die gemeinsame Projektverbindung ist geschlossen.");
    for (const [token, preview] of previews) if (preview.expiresAt <= clock()) previews.delete(token);
  }
  function access(state, edit = false) {
    check(state.permissions.canRead === true && (!edit || state.permissions.canEdit === true), 403, "forbidden", "Die aktuelle Projektanmeldung erlaubt diese Artbearbeitung nicht.");
  }
  async function current(client, id) {
    const object = await client.getObject("species", id);
    check(object.data?.type === SPECIES_RECORD_TYPE, 409, "species_record_required", "Diese Art besitzt noch keinen vollständigen gemeinsamen Arbeitsdatensatz. Vorhandene Inhalte bleiben erhalten.");
    validateSpeciesRecord(object.data, id);
    return object;
  }
  const archiveWriteReady = (object, state) => state.status.connection === "online" && state.status.readOnlySession !== true
    && state.permissions.canEdit === true && !object.localPending && !object.localConflict;
  async function verifyLiveSource(client, object, state) {
    check(archiveWriteReady(object, state), 409, "online_required", "Bitte die aktuelle gemeinsame Artfassung online lesen und offene Änderungen oder Konflikte zuerst prüfen.");
    const confirmed = await client.checkSpeciesEnrichmentSource(object.id);
    check(confirmed.object?.revision === object.revision && stamp(confirmed.object) === stamp(object)
      && confirmed.actor?.role === state.status.user.role && confirmed.actor?.userVersion === state.status.user.version,
    409, "local_object_changed", "Die gemeinsame Artfassung oder Bearbeitungsanmeldung wurde seit der Prüfung geändert.");
    active();
  }
  function requireConflictFree(object) {
    check(!object.localConflict, 409, "species_sync_conflict", "Zu dieser Art liegt ein Konflikt vor. Bitte zuerst unter „Prüfung & Hinweise“ den Konflikt ansehen. Deine Angaben bleiben gespeichert.");
  }
  return Object.freeze({
    list: () => withClient(async (client, state) => {
      active(); access(state);
      const objects = (await client.listObjects()).filter((object) => object.kind === "species");
      return { source: "shared-project", sourceScope: scope(state.status), connection: state.status.connection,
        species: objects.filter((object) => object.data?.type === SPECIES_RECORD_TYPE).map((object) => view(object, state)),
        legacySpecies: objects.filter((object) => object.data?.type !== SPECIES_RECORD_TYPE).map((object) => ({ id: object.id, commonName: object.data.commonName || "" })),
        externalPublication: "not-performed" };
    }),
    get: (id, { includeTaxonomy = false } = {}) => withClient(async (client, state) => {
      active(); access(state);
      const object = await current(client, id);
      active();
      return { ...view(object, state, { includeRubrics: true }), ...(includeTaxonomy && state.permissions.canEdit === true && {
        archiveWriteReady: archiveWriteReady(object, state), taxonomy: { fields: normalizeTaxonomyFields(object.data.generated ?? {}),
          hasGenerated: object.data.generated !== null, canRestoreAutomatic: canRestoreSpeciesTaxonomy(object.data) },
      }) };
    }),
    preview: (id, input, { fromArchive = false } = {}) => withClient(async (client, state) => {
      active(); access(state, true);
      const object = await current(client, id);
      active();
      check(input?.sourceScope === scope(state.status) && input?.expectedEditRevision === stamp(object), 409, "local_object_changed", "Die angezeigte Art oder Projektanmeldung wurde inzwischen geändert. Bitte neu laden; deine Eingaben bleiben erhalten.");
      if (fromArchive) await verifyLiveSource(client, object, state);
      const mode = input.mode ?? "manual";
      check(modes.includes(mode), 400, "invalid_species_editor_mode", "Diese Artbearbeitung unterstützt den gewählten Bereich nicht.");
      let proposed, changes, rubric, taxonomy, rename;
      if (mode === "rubrics") {
        rubric = rubricProposal(object.data, input.values);
        ({ proposed, changes } = rubric);
      } else if (mode === "taxonomy") {
        taxonomy = taxonomyProposal(object.data, input, clock);
        ({ proposed, changes } = taxonomy);
      } else {
        proposed = applySpeciesManualEdit(object.data, input.values);
        if (fromArchive) check(["german", "genus", "species"].every(key => proposed.input[key] === object.data.input[key]),
          409, "local_object_changed", "Die aktuelle Namensschreibweise erfordert eine eigene Prüfung im Arteditor.");
        if (needsRename(object.data, proposed)) {
          rename = await previewRename(client, object, proposed, input, state);
          active();
          changes = rename.changes;
        } else {
          if (assertSharedSpeciesDisplayNameCorrection(object.data, proposed)) {
            const targetName = sharedSpeciesCollisionKeys(proposed).german;
            const objects = await client.listObjects();
            active();
            check(!objects.some((candidate) => candidate.kind === "species" && candidate.id !== id
              && sharedSpeciesCollisionKeys(candidate.data).german === targetName),
            409, "species_name_exists", "Der deutsche Name ist im gemeinsamen Bestand schon für eine andere Art vergeben.");
          }
          changes = fields.filter(([key]) => proposed.input[key] !== object.data.input[key])
            .map(([key, uiKey, label]) => ({ key: uiKey, field: label, before: object.data.input[key], after: proposed.input[key] }));
        }
      }
      check(changes.length > 0, 400, "no_changes", "Es wurden keine Änderungen vorgenommen.");
      check(previews.size < 100, 429, "too_many_previews", "Bitte offene Artvorschauen zuerst abschließen oder später neu laden.");
      const token = tokenId(), expiresAt = clock() + ttlMs;
      const localReview = { revision: object.revision, dataHash: digest(objectJson(object.data)),
        pending: Boolean(object.localPending), conflict: Boolean(object.localConflict) };
      previews.set(token, { id, sourceScope: scope(state.status), accountVersion: accountVersion(state), editRevision: stamp(object),
        localReview, proposed, expiresAt, mode, fromArchive, restoreAutomatic: taxonomy?.restoreAutomatic, renameConfirmation: rename?.confirmation });
      return { token, expiresAt: new Date(expiresAt).toISOString(), source: "shared-project", changes,
        species: view(object, state), ...(rubric ? { mode, missingCount: rubric.missingCount } : {}),
        ...(taxonomy ? { mode, restoreAutomatic: taxonomy.restoreAutomatic } : {}),
        ...(rename ? { rename: true } : {}),
        warnings: rename?.warnings ?? [...(rubric?.warnings ?? []), ...(changes.some(({ key }) => key === "germanName") ? ["Medienordner, Artkennung und Website-Adresse bleiben bei dieser Schreibkorrektur unverändert."] : []),
          "Beim Speichern wird die Änderung in derselben persönlichen Offlinewarteschlange vorgemerkt. Abgleich und interne Freigabe bleiben eigene Schritte."] };
    }),
    save: (id, input, { fromArchive = false, beforeWrite } = {}) => withClient(async (client, state) => {
      active(); access(state, true);
      const preview = previews.get(input?.token);
      check(preview && preview.id === id && preview.mode === (input.mode ?? "manual") && preview.fromArchive === fromArchive,
        409, "review_required", "Die Artvorschau ist ungültig oder abgelaufen. Bitte neu prüfen.");
      check(preview.sourceScope === scope(state.status), 409, "project_changed", "Die Projektanmeldung wurde geändert. Die frühere Vorschau wird nicht für ein anderes Projekt oder eine andere Person verwendet.");
      check(preview.accountVersion === accountVersion(state), 409, "project_changed", "Die Rechte der Projektanmeldung wurden geändert. Bitte die Art erneut prüfen.");
      const object = await current(client, id);
      active();
      check(preview.editRevision === stamp(object), 409, "local_object_changed", "Die Art wurde seit der Vorschau geändert. Beide Eingaben bleiben erhalten; bitte neu vergleichen.");
      if (fromArchive) await verifyLiveSource(client, object, state);
      if (preview.renameConfirmation) {
        requireRenameContext(object, state);
        const receipt = await client.applySpeciesRename(id, preview.renameConfirmation, { requiredBinding: requiredBinding(state) });
        check(receipt?.applied === true && receipt.id === id && typeof receipt.revision === "string"
          && receipt.revision !== object.revision && typeof receipt.refreshConfirmed === "boolean",
        502, "invalid_response", "Die gemeinsame Umbenennung konnte nicht eindeutig bestätigt werden. Bitte den Serverstand lesen.");
        previews.delete(input.token);
        let saved = null;
        if (receipt.refreshConfirmed) {
          const fresh = await current(client, id);
          if (fresh.revision === receipt.revision) saved = view(fresh, state);
        }
        return { source: "shared-project", renameApplied: true, queued: false, refreshConfirmed: Boolean(saved),
          species: saved, ...(!saved ? { revision: receipt.revision } : {}), externalPublication: "not-performed" };
      }
      if (fromArchive) {
        check(typeof beforeWrite === "function", 409, "review_required", "Die historische Artdatei wird vor dem Vormerken erneut geprüft.");
        await beforeWrite();
        active();
      }
      const saved = await client.editExistingObject("species", id, preview.proposed, { expectedLocalReview: preview.localReview });
      previews.delete(input.token);
      return { source: "shared-project", queued: true, ...(preview.mode === "rubrics" ? { mode: "rubrics" } : {}),
        ...(preview.mode === "taxonomy" ? { mode: "taxonomy", restoredAutomatic: preview.restoreAutomatic } : {}),
        species: view(saved, state, { includeRubrics: preview.mode === "rubrics" }), externalPublication: "not-performed" };
    }),
    sync: (id, input) => withClient(async (client, state) => {
      active(); access(state, true);
      const { sourceScope, expectedEditRevision } = input ?? {};
      check(input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).length === 2
        && typeof sourceScope === "string" && hash.test(sourceScope) && typeof expectedEditRevision === "string" && hash.test(expectedEditRevision),
      400, "invalid_species_sync", "Zum Abgleich werden das Projekt und die gespeicherte Artfassung benötigt.");
      check(sourceScope === scope(state.status), 409, "project_changed", "Die Projektanmeldung wurde geändert. Bitte die Art erneut öffnen.");
      const object = await current(client, id);
      active(); requireConflictFree(object);
      check(!object.localPending || expectedEditRevision === stamp(object), 409, "local_object_changed",
        "Für diese Art sind inzwischen andere Änderungen vorgemerkt. Bitte die Art erneut laden und prüfen.");
      const status = await client.sync({ kind: "species", id, requiredBinding: { ...requiredBinding(state), userVersion: state.status.user.version } });
      active();
      check(!status.archivedSpeciesIds?.includes(id), 409, "species_archived",
        "Die Art liegt inzwischen im Archiv. Deine vorgemerkten Änderungen bleiben auf diesem Gerät gespeichert.");
      const fresh = await current(client, id);
      active(); requireConflictFree(fresh);
      check(status.refreshConfirmed !== false && !fresh.localPending, 409, "species_sync_pending",
        "Der Abgleich dieser Art konnte noch nicht bestätigt werden. Deine Angaben bleiben gespeichert.");
      check(status.readOnlySession !== true, 403, "forbidden", "Bitte mit einer Bearbeitungsanmeldung verbinden und den Abgleich erneut prüfen.");
      return { source: "shared-project", species: view(fresh, { ...state, status }), externalPublication: "not-performed" };
    }),
    close() { closed = true; previews.clear(); },
  });
}
