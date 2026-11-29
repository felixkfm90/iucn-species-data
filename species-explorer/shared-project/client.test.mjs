import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { fixture, page, species } from "./test-fixtures.mjs";
import { createSharedProjectHttp } from "./http.mjs";
import { createSharedProjectClient, createMemoryCredentialStore } from "./client.mjs";
import { createSharedProjectClientStore } from "./client-store.mjs";
import { digest, objectJson } from "./security.mjs";
import { EDITOR_PROTOCOL, EDITOR_PROTOCOL_HEADER, EDITOR_UPDATE_REQUIRED } from "./editor-protocol.mjs";
import { lightroomHandoffData, readLightroomHandoffRequest } from "./client-lightroom-handoff.mjs";

const denied = (code) => (error) => error.code === code;
async function scoped(fn, { clock } = {}) {
  const f = fixture(), clients = [];
  let adapter;
  try {
    const initialized = await f.initialized(clock ? { clock } : {}), { store, a } = initialized;
    const original = store.createObject(a.token, { kind: "page", id: "fixture-page", data: page("Original") });
    store.approveObject(a.token, "page", original.id, { expectedRevision: original.revision });
    adapter = createSharedProjectHttp({ store });
    const address = await adapter.listen();
    function client(options = {}) {
      const value = createSharedProjectClient({ filename: path.join(f.root, "cache.sqlite"), localStorageConfirmed: true,
        allowLoopbackHttp: true, ...options }); clients.push(value); return value;
    }
    const connect = (value, baseUrl = address.url, password = f.password, username = a.user.username) => value.connect({ baseUrl, username, password });
    await fn({ f, ...initialized, original, adapter, address, client, connect });
  } finally {
    for (const value of clients) await value.close();
    if (adapter) await adapter.close();
    f.cleanup();
  }
}

test("native program updates obtain a current session only for the bound HTTPS project", () => scoped(async ({ address, client, connect }) => {
  const origin = "https://project.example:9443";
  const requests = [];
  const desktop = client({ fetchImpl: async (url, options) => {
    assert.equal(new URL(url).origin, origin);
    requests.push(new URL(url).pathname);
    const response = await fetch(url.replace(origin, address.url), options);
    return new Response(response.body, { status: response.status, headers: response.headers });
  } });
  assert.equal(await desktop.getWindowsUpdateAccess(origin), null);
  await connect(desktop, origin);
  requests.length = 0;
  assert.equal(await desktop.getWindowsUpdateAccess("https://another.example:9443"), null);
  assert.equal(await desktop.getWindowsUpdateAccess(origin + "/"), null);
  assert.equal(await desktop.getWindowsUpdateAccess(origin, { signal: AbortSignal.abort() }), null);
  assert.deepEqual(requests, []);
  const token = await desktop.getWindowsUpdateAccess(origin);
  assert.ok(/^s1_[A-Za-z0-9_-]{43}$/.test(token));
  assert.deepEqual(requests, ["/api/v1/auth/me"]);
  assert.ok(!JSON.stringify(await desktop.status()).includes(token));
  await desktop.disconnect();
  requests.length = 0;
  assert.equal(await desktop.getWindowsUpdateAccess(origin), null);
  assert.deepEqual(requests, []);
}));

test("desktop issues a phone invitation only for the currently displayed project and person", () => scoped(async ({ a, b, f, store, client, connect }) => {
  const value = client();
  const { baseUrl, projectId } = await connect(value);
  assert.equal((await value.capabilities()).devicePairing, 1);
  await assert.rejects(value.issueReadPairing({ projectId, userId: b.user.id }), denied("project_changed"));
  const invite = await value.issueReadPairing({ projectId, userId: a.user.id });
  assert.equal(invite.server, baseUrl);
  assert.equal(invite.projectId, projectId);
  assert.ok(!JSON.stringify(await value.status()).includes(invite.code));
  assert.ok(!fs.readFileSync(path.join(f.root, "cache.sqlite")).includes(invite.code));
  assert.equal(store.redeemReadPairing({ code: invite.code, projectId, deviceLabel: "Test phone" }).user.id, a.user.id);
}));

test("Lightroom handoff is live, bound to the selected login and sanitizes the receipt", () => scoped(async ({ a, b, f, address, client, connect }) => {
  const memory = createMemoryCredentialStore();
  let credentials, enabled = false, requestMode = "normal";
  const credentialStore = { ...memory, async set(key, value) { credentials = value; await memory.set(key, value); } };
  const revision = "1".repeat(64), nextRevision = "2".repeat(64), assignmentId = randomUUID();
  const timestamp = "2026-11-21T10:00:00.000Z";
  const head = { catalogId: "wildlife", revision, baseRevision: null, packageName: "initial", bytes: 42, companion: "file" };
  const status = { schemaVersion: 1, projectId: a.projectId, catalogId: head.catalogId, head, previous: null, assignment: null };
  const readCalls = [], writes = [];
  const fetchImpl = async (url, options) => {
    if (url.endsWith("/capabilities") && enabled) return Response.json({ ...await (await fetch(url, options)).json(), lightroomHandoff: 1 });
    if (!url.endsWith("/lightroom-handoff")) return fetch(url, options);
    assert.equal(options.headers.Authorization, `Bearer ${credentials.sessionToken}`);
    if (options.method === "GET") {
      readCalls.push(url);
      return Response.json({ ...status, unexpected: credentials.sessionToken });
    }
    const input = JSON.parse(options.body);
    writes.push(input);
    if (requestMode === "timeout") return new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });
    if (requestMode === "rejected") return Response.json({ error: { code: "authentication_required" } }, { status: 401 });
    if (input.action === "checkout") return Response.json({ ...status,
      assignment: { id: input.assignmentId, ownDevice: true, baseRevision: revision, startedAt: timestamp } });
    return Response.json({ receipt: { schemaVersion: 1, projectId: a.projectId, userId: a.user.id, deviceId: credentials.deviceId,
      assignmentId, ordinal: 1, returnedAt: timestamp, package: { ...head, revision: nextRevision, baseRevision: revision, packageName: "returned", serverPath: "private" } } });
  };
  const value = client({ credentialStore, fetchImpl, lightroomVerificationTimeoutMs: 120 });
  await connect(value);
  assert.deepEqual(await value.readLightroomHandoff(), { available: false });
  assert.equal(readCalls.length, 0);
  enabled = true;
  const read = await value.readLightroomHandoff();
  assert.equal(read.available, true);
  assert.deepEqual(read.head, head);
  assert.equal(read.binding.userId, a.user.id);
  assert.match(read.binding.deviceBinding, /^[a-f0-9]{64}$/u);
  assert.ok(!JSON.stringify(read).includes(credentials.sessionToken));
  const checkout = { action: "checkout", assignmentId, revision };
  enabled = false;
  await assert.rejects(value.applyLightroomHandoff({ binding: read.binding, input: checkout }), denied("lightroom_handoff_unavailable"));
  enabled = true;
  await assert.rejects(value.applyLightroomHandoff({ binding: read.binding, input: { ...checkout, token: "not-forwarded" } }), denied("lightroom_handoff_invalid_input"));
  assert.equal(writes.length, 0);
  const checked = await value.applyLightroomHandoff({ binding: read.binding, input: checkout });
  assert.equal(checked.assignment.id, assignmentId);
  assert.deepEqual(writes, [checkout]);
  const receipt = await value.applyLightroomHandoff({ binding: read.binding,
    input: { action: "return", assignmentId, revision: nextRevision, packageName: "returned", confirmed: true } });
  assert.equal(receipt.receipt.package.revision, nextRevision);
  assert.ok(!JSON.stringify(receipt).includes(credentials.deviceId));
  assert.ok(!JSON.stringify(receipt).includes("serverPath"));
  requestMode = "timeout";
  await assert.rejects(value.applyLightroomHandoff({ binding: read.binding, input: checkout }), { code: "offline", message: /Stand neu laden/ });
  assert.equal((await value.status()).pending, 0);
  assert.equal(writes.length, 3);
  await connect(value, address.url, f.password, b.user.username);
  await assert.rejects(value.applyLightroomHandoff({ binding: read.binding, input: checkout }), denied("lightroom_handoff_binding_changed"));
  assert.equal(writes.length, 3);
  await connect(value);
  const previousDevice = (await value.readLightroomHandoff()).binding;
  assert.equal(previousDevice.userId, a.user.id);
  await value.disconnect();
  await connect(value);
  const fresh = await value.readLightroomHandoff();
  assert.notEqual(fresh.binding.deviceBinding, previousDevice.deviceBinding);
  await assert.rejects(value.applyLightroomHandoff({ binding: previousDevice, input: checkout }), denied("lightroom_handoff_binding_changed"));
  requestMode = "rejected";
  await assert.rejects(value.applyLightroomHandoff({ binding: fresh.binding, input: checkout }), denied("authentication_required"));
  assert.equal(writes.length, 4, "a rejected or uncertain action must never repeat on its own");
}));

