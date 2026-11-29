import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createLightroomCatalogTransfer } from "../lightroom-catalog-transfer.mjs";
import { ProjectError } from "./errors.mjs";
import { createExplorerLightroomWorkflow } from "./explorer-lightroom-workflow.mjs";
import { fixture } from "./test-fixtures.mjs";

const rejected = code => error => error instanceof ProjectError && error.code === code;

test("Voreingestellte Lightroom-Ordner werden automatisch eingerichtet und spätere Auswahlen bleiben erhalten", async t => {
  const f = await setup(t), archiveRoot = f.archiveRoot;
  const workRoot = path.join(f.temp.root, "automatic-work");
  const chosenRoot = path.join(f.temp.root, "manual-work");
  const stateFile = path.join(f.temp.root, "automatic-handoff.json");
  const { binding } = await (await f.explorer(f.a, "desktop")).workflow.read();
  const readHandoff = () => ({ available: true, binding, ...f.store.lightroomHandoff.status(f.a.token) });
  const workflow = createExplorerLightroomWorkflow({ stateFile, readHandoff, transfer: f.transfer,
    defaultFolders: async () => ({ archiveRoot: path.join(archiveRoot, "not-yet-mounted"), workRoot }) });
  const offline = await workflow.read();
  assert.equal(offline.configuration, null);
  assert.match(offline.configurationHint, /NAS-Verbindung/);
  await assert.rejects(fs.stat(workRoot), { code: "ENOENT" });
  const online = createExplorerLightroomWorkflow({ stateFile, readHandoff, transfer: f.transfer,
    defaultFolders: async () => ({ archiveRoot, workRoot }) });
  assert.deepEqual((await online.read()).configuration, { archiveRoot, workRoot });
  assert.equal((await fs.stat(workRoot)).isDirectory(), true);
  assert.equal((await online.read()).head, null);
  await fs.mkdir(chosenRoot);
  await online.apply({ action: "configure", binding, archiveRoot, workRoot: chosenRoot });
  assert.deepEqual((await online.read()).configuration, { archiveRoot, workRoot: chosenRoot });
});

async function setup(t) {
  const temp = fixture();
  t.after(() => temp.cleanup());
  const archiveRoot = path.join(temp.root, "archive");
  const original = path.join(temp.root, "FN.lrcat");
  await fs.mkdir(archiveRoot);
  await fs.writeFile(original, "Originalstand");
  await fs.writeFile(path.join(temp.root, "FN.lrcat-data"), "Begleitstand");
  const { store } = await temp.initialized({ lightroomCatalogRoot: archiveRoot });
  const device = async account => store.login({ username: `fixture-admin-${account}`, password: temp.password,
    deviceLabel: account, deviceRenewal: "desktop" });
  const [a, b] = await Promise.all([device("a"), device("b")]);
  let local = true, lightroomOpen = false, freeBytes = 10000;
  const transfer = createLightroomCatalogTransfer({ inspectDevice: async () => ({ local, lightroomOpen }), available: async () => freeBytes });

  async function explorer(session, key, injected = {}) {
    const workRoot = path.join(temp.root, `work-${key}`);
    await fs.mkdir(workRoot, { recursive: true });
    const stateFile = path.join(temp.root, `${key}.json`);
    const binding = { projectId: session.projectId, userId: session.user.id, userVersion: session.user.version,
      serverScope: createHash("sha256").update(`fixture:${session.projectId}:${session.user.id}`).digest("hex"),
      deviceBinding: createHash("sha256").update(session.device.id).digest("hex") };
    const build = (options = {}) => createExplorerLightroomWorkflow({ stateFile,
      async readHandoff() { return { available: true, binding, ...store.lightroomHandoff.status(session.token) }; },
      async applyHandoff(command) {
        assert.deepEqual(command.binding, binding);
        return { binding, ...await store.lightroomHandoff.act(session.token, command.input) };
      }, transfer, ...injected, ...options });
    const workflow = build(), request = (action, fields) => ({ binding, action, confirmed: true, ...fields });
    return { workflow, build, request, binding, workRoot, stateFile, async configure() {
      return workflow.apply({ binding, action: "configure", archiveRoot, workRoot });
    } };
  }

  return { a, b, temp, archiveRoot, original, store, device, explorer, transfer,
    setDeviceState(value) { ({ local, lightroomOpen } = value); }, setAvailable(value) { freeBytes = value; } };
}

