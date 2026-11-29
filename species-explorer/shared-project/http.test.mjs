import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { link, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixture, page, species } from "./test-fixtures.mjs";
import { createSharedProjectHttp } from "./http.mjs";
import { EDITOR_PROTOCOL, LEGACY_EDITOR_PROTOCOL, EDITOR_PROTOCOL_HEADER, EDITOR_UPDATE_REQUIRED } from "./editor-protocol.mjs";
import { WINDOWS_UPDATE_PROJECT_MANIFEST_PATH, WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX, WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH }
  from "./windows-update-paths.mjs";

async function scoped(fn, options, httpOptions) {
  const f = fixture(); let adapter;
  try {
    const initialized = await f.initialized(options);
    adapter = createSharedProjectHttp({ store: initialized.store, ...httpOptions });
    const address = await adapter.listen();
    await fn({ ...initialized, f, adapter, address });
  } finally { if (adapter) await adapter.close(); f.cleanup(); }
}
async function api(address, pathname, { token, method = "GET", data, headers = {} } = {}) {
  const response = await fetch(`${address.url}/api/v1/${pathname}`, { method, headers: {
    ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data !== undefined ? { "Content-Type": "application/json" } : {}), ...headers
  }, body: data === undefined ? undefined : JSON.stringify(data) });
  return { status: response.status, headers: response.headers, data: await response.json() };
}
function raw(address, pathname, { method = "GET", headers = {}, chunks = [] } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: address.host, port: address.port, path: pathname, method, headers }, (response) => {
      let input = ""; response.on("data", (chunk) => { input += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, data: JSON.parse(input) }));
    });
    request.on("error", reject);
    for (const chunk of chunks) request.write(chunk);
    request.end();
  });
}

test("real HTTP login/device refresh/me/logout keep credentials out of errors and authenticate catalog", () => scoped(async ({ address, a, f }) => {
  assert.equal((await api(address, "catalog")).status, 401);
  const wrong = await api(address, "auth/login", { method: "POST", data: { username: a.user.username, password: "wrong fixture" } });
  assert.equal(wrong.status, 401); assert.equal(wrong.data.error.code, "authentication_required");
  const login = await api(address, "auth/login", { method: "POST", data: { username: a.user.username, password: f.password, deviceLabel: "Synthetic phone", scope: "read" } });
  assert.equal(login.status, 200); assert.ok(login.data.device.token);
  assert.ok(!Object.hasOwn(login.data, "minimumEditorProtocol"));
  assert.equal(typeof login.data.projectId, "string");
  assert.equal(login.data.scope, "read");
  assert.equal((await api(address, "objects", { method: "POST", token: login.data.token, data: { kind: "page", id: "no-initial-phone-write", data: page() } })).status, 403);
  const refreshed = await api(address, "auth/refresh", { method: "POST", token: login.data.device.token });
  assert.equal(refreshed.status, 200); assert.equal(refreshed.data.scope, "read");
  assert.equal(refreshed.data.projectId, login.data.projectId);
  const me = await api(address, "auth/me", { token: refreshed.data.token });
  assert.equal(me.data.username, a.user.username); assert.ok(!JSON.stringify(me.data).includes(f.password));
  assert.ok(!Object.hasOwn(me.data, "minimumEditorProtocol"));
  assert.equal(me.data.projectId, login.data.projectId);
  assert.equal((await api(address, "catalog", { token: refreshed.data.token })).status, 200);
  assert.equal((await api(address, "objects", { method: "POST", token: refreshed.data.token, data: { kind: "page", id: "no-phone-write", data: page() } })).status, 403);
  const logout = await api(address, "auth/logout", { method: "POST", token: refreshed.data.token, data: { revokeDevice: true } });
  assert.equal(logout.status, 200);
  assert.equal((await api(address, "auth/refresh", { method: "POST", token: login.data.device.token })).status, 401);
  assert.equal((await api(address, "auth/me", { token: refreshed.data.token })).status, 401);
}));