test("Lightroom reconnect validates its exact confirmed request and strips proof and device data from replies", () => {
  const binding = { projectId: randomUUID(), userId: randomUUID(), userVersion: 1, deviceBinding: "d".repeat(64) };
  const revision = "1".repeat(64), assignmentId = randomUUID(), recoveryProof = "a7".repeat(32);
  const checkout = { action: "checkout", assignmentId, revision };
  const protectedCheckout = { ...checkout, recoveryHash: digest(recoveryProof) };
  const reconnect = { ...checkout, action: "reconnect", recoveryProof, confirmed: true };
  for (const input of [checkout, protectedCheckout, reconnect]) assert.deepEqual(readLightroomHandoffRequest({ binding, input }), { binding, input });
  for (const input of [{ ...protectedCheckout, recoveryHash: "invalid" }, { ...reconnect, recoveryProof: recoveryProof.toUpperCase() },
    { ...reconnect, confirmed: false }, { ...reconnect, packageName: "not-forwarded" }, { ...checkout, recoveryProof }]) {
    assert.throws(() => readLightroomHandoffRequest({ binding, input }), { code: "lightroom_handoff_invalid_input" });
  }

  const head = { catalogId: "wildlife", revision, baseRevision: null, packageName: "initial", bytes: 10, companion: "file" };
  const assignment = { startedAt: "2026-11-21T10:00:00.000Z", baseRevision: revision, ownDevice: false };
  const status = { schemaVersion: 1, projectId: binding.projectId, catalogId: head.catalogId, head, previous: null };
  const unsafe = { recoveryProof, recoveryHash: digest(recoveryProof), deviceId: "private", userId: binding.userId };
  const remoteStatus = { ...unsafe, ...status, recoverySupported: true, assignment: { ...unsafe, ...assignment, canReconnect: true } };
  assert.deepEqual(lightroomHandoffData(remoteStatus, binding), {
    ...status, recoverySupported: true, assignment: { ...assignment, canReconnect: true },
  });
  assert.deepEqual(lightroomHandoffData({ ...status, assignment }, binding), { ...status, assignment });
  assert.equal(lightroomHandoffData({ ...status, recoverySupported: true, catalogId: null, head: null, assignment: null }, binding).recoverySupported, true);
  assert.throws(() => lightroomHandoffData({ ...remoteStatus, assignment: { ...assignment, id: assignmentId } }, binding),
    { code: "lightroom_handoff_invalid_response" });
  assert.throws(() => lightroomHandoffData(remoteStatus, binding, reconnect), { code: "lightroom_handoff_invalid_response" });
  const tied = { ...assignment, ownDevice: true, id: assignmentId };
  const reply = { ...remoteStatus, assignment: { ...unsafe, ...tied } };
  assert.deepEqual(lightroomHandoffData(reply, binding, reconnect), { ...status, recoverySupported: true, assignment: tied });
  assert.throws(() => lightroomHandoffData(reply, binding, { ...reconnect, assignmentId: randomUUID() }), { code: "lightroom_handoff_invalid_response" });
  assert.throws(() => lightroomHandoffData(reply, binding, { ...reconnect, revision: "2".repeat(64) }), { code: "lightroom_handoff_invalid_response" });
});

test("Lightroom recovers only the exact prior return receipt and leaves ordinary returns device-bound", () => {
  const binding = { projectId: randomUUID(), userId: randomUUID(), userVersion: 1, deviceBinding: "d".repeat(64) };
  const currentDevice = randomUUID(), expiredDevice = randomUUID();
  const revision = "2".repeat(64), assignmentId = randomUUID(), recoveryProof = "b7".repeat(32);
  const ordinaryReturn = { action: "return", assignmentId, revision, packageName: "returned", confirmed: true };
  const recoverReturn = { ...ordinaryReturn, action: "recover-return", recoveryProof };
  assert.deepEqual(readLightroomHandoffRequest({ binding, input: recoverReturn }), { binding, input: recoverReturn });
  for (const input of [{ ...ordinaryReturn, recoveryProof }, { ...recoverReturn, recoveryProof: "invalid" },
    { ...recoverReturn, packageName: "../foreign" }, { ...recoverReturn, confirmed: false }]) {
    assert.throws(() => readLightroomHandoffRequest({ binding, input }), { code: "lightroom_handoff_invalid_input" });
  }

  const packageInfo = { catalogId: "wildlife", revision, baseRevision: "1".repeat(64), packageName: "returned", bytes: 10, companion: "file" };
  const expectedReceipt = { schemaVersion: 1, projectId: binding.projectId, assignmentId, ordinal: 1,
    returnedAt: "2026-11-21T10:00:00.000Z", package: packageInfo };
  const receipt = { ...expectedReceipt, userId: binding.userId, deviceId: expiredDevice,
    recoveryProof, recoveryHash: digest(recoveryProof), package: { ...packageInfo, archiveRoot: "private" } };
  assert.deepEqual(lightroomHandoffData({ receipt }, binding, recoverReturn, currentDevice), { receipt: expectedReceipt });
  assert.throws(() => lightroomHandoffData({ receipt }, binding, ordinaryReturn, currentDevice), { code: "lightroom_handoff_invalid_response" });
  assert.deepEqual(lightroomHandoffData({ receipt: { ...receipt, deviceId: currentDevice } }, binding, ordinaryReturn, currentDevice),
    { receipt: expectedReceipt });
  for (const invalid of [{ ...receipt, deviceId: "invalid" }, { ...receipt, projectId: randomUUID() }, { ...receipt, userId: randomUUID() },
    { ...receipt, assignmentId: randomUUID() }, { ...receipt, package: { ...packageInfo, packageName: "foreign" } },
    { ...receipt, package: { ...packageInfo, revision: "3".repeat(64) } }]) {
    assert.throws(() => lightroomHandoffData({ receipt: invalid }, binding, recoverReturn, currentDevice), { code: "lightroom_handoff_invalid_response" });
  }
});

test("Lightroom recovery requests carry only the exact reviewed action and public identifiers", () => {
  const binding = { projectId: randomUUID(), userId: randomUUID(), userVersion: 1, deviceBinding: "d".repeat(64), serverScope: "a".repeat(64) };
  const revision = "1".repeat(64), generation = "a7".repeat(32), proposalId = randomUUID(), assignmentId = randomUUID();
  const propose = { action: "recovery-propose", revision, generation, confirmed: true };
  const approve = { action: "recovery-approve", revision, proposalId, confirmed: true };
  const cancel = { ...approve, action: "recovery-cancel" };
  const disposition = { action: "recovery-disposition", revision, assignmentId };
  for (const input of [propose, approve, cancel, disposition]) {
    assert.deepEqual(readLightroomHandoffRequest({ binding, input }), { binding, input });
  }
  for (const input of [{ ...propose, confirmed: false }, { ...propose, proposalId }, { ...propose, generation: undefined },
    { ...propose, generation: generation.toUpperCase() }, { ...approve, generation }, { ...approve, proposalId: undefined },
    { ...cancel, proposalId: "other" }, { ...cancel, assignmentId }, { ...disposition, confirmed: true },
    { ...disposition, revision: "invalid" }, { ...disposition, assignmentId: null }]) {
    assert.throws(() => readLightroomHandoffRequest({ binding, input }), { code: "lightroom_handoff_invalid_input" });
  }
  const completedAt = "2026-11-21T12:00:00.000Z";
  const retirement = { assignmentId, revision, completedAt };
  assert.deepEqual(lightroomHandoffData({ retirement: { ...retirement, deviceId: randomUUID(), proposerId: randomUUID() } }, binding, disposition),
    { retirement });
  for (const conflicting of [{ ...retirement, assignmentId: randomUUID() }, { ...retirement, revision: "f".repeat(64) },
    { ...retirement, completedAt: "unknown" }, {}]) {
    assert.throws(() => lightroomHandoffData({ retirement: conflicting }, binding, disposition), { code: "lightroom_handoff_invalid_response" });
  }
});