test("Windows-Übergabe registriert, übernimmt und wechselt nach einer bestätigten Rückgabe den PC", async t => {
  const f = await setup(t);
  const [a, b] = await Promise.all([f.explorer(f.a, "a"), f.explorer(f.b, "b")]);
  f.setDeviceState({ local: true, lightroomOpen: true });
  await a.configure();
  await b.configure();
  await assert.rejects(a.workflow.apply(a.request("register", { catalogPath: f.original })), /Lightroom Classic bitte normal schließen/);
  assert.equal((await a.workflow.read()).local.phase, "idle");
  f.setDeviceState({ local: true, lightroomOpen: false });
  const wrongArchive = path.join(f.temp.root, "wrong-archive");
  await fs.mkdir(wrongArchive);
  await a.workflow.apply({ binding: a.binding, action: "configure", archiveRoot: wrongArchive, workRoot: a.workRoot });
  await assert.rejects(a.workflow.apply(a.request("register", { catalogPath: f.original })),
    rejected("lightroom_workflow_registration_archive_unavailable"));
  assert.equal((await a.workflow.read()).local.phase, "idle");
  assert.equal((await fs.readdir(wrongArchive)).length, 1);
  await a.configure();
  const registered = await a.workflow.apply(a.request("register", { catalogPath: f.original }));
  assert.equal(registered.catalogId, "fn-katalog");
  assert.equal(registered.local.phase, "idle");
  await assert.rejects(a.workflow.apply(a.request("take", { expectedRevision: "0".repeat(64) })), rejected("lightroom_workflow_checkout_changed"));
  f.setDeviceState({ local: true, lightroomOpen: true });
  await assert.rejects(a.workflow.apply(a.request("take", { expectedRevision: registered.head.revision })), /Lightroom Classic bitte normal schließen/);
  assert.equal((await a.workflow.read()).local.phase, "idle");
  assert.equal((await b.workflow.read()).assignment, null);
  f.setDeviceState({ local: true, lightroomOpen: false });
  await a.workflow.apply({ binding: a.binding, action: "configure", archiveRoot: wrongArchive, workRoot: a.workRoot });
  await assert.rejects(a.workflow.apply(a.request("take", { expectedRevision: registered.head.revision })), rejected("lightroom_workflow_copy_failed"));
  assert.equal((await a.workflow.read()).local.phase, "idle");
  await a.configure();
  f.setAvailable(1);
  await assert.rejects(a.workflow.apply(a.request("take", { expectedRevision: registered.head.revision })), /Zu wenig freier Speicher/);
  assert.equal((await a.workflow.read()).local.phase, "idle");
  assert.equal((await b.workflow.read()).assignment, null);
  f.setAvailable(10000);
  const working = await a.workflow.apply(a.request("take", { expectedRevision: registered.head.revision }));
  assert.equal(working.local.phase, "working");
  assert.equal(working.assignment.ownDevice, true);
  assert.equal((await b.workflow.read()).assignment.ownDevice, false);
  assert.equal(await fs.readFile(working.local.catalogPath, "utf8"), "Originalstand");
  await fs.writeFile(working.local.catalogPath, "Bearbeitung PC A");
  const restarted = a.build();
  assert.equal((await restarted.read()).local.catalogPath, working.local.catalogPath);
  const credentials = { expectedRevision: working.head.revision, assignmentId: working.assignment.id };
  await assert.rejects(restarted.apply(a.request("return", { ...credentials, assignmentId: "00000000-0000-0000-0000-000000000000" })),
    rejected("lightroom_workflow_assignment_changed"));
  await assert.rejects(restarted.apply(a.request("return", { ...credentials, catalogPath: f.original })),
    rejected("lightroom_workflow_invalid_input"));
  const returned = await restarted.apply(a.request("return", credentials));
  assert.equal(returned.local.phase, "returned");
  assert.ok(returned.local.returnedAt);
  assert.equal(returned.head.baseRevision, registered.head.revision);
  assert.equal(returned.assignment, null);
  assert.equal(Object.hasOwn(returned.local, "catalogPath"), false);
  const assembled = await b.workflow.apply(b.request("take", { expectedRevision: returned.head.revision }));
  assert.equal(assembled.local.phase, "working");
  assert.equal(await fs.readFile(assembled.local.catalogPath, "utf8"), "Bearbeitung PC A");
  assert.equal(await fs.readFile(working.local.catalogPath, "utf8"), "Bearbeitung PC A");
  assert.equal(await fs.readFile(f.original, "utf8"), "Originalstand");
});

