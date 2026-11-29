import { randomUUID } from "node:crypto";
import { check } from "./errors.mjs";
import { canonicalJson } from "./security.mjs";
import { SPECIES_RECORD_TYPE } from "./species-record.mjs";
import { EDITABLE_TAXONOMY_FIELDS, mergeNormalizedTaxonomyFields, normalizeTaxonomyFields } from "../../scripts/taxonomy-overrides.mjs";

const archivePrefix = "species_archive:";
const creationPrefix = "species_active_creation:";
const actions = new Set(["archive", "abort-creation", "restore-archive", "restore-version"]);
const kinds = new Set(["species", "taxonomy"]);
const historyFields = [
  ["english", "Englischer Name"], ["size", "Größe"], ["weight", "Gewicht"], ["life_expectancy", "Lebenserwartung"],
];
const reviewLifetimeMs = 15 * 60_000;
const listLimit = 25;

function same(before, after) {
  return canonicalJson({ value: before ?? null }) === canonicalJson({ value: after ?? null });
}

function hasTaxonomyFields(value) {
  return value && EDITABLE_TAXONOMY_FIELDS.every(({ key, optional }) => optional && !Object.hasOwn(value, key) || typeof value[key] === "string");
}

function historyRestore(current, previous, kind) {
  if (current?.type !== SPECIES_RECORD_TYPE || previous?.type !== SPECIES_RECORD_TYPE) return { changes: [] };
  const proposed = structuredClone(current);
  if (kind === "taxonomy") {
    const old = previous.taxonomyOverride, today = current.taxonomyOverride;
    const automatic = today ? today.automaticFields : current.generated;
    if (!current.generated || (!old && !today) || !hasTaxonomyFields(automatic)
      || old && (!hasTaxonomyFields(old.fields) || typeof old.reason !== "string" || !old.reason.trim())) {
      return { changes: [] };
    }
    const automaticFields = normalizeTaxonomyFields(automatic);
    proposed.taxonomyOverride = old ? { ...old, automaticFields } : null;
    proposed.generated = mergeNormalizedTaxonomyFields(current.generated, old?.fields ?? automaticFields);
    const details = EDITABLE_TAXONOMY_FIELDS.map(({ key, label }) => ({ key, label, before: current.generated[key] ?? null, after: proposed.generated[key] ?? null }));
    details.push({ key: "taxonomyReason", label: "Taxonomiebearbeitung", before: today?.reason ?? null, after: old?.reason ?? null });
    return { changes: details.filter(change => !same(change.before, change.after)), proposed };
  }
  if (historyFields.some(([key]) => typeof previous.input[key] !== "string" || previous.input[key].trim() === "")) return { changes: [] };
  const changes = historyFields.flatMap(([key, label]) => same(current.input[key], previous.input[key]) ? [] : [{
    key, label, before: current.input[key] ?? null, after: previous.input[key],
  }]);
  for (const change of changes) proposed.input[change.key] = change.after;
  return { changes, proposed };
}