test("Lightroom recovery replies confirm the reviewed revision and expose only public proposal data", () => {
  const binding = { projectId: randomUUID(), userId: randomUUID() };
  const revision = "1".repeat(64), generation = "a7".repeat(32), proposalId = randomUUID();
  const head = { catalogId: "wildlife", revision, baseRevision: null, packageName: "initial", bytes: 42, companion: "file" };
  const assignment = { startedAt: "2026-11-21T09:00:00.000Z", ownDevice: false, baseRevision: revision };
  const base = { schemaVersion: 1, projectId: binding.projectId, catalogId: head.catalogId, head, previous: null, assignment };
  const available = { state: "available", deviceStatus: "revoked", generation };
  const pending = { ...available, state: "pending", proposalId, proposedAt: "2026-11-21T10:00:00.000Z", ownProposal: true };
  const reviewStatus = { ...base, recoveryReviewSupported: true, recoveryReview: pending };
  const propose = { action: "recovery-propose", revision, generation, confirmed: true };
  const approve = { action: "recovery-approve", revision, proposalId, confirmed: true };
  const cancel = { ...approve, action: "recovery-cancel" };

  assert.deepEqual(lightroomHandoffData(base, binding), base);
  assert.deepEqual(lightroomHandoffData({ ...reviewStatus, recoveryReview: { ...pending, proposerId: randomUUID(), deviceId: randomUUID() } },
    binding, propose), reviewStatus);
  assert.deepEqual(lightroomHandoffData({ ...reviewStatus, recoveryReview: { ...pending, ownProposal: false } }, binding).recoveryReview,
    { ...pending, ownProposal: false });
  const released = { ...base, recoveryReviewSupported: true, assignment: null };
  assert.deepEqual(lightroomHandoffData(released, binding, approve), released);
  const cancelled = { ...reviewStatus, recoveryReview: available };
  assert.deepEqual(lightroomHandoffData(cancelled, binding, cancel), cancelled);

  for (const invalid of [{ ...pending, deviceStatus: "online" }, { ...pending, proposedAt: "invalid" }, { ...pending, generation: "invalid" },
    { ...pending, proposalId: null }, { ...pending, ownProposal: undefined }, { ...available, proposalId }]) {
    assert.throws(() => lightroomHandoffData({ ...reviewStatus, recoveryReview: invalid }, binding), { code: "lightroom_handoff_invalid_response" });
  }
  assert.throws(() => lightroomHandoffData({ ...reviewStatus, recoveryReviewSupported: false }, binding), { code: "lightroom_handoff_invalid_response" });
  assert.throws(() => lightroomHandoffData({ ...reviewStatus, assignment: null }, binding), { code: "lightroom_handoff_invalid_response" });
  assert.throws(() => lightroomHandoffData({ ...reviewStatus, assignment: { ...assignment, ownDevice: true, id: randomUUID() } }, binding),
    { code: "lightroom_handoff_invalid_response" });
  assert.throws(() => lightroomHandoffData({ ...reviewStatus, recoveryReview: { ...pending, ownProposal: false } }, binding, propose),
    { code: "lightroom_handoff_invalid_response" });
  assert.throws(() => lightroomHandoffData({ ...reviewStatus, recoveryReview: { ...pending, generation: "b8".repeat(32) } }, binding, propose),
    { code: "lightroom_handoff_invalid_response" });
  assert.throws(() => lightroomHandoffData(reviewStatus, binding, approve), { code: "lightroom_handoff_invalid_response" });
  assert.throws(() => lightroomHandoffData({ ...released, head: { ...head, revision: "f".repeat(64) } }, binding, approve),
    { code: "lightroom_handoff_invalid_response" });
  assert.throws(() => lightroomHandoffData(reviewStatus, binding, cancel), { code: "lightroom_handoff_invalid_response" });
  assert.throws(() => lightroomHandoffData({ ...released, recoveryReviewSupported: undefined }, binding, approve),
    { code: "lightroom_handoff_invalid_response" });
});

test("desktop online connection/edit/sync returns no credentials and persists none in SQLite", () => scoped(async ({ f, store, a, original, client, connect }) => {
  const persisted = new Map(), credentialStore = { async get(key) { return persisted.get(key); },
    async set(key, value) { persisted.set(key, structuredClone(value)); }, async delete(key) { persisted.delete(key); } };
  const value = client({ credentialStore }), status = await connect(value);
  assert.equal(status.connection, "online"); assert.ok(status.projectId);
  assert.equal((await value.list()).length, 1);
  await value.editExistingObject("page", original.id, page("Desktop edit"));
  assert.equal((await value.status()).pending, 1);
  await value.sync();
  assert.equal((await value.status()).pending, 0);
  assert.equal(store.getObject(a.token, "page", original.id).data.title, "Desktop edit");
  const serialized = JSON.stringify([status, await value.status(), await value.list(), await value.listConflicts()]);
  const secrets = [...persisted.values()].flatMap((entry) => [entry.sessionToken, entry.deviceToken]).filter(Boolean);
  assert.ok(!serialized.includes(f.password));
  for (const secret of secrets) assert.ok(!serialized.includes(secret));
  await value.close();
  const bytes = fs.readFileSync(path.join(f.root, "cache.sqlite"));
  assert.ok(!bytes.includes(Buffer.from(f.password)));
  for (const secret of secrets) assert.ok(!bytes.includes(Buffer.from(secret)));
}));

test("editor compatibility keeps a pending draft through refresh, offline restart and a later supported sync", () => scoped(async ({ original, store, a, client, connect }) => {
  const credentialStore = createMemoryCredentialStore(), changes = [];
  let minimum, online = true;
  const fetchImpl = async (url, options) => {
    assert.equal(options.headers[EDITOR_PROTOCOL_HEADER], String(EDITOR_PROTOCOL));
    if (!online) throw new Error("Simulated offline restart");
    if (options.method === "POST" && url.endsWith("/changes")) changes.push(options.body);
    const response = await fetch(url, options);
    if (!response.ok || !url.endsWith("/auth/me") || minimum === undefined) return response;
    const data = await response.json();
    return Response.json({ ...data, minimumEditorProtocol: minimum }, { status: response.status });
  };
  const first = client({ credentialStore, fetchImpl });
  await connect(first);
  await first.editExistingObject("page", original.id, page("Kept pending through update"));

  minimum = EDITOR_PROTOCOL + 1;
  const blocked = await first.refresh();
  assert.equal(blocked.editorUpdateRequired, true);
  assert.equal(blocked.connection, "online");
  assert.equal(blocked.readOnlySession, false);
  assert.equal((await first.getObject("page", original.id)).data.title, "Kept pending through update");
  await assert.rejects(first.editExistingObject("page", original.id, page("Do not replace pending")), denied(EDITOR_UPDATE_REQUIRED));
  await assert.rejects(first.sync(), denied(EDITOR_UPDATE_REQUIRED));
  assert.equal(changes.length, 0);
  assert.equal(store.getObject(a.token, "page", original.id).data.title, "Original");
  await first.close();

  online = false;
  const reopened = client({ credentialStore, fetchImpl });
  assert.equal((await reopened.status()).editorUpdateRequired, true);
  await assert.rejects(reopened.refresh(), denied("offline"));
  assert.equal((await reopened.status()).pending, 1);
  assert.equal((await reopened.getObject("page", original.id)).data.title, "Kept pending through update");
  online = true;
  minimum = EDITOR_PROTOCOL;
  assert.equal((await reopened.sync()).editorUpdateRequired, false);
  assert.equal(changes.length, 1);
  assert.equal((await reopened.status()).pending, 0);
  assert.equal(store.getObject(a.token, "page", original.id).data.title, "Kept pending through update");
}));