test("Abbrüche und fehlende Antworten nutzen nur die zugeteilte Kopie und das exakt vorbereitete Paket", async t => {
  const f = await setup(t);
  const [a, b] = await Promise.all([f.explorer(f.a, "a"), f.explorer(f.b, "b")]);
  await Promise.all([a.configure(), b.configure()]);
  const requests = [];
  const disconnected = () => new ProjectError(503, "offline", "Antwort unterbrochen");
  let interrupt = "initialize";
  const remote = async ({ input }) => {
    requests.push(input);
    const result = await f.store.lightroomHandoff.act(f.a.token, input);
    if (input.action === interrupt) { interrupt = null; throw disconnected(); }
    return result;
  };
  const registered = a.build({ applyHandoff: remote });
  await assert.rejects(registered.apply(a.request("register", { catalogPath: f.original })), rejected("offline"));
  assert.equal((await registered.read()).local.phase, "registration-pending");
  const first = await registered.apply(a.request("resume"));
  assert.deepEqual(requests[0], requests[1]);
  interrupt = "checkout";
  await assert.rejects(registered.apply(a.request("take", { expectedRevision: first.head.revision })), rejected("offline"));
  assert.equal((await registered.read()).local.phase, "checkout-pending");
  assert.equal((await b.workflow.read()).assignment.baseRevision, first.head.revision);

  let incompleteTarget, completeTarget, retrying = false;
  const partial = a.build({ applyHandoff: remote, transfer: { ...f.transfer, async restore(input) {
    if (!retrying) {
      incompleteTarget = input.destination;
      await fs.mkdir(incompleteTarget);
      await fs.mkdir(path.join(incompleteTarget, ".pending"));
      throw disconnected();
    }
    completeTarget = input.destination;
    await f.transfer.restore(input);
    throw disconnected();
  } } });
  await assert.rejects(partial.apply(a.request("resume")), rejected("offline"));
  assert.equal((await partial.read()).local.phase, "restore-pending");
  retrying = true;
  await assert.rejects(partial.apply(a.request("resume")), rejected("offline"));
  const restored = await registered.apply(a.request("resume"));
  assert.equal(restored.local.phase, "working");
  assert.equal(path.dirname(path.dirname(restored.local.catalogPath)), completeTarget);
  assert.notEqual(incompleteTarget, completeTarget);
  assert.ok((await fs.lstat(path.join(incompleteTarget, ".pending"))).isDirectory());
  assert.equal((await fs.readdir(a.workRoot)).length, 2);
  assert.equal(requests.filter(input => input.action === "checkout").length, 1);

  const replacement = await f.explorer(await f.device("a"), "a");
  const blocked = await replacement.workflow.read();
  assert.equal(blocked.local.phase, "blocked");
  assert.equal(blocked.configuration, null);
  assert.equal(Object.hasOwn(blocked.local, "catalogPath"), false);
  await assert.rejects(replacement.workflow.apply(a.request("resume")), rejected("lightroom_workflow_binding_changed"));

  await fs.writeFile(restored.local.catalogPath, "Erster Rückgabestand");
  interrupt = "return";
  await assert.rejects(registered.apply(a.request("return", { expectedRevision: restored.head.revision,
    assignmentId: restored.assignment.id })), rejected("offline"));
  const server = await b.workflow.read();
  assert.equal(server.assignment, null);
  const next = await b.workflow.apply(b.request("take", { expectedRevision: server.head.revision }));
  assert.equal(next.assignment.ownDevice, true);
  await fs.writeFile(restored.local.catalogPath, "Spätere lokale Änderung bleibt erhalten");
  const archiveFiles = await fs.readdir(f.archiveRoot);
  await fs.rename(a.stateFile, `${a.stateFile}.previous`);
  assert.equal((await registered.read()).local.phase, "return-pending");
  await assert.rejects(fs.lstat(a.stateFile), { code: "ENOENT" });
  const result = await registered.apply(a.request("resume"));
  assert.equal(result.local.phase, "returned");
  assert.equal(result.assignment.ownDevice, false);
  assert.deepEqual(requests.at(-2), requests.at(-1));
  assert.equal((await registered.read()).local.phase, "returned");
  assert.ok((await fs.lstat(`${a.stateFile}.previous`)).isFile());
  assert.deepEqual(await fs.readdir(f.archiveRoot), archiveFiles);
  assert.equal(await fs.readFile(restored.local.catalogPath, "utf8"), "Spätere lokale Änderung bleibt erhalten");
  assert.equal(await fs.readFile(next.local.catalogPath, "utf8"), "Erster Rückgabestand");
});

