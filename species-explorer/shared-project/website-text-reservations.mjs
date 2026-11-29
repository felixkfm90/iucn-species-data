import { check } from "./errors.mjs";

export const WEBSITE_TEXT_RESERVATION_PREFIX = "website_text_reservation:";
const RESERVED_LIFETIME_MS = 10 * 60_000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const objectId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const collection = /^[a-f0-9]{24}$/u;
const pathPattern = /^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const hash = /^[a-f0-9]{64}$/u;
const roles = ["admin", "publisher"];
const actions = new Set(["acquire", "mark", "assert", "cancel", "finish"]);
const outcomes = new Set(["published", "unchanged", "partial"]);
const states = new Set(["reserved", "writing", ...outcomes, "cancelled"]);
const commonKeys = ["operationId", "collectionId", "path"];
const sourceKeys = ["approvalId", "pageObjectId", "pageRevision", "approvalHash", "speciesId", "speciesRevision"];
const recordKeys = ["schemaVersion", ...commonKeys, ...sourceKeys, "projectId", "actorId", "actorRole", "actorVersion",
  "createdAt", "updatedAt", "expiresAt", "state", "proofHash"];
const matches = (pattern, value, max = Infinity) => typeof value === "string" && value.length <= max && pattern.test(value);
const invalid = condition => check(condition, 400, "invalid_website_text_reservation", "Der Website-Auftrag braucht eine genaue Projekt-, Seiten- und Vorgangskennung.");
const changed = condition => check(condition, 409, "website_text_reservation_changed", "Vorgang, Projektfassung oder Stand der Website-Sperre hat sich geändert.");
const same = (a, b, keys) => keys.every(key => a[key] === b[key]);
const plainFields = (value, fields) => value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
  && Reflect.ownKeys(value).length === fields.length && fields.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) || {}, "value"));
const target = value => matches(uuid, value.operationId) && matches(collection, value.collectionId) && matches(pathPattern, value.path, 500);
const source = value => matches(uuid, value.approvalId) && matches(objectId, value.pageObjectId, 120) && matches(uuid, value.pageRevision) && matches(hash, value.approvalHash)
  && matches(objectId, value.speciesId, 120) && matches(uuid, value.speciesRevision);

export function validateWebsiteTextReservationInput(input) {
  const action = Object.getOwnPropertyDescriptor(input ?? {}, "action")?.value;
  invalid(actions.has(action));
  const fields = ["action", ...commonKeys, ...(action === "acquire" ? sourceKeys : action === "finish" ? ["outcome", "proofHash"] : [])];
  invalid(plainFields(input, fields) && target(input));
  if (action === "acquire") invalid(source(input));
  if (action === "finish") invalid(outcomes.has(input.outcome) && matches(hash, input.proofHash));
  return Object.fromEntries(fields.map(key => [key, input[key]]));
}

export function validateWebsiteTextReservationRecord(value) {
  changed(plainFields(value, recordKeys) && value.schemaVersion === 1 && target(value) && source(value)
    && matches(uuid, value.projectId) && matches(uuid, value.actorId) && roles.includes(value.actorRole)
    && Number.isSafeInteger(value.actorVersion) && value.actorVersion > 0
    && [value.createdAt, value.updatedAt, value.expiresAt].every(Number.isSafeInteger)
    && value.createdAt >= 0 && value.updatedAt >= value.createdAt && value.expiresAt === value.createdAt + RESERVED_LIFETIME_MS
    && states.has(value.state) && (outcomes.has(value.state) ? matches(hash, value.proofHash) : value.proofHash === null));
  return value;
}

const operationPrefix = `${WEBSITE_TEXT_RESERVATION_PREFIX}operation:`;
const operationKey = operationId => `${operationPrefix}${operationId}`;
const lockKeys = ({ collectionId, path }) => [`${WEBSITE_TEXT_RESERVATION_PREFIX}collection:${collectionId}`, `${WEBSITE_TEXT_RESERVATION_PREFIX}path:${path}`];
const live = state => state === "reserved" || state === "writing";
const result = row => ({ operationId: row.operationId, collectionId: row.collectionId, path: row.path, state: row.state });

