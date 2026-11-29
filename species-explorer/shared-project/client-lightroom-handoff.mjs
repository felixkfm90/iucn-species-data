import { check } from "./errors.mjs";

export const lightroomHandoffPath = "lightroom-handoff";
const revisionPattern = /^[a-f0-9]{64}$/u;
const namePattern = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isDate = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) && Number.isFinite(Date.parse(value));

const fields = {
  initialize: ["action", "catalogId", "revision", "packageName", "confirmed"],
  checkout: ["action", "assignmentId", "revision"],
  reconnect: ["action", "assignmentId", "revision", "recoveryProof", "confirmed"],
  return: ["action", "assignmentId", "revision", "packageName", "confirmed"],
  "recover-return": ["action", "assignmentId", "revision", "packageName", "recoveryProof", "confirmed"],
  "recovery-propose": ["action", "revision", "generation", "confirmed"],
  "recovery-approve": ["action", "proposalId", "revision", "confirmed"],
  "recovery-cancel": ["action", "proposalId", "revision", "confirmed"],
  "recovery-disposition": ["action", "assignmentId", "revision"],
};
const recoveryReviewActions = ["recovery-propose", "recovery-approve", "recovery-cancel"];
const hasFields = (record, keys) => isRecord(record) && Object.keys(record).length === keys.length
  && keys.every(key => Object.hasOwn(record, key));

export function readLightroomHandoffRequest(payload) {
  const { binding, input } = payload ?? {};
  const bindingFields = ["projectId", "userId", "userVersion", "deviceBinding"];
  if (binding?.serverScope !== undefined) bindingFields.push("serverScope");
  check(hasFields(payload, ["binding", "input"]) && hasFields(binding, bindingFields)
    && matches(binding.projectId, uuidPattern) && matches(binding.userId, uuidPattern)
    && Number.isSafeInteger(binding.userVersion) && binding.userVersion > 0 && matches(binding.deviceBinding, revisionPattern)
    && (binding.serverScope === undefined || matches(binding.serverScope, revisionPattern)),
  400, "lightroom_handoff_invalid_binding", "Bitte die Lightroom-Übergabe für die aktuelle Anmeldung neu laden.");
  const action = input?.action;
  const required = typeof action === "string" && Object.hasOwn(fields, action) ? fields[action] : null;
  const recoveryHashPresent = action === "checkout" && Object.hasOwn(input, "recoveryHash");
  check(required && hasFields(input, recoveryHashPresent ? [...required, "recoveryHash"] : required)
    && matches(input.revision, revisionPattern)
    && (!required.includes("catalogId") || matches(input.catalogId, namePattern))
    && (!required.includes("assignmentId") || matches(input.assignmentId, uuidPattern))
    && (!required.includes("proposalId") || matches(input.proposalId, uuidPattern))
    && (!required.includes("generation") || matches(input.generation, revisionPattern))
    && (!required.includes("packageName") || matches(input.packageName, namePattern))
    && (!required.includes("recoveryProof") || matches(input.recoveryProof, revisionPattern))
    && (!recoveryHashPresent || matches(input.recoveryHash, revisionPattern))
    && (!required.includes("confirmed") || input.confirmed === true),
  400, "lightroom_handoff_invalid_input", "Katalogfassung, Zuteilung und Bestätigung müssen eindeutig sein.");
  return { binding: { ...binding }, input: { ...input } };
}

function confirmed(condition) {
  check(condition, 502, "lightroom_handoff_invalid_response", "Der Projektdienst hat die Lightroom-Übergabe nicht eindeutig bestätigt. Bitte den aktuellen Stand neu laden.");
}

function packageData(value, catalogId) {
  confirmed(value?.catalogId === catalogId && matches(value.revision, revisionPattern)
    && (value.baseRevision === null || matches(value.baseRevision, revisionPattern))
    && matches(value.packageName, namePattern) && Number.isSafeInteger(value.bytes) && value.bytes > 0
    && ["absent", "directory", "file"].includes(value.companion));
  const { revision, baseRevision, packageName, bytes, companion } = value;
  return { catalogId, revision, baseRevision, packageName, bytes, companion };
}