test("Gemeinsame Archiv- und Arbeitsordner sowie Netzlaufwerke und parallele Eingaben werden abgefangen", async t => {
  const f = await setup(t);
  const a = await f.explorer(f.a, "a");
  await assert.rejects(a.workflow.apply({ binding: a.binding, action: "configure", archiveRoot: f.archiveRoot,
    workRoot: path.join(f.archiveRoot, "workspace") }), rejected("lightroom_workflow_overlapping_folders"));
  f.setDeviceState({ local: false, lightroomOpen: false });
  await assert.rejects(a.configure(), /ein lokales Laufwerk/);
  f.setDeviceState({ local: true, lightroomOpen: false });
  const configure = a.configure();
  assert.equal((await a.workflow.read()).busy, true);
  await assert.rejects(a.workflow.apply(a.request("resume")), rejected("lightroom_workflow_busy"));
  await configure;
  assert.equal((await a.workflow.read()).busy, false);
});

test("Ein nachweislich abgelehntes Rückgabepaket kann aus derselben zugeteilten Kopie neu erstellt werden", async t => {
  const f = await setup(t);
  const a = await f.explorer(f.a, "a");
  await a.configure();
  let rejectedPackage;
  const workflow = a.build({ async applyHandoff({ input }) {
    if (input.action === "return" && !rejectedPackage) {
      rejectedPackage = path.join(f.archiveRoot, input.packageName, "catalog", "FN.lrcat");
      await fs.writeFile(rejectedPackage, "BESCHÄDIGT");
    }
    return f.store.lightroomHandoff.act(f.a.token, input);
  } });
  const first = await workflow.apply(a.request("register", { catalogPath: f.original }));
  const working = await workflow.apply(a.request("take", { expectedRevision: first.head.revision }));
  await fs.writeFile(working.local.catalogPath, "Arbeitsstand der Rückgabe");
  const payload = a.request("return", { expectedRevision: working.head.revision, assignmentId: working.assignment.id });
  await assert.rejects(workflow.apply(payload), rejected("lightroom_workflow_return_package_rejected"));
  const retry = await workflow.read();
  assert.equal(retry.local.phase, "working");
  assert.equal(retry.local.catalogPath, working.local.catalogPath);
  assert.equal(retry.assignment.id, working.assignment.id);
  assert.equal(retry.head.revision, first.head.revision);
  assert.equal(await fs.readFile(rejectedPackage, "utf8"), "BESCHÄDIGT");
  await fs.writeFile(retry.local.catalogPath, "Nächster intakter Stand");
  const returned = await workflow.apply(payload);
  assert.equal(returned.local.phase, "returned");
  assert.equal(returned.assignment, null);
  assert.equal(await fs.readFile(path.join(f.archiveRoot, returned.head.packageName, "catalog", "FN.lrcat"), "utf8"), "Nächster intakter Stand");
  assert.equal(await fs.readFile(rejectedPackage, "utf8"), "BESCHÄDIGT");
});