/** Both target keys are read and written in the same project SQLite transaction. */
export function createWebsiteTextReservationStore({ db, actor, transaction, audit, clock, requireSource }) {
  const select = db.prepare("SELECT value FROM meta WHERE key=?");
  const insert = db.prepare("INSERT INTO meta (key,value) VALUES (?,?)");
  const update = db.prepare("UPDATE meta SET value=? WHERE key=?");
  const remove = db.prepare("DELETE FROM meta WHERE key=? AND value=?");
  const operations = db.prepare("SELECT key,value FROM meta WHERE key GLOB ?");
  const read = key => select.get(key)?.value;

  function parseRecord(stored, operationId, projectId) {
    let row;
    try { row = validateWebsiteTextReservationRecord(JSON.parse(stored)); }
    catch { changed(false); }
    changed(row.operationId === operationId && row.projectId === projectId);
    return row;
  }

  function verifyLocks(row) {
    const [first, second] = lockKeys(row).map(read);
    changed(live(row.state) ? first === row.operationId && second === row.operationId : first !== row.operationId && second !== row.operationId);
  }

  function record(operationId, projectId) {
    const stored = read(operationKey(operationId));
    if (stored === undefined) return undefined;
    const row = parseRecord(stored, operationId, projectId);
    verifyLocks(row);
    return row;
  }

  function transition(row, state, user, now, proofHash = null) {
    const next = validateWebsiteTextReservationRecord({ ...row, state, updatedAt: Math.max(now, row.updatedAt), proofHash });
    if (!live(state) && live(row.state)) {
      for (const key of lockKeys(row)) changed(remove.run(key, row.operationId).changes === 1);
    }
    changed(update.run(JSON.stringify(next), operationKey(row.operationId)).changes === 1);
    audit(user, `website-text-reservation-${state}`, row.operationId);
    return result(next);
  }

  function requireAvailableApproval(input, actorId, projectId, now, { allowExpiry = false } = {}) {
    for (const { key, value } of operations.all(`${operationPrefix}*`)) {
      const prior = parseRecord(value, key.slice(operationPrefix.length), projectId);
      if (prior.operationId === input.operationId || prior.approvalId !== input.approvalId) continue;
      verifyLocks(prior);
      changed(prior.actorId === actorId && same(prior, input, [...sourceKeys, "collectionId", "path"]));
      if (prior.state === "cancelled") continue;
      changed(prior.state === "reserved");
      check(allowExpiry && prior.expiresAt <= now, 409, "website_text_reservation_busy",
        "Für diese Website-Freigabe ist bereits ein Auftrag geöffnet. Bitte dessen Abschluss prüfen.");
      transition(prior, "cancelled", null, now);
    }
  }

  function acquire(input, existing, user, projectId, now) {
    if (existing) changed(same(existing, input, sourceKeys) && existing.state === "reserved" && existing.expiresAt > now
      && existing.actorVersion === user.version && existing.actorRole === user.role);
    requireSource(input, projectId);
    requireAvailableApproval(input, user.id, projectId, now, { allowExpiry: true });
    if (existing) return result(existing);
    const keys = lockKeys(input);
    for (const key of keys) {
      const occupied = read(key);
      if (occupied === undefined) continue;
      changed(matches(uuid, occupied));
      const held = record(occupied, projectId);
      changed(held && live(held.state) && lockKeys(held).includes(key));
      check(held.state === "reserved" && held.expiresAt <= now, 409, "website_text_reservation_busy",
        "Für diese Website-Seite ist bereits ein Auftrag geöffnet. Bitte dessen Abschluss prüfen.");
      transition(held, "cancelled", null, now);
    }
    const row = validateWebsiteTextReservationRecord({ schemaVersion: 1,
      ...Object.fromEntries([...commonKeys, ...sourceKeys].map(key => [key, input[key]])), projectId,
      actorId: user.id, actorRole: user.role, actorVersion: user.version, createdAt: now, updatedAt: now,
      expiresAt: now + RESERVED_LIFETIME_MS, state: "reserved", proofHash: null });
    insert.run(operationKey(input.operationId), JSON.stringify(row));
    for (const key of keys) insert.run(key, input.operationId);
    audit(user, "website-text-reservation-reserved", row.operationId);
    return result(row);
  }

  return (token, raw) => {
    const input = validateWebsiteTextReservationInput(raw);
    return transaction(() => {
      const user = actor(token, roles, { write: true }), projectId = read("project_id"), now = clock();
      changed(matches(uuid, projectId) && Number.isSafeInteger(now) && now >= 0);
      const existing = record(input.operationId, projectId);
      if (existing) changed(existing.actorId === user.id && same(existing, input, commonKeys));
      if (input.action === "acquire") return acquire(input, existing, user, projectId, now);
      check(existing, 404, "website_text_reservation_not_found", "Dieser Website-Auftrag ist im gemeinsamen Projekt nicht gespeichert.");
      if (input.action === "finish") {
        if (outcomes.has(existing.state)) {
          changed(existing.state === input.outcome && existing.proofHash === input.proofHash);
          return result(existing);
        }
        changed(existing.state === "writing" || input.outcome === "unchanged" && ["reserved", "cancelled"].includes(existing.state));
        requireAvailableApproval(existing, user.id, projectId, now);
        return transition(existing, input.outcome, user, now, input.proofHash);
      }
      if (input.action === "cancel") {
        if (existing.state === "cancelled") return result(existing);
        changed(existing.state === "reserved");
        return transition(existing, "cancelled", user, now);
      }
      changed(existing.actorVersion === user.version && existing.actorRole === user.role);
      if (input.action === "assert") {
        changed(existing.state === "writing");
        requireSource(existing, projectId);
        requireAvailableApproval(existing, user.id, projectId, now);
        return result(existing);
      }
      // Mark is deliberately one-shot. A lost response must be recovered by readback.
      changed(existing.state === "reserved" && existing.expiresAt > now);
      requireSource(existing, projectId);
      requireAvailableApproval(existing, user.id, projectId, now);
      return transition(existing, "writing", user, now);
    });
  };
}