test("server refusal between the compatibility read and write preserves the exact retry payload", () => scoped(async ({ original, store, a, client, connect }) => {
  const changes = [];
  let rejectWrite = true;
  const fetchImpl = (url, options) => {
    if (options.method === "POST" && url.endsWith("/changes")) {
      changes.push(options.body);
      if (rejectWrite) return Promise.resolve(Response.json({ error: { code: EDITOR_UPDATE_REQUIRED } }, { status: 409 }));
    }
    return fetch(url, options);
  };
  const value = client({ fetchImpl });
  await connect(value);
  await value.editExistingObject("page", original.id, page("Exact sealed retry"));
  await assert.rejects(value.sync(), denied(EDITOR_UPDATE_REQUIRED));
  assert.equal((await value.status()).editorUpdateRequired, true);
  assert.equal((await value.status()).pending, 1);
  assert.equal(store.getObject(a.token, "page", original.id).data.title, "Original");
  rejectWrite = false;
  await value.sync();
  assert.equal((await value.status()).editorUpdateRequired, false);
  assert.equal(changes.length, 2);
  assert.equal(changes[0], changes[1]);
  assert.equal(store.getObject(a.token, "page", original.id).data.title, "Exact sealed retry");
}));

test("remembered desktop credentials renew after a restart, survive a transient failure, and revoke at logout", async () => {
  let clock = Date.now();
  await scoped(async ({ f, a, store, original, address, client }) => {
    const input = { baseUrl: address.url, username: a.user.username, password: f.password, rememberDesktop: true };
    await assert.rejects(client().connect(input), denied("desktop_renewal_unavailable"));
    const memory = createMemoryCredentialStore(); let deviceToken;
    const credentialStore = { ...memory, supportsDesktopRenewal: true,
      async set(key, value) { deviceToken = value.deviceToken; await memory.set(key, value); } };
    const first = client({ credentialStore });
    const state = await first.connect(input);
    assert.equal(state.desktopRenewal, true);
    assert.match(deviceToken, /^w1_/);
    await first.close();
    const unsupported = client({ credentialStore: memory });
    assert.equal((await unsupported.status()).connection, "authentication-required");
    await unsupported.close();

    clock += 13 * 60 * 60 * 1000;
    let failRenewal = true;
    const reopened = client({ credentialStore, fetchImpl: (url, options) => failRenewal && String(url).endsWith("/auth/refresh")
      ? Promise.resolve(new Response("{}", { status: 503 })) : fetch(url, options) });
    assert.equal((await reopened.status()).desktopRenewal, true);
    await assert.rejects(reopened.refresh(), denied("service_error"));
    assert.equal((await reopened.status()).desktopRenewal, true);
    failRenewal = false;
    assert.equal((await reopened.refresh()).readOnlySession, false);
    await reopened.editExistingObject("page", original.id, page("Restored editing"));
    await reopened.sync();
    assert.equal((await reopened.getObject("page", original.id)).data.title, "Restored editing");
    clock += 13 * 60 * 60 * 1000;
    assert.equal((await reopened.disconnect()).remoteLogoutConfirmed, true);
    assert.throws(() => store.refresh(deviceToken), denied("authentication_required"));
  }, { clock: () => clock });
});

test("reader sends a version-bound report while only editors can retrieve its contact over HTTP", () => scoped(async ({ f, a, address, store, client, connect }) => {
  const creation = store.createObject(a.token, { kind: "species", id: "fixture-owl", data: species() });
  const readerUser = await store.createUser(a.token, { username: "reader-issue", displayName: "Issue reporter", role: "reader", password: f.password });
  const reader = client({ filename: path.join(f.root, "reader.sqlite") });
  const status = await connect(reader, address.url, f.password, readerUser.username);
  const input = { requestId: randomUUID(), expectedRevision: creation.revision, contactEmail: "issue-contact@example.org", message: "Falsche Bildbeschreibung" };
  await assert.rejects(reader.submitSpeciesIssue(creation.id, input), error => error.status === 404);
  store.approveObject(a.token, "species", creation.id, { expectedRevision: creation.revision });
  await assert.rejects(reader.submitSpeciesIssue(creation.id, input, { requiredBinding: { baseUrl: address.url,
    projectId: status.projectId, userId: a.user.id } }), denied("species_issue_binding_changed"));
  await assert.rejects(reader.submitSpeciesIssue(creation.id, { ...input, contactEmail: "" }), denied("issue_contact_required"));
  await assert.rejects(reader.submitSpeciesIssue(creation.id, { ...input, expectedRevision: randomUUID() }), denied("species_issue_revision_changed"));
  const receipt = await reader.submitSpeciesIssue(creation.id, input);
  assert.deepEqual(await reader.submitSpeciesIssue(creation.id, input), receipt);
  assert.deepEqual(Object.keys(receipt).sort(), ["id", "receivedAt", "reportedRevision", "speciesId"]);
  await reader.submitSpeciesIssue(creation.id, { ...input, requestId: randomUUID(), message: "Falscher Bildausschnitt" });
  await assert.rejects(reader.listSpeciesIssues(), denied("forbidden"));
  const readerLogin = await store.login({ username: readerUser.username, password: f.password, scope: "read" });
  const deniedList = await fetch(`${address.url}/api/v1/species/issues`, { headers: { Authorization: `Bearer ${readerLogin.token}` } });
  assert.equal(deniedList.status, 403);
  assert.ok(!(await deniedList.text()).includes(input.contactEmail));
  const editor = client(); await connect(editor);
  assert.equal((await editor.capabilities()).speciesIssueReports, 1);
  const first = await editor.listSpeciesIssues({ limit: 1 });
  assert.match(first.next, /^[A-Za-z0-9_-]{98}$/);
  assert.equal(first.reports[0].contactEmail, input.contactEmail);
  const last = await editor.listSpeciesIssues({ limit: 1, after: first.next });
  assert.notEqual(last.reports[0].id, first.reports[0].id);
  assert.equal(last.next, null);
  assert.ok(!JSON.stringify(store.catalog(readerLogin.token)).includes(input.contactEmail));
}));

test("a reviewed conflict cannot use a different project, person or newly changed writer role", () => scoped(async ({ store, a, b, original, client, connect }) => {
  const requests = [], value = client({ fetchImpl: (url, options) => { requests.push({ url: String(url), method: options?.method || "GET" }); return fetch(url, options); } });
  await connect(value); const status = await value.status();
  await value.editExistingObject("page", original.id, page("Retained local text"));
  const server = store.submitChange(b.token, { changeId: "other-person-server-edit", kind: "page", id: original.id, baseRevision: original.revision, data: page("Confirmed server text") });
  await value.sync(); const conflict = (await value.listConflicts())[0];
  const requiredBinding = { baseUrl: status.baseUrl, projectId: status.projectId, userId: a.user.id, role: "admin" };
  for (const changed of [{ projectId: "different-project" }, { userId: "different-person" }, { baseUrl: "https://different.example.org" }]) {
    await assert.rejects(value.resolveConflict(conflict.id, { strategy: "current", expectedRevision: server.object.revision, requiredBinding: { ...requiredBinding, ...changed } }), denied("conflict_review_changed"));
  }
  store.updateUser(b.token, a.user.id, { role: "contributor", expectedVersion: store.me(a.token).version });
  await assert.rejects(value.resolveConflict(conflict.id, { strategy: "current", expectedRevision: server.object.revision, requiredBinding }), denied("conflict_review_changed"));
  assert.equal(requests.filter((request) => request.method === "POST" && /\/conflicts\/.*\/resolve$/.test(request.url)).length, 0);
  assert.equal(store.getObject(b.token, "page", original.id).data.title, "Confirmed server text");
  assert.equal((await value.listConflicts()).length, 1); assert.equal((await value.getObject("page", original.id)).data.title, "Retained local text");
}));

test("reading server state recovers a lost conflict-resolution acknowledgement without sending another change", () => scoped(async ({ store, a, b, original, client, connect }) => {
  let lose = true; const requests = [], value = client({ fetchImpl: async (url, options) => {
    requests.push({ url: String(url), method: options?.method || "GET" }); const response = await fetch(url, options);
    if (lose && options?.method === "POST" && /\/conflicts\/.*\/resolve$/.test(String(url))) { lose = false; throw new Error("Synthetic lost resolution response"); }
    return response;
  } });
  await connect(value); await value.editExistingObject("page", original.id, page("Retained local text"));
  store.submitChange(b.token, { changeId: "foreign-edit-before-lost-resolution", kind: "page", id: original.id, baseRevision: original.revision, data: page("Foreign text") });
  await value.sync(); const conflict = (await value.listConflicts())[0];
  await assert.rejects(value.resolveConflict(conflict.id, { strategy: "merged", data: page("Human reviewed target") }), denied("offline"));
  const committed = store.getObject(a.token, "page", original.id); assert.equal(committed.data.title, "Human reviewed target");
  assert.equal((await value.listConflicts())[0].resolvedAt, null); const before = requests.length;
  await value.refresh();
  assert.ok((await value.listConflicts())[0].resolvedAt, "a read refresh must expose an already decided server conflict");
  assert.ok(requests.slice(before).every((entry) => entry.method === "GET"));
  assert.equal((await value.getObject("page", original.id)).data.title, "Retained local text");
  const rebased = await value.resolveConflict(conflict.id, { strategy: "merged", expectedRevision: committed.revision, data: page("Explicitly rebased target") });
  assert.equal(rebased.localPending, true); assert.equal(store.getObject(a.token, "page", original.id).revision, committed.revision);
}));

