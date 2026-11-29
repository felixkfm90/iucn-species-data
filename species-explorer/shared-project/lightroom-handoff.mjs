import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { check, fail } from "./errors.mjs";

const stateKey = "lightroom_handoff:state";
const receiptPrefix = "lightroom_handoff:return:";
const reviewKey = "lightroom_handoff:recovery-review";
const retiredPrefix = "lightroom_handoff:retired:";
const revisionPattern = /^[a-f0-9]{64}$/u;
const namePattern = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const valid = (pattern, value) => typeof value === "string" && pattern.test(value);
const date = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) && Number.isFinite(Date.parse(value));
const stateError = () => fail(409, "lightroom_handoff_invalid_state", "Die gespeicherte Lightroom-Übergabe ist widersprüchlich.");
const pack = (value, catalogId) => value?.catalogId === catalogId && valid(revisionPattern, value.revision)
  && (value.baseRevision === null || valid(revisionPattern, value.baseRevision))
  && valid(namePattern, value.packageName) && Number.isSafeInteger(value.bytes) && value.bytes > 0
  && ["absent", "directory", "file"].includes(value.companion);
const samePack = (left, right) => left && right && Object.keys(left).length === Object.keys(right).length
  && Object.entries(left).every(([key, value]) => value === right[key]);

function saved(db, key) {
  const row = db.prepare("SELECT value FROM meta WHERE key=?").get(key);
  if (!row) return null;
  try { const value = JSON.parse(row.value); if (value) return value; }
  catch { /* corrupt persistent state stays unavailable */ }
  stateError();
}

