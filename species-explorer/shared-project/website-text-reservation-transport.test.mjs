import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { createSharedProjectClient } from "./client.mjs";
import { editorialIntegrationFixture } from "./editorial-integration-fixtures.mjs";
import { ProjectError } from "./errors.mjs";
import { createSharedProjectHttp } from "./http.mjs";
import { fixture } from "./test-fixtures.mjs";
import { fingerprint } from "../page-authoring/contract.mjs";
import { pageAuthoringTargetPath } from "../page-authoring/model.mjs";

const endpoint = "website-text-reservation";
const acquire = () => ({ action: "acquire", operationId: randomUUID(), collectionId: "a".repeat(24), path: "/wildlife/afrika/pantheraleo",
  pageObjectId: `fn-species-page-${"b".repeat(64)}`, pageRevision: randomUUID(), approvalId: randomUUID(), approvalHash: "c".repeat(64),
  speciesId: "pantheraleo", speciesRevision: randomUUID() });
const actorBinding = (baseUrl, projectId, user) => ({ baseUrl, projectId, userId: user.id, role: user.role, userVersion: user.version });
const headersFor = ({ projectId, userId, role, userVersion }) => ({ "X-Shared-Project-Id": projectId, "X-Shared-User-Id": userId,
  "X-Shared-Role": role, "X-Shared-User-Version": String(userVersion) });
const states = { acquire: "reserved", mark: "writing", assert: "writing", cancel: "cancelled" };

async function scoped(run, { supported = true, partialSupported = supported, actualStore = false } = {}) {
  const f = fixture(), clients = [], calls = [], state = {};
  let http;
  try {
    const { store, a, b } = await f.initialized();
    const service = { ...store, websiteTextReservations: supported ? 1 : undefined,
      websiteGalleryPartialReorder: partialSupported ? 1 : undefined, websiteTextReservation(token, input) {
      calls.push({ actorId: store.me(token).id, input });
      if (actualStore) return store.websiteTextReservation(token, input);
      if (state.error) throw new ProjectError(state.error.status, state.error.code, "Synthetic internal message");
      const { operationId, collectionId, path } = input;
      return { operationId, collectionId, path, state: states[input.action] ?? input.outcome, ...state.override };
    } };
    http = createSharedProjectHttp({ store: service });
    const { url } = await http.listen(), binding = actorBinding(url, a.projectId, a.user);
    async function request(resource, { data, token, headers, method = data === undefined ? "GET" : "POST" } = {}) {
      const response = await fetch(`${url}/api/v1/${resource}`, { method, headers: { ...headers,
        ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data === undefined ? {} : { "Content-Type": "application/json" }) },
      body: data === undefined ? undefined : JSON.stringify(data) });
      return { status: response.status, headers: response.headers, body: await response.json() };
    }
    async function client(options, username = a.user.username) {
      const value = createSharedProjectClient({ filename: path.join(f.root, `${randomUUID()}.sqlite`), localStorageConfirmed: true, allowLoopbackHttp: true, ...options });
      clients.push(value);
      const status = await value.connect({ baseUrl: url, username, password: f.password });
      return { value, binding: actorBinding(url, status.projectId, status.user) };
    }
    await run({ f, store, a, b, url, binding, calls, state, request, client });
  } finally {
    for (const client of clients) await client.close();
    if (http) await http.close();
    f.cleanup();
  }
}

test("reservation HTTP requires a full publisher session, current binding and exact action DTO", () => scoped(async ({ f, store, a, url, binding, calls, request }) => {
  const data = acquire(), headers = headersFor(binding);
  assert.equal((await request(endpoint, { data, headers })).status, 401);
  const phone = await store.login({ username: a.user.username, password: f.password, scope: "read" });
  assert.equal((await request(endpoint, { data, headers, token: phone.token })).status, 403);
  await store.createUser(a.token, { username: "fixture-writer", displayName: "Synthetic contributor", password: f.password, role: "contributor" });
  const writer = await store.login({ username: "fixture-writer", password: f.password });
  assert.equal((await request(endpoint, { data, headers: headersFor(actorBinding(url, writer.projectId, writer.user)), token: writer.token })).status, 403);
  assert.equal((await request(endpoint, { data, token: a.token })).body.error.code, "website_text_reservation_binding_changed");
  const withoutApproval = { ...data }; delete withoutApproval.approvalId;
  const { operationId, collectionId, path, approvalId } = data;
  for (const wrong of [{ ...data, ownerId: a.user.id }, { ...data, path: "https://www.fnwildlifetravel.de/wildlife/afrika/pantheraleo" },
    { ...data, action: "assert" }, { ...data, speciesRevision: "c".repeat(64) }, withoutApproval,
    { ...data, approvalId: "F0000000-1234-4321-8000-000000000000" }, { action: "mark", operationId, collectionId, path, approvalId }]) {
    const result = await request(endpoint, { data: wrong, headers, token: a.token });
    assert.equal(result.status, 400); assert.equal(result.body.error.code, "invalid_website_text_reservation");
  }
  assert.equal((await request(endpoint, { token: a.token })).status, 404);
  assert.equal((await request(`${endpoint}?action=acquire`, { data, headers, token: a.token })).status, 400);
  assert.equal(calls.length, 0);
  const capabilities = await request("capabilities", { token: a.token });
  assert.equal(capabilities.body.websiteTextReservations, 1);
  assert.equal(capabilities.body.websiteGalleryPartialReorder, 1);
  const accepted = await request(endpoint, { data, headers, token: a.token });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get("cache-control"), "no-store");
  assert.deepEqual(accepted.body, { operationId: data.operationId, collectionId: data.collectionId, path: data.path, state: "reserved" });
  assert.deepEqual(calls, [{ actorId: a.user.id, input: data }]);
}));

