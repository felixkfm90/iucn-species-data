import { randomUUID } from "node:crypto";
import { normalizeScientificName, sanitizeAssetName } from "../species-model.mjs";
import { check } from "./errors.mjs";
import { canonicalJson, digest, transportJson } from "./security.mjs";
import { generatedGeneral, normalizeSpeciesManualValues, sharedSpeciesCollisionKeys, SPECIES_RECORD_TYPE, validateSpeciesRecord } from "./species-record.mjs";

const PREFIX = "species_rename_reservations:";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const fields = [
  ["german", "germanName", "Deutscher Name"], ["english", "englishName", "Englischer Name"],
  ["size", "size", "Größe"], ["weight", "weight", "Gewicht"], ["life_expectancy", "lifeExpectancy", "Lebenserwartung"],
];
const reviewedKeys = new Set([...fields.map(([, key]) => key), "scientificName", "scientificNameUnlocked"]);
const reservationKeys = ["scientific", "german", "asset", "slugs"];
const maximumReviews = 250, reviewLifetimeMs = 15 * 60_000;
const maximumPublicTransitions = 64;
const normalized = value => String(value ?? "").trim().normalize("NFC").toLocaleLowerCase("de");
const unique = values => [...new Set(values.filter(Boolean))];

export function speciesRenameIdentityKeys(data) {
  const keys = sharedSpeciesCollisionKeys(data);
  const websiteUrl = data.editorial?.websiteUrl ?? data.websiteUrl;
  const websiteSlug = websiteUrl ? normalized(new URL(websiteUrl).pathname.split("/").filter(Boolean).at(-1)) : "";
  return { scientific: unique([keys.scientific]), german: unique([keys.german]), slugs: unique([...keys.slugs, websiteSlug]),
    asset: unique([keys.asset, normalized(sanitizeAssetName(data.input?.german ?? data.commonName))]) };
}

