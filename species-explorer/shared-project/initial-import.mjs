import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { buildCatalog } from "./catalog.mjs";
import { canonicalJson, objectJson } from "./security.mjs";
import { validateSpeciesRecord, sharedSpeciesCollisionKeys, sharedSpeciesScientificIdentity as scientificIdentity } from "./species-record.mjs";
import { validateWorkingImportEvidence } from "../species-content/working-import-source.mjs";
import { workingEditorialProvenance } from "../species-content/working-editorial-catalog.mjs";
import { compareSpeciesWorkingRecords } from "../species-content/working-comparison.mjs";
import { assertImportItemIntegrity } from "./initial-import-integrity.mjs";
import { NORMAL_MEDIA_SLOTS } from "./normal-media.mjs";
import { check, ProjectError } from "./errors.mjs";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const dataHash = (data) => sha(canonicalJson(data));
const live = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; } };

const publicKind = "public-catalog", workingKind = "working-records";
const columns = { plans: ["id", "project_id", "base_url", "source_hash", "release_readers", "state", "created_at", "last_error"],
  items: ["plan_id", "id", "name", "target_json", "target_hash", "state", "expected_revision", "expected_approval", "intent_actor"],
  receipts: ["sequence", "plan_id", "object_id", "operation", "phase", "revision", "actor_id", "created_at"],
  lease: ["id", "owner", "pid"], source_bindings: ["plan_id", "kind", "version", "evidence_json"] };
function checkSchema(db, version) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
  const expected = version === 0 ? [] : Object.keys(columns).filter((key) => version === 2 || key !== "source_bindings").sort();
  check(JSON.stringify(tables) === JSON.stringify(expected)
    && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('view','trigger') OR type='index' AND sql IS NOT NULL").get(),
  409, "unsupported_schema", "Das vorhandene Importjournal besitzt eine unbekannte Struktur und bleibt erhalten.");
  const nullable = { plans: ["id", "last_error"], items: ["expected_revision", "expected_approval", "intent_actor"],
    receipts: ["sequence", "object_id", "revision", "actor_id"], lease: ["id"], source_bindings: ["plan_id"] };
  for (const table of tables) {
    const actual = db.prepare(`PRAGMA table_xinfo(${table})`).all();
    check(JSON.stringify(actual.map((row) => row.name)) === JSON.stringify(columns[table]) && actual.every((row) => {
      const integer = ["release_readers", "pid", "version", "sequence"].includes(row.name) || table === "lease" && row.name === "id";
      const pk = table === "items" ? row.name === "plan_id" ? 1 : row.name === "id" ? 2 : 0
        : table === "receipts" ? Number(row.name === "sequence") : Number(row.name === (table === "source_bindings" ? "plan_id" : "id"));
      return row.type === (integer ? "INTEGER" : "TEXT") && row.pk === pk && row.notnull === Number(!nullable[table].includes(row.name))
        && row.dflt_value === null && row.hidden === 0;
    }), 409, "unsupported_schema", "Das vorhandene Importjournal besitzt unbekannte Spalten und bleibt erhalten.");
    const refs = db.prepare(`PRAGMA foreign_key_list(${table})`).all(), reference = ["items", "receipts", "source_bindings"].includes(table);
    check(refs.length === Number(reference) && refs.every((row) => row.table === "plans" && row.from === "plan_id" && row.to === "id"
      && row.on_update === "NO ACTION" && row.on_delete === "NO ACTION" && row.match === "NONE"), 409, "unsupported_schema", "Die Journalbezüge sind unbekannt.");
  }
  check(db.prepare("PRAGMA quick_check").all().every((row) => row.quick_check === "ok") && db.prepare("PRAGMA foreign_key_check").all().length === 0,
    409, "unsupported_schema", "Das vorhandene Importjournal ist nicht konsistent und bleibt erhalten.");
}

function comparisonBinding(state, { allowPending = false } = {}) {
  const { status } = state;
  check(status?.connection === "online" && status.user?.role === "admin" && !status.readOnlySession
    && status.baseUrl && status.projectId && status.user.id && state.permissions?.canManageUsers === true,
  403, "comparison_admin_required", "Der Bestandsvergleich benötigt eine volle Online-Anmeldung als Admin.");
  check(!state.busy && Array.isArray(state.objects) && [state.queuedChanges, state.conflictCount].every(count => Number.isSafeInteger(count) && count >= 0),
    409, "comparison_busy", "Der aktuelle Projektstand wird noch geprüft. Bitte den Vergleich danach erneut öffnen.");
  check(allowPending || state.queuedChanges === 0 && state.conflictCount === 0,
    409, "comparison_pending_work", "Bitte wartende Projektänderungen und Konflikte vor der Übernahme abschließen.");
  return JSON.stringify([status.baseUrl, status.projectId, status.user.id, status.user.version]);
}