test("client forwards only the exact reservation data and validates its matching per-action response", () => scoped(async ({ client, calls, state }) => {
  const captured = [], { value, binding } = await client({ fetchImpl: (url, options) => {
    if (url.endsWith(`/${endpoint}`)) captured.push({ data: JSON.parse(options.body), headers: new Headers(options.headers) });
    return fetch(url, options);
  } });
  const first = acquire(), { operationId, collectionId, path } = first, identity = { operationId, collectionId, path };
  const requests = [first, ...["mark", "assert", "cancel"].map(action => ({ action, ...identity })),
    { action: "finish", ...identity, outcome: "published", proofHash: "d".repeat(64) },
    { action: "finish", ...identity, outcome: "partial", proofHash: "e".repeat(64) }];
  for (const input of requests) {
    const candidate = { ...input }, result = value.websiteTextReservation(candidate, { requiredBinding: binding });
    if (input.action === "acquire") candidate.approvalId = randomUUID();
    assert.deepEqual(await result, { ...identity, state: states[input.action] ?? input.outcome });
  }
  assert.deepEqual(calls.map(call => call.input), requests);
  assert.deepEqual(captured.map(call => call.data), requests);
  for (const { headers } of captured) for (const [key, expected] of Object.entries(headersFor(binding))) assert.equal(headers.get(key), expected);
  await assert.rejects(value.websiteTextReservation(first), { code: "invalid_website_text_reservation_binding" });
  await assert.rejects(value.websiteTextReservation({ ...first, url: "https://example.org" }, { requiredBinding: binding }), { code: "invalid_website_text_reservation" });
  await assert.rejects(value.websiteTextReservation({ ...first, approvalId: undefined }, { requiredBinding: binding }), { code: "invalid_website_text_reservation" });
  await assert.rejects(value.websiteTextReservation({ action: "finish", ...identity, outcome: "unchanged", proofHash: "d".repeat(64),
    approvalId: first.approvalId }, { requiredBinding: binding }), { code: "invalid_website_text_reservation" });
  assert.equal(captured.length, requests.length);
  for (const override of [{ operationId: randomUUID() }, { state: "writing" }, { extra: "unexpected" }]) {
    state.override = override;
    await assert.rejects(value.websiteTextReservation(first, { requiredBinding: binding }), { code: "invalid_response" });
  }
  state.override = undefined;
  for (const code of ["website_text_reservation_busy", "website_text_reservation_changed", "website_text_reservation_not_found"]) {
    state.error = { status: code.endsWith("not_found") ? 404 : 409, code };
    await assert.rejects(value.websiteTextReservation(first, { requiredBinding: binding }), { code });
  }
}));

test("an older service omits the optional capability and receives no reservation POST", () => scoped(async ({ client, calls }) => {
  const sent = [], { value, binding } = await client({ fetchImpl: (url, options) => { sent.push(url); return fetch(url, options); } });
  assert.equal(Object.hasOwn(await value.capabilities(), "websiteTextReservations"), false);
  await assert.rejects(value.websiteTextReservation(acquire(), { requiredBinding: binding }), { code: "website_text_reservation_server_required" });
  assert.equal(sent.some(url => url.endsWith(`/${endpoint}`)), false);
  assert.equal(calls.length, 0);
}, { supported: false }));

test("a service with text reservations only supports the old outcomes and receives no partial POST from the client", () => scoped(async ({ a, client, calls, request }) => {
  const sent = [], { value, binding } = await client({ fetchImpl: (url, options) => { sent.push(url); return fetch(url, options); } });
  const capabilities = await value.capabilities();
  assert.equal(capabilities.websiteTextReservations, 1);
  assert.equal(Object.hasOwn(capabilities, "websiteGalleryPartialReorder"), false);
  const { operationId, collectionId, path } = acquire(), identity = { operationId, collectionId, path };
  const partial = { action: "finish", ...identity, outcome: "partial", proofHash: "e".repeat(64) };
  const serverRequired = "website_gallery_partial_reorder_server_required";
  await assert.rejects(value.websiteTextReservation(partial, { requiredBinding: binding }), { code: serverRequired });
  assert.equal(sent.some(url => url.endsWith(`/${endpoint}`)), false);
  const response = await request(endpoint, { data: partial, headers: headersFor(binding), token: a.token });
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, serverRequired);
  assert.equal(calls.length, 0);
  const unchanged = { ...partial, outcome: "unchanged" };
  assert.deepEqual(await value.websiteTextReservation(unchanged, { requiredBinding: binding }), { ...identity, state: "unchanged" });
  assert.deepEqual(calls.map(call => call.input), [unchanged]);
}, { partialSupported: false }));

