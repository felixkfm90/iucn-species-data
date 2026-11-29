import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createLightroomCatalogTransfer } from "../lightroom-catalog-transfer.mjs";
import { atomicWriteJson } from "../taxonomy-storage.mjs";
import { check, fail, ProjectError } from "./errors.mjs";

const catalogId = "fn-katalog";
const revision = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const folderName = /^[a-z0-9][a-z0-9-]{0,62}$/;
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const absolute = value => typeof value === "string" && path.isAbsolute(value) && !value.includes("\0");
const samePath = (left, right) => path.relative(left, right) === "";
const within = (parent, child) => {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
};
const actions = {
  configure: ["archiveRoot", "workRoot"],
  register: ["catalogPath", "allowMissingCompanion", "confirmed"],
  take: ["expectedRevision", "confirmed"],
  resume: ["confirmed"],
  return: ["expectedRevision", "assignmentId", "confirmed"],
  reconnect: ["confirmed"],
  "recovery-propose": ["expectedRevision", "expectedGeneration", "confirmed"],
  "recovery-approve": ["expectedRevision", "proposalId", "confirmed"],
  "recovery-cancel": ["expectedRevision", "proposalId", "confirmed"],
  "recovery-check-local": ["confirmed"],
};
const reviewActions = ["recovery-propose", "recovery-approve", "recovery-cancel"];
const rejectedReturnPackages = new Set([
  "lightroom_handoff_package_unavailable", "lightroom_handoff_package_changed", "lightroom_handoff_companion_missing",
]);
const missing = error => error.code === "ENOENT";
const names = prefix => `${prefix}-${randomUUID()}`;

async function stat(filename) {
  try { return await fs.lstat(filename); }
  catch (error) { if (missing(error)) return null; throw error; }
}

async function realDirectory(filename, label) {
  const entry = await stat(filename);
  check(entry?.isDirectory() && samePath(filename, await fs.realpath(filename)), 409,
    "lightroom_workflow_directory_unavailable", `${label} muss vorhanden und ohne Ordnerverknüpfung erreichbar sein.`);
}

function validateBinding(value) {
  return value && matches(uuid, value.projectId) && matches(uuid, value.userId)
    && Number.isSafeInteger(value.userVersion) && value.userVersion > 0 && matches(revision, value.deviceBinding)
    && (value.serverScope === undefined || matches(revision, value.serverScope));
}

function identityMatches(a, b) {
  return a.projectId === b.projectId && a.userId === b.userId && a.deviceBinding === b.deviceBinding
    && a.userVersion === b.userVersion && a.serverScope === b.serverScope;
}

function validateInput(value) {
  const { action, binding, confirmed, expectedRevision, expectedGeneration, assignmentId, catalogPath, allowMissingCompanion, proposalId } = value ?? {};
  check(typeof action === "string" && Object.hasOwn(actions, action) && validateBinding(binding)
    && Object.keys(value).every(key => key === "binding" || key === "action" || actions[action].includes(key))
    && (action === "configure" || confirmed === true)
    && (action !== "register" || absolute(catalogPath) && /\.lrcat$/i.test(catalogPath)
      && (allowMissingCompanion === undefined || typeof allowMissingCompanion === "boolean"))
    && (!["take", "return", ...reviewActions].includes(action) || matches(revision, expectedRevision))
    && (action !== "recovery-propose" || matches(revision, expectedGeneration))
    && (!["recovery-approve", "recovery-cancel"].includes(action) || matches(uuid, proposalId))
    && (action !== "return" || matches(uuid, assignmentId)), 400, "lightroom_workflow_invalid_input",
  "Bitte den Lightroom-Stand neu laden und die gewünschte Aktion bestätigen.");
  return value;
}