test("a late conflict read cannot undo another local writer's decision", async (t) => {
  for (const method of ["refresh", "sync"]) await t.test(method, () => scoped(async ({ f, store, b, original, client, connect }) => {
    let peer, intercept = false, conflict;
    const value = client({ fetchImpl: async (url, options) => {
      const response = await fetch(url, options);
      if (intercept && (!options?.method || options.method === "GET") && String(url).endsWith(`/conflicts/${conflict.id}`)) {
        intercept = false;
        const resolved = store.resolveConflict(b.token, conflict.id, {
          strategy: "merged", data: page("Reviewed resolution"), expectedRevision: conflict.currentRevision,
        });
        peer.resolve(peer.active().id, conflict.id, resolved);
      }
      return response;
    } });
    await connect(value); await value.editExistingObject("page", original.id, page("Local conflict"));
    store.submitChange(b.token, { changeId: "server-before-local-resolution-race", kind: "page", id: original.id, baseRevision: original.revision, data: page("Server version") });
    await value.sync(); conflict = (await value.listConflicts())[0];
    try {
      peer = createSharedProjectClientStore({ filename: path.join(f.root, "cache.sqlite"), localStorageConfirmed: true }); intercept = true;
      await value[method](); assert.equal(intercept, false);
      assert.deepEqual(await value.listConflicts(), []);
      assert.equal((await value.status()).pending, 0);
      assert.equal((await value.getObject("page", original.id)).data.title, "Reviewed resolution");
      assert.equal(store.getObject(b.token, "page", original.id).data.title, "Reviewed resolution");
    } finally { peer?.close(); }
  }));
});

test("offline existing edits coalesce safely and replay after reconnection; absent objects cannot be created", () => scoped(async ({ store, a, original, client, connect }) => {
  let offline = false;
  const value = client({ fetchImpl: async (...args) => { if (offline) throw new Error("synthetic unreachable network"); return fetch(...args); } });
  await connect(value); offline = true;
  await value.editExistingObject("page", original.id, page("First offline edit"));
  await value.editExistingObject("page", original.id, page("Second offline edit"));
  assert.equal((await value.status()).pending, 1);
  await assert.rejects(value.editExistingObject("page", "absent", page()), denied("object_not_cached"));
  await assert.rejects(value.sync(), denied("offline"));
  assert.equal((await value.getObject("page", original.id)).data.title, "Second offline edit");
  offline = false; await value.sync();
  assert.equal(store.getObject(a.token, "page", original.id).data.title, "Second offline edit");
  assert.equal(store.getObject(a.token, "page", original.id).ordinal, 2);
  assert.equal((await value.status()).pending, 0);
}));

test("lost response after committed write plus later edits survive restart and keep exact request identity", () => scoped(async ({ store, a, original, client, connect }) => {
  const credentials = createMemoryCredentialStore(), sent = [];
  let lose = true;
  const transport = async (url, options) => {
    const result = await fetch(url, options);
    if (url.endsWith("/changes")) {
      sent.push(options.body);
      if (lose) { lose = false; await result.text(); throw new Error("lost committed response"); }
    }
    return result;
  };
  const first = client({ credentialStore: credentials, fetchImpl: transport }); await connect(first);
  await first.editExistingObject("page", original.id, page("First committed"));
  await assert.rejects(first.sync(), denied("offline"));
  assert.equal(store.getObject(a.token, "page", original.id).ordinal, 2);
  await first.editExistingObject("page", original.id, page("Own follow-up one"));
  await first.editExistingObject("page", original.id, page("Own follow-up final"));
  assert.equal((await first.status()).pending, 2); await first.close();
  const reopened = client({ credentialStore: credentials, fetchImpl: transport });
  assert.equal((await reopened.status()).pending, 2);
  await reopened.sync();
  assert.equal(sent[0], sent[1]);
  assert.notEqual(JSON.parse(sent[1]).changeId, JSON.parse(sent[2]).changeId);
  assert.notEqual(JSON.parse(sent[1]).baseRevision, JSON.parse(sent[2]).baseRevision);
  assert.equal(store.getObject(a.token, "page", original.id).ordinal, 3);
  assert.equal(store.getObject(a.token, "page", original.id).data.title, "Own follow-up final");
  assert.equal((await reopened.listConflicts()).length, 0);
  assert.equal((await reopened.status()).pending, 0);
}));

test("foreign edits preserve server and local versions across restart and require deliberate conflict resolution", () => scoped(async ({ store, b, original, client, connect }) => {
  const credentials = createMemoryCredentialStore(), value = client({ credentialStore: credentials }); await connect(value);
  await value.editExistingObject("page", original.id, page("Local branch"));
  store.submitChange(b.token, { kind: "page", id: original.id, changeId: "foreign-change", baseRevision: original.revision, data: page("Foreign branch") });
  const status = await value.sync(); assert.equal(status.conflicts, 1);
  const conflict = (await value.listConflicts())[0];
  assert.equal(conflict.current.title, "Foreign branch"); assert.equal(conflict.proposed.title, "Local branch");
  await value.close();
  const reopened = client({ credentialStore: credentials });
  assert.equal((await reopened.listConflicts())[0].proposed.title, "Local branch");
  const resolved = await reopened.resolveConflict(conflict.id, { strategy: "merged", data: page("Human merged text") });
  assert.equal(resolved.data.title, "Human merged text");
  assert.equal((await reopened.status()).pending, 0); assert.equal((await reopened.status()).conflicts, 0);
  assert.equal(store.getConflict(b.token, conflict.id).resolution, "merged");
}));

test("follow-up drafts behind a genuine conflict are preserved and cannot silently undo a resolution", () => scoped(async ({ store, b, original, client, connect }) => {
  let blockChanges = true;
  const value = client({ fetchImpl: async (url, options) => {
    if (url.endsWith("/changes") && blockChanges) throw new Error("synthetic request uncertainty");
    return fetch(url, options);
  } }); await connect(value);
  await value.editExistingObject("page", original.id, page("Initial local version"));
  await assert.rejects(value.sync(), denied("offline"));
  await value.editExistingObject("page", original.id, page("Further local version"));
  store.submitChange(b.token, { kind: "page", id: original.id, changeId: "foreign-follow-up", baseRevision: original.revision, data: page("Foreign text") });
  blockChanges = false; await value.sync();
  const conflict = (await value.listConflicts())[0]; assert.equal(conflict.localVersions.length, 2);
  await assert.rejects(value.resolveConflict(conflict.id, { strategy: "current" }), denied("followup_decision_required"));
  assert.equal((await value.status()).pending, 2);
  await value.resolveConflict(conflict.id, { strategy: "merged", data: page("All versions considered") });
  await value.sync();
  assert.equal((await value.status()).pending, 0); assert.equal((await value.status()).conflicts, 0);
  assert.equal(store.getObject(b.token, "page", original.id).data.title, "All versions considered");
}));

test("role loss and account blocking preserve pending work and remove access to unapproved cached drafts", () => scoped(async ({ store, a, b, original, client, connect }) => {
  const draft = store.createObject(a.token, { kind: "page", id: "unapproved-private", data: page("Unapproved") });
  const value = client(); await connect(value);
  await value.editExistingObject("page", draft.id, page("Unsent local work"));
  store.updateUser(b.token, a.user.id, { expectedVersion: 1, role: "reader" });
  await assert.rejects(value.sync(), denied("forbidden"));
  assert.equal((await value.status()).pending, 1);
  assert.deepEqual((await value.list()).map((entry) => entry.id), [original.id]);
  await assert.rejects(value.getObject("page", draft.id), denied("object_not_cached"));
  await assert.rejects(value.editExistingObject("page", original.id, page()), denied("forbidden"));
  store.updateUser(b.token, a.user.id, { expectedVersion: 2, blocked: true });
  await assert.rejects(value.sync(), denied("authentication_required"));
  assert.equal((await value.status()).pending, 1); assert.equal((await value.status()).connection, "authentication-required");
  assert.deepEqual(await value.list(), []);
}));