function write(db, key, value) {
  db.prepare("INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
}

function clearReview(db) {
  db.prepare("DELETE FROM meta WHERE key=?").run(reviewKey);
}

function validateState(state, projectId) {
  if (!state) return null;
  if (state.schemaVersion !== 1 || state.projectId !== projectId || !valid(uuidPattern, projectId)
    || !valid(namePattern, state.catalogId) || !pack(state.origin, state.catalogId) || state.origin.baseRevision !== null
    || !pack(state.head, state.catalogId) || !Number.isSafeInteger(state.returnCount) || state.returnCount < 0
    || (state.returnCount === 0 ? state.previous !== null || !samePack(state.origin, state.head)
      : !pack(state.previous, state.catalogId) || state.head.baseRevision !== state.previous.revision)
    || state.assignment !== null && (!valid(uuidPattern, state.assignment?.id) || !valid(uuidPattern, state.assignment.userId)
      || !valid(uuidPattern, state.assignment.deviceId) || state.assignment.baseRevision !== state.head.revision || !date(state.assignment.startedAt)
      || state.assignment.recoveryHash !== undefined && !valid(revisionPattern, state.assignment.recoveryHash))) stateError();
  return state;
}

function validateReceipt(value, id, state) {
  if (value?.schemaVersion !== 1 || value.projectId !== state.projectId || value.assignmentId !== id
    || !valid(uuidPattern, id) || !valid(uuidPattern, value.userId) || !valid(uuidPattern, value.deviceId)
    || !Number.isSafeInteger(value.ordinal) || value.ordinal < 1 || value.ordinal > state.returnCount
    || !pack(value.package, state.catalogId) || !valid(revisionPattern, value.package.baseRevision) || !date(value.returnedAt)
    || value.recoveryHash !== undefined && !valid(revisionPattern, value.recoveryHash)) stateError();
  return value;
}

function validateRecoveryReview(value, state) {
  if (value?.schemaVersion !== 1 || value.projectId !== state.projectId || !valid(uuidPattern, value.proposalId)
    || !valid(uuidPattern, value.assignmentId) || !valid(uuidPattern, value.ownerId) || !valid(uuidPattern, value.ownerDeviceId)
    || !valid(uuidPattern, value.proposerId) || !valid(uuidPattern, value.proposerDeviceId)
    || value.ownerDeviceId === value.proposerDeviceId
    || !Number.isSafeInteger(value.proposerVersion) || value.proposerVersion < 1 || !date(value.proposedAt)
    || !pack(value.package, state.catalogId)) stateError();
  return value;
}

function reviewMatches(review, state) {
  return review && state?.assignment?.id === review.assignmentId && state.assignment.userId === review.ownerId
    && state.assignment.deviceId === review.ownerDeviceId && samePack(state.head, review.package);
}

function validateRetirement(value, assignmentId, state) {
  const record = validateRecoveryReview(value, state);
  if (assignmentId !== record.assignmentId || !date(record.completedAt) || !valid(uuidPattern, record.approverId)
    || !valid(uuidPattern, record.approverDeviceId) || record.approverId === record.proposerId
    || record.approverDeviceId === record.ownerDeviceId || record.approverDeviceId === record.proposerDeviceId) stateError();
  return record;
}

function publicReturn({ recoveryHash, ...receipt }) {
  return { receipt };
}

function inspectLightroomHandoffState(db, projectId) {
  const state = validateState(saved(db, stateKey), projectId);
  const rows = db.prepare("SELECT key FROM meta WHERE key GLOB ?").all(receiptPrefix + "*");
  const retiredRows = db.prepare("SELECT key FROM meta WHERE key GLOB ?").all(retiredPrefix + "*");
  const review = saved(db, reviewKey);
  if (rows.length !== (state?.returnCount ?? 0)) stateError();
  if (!state) {
    if (retiredRows.length || review) stateError();
    return { catalogId: null, packages: new Map() };
  }
  const receipts = rows.map(({ key }) => validateReceipt(saved(db, key), key.slice(receiptPrefix.length), state))
    .sort((a, b) => a.ordinal - b.ordinal);
  const registeredDevice = db.prepare("SELECT revoked,expires_at FROM devices WHERE id=? AND user_id=?");
  let previous = null, head = state.origin;
  const packageNames = new Set([head.packageName]), revisions = new Set([head.revision]);
  const packages = new Map([[head.revision, head]]), returned = new Set();
  for (const [index, receipt] of receipts.entries()) {
    if (receipt.ordinal !== index + 1 || receipt.package.baseRevision !== head.revision
      || revisions.has(receipt.package.revision) || packageNames.has(receipt.package.packageName)
      || head.companion !== "absent" && receipt.package.companion === "absent"
      || !registeredDevice.get(receipt.deviceId, receipt.userId)) stateError();
    previous = head;
    head = receipt.package;
    revisions.add(head.revision);
    packageNames.add(head.packageName);
    packages.set(head.revision, head);
    returned.add(receipt.assignmentId);
  }
  if (!samePack(head, state.head) || previous && !samePack(previous, state.previous)
    || state.assignment && (!registeredDevice.get(state.assignment.deviceId, state.assignment.userId)
      || returned.has(state.assignment.id))) stateError();
  const reviewIds = new Set();
  for (const { key } of retiredRows) {
    const record = validateRetirement(saved(db, key), key.slice(retiredPrefix.length), state);
    if (returned.has(record.assignmentId) || state.assignment?.id === record.assignmentId || reviewIds.has(record.proposalId)
      || !samePack(packages.get(record.package.revision), record.package)
      || registeredDevice.get(record.ownerDeviceId, record.ownerId)?.revoked !== 1
      || !registeredDevice.get(record.proposerDeviceId, record.proposerId)
      || !registeredDevice.get(record.approverDeviceId, record.approverId)) stateError();
    reviewIds.add(record.proposalId);
  }
  if (review) {
    validateRecoveryReview(review, state);
    const owner = registeredDevice.get(review.ownerDeviceId, review.ownerId);
    if (!reviewMatches(review, state) || reviewIds.has(review.proposalId)
      || !owner || owner.revoked !== 1 && !(owner.expires_at <= Date.parse(review.proposedAt))
      || !registeredDevice.get(review.proposerDeviceId, review.proposerId)) stateError();
  }
  return { catalogId: state.catalogId, packages };
}

/** Part of the project's ordinary SQLite snapshot integrity check. */
export function assertLightroomHandoffState(db, projectId) {
  inspectLightroomHandoffState(db, projectId);
}

/** Gives a verified snapshot's confirmed packages in catalog lineage order. */
export function readLightroomArchiveRequirements(db, projectId) {
  const { catalogId, packages } = inspectLightroomHandoffState(db, projectId);
  return { catalogId, packages: Array.from(packages.values(), ({ catalogId, revision, baseRevision, packageName, bytes, companion }) => ({
    catalogId, revision, baseRevision, packageName, bytes, companion,
  })) };
}

const fields = {
  initialize: ["action", "catalogId", "revision", "packageName", "confirmed"],
  checkout: ["action", "assignmentId", "revision"],
  reconnect: ["action", "assignmentId", "revision", "recoveryProof", "confirmed"],
  "recover-return": ["action", "assignmentId", "revision", "packageName", "recoveryProof", "confirmed"],
  return: ["action", "assignmentId", "revision", "packageName", "confirmed"],
  "recovery-propose": ["action", "revision", "generation", "confirmed"],
  "recovery-approve": ["action", "proposalId", "revision", "confirmed"],
  "recovery-cancel": ["action", "proposalId", "revision", "confirmed"],
  "recovery-disposition": ["action", "assignmentId", "revision"],
};

function validateInput(input) {
  const { action, assignmentId, catalogId, revision, packageName, confirmed, recoveryHash, recoveryProof, proposalId, generation } = input ?? {};
  const withHash = action === "checkout" && Object.hasOwn(input, "recoveryHash");
  check(typeof action === "string" && Object.hasOwn(fields, action) && Object.keys(input).length === fields[action].length + Number(withHash)
    && fields[action].every(key => Object.hasOwn(input, key)) && valid(revisionPattern, revision)
    && (!fields[action].includes("catalogId") || valid(namePattern, catalogId))
    && (!fields[action].includes("assignmentId") || valid(uuidPattern, assignmentId))
    && (!fields[action].includes("proposalId") || valid(uuidPattern, proposalId))
    && (!fields[action].includes("generation") || valid(revisionPattern, generation))
    && (!fields[action].includes("packageName") || valid(namePattern, packageName))
    && (!fields[action].includes("confirmed") || confirmed === true)
    && (!fields[action].includes("recoveryProof") || valid(revisionPattern, recoveryProof)) && (!withHash || valid(revisionPattern, recoveryHash)),
  400, "lightroom_handoff_invalid_input", "Katalogfassung, Zuteilung und Bestätigung müssen eindeutig sein.");
  return { action, assignmentId, catalogId, revision, packageName, recoveryHash, recoveryProof, proposalId, generation };
}

function sameOwner(record, user) {
  return record.userId === user.id && record.deviceId === user.device_id;
}

function matchesProof(record, proof) {
  return record.recoveryHash !== undefined && timingSafeEqual(Buffer.from(record.recoveryHash, "hex"), createHash("sha256").update(proof).digest());
}

function recoveryGeneration(state) {
  return createHash("sha256").update(JSON.stringify(["fn-lightroom-recovery-generation-v1",
    state.assignment.id, state.assignment.deviceId, state.head.revision])).digest("hex");
}

export function createLightroomHandoff({ db, actor, transaction, audit, iso, now, packageDirectory }) {
  const root = path.resolve(packageDirectory);
  if (!path.isAbsolute(packageDirectory) || !fs.lstatSync(root).isDirectory() || path.relative(root, fs.realpathSync(root))) {
    throw new Error("Der Katalog-Übergabeordner muss ein vorhandener, eigener Verzeichnispfad sein.");
  }
  let transfer;
  let verifying = false;
  const projectId = () => db.prepare("SELECT value FROM meta WHERE key='project_id'").get()?.value;
  const load = () => validateState(saved(db, stateKey), projectId());
  const device = db.prepare("SELECT expires_at, revoked, created_at FROM devices WHERE id=? AND user_id=?");
  const activeAdmin = db.prepare(`SELECT 1 FROM users u JOIN devices d ON d.user_id=u.id
    WHERE u.id=? AND d.id=? AND u.role='admin' AND u.blocked=0 AND u.version=? AND d.revoked=0 AND d.expires_at>?`);
  function administrator(token) {
    const user = actor(token, ["admin"], { write: true });
    check(valid(uuidPattern, user.device_id), 403, "lightroom_handoff_device_required", "Für die Katalogübergabe ist eine gerätegebundene Admin-Anmeldung erforderlich.");
    return user;
  }
  function eligibleReplacement(record, user) {
    if (!record.recoveryHash || record.userId !== user.id || sameOwner(record, user)) return false;
    const prior = device.get(record.deviceId, user.id);
    const current = device.get(user.device_id, user.id);
    return prior?.revoked === 0 && Number.isSafeInteger(prior.expires_at) && prior.expires_at <= now()
      && current?.revoked === 0 && current.expires_at > now() && Date.parse(current.created_at) >= prior.expires_at;
  }
  function unavailableDevice(state) {
    const assignment = state?.assignment;
    if (!assignment) return null;
    const owner = device.get(assignment.deviceId, assignment.userId);
    if (owner?.revoked === 1) return "revoked";
    return owner?.revoked === 0 && Number.isSafeInteger(owner.expires_at) && owner.expires_at <= now() ? "expired" : null;
  }
  function currentReview(state) {
    const record = saved(db, reviewKey);
    if (!record) return null;
    const review = validateRecoveryReview(record, state);
    return reviewMatches(review, state) && activeAdmin.get(review.proposerId, review.proposerDeviceId, review.proposerVersion, now())
      ? review : null;
  }
  function result(state, user) {
    const assignment = state?.assignment;
    const ownDevice = assignment && sameOwner(assignment, user);
    const deviceStatus = unavailableDevice(state);
    const review = deviceStatus && currentReview(state);
    const recoveryReview = deviceStatus && { state: review ? "pending" : "available", deviceStatus, generation: recoveryGeneration(state),
      ...(review && { proposalId: review.proposalId, proposedAt: review.proposedAt, ownProposal: review.proposerId === user.id }) };
    return { schemaVersion: 1, recoverySupported: true, recoveryReviewSupported: true, projectId: projectId(), catalogId: state?.catalogId ?? null,
      head: state?.head ?? null, previous: state?.previous ?? null,
      assignment: assignment ? { startedAt: assignment.startedAt, baseRevision: assignment.baseRevision, ownDevice,
        ...(ownDevice ? { id: assignment.id } : eligibleReplacement(assignment, user) ? { canReconnect: true } : {}) } : null,
      ...(recoveryReview && { recoveryReview }) };
  }
  function checkCheckout(state, user, input) {
    check(state, 409, "lightroom_handoff_uninitialized", "Zuerst einen geprüften Katalogstand registrieren.");
    check(!saved(db, receiptPrefix + input.assignmentId), 409, "lightroom_handoff_closed", "Diese Zuteilung wurde bereits zurückgegeben.");
    check(!saved(db, retiredPrefix + input.assignmentId), 409, "lightroom_handoff_retired", "Diese Zuteilung wurde beim Wiederanlauf aufgehoben.");
    check(state.head.revision === input.revision, 409, "lightroom_handoff_head_changed", "Der gemeinsame Katalogstand wurde inzwischen geändert.");
    if (state.assignment) {
      check(state.assignment.id === input.assignmentId && sameOwner(state.assignment, user),
        409, "lightroom_handoff_in_use", "Der Katalog ist bereits einem PC zugeteilt.");
      check(state.assignment.recoveryHash === input.recoveryHash, 409, "lightroom_handoff_checkout_changed",
        "Die gespeicherte Zuteilung entspricht einem anderen Wiederherstellungsnachweis.");
    }
  }
  function reconnect(token, input) {
    return transaction(() => {
      const user = administrator(token), state = load(), assignment = state?.assignment;
      check(assignment?.id === input.assignmentId && assignment.userId === user.id && assignment.baseRevision === input.revision
        && matchesProof(assignment, input.recoveryProof),
      403, "lightroom_handoff_reconnect_denied", "Die gespeicherte Zuteilung kann mit dieser Anmeldung nicht wieder verbunden werden.");
      if (sameOwner(assignment, user)) return result(state, user);
      check(eligibleReplacement(assignment, user), 409, "lightroom_handoff_reconnect_unavailable",
        "Die bisherige Geräteanmeldung lässt sich nicht auf diese Anmeldung übertragen.");
      db.prepare("UPDATE devices SET revoked=1 WHERE id=?").run(assignment.deviceId);
      db.prepare("DELETE FROM sessions WHERE device_id=?").run(assignment.deviceId);
      assignment.deviceId = user.device_id;
      write(db, stateKey, state);
      clearReview(db);
      audit(user, "lightroom-catalog-reconnect", state.catalogId);
      return result(state, user);
    });
  }
  function recoverReturn(token, input) {
    return transaction(() => {
      const user = administrator(token), state = load();
      const record = state && saved(db, receiptPrefix + input.assignmentId);
      const receipt = record && validateReceipt(record, input.assignmentId, state);
      check(receipt?.userId === user.id && receipt.package.revision === input.revision && receipt.package.packageName === input.packageName
        && matchesProof(receipt, input.recoveryProof),
      403, "lightroom_handoff_return_recovery_denied", "Die Rückgabebestätigung passt nicht zur Anmeldung und zur ausgewählten Fassung.");
      check(sameOwner(receipt, user) || eligibleReplacement(receipt, user), 409, "lightroom_handoff_return_recovery_unavailable",
        "Diese Rückgabebestätigung ist mit der aktuellen Geräteanmeldung nicht verfügbar.");
      return publicReturn(receipt);
    }, { readOnly: true });
  }
  function returnContext(state, user, input) {
    check(state, 409, "lightroom_handoff_uninitialized", "Zuerst einen geprüften Katalogstand registrieren.");
    const prior = saved(db, receiptPrefix + input.assignmentId);
    if (prior) {
      const receipt = validateReceipt(prior, input.assignmentId, state);
      check(sameOwner(receipt, user) && receipt.package.revision === input.revision && receipt.package.packageName === input.packageName,
        409, "lightroom_handoff_receipt_changed", "Die gespeicherte Rückgabe entspricht einer anderen Anmeldung oder Fassung.");
      return { receipt };
    }
    check(!saved(db, retiredPrefix + input.assignmentId), 409, "lightroom_handoff_retired", "Diese Zuteilung wurde beim Wiederanlauf aufgehoben.");
    check(state.assignment?.id === input.assignmentId && sameOwner(state.assignment, user),
      409, "lightroom_handoff_not_holder", "Nur der PC mit der aktuellen Zuteilung kann die Fassung zurückgeben.");
    const reused = db.prepare(`SELECT 1 FROM meta WHERE key GLOB ?
      AND (json_extract(value,'$.package.packageName')=? OR json_extract(value,'$.package.revision')=?) LIMIT 1`)
      .get(receiptPrefix + "*", input.packageName, input.revision);
    check(!reused && input.packageName !== state.origin.packageName && input.revision !== state.origin.revision,
      409, "lightroom_handoff_package_reused", "Die Rückgabe benötigt eine neue Fassung in einem eigenen Übergabeordner.");
    return { assignment: state.assignment, catalogId: state.catalogId };
  }
  async function verifyPackage(input, catalogId, baseRevision) {
    check(!verifying, 503, "lightroom_handoff_verifying", "Ein Übergabepaket wird bereits geprüft. Bitte danach erneut versuchen.");
    verifying = true;
    try {
      let checked;
      try {
        if (!transfer) {
          // The snapshot checker reads the SQLite state without access to the catalog archive.
          const { createLightroomCatalogTransfer } = await import("../lightroom-catalog-transfer.mjs");
          transfer = createLightroomCatalogTransfer();
        }
        checked = { ...await transfer.verify({ packageRoot: path.join(root, input.packageName) }), packageName: input.packageName };
      }
      catch { fail(409, "lightroom_handoff_package_unavailable", "Der Projektdienst konnte die Dateien des Übergabepakets nicht verifizieren."); }
      check(pack(checked, catalogId) && checked.revision === input.revision && checked.baseRevision === baseRevision
        && checked.revision !== baseRevision, 409, "lightroom_handoff_package_changed", "Das Übergabepaket gehört nicht zum gebundenen Katalog oder Ausgangsstand.");
      return checked;
    } finally { verifying = false; }
  }
  function requireRecoveryHead(state, revision) {
    check(unavailableDevice(state), 409, "lightroom_handoff_recovery_ineligible",
      "Der Wiederanlauf ist für eine abgelaufene oder widerrufene Katalogzuteilung verfügbar.");
    check(state.head.revision === revision, 409, "lightroom_handoff_recovery_changed",
      "Der gemeinsame Katalogstand hat sich geändert. Bitte den Wiederanlauf neu prüfen.");
  }
  function exactRecoveryReview(state, input) {
    requireRecoveryHead(state, input.revision);
    const review = currentReview(state);
    check(review?.proposalId === input.proposalId, 409, "lightroom_handoff_recovery_changed",
      "Die angemeldeten Geräte oder der Vorschlag für den Wiederanlauf haben sich geändert.");
    return review;
  }
  function propose(token, input) {
    return transaction(() => {
      const user = administrator(token), state = load();
      requireRecoveryHead(state, input.revision);
      check(input.generation === recoveryGeneration(state), 409, "lightroom_handoff_recovery_changed",
        "Die ausgefallene Katalogzuteilung hat sich geändert. Bitte den Wiederanlauf neu prüfen.");
      const prior = currentReview(state);
      if (prior) {
        check(prior.proposerId === user.id && prior.proposerDeviceId === user.device_id, 409,
          "lightroom_handoff_recovery_pending", "Für diese Zuteilung liegt bereits ein Vorschlag vor.");
        return result(state, user);
      }
      const assignment = state.assignment;
      const review = { schemaVersion: 1, projectId: state.projectId, proposalId: randomUUID(), assignmentId: assignment.id,
        ownerId: assignment.userId, ownerDeviceId: assignment.deviceId, proposerId: user.id, proposerDeviceId: user.device_id,
        proposerVersion: user.version, proposedAt: iso(), package: state.head };
      validateRecoveryReview(review, state);
      write(db, reviewKey, review);
      audit(user, "lightroom-recovery-propose", review.proposalId);
      return result(state, user);
    });
  }
  function cancelRecovery(token, input) {
    return transaction(() => {
      const user = administrator(token), state = load(), review = exactRecoveryReview(state, input);
      check(review.proposerId === user.id, 403, "lightroom_handoff_recovery_not_proposer",
        "Das Admin-Konto, das den Vorschlag erstellt hat, kann ihn zurückziehen.");
      clearReview(db);
      audit(user, "lightroom-recovery-cancel", review.proposalId);
      return result(state, user);
    });
  }
  function requireSecondAdmin(user, review) {
    check(review.proposerId !== user.id, 403, "lightroom_handoff_recovery_second_admin",
      "Ein anderes Admin-Konto muss den Wiederanlauf bestätigen.");
  }
  async function approveRecovery(token, input) {
    const review = transaction(() => {
      const user = administrator(token), review = exactRecoveryReview(load(), input);
      requireSecondAdmin(user, review);
      return review;
    }, { readOnly: true });
    const verified = await verifyPackage(review.package, review.package.catalogId, review.package.baseRevision);
    return transaction(() => {
      const user = administrator(token), state = load(), fresh = exactRecoveryReview(state, input);
      requireSecondAdmin(user, fresh);
      check(samePack(fresh.package, verified), 409, "lightroom_handoff_recovery_changed",
        "Der geprüfte Archivstand entspricht nicht mehr dem Vorschlag.");
      check(!saved(db, retiredPrefix + fresh.assignmentId), 409, "lightroom_handoff_retired",
        "Diese Zuteilung wurde bereits beim Wiederanlauf aufgehoben.");
      const retired = { ...fresh, completedAt: iso(), approverId: user.id, approverDeviceId: user.device_id };
      validateRetirement(retired, fresh.assignmentId, state);
      db.prepare("UPDATE devices SET revoked=1 WHERE id=?").run(fresh.ownerDeviceId);
      db.prepare("DELETE FROM sessions WHERE device_id=?").run(fresh.ownerDeviceId);
      write(db, retiredPrefix + fresh.assignmentId, retired);
      write(db, stateKey, { ...state, assignment: null });
      clearReview(db);
      audit(user, "lightroom-recovery-approve", fresh.proposalId);
      return result({ ...state, assignment: null }, user);
    });
  }
  function recoveryDisposition(token, input) {
    return transaction(() => {
      const user = administrator(token), state = load();
      const record = state && saved(db, retiredPrefix + input.assignmentId);
      const retired = record && validateRetirement(record, input.assignmentId, state);
      check(retired?.ownerId === user.id && retired.ownerDeviceId !== user.device_id && retired.package.revision === input.revision,
        404, "lightroom_handoff_retirement_unknown", "Für diese Geräteanmeldung liegt zu diesem Arbeitsstand keine Wiederanlaufbestätigung vor.");
      return { retirement: { assignmentId: retired.assignmentId, revision: retired.package.revision, completedAt: retired.completedAt } };
    }, { readOnly: true });
  }
  return {
    status(token) {
      return transaction(() => result(load(), administrator(token)), { readOnly: true });
    },
    async act(token, raw) {
      const user = administrator(token);
      const input = validateInput(raw);
      if (input.action === "reconnect") return reconnect(token, input);
      if (input.action === "recover-return") return recoverReturn(token, input);
      if (input.action === "recovery-propose") return propose(token, input);
      if (input.action === "recovery-approve") return approveRecovery(token, input);
      if (input.action === "recovery-cancel") return cancelRecovery(token, input);
      if (input.action === "recovery-disposition") return recoveryDisposition(token, input);
      if (input.action === "checkout") {
        const existing = load();
        checkCheckout(existing, user, input);
        if (existing.assignment) return result(existing, user);
        const verified = await verifyPackage(existing.head, existing.catalogId, existing.head.baseRevision);
        return transaction(() => {
          const current = administrator(token), state = load();
          checkCheckout(state, current, input);
          if (state.assignment) return result(state, current);
          check(samePack(verified, state.head), 409, "lightroom_handoff_head_changed", "Der gemeinsame Katalogstand wurde inzwischen geändert.");
          state.assignment = { id: input.assignmentId, userId: current.id, deviceId: current.device_id,
            baseRevision: state.head.revision, startedAt: iso(), ...(input.recoveryHash && { recoveryHash: input.recoveryHash }) };
          write(db, stateKey, state);
          audit(current, "lightroom-catalog-checkout", state.catalogId);
          return result(state, current);
        });
      }
      if (input.action === "initialize") {
        const existing = load();
        if (existing) {
          check(existing.catalogId === input.catalogId && existing.origin.revision === input.revision && existing.origin.packageName === input.packageName,
            409, "lightroom_handoff_already_initialized", "Für das Projekt ist bereits ein gemeinsamer Lightroom-Katalog registriert.");
          return result(existing, user);
        }
        const verified = await verifyPackage(input, input.catalogId, null);
        return transaction(() => {
          const current = administrator(token), state = load();
          check(!state, 409, "lightroom_handoff_already_initialized", "Für das Projekt ist bereits ein gemeinsamer Lightroom-Katalog registriert.");
          const added = { schemaVersion: 1, projectId: projectId(), catalogId: input.catalogId, origin: verified, head: verified,
            previous: null, assignment: null, returnCount: 0 };
          write(db, stateKey, added);
          audit(current, "lightroom-catalog-initialize", added.catalogId);
          return result(added, current);
        });
      }
      const context = returnContext(load(), user, input);
      if (context.receipt) return publicReturn(context.receipt);
      const verified = await verifyPackage(input, context.catalogId, context.assignment.baseRevision);
      return transaction(() => {
        const current = administrator(token), state = load(), final = returnContext(state, current, input);
        if (final.receipt) return publicReturn(final.receipt);
        check(final.assignment.baseRevision === verified.baseRevision, 409, "lightroom_handoff_head_changed", "Der Ausgangsstand wurde inzwischen geändert.");
        check(state.head.companion === "absent" || verified.companion !== "absent", 409, "lightroom_handoff_companion_missing",
          "Der bisherige Lightroom-Begleitstand fehlt im Rückgabepaket.");
        const receipt = { schemaVersion: 1, projectId: state.projectId, assignmentId: input.assignmentId, userId: current.id,
          deviceId: current.device_id, ordinal: state.returnCount + 1, package: verified, returnedAt: iso(),
          ...(final.assignment.recoveryHash && { recoveryHash: final.assignment.recoveryHash }) };
        write(db, receiptPrefix + input.assignmentId, receipt);
        write(db, stateKey, { ...state, previous: state.head, head: verified, assignment: null, returnCount: receipt.ordinal });
        clearReview(db);
        audit(current, "lightroom-catalog-return", state.catalogId);
        return publicReturn(receipt);
      });
    },
  };
}
