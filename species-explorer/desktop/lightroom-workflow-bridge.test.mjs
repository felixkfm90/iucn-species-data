import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fixture } from "../shared-project/test-fixtures.mjs";
import { createExplorerSharedProjectService } from "../shared-project/explorer-service.mjs";
import { createMemoryCredentialStore } from "../shared-project/client.mjs";
import { createSharedProjectHttp } from "../shared-project/http.mjs";
import { createLightroomCatalogTransfer } from "../lightroom-catalog-transfer.mjs";
import { createDesktopLightroomWorkflowBridge } from "./lightroom-workflow-bridge.mjs";

function setup({ pickPath, openPath = async () => "" }) {
  const ownWindow = {}, ownEvent = {};
  const view = { available: true, binding: { projectId: "project", userId: "editor", userVersion: 1, deviceBinding: "pc-a" }, configuration: null };
  const applied = [];
  const workflow = { read: async () => structuredClone(view), apply: async payload => {
    applied.push(payload);
    if (payload.action === "configure") view.configuration = { archiveRoot: payload.archiveRoot, workRoot: payload.workRoot };
    return workflow.read();
  } };
  const bridge = createDesktopLightroomWorkflowBridge({ trustedContext: event => event === ownEvent ? { workflow, window: ownWindow } : null,
    pickPath: (window, kind) => { assert.equal(window, ownWindow); return pickPath(kind); }, openPath });
  return { applied, bridge, request: (operation, payload) => bridge.handle(ownEvent, { binding: view.binding, ...payload, operation }), view };
}

test("Nur das Desktopfenster kann gewählte Lightroom-Ordner mit der dazugehörigen Anmeldung übernehmen", async () => {
  const chosen = { archiveRoot: "fixture-shared", workRoot: "fixture-work" };
  const f = setup({ pickPath: async kind => chosen[kind] });
  assert.equal((await f.bridge.handle({}, { operation: "read" })).error.code, "lightroom_workflow_forbidden");
  const configure = { action: "configure", ...chosen };
  assert.equal((await f.request("apply", configure)).error.code, "lightroom_picker_selection_required");
  assert.equal((await f.request("pick", { kind: "other" })).error.code, "lightroom_picker_invalid");
  assert.deepEqual((await f.request("pick", { kind: "archiveRoot" })).result, { path: chosen.archiveRoot });
  assert.deepEqual((await f.request("pick", { kind: "workRoot" })).result, { path: chosen.workRoot });
  assert.equal((await f.request("apply", { ...configure, archiveRoot: "arbitrary" })).error.code, "lightroom_picker_selection_required");
  assert.equal((await f.request("apply", configure)).ok, true);
  assert.deepEqual(f.applied[0], { ...configure, binding: f.view.binding });

  assert.equal((await f.request("pick", { kind: "catalogPath" })).result.path, null);
  chosen.catalogPath = "chosen.lrcat";
  await f.request("pick", { kind: "catalogPath" });
  f.view.binding = { ...f.view.binding, deviceBinding: "pc-b" };
  assert.equal((await f.request("apply", { action: "register", catalogPath: chosen.catalogPath })).error.code, "lightroom_picker_selection_required");
  assert.equal(f.applied.length, 1);
});

test("Der Windows-Auswahldialog blockiert konkurrierende Aktionen und verwirft Auswahl nach Kontowechsel", async () => {
  const pending = Promise.withResolvers(), showing = Promise.withResolvers();
  const f = setup({ pickPath: () => { showing.resolve(); return pending.promise; } });
  const picking = f.request("pick", { kind: "archiveRoot" });
  await showing.promise;
  assert.equal(f.bridge.busy(), true);
  assert.equal((await f.request("apply", { action: "return" })).error.code, "lightroom_workflow_busy");
  f.view.binding = { ...f.view.binding, userId: "other" };
  pending.resolve("chosen-folder");
  assert.equal((await picking).error.code, "lightroom_workflow_changed");
  assert.equal(f.bridge.busy(), false);
});

test("Der Explorer öffnet ausschließlich die gespeicherte, selbst zugeteilte Lightroom-Arbeitskopie", async t => {
  const temp = fixture();
  t.after(() => temp.cleanup());
  const filename = path.join(await fs.realpath(temp.root), "fixture.lrcat");
  await fs.writeFile(filename, "synthetische Arbeitskopie");
  const opened = [];
  const f = setup({ pickPath: async () => null, openPath: async value => { opened.push(value); return ""; } });
  f.view.local = { phase: "working", catalogPath: filename };
  f.view.assignment = { ownDevice: false };
  assert.equal((await f.request("open")).error.code, "lightroom_work_copy_unavailable");
  f.view.assignment.ownDevice = true;
  assert.deepEqual((await f.request("open", { catalogPath: "ignored.lrcat" })).result, { opened: true });
  assert.deepEqual(opened, [filename]);
  f.view.local.phase = "return-pending";
  assert.equal((await f.request("open")).error.code, "lightroom_work_copy_unavailable");
  assert.deepEqual(opened, [filename]);
});