test("session refresh is honestly read-only; desktop writes wait for full login", async () => {
  let clock = Date.now();
  await scoped(async ({ store, a, original, client, connect }) => {
    const value = client(); await connect(value);
    await value.editExistingObject("page", original.id, page("Awaiting renewed login"));
    clock += 13 * 60 * 60 * 1000;
    await assert.rejects(value.sync(), denied("forbidden"));
    assert.equal((await value.status()).readOnlySession, true); assert.equal((await value.status()).pending, 1);
    await connect(value); await value.sync();
    assert.equal((await value.status()).pending, 0);
    const currentLogin = await store.login({ username: a.user.username, password: "wrong fixture" }).catch(() => null);
    assert.equal(currentLogin, null);
  }, { clock: () => clock });
});

test("server/project switch never sends another project's pending edits or credentials", () => scoped(async ({ f, store, a, original, client, connect, address }) => {
  const other = fixture(); let adapter;
  try {
    const second = await other.initialized();
    const secondObject = second.store.createObject(second.a.token, { kind: "page", id: original.id, data: page("Different project") });
    adapter = createSharedProjectHttp({ store: second.store }); const target = await adapter.listen();
    const sent = [], value = client({ fetchImpl: async (url, options) => { if (url.endsWith("/changes")) sent.push(url); return fetch(url, options); } });
    const firstStatus = await connect(value);
    await value.editExistingObject("page", original.id, page("First project's pending draft"));
    const secondStatus = await value.connect({ baseUrl: target.url, username: second.a.user.username, password: other.password });
    assert.notEqual(firstStatus.projectId, secondStatus.projectId); assert.equal(secondStatus.pending, 0); assert.equal(secondStatus.otherProjectPending, 1);
    assert.deepEqual(await value.backupProjectIds(), [firstStatus.projectId, secondStatus.projectId].sort());
    assert.equal((await value.getObject("page", original.id)).data.title, "Different project");
    await value.sync(); assert.equal(sent.length, 0);
    assert.equal(second.store.getObject(second.a.token, "page", original.id).revision, secondObject.revision);
    await value.connect({ baseUrl: address.url, username: a.user.username, password: f.password });
    assert.equal((await value.status()).pending, 1); await value.sync();
    assert.deepEqual(sent, [`${address.url}/api/v1/changes`]);
    assert.equal(store.getObject(a.token, "page", original.id).data.title, "First project's pending draft");
    await value.disconnect(); assert.deepEqual(await value.backupProjectIds(), [firstStatus.projectId, secondStatus.projectId].sort());
  } finally { if (adapter) await adapter.close(); other.cleanup(); }
}));

test("redirects never forward Bearer; nonlocal HTTP and unsafe URLs are rejected", () => scoped(async ({ client, connect, a, f }) => {
  let calls = 0, redirect = false;
  const value = client({ fetchImpl: async (url, options) => {
    calls++;
    if (redirect) { assert.equal(options.redirect, "manual"); return new Response("{}", { status: 302, headers: { Location: "https://untrusted.example.org/" } }); }
    return fetch(url, options);
  } }); await connect(value); const before = calls; redirect = true;
  await assert.rejects(value.sync(), denied("redirect_rejected")); assert.equal(calls, before + 1);
  for (const baseUrl of ["http://example.org/", "file:///C:/private", "https://user:password@example.org/", "https://example.org/path"]) {
    await assert.rejects(value.connect({ baseUrl, username: a.user.username, password: f.password }), denied("unsafe_server"));
  }
  const secureDefault = client({ filename: path.join(f.root, "secure-default.sqlite"), allowLoopbackHttp: false });
  await assert.rejects(connect(secureDefault), denied("unsafe_server"));
}));

test("close aborts an active request, joins writers, preserves uncertainty, and never recreates the cache", () => scoped(async ({ f, original, client, connect }) => {
  const credentials = createMemoryCredentialStore();
  let pendingResolve, release, block = false;
  const started = new Promise((resolve) => { pendingResolve = resolve; });
  const value = client({ credentialStore: credentials, fetchImpl: async (url, options) => {
    if (!block || !url.endsWith("/changes")) return fetch(url, options);
    pendingResolve();
    return new Promise((resolve, reject) => {
      release = () => resolve(new Response("{}", { status: 500 }));
      options.signal.addEventListener("abort", () => reject(new Error("synthetic aborted request")), { once: true });
    });
  } }); await connect(value);
  await value.editExistingObject("page", original.id, page("Still pending after close")); block = true;
  const sync = value.sync(); const rejected = assert.rejects(sync, denied("client_closed"));
  await started; await value.close(); await rejected;
  const filename = path.join(f.root, "cache.sqlite"), before = fs.readFileSync(filename);
  release(); await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fs.readFileSync(filename), before);
  await assert.rejects(value.editExistingObject("page", original.id, page()), denied("client_closed"));
  await assert.rejects(value.status(), denied("client_closed"));
  const reopened = client({ credentialStore: credentials }); assert.equal((await reopened.status()).pending, 1);
  await reopened.sync(); assert.equal((await reopened.status()).pending, 0);
  const db = new DatabaseSync(filename, { readOnly: true });
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM queue WHERE state='applied'").get().n, 1); } finally { db.close(); }
}));

test("a conflict resolved on another device stays explicit locally and can be rebased without losing drafts", () => scoped(async ({ store, b, original, client, connect }) => {
  const value = client(); await connect(value);
  await value.editExistingObject("page", original.id, page("Local version"));
  const changed = store.submitChange(b.token, { changeId: "other-device-change", kind: "page", id: original.id, baseRevision: original.revision, data: page("Other device") });
  await value.sync(); const conflict = (await value.listConflicts())[0];
  store.resolveConflict(b.token, conflict.id, { expectedRevision: changed.object.revision, strategy: "current" });
  await value.sync(); assert.ok((await value.listConflicts())[0].resolvedAt);
  await assert.rejects(value.resolveConflict(conflict.id, { strategy: "merged" }), denied("invalid_resolution"));
  assert.equal((await value.status()).pending, 1);
  await value.resolveConflict(conflict.id, { strategy: "merged", data: page("Explicit local rebase") });
  assert.equal((await value.status()).pending, 1);
  await value.sync(); assert.equal((await value.status()).pending, 0);
  assert.equal(store.getObject(b.token, "page", original.id).data.title, "Explicit local rebase");
}));