function projectSpeciesRename(object, values) {
  check(object.data?.type === SPECIES_RECORD_TYPE, 409, "species_record_required", "Für die Umbenennung ist ein vollständiger gemeinsamer Artdatensatz erforderlich.");
  check(values && typeof values === "object" && !Array.isArray(values) && Object.keys(values).every(key => reviewedKeys.has(key))
    && [...reviewedKeys].every(key => key === "scientificNameUnlocked" ? typeof values[key] === "boolean" : typeof values[key] === "string"),
  400, "invalid_species_rename", "Die Umbenennung benötigt ausschließlich geprüfte Artgrunddaten.");
  const before = validateSpeciesRecord(object.data, object.id), next = structuredClone(before);
  const renamed = normalizeSpeciesManualValues(values);
  const oldScientificName = `${before.input.genus} ${before.input.species}`;
  const scientificChanged = before.input.genus !== renamed.genus || before.input.species !== renamed.species;
  const scientificIdentityChanged = normalized(oldScientificName) !== normalized(renamed.scientificName);
  const germanChanged = before.input.german !== renamed.germanName;
  check(germanChanged || scientificChanged, 400, "no_changes", "Kein Artname wurde geändert.");
  check(!scientificChanged || values.scientificNameUnlocked, 409, "scientific_name_locked", "Bitte den wissenschaftlichen Namen vor der Vorschau bewusst entsperren.");
  const existingSlug = before.generated?.URLSlug;
  const previousSlug = typeof existingSlug === "string" && slugPattern.test(existingSlug) && existingSlug.length <= 120 ? existingSlug : before.id;
  const slug = scientificIdentityChanged ? normalizeScientificName(renamed.scientificName).slug : previousSlug;
  const assetName = sanitizeAssetName(renamed.germanName);
  check(slugPattern.test(slug) && slug.length <= 120 && assetName && Buffer.byteLength(assetName) <= 255
    && !/[\/\\:*?"<>|. ]$/.test(assetName) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(assetName),
  409, "invalid_species_rename_target", "Aus dem Namen konnte keine verwendbare Artadresse oder Medienablage abgeleitet werden.");
  for (const [key, uiKey] of fields) next.input[key] = renamed[uiKey];
  if (scientificChanged) {
    next.input.genus = renamed.genus;
    next.input.species = renamed.species;
  }
  if (next.generated || scientificChanged) {
    next.generated = { ...next.generated, URLSlug: slug, "Deutscher Name": renamed.germanName, "Englischer Name": renamed.englishName,
      ...(scientificChanged ? { "Wissenschaftlicher Name": renamed.scientificName, Genus: renamed.genus, Species: renamed.species } : {}) };
  }
  if (next.schemaVersion === 1 && next.editorial.embeddedGeneralText !== null) {
    const section = next.editorial.sections.find(item => item.id === next.editorial.generalSectionId);
    const previousBlock = before.editorial.embeddedGeneralText, block = generatedGeneral(next.generated);
    const authored = section.text === previousBlock ? "" : section.text.slice(0, -(previousBlock.length + 2));
    section.text = [authored, block].filter(Boolean).join("\n\n");
    next.editorial.embeddedGeneralText = block || null;
  }
  const changes = fields.flatMap(([key, uiKey, field]) => before.input[key] === next.input[key] ? []
    : [{ key: uiKey, field, before: before.input[key] ?? null, after: next.input[key] }]);
  if (scientificChanged) changes.push({ key: "scientificName", field: "Wissenschaftlicher Name", before: oldScientificName, after: renamed.scientificName });
  const bindings = { previousAssetName: sanitizeAssetName(before.input.german), retainedAssetName: before.assets.assetName,
    assetName, previousSlug, slug, websiteUrl: before.editorial.websiteUrl };
  return { before, proposed: validateSpeciesRecord(next, object.id), changes, bindings,
    effects: ["Dies ist eine Namenskorrektur derselben Art. Die gemeinsame Kennung, bestehende Dateien und frühere Bearbeitungsstände bleiben erhalten.",
      "Die Änderung wird als neue Arbeitsfassung gespeichert. Die interne Freigabe ist ein eigener Schritt.",
      ...(scientificIdentityChanged ? ["IUCN- und Quellenbelege bleiben unverändert gespeichert. Die Zuordnung zum korrigierten Namen bitte bei der nächsten Datenprüfung prüfen."] : []),
      ...(bindings.websiteUrl ? ["Die bestehende Websiteadresse und ihre verknüpften Entwürfe bleiben gebunden. Die Änderung der öffentlichen Artadresse erfolgt beim gesonderten Websiteabgleich."] : [])] };
}

export function createSharedSpeciesRename({
  db, actor, writers, transaction, clock, audit, version, objectRow, objectFor, insertVersion, identifier,
  payload, verifyIdentity, ensureNoConflict,
}) {
  const reviews = new Map();
  const scope = user => canonicalJson([user.id, user.role, user.version, user.session_hash]);
  const actorFor = token => actor(token, writers, { write: true });
  function priorAliases(id) {
    const found = db.prepare("SELECT value FROM meta WHERE key=?").get(PREFIX + id);
    return found ? JSON.parse(found.value) : null;
  }
  function reserve(current, renamed) {
    const prior = priorAliases(current.id), before = speciesRenameIdentityKeys(current), after = speciesRenameIdentityKeys(renamed);
    const aliases = Object.fromEntries(reservationKeys.map(key => [key, unique([...(prior?.[key] ?? []), ...before[key], ...after[key]])]));
    db.prepare("INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(PREFIX + current.id, canonicalJson(aliases));
  }
  function active(id, expectedRevision, values) {
    const row = objectRow("species", id);
    check(row.current_revision === expectedRevision, 409, "object_changed", "Die Art wurde seit der Vorschau geändert. Bitte erneut laden.");
    ensureNoConflict(id);
    const current = version("species", id, row.current_revision);
    const result = projectSpeciesRename(current, values);
    verifyIdentity(result.proposed, { ignoreActiveId: id });
    return { row, current, ...result };
  }
  return Object.freeze({
    reservations(owner) {
      return db.prepare("SELECT value FROM meta WHERE key GLOB 'species_rename_reservations:*' AND key<>?")
        .all(owner === null ? "" : PREFIX + owner).map(row => JSON.parse(row.value));
    },
    publicLineage(token, id) {
      identifier("species", id);
      return transaction(() => {
        actor(token, ["admin", "publisher"], { write: true });
        const row = objectRow("species", id);
        check(row.current_revision === row.approved_revision, 409, "public_preview_approval_required",
          "Die aktuelle gemeinsame Artfassung muss vor dem Adressabgleich freigegeben sein.");
        ensureNoConflict(id);
        const transitions = db.prepare(`SELECT newer.revision,newer.parent_revision FROM versions newer
          WHERE newer.kind='species' AND newer.id=? AND EXISTS
          (SELECT 1 FROM audit WHERE action='species-renamed' AND target=? || '/' || newer.revision)
          ORDER BY newer.ordinal LIMIT ?`).all(id, id, maximumPublicTransitions + 1);
        check(transitions.length <= maximumPublicTransitions, 409, "public_identity_history_limit",
          "Die Art hat zu viele Namensfassungen für einen eindeutigen automatischen Adressabgleich.");
        const identity = revision => {
          const { data } = version("species", id, revision);
          check(data.type === SPECIES_RECORD_TYPE, 409, "public_identity_history_incomplete", "Eine frühere Artfassung hat keine überprüfbaren Grunddaten.");
          const slug = data.generated?.URLSlug;
          return { slug: typeof slug === "string" && slugPattern.test(slug) && slug.length <= 120 ? slug : id,
            assetFolder: sanitizeAssetName(data.input.german), germanName: data.input.german,
            scientificName: `${data.input.genus} ${data.input.species}`, websiteUrl: data.editorial.websiteUrl };
        };
        return { id, revision: row.current_revision, previous: transitions.map(value => identity(value.parent_revision)) };
      }, { readOnly: true });
    },
    preview(token, id, input) {
      identifier("species", id);
      check(input && Object.keys(input).length === 2 && UUID.test(input.expectedRevision || "") && Object.hasOwn(input, "values"),
        400, "invalid_species_rename", "Die Vorschau benötigt die genaue Artfassung und die neuen Namen.");
      return transaction(() => {
        const user = actorFor(token), { current, changes, bindings, effects } = active(id, input.expectedRevision, input.values);
        const now = clock();
        for (const [key, old] of reviews) if (old.expiresAt <= now) reviews.delete(key);
        check(reviews.size < maximumReviews, 429, "too_many_previews", "Bitte bestehende Vorschauen abschließen.");
        const confirmation = randomUUID();
        reviews.set(confirmation, { id, values: structuredClone(input.values), expectedRevision: current.revision,
          expiresAt: now + reviewLifetimeMs, actorScope: scope(user) });
        return { confirmation, changes, bindings, effects, species: { id, revision: current.revision,
          germanName: current.data.input.german, scientificName: `${current.data.input.genus} ${current.data.input.species}` } };
      }, { readOnly: true });
    },
    apply(token, id, input) {
      identifier("species", id);
      check(input && Object.keys(input).length === 1 && UUID.test(input.confirmation || ""), 400, "invalid_species_rename", "Die bestätigte Umbenennung benötigt ihre Vorschau.");
      const result = transaction(() => {
        const user = actorFor(token), actorScope = scope(user), review = reviews.get(input.confirmation);
        const receiptId = `species-rename-${input.confirmation}`;
        const requestHash = digest(canonicalJson({ id, actorScope, purpose: "species-rename" }));
        const prior = db.prepare("SELECT request_hash,result FROM changes WHERE author_id=? AND change_id=?").get(user.id, receiptId);
        if (prior) {
          check(prior.request_hash === requestHash, 409, "review_required", "Bitte die Umbenennung erneut prüfen.");
          return { ...JSON.parse(prior.result), replayed: true };
        }
        check(review?.id === id && review.actorScope === actorScope && review.expiresAt > clock(), 409, "review_required", "Bitte die Umbenennung erneut prüfen.");
        const { row, current, proposed } = active(id, review.expectedRevision, review.values);
        reserve(current.data, proposed);
        const revision = insertVersion(user, row, payload("species", id, proposed));
        db.prepare("UPDATE objects SET current_revision=? WHERE kind='species' AND id=?").run(revision, id);
        audit(user, "species-renamed", `${id}/${revision}`);
        const accepted = { applied: true, id, revision, object: objectFor(user, objectRow("species", id)), externalPublication: "not-performed" };
        db.prepare("INSERT INTO changes VALUES (?,?,?,?)").run(user.id, receiptId, requestHash, transportJson(accepted));
        return accepted;
      });
      reviews.delete(input.confirmation);
      return result;
    },
    close() { reviews.clear(); },
  });
}