test("Zwei Desktop-Bedienabläufe übergeben die bearbeitete Lightroom-Fassung auch nach Ablauf und Wiederverbindung", async t => {
  const temp = fixture(), clients = [];
  let http, alternativeHttp;
  t.after(async () => {
    for (const client of clients) await client.close();
    await http?.close();
    await alternativeHttp?.close();
    temp.cleanup();
  });
  const root = await fs.realpath(temp.root);
  const archiveRoot = path.join(root, "archive"), catalogPath = path.join(root, "Wildlife.lrcat");
  await fs.mkdir(archiveRoot);
  await fs.writeFile(catalogPath, "Originale synthetische Fassung");
  await fs.writeFile(path.join(root, "Wildlife.lrcat-data"), "Begleitdatei");
  let clock = Date.now();
  const { store } = await temp.initialized({ lightroomCatalogRoot: archiveRoot, clock: () => clock });
  http = createSharedProjectHttp({ store });
  const { url: baseUrl } = await http.listen();
  const transfer = createLightroomCatalogTransfer({ inspectDevice: async () => ({ local: true, lightroomOpen: false }), available: async () => 10000 });
  const proofs = new Map();
  let proofReads = 0;
  const recoveryStore = { async get(key) { proofReads++; return proofs.get(key) ?? null; }, async set(key, proof) { proofs.set(key, proof); },
    async delete(key) { proofs.delete(key); } };
  async function signIn(account, { location = account, recovery = recoveryStore, configure = true, loseReplies = [], origin = baseUrl } = {}) {
    const workRoot = path.join(root, `work-${location}`), stateFile = path.join(root, `handoff-${location}.json`);
    await fs.mkdir(workRoot, { recursive: true });
    const options = { filename: path.join(root, `cache-${clients.length}.sqlite`), localStorageConfirmed: true,
      credentialStore: { ...createMemoryCredentialStore(), supportsDesktopRenewal: true },
      allowLoopbackHttp: true, lightroomStateFile: stateFile, lightroomTransfer: transfer, lightroomRecoveryStore: recovery };
    let reconnectRequests = 0;
    const remainingReplies = new Set(loseReplies);
    if (remainingReplies.size) options.fetchImpl = async (url, request) => {
      const response = await fetch(url, request);
      const input = url.endsWith("/lightroom-handoff") && request.body ? JSON.parse(request.body) : null;
      if (input?.action === "reconnect") reconnectRequests++;
      if (response.ok && remainingReplies.delete(input?.action)) {
        await response.text();
        throw new Error("Synthetic transport interruption after committed action");
      }
      return response;
    };
    const service = createExplorerSharedProjectService(options);
    clients.push(service);
    const who = {}, selections = { archiveRoot, workRoot, catalogPath };
    const bridge = createDesktopLightroomWorkflowBridge({ trustedContext: event => event === who ? { workflow: service.lightroomWorkflow } : null,
      pickPath: async (_window, kind) => selections[kind], openPath: async () => "" });
    await service.connect({ baseUrl: origin, username: `fixture-admin-${account}`, password: temp.password, rememberDesktop: true });
    const invoke = (operation, fields = {}) => bridge.handle(who, { operation, ...fields });
    async function call(operation, fields) {
      const result = await invoke(operation, fields);
      assert.equal(result.ok, true, result.error?.message);
      return result.result;
    }
    const { binding } = await call("read");
    const pick = kind => call("pick", { binding, kind });
    const apply = (action, fields = {}) => call("apply", { binding, action, ...fields, ...(action !== "configure" && { confirmed: true }) });
    if (configure) {
      await pick("archiveRoot");
      await pick("workRoot");
      await apply("configure", { archiveRoot, workRoot });
    }
    return { apply, pick, invoke, binding, stateFile, reconnectRequests: () => reconnectRequests,
      read: () => call("read"), open: () => call("open", { binding }) };
  }
  const a = await signIn("a"), bBeforeExpiry = await signIn("b");
  await a.pick("catalogPath");
  const first = await a.apply("register", { catalogPath });
  const working = await a.apply("take", { expectedRevision: first.head.revision });
  assert.equal((await bBeforeExpiry.read()).assignment.ownDevice, false);
  assert.deepEqual(await a.open(), { opened: true });
  await fs.writeFile(working.local.catalogPath, "Auf PC A bearbeitete Fassung");
  assert.equal(proofs.size, 1);
  const [proof] = proofs.values();
  assert.ok(!(await fs.readFile(a.stateFile, "utf8")).includes(proof));
  assert.ok(!JSON.stringify(working).includes(proof));
  clock += 31 * 24 * 60 * 60 * 1000;
  const differentPc = await signIn("a", { location: "other-pc", recovery: null, configure: false });
  assert.equal((await differentPc.read()).local.canReconnect, undefined);
  assert.equal((await differentPc.invoke("apply", { binding: differentPc.binding, action: "reconnect", confirmed: true })).error.code,
    "lightroom_workflow_reconnect_unavailable");
  alternativeHttp = createSharedProjectHttp({ store });
  const { url: alternateAddress } = await alternativeHttp.listen();
  const readsBeforeOriginChange = proofReads;
  const differentOrigin = await signIn("a", { origin: alternateAddress, configure: false });
  const foreignView = await differentOrigin.read();
  assert.equal(foreignView.assignment.canReconnect, true);
  assert.equal(foreignView.local.phase, "blocked");
  assert.equal((await differentOrigin.invoke("apply", { binding: differentOrigin.binding, action: "reconnect", confirmed: true })).error.code,
    "lightroom_workflow_reconnect_unavailable");
  assert.equal(proofReads, readsBeforeOriginChange);
  const resumed = await signIn("a", { configure: false, loseReplies: ["reconnect", "return"] });
  const pending = await resumed.read();
  assert.equal(pending.local.canReconnect, true);
  assert.equal(pending.local.catalogPath, undefined);
  assert.equal((await resumed.invoke("apply", { binding: resumed.binding, action: "reconnect", confirmed: true })).error.code, "offline");
  assert.equal((await resumed.read()).local.canReconnect, true);
  const reconnected = await resumed.apply("reconnect");
  assert.equal(resumed.reconnectRequests(), 1);
  assert.equal(reconnected.assignment.id, working.assignment.id);
  assert.equal(reconnected.local.catalogPath, working.local.catalogPath);
  assert.equal((await resumed.invoke("apply", { binding: resumed.binding, action: "return", expectedRevision: working.assignment.baseRevision,
    assignmentId: working.assignment.id, confirmed: true })).error.code, "offline");
  assert.equal((await resumed.read()).local.phase, "return-pending");
  assert.equal(proofs.size, 1);
  clock += 5 * 24 * 60 * 60 * 1000;
  const b = await signIn("b");
  const returnedHead = await b.read();
  assert.equal(returnedHead.assignment, null);
  const next = await b.apply("take", { expectedRevision: returnedHead.head.revision });
  assert.equal(next.local.phase, "working");
  assert.equal(await fs.readFile(next.local.catalogPath, "utf8"), "Auf PC A bearbeitete Fassung");
  assert.equal(await fs.readFile(catalogPath, "utf8"), "Originale synthetische Fassung");
  clock += 26 * 24 * 60 * 60 * 1000;
  const later = await signIn("a", { configure: false });
  assert.deepEqual((await later.read()).local, { phase: "reconnect-pending", canReconnect: true, pendingReturnRecovery: true, canCheckRetired: true });
  const confirmed = await later.apply("reconnect");
  assert.equal(confirmed.local.phase, "returned");
  assert.ok(confirmed.local.returnedAt);
  assert.equal(confirmed.assignment.ownDevice, false);
  assert.equal((await b.read()).assignment.id, next.assignment.id);
  assert.equal(proofs.size, 1, "Nur der laufende Nachweis von PC B bleibt erhalten");

  await fs.writeFile(next.local.catalogPath, "Neuere lokale Fassung auf PC B");
  const bAudit = await store.login({ username: "fixture-admin-b", password: temp.password });
  const candidates = store.devices(bAudit.token).filter(device => !device.revoked && Date.parse(device.expiresAt) > clock);
  assert.equal(candidates.length, 1);
  store.revokeDevice(bAudit.token, candidates[0].id);
  const bReplacement = await signIn("b", { configure: false });
  const reviewable = await later.read();
  const recoveryRequest = await later.apply("recovery-propose", { expectedRevision: next.head.revision,
    expectedGeneration: reviewable.recoveryReview.generation });
  assert.equal(recoveryRequest.recoveryReview.ownProposal, true);
  const { proposalId } = recoveryRequest.recoveryReview;
  const freed = await bReplacement.apply("recovery-approve", { proposalId, expectedRevision: next.head.revision });
  assert.equal(freed.assignment, null);
  assert.equal(freed.head.revision, next.head.revision);
  const preserved = await bReplacement.apply("recovery-check-local");
  assert.equal(preserved.local.preservedCatalogPath, next.local.catalogPath);
  const latest = await bReplacement.apply("take", { expectedRevision: freed.head.revision });
  assert.equal(await fs.readFile(latest.local.catalogPath, "utf8"), "Auf PC A bearbeitete Fassung");
  assert.equal(await fs.readFile(preserved.local.preservedCatalogPath, "utf8"), "Neuere lokale Fassung auf PC B");
});