test("two actual desktop-client processes share a private credential facade and resume the persisted offline queue", () => scoped(async ({ f, a, store, address, original }) => {
  const credentials = new Map(), workerPath = fileURLToPath(new URL("client-worker.mjs", import.meta.url));
  async function invoke(command) {
    const child = fork(workerPath, [f.root], { execArgv: ["--no-warnings"], windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const result = new Promise((resolve, reject) => {
      child.on("message", (message) => {
        if (message.rpc) {
          const { id, operation, key, value } = message.rpc;
          if (operation === "set") credentials.set(key, value);
          if (operation === "delete") credentials.delete(key);
          child.send({ reply: { id, value: operation === "get" ? credentials.get(key) ?? null : null } });
        } else if (message.ready) child.send({ command });
        else if (message.done) resolve(message.done);
        else if (message.failure) reject(new Error(`Synthetic client worker failed: ${message.failure.code}`));
      });
      child.once("error", reject);
      child.once("exit", (code) => { if (code !== 0) reject(new Error(`Synthetic client worker exit: ${code}`)); });
    });
    const exited = once(child, "exit");
    try { const value = await result; assert.equal((await exited)[0], 0); return value; }
    finally { if (child.exitCode === null) { child.kill(); await exited; } }
  }
  const before = await invoke({ mode: "edit", baseUrl: address.url, username: a.user.username, password: f.password });
  assert.equal(before.pending, 1);
  const after = await invoke({ mode: "sync" }); assert.equal(after.pending, 0);
  assert.equal(store.getObject(a.token, "page", original.id).data.title, "Process-persisted offline edit");
  assert.ok(!JSON.stringify([before, after]).includes(f.password));
}));

test("media attribution survives HTTP, desktop cache, editing, sync and approved catalog unchanged", () => scoped(async ({ store, a, client, connect }) => {
  const data = species(), attribution = "Synthetic author, CC BY-NC 4.0 — https://source.example.org/original";
  data.media.portrait = { id: "portrait-license", url: "https://media.example.org/portrait.webp", attribution };
  const created = store.createObject(a.token, { kind: "species", id: data.id, data });
  const value = client(); await connect(value);
  const cached = await value.getObject("species", created.id);
  assert.equal(cached.data.media.portrait.attribution, attribution);
  cached.data.commonName = "Updated fixture name";
  await value.editExistingObject("species", created.id, cached.data); await value.sync();
  const updated = store.getObject(a.token, "species", created.id);
  store.approveObject(a.token, "species", created.id, { expectedRevision: updated.revision });
  assert.equal(store.catalog(a.token).species[0].media.portrait.attribution, attribution);
}));

test("repeated full desktop sign-in reuses one device registration; disconnect revokes its persistent access", () => scoped(async ({ store, a, client, connect }) => {
  const value = client();
  await connect(value); await connect(value); await connect(value);
  const devices = store.devices(a.token); assert.equal(devices.length, 1);
  const disconnected = await value.disconnect(); assert.equal(disconnected.remoteLogoutConfirmed, true);
  assert.equal(store.devices(a.token)[0].revoked, true);
  assert.equal((await value.status()).connection, "disconnected");
  assert.deepEqual(await value.list(), []);
}));

function approvalRecord() {
  return { type: "fn-species-record", schemaVersion: 1, id: "approval-owl",
    input: { german: "Freigabekauz", english: "Approval owl", genus: "Strix", species: "approval", size: "20 cm", weight: "400 g", life_expectancy: "10 Jahre" },
    generated: { URLSlug: "approval-owl", privateOriginal: "Retained private original" }, taxonomyOverride: null, assessmentBinding: 123,
    assets: { assetName: "Freigabekauz", files: {}, overrides: {}, credits: null, portraitMetadata: { prompt: "Private original prompt" } },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
}

test("rubric edits stay queued on older services and only active content reaches a paired reader after approval", () => scoped(async ({ f, store, a, client, connect }) => {
  const data = approvalRecord();
  data.editorial.sections = [
    { id: "habitat", title: "Lebensraum", text: "Alte veröffentlichte Fassung", intentionallyEmpty: false },
    { id: "food", title: "Nahrung", text: "Erhaltener Nahrungstext", intentionallyEmpty: false },
  ];
  const created = store.createObject(a.token, { kind: "species", id: data.id, data });
  store.approveObject(a.token, "species", data.id, { expectedRevision: created.revision });
  const mobile = await store.login({ username: a.user.username, password: f.password, deviceLabel: "Rubriken-Leser" });
  const reader = store.refresh(mobile.device.token).token;
  let olderService = true, writeCount = 0;
  const value = client({ fetchImpl: async (url, options) => {
    if (String(url).endsWith("/changes") && options.method === "POST") writeCount++;
    const response = await fetch(url, options);
    if (!olderService || !String(url).endsWith("/capabilities")) return response;
    const capabilities = await response.json(); delete capabilities.speciesRubrics;
    return Response.json(capabilities);
  } });
  await connect(value);
  const next = { ...data, editorialRubrics: {
    habitat: { state: "in-preparation", text: "Interner Entwurf Lebensraum" },
    migration: { state: "active", text: "Neuer Text über Zugverhalten" },
    features: { state: "not-relevant", text: "Interner Hinweis Besonderheiten" },
  } };
  await value.editExistingObject("species", data.id, next);
  await assert.rejects(value.sync(), denied("species_rubrics_server_required"));
  assert.equal(writeCount, 0);
  assert.equal((await value.status()).pending, 1);
  olderService = false;
  await value.sync();
  const updated = store.getObject(a.token, "species", data.id);
  assert.deepEqual(updated.data.editorialRubrics, next.editorialRubrics);
  assert.equal(store.getObject(reader, "species", data.id).revision, created.revision);
  store.approveObject(a.token, "species", data.id, { expectedRevision: updated.revision });
  const readable = [
    store.getObject(reader, "species", data.id).data.editorial.sections,
    store.listObjects(reader).find(object => object.id === data.id).data.editorial.sections,
    store.objectPage(reader, { kind: "species" }).objects[0].data.editorial.sections,
    store.catalog(reader).species[0].sections,
    store.readerCatalog(reader).species[0].content.sections,
  ];
  for (const sections of readable) {
    const json = JSON.stringify(sections);
    assert.match(json, /Neuer Text über Zugverhalten/);
    assert.match(json, /Erhaltener Nahrungstext/);
    assert.doesNotMatch(json, /Lebensraum|Interner|Besonderheiten/);
  }
  assert.doesNotMatch(JSON.stringify(store.getObject(reader, "species", data.id)), /editorialRubrics|Interner/);
}));
async function approvalScoped(fn) {
  return scoped(async (context) => {
    const { f, store, a, client, connect } = context, created = store.createObject(a.token, { kind: "species", id: "approval-owl", data: approvalRecord() });
    let beforeFetch = null, afterFetch = null; const requests = [];
    const value = client({ fetchImpl: async (url, options) => {
      requests.push({ url, method: options.method || "GET", body: options.body });
      if (beforeFetch) await beforeFetch(url, options);
      const response = await fetch(url, options);
      return afterFetch ? await afterFetch(url, options, response) || response : response;
    } }); await connect(value);
    const status = await value.status(), input = { expectedRevision: created.revision, expectedDataHash: digest(objectJson(created.data)),
      requiredBinding: { baseUrl: status.baseUrl, projectId: status.projectId, userId: status.user.id, role: status.user.role } };
    const other = createSharedProjectClientStore({ filename: path.join(f.root, "cache.sqlite"), localStorageConfirmed: true });
    const bindingId = other.active().id;
    try {
      await fn({ ...context, value, other, bindingId, input, created, requests,
        beforeFetch: (hook) => { beforeFetch = hook; }, afterFetch: (hook) => { afterFetch = hook; },
        approve: (overrides = {}) => value.approveObject("species", created.id, { ...input, ...overrides }) });
    } finally { beforeFetch = null; afterFetch = null; other.close(); }
  });
}

test("the bound current species read bypasses cached edits and requires a full authorized account", () => approvalScoped(async ({
  store, a, b, original, value, created, input, beforeFetch, afterFetch,
}) => {
  const objectPath = `/objects/species/${created.id}`;
  const requiredBinding = { ...input.requiredBinding, userVersion: (await value.status()).user.version };
  const observed = [];
  beforeFetch((url, { method, headers }) => {
    if (url.endsWith(objectPath)) observed.push({ method, cache: headers["Cache-Control"] });
  });
  const local = structuredClone(created.data);
  local.input.weight = "499 g";
  await value.editExistingObject("species", created.id, local);
  const remote = { ...created.data, editorialRubrics: { habitat: { state: "in-preparation", text: "Serverseitiger Fachentwurf" } } };
  store.submitChange(b.token, { changeId: "current-species-rubric", kind: "species", id: created.id, baseRevision: created.revision, data: remote });
  const expected = store.getObject(a.token, "species", created.id);
  const fresh = await value.readCurrentSpecies(created.id, { requiredBinding });
  assert.equal(fresh.revision, expected.revision);
  assert.deepEqual(fresh.data, expected.data);
  assert.equal((await value.getObject("species", created.id)).data.input.weight, local.input.weight);
  assert.equal((await value.status()).pending, 1);
  assert.equal((await value.readCurrentPage(original.id, { requiredBinding })).id, original.id);
  assert.deepEqual(observed, [{ method: "GET", cache: "no-cache" }]);

  await assert.rejects(value.readCurrentSpecies("../page", { requiredBinding }), denied("invalid_object"));
  await assert.rejects(value.readCurrentSpecies(created.id, { requiredBinding: { ...requiredBinding, userId: b.user.id } }), denied("import_project_changed"));
  assert.equal(observed.length, 1);
  afterFetch((url) => url.endsWith(objectPath) ? Response.json(store.getObject(a.token, "page", original.id)) : undefined);
  await assert.rejects(value.readCurrentSpecies(created.id, { requiredBinding }), denied("invalid_response"));
  afterFetch(null);

  const publisher = store.updateUser(b.token, a.user.id, { role: "publisher", expectedVersion: requiredBinding.userVersion });
  const asPublisher = { ...requiredBinding, role: "publisher", userVersion: publisher.version };
  assert.equal((await value.readCurrentSpecies(created.id, { requiredBinding: asPublisher })).revision, expected.revision);
  const contributor = store.updateUser(b.token, a.user.id, { role: "contributor", expectedVersion: publisher.version });
  await assert.rejects(value.readCurrentSpecies(created.id, { requiredBinding: { ...requiredBinding, role: "contributor", userVersion: contributor.version } }), denied("forbidden"));
  assert.equal(observed.length, 3);
}));

for (const phase of ["auth/me", "capabilities"]) {
  test(`bound species approval rejects a second-cache draft added during ${phase} before any approval POST`, () => approvalScoped(async ({ store, a, value, other, bindingId, created, requests, beforeFetch, approve }) => {
    beforeFetch((url) => {
      if (!url.endsWith(`/${phase}`)) return;
      beforeFetch(null); const next = structuredClone(created.data); next.input.weight = "499 g";
      other.edit(bindingId, "species", created.id, next);
    });
    await assert.rejects(approve(), denied("pending_review"));
    assert.equal(requests.filter(({ url, method }) => method === "POST" && url.endsWith("/approve")).length, 0);
    assert.equal((await value.status()).pending, 1); assert.equal(store.getObject(a.token, "species", created.id).approval, "draft");
    assert.equal(other.get(bindingId, "species", created.id).data.input.weight, "499 g");
  }));
}

test("bound species approval atomically rejects a still-releasing role change immediately before POST", () => approvalScoped(async ({ store, a, b, created, beforeFetch, approve }) => {
  let changedRole = false;
  beforeFetch((url) => {
    if (!url.endsWith("/approve")) return;
    beforeFetch(null); store.updateUser(b.token, a.user.id, { role: "publisher", expectedVersion: store.me(a.token).version }); changedRole = true;
  });
  await assert.rejects(approve(), denied("approval_review_changed")); assert.equal(changedRole, true);
  assert.equal(store.getObject(b.token, "species", created.id).approval, "draft");
}));

test("bound species approval validates full hash, revision and all scope fields without any approval writes", () => approvalScoped(async ({ requests, input, approve }) => {
  for (const overrides of [{ expectedDataHash: "0".repeat(64) }, { expectedRevision: "different-revision" },
    ...[{ projectId: "other-project" }, { userId: "other-person" }, { baseUrl: "https://other.example.org" }, { role: "publisher" }]
      .map((changed) => ({ requiredBinding: { ...input.requiredBinding, ...changed } }))]) {
    await assert.rejects(approve(overrides), denied("approval_review_changed"));
  }
  assert.equal(requests.filter(({ url, method }) => method === "POST" && url.endsWith("/approve")).length, 0);
}));

test("bound species approval requires fresh compatible authenticated capability evidence before every POST", async (t) => {
  for (const support of ["missing-endpoint", "missing-flag", "old-flag", "wrong-person"]) await t.test(support, () => approvalScoped(async ({ store, a, created, requests, afterFetch, approve }) => {
    afterFetch(async (url, _options, response) => {
      if (!url.endsWith("/capabilities")) return;
      if (support === "missing-endpoint") return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
      const data = await response.json();
      if (support === "missing-flag") delete data.boundSpeciesApproval;
      else if (support === "old-flag") data.boundSpeciesApproval = 0;
      else data.user.id = "different-person";
      return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    await assert.rejects(approve(), denied(support === "wrong-person" ? "approval_review_changed" : "approval_binding_server_required"));
    assert.equal(requests.filter(({ url, method }) => method === "POST" && url.endsWith("/approve")).length, 0);
    assert.equal(store.getObject(a.token, "species", created.id).approval, "draft");
  }));
});

test("bound species approval leaves unrelated queued objects untouched and returns the exact reviewed server object", () => approvalScoped(async ({ value, original, created, approve }) => {
  await value.editExistingObject("page", original.id, page("Unrelated retained draft"));
  const result = await approve();
  assert.equal(result.revision, created.revision); assert.equal(result.approvedRevision, created.revision); assert.equal(result.approval, "approved");
  assert.deepEqual(result.data, created.data); assert.equal(result.localPending, false); assert.equal(result.localConflict, false);
  assert.equal(result.internalOnly, true); assert.equal(result.externalPublication, "not-performed");
  assert.equal((await value.status()).pending, 1); assert.equal((await value.getObject("page", original.id)).data.title, "Unrelated retained draft");
}));

test("a new local species draft after the approval commit stays separate from the exact approved server response", () => approvalScoped(async ({ value, other, bindingId, created, afterFetch, approve }) => {
  afterFetch((url) => {
    if (!url.endsWith("/approve")) return;
    afterFetch(null); const next = structuredClone(created.data); next.input.weight = "499 g"; other.edit(bindingId, "species", created.id, next);
  });
  const result = await approve();
  assert.deepEqual(result.data, created.data); assert.equal(result.approvedRevision, created.revision); assert.equal(result.localPending, true);
  assert.equal((await value.getObject("species", created.id)).data.input.weight, "499 g"); assert.equal((await value.status()).pending, 1);
}));

test("a lost committed species-approval response is not retried and normal reads recover the actual approval", () => approvalScoped(async ({ store, a, value, created, requests, afterFetch, approve }) => {
  afterFetch(async (url, _options, response) => {
    if (!url.endsWith("/approve")) return;
    afterFetch(null); await response.text(); throw new Error("Synthetic lost approval response");
  });
  await assert.rejects(approve(), denied("offline"));
  assert.equal(store.getObject(a.token, "species", created.id).approvedRevision, created.revision);
  assert.equal(requests.filter(({ url, method }) => method === "POST" && url.endsWith("/approve")).length, 1);
  await value.refresh(); assert.equal((await value.getObject("species", created.id)).approval, "approved");
  assert.equal(requests.filter(({ url, method }) => method === "POST" && url.endsWith("/approve")).length, 1);
}));

test("a full private cache change during capability reading invalidates the original approval hash", () => approvalScoped(async ({ other, bindingId, created, requests, beforeFetch, approve }) => {
  beforeFetch((url) => {
    if (!url.endsWith("/capabilities")) return;
    beforeFetch(null); const data = structuredClone(created.data); data.generated.privateOriginal = "Different retained private original";
    other.saveObjects(bindingId, [{ ...created, data }]);
  });
  await assert.rejects(approve(), denied("approval_review_changed"));
  assert.equal(requests.filter(({ url, method }) => method === "POST" && url.endsWith("/approve")).length, 0);
}));

test("a newer server revision immediately before approval is rejected without approving the new content", () => approvalScoped(async ({ store, a, b, created, beforeFetch, approve }) => {
  beforeFetch((url) => {
    if (!url.endsWith("/approve")) return;
    beforeFetch(null); const data = structuredClone(created.data); data.input.weight = "480 g";
    store.submitChange(b.token, { changeId: "approval-server-drift", kind: "species", id: created.id, baseRevision: created.revision, data });
  });
  await assert.rejects(approve(), denied("approval_review_changed"));
  const current = store.getObject(a.token, "species", created.id); assert.equal(current.approval, "draft"); assert.equal(current.data.input.weight, "480 g");
}));

test("a fully reviewed publisher can approve, while an unbound full-record client call remains blocked", () => approvalScoped(async ({ store, a, b, value, input, requests, approve }) => {
  await assert.rejects(approve({ expectedDataHash: undefined }), denied("approval_review_changed"));
  assert.equal(requests.filter(({ url, method }) => method === "POST" && url.endsWith("/approve")).length, 0);
  store.updateUser(b.token, a.user.id, { role: "publisher", expectedVersion: store.me(a.token).version }); await value.refresh();
  const result = await approve({ requiredBinding: { ...input.requiredBinding, role: "publisher" } }); assert.equal(result.approval, "approved");
}));

test("an inconsistent approval receipt cannot be reported as a successful reviewed species approval", () => approvalScoped(async ({ created, requests, afterFetch, approve }) => {
  afterFetch(async (url, _options, response) => {
    if (!url.endsWith("/approve")) return;
    afterFetch(null); const data = await response.json(); data.data.generated.privateOriginal = "Unbound response original";
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  await assert.rejects(approve(), denied("invalid_approval_response"));
  assert.equal(requests.filter(({ url, method }) => method === "POST" && url.endsWith("/approve")).length, 1);
  assert.equal(created.data.generated.privateOriginal, "Retained private original");
}));