async function writePrivateWindowsRelease(root, address) {
  const generation = join(root, "release-4"), packages = join(generation, "packages");
  const keys = generateKeyPairSync("ed25519");
  const manifestPath = join(generation, "manifest.json"), signaturePath = join(generation, "manifest.sig");
  const basename = `Arten-Explorer-Setup-0.1.0-${"a".repeat(12)}-u4-${"b".repeat(16)}-x64.exe`;
  const packagePath = join(packages, basename), packageRoute = WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX + basename;
  const bytes = Buffer.alloc(256 * 1024, 33);
  const manifestValue = { schemaVersion: 1, productId: "FN.ArtenExplorer", platform: "win32-x64", channel: "stable",
    sequence: 4, version: "0.1.0", package: { url: `https://${address.host}:${address.port}${packageRoute}`, bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex") } };
  await mkdir(packages, { recursive: true });
  const marker = join(root, "active.json");
  const manifest = Buffer.from(JSON.stringify(manifestValue)), signature = sign(null, manifest, keys.privateKey);
  await Promise.all([writeFile(manifestPath, manifest), writeFile(signaturePath, signature), writeFile(packagePath, bytes),
    writeFile(marker, "{\"sequence\":4}"), writeFile(join(root, "public-key.pem"), keys.publicKey.export({ type: "spki", format: "pem" }))]);
  return { generation, marker, manifest, manifestPath, manifestValue, signature, signaturePath, packagePath, packageRoute, bytes, keys };
}

async function withPrivateWindowsRelease(run, { enabled = true } = {}) {
  const f = fixture(), root = join(f.root, "updates");
  let adapter;
  try {
    const { store, a } = await f.initialized();
    adapter = createSharedProjectHttp({ store, ...(enabled && { windowsUpdateReleaseRoot: root }) });
    const address = await adapter.listen();
    const user = await store.createUser(a.token, { username: "fixture-reader", password: f.password, displayName: "Synthetic reader", role: "reader" });
    const reader = await store.login({ username: "fixture-reader", password: f.password, scope: "read" });
    const request = (route, { token = reader.token, method = "GET", ...headers } = {}) => fetch(address.url + route, {
      method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    });
    const status = async (route, options) => { const response = await request(route, options); await response.arrayBuffer(); return response.status; };
    await run({ address, a, store, user, root, ...await writePrivateWindowsRelease(root, address), request, status });
  } finally {
    if (adapter) await adapter.close();
    f.cleanup();
  }
}

test("Windows updates require active project read access on metadata, signature and EXE requests", () => withPrivateWindowsRelease(async f => {
  const routes = [WINDOWS_UPDATE_PROJECT_MANIFEST_PATH, WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH, f.packageRoute];
  for (const route of routes) {
    assert.equal(await f.status(route, { token: "" }), 401);
    assert.equal(await f.status(route, { token: "invalid-token" }), 401);
  }
  const responses = await Promise.all(routes.map(route => f.request(route)));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("vary"), "Authorization");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  }
  for (const [index, bytes] of [f.manifest, f.signature, f.bytes].entries()) {
    assert.equal(responses[index].headers.get("content-length"), String(bytes.length));
    assert.deepEqual(Buffer.from(await responses[index].arrayBuffer()), bytes);
  }
  assert.match(responses[2].headers.get("content-disposition"), /^attachment; filename="Arten-Explorer-Setup-/u);
  assert.equal(await f.status(f.packageRoute, { Range: "bytes=0-1" }), 400);
  assert.equal(await f.status(WINDOWS_UPDATE_PROJECT_MANIFEST_PATH, { method: "POST" }), 405);
  assert.equal(await f.status(`${WINDOWS_UPDATE_PROJECT_MANIFEST_PATH}?key=value`), 400);
  assert.equal(await f.status(`${WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX}not-a-qualified-package.exe`), 400);
  assert.equal((await raw(f.address, `${WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX}%2e%2e/manifest.json`)).status, 400);
  assert.equal(await f.status(WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX.slice(0, -1)), 404);
  f.store.updateUser(f.a.token, f.user.id, { expectedVersion: f.user.version, blocked: true });
  for (const route of routes) assert.equal(await f.status(route), 401);
}));

test("Windows updates fail closed on incomplete, switched or changed release data", () => withPrivateWindowsRelease(async f => {
  const { sequence } = f.manifestValue;
  const newManifest = value => Buffer.from(JSON.stringify(value));
  const rewriteManifest = async value => {
    const bytes = newManifest(value);
    await writeFile(f.manifestPath, bytes);
    await writeFile(f.signaturePath, sign(null, bytes, f.keys.privateKey));
  };
  assert.equal(await f.status(WINDOWS_UPDATE_PROJECT_MANIFEST_PATH), 200);
  await writeFile(f.packagePath, Buffer.alloc(f.bytes.length, 42));
  assert.equal(await f.status(WINDOWS_UPDATE_PROJECT_MANIFEST_PATH), 404, "Same-size tampering invalidates proof");
  assert.equal(await f.status(f.packageRoute), 404);
  await writeFile(f.packagePath, f.bytes);
  await writeFile(f.signaturePath, Buffer.alloc(64, 0));
  assert.equal(await f.status(WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH), 404);
  await writeFile(f.signaturePath, f.signature);
  await writeFile(f.marker, `{\"sequence\":${sequence + 1}}`);
  assert.equal(await f.status(WINDOWS_UPDATE_PROJECT_MANIFEST_PATH), 404);
  await writeFile(f.marker, `{\"sequence\":${sequence}}`);
  await rewriteManifest({ ...f.manifestValue, package: { ...f.manifestValue.package, url: `https://different.example${f.packageRoute}` } });
  assert.equal(await f.status(WINDOWS_UPDATE_PROJECT_MANIFEST_PATH), 404);
  await rewriteManifest(f.manifestValue);
  await rename(f.packagePath, join(f.generation, "moved.exe"));
  assert.equal(await f.status(WINDOWS_UPDATE_PROJECT_MANIFEST_PATH), 404);
  assert.equal(await f.status(WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH), 404);
}));

test("Windows updates reject linked paths", async t => withPrivateWindowsRelease(async f => {
  const alternate = join(f.generation, "linked.exe");
  await rename(f.packagePath, alternate);
  try { await symlink(alternate, f.packagePath, "file"); }
  catch (error) {
    if (!["EACCES", "EPERM", "ENOSYS", "ENOTSUP"].includes(error.code)) throw error;
    try { await link(alternate, f.packagePath); }
    catch (hardlinkError) {
      if (!["EACCES", "EPERM", "ENOSYS", "ENOTSUP"].includes(hardlinkError.code)) throw hardlinkError;
      t.skip("isolierte Windows-Ausführung darf keine Dateiverknüpfung erzeugen");
      return;
    }
  }
  assert.equal(await f.status(f.packageRoute), 404);
}));

test("an unconfigured Windows update root leaves ordinary project reads available", () => withPrivateWindowsRelease(async f => {
  assert.equal(await f.status(WINDOWS_UPDATE_PROJECT_MANIFEST_PATH), 404);
  assert.equal(await f.status("/api/v1/catalog"), 200);
}, { enabled: false }));

test("phone invitation is bound to its owner and project and redeemed exactly once as read-only", () => scoped(async ({ address, a, b }) => {
  const post = (route, data, token) => api(address, route, { method: "POST", data, token });
  assert.equal((await post("auth/pairing", {})).status, 401);
  assert.equal((await api(address, "capabilities", { token: a.token })).data.devicePairing, 1);
  assert.equal((await post("auth/pairing", { userId: b.user.id }, a.token)).status, 400);
  const invite = await post("auth/pairing", {}, a.token);
  assert.equal(invite.status, 201);
  assert.equal(invite.headers.get("cache-control"), "no-store");
  assert.deepEqual(Object.keys(invite.data), ["schemaVersion", "code", "projectId", "expiresAt"]);
  const { code, projectId } = invite.data;
  assert.match(code, /^p1_[A-Za-z0-9_-]{43}$/);
  const input = { code, projectId, deviceLabel: "Synthetic phone" };
  assert.equal((await post("auth/pairing/redeem", { ...input, scope: "full" })).status, 400);
  assert.equal((await post("auth/pairing/redeem", input, b.token)).status, 400);
  const foreign = await post("auth/pairing/redeem", { ...input, projectId: "00000000-0000-0000-0000-000000000000" });
  assert.equal(foreign.status, 401);
  assert.ok(!JSON.stringify(foreign.data).includes(code));
  const responses = await Promise.all([post("auth/pairing/redeem", input), post("auth/pairing/redeem", input)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 401]);
  const paired = responses.find(response => response.status === 200);
  assert.equal(paired.headers.get("cache-control"), "no-store");
  assert.equal(paired.data.user.id, a.user.id);
  assert.equal(paired.data.projectId, projectId);
  assert.equal(paired.data.scope, "read");
  const { token, device } = paired.data;
  assert.equal((await api(address, "catalog", { token })).status, 200);
  assert.equal((await post("objects", { kind: "page", id: "no-phone-write", data: page() }, token)).status, 403);
  assert.equal((await post("auth/pairing", {}, token)).status, 403);
  assert.deepEqual((await api(address, "auth/devices", { token: a.token })).data.devices.map(row => row.id), [device.id]);
  assert.deepEqual((await api(address, "auth/devices", { token: b.token })).data.devices, []);
  assert.equal((await post("auth/refresh", undefined, device.token)).data.scope, "read");
  assert.equal((await api(address, `auth/devices/${device.id}`, { method: "DELETE", token: a.token })).status, 200);
  assert.equal((await post("auth/refresh", undefined, device.token)).status, 401);
  assert.equal((await api(address, "catalog", { token })).status, 401);
}));

test("phone invitation expires, is replaced, and becomes unusable after account change, logout or service restart", async () => {
  let clock = Date.now();
  await scoped(async ({ address, a, b, f, store }) => {
    async function issue(token = a.token) {
      const response = await api(address, "auth/pairing", { method: "POST", token, data: {} });
      assert.equal(response.status, 201);
      const { code, projectId, expiresAt } = response.data;
      assert.equal(Date.parse(expiresAt) - clock, 120000);
      return { code, projectId, deviceLabel: "Synthetic phone" };
    }
    async function denied(data) {
      const response = await api(address, "auth/pairing/redeem", { method: "POST", data });
      assert.equal(response.status, 401);
      assert.equal(response.data.error.code, "pairing_unavailable");
    }
    const old = await issue(), fresh = await issue();
    await denied(old);
    clock += 120000;
    await denied(fresh);
    const restart = await issue(b.token);
    assert.throws(() => f.open({ clock: () => clock }).redeemReadPairing(restart), { code: "pairing_unavailable" });
    const changedAccount = await issue();
    store.updateUser(b.token, a.user.id, { expectedVersion: a.user.version, role: "contributor" });
    await denied(changedAccount);
    const logout = await issue();
    assert.equal((await api(address, "auth/logout", { method: "POST", token: a.token, data: {} })).status, 200);
    await denied(logout);
    assert.deepEqual((await api(address, "auth/devices", { token: b.token })).data.devices, []);
  }, { clock: () => clock });
});

test("real HTTP object/update/approval/conflict routes preserve server decisions", () => scoped(async ({ address, a, b, store, f }) => {
  await store.createUser(a.token, { username: "fixture-reader", displayName: "Reader", password: f.password, role: "reader" });
  const reader = await store.login({ username: "fixture-reader", password: f.password });
  const created = await api(address, "objects", { method: "POST", token: a.token, data: { kind: "species", id: "fixture-owl", data: species() } });
  assert.equal(created.status, 201); const original = created.data;
  assert.equal((await api(address, `objects/species/${original.id}`, { token: a.token })).data.revision, original.revision);
  assert.deepEqual((await api(address, "objects?kind=species", { token: reader.token })).data.objects, []);
  assert.equal((await api(address, `objects/species/${original.id}/approve`, { method: "POST", token: reader.token, data: { expectedRevision: original.revision } })).status, 403);
  const approved = await api(address, `objects/species/${original.id}/approve`, { method: "POST", token: b.token, data: { expectedRevision: original.revision } });
  assert.equal(approved.status, 200); assert.equal(approved.data.externalPublication, "not-performed");
  const first = await api(address, `objects/species/${original.id}`, { method: "PUT", token: a.token,
    data: { changeId: "http-change-first", baseRevision: original.revision, data: species(original.id, "Server change") } });
  assert.equal(first.status, 200); assert.equal(first.data.status, "applied");
  const stale = { changeId: "http-change-stale", kind: "species", id: original.id, baseRevision: original.revision, data: species(original.id, "Offline proposal") };
  const conflict = await api(address, "changes", { method: "POST", token: b.token, data: stale });
  assert.equal(conflict.status, 409); assert.equal(conflict.data.status, "conflict");
  const stored = await api(address, `conflicts/${conflict.data.conflictId}`, { token: a.token });
  assert.equal(stored.data.current.sections[0].text, "Server change");
  assert.equal(stored.data.proposed.sections[0].text, "Offline proposal");
  assert.equal((await api(address, "conflicts", { token: reader.token })).status, 403);
  const resolved = await api(address, `conflicts/${conflict.data.conflictId}/resolve`, { method: "POST", token: b.token,
    data: { expectedRevision: first.data.object.revision, strategy: "proposed" } });
  assert.equal(resolved.status, 200); assert.equal(resolved.data.object.approval, "draft");
  const catalog = await api(address, "catalog", { token: reader.token });
  assert.equal(catalog.data.species[0].sections[0].text, "Synthetic species text");
  assert.ok(!("websiteUrl" in catalog.data.species[0]));
}));

test("Konfigurierte Mindestfassung stoppt alte Schreibzugriffe vor dem Datenkörper und erhält Art und lokalen Konfliktweg", () => scoped(async ({ address, a, b, store }) => {
  const id = "fixture-owl";
  const original = store.createObject(a.token, { kind: "species", id, data: species(id) });
  const cases = [
    ["POST", "objects"], ["PUT", `objects/species/${id}`], ["POST", `objects/species/${id}/approve`],
    ["POST", "changes"], ["POST", "changes/fixture-cancel/cancel"], ["POST", "conflicts/1234/resolve"],
    ["POST", "media"], ["PUT", `media/image-${"a".repeat(64)}/content`],
    ["POST", "normal-media"], ["PUT", `normal-media/normal-${"a".repeat(64)}/content`],
    ["POST", `species/${id}/lifecycle/apply`], ["POST", `species/${id}/rename/apply`],
    ["POST", `species/${id}/media-maintenance/save`], ["POST", "website-text-reservation"],
    ["POST", "users"], ["PATCH", `users/${b.user.id}`],
  ];
  for (const [method, route] of cases) {
    const blocked = await api(address, route, { token: a.token, method });
    assert.equal(blocked.status, 409, `${method} ${route}`);
    assert.equal(blocked.data.error.code, EDITOR_UPDATE_REQUIRED, `${method} ${route}`);
  }
  const v2 = await raw(address, `/api/v2/species/${id}/approval-preview`, { method: "POST", headers: { Authorization: `Bearer ${a.token}` } });
  assert.equal(v2.data.error.code, EDITOR_UPDATE_REQUIRED);
  const current = await api(address, `objects/species/${id}`, { token: a.token });
  assert.equal(current.status, 200); assert.equal(current.data.revision, original.revision);
  assert.equal((await api(address, "unavailable-action", { method: "POST", token: a.token })).status, 404);
  assert.equal((await api(address, "objects", { method: "POST", token: "invalid-session" })).status, 401);

  const headers = { [EDITOR_PROTOCOL_HEADER]: String(EDITOR_PROTOCOL) };
  const change = { kind: "species", id, changeId: "fixture-protocol-first", baseRevision: original.revision, data: species(id, "Neue Serverfassung") };
  const older = await api(address, "changes", { token: a.token, method: "POST", data: change,
    headers: { [EDITOR_PROTOCOL_HEADER]: String(LEGACY_EDITOR_PROTOCOL) } });
  assert.equal(older.data.error.code, EDITOR_UPDATE_REQUIRED);
  const saved = await api(address, "changes", { token: a.token, method: "POST", data: change, headers });
  assert.equal(saved.status, 200); assert.equal(saved.data.status, "applied");
  const pending = { ...change, changeId: "fixture-protocol-second", data: species(id, "Abweichender Offlineentwurf") };
  const conflict = await api(address, "changes", { token: b.token, method: "POST", data: pending,
    headers: { [EDITOR_PROTOCOL_HEADER]: String(EDITOR_PROTOCOL + 1) } });
  assert.equal(conflict.status, 409); assert.equal(conflict.data.status, "conflict");
  const route = `conflicts/${conflict.data.conflictId}`;
  const review = await api(address, route, { token: b.token });
  assert.equal(review.data.current.sections[0].text, change.data.sections[0].text);
  assert.equal(review.data.proposed.sections[0].text, pending.data.sections[0].text);
  const resolved = await api(address, `${route}/resolve`, { token: b.token, method: "POST", headers,
    data: { expectedRevision: saved.data.object.revision, strategy: "proposed" } });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.data.object.data.sections[0].text, pending.data.sections[0].text);
}, undefined, { minimumEditorProtocol: EDITOR_PROTOCOL }));