test("a proved partial outcome passes through the client, HTTP route and actual SQLite reservation store", () => scoped(async ({ store, a, b, client }) => {
  const { speciesObject, pageObject } = editorialIntegrationFixture(store, a);
  const { revision, contentHash, imagesHash, document } = pageObject.data;
  const decision = { revision, contentHash, imagesHash, reportHash: fingerprint("report"), previewHash: fingerprint("preview"),
    review: { texts: true, images: true, layout: true }, missingAltAcknowledged: [] };
  const approvalHash = fingerprint(decision);
  const page = store.submitChange(a.token, { kind: "page", id: pageObject.id, baseRevision: pageObject.revision,
    changeId: randomUUID(), data: { ...pageObject.data, approval: { ...decision, approvalHash }, adoptUnlinkedApprovals: true } }).object;
  const source = acquire(), { operationId, collectionId } = source;
  const identity = { operationId, collectionId, path: pageAuthoringTargetPath(document) };
  const first = { ...source, ...identity, approvalId: operationId, pageObjectId: page.id, pageRevision: page.revision,
    approvalHash, speciesId: speciesObject.id, speciesRevision: speciesObject.revision };
  const { value, binding } = await client();
  const second = await client({}, b.user.username);
  const send = data => value.websiteTextReservation(data, { requiredBinding: binding });
  const sendSecond = data => second.value.websiteTextReservation(data, { requiredBinding: second.binding });
  assert.equal((await value.capabilities()).websiteGalleryPartialReorder, 1);
  assert.deepEqual(await send(first), { ...identity, state: "reserved" });
  const partial = { action: "finish", ...identity, outcome: "partial", proofHash: fingerprint("verified checkpoint") };
  await assert.rejects(send(partial), { code: "website_text_reservation_changed" });
  assert.deepEqual(await send({ action: "mark", ...identity }), { ...identity, state: "writing" });
  const competitor = { ...first, operationId: randomUUID(), approvalId: randomUUID() };
  await assert.rejects(sendSecond(competitor), { code: "website_text_reservation_busy" });
  await assert.rejects(sendSecond(partial), { code: "website_text_reservation_changed" });
  assert.deepEqual(await send(partial), { ...identity, state: "partial" });
  await assert.rejects(send({ ...partial, proofHash: fingerprint("different checkpoint") }), { code: "website_text_reservation_changed" });
  await assert.rejects(send({ ...first, operationId: randomUUID() }), { code: "website_text_reservation_changed" });
  const { operationId: competitorId } = competitor;
  assert.deepEqual(await sendSecond(competitor), { ...identity, operationId: competitorId, state: "reserved" });
  assert.deepEqual(await send(partial), { ...identity, state: "partial" });
}, { actualStore: true }));

test("a changed user version or invalid capability stops the reservation before store dispatch", () => scoped(async ({ a, b, client, calls, store }) => {
  let mode = "wrong-capability", sent = 0;
  const { value, binding } = await client({ async fetchImpl(url, options) {
    if (url.endsWith(`/${endpoint}`)) sent++;
    const response = await fetch(url, options);
    if (!url.endsWith("/capabilities")) return response;
    if (mode === "wrong-capability") return Response.json({ ...(await response.json()), websiteTextReservations: 2 });
    if (mode === "wrong-partial-capability") return Response.json({ ...(await response.json()), websiteGalleryPartialReorder: 2 });
    if (mode === "orphan-partial-capability") {
      const value = await response.json();
      delete value.websiteTextReservations;
      return Response.json(value);
    }
    if (mode === "changed-user") {
      store.updateUser(b.token, a.user.id, { expectedVersion: a.user.version, displayName: "Geänderte Anmeldung" });
      mode = "updated";
    }
    return response;
  } });
  for (const invalidMode of ["wrong-capability", "wrong-partial-capability", "orphan-partial-capability"]) {
    mode = invalidMode;
    await assert.rejects(value.websiteTextReservation(acquire(), { requiredBinding: binding }), { code: "invalid_response" });
  }
  assert.equal(sent, 0);
  mode = "changed-user";
  await assert.rejects(value.websiteTextReservation(acquire(), { requiredBinding: binding }), { code: "website_text_reservation_binding_changed" });
  assert.equal(sent, 1); assert.equal(calls.length, 0);
  await assert.rejects(value.websiteTextReservation(acquire(), { requiredBinding: binding }), { code: "website_text_reservation_binding_changed" });
  assert.equal(sent, 1);
}));