test("Eine zweite Erstregistrierung erhält den bestätigten Katalogstand und lässt beide Archivpakete bestehen", async t => {
  const f = await setup(t);
  const [a, b] = await Promise.all([f.explorer(f.a, "a"), f.explorer(f.b, "b")]);
  await Promise.all([a.configure(), b.configure()]);
  let accepted;
  const competing = a.build({ async applyHandoff({ input }) {
    if (input.action === "initialize") accepted = await b.workflow.apply(b.request("register", { catalogPath: f.original }));
    return f.store.lightroomHandoff.act(f.a.token, input);
  } });
  await assert.rejects(competing.apply(a.request("register", { catalogPath: f.original })),
    rejected("lightroom_handoff_already_initialized"));
  const view = await competing.read();
  assert.equal(view.local.phase, "idle");
  assert.equal(view.head.packageName, accepted.head.packageName);
  assert.equal((await fs.readdir(f.archiveRoot)).length, 2);
  const taken = await competing.apply(a.request("take", { expectedRevision: view.head.revision }));
  assert.equal(taken.local.phase, "working");
  assert.equal(await fs.readFile(taken.local.catalogPath, "utf8"), "Originalstand");
});

test("Zwei Admins geben den Archivstand frei und ein wiedergefundener PC behält seine frühere lokale Bearbeitung", async t => {
  const f = await setup(t);
  const [a, b] = await Promise.all([f.explorer(f.a, "a"), f.explorer(f.b, "b")]);
  await a.configure();
  const first = await a.workflow.apply(a.request("register", { catalogPath: f.original }));
  const { revision: expectedRevision } = first.head;
  const working = await a.workflow.apply(a.request("take", { expectedRevision }));
  const workPath = working.local.catalogPath;
  await fs.writeFile(workPath, "Nur lokal vorhandene Änderung");
  assert.equal((await b.workflow.read()).recoveryReview, undefined);

  f.store.revokeDevice(f.b.token, f.a.device.id);
  const replacement = await f.explorer(await f.device("a"), "a");
  const recovery = await replacement.workflow.read();
  assert.equal(recovery.local.phase, "blocked");
  assert.equal(recovery.local.canCheckRetired, true);
  const before = await fs.readFile(a.stateFile, "utf8");
  await assert.rejects(replacement.workflow.apply(replacement.request("recovery-check-local")), rejected("lightroom_handoff_retirement_unknown"));
  assert.equal(await fs.readFile(a.stateFile, "utf8"), before);

  await assert.rejects(b.workflow.apply(b.request("recovery-propose", { expectedRevision, expectedGeneration: "0".repeat(64) })),
    rejected("lightroom_workflow_recovery_changed"));
  const proposed = await b.workflow.apply(b.request("recovery-propose", { expectedRevision,
    expectedGeneration: recovery.recoveryReview.generation }));
  const { proposalId } = proposed.recoveryReview;
  assert.equal(proposed.recoveryReview.state, "pending");
  assert.ok(proposed.assignment);
  assert.equal(proposed.head.revision, expectedRevision);
  await assert.rejects(b.workflow.apply(b.request("recovery-approve", { proposalId, expectedRevision })), rejected("lightroom_workflow_recovery_changed"));
  const approved = await replacement.workflow.apply(replacement.request("recovery-approve", { proposalId, expectedRevision }));
  assert.equal(approved.assignment, null);
  assert.equal(approved.head.revision, expectedRevision);
  assert.equal(approved.local.phase, "blocked");
  assert.equal(await fs.readFile(a.stateFile, "utf8"), before);

  const recovered = await replacement.workflow.apply(replacement.request("recovery-check-local"));
  assert.equal(recovered.local.phase, "idle");
  assert.equal(recovered.local.preservedCatalogPath, workPath);
  assert.ok(recovered.local.retiredAt);
  const restarted = replacement.build();
  assert.equal((await restarted.read()).local.preservedCatalogPath, workPath);
  const next = await restarted.apply(replacement.request("take", { expectedRevision }));
  assert.equal(next.local.phase, "working");
  assert.notEqual(next.local.catalogPath, workPath);
  assert.equal(await fs.readFile(next.local.catalogPath, "utf8"), "Originalstand");
  assert.equal(await fs.readFile(workPath, "utf8"), "Nur lokal vorhandene Änderung");
  assert.equal(await fs.readFile(f.original, "utf8"), "Originalstand");
});