test("Mindestfassung lässt Anmeldung, Handy-Kopplung, Lesebestand und Fehlermeldungen ohne Bearbeitungsprotokoll zu", () => scoped(async ({ address, a, b, store, f }) => {
  const id = "fixture-owl", post = (route, data, token) => api(address, route, { method: "POST", data, token });
  const original = store.createObject(a.token, { kind: "species", id, data: species(id) });
  store.approveObject(a.token, "species", id, { expectedRevision: original.revision });
  const login = await post("auth/login", { username: a.user.username, password: f.password, deviceLabel: "Test phone", scope: "read" });
  assert.equal(login.status, 200); assert.equal(login.data.minimumEditorProtocol, EDITOR_PROTOCOL);
  assert.equal((await api(address, "auth/me", { token: a.token })).data.minimumEditorProtocol, EDITOR_PROTOCOL);
  const invite = await post("auth/pairing", {}, a.token);
  const { code, projectId } = invite.data;
  const paired = await post("auth/pairing/redeem", { code, projectId, deviceLabel: "Second test phone" });
  assert.equal(paired.status, 200); assert.equal(paired.data.scope, "read");
  const refreshed = await post("auth/refresh", undefined, paired.data.device.token);
  assert.equal(refreshed.status, 200); assert.equal(refreshed.data.scope, "read");
  assert.equal((await api(address, "catalog", { token: refreshed.data.token })).data.species[0].id, id);
  const v2 = await raw(address, "/api/v2/catalog/page", { headers: { Authorization: `Bearer ${refreshed.data.token}` } });
  assert.equal(v2.status, 200);
  const requestId = randomUUID();
  const issue = await post(`species/${id}/issues`, { requestId, expectedRevision: original.revision,
    contactEmail: "contact@example.invalid", message: "Die Karte ist abgeschnitten." }, refreshed.data.token);
  assert.equal(issue.status, 201); assert.equal(issue.data.id, requestId);
  for (const headers of [{}, { [EDITOR_PROTOCOL_HEADER]: String(EDITOR_PROTOCOL) }]) {
    const denied = await api(address, "objects", { method: "POST", token: refreshed.data.token, headers,
      data: { kind: "page", id: "no-phone-write", data: page() } });
    assert.equal(denied.status, 403); assert.equal(denied.data.error.code, "forbidden");
  }
  assert.equal((await post("auth/logout", { revokeDevice: true }, login.data.token)).status, 200);
  assert.equal((await api(address, `auth/devices/${paired.data.device.id}`, { method: "DELETE", token: a.token })).status, 200);
  assert.equal((await post("auth/password", { currentPassword: f.password, newPassword: `New-${randomUUID()}` }, b.token)).status, 200);
}, undefined, { minimumEditorProtocol: EDITOR_PROTOCOL }));