function recoveryReviewData(value, assignment, supported) {
  if (value === undefined) return undefined;
  confirmed(supported === true && assignment?.ownDevice === false && isRecord(value));
  const { state, deviceStatus, generation, proposalId, proposedAt, ownProposal } = value;
  confirmed(["expired", "revoked"].includes(deviceStatus) && matches(generation, revisionPattern));
  if (state === "available") {
    confirmed(proposalId === undefined && proposedAt === undefined && ownProposal === undefined);
    return { state, deviceStatus, generation };
  }
  confirmed(state === "pending" && matches(proposalId, uuidPattern) && isDate(proposedAt) && typeof ownProposal === "boolean");
  return { state, deviceStatus, generation, proposalId, proposedAt, ownProposal };
}

export function lightroomHandoffData(value, binding, request, deviceId) {
  if (request?.action === "recovery-disposition") {
    const data = value?.retirement;
    confirmed(data?.assignmentId === request.assignmentId && data.revision === request.revision && isDate(data.completedAt));
    const { assignmentId, revision, completedAt } = data;
    return { retirement: { assignmentId, revision, completedAt } };
  }
  if (["return", "recover-return"].includes(request?.action)) {
    const receipt = value?.receipt;
    confirmed(receipt?.schemaVersion === 1 && receipt.projectId === binding.projectId && receipt.assignmentId === request.assignmentId
      && receipt.userId === binding.userId && (request.action === "recover-return" ? matches(receipt.deviceId, uuidPattern) : receipt.deviceId === deviceId)
      && Number.isSafeInteger(receipt.ordinal) && receipt.ordinal > 0 && isDate(receipt.returnedAt)
      && matches(receipt.package?.catalogId, namePattern) && receipt.package.revision === request.revision && receipt.package.packageName === request.packageName
      && matches(receipt.package.baseRevision, revisionPattern));
    const { schemaVersion, projectId, assignmentId, ordinal, returnedAt } = receipt;
    return { receipt: { schemaVersion, projectId, assignmentId, ordinal, returnedAt, package: packageData(receipt.package, receipt.package.catalogId) } };
  }
  confirmed(value?.schemaVersion === 1 && value.projectId === binding.projectId);
  const { catalogId, schemaVersion, projectId, recoverySupported, recoveryReviewSupported } = value;
  confirmed((recoverySupported === undefined || typeof recoverySupported === "boolean")
    && (recoveryReviewSupported === undefined || typeof recoveryReviewSupported === "boolean"));
  const identity = { schemaVersion, projectId, ...(recoverySupported === true && { recoverySupported }),
    ...(recoveryReviewSupported === true && { recoveryReviewSupported }) };
  if (catalogId === null) {
    confirmed(!request && value.head === null && value.previous === null && value.assignment === null && value.recoveryReview === undefined);
    return { ...identity, catalogId, head: null, previous: null, assignment: null };
  }
  confirmed(matches(catalogId, namePattern) && (request?.action !== "initialize" || request.catalogId === catalogId));
  const head = packageData(value.head, catalogId);
  const previous = value.previous === null ? null : packageData(value.previous, catalogId);
  confirmed(head.baseRevision === (previous?.revision ?? null));
  let assignment = null;
  if (value.assignment !== null) {
    const { startedAt, baseRevision, ownDevice, id, canReconnect } = value.assignment ?? {};
    confirmed(isDate(startedAt) && baseRevision === head.revision && typeof ownDevice === "boolean"
      && (ownDevice ? matches(id, uuidPattern) && canReconnect !== true : id === undefined)
      && (canReconnect === undefined || typeof canReconnect === "boolean"));
    assignment = { startedAt, baseRevision, ownDevice, ...(ownDevice && { id }), ...(canReconnect === true && { canReconnect }) };
  }
  confirmed(!["checkout", "reconnect"].includes(request?.action)
    || assignment?.ownDevice === true && assignment.id === request.assignmentId && head.revision === request.revision);
  const recoveryReview = recoveryReviewData(value.recoveryReview, assignment, recoveryReviewSupported);
  if (recoveryReviewActions.includes(request?.action)) {
    confirmed(recoveryReviewSupported === true && head.revision === request.revision);
    if (request.action === "recovery-propose") {
      confirmed(recoveryReview?.state === "pending" && recoveryReview.ownProposal && recoveryReview.generation === request.generation);
    }
    if (request.action === "recovery-approve") confirmed(assignment === null);
    if (request.action === "recovery-cancel") confirmed(recoveryReview?.proposalId !== request.proposalId);
  }
  return { ...identity, catalogId, head, previous, assignment, ...(recoveryReview && { recoveryReview }) };
}