export function createSpeciesLifecycle({
  db, actor, writers, transaction, clock, iso, version, objectRow, objectFor, insertVersion, audit, identifier, payload,
  guardNewSpeciesIdentity,
}) {
  const previews = new Map();
  const getArchive = id => {
    const record = db.prepare("SELECT value FROM meta WHERE key=?").get(archivePrefix + id);
    return record ? JSON.parse(record.value) : null;
  };
  const currentIdentity = object => ({
    id: object.id, germanName: object.data.input?.german ?? object.data.commonName ?? "",
    scientificName: object.data.input ? `${object.data.input.genus} ${object.data.input.species}` : object.data.scientificName,
    revision: object.revision, ordinal: object.ordinal,
  });
  const writeActor = token => actor(token, writers, { write: true });
  const hasConflict = id => Boolean(db.prepare("SELECT 1 FROM conflicts WHERE kind='species' AND object_id=? AND resolved_at IS NULL LIMIT 1").get(id));
  const guardedHead = (id, expected) => {
    const row = objectRow("species", id);
    check(row.current_revision === expected, 409, "object_changed", "Die Art wurde inzwischen geändert. Bitte die Vorschau erneut öffnen.");
    check(!hasConflict(id), 409, "species_lifecycle_conflict", "Bitte zuerst den offenen Artkonflikt entscheiden. Alle Fassungen bleiben erhalten.");
    return row;
  };
  const scope = user => JSON.stringify([user.id, user.role, user.version, user.session_hash]);

  function assertCreationAbortable(user, id, row, current) {
    const creator = db.prepare("SELECT value FROM meta WHERE key=?").get(creationPrefix + id);
    check(creator?.value === user.id && !row.approved_revision && !current.data.editorial?.websiteUrl,
      409, "species_creation_not_abortable", "Nur die eigene, noch nicht freigegebene Artanlage kann abgebrochen werden.");
    check(!db.prepare("SELECT 1 FROM versions WHERE kind='species' AND id=? AND author_id<>? LIMIT 1").get(id, user.id),
      409, "species_creation_not_abortable", "Eine andere Person hat die Art bereits bearbeitet. Die gemeinsame Fassung bleibt erhalten.");
    const linkedPage = db.prepare(`SELECT 1 FROM objects AS o JOIN versions AS v ON v.revision=o.current_revision
      WHERE o.kind='page' AND json_extract(v.data,'$.type')='fn-species-page'
        AND json_extract(v.data,'$.document.species.slug')=? LIMIT 1`).get(id);
    check(!linkedPage, 409, "species_creation_not_abortable", "Für die Art ist bereits ein Seitenentwurf im gemeinsamen Bestand vorhanden.");
  }

  function describe(user, action, id, expectedRevision, targetRevision, kind) {
    const archive = getArchive(id);
    let current, row;
    if (action === "restore-archive") {
      check(archive && archive.revision === expectedRevision && !db.prepare("SELECT 1 FROM objects WHERE kind='species' AND id=?").get(id),
        409, "species_archive_changed", "Das Archiv hat sich geändert. Bitte die Archivliste neu laden.");
      current = version("species", id, archive.revision);
      guardNewSpeciesIdentity(current.data, { ignoreArchivedId: id });
    } else {
      row = guardedHead(id, expectedRevision);
      current = version("species", id, row.current_revision);
    }
    if (action === "abort-creation") {
      assertCreationAbortable(user, id, row, current);
      return { current, row, changes: [], effects: ["Die unveröffentlichte Artanlage wird aus dem aktiven Bestand genommen.",
        "Artdateien und Fassungen können über „Gelöschte Arten“ wiederhergestellt werden."] };
    }
    if (action === "restore-version") {
      const target = version("species", id, targetRevision);
      check(target.ordinal < current.ordinal, 409, "revision_not_found", "Bitte einen älteren Stand aus der Art-Historie wählen.");
      const { changes, proposed } = historyRestore(current.data, target.data, kind);
      return { current, row, changes, proposed, effects: ["Die gewählten Angaben werden als neue Arbeitsfassung gespeichert.",
        ...(kind === "taxonomy" ? ["Die heutige automatische Vergleichsbasis bleibt erhalten."] : []),
        "Artidentität, übrige Artangaben und Medien bleiben erhalten. Die interne Freigabe ist ein eigener Schritt."] };
    }
    return { current, row, archive, changes: [], effects: action === "archive"
      ? ["Die Art wird aus dem aktiven gemeinsamen Bestand entfernt. Eine interne Freigabe dieser Art endet.",
        "Dateien und Bearbeitungsstände bleiben im Projekt erhalten. Die Art kann über „Gelöschte Arten“ wiederhergestellt werden.",
        "Eine veröffentlichte Website-Seite bleibt unverändert."]
      : ["Die Art einschließlich ihrer letzten Dateibindungen wird als neue Arbeitsfassung wieder aufgenommen.",
        "Die Lesefassung wird erst nach der nächsten internen Freigabe angezeigt."] };
  }
  function takePreview(user, id, token) {
    const item = previews.get(token);
    check(item?.id === id && item.scope === scope(user) && item.expiresAt > clock(), 409, "review_required",
      "Die Vorschau ist ungültig oder abgelaufen. Bitte die Aktion erneut prüfen.");
    return item;
  }
  function validatePreview(input) {
    check(input && Object.keys(input).every(key => ["action", "expectedRevision", "revision", "kind"].includes(key))
      && actions.has(input.action) && /^[a-f0-9-]{36}$/.test(input.expectedRevision)
      && (input.action === "restore-version" ? /^[a-f0-9-]{36}$/.test(input.revision) && kinds.has(input.kind)
        : input.revision === undefined && input.kind === undefined),
    400, "invalid_species_lifecycle", "Artfassung, Stand oder Aktion sind ungültig.");
  }

  return Object.freeze({
    markCreation(id, creatorId) { db.prepare("INSERT INTO meta VALUES (?,?)").run(creationPrefix + id, creatorId); },
    finishCreation(id) { db.prepare("DELETE FROM meta WHERE key=?").run(creationPrefix + id); },
    isArchived: id => Boolean(getArchive(id)),
    history(token, id, { before } = {}) {
      return transaction(() => {
        writeActor(token);
        const row = objectRow("species", id), current = version("species", id, row.current_revision);
        check(before === undefined || Number.isSafeInteger(before) && before > 0, 400, "invalid_paging", "Ungültige Fortsetzung.");
        const rows = db.prepare("SELECT revision FROM versions WHERE kind='species' AND id=? AND ordinal<? ORDER BY ordinal DESC LIMIT ?")
          .all(id, before ?? current.ordinal, listLimit + 1);
        const backups = rows.slice(0, listLimit).flatMap(({ revision }) => {
          const item = version("species", id, revision);
          return [...kinds].filter(kind => historyRestore(current.data, item.data, kind).changes.length).map(kind => ({
            revision, ordinal: item.ordinal, kind, createdAt: item.createdAt,
          }));
        });
        return { species: currentIdentity(current), backups,
          nextBefore: rows.length > listLimit ? version("species", id, rows[listLimit - 1].revision).ordinal : null };
      }, { readOnly: true });
    },
    archives(token, { after = "" } = {}) {
      return transaction(() => {
        writeActor(token);
        if (after !== "") identifier("species", after);
        const rows = db.prepare("SELECT value FROM meta WHERE key GLOB 'species_archive:*' AND key>? ORDER BY key LIMIT ?")
          .all(archivePrefix + after, listLimit + 1);
        const archives = rows.slice(0, listLimit).map(({ value }) => JSON.parse(value));
        return { archives, nextAfter: rows.length > listLimit ? archives.at(-1).id : null };
      }, { readOnly: true });
    },
    preview(token, id, input) {
      identifier("species", id);
      validatePreview(input);
      return transaction(() => {
        const user = writeActor(token), { action, expectedRevision, revision, kind } = input;
        const result = describe(user, action, id, expectedRevision, revision, kind);
        for (const [key, item] of previews) if (item.expiresAt <= clock()) previews.delete(key);
        check(previews.size < 1000, 429, "too_many_previews", "Bitte offene Artvorschauen zuerst abschließen.");
        const confirmation = randomUUID();
        previews.set(confirmation, { id, action, expectedRevision, revision, kind, scope: scope(user), expiresAt: clock() + reviewLifetimeMs });
        return { confirmation, action, species: currentIdentity(result.current), changes: result.changes, effects: result.effects,
          ...(action === "restore-version" ? { revision, kind } : {}), applicable: action !== "restore-version" || result.changes.length > 0 };
      }, { readOnly: true });
    },
    apply(token, id, input) {
      identifier("species", id);
      check(input && Object.keys(input).length === 1 && /^[a-f0-9-]{36}$/.test(input.confirmation), 400, "invalid_species_lifecycle",
        "Die geprüfte Artaktion benötigt ihre Vorschau zur Bestätigung.");
      const result = transaction(() => {
        const user = writeActor(token);
        const { action, expectedRevision, revision, kind } = takePreview(user, id, input.confirmation);
        const { current, row, proposed, changes } = describe(user, action, id, expectedRevision, revision, kind);
        if (action === "archive" || action === "abort-creation") {
          const archived = { ...currentIdentity(current), archivedAt: iso() };
          db.prepare("INSERT INTO meta(key,value) VALUES (?,?)").run(archivePrefix + id, canonicalJson(archived));
          db.prepare("DELETE FROM meta WHERE key=?").run(creationPrefix + id);
          db.prepare("DELETE FROM objects WHERE kind='species' AND id=?").run(id);
          db.prepare("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='objects_generation'").run();
          if (row.approved_revision) db.prepare("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='catalog_revision'").run();
          audit(user, action === "abort-creation" ? "species-creation-aborted" : "species-archived", `${id}/${current.revision}`);
          return { action, id, archived };
        }
        check(action !== "restore-version" || changes.length > 0, 409, "no_changes", "Der gewählte Stand würde keine Angaben ändern.");
        if (kind === "taxonomy" && proposed.taxonomyOverride) proposed.taxonomyOverride.updatedAt = iso();
        const serialized = payload("species", id, action === "restore-archive" ? current.data : proposed);
        const target = row ?? { kind: "species", id, current_revision: current.revision };
        const nextRevision = insertVersion(user, target, serialized);
        if (action === "restore-archive") {
          db.prepare("INSERT INTO objects VALUES ('species',?,?,NULL)").run(id, nextRevision);
          db.prepare("DELETE FROM meta WHERE key=?").run(archivePrefix + id);
        } else db.prepare("UPDATE objects SET current_revision=? WHERE kind='species' AND id=?").run(nextRevision, id);
        audit(user, "species-restored", `${id}/${revision ?? current.revision}`);
        return { action, id, object: objectFor(user, objectRow("species", id)) };
      });
      previews.delete(input.confirmation);
      return result;
    },
    close() { previews.clear(); },
  });
}