function comparisonRevision(state) {
  return JSON.stringify([state.queuedChanges, state.conflictCount, state.status.otherProjectPending ?? 0, state.objects.filter(({ kind }) => kind === "species")
    .map(({ id, revision, localPending, localConflict }) => [id, revision, Boolean(localPending), Boolean(localConflict)]).sort()]);
}
/** Explicit source-bound import. No automatic execution, source discovery or external publication. */
export function createInitialProjectImport({ service, filename, localStorageConfirmed = false, readCatalog,
  expectedSha256, expectedSpeciesCount, sourceAdapter = null, readTransitionStatus, clock = Date.now } = {}) {
  const workingSource = sourceAdapter !== null, sourceKind = workingSource ? workingKind : publicKind;
  check(service && ["refresh", "create", "approve"].every((key) => typeof service[key] === "function")
    && (workingSource ? sourceAdapter.kind === workingKind && sourceAdapter.version === 1 && typeof sourceAdapter.read === "function" && typeof sourceAdapter.verifySpecies === "function"
      : typeof readCatalog === "function" && /^[a-f0-9]{64}$/.test(expectedSha256)), 400, "invalid_import_config", "Der Erstbestand benötigt eine ausdrücklich gebundene Quelle und Dienstfassade.");
  expectedSpeciesCount ??= workingSource ? null : 63;
  check(expectedSpeciesCount === null || Number.isSafeInteger(expectedSpeciesCount) && expectedSpeciesCount > 0 && expectedSpeciesCount <= 10000,
    400, "invalid_import_config", "Ungültiger gebundener Artumfang.");
  check(localStorageConfirmed === true && typeof filename === "string" && path.isAbsolute(filename)
    && !/^(?:\\\\|\/\/|file:)/i.test(filename), 400, "unsafe_storage", "Ein persönliches lokales Importjournal ist erforderlich.");
  let current = path.parse(filename).root;
  for (const part of path.relative(current, filename).split(path.sep)) {
    current = path.join(current, part);
    if (fs.existsSync(current)) check(!fs.lstatSync(current).isSymbolicLink(), 400, "unsafe_storage", "Verknüpfte Journalpfade sind nicht zulässig.");
  }
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename); fs.chmodSync(filename, 0o600);
  db.exec("PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF;");
  const version = db.prepare("PRAGMA user_version").get().user_version;
  try { check([0, 1, 2].includes(version), 409, "unsupported_schema", "Unbekannte Importjournalversion."); checkSchema(db, version); }
  catch (error) { db.close(); throw error; }
  if (version !== 2) try {
    db.exec("BEGIN IMMEDIATE");
    const lease = version === 1 ? db.prepare("SELECT * FROM lease WHERE id=1").get() : null;
    check(!lease || !live(lease.pid), 409, "import_in_use", "Ein laufender Importbesitzer muss vor der Journalaktualisierung regulär schließen.");
    db.exec(`
    CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,base_url TEXT NOT NULL,
      source_hash TEXT NOT NULL,release_readers INTEGER NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,last_error TEXT);
    CREATE TABLE IF NOT EXISTS items(plan_id TEXT NOT NULL REFERENCES plans(id),id TEXT NOT NULL,name TEXT NOT NULL,
      target_json TEXT NOT NULL,target_hash TEXT NOT NULL,state TEXT NOT NULL,expected_revision TEXT,expected_approval TEXT,
      intent_actor TEXT,PRIMARY KEY(plan_id,id));
    CREATE TABLE IF NOT EXISTS receipts(sequence INTEGER PRIMARY KEY AUTOINCREMENT,plan_id TEXT NOT NULL REFERENCES plans(id),
      object_id TEXT,operation TEXT NOT NULL,phase TEXT NOT NULL,revision TEXT,actor_id TEXT,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lease(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,pid INTEGER NOT NULL);
    CREATE TABLE source_bindings(plan_id TEXT PRIMARY KEY REFERENCES plans(id),kind TEXT NOT NULL,version INTEGER NOT NULL,evidence_json TEXT NOT NULL);
    INSERT INTO source_bindings SELECT id,'public-catalog',1,'{}' FROM plans;
    PRAGMA user_version=2;
    COMMIT;
  `); } catch (error) { try { db.exec("ROLLBACK"); } finally { db.close(); } throw error; }
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
  const owner = randomUUID();
  const mediaAbort = new AbortController();
  let mediaRun = null;
  let comparisonReview = null;
  let running = false, runningPromise = null, preparing = false, preparationPromise = null, closing = false, closed = false, lastClosedStatus = null;
  const now = () => new Date(clock()).toISOString();
  function open() { check(!closed && !closing, 409, "import_closed", "Das Importjournal wird geschlossen."); }
  function tx(fn) { db.exec("BEGIN IMMEDIATE"); try { const result = fn(); db.exec("COMMIT"); return result; } catch (error) { db.exec("ROLLBACK"); throw error; } }
  function acquire() {
    tx(() => {
      const existing = db.prepare("SELECT * FROM lease WHERE id=1").get();
      check(!existing || existing.owner === owner || !live(existing.pid), 409, "import_in_use", "Ein anderer laufender Prozess verwendet dieses Importjournal.");
      db.prepare("INSERT OR REPLACE INTO lease VALUES (1,?,?)").run(owner, process.pid);
    });
  }
  function release() { db.prepare("DELETE FROM lease WHERE id=1 AND owner=?").run(owner); }
  function receipt(planId, id, operation, phase, revision, actor) {
    db.prepare("INSERT INTO receipts(plan_id,object_id,operation,phase,revision,actor_id,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(planId, id, operation, phase, revision ?? null, actor ?? null, now());
  }
  function preparedBy(planId) {
    const rows = db.prepare("SELECT actor_id FROM receipts WHERE plan_id=? AND object_id IS NULL AND operation='plan' AND phase='prepared'").all(planId);
    return rows.length === 1 && typeof rows[0].actor_id === "string" && rows[0].actor_id.trim() ? rows[0].actor_id : null;
  }
  function requirePlanPerson(planId, userId) {
    const preparedUser = preparedBy(planId);
    check(preparedUser, 409, "import_journal_drift", "Der Plan hat keinen eindeutigen persönlichen Vorbereitungsbeleg.");
    check(preparedUser === userId, 409, "import_person_changed", "Für diesen Importplan bitte wieder mit dem Konto anmelden, das ihn vorbereitet hat.");
  }
  async function source(savedEvidence) {
    if (workingSource) {
      const current = await sourceAdapter.read(savedEvidence && { editorialRelease: savedEvidence.editorialRelease ?? null });
      check(current && Array.isArray(current.species) && current.species.length > 0 && current.species.length <= 10000
        && (expectedSpeciesCount === null || current.species.length === expectedSpeciesCount), 409, "import_scope_changed", "Der vollständige Artumfang ist nicht eindeutig gebunden.");
      const species = current.species.map((item) => validateSpeciesRecord(item, item.id));
      check(new Set(species.map((item) => item.id)).size === species.length && new Set(species.map(scientificIdentity)).size === species.length,
        409, "import_scope_changed", "Die vollständigen Artidentitäten sind nicht eindeutig.");
      species.forEach(objectJson);
      const evidence = validateWorkingImportEvidence(current.evidence, species, current.sourceSha256);
      return { species, evidence, sourceSha256: current.sourceSha256 };
    }
    let bytes;
    try { bytes = await readCatalog(); } catch { throw new ProjectError(503, "bound_source_unavailable", "Der gebundene Anfangskatalog ist nicht lesbar."); }
    check((Buffer.isBuffer(bytes) || bytes instanceof Uint8Array) && bytes.length <= 5 * 1024 * 1024
      && sha(bytes) === expectedSha256, 409, "bound_source_changed", "Die Katalogbytes stimmen nicht mit dem geprüften Anfangsbestand überein.");
    let catalog;
    try { catalog = buildCatalog(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
    catch { throw new ProjectError(400, "invalid_import_catalog", "Der Anfangskatalog erfüllt den vereinbarten Datenvertrag nicht."); }
    check(catalog.species.length === expectedSpeciesCount, 409, "import_scope_changed", "Der gebundene Artumfang stimmt nicht überein.");
    return { ...catalog, evidence: {}, sourceSha256: expectedSha256 };
  }
  async function inspect(plan) {
    const state = await service.refresh({ users: true });
    check(state.status?.connection === "online" && state.status.user?.role === "admin" && typeof state.status.user.id === "string"
      && state.status.user.id.trim() && !state.status.readOnlySession
      && state.permissions?.canManageUsers === true, 403, "import_admin_required", "Der Erstbestand benötigt eine volle Online-Anmeldung der Administration.");
    check(state.queuedChanges === 0 && state.conflictCount === 0 && !state.busy, 409, "import_local_work_pending", "Bitte lokale Änderungen und Konflikte zuerst abschließen.");
    if (plan) {
      check(state.status.projectId === plan.project_id && state.status.baseUrl === plan.base_url,
        409, "import_project_changed", "Das verbundene Projekt oder der Server wurde geändert.");
      requirePlanPerson(plan.id, state.status.user.id);
    }
    let capabilities = null;
    if (workingSource) {
      check(typeof service.capabilities === "function", 409, "species_record_server_required", "Der Projektdienst muss vollständige Artdatensätze ausdrücklich unterstützen.");
      capabilities = await service.capabilities();
      check(capabilities?.schemaVersion === 1 && capabilities.speciesRecordVersion === 1 && capabilities.adminBoundImport === true && capabilities.projectId === state.status.projectId
        && capabilities.user?.id === state.status.user.id && capabilities.user.role === "admin",
      409, "species_record_server_required", "Die Unterstützung vollständiger Artdatensätze und die aktuelle Administration müssen am Projektdienst bestätigt sein.");
    }
    return { state, capabilities, objects: new Map(state.objects.filter((item) => item.kind === "species").map((item) => [item.id, item])) };
  }
  async function compareWork() {
    check(workingSource && typeof service.comparisonSnapshot === "function" && typeof sourceAdapter.readForComparison === "function",
      503, "comparison_source_unavailable", "Der Vergleich ist auf diesem Gerät noch nicht verfügbar.");
    const readBinding = state => comparisonBinding(state, { allowPending: true });
    const binding = readBinding(await service.comparisonSnapshot());
    const observed = await service.comparisonSnapshot({ refresh: true });
    check(readBinding(observed) === binding, 409, "comparison_project_changed", "Projekt oder Anmeldung wurde beim Vergleich gewechselt.");
    const revision = comparisonRevision(observed);
    const [local, transitionWork] = await Promise.all([
      Promise.resolve().then(() => sourceAdapter.readForComparison()).catch(error => {
        if (["working_source_incomplete", "working_source_unavailable", "local_working_sources_unavailable"].includes(error?.code)) return null;
        throw error;
      }),
      readTransitionStatus?.(),
    ]);
    const pending = observed.queuedChanges > 0 || observed.conflictCount > 0;
    const exactLocalSource = local !== null && !pending && typeof sourceAdapter.readSpeciesForAdoption === "function";
    const mediaReplacement = exactLocalSource && service.speciesEnrichment && typeof service.capabilities === "function"
      && (await service.capabilities()).speciesLocalMediaReplacement === 1;
    open();
    const current = await service.comparisonSnapshot();
    check(readBinding(current) === binding && comparisonRevision(current) === revision,
      409, "comparison_project_changed", "Der geladene Projektstand wurde beim Vergleich geändert. Bitte erneut prüfen.");
    const otherProjectQueued = current.status.otherProjectPending ?? 0;
    const work = { ...(pending && { projectWork: { queued: current.queuedChanges, conflicts: current.conflictCount } }),
      ...(otherProjectQueued > 0 && { otherProjectQueued }),
      ...(transitionWork && { transitionWork }) };
    if (local === null) return { localComparisonIncomplete: true, ...work };
    const result = compareSpeciesWorkingRecords(local.species, observed.objects, {
      offerManualReview: exactLocalSource && Boolean(service.speciesEditor),
      offerMediaReview: exactLocalSource && Boolean(service.speciesEnrichment),
      offerMediaReplacement: Boolean(mediaReplacement),
    });
    if (exactLocalSource && current.permissions.canCreate === true) {
      for (const row of result.differences) if (row.category === "localOnly") row.newDraftReview = true;
    }
    return { ...result, ...work };
  }
  async function inspectComparisonReview({ id, localId, revision, mediaGroup, replaceExisting }) {
    check(workingSource && typeof sourceAdapter.readSpeciesForAdoption === "function" && service.speciesEditor,
      503, "comparison_source_unavailable", "Die gezielte Übernahme ist auf diesem Gerät nicht verfügbar.");
    const binding = comparisonBinding(await service.snapshot()), observed = await service.refresh();
    check(comparisonBinding(observed) === binding, 409, "comparison_project_changed", "Projekt oder Anmeldung wurde gewechselt.");
    const shared = observed.objects.find(object => object.kind === "species" && object.id === id);
    check(shared?.revision === revision, 409, "comparison_species_changed",
      "Die gemeinsame Art wurde inzwischen geändert. Bitte die Bestände erneut vergleichen.");
    const { record: local } = await sourceAdapter.readSpeciesForAdoption(localId);
    const comparison = compareSpeciesWorkingRecords([local], observed.objects, {
      offerManualReview: !mediaGroup, offerMediaReview: Boolean(mediaGroup), offerMediaReplacement: replaceExisting === true,
    });
    const match = comparison.differences.find(row => row.id === id && (row.localId ?? row.id) === localId);
    const data = mediaGroup ? match?.mediaReview : match?.manualReview;
    const group = data?.groups?.find(({ key, replacesExisting }) => key === mediaGroup && Boolean(replacesExisting) === Boolean(replaceExisting));
    check(data?.revision === revision && (!mediaGroup || group), 409, "comparison_manual_review_unavailable",
      "Die Art oder ihre ausgewählten Abweichungen konnten nicht mehr eindeutig zugeordnet werden. Bitte erneut vergleichen.");
    open();
    const current = await service.speciesEditor.get(id);
    check(current.revision === revision && !current.localPending && !current.localConflict
      && comparisonBinding(await service.snapshot()) === binding, 409, "comparison_species_changed",
    "Die gemeinsame Art oder Projektanmeldung wurde inzwischen geändert. Bitte die Bestände erneut vergleichen.");
    return { binding, localHash: dataHash(mediaGroup ? local : local.input), current, fields: data.fields, group };
  }
  async function inspectNewLocalDraft(id) {
    check(workingSource && typeof sourceAdapter.readSpeciesForAdoption === "function", 503,
      "comparison_source_unavailable", "Die gezielte Übernahme ist auf diesem Gerät nicht verfügbar.");
    const scope = comparisonBinding(await service.snapshot()), { objects, state } = await inspect();
    check(comparisonBinding(state) === scope && state.permissions.canCreate === true, 403,
      "comparison_project_changed", "Die aktuelle Projektanmeldung erlaubt diese Artübernahme nicht.");
    const { record: local } = await sourceAdapter.readSpeciesForAdoption(id);
    const record = validateSpeciesRecord(local, id);
    check(record.schemaVersion === 1 && record.id === id, 409, "comparison_local_creation_invalid", "Der lokale Datensatz passt nicht zur gewählten Art.");
    const target = sharedSpeciesCollisionKeys(record);
    for (const object of objects.values()) {
      const existing = sharedSpeciesCollisionKeys({ ...object.data, id: object.id });
      check(!existing.slugs.some(slug => target.slugs.includes(slug)) && existing.scientific !== target.scientific
        && (!existing.german || existing.german !== target.german) && (!existing.asset || existing.asset !== target.asset), 409,
      "comparison_local_creation_exists", "Im gemeinsamen Projekt ist diese Art, ihr Name oder ihr Medienordner schon gebunden.");
    }
    open();
    const current = await service.snapshot();
    check(comparisonBinding(current) === scope && comparisonRevision(current) === comparisonRevision(state), 409,
      "comparison_project_changed", "Der gemeinsame Stand wurde beim Prüfen geändert. Bitte erneut vergleichen.");
    const normalFiles = NORMAL_MEDIA_SLOTS.filter(slot => record.assets.files[slot]?.bytes > 0);
    return { scope, localHash: dataHash(record), record, normalFiles, status: current.status };
  }
  async function createLocalDraft(review) {
    const { scope, localHash, record, normalFiles, status } = await inspectNewLocalDraft(review.id);
    check(scope === review.binding && localHash === review.localHash, 409, "comparison_manual_values_changed",
      "Der lokale Datensatz oder die Projektanmeldung wurde geändert. Bitte erneut vergleichen.");
    const requiredBinding = { baseUrl: status.baseUrl, projectId: status.projectId, userId: status.user.id };
    const matches = value => Boolean(value?.id === record.id && value.revision && value.ordinal === 1
      && value.authorId === status.user.id && !value.approvedRevision && !value.localPending && dataHash(value.data) === localHash);
    comparisonReview = null; // Any retry must begin with a new comparison and fresh server read.
    let recovered = false, object;
    try {
      object = await service.create({ kind: "species", id: record.id, data: record, requireAdmin: true, requiredBinding });
    } catch (failure) {
      const current = await service.refresh().catch(() => null);
      if (current && comparisonBinding(current) === scope) object = current.objects.find(entry => entry.kind === "species" && entry.id === record.id);
      if (!matches(object)) throw failure;
      recovered = true;
    }
    check(matches(object), 502, "comparison_local_creation_unconfirmed",
      "Die Anlage wurde nicht eindeutig bestätigt. Bitte den gemeinsamen Stand lesen, bevor erneut geprüft wird.");
    return { created: true, recovered, normalFiles: normalFiles.length, externalPublication: "not-performed" };
  }
  async function previewComparisonWork(input) {
    comparisonReview = null;
    const { id, localId, revision, selected, mediaGroup, replaceExisting } = input ?? {};
    const validId = value => typeof value === "string" && value.length <= 120 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
    if (input?.newDraft === true) {
      check(validId(id) && id === localId && Object.keys(input).length === 3, 400,
        "comparison_manual_selection", "Bitte genau eine beim Vergleich gefundene lokale Art auswählen.");
      const { scope, localHash, record, normalFiles } = await inspectNewLocalDraft(id);
      const confirmation = randomUUID();
      comparisonReview = { confirmation, binding: scope, localHash, id, newDraft: true, expiresAt: clock() + 15 * 60 * 1000 };
      return { confirmation, newDraft: { germanName: record.input.german, scientificName: `${record.input.genus} ${record.input.species}`,
        normalFiles: normalFiles.length } };
    }
    const validFields = Array.isArray(selected) && selected.length >= 1 && selected.length <= 4 && new Set(selected).size === selected.length
      && selected.every(key => typeof key === "string");
    const validMedia = selected === undefined && ["portrait", "map", "sound"].includes(mediaGroup) && Boolean(service.speciesEnrichment)
      && (replaceExisting === undefined || replaceExisting === true);
    check(validId(id) && validId(localId) && typeof revision === "string" && /^[a-f0-9-]{36}$/.test(revision)
      && (validMedia || mediaGroup === undefined && replaceExisting === undefined && validFields), 400, "comparison_manual_selection",
    "Bitte die gewünschte Art und die zu übernehmenden Angaben auswählen.");
    const { binding, localHash, current, fields, group } = await inspectComparisonReview({ id, localId, revision, mediaGroup, replaceExisting });
    const base = { confirmation: randomUUID(), binding, localHash, editRevision: current.editRevision, id, localId, revision };
    if (group) {
      const prepared = await service.speciesEnrichment.prepareLocal(id, { sourceScope: current.sourceScope,
        expectedRevision: revision, expectedEditRevision: current.editRevision, mediaGroup, expectedLocalSourceHash: localHash,
        ...(replaceExisting && { replaceExisting }) });
      check(prepared?.complete && prepared.candidateId && prepared.targetDataHash, 409, "comparison_media_prepare_failed",
        "Die ausgewählten lokalen Dateien konnten nicht eindeutig vorbereitet werden.");
      const { candidateId, targetDataHash } = prepared;
      comparisonReview = { ...base, mediaGroup, replaceExisting, expiresAt: clock() + 15 * 60 * 1000, candidateId, targetDataHash };
      return { confirmation: base.confirmation, media: group, changes: prepared.changes };
    }
    const chosen = fields.filter(({ key }) => selected.includes(key));
    check(chosen.length === selected.length, 409, "comparison_manual_selection",
      "Mindestens ein ausgewählter Wert hat sich geändert. Bitte die Bestände erneut vergleichen.");
    const values = { germanName: current.germanName, englishName: current.englishName, scientificName: current.scientificName,
      ...current.manual, ...Object.fromEntries(chosen.map(({ key, local }) => [key, local])) };
    const review = await service.speciesEditor.preview(id, { mode: "manual", sourceScope: current.sourceScope,
      expectedEditRevision: current.editRevision, values });
    check(review.changes.length === chosen.length && chosen.every(({ key, local }) =>
      review.changes.some(change => change.key === key && change.after === local)), 409, "comparison_manual_values_changed",
    "Mindestens ein lokaler Wert passt nicht in das aktuelle Eingabeformat. Bitte den Wert im Arteditor prüfen.");
    comparisonReview = { ...base, expiresAt: Date.parse(review.expiresAt), token: review.token };
    return { confirmation: base.confirmation, changes: review.changes, expiresAt: review.expiresAt };
  }
  async function stageComparisonWork(input) {
    const review = comparisonReview;
    check(review && input?.confirmed === true && input.confirmation === review.confirmation && review.expiresAt > clock(),
      409, "comparison_manual_review_required", "Bitte die ausgewählten Werte erneut prüfen und ausdrücklich bestätigen.");
    if (review.newDraft) return createLocalDraft(review);
    const { binding, localHash, current } = await inspectComparisonReview(review);
    check(binding === review.binding && localHash === review.localHash && current.editRevision === review.editRevision,
      409, "comparison_manual_values_changed", "Die lokalen Werte oder der gemeinsame Stand wurden geändert. Bitte erneut vergleichen.");
    const queued = review.mediaGroup
      ? (await service.speciesEnrichment.stage(review.id, { sourceScope: current.sourceScope, candidateId: review.candidateId,
        targetDataHash: review.targetDataHash }))?.state === "queued"
      : (await service.speciesEditor.save(review.id, { mode: "manual", token: review.token }))?.queued === true;
    check(queued, 502, "comparison_manual_unconfirmed",
      "Die Vormerkung ist nicht bestätigt. Bitte die vorhandenen Projektänderungen prüfen.");
    comparisonReview = null;
    return { queued: true, externalPublication: "not-performed" };
  }
  function planRow(id) { const row = db.prepare("SELECT * FROM plans WHERE id=?").get(id); check(row, 404, "import_plan_missing", "Der Importplan ist nicht vorhanden."); return row; }
  function items(id) { return db.prepare("SELECT * FROM items WHERE plan_id=? ORDER BY id").all(id); }
  function binding(id) {
    const row = db.prepare("SELECT * FROM source_bindings WHERE plan_id=?").get(id);
    check(row && [publicKind, workingKind].includes(row.kind) && row.version === 1, 409, "import_journal_drift", "Die Quellenart des Plans ist nicht eindeutig gebunden.");
    return row;
  }
  function validatePlanSource(plan, catalog) {
    const rows = items(plan.id), targetBinding = binding(plan.id), targets = new Map(catalog.species.map((item) => [item.id, item]));
    assertImportItemIntegrity({ plan, items: rows, receipts: db.prepare("SELECT * FROM receipts WHERE plan_id=? ORDER BY sequence").all(plan.id) });
    check(targetBinding.kind === sourceKind && targetBinding.evidence_json === canonicalJson(catalog.evidence, { maxBytes: 8 * 1024 * 1024, maxNodes: 300000 })
      && plan.source_hash === catalog.sourceSha256 && rows.length === targets.size, 409, "import_journal_drift", "Die Journalbindung stimmt nicht mehr mit der geprüften Quelle überein.");
    for (const item of rows) {
      check(targets.has(item.id) && item.name === (workingSource ? targets.get(item.id).input.german : targets.get(item.id).commonName)
        && dataHash(JSON.parse(item.target_json)) === dataHash(targets.get(item.id))
        && ["pending", "skipped", "create-intent", "created", "approve-intent", "approved"].includes(item.state)
        && (item.state === "skipped" || item.target_hash === dataHash(targets.get(item.id))),
      409, "import_journal_drift", "Eine Journalposition wurde gegenüber dem bestätigten Quellinhalt verändert.");
    }
  }
  function identityDrift(catalog, observed) {
    if (!workingSource) return [];
    const identities = new Map();
    for (const item of observed.objects.values()) {
      const key = scientificIdentity(item.data), ids = identities.get(key) || []; ids.push(item.id); identities.set(key, ids);
    }
    return catalog.species.flatMap((item) => (identities.get(scientificIdentity(item)) || []).filter((id) => id !== item.id)
      .map((otherId) => ({ id: item.id, otherId, reason: "scientific-identity-under-other-id" })));
  }
  async function verifySpeciesSource(catalog, id) {
    if (workingSource) await sourceAdapter.verifySpecies(catalog, id);
    check(!closing, 409, "import_stopped", "Der Import wurde vor dem nächsten Schreibschritt angehalten.");
  }
  function drift(plan, observed) {
    const result = [];
    for (const item of items(plan.id)) {
      const actual = observed.objects.get(item.id);
      if (item.state === "pending") {
        if (actual) result.push({ id: item.id, reason: "object-created-since-plan" });
      } else if (item.state === "create-intent") {
        if (actual && !(dataHash(actual.data) === item.target_hash && actual.ordinal === 1 && actual.authorId === item.intent_actor
          && (!actual.approvedRevision || actual.approvedRevision === actual.revision && plan.release_readers))) result.push({ id: item.id, reason: "unconfirmed-creation-does-not-match" });
      } else if (!actual || item.state !== "skipped" && (actual.ordinal !== 1 || actual.authorId !== item.intent_actor) || actual.revision !== item.expected_revision
        || dataHash(actual.data) !== (item.state === "skipped" ? item.target_hash : dataHash(JSON.parse(item.target_json)))
        || (item.state !== "approve-intent" && actual.approvedRevision !== item.expected_approval)
        || item.state === "approve-intent" && actual.approvedRevision !== item.expected_approval && actual.approvedRevision !== actual.revision) {
        result.push({ id: item.id, reason: "version-content-or-approval-changed" });
      }
    }
    return result;
  }
  function mediaItems(rows) {
    return rows.filter(row => row.state === "created" || row.state === "approved").flatMap(row => {
      const files = JSON.parse(row.target_json).assets?.files;
      const slots = NORMAL_MEDIA_SLOTS.filter(slot => files?.[slot]?.bytes > 0).map(slot => ({ slot, bytes: files[slot].bytes }));
      return slots.length ? [{ row, slots }] : [];
    });
  }
  function mediaPreview(plan, source, rows) {
    if (source.kind !== workingKind || plan.state !== "complete" || typeof service.initialImportMedia !== "function") return null;
    const candidates = mediaItems(rows), files = candidates.flatMap(item => item.slots);
    if (!files.length) return null;
    return { species: candidates.length, files: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      run: mediaRun?.planId === plan.id ? { ...mediaRun, changedSpecies: [...mediaRun.changedSpecies] } : null };
  }
  function view(id, differences = []) {
    const plan = planRow(id), source = binding(id), rows = items(id), count = (state) => rows.filter((item) => item.state === state).length;
    const editorialRelease = source.kind === workingKind ? JSON.parse(source.evidence_json).editorialRelease : null;
    const editorial = workingEditorialProvenance(editorialRelease);
    return { schemaVersion: 1, planId: id, projectId: plan.project_id, baseUrl: plan.base_url, sourceSha256: plan.source_hash,
      source: { kind: source.kind, version: source.version, ...(editorial && { editorial }) }, preparedByUserId: preparedBy(id), media: mediaPreview(plan, source, rows),
      canReplace: plan.state !== "superseded" && db.prepare("SELECT count(*) AS n FROM receipts WHERE plan_id=? AND phase='intent'").get(id).n === 0,
      releaseForReaders: Boolean(plan.release_readers), state: plan.state, createdAt: plan.created_at, lastError: plan.last_error,
      canApply: ["planned", "running", "stopped"].includes(plan.state) && plan.last_error !== "import_identity_collision" && !differences.length, drift: differences, externalPublication: "not-performed",
      counts: { total: rows.length, skippedExisting: count("skipped"), pending: count("pending"), created: count("created"), approved: count("approved"),
        uncertain: count("create-intent") + count("approve-intent"), willCreate: count("pending") + count("create-intent"),
        existingDifferent: rows.filter((item) => item.state === "skipped" && item.target_hash !== dataHash(JSON.parse(item.target_json))).length },
      items: rows.map((item) => ({ id: item.id, commonName: item.name, state: item.state, revision: item.expected_revision, approvedRevision: item.expected_approval,
        existingMatchesSource: item.state === "skipped" ? item.target_hash === dataHash(JSON.parse(item.target_json)) : null })) };
  }
  function status() {
    if (closed) return { ...lastClosedStatus, running: false, busy: false, closed: true };
    const row = db.prepare("SELECT id FROM plans WHERE state<>'superseded' ORDER BY created_at DESC,rowid DESC LIMIT 1").get();
    return { running, busy: running || preparing, closed: false, source: { kind: sourceKind, version: 1 }, plan: row ? view(row.id) : null };
  }
  async function prepareWork({ releaseForReaders = false, replaceUnstartedPlanId = null } = {}) {
    open(); check(!running, 409, "import_running", "Der Import läuft bereits.");
    check(typeof releaseForReaders === "boolean", 400, "invalid_import_confirmation", "Die interne Freigabe muss ausdrücklich gewählt werden.");
    acquire();
    try {
      const { state: { status: author } } = await inspect();
      const catalog = await source(), observed = await inspect();
      const { status } = observed.state;
      check(status.projectId === author.projectId && status.baseUrl === author.baseUrl,
        409, "import_project_changed", "Das verbundene Projekt oder der Server wurde während der Vorbereitung geändert.");
      check(status.user.id === author.user.id, 409, "import_person_changed", "Die Anmeldung wurde während der Vorbereitung gewechselt. Bitte erneut prüfen.");
      const previous = db.prepare("SELECT * FROM plans WHERE project_id=? AND base_url=? AND state IN ('planned','running','stopped','complete') ORDER BY rowid DESC LIMIT 1")
        .get(status.projectId, status.baseUrl);
      if (replaceUnstartedPlanId !== null) check(previous && replaceUnstartedPlanId === previous.id, 409, "import_plan_inactive", "Der ausdrücklich zu ersetzende Plan ist nicht mehr aktuell.");
      let superseded = null;
      const collisions = identityDrift(catalog, observed);
      if (previous) {
        requirePlanPerson(previous.id, status.user.id);
        const sameSource = binding(previous.id).kind === sourceKind && previous.source_hash === catalog.sourceSha256;
        if (sameSource) {
          validatePlanSource(previous, catalog);
          if (replaceUnstartedPlanId !== previous.id && (previous.state === "complete" || Boolean(previous.release_readers) === releaseForReaders)) {
            if (collisions.length || previous.last_error === "import_identity_collision") db.prepare("UPDATE plans SET last_error=? WHERE id=?").run(collisions.length ? "import_identity_collision" : null, previous.id);
            return view(previous.id, [...drift(previous, observed), ...collisions]);
          }
        } else check(replaceUnstartedPlanId === previous.id, 409, "bound_source_changed", "Der offene Plan gehört zu einer anderen Quelle. Ein unbegonnener Plan muss ausdrücklich ersetzt werden.");
        check(db.prepare("SELECT count(*) AS n FROM receipts WHERE plan_id=? AND phase='intent'").get(previous.id).n === 0,
          409, "import_options_changed", "Ein bereits begonnener Import behält seine bestätigte Freigabeentscheidung.");
        superseded = previous.id;
      }
      const id = randomUUID();
      tx(() => {
        if (superseded) db.prepare("UPDATE plans SET state='superseded' WHERE id=?").run(superseded);
        db.prepare("INSERT INTO plans VALUES (?,?,?,?,?,'planned',?,NULL)").run(id, observed.state.status.projectId, observed.state.status.baseUrl, catalog.sourceSha256, Number(releaseForReaders), now());
        db.prepare("INSERT INTO source_bindings VALUES (?,?,1,?)").run(id, sourceKind, canonicalJson(catalog.evidence, { maxBytes: 8 * 1024 * 1024, maxNodes: 300000 }));
        for (const item of catalog.species) {
          const existing = observed.objects.get(item.id);
          db.prepare("INSERT INTO items VALUES (?,?,?,?,?,?,?,?,NULL)").run(id, item.id, workingSource ? item.input.german : item.commonName, JSON.stringify(item),
            existing ? dataHash(existing.data) : dataHash(item), existing ? "skipped" : "pending", existing?.revision ?? null, existing?.approvedRevision ?? null);
        }
        receipt(id, null, "plan", "prepared", null, observed.state.status.user.id);
        if (collisions.length) db.prepare("UPDATE plans SET last_error='import_identity_collision' WHERE id=?").run(id);
      });
      return view(id, collisions);
    } finally { release(); }
  }
  async function execute({ planId, confirmed = false, confirmInternalRelease = false } = {}) {
    check(confirmed === true, 400, "import_confirmation_required", "Der angezeigte Importplan muss ausdrücklich bestätigt werden.");
    const plan = planRow(planId);
    check(["planned", "running", "stopped", "complete"].includes(plan.state), 409, "import_plan_inactive", "Dieser Importplan wurde ersetzt und kann nicht mehr gestartet werden.");
    check(!plan.release_readers || confirmInternalRelease === true, 400, "import_release_confirmation_required", "Die interne Freigabe für Projektleser benötigt eine eigene Bestätigung.");
    acquire();
    let ownerConfirmed = false;
    try {
      check(["planned", "running", "stopped", "complete"].includes(planRow(planId).state), 409, "import_plan_inactive", "Der Importplan ist nicht mehr aktiv.");
      await inspect(plan);
      ownerConfirmed = true;
      const catalog = await source(JSON.parse(binding(planId).evidence_json)); validatePlanSource(plan, catalog);
      let firstInspection = await inspect(plan);
      if (plan.state === "complete") {
        check(!drift(plan, firstInspection).length && !identityDrift(catalog, firstInspection).length, 409, "import_drift", "Der bereits quittierte Stand wurde inzwischen geändert.");
        return view(planId);
      }
      db.prepare("UPDATE plans SET state='running',last_error=NULL WHERE id=?").run(planId);
      for (let item of items(planId)) {
        check(!closing, 409, "import_stopped", "Der Import wurde vor dem nächsten Schritt angehalten.");
        const observed = firstInspection ?? await inspect(plan), differences = [...drift(plan, observed), ...identityDrift(catalog, observed)];
        firstInspection = null;
        check(!closing, 409, "import_stopped", "Der Import wurde vor der nächsten Änderung angehalten.");
        check(differences.length === 0, 409, "import_drift", "Der Projektstand ist vom bestätigten Importplan abgewichen. Es wurde nichts überschrieben.");
        if (["skipped", "approved"].includes(item.state)) continue;
        if (item.state === "created" && !plan.release_readers) continue;
        let actual = observed.objects.get(item.id);
        if (item.state === "create-intent" && actual) {
          tx(() => {
            db.prepare("UPDATE items SET state=?,expected_revision=?,expected_approval=? WHERE plan_id=? AND id=?")
              .run(actual.approvedRevision === actual.revision ? "approved" : "created", actual.revision, actual.approvedRevision, planId, item.id);
            receipt(planId, item.id, "create", "recovered-confirmed", actual.revision, observed.state.status.user.id);
            if (actual.approvedRevision === actual.revision) receipt(planId, item.id, "approve", "recovered-confirmed", actual.revision, observed.state.status.user.id);
          });
          item = db.prepare("SELECT * FROM items WHERE plan_id=? AND id=?").get(planId, item.id);
        }
        if (["pending", "create-intent"].includes(item.state)) {
          await verifySpeciesSource(catalog, item.id);
          tx(() => {
            db.prepare("UPDATE items SET state='create-intent',intent_actor=? WHERE plan_id=? AND id=?").run(observed.state.status.user.id, planId, item.id);
            receipt(planId, item.id, "create", "intent", null, observed.state.status.user.id);
          });
          actual = await service.create({ kind: "species", id: item.id, data: JSON.parse(item.target_json),
            requiredBinding: { baseUrl: plan.base_url, projectId: plan.project_id, userId: observed.state.status.user.id }, ...(workingSource ? { requireAdmin: true } : {}) });
          check(actual.revision && dataHash(actual.data) === dataHash(JSON.parse(item.target_json)) && !actual.localPending,
            409, "import_drift", "Die Anlagequittung entspricht nicht dem bestätigten Inhalt.");
          tx(() => {
            db.prepare("UPDATE items SET state='created',expected_revision=?,expected_approval=? WHERE plan_id=? AND id=?")
              .run(actual.revision, actual.approvedRevision, planId, item.id);
            receipt(planId, item.id, "create", "confirmed", actual.revision, observed.state.status.user.id);
          });
          item = db.prepare("SELECT * FROM items WHERE plan_id=? AND id=?").get(planId, item.id);
        }
        if (plan.release_readers && item.state !== "approved") {
          check(!closing, 409, "import_stopped", "Die Anlage ist quittiert; die interne Freigabe bleibt offen.");
          const checked = await inspect(plan);
          check(!closing, 409, "import_stopped", "Die interne Freigabe wurde vor dem nächsten Schreibschritt angehalten.");
          check(drift(plan, checked).length === 0 && identityDrift(catalog, checked).length === 0, 409, "import_drift", "Der Projektstand wurde vor der internen Freigabe geändert.");
          actual = checked.objects.get(item.id);
          if (!(item.state === "approve-intent" && actual.approvedRevision === item.expected_revision)) {
            await verifySpeciesSource(catalog, item.id);
            tx(() => { db.prepare("UPDATE items SET state='approve-intent' WHERE plan_id=? AND id=?").run(planId, item.id);
              receipt(planId, item.id, "approve", "intent", item.expected_revision, checked.state.status.user.id); });
            actual = await service.approve("species", item.id, { expectedRevision: item.expected_revision,
              requiredBinding: { baseUrl: plan.base_url, projectId: plan.project_id, userId: checked.state.status.user.id }, ...(workingSource ? { requireAdmin: true } : {}) });
            check(actual.revision === item.expected_revision && actual.approvedRevision === item.expected_revision
              && dataHash(actual.data) === dataHash(JSON.parse(item.target_json)), 409, "import_drift", "Die Freigabequittung entspricht nicht der geprüften Version.");
          }
          tx(() => { db.prepare("UPDATE items SET state='approved',expected_approval=? WHERE plan_id=? AND id=?").run(item.expected_revision, planId, item.id);
            receipt(planId, item.id, "approve", item.state === "approve-intent" ? "recovered-confirmed" : "confirmed", item.expected_revision, checked.state.status.user.id); });
        }
      }
      const observed = await inspect(plan);
      check(!drift(plan, observed).length && !identityDrift(catalog, observed).length, 409, "import_drift", "Der Abschlussstand wurde inzwischen geändert.");
      tx(() => { db.prepare("UPDATE plans SET state='complete',last_error=NULL WHERE id=?").run(planId); receipt(planId, null, "plan", "complete", null, observed.state.status.user.id); });
      return view(planId);
    } catch (error) {
      const code = error instanceof ProjectError ? error.code : "import_not_confirmed";
      if (ownerConfirmed) db.prepare("UPDATE plans SET state='stopped',last_error=? WHERE id=? AND state IN ('planned','running','stopped')").run(code, planId);
      if (error instanceof ProjectError) throw error;
      throw new ProjectError(503, "import_not_confirmed", "Der letzte Importschritt ist nicht bestätigt. Das Journal und beide Bestände bleiben erhalten; bitte vor einer Wiederaufnahme prüfen.");
    } finally { release(); }
  }
  function apply(input) {
    open(); check(!running && !preparing, 409, "import_running", "Der Import oder die Planprüfung läuft bereits."); running = true;
    runningPromise = execute(input).finally(() => { running = false; }); return runningPromise;
  }
  async function executeMedia(planId) {
    let acquired = false, currentFile = null;
    try {
      acquire(); acquired = true;
      const plan = planRow(planId), journal = binding(planId), rows = items(planId);
      check(plan.state === "complete" && journal.kind === workingKind, 409, "import_media_plan_required", "Die vollständige Bestandsübernahme muss zuerst abgeschlossen werden.");
      let observed = await inspect(plan);
      check(observed.capabilities?.normalMedia === 1, 409, "normal_media_server_required", "Der Projektdienst muss die Artdateibereitstellung unterstützen.");
      assertImportItemIntegrity({ plan, items: rows, receipts: db.prepare("SELECT * FROM receipts WHERE plan_id=? ORDER BY sequence").all(planId) });
      const records = rows.map(row => JSON.parse(row.target_json));
      validateWorkingImportEvidence(JSON.parse(journal.evidence_json), records, plan.source_hash);
      const requiredBinding = { baseUrl: plan.base_url, projectId: plan.project_id, userId: observed.state.status.user.id, role: "admin" };
      function matchesImportedRevision(row) {
        const actual = observed.objects.get(row.id);
        return actual && actual.revision === row.expected_revision && actual.ordinal === 1 && actual.authorId === row.intent_actor
          && dataHash(actual.data) === row.target_hash;
      }
      function skipChangedSpecies(row, count) {
        mediaRun.changedFiles += count;
        mediaRun.changedSpecies.push(row.id);
      }
      for (const { row, slots } of mediaItems(rows)) {
        if (!matchesImportedRevision(row)) {
          skipChangedSpecies(row, slots.length);
          continue;
        }
        for (const [index, file] of slots.entries()) {
          mediaAbort.signal.throwIfAborted();
          currentFile = { commonName: row.name, slot: file.slot };
          try {
            const confirmed = await service.initialImportMedia({ speciesId: row.id, slot: file.slot,
              expectedRevision: row.expected_revision, expectedDataHash: row.target_hash, requiredBinding }, { signal: mediaAbort.signal });
            check(confirmed?.available === true, 503, "normal_media_uncertain", "Der Projektdienst hat die Datei noch nicht bestätigt.");
            mediaRun.confirmedFiles++;
          } catch (error) {
            if (!(error instanceof ProjectError) || !["object_changed", "normal_media_review_changed"].includes(error.code)) throw error;
            mediaAbort.signal.throwIfAborted();
            observed = await inspect(plan);
            if (matchesImportedRevision(row)) throw error;
            skipChangedSpecies(row, slots.length - index);
            break;
          }
          currentFile = null;
        }
        currentFile = null;
      }
      mediaRun.state = "complete";
    } catch (error) {
      mediaRun.state = "stopped";
      mediaRun.error = mediaAbort.signal.aborted ? "import_stopped" : error instanceof ProjectError ? error.code : "normal_media_uncertain";
      mediaRun.stoppedFile = currentFile;
    } finally { if (acquired) release(); }
  }
  function startMedia(input) {
    open(); check(!running && !preparing, 409, "import_running", "Eine Erstbestandsaktion läuft bereits.");
    check(input && Object.keys(input).length === 2 && typeof input.planId === "string" && input.confirmed === true,
      400, "import_confirmation_required", "Bitte die angezeigten Artdateien ausdrücklich bestätigen.");
    const { plan } = status();
    check(plan?.planId === input.planId && plan.media, 409, "import_media_plan_required", "Der aktuelle Importplan enthält keine verfügbaren Artdateien.");
    mediaRun = { planId: plan.planId, state: "running", confirmedFiles: 0, changedFiles: 0, changedSpecies: [], error: null, stoppedFile: null };
    running = true;
    runningPromise = executeMedia(plan.planId).finally(() => { running = false; });
    runningPromise.catch(() => {});
    return status();
  }
  function prepareOperation(operation) {
      open(); check(!running && !preparing, 409, "import_running", "Ein Vergleich oder eine Übernahmeprüfung läuft bereits.");
      preparing = true; preparationPromise = operation().finally(() => { preparing = false; }); return preparationPromise;
  }
  return { compare: () => prepareOperation(compareWork),
    comparePreview: input => prepareOperation(() => previewComparisonWork(input)),
    compareStage: input => prepareOperation(() => stageComparisonWork(input)),
    prepare: input => prepareOperation(() => prepareWork(input)), apply, startMedia,
    start(input) { const task = apply(input); task.catch(() => {}); return status(); }, status,
    backupProjectIds() { open(); return db.prepare("SELECT DISTINCT project_id AS id FROM plans ORDER BY id").all().map((row) => row.id); },
    receipts(planId) { open(); return db.prepare("SELECT sequence,object_id AS objectId,operation,phase,revision,actor_id AS actorId,created_at AS createdAt FROM receipts WHERE plan_id=? ORDER BY sequence").all(planId); },
    async close() {
      if (closed) return; closing = true; mediaAbort.abort();
      if (preparationPromise) await preparationPromise.catch(() => {});
      if (runningPromise) await runningPromise.catch(() => {});
      comparisonReview = null; lastClosedStatus = status(); release(); db.close(); closed = true;
    }
  };
}