test("Editorprotokoll weist unzulässige Werte und doppelte Kopfzeilen ab und erlaubt reguläre CORS-Vorabprüfung", () => scoped(async ({ address, a }) => {
  for (const minimumEditorProtocol of [0, null, "2", 1.5, EDITOR_PROTOCOL + 1]) {
    assert.throws(() => createSharedProjectHttp({ store: {}, minimumEditorProtocol }), { code: "invalid_editor_protocol" });
  }
  for (const value of ["", "02", "2.0", "2, 3", "10000"]) {
    const invalid = await api(address, "auth/me", { token: a.token, headers: { [EDITOR_PROTOCOL_HEADER]: value } });
    assert.equal(invalid.status, 400); assert.equal(invalid.data.error.code, "invalid_editor_protocol");
  }
  const duplicate = await raw(address, "/api/v1/auth/me", { headers: { Authorization: `Bearer ${a.token}`, [EDITOR_PROTOCOL_HEADER]: ["2", "3"] } });
  assert.equal(duplicate.status, 400); assert.equal(duplicate.data.error.code, "duplicate_header");
  const preflight = await api(address, "objects", { method: "OPTIONS", headers: { Origin: address.url,
    "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": EDITOR_PROTOCOL_HEADER } });
  assert.equal(preflight.status, 200);
  assert.ok(preflight.headers.get("access-control-allow-headers").toLowerCase().split(",").includes(EDITOR_PROTOCOL_HEADER));
}, undefined, { minimumEditorProtocol: EDITOR_PROTOCOL }));