const validDate = value => typeof value === "string" && Number.isFinite(Date.parse(value));
const catalogFilename = value => typeof value === "string" && !/[<>:"/\\|?*\x00-\x1f]/u.test(value) && /\.lrcat$/i.test(value);

function validRetiredCopy(value) {
  return matches(uuid, value?.assignmentId) && matches(revision, value.revision) && matches(revision, value.serverScope)
    && validDate(value.retiredAt) && absolute(value.workRoot) && absolute(value.archiveRoot)
    && (value.workName === null || matches(folderName, value.workName))
    && (value.catalogName === null || catalogFilename(value.catalogName))
    && (value.returnPackage === null || matches(folderName, value.returnPackage));
}

function validateRecord(record) {
  const { deviceBinding, serverScope, configuration, operation, returnedAt, retiredCopies } = record ?? {};
  const op = operation ?? {};
  const stage = matches(folderName, op.stage) && (op.stageRevision === null || matches(revision, op.stageRevision));
  const local = matches(uuid, op.assignmentId) && matches(revision, op.revision)
    && matches(folderName, op.catalogId) && matches(folderName, op.packageName)
    && (op.workName === null || matches(folderName, op.workName))
    && (op.recoveryScope === undefined || matches(revision, op.recoveryScope));
  check(matches(revision, deviceBinding) && absolute(configuration?.archiveRoot) && absolute(configuration?.workRoot)
    && !within(configuration.archiveRoot, configuration.workRoot) && !within(configuration.workRoot, configuration.archiveRoot)
    && (serverScope === undefined || matches(revision, serverScope))
    && (returnedAt === null || validDate(returnedAt))
    && (retiredCopies === undefined || Array.isArray(retiredCopies) && retiredCopies.every(validRetiredCopy))
    && (operation === null || (op.kind === "register" && stage && absolute(op.source) && typeof op.allowMissingCompanion === "boolean")
      || (op.kind === "checkout" && local && op.workName === null) || (op.kind === "restore" && local)
      || (op.kind === "working" && local && op.workName && catalogFilename(op.catalogName))
      || (op.kind === "return" && local && op.workName && catalogFilename(op.catalogName) && stage)),
  409, "lightroom_workflow_invalid_state", "Die gespeicherte Lightroom-Übergabe ist nicht eindeutig lesbar.");
  return record;
}

async function readJournal(filename) {
  let source = filename, entry = await stat(filename);
  if (!entry) {
    // The atomic writer can leave its exact backup during an interrupted Windows replacement.
    source = `${filename}.previous`;
    entry = await stat(source);
    if (!entry) return { schemaVersion: 1, records: {} };
  }
  check(entry.isFile() && entry.size <= 1024 * 1024, 409, "lightroom_workflow_invalid_state",
    "Die gespeicherte Lightroom-Übergabe ist nicht eindeutig lesbar.");
  let value;
  try { value = JSON.parse(await fs.readFile(source, "utf8")); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  check(value?.schemaVersion === 1 && value.records && typeof value.records === "object" && !Array.isArray(value.records),
    409, "lightroom_workflow_invalid_state", "Die gespeicherte Lightroom-Übergabe ist nicht eindeutig lesbar.");
  return value;
}

function keyOf(binding) { return `${binding.projectId}:${binding.userId}`; }
function recoveryKey(op) { return `fn-lightroom-assignment:${op.recoveryScope}:${op.assignmentId}`; }
function recordFor(journal, binding) {
  const value = journal.records[keyOf(binding)];
  return value === undefined ? null : validateRecord(value);
}

function ownAssignment(snapshot, op) {
  return snapshot.assignment?.ownDevice && snapshot.assignment.id === op.assignmentId
    && snapshot.assignment.baseRevision === op.revision && snapshot.head?.revision === op.revision;
}

function workDirectory(record, op) { return path.join(record.configuration.workRoot, op.workName, "catalog"); }

async function workingPath(record, op) {
  const directory = workDirectory(record, op);
  await realDirectory(directory, "Der zugeteilte Arbeitsordner");
  const filename = path.join(directory, op.catalogName);
  check((await stat(filename))?.isFile(), 409, "lightroom_workflow_missing_copy",
    "Die zugeteilte Arbeitskopie wurde an ihrem gespeicherten Ort nicht gefunden.");
  return filename;
}

function blocked() {
  return { phase: "blocked", message: "Die gemeinsame Zuteilung passt nicht zur lokalen Arbeitskopie. Der bisherige Stand bleibt erhalten." };
}

function mayCheckRetirement(snapshot, record) {
  const op = record?.operation;
  return snapshot.recoveryReviewSupported === true && op?.kind !== "register" && op?.assignmentId && snapshot.binding.serverScope
    && (record.serverScope ?? op.recoveryScope) === snapshot.binding.serverScope && !ownAssignment(snapshot, op);
}

async function preservedPath(copy) {
  if (!copy.workName) return null;
  const directory = path.join(copy.workRoot, copy.workName, "catalog");
  await realDirectory(directory, "Der frühere Arbeitsordner");
  const files = copy.catalogName ? [copy.catalogName] : (await fs.readdir(directory)).filter(catalogFilename);
  if (files.length !== 1) return null;
  const filename = path.join(directory, files[0]);
  return (await stat(filename))?.isFile() ? filename : null;
}

export function createExplorerLightroomWorkflow({ stateFile, readHandoff, applyHandoff, recoveryStore, defaultFolders,
  transfer = createLightroomCatalogTransfer() }) {
  if (!absolute(stateFile)) throw new Error("Absoluter lokaler Lightroom-Statuspfad erforderlich.");
  const filename = path.resolve(stateFile);
  let busy = false;
  let pendingDefaults = null;

  async function readProof(binding, op) {
    if (!op?.recoveryScope || op.recoveryScope !== binding.serverScope || !recoveryStore) return null;
    const proof = await recoveryStore.get(recoveryKey(op));
    check(proof === null || matches(revision, proof), 409, "lightroom_workflow_invalid_recovery_proof",
      "Der geschützte Nachweis dieser Lightroom-Zuteilung ist ungültig.");
    return proof;
  }

  function recoveryMode(snapshot, record) {
    const op = record?.operation;
    if (snapshot.recoverySupported !== true || !op?.recoveryScope || op.recoveryScope !== snapshot.binding.serverScope
      || record.deviceBinding === snapshot.binding.deviceBinding || !snapshot.head) return null;
    if (snapshot.head.revision === op.revision && (ownAssignment(snapshot, op) || snapshot.assignment?.canReconnect === true)) return "assignment";
    if (op.kind === "return" && op.stageRevision && snapshot.head.revision !== op.revision) return "receipt";
    return null;
  }

  async function getView() {
    const snapshot = await readHandoff();
    if (!snapshot.available) return { available: false, busy };
    check(validateBinding(snapshot.binding), 502, "lightroom_workflow_binding_missing", "Die Projektanmeldung konnte nicht zugeordnet werden.");
    const record = recordFor(await readJournal(filename), snapshot.binding), op = record?.operation;
    const linked = record?.deviceBinding === snapshot.binding.deviceBinding;
    const configuration = linked ? record.configuration : null;
    let local = { phase: "idle" };
    const recovery = recoveryMode(snapshot, record);
    if (recovery && await readProof(snapshot.binding, op)) {
      local = { phase: "reconnect-pending", canReconnect: true, ...(recovery === "receipt" && { pendingReturnRecovery: true }) };
    } else if ((!linked && op) || (snapshot.assignment?.ownDevice && !ownAssignment(snapshot, op ?? {}) && op?.kind !== "return")) local = blocked();
    else if (op?.kind === "working") {
      if (ownAssignment(snapshot, op)) {
        try { local = { phase: "working", catalogPath: await workingPath(record, op) }; }
        catch { local = { phase: "blocked", message: "Die zugeteilte lokale Arbeitskopie ist derzeit nicht erreichbar." }; }
      } else local = blocked();
    } else if (op?.kind === "register") local = { phase: "registration-pending" };
    else if (op?.kind === "checkout") local = { phase: "checkout-pending", superseded: snapshot.head?.revision !== op.revision };
    else if (op?.kind === "restore") local = ownAssignment(snapshot, op) ? { phase: "restore-pending" } : blocked();
    else if (op?.kind === "return") local = { phase: "return-pending" };
    else if (linked && record.returnedAt) local = { phase: "returned", returnedAt: record.returnedAt };
    if (mayCheckRetirement(snapshot, record)) local.canCheckRetired = true;
    const preserved = linked && record.retiredCopies?.findLast(copy => copy.serverScope === snapshot.binding.serverScope);
    if (preserved) {
      local.retiredAt = preserved.retiredAt;
      const filename = await preservedPath(preserved).catch(() => null);
      if (filename) local.preservedCatalogPath = filename;
    }
    return { ...snapshot, configuration, busy, local };
  }

  async function act(raw, { automatic = false } = {}) {
    const input = validateInput(raw);
    const snapshot = await readHandoff();
    check(snapshot.available && validateBinding(snapshot.binding) && identityMatches(snapshot.binding, input.binding),
      409, "lightroom_workflow_binding_changed", "Die Projektanmeldung hat sich geändert. Bitte den Lightroom-Stand neu laden.");
    const journal = await readJournal(filename);
    const key = keyOf(snapshot.binding);
    let record = recordFor(journal, snapshot.binding);
    function send(input) { return applyHandoff({ binding: snapshot.binding, input }); }
    async function save(next) {
      validateRecord(next);
      await atomicWriteJson(filename, { ...journal, records: { ...journal.records, [key]: next } }, { flush: true });
      record = next;
    }
    async function saveOperation(operation) { await save({ ...record, operation }); }
    async function finishReturn(receipt, operation) {
      check(receipt?.assignmentId === operation.assignmentId && receipt.package?.revision === operation.stageRevision
        && receipt.package.packageName === operation.stage && receipt.package.baseRevision === operation.revision
        && typeof receipt.returnedAt === "string" && Number.isFinite(Date.parse(receipt.returnedAt)), 502,
      "lightroom_workflow_return_unconfirmed", "Bitte die Bestätigung der Katalogrückgabe erneut abrufen.");
      await save({ ...record, deviceBinding: snapshot.binding.deviceBinding, operation: null, returnedAt: receipt.returnedAt });
      if (operation.recoveryScope === snapshot.binding.serverScope && operation.recoveryScope && recoveryStore) {
        await recoveryStore.delete(recoveryKey(operation)).catch(() => {});
      }
    }

    if (input.action === "reconnect") {
      const recovery = recoveryMode(snapshot, record);
      check(recovery, 409, "lightroom_workflow_reconnect_unavailable",
        "Für diese Arbeitskopie ist derzeit keine Wiederverbindung möglich.");
      const operation = record.operation;
      const proof = await readProof(snapshot.binding, operation);
      check(proof, 409, "lightroom_workflow_missing_recovery_proof",
        "Der geschützte Nachweis für diese Arbeitskopie fehlt auf diesem PC.");
      if (recovery === "receipt") {
        const recovered = await send({ action: "recover-return", assignmentId: operation.assignmentId, revision: operation.stageRevision,
          packageName: operation.stage, recoveryProof: proof, confirmed: true });
        check(recovered?.binding && identityMatches(recovered.binding, snapshot.binding), 409,
          "lightroom_workflow_binding_changed", "Die Projektanmeldung für die Rückgabebestätigung hat sich geändert.");
        await finishReturn(recovered.receipt, operation);
        return;
      }
      if (!ownAssignment(snapshot, operation)) {
        const reconnected = await send({ action: "reconnect", assignmentId: operation.assignmentId, revision: operation.revision,
          recoveryProof: proof, confirmed: true });
        check(reconnected?.binding && identityMatches(reconnected.binding, snapshot.binding) && ownAssignment(reconnected, operation), 409,
          "lightroom_workflow_reconnect_unconfirmed", "Die Wiederverbindung wurde nicht eindeutig bestätigt. Bitte den Stand neu laden.");
      }
      await save({ ...record, deviceBinding: snapshot.binding.deviceBinding });
      return;
    }

    if (reviewActions.includes(input.action)) {
      const review = snapshot.recoveryReview;
      const propose = input.action === "recovery-propose";
      const owned = review?.ownProposal === (input.action === "recovery-cancel");
      check(snapshot.recoveryReviewSupported && snapshot.head?.revision === input.expectedRevision
        && (propose ? review?.generation === input.expectedGeneration && (review.state === "available" || (review.state === "pending" && review.ownProposal))
          : review?.state === "pending" && review.proposalId === input.proposalId && owned), 409,
      "lightroom_workflow_recovery_changed", "Der Wiederanlauf oder seine Katalogfassung hat sich geändert. Bitte neu prüfen.");
      await send({ action: input.action, revision: input.expectedRevision, ...(propose ? { generation: input.expectedGeneration } : { proposalId: input.proposalId }), confirmed: true });
      return;
    }

    if (input.action === "recovery-check-local") {
      check(mayCheckRetirement(snapshot, record), 409, "lightroom_workflow_retirement_unavailable",
        "Für diese lokale Fassung kann keine frühere Aufhebung geprüft werden.");
      const { operation, configuration } = record;
      const result = await send({ action: "recovery-disposition", assignmentId: operation.assignmentId, revision: operation.revision });
      const marker = result?.retirement;
      check(result?.binding && identityMatches(result.binding, snapshot.binding) && marker?.assignmentId === operation.assignmentId
        && marker.revision === operation.revision && validDate(marker.completedAt), 409,
      "lightroom_workflow_retirement_unconfirmed", "Der Projektdienst hat die Aufhebung dieser früheren Zuteilung nicht bestätigt.");
      const retired = { assignmentId: marker.assignmentId, revision: marker.revision, retiredAt: marker.completedAt,
        serverScope: snapshot.binding.serverScope, workRoot: configuration.workRoot, archiveRoot: configuration.archiveRoot,
        workName: operation.workName ?? null, catalogName: operation.catalogName ?? null, returnPackage: operation.stage ?? null };
      await save({ ...record, deviceBinding: snapshot.binding.deviceBinding, serverScope: snapshot.binding.serverScope, operation: null,
        returnedAt: null, retiredCopies: [...(record.retiredCopies ?? []), retired] });
      if (operation.recoveryScope === snapshot.binding.serverScope && recoveryStore) {
        await recoveryStore.delete(recoveryKey(operation)).catch(() => {});
      }
      return;
    }

    if (input.action === "configure") {
      check((!automatic || !record) && !record?.operation && !snapshot.assignment?.ownDevice, 409, "lightroom_workflow_active",
        "Die Ordner können nach Abschluss der laufenden Katalogübergabe geändert werden.");
      check(absolute(input.archiveRoot) && absolute(input.workRoot), 400, "lightroom_workflow_directory_unavailable",
        "Bitte die beiden vorhandenen Ordner am PC auswählen.");
      const archiveRoot = path.resolve(input.archiveRoot), workRoot = path.resolve(input.workRoot);
      check(!within(archiveRoot, workRoot) && !within(workRoot, archiveRoot), 400, "lightroom_workflow_overlapping_folders",
        "Das Katalogarchiv und der lokale Arbeitsordner müssen getrennt liegen.");
      await realDirectory(archiveRoot, "Der Archivordner");
      if (automatic) {
        await realDirectory(path.dirname(workRoot), "Das lokale Explorer-Profil");
        await fs.mkdir(workRoot).catch(error => { if (error.code !== "EEXIST") throw error; });
      }
      await transfer.validateLocalDestination({ directory: workRoot });
      await save({ ...record, deviceBinding: snapshot.binding.deviceBinding, serverScope: snapshot.binding.serverScope,
        configuration: { archiveRoot, workRoot }, operation: null,
        returnedAt: record?.deviceBinding === snapshot.binding.deviceBinding ? record.returnedAt : null });
      return;
    }

    check(record?.deviceBinding === snapshot.binding.deviceBinding, 409, "lightroom_workflow_not_configured",
      "Für diese Projektanmeldung müssen zuerst die Lightroom-Ordner eingerichtet werden.");
    const { archiveRoot, workRoot } = record.configuration;
    let op = record.operation;
    let checkoutValidated = false;

    async function verifyCheckoutSource(checkout) {
      await realDirectory(archiveRoot, "Der Archivordner");
      const pkg = await transfer.inspectPackage({ packageRoot: path.join(archiveRoot, checkout.packageName) });
      check(pkg.catalogId === checkout.catalogId && pkg.revision === checkout.revision, 409, "lightroom_workflow_archive_changed",
        "Das Archiv enthält eine andere Katalogfassung als der Projektdienst.");
      await transfer.validateLocalDestination({ directory: workRoot, requireClosed: true, minimumBytes: pkg.bytes });
    }

    if (input.action === "register") {
      check(!op && !snapshot.head, 409, "lightroom_workflow_registration_changed",
        "Für dieses Projekt gibt es bereits einen Katalog oder eine laufende Registrierung.");
      const source = path.resolve(input.catalogPath);
      check(!within(archiveRoot, source), 400, "lightroom_workflow_archive_source",
        "Bitte die ursprüngliche, lokale Katalogdatei auswählen.");
      await realDirectory(archiveRoot, "Der Archivordner");
      const inspected = await transfer.inspectSource({ catalogPath: source });
      check(!inspected.baseRevision, 409, "lightroom_workflow_known_copy", "Eine frühere Arbeitskopie kann keine Erstfassung werden.");
      check(inspected.companion !== "absent" || input.allowMissingCompanion === true, 409, "lightroom_workflow_companion_required",
        "Die .lrcat-data-Begleitdatei fehlt. Bitte prüfe den Katalogordner oder bestätige den älteren Katalog ohne Begleitdatei.");
      op = { kind: "register", stage: names("erstfassung"), stageRevision: null, source,
        allowMissingCompanion: input.allowMissingCompanion === true };
      await saveOperation(op);
    }

    if (input.action === "take") {
      check(snapshot.head?.revision === input.expectedRevision && !snapshot.assignment, 409, "lightroom_workflow_checkout_changed",
        "Der Katalogstand oder seine Zuteilung hat sich geändert. Bitte den aktuellen Stand prüfen.");
      check(!op || op.kind === "checkout" && op.revision !== snapshot.head.revision, 409, "lightroom_workflow_active",
        "Für den Katalog ist bereits ein lokaler Vorgang gespeichert. Bitte diesen zuerst fortsetzen.");
      const superseded = op;
      op = { kind: "checkout", assignmentId: randomUUID(), revision: snapshot.head.revision, catalogId: snapshot.catalogId,
        packageName: snapshot.head.packageName, workName: null };
      await verifyCheckoutSource(op);
      checkoutValidated = true;
      if (snapshot.recoverySupported === true && snapshot.binding.serverScope && recoveryStore) {
        op.recoveryScope = snapshot.binding.serverScope;
        await recoveryStore.set(recoveryKey(op), randomBytes(32).toString("hex"));
      }
      await saveOperation(op);
      if (superseded?.recoveryScope && superseded.recoveryScope === snapshot.binding.serverScope && recoveryStore) {
        await recoveryStore.delete(recoveryKey(superseded)).catch(() => {});
      }
    }

    if (input.action === "return") {
      check(op?.kind === "working" && ownAssignment(snapshot, op) && input.assignmentId === op.assignmentId
        && input.expectedRevision === op.revision, 409, "lightroom_workflow_assignment_changed",
      "Die Zuteilung hat sich geändert. Bitte den gespeicherten Arbeitsstand erneut prüfen.");
      const local = await workingPath(record, op);
      const inspected = await transfer.inspectSource({ catalogPath: local });
      check(inspected.catalogId === op.catalogId && inspected.baseRevision === op.revision, 409,
        "lightroom_workflow_wrong_copy", "Die lokale Arbeitskopie gehört zu einer anderen Katalogfassung.");
      op = { ...op, kind: "return", stage: names("rueckgabe"), stageRevision: null };
      await saveOperation(op);
    }

    check(op && op.kind !== "working", 409, "lightroom_workflow_nothing_to_resume", "Es gibt keine unterbrochene Katalogübergabe.");

    if (op.kind === "checkout") {
      if (!ownAssignment(snapshot, op)) {
        check(!snapshot.assignment && snapshot.head?.revision === op.revision, 409, "lightroom_workflow_checkout_changed",
          "Der Katalog ist belegt oder der Stand hat sich geändert. Bitte den aktuellen Stand prüfen.");
        if (!checkoutValidated) await verifyCheckoutSource(op);
        const proof = await readProof(snapshot.binding, op);
        check(!op.recoveryScope || proof && snapshot.recoverySupported === true, 409,
          "lightroom_workflow_missing_recovery_proof", "Der geschützte Nachweis für die geplante Zuteilung ist gerade nicht verfügbar.");
        const recoveryHash = proof && createHash("sha256").update(proof).digest("hex");
        await send({ action: "checkout", assignmentId: op.assignmentId, revision: op.revision, ...(recoveryHash && { recoveryHash }) });
      }
      op = { ...op, kind: "restore" };
      await saveOperation(op);
    }

    if (op.kind === "restore") {
      const current = await readHandoff();
      check(current.available && identityMatches(current.binding, snapshot.binding) && ownAssignment(current, op), 409,
        "lightroom_workflow_assignment_changed", "Die Wiederherstellung benötigt die passende Zuteilung dieses PCs.");
      await transfer.validateLocalDestination({ directory: workRoot, requireClosed: true });
      let catalogPath;
      if (op.workName && await stat(workDirectory(record, op))) {
        const directory = workDirectory(record, op);
        await realDirectory(directory, "Der zugeteilte Arbeitsordner");
        const names = (await fs.readdir(directory)).filter(name => /\.lrcat$/i.test(name));
        check(names.length === 1, 409, "lightroom_workflow_wrong_copy", "Der wiederhergestellte Ordner enthält keinen eindeutigen Katalog.");
        catalogPath = path.join(directory, names[0]);
        const source = await transfer.inspectSource({ catalogPath });
        check(source.catalogId === op.catalogId && source.baseRevision === op.revision, 409,
          "lightroom_workflow_wrong_copy", "Der wiederhergestellte Katalog gehört zu einer anderen Katalogfassung.");
      } else {
        await realDirectory(archiveRoot, "Der Archivordner");
        op = { ...op, workName: names("arbeit") };
        await saveOperation(op);
        ({ catalogPath } = await transfer.restore({ packageRoot: path.join(archiveRoot, op.packageName),
          destination: path.join(workRoot, op.workName), expectedRevision: op.revision }));
      }
      await saveOperation({ ...op, kind: "working", catalogName: path.basename(catalogPath) });
      return;
    }

    // Journal the exact package before submitting. A later retry asks for that same receipt.
    if (!op.stageRevision) {
      const initial = op.kind === "register";
      if (initial && snapshot.head) await saveOperation(null);
      check(initial ? !snapshot.head : ownAssignment(snapshot, op), 409, "lightroom_workflow_stage_changed",
        "Die gemeinsame Fassung hat sich geändert. Der lokale Vorgang bleibt erhalten.");
      await realDirectory(archiveRoot, "Der Archivordner");
      let target = path.join(archiveRoot, op.stage);
      const committed = await stat(path.join(target, "catalog"));
      if (!committed && await stat(target)) {
        op = { ...op, stage: names(initial ? "erstfassung" : "rueckgabe") };
        await saveOperation(op);
        target = path.join(archiveRoot, op.stage);
      }
      const selectedCatalogId = initial ? catalogId : op.catalogId;
      const baseRevision = initial ? null : op.revision;
      const prepared = committed ? await transfer.verify({ packageRoot: target }) : await transfer.prepare({
        catalogPath: initial ? op.source : await workingPath(record, op), packageRoot: target, catalogId: selectedCatalogId,
        baseRevision, allowMissingCompanion: initial && op.allowMissingCompanion,
      });
      check(prepared.catalogId === selectedCatalogId && prepared.baseRevision === baseRevision, 409, "lightroom_workflow_archive_changed",
        "Die vorbereitete Datei gehört zu einer anderen Katalogfassung.");
      op = { ...op, stageRevision: prepared.revision };
      await saveOperation(op);
    }
    if (op.kind === "register") {
      try { await send({ action: "initialize", catalogId, revision: op.stageRevision, packageName: op.stage, confirmed: true }); }
      catch (error) {
        if (["lightroom_handoff_already_initialized", "lightroom_handoff_package_unavailable"].includes(error.code)) await saveOperation(null);
        if (error.code === "lightroom_handoff_package_unavailable") fail(409, "lightroom_workflow_registration_archive_unavailable",
          "Der Projektdienst konnte die Erstfassung im Archiv nicht lesen. Prüfe den gewählten Übergabeordner. Die vorbereitete Kopie bleibt erhalten.");
        throw error;
      }
      await saveOperation(null);
    } else {
      let receipt;
      try {
        ({ receipt } = await send({ action: "return", assignmentId: op.assignmentId, revision: op.stageRevision,
          packageName: op.stage, confirmed: true }));
      } catch (error) {
        if (rejectedReturnPackages.has(error.code)) {
          const current = await readHandoff().catch(() => null);
          if (current?.available && validateBinding(current.binding) && identityMatches(current.binding, snapshot.binding) && ownAssignment(current, op)) {
            const { stage, stageRevision, ...working } = op;
            await saveOperation({ ...working, kind: "working" });
            fail(409, "lightroom_workflow_return_package_rejected",
              "Die Rückgabekopie wurde abgelehnt. Die Zuteilung bleibt bei diesem PC. Prüfe das Archiv und starte die Rückgabe erneut.");
          }
        }
        throw error;
      }
      await finishReturn(receipt, op);
    }
  }

  async function safe(operation) {
    try { return await operation(); }
    catch (error) {
      if (error instanceof ProjectError) throw error;
      if (!error.code && typeof error.message === "string"
        && /^(?:Absolut|Bitte|Das |Der |Die |Dateien |Eine? |Katalogkennung |Lightroom Classic |Zu wenig freier Speicher)/u.test(error.message)) {
        fail(409, "lightroom_workflow_copy_failed", error.message);
      }
      fail(409, "lightroom_workflow_copy_failed", "Die Katalogdateien oder der gespeicherte Vorgang konnten nicht bearbeitet werden.");
    }
  }

  async function prepareDefaults(view) {
    let failed = false;
    busy = true;
    try {
      if (recordFor(await readJournal(filename), view.binding)) return view;
      const folders = await defaultFolders(view.binding);
      if (!folders) return view;
      await safe(() => act({ action: "configure", binding: view.binding, ...folders }, { automatic: true }));
    } catch {
      failed = true;
    } finally { busy = false; }
    const current = await safe(getView);
    return failed && current.available && identityMatches(current.binding, view.binding) ? {
      ...current, configurationHint: "Die voreingestellten Lightroom-Ordner sind derzeit nicht erreichbar. Prüfe die NAS-Verbindung und lade den Stand neu oder wähle die Ordner hier.",
    } : current;
  }

  async function read() {
    if (pendingDefaults) return pendingDefaults;
    const view = await safe(getView);
    if (pendingDefaults) return pendingDefaults;
    if (!defaultFolders || !view.available || busy || view.configuration || view.local.phase !== "idle" || view.assignment?.ownDevice) return view;
    pendingDefaults = prepareDefaults(view);
    try { return await pendingDefaults; }
    finally { pendingDefaults = null; }
  }

  return {
    read,
    async apply(payload) {
      check(!busy, 409, "lightroom_workflow_busy", "Ein Lightroom-Vorgang läuft bereits auf diesem PC.");
      busy = true;
      try { await safe(() => act(payload)); }
      finally { busy = false; }
      return safe(getView);
    },
  };
}