test("HTTP host/origin/path/body/type limits reject malformed and oversized requests", () => scoped(async ({ address, a }) => {
  assert.equal((await raw(address, "/api/v1/catalog", { headers: { Host: "attacker.example.org", Authorization: `Bearer ${a.token}` } })).status, 421);
  assert.equal((await api(address, "catalog", { token: a.token, headers: { Origin: "https://attacker.example.org" } })).status, 403);
  const same = await api(address, "catalog", { token: a.token, headers: { Origin: address.url } });
  assert.equal(same.status, 200); assert.equal(same.headers.get("access-control-allow-origin"), address.url);
  assert.equal((await raw(address, "/api/v1/objects/%2e%2e/catalog", { headers: { Authorization: `Bearer ${a.token}` } })).status, 400);
  assert.equal((await raw(address, "/api/v1/catalog?kind=page", { headers: { Authorization: `Bearer ${a.token}` } })).status, 400);
  assert.equal((await raw(address, "/api/v1/auth/login", { method: "POST", headers: { "Content-Type": "text/plain" }, chunks: ["{}"] })).status, 415);
  assert.equal((await raw(address, "/api/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, chunks: ["{bad"] })).status, 400);
  const oversized = await raw(address, "/api/v1/objects", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${a.token}` }, chunks: [" ".repeat(321 * 1024)] });
  assert.equal(oversized.status, 413);
  assert.equal((await api(address, "objects", { method: "POST", token: a.token, data: { kind: "page", id: "too-large", data: { title: "Too large", text: "x".repeat(270 * 1024) } } })).status, 413);
  assert.equal((await api(address, "catalog", { token: "s1_" + "A".repeat(43) })).status, 401);
  assert.equal((await api(address, "missing", { token: a.token })).status, 404);
}));

test("HTTP administration routes do not trust a forged role or silently change the last admin", () => scoped(async ({ address, a, b }) => {
  const created = await api(address, "users", { method: "POST", token: a.token,
    data: { username: "fixture-new-reader", displayName: "Reader", password: "Entirely synthetic password 123456", role: "reader" } });
  assert.equal(created.status, 201);
  const list = await api(address, "users", { token: a.token }); assert.equal(list.data.users.length, 3);
  const demoted = await api(address, `users/${b.user.id}`, { method: "PATCH", token: a.token, data: { expectedVersion: 1, role: "reader" } });
  assert.equal(demoted.status, 200);
  assert.equal((await api(address, "users", { token: b.token, headers: { "X-Role": "admin" } })).status, 403);
  const blocked = await api(address, `users/${a.user.id}`, { method: "PATCH", token: a.token, data: { expectedVersion: 1, blocked: true } });
  assert.equal(blocked.status, 409); assert.equal(blocked.data.error.code, "last_admin");
}));

test("typed large write envelopes authenticate the actual writer before reading the body and cannot enlarge login/admin/generic data", () => scoped(async ({ address, a, f }) => {
  const typed = { "Content-Type": "application/json", "X-Shared-Object-Type": "website-alt-page", "Content-Length": "2100000", Connection: "close" };
  const denied = await raw(address, "/api/v1/changes", { method: "POST", headers: { ...typed, Authorization: `Bearer s1_${"A".repeat(43)}` } });
  assert.equal(denied.status, 401);
  const read = await api(address, "auth/login", { method: "POST", data: { username: a.user.username, password: f.password, scope: "read" } });
  assert.equal((await raw(address, "/api/v1/objects", { method: "POST", headers: { ...typed, Authorization: `Bearer ${read.data.token}` } })).status, 403);
  assert.equal((await raw(address, "/api/v1/auth/login", { method: "POST", headers: typed })).status, 413);
  assert.equal((await raw(address, "/api/v1/users", { method: "POST", headers: { ...typed, Authorization: `Bearer ${a.token}` } })).status, 413);
  assert.equal((await api(address, "objects", { method: "POST", token: a.token, headers: { "X-Shared-Object-Type": "website-alt-page" },
    data: { kind: "page", id: "forged-large-generic", data: { title: "Generic stays bounded", text: "x".repeat(300000) } } })).status, 413);
  assert.equal((await raw(address, "/api/v1/changes", { method: "POST", headers: { ...typed, "Content-Length": "2200000", Authorization: `Bearer ${a.token}` } })).status, 413);
}));

test("adapter stays loopback unless network binding and hosts are explicitly configured", () => {
  assert.throws(() => createSharedProjectHttp({ store: {}, host: "0.0.0.0" }), (error) => error.code === "unsafe_bind");
  assert.throws(() => createSharedProjectHttp({ store: {}, host: "0.0.0.0", allowNetwork: true }), (error) => error.code === "unsafe_bind");
  assert.throws(() => createSharedProjectHttp({ store: {}, allowedOrigins: ["*"] }), (error) => error.code === "invalid_origin");
});

test("actual service process restart preserves existing session, object and approval with an opt-in editor minimum and update mount", async () => {
  const f = fixture(); let processHandle;
  const executable = fileURLToPath(new URL("cli.mjs", import.meta.url));
  async function start(config, updateRoot) {
    const env = { ...process.env };
    delete env.FN_PROJECT_WINDOWS_UPDATE_ROOT;
    if (updateRoot) env.FN_PROJECT_WINDOWS_UPDATE_ROOT = updateRoot;
    processHandle = spawn(process.execPath, ["--no-warnings", executable, "serve", "--db", f.filename, "--confirm-local-storage", "--port", "0",
      ...(config ? ["--config", config] : [])],
      { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let input = "";
    return new Promise((resolve, reject) => {
      processHandle.stdout.on("data", (chunk) => {
        input += chunk;
        if (input.includes("\n")) { try { resolve(JSON.parse(input.split("\n")[0]).listening); } catch (error) { reject(error); } }
      });
      processHandle.once("error", reject);
      processHandle.once("exit", (code) => { if (!input.includes("\n")) reject(new Error(`Service did not start: ${code}`)); });
    });
  }
  async function stop() { if (processHandle && processHandle.exitCode === null) { const exited = once(processHandle, "exit"); processHandle.kill(); await exited; } }
  try {
    const { store, a } = await f.initialized();
    const draft = store.createObject(a.token, { kind: "species", id: "fixture-owl", data: species() });
    store.approveObject(a.token, "species", draft.id, { expectedRevision: draft.revision });
    store.close();
    const beforeAddress = await start();
    const before = await api(beforeAddress, "catalog", { token: a.token });
    assert.equal(before.status, 200);
    assert.ok(!Object.hasOwn((await api(beforeAddress, "auth/me", { token: a.token })).data, "minimumEditorProtocol"));
    assert.equal((await api(beforeAddress, "windows-updates/manifest.json", { token: a.token })).status, 404);
    await stop();
    const config = join(f.root, "service.json");
    await writeFile(config, JSON.stringify({ minimumEditorProtocol: EDITOR_PROTOCOL }));
    const releaseRoot = join(f.root, "mounted-windows-updates");
    const afterAddress = await start(config, releaseRoot);
    const release = await writePrivateWindowsRelease(releaseRoot, afterAddress);
    assert.equal((await api(afterAddress, "windows-updates/manifest.json")).status, 401);
    const update = await api(afterAddress, "windows-updates/manifest.json", { token: a.token });
    assert.equal(update.status, 200);
    assert.deepEqual(update.data, release.manifestValue);
    const after = await api(afterAddress, "catalog", { token: a.token });
    assert.equal(after.status, 200); assert.equal(after.data.revision, before.data.revision);
    assert.deepEqual(after.data.species, before.data.species);
    const identity = await api(afterAddress, "auth/me", { token: a.token });
    assert.equal(identity.data.id, a.user.id); assert.equal(identity.data.minimumEditorProtocol, EDITOR_PROTOCOL);
    const blocked = await api(afterAddress, "changes", { method: "POST", token: a.token });
    assert.equal(blocked.status, 409); assert.equal(blocked.data.error.code, EDITOR_UPDATE_REQUIRED);
  } finally { await stop(); f.cleanup(); }
});

test("HTTP species approval advertises and atomically enforces a complete review binding while retaining import and legacy compatibility", () => scoped(async ({ address, a, b, store }) => {
  const data = { type: "fn-species-record", schemaVersion: 1, id: "bound-approval-owl",
    input: { german: "Freigabekauz", genus: "Strix", species: "approval" }, generated: null, taxonomyOverride: null, assessmentBinding: null,
    assets: { assetName: "Freigabekauz", files: {}, overrides: {}, credits: null, portraitMetadata: null },
    editorial: { websiteUrl: null, sections: [], gallery: [], generalSectionId: null, embeddedGeneralText: null } };
  const created = store.createObject(a.token, { kind: "species", id: data.id, data }), identity = store.me(a.token);
  const support = await api(address, "capabilities", { token: a.token });
  assert.equal(support.status, 200); assert.equal(support.data.boundSpeciesApproval, 1); assert.equal(support.data.user.id, a.user.id);
  const review = { projectId: identity.projectId, userId: a.user.id, role: "admin" }, endpoint = `objects/species/${data.id}/approve`;
  const invalid = [null, {}, { projectId: review.projectId }, { projectId: review.projectId, userId: review.userId },
    { userId: review.userId, role: review.role }, { ...review, extra: "unbound" }, { ...review, role: "reader" }];
  for (const expectedReview of invalid) {
    const response = await api(address, endpoint, { method: "POST", token: a.token, data: { expectedRevision: created.revision, expectedReview } });
    assert.equal(response.status, 400); assert.equal(response.data.error.code, "invalid_approval_binding");
    assert.equal(store.getObject(a.token, "species", data.id).approval, "draft");
  }
  for (const expectedReview of [{ ...review, projectId: "wrong-project" }, { ...review, userId: b.user.id }, { ...review, role: "publisher" }]) {
    const response = await api(address, endpoint, { method: "POST", token: a.token, data: { expectedRevision: created.revision, expectedReview } });
    assert.equal(response.status, 409); assert.equal(response.data.error.code, "approval_review_changed");
    assert.equal(store.getObject(a.token, "species", data.id).approval, "draft");
  }
  const approved = await api(address, endpoint, { method: "POST", token: a.token, data: { expectedRevision: created.revision, expectedReview: review,
    requireAdmin: true, expectedProjectId: review.projectId, expectedUserId: review.userId } });
  assert.equal(approved.status, 200); assert.equal(approved.data.approvedRevision, created.revision); assert.equal(approved.data.internalOnly, true);
  assert.equal(approved.data.externalPublication, "not-performed");
  const revision = store.catalog(a.token).revision;
  const legacy = await api(address, endpoint, { method: "POST", token: a.token, data: { expectedRevision: created.revision } });
  assert.equal(legacy.status, 200); assert.equal(store.catalog(a.token).revision, revision, "Idempotente bestehende Freigabe erzeugt keinen neuen Katalogstand");
}));

test("actual CLI bootstrap needs explicit flags/stdin, emits no credentials, and cannot run twice", async () => {
  const f = fixture(), executable = fileURLToPath(new URL("cli.mjs", import.meta.url));
  async function invoke(args, input) {
    const child = spawn(process.execPath, ["--no-warnings", executable, ...args], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; }); child.stderr.on("data", (chunk) => { stderr += chunk; });
    const exited = once(child, "exit"); child.stdin.end(input);
    const [code] = await exited;
    assert.ok(!stdout.includes(f.password) && !stderr.includes(f.password));
    return { code, stdout, stderr };
  }
  const input = JSON.stringify({ users: ["fixture-one", "fixture-two"].map((username) => ({ username, displayName: username, password: f.password })) });
  const args = ["bootstrap", "--db", f.filename, "--confirm-local-storage"];
  try {
    assert.equal((await invoke(args, input)).code, 1);
    const created = await invoke([...args, "--confirm-bootstrap"], input);
    assert.equal(created.code, 0); assert.deepEqual(JSON.parse(created.stdout), { initialized: true, adminCount: 2 });
    assert.equal((await invoke([...args, "--confirm-bootstrap"], input)).code, 1);
    const store = f.open();
    assert.ok((await store.login({ username: "fixture-one", password: f.password })).token);
  } finally { f.cleanup(); }
});
