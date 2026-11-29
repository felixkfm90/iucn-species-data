import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createSharedProjectSnapshot, inspectSharedProjectDatabase, validateAndRestoreSharedProjectSnapshot } from "../../nas/snapshot.mjs";
import { createLightroomCatalogTransfer } from "../lightroom-catalog-transfer.mjs";
import { createSharedProjectClient } from "./client.mjs";
import { createSharedProjectHttp } from "./http.mjs";
import { readLightroomArchiveRequirements } from "./lightroom-handoff.mjs";
import { createSharedProjectStore } from "./store.mjs";
import { fixture } from "./test-fixtures.mjs";

const transfer = createLightroomCatalogTransfer({ inspectDevice: async () => ({ local: true, lightroomOpen: false }), available: async () => 100000 });
const route = "lightroom-handoff";

async function testPackage(temp) {
  const catalogPath = path.join(temp.root, "FN.lrcat"), catalogId = "fn-katalog";
  const packageDirectory = path.join(temp.root, "catalog-packages");
  await fs.mkdir(packageDirectory);
  await fs.writeFile(catalogPath, "Synthetischer Katalog");
  await fs.writeFile(path.join(temp.root, "FN.lrcat-data"), "Synthetische Begleitdaten");
  const packageName = "erstfassung";
  const packageRoot = path.join(packageDirectory, packageName);
  const first = { ...await transfer.prepare({ catalogPath, catalogId, packageRoot }), packageName };
  return { first, packageDirectory };
}

test("Lightroom-Zuteilung bleibt nach Neustart und Sitzungsablauf am Gerät und verlangt verifizierte Rückgabe", async t => {
  const temp = fixture();
  let service;
  t.after(async () => { await service?.close(); temp.cleanup(); });
  let clock = Date.parse("2026-11-21T12:00:00Z");
  const { first, packageDirectory } = await testPackage(temp);
  const options = { lightroomCatalogRoot: packageDirectory, clock: () => clock };
  let { store, a } = await temp.initialized(options);
  const desktop = (username, deviceLabel) => store.login({ username, password: temp.password, deviceLabel, deviceRenewal: "desktop" });
  const owner = await desktop("fixture-admin-a", "PC A");
  const samePersonOtherDevice = await desktop("fixture-admin-a", "Ersatz-PC");
  const otherOwner = await desktop("fixture-admin-b", "PC B");
  const paired = await store.login({ username: "fixture-admin-a", password: temp.password, deviceLabel: "Lesegerät", scope: "read" });
  let url;
  async function listen() {
    service = createSharedProjectHttp({ store });
    ({ url } = await service.listen());
  }
  await listen();
  async function request(token, data, suffix = route) {
    const result = await fetch(`${url}/api/v1/${suffix}`, {
      method: data ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, ...(data && { "content-type": "application/json" }) },
      ...(data && { body: JSON.stringify(data) }),
    });
    return { status: result.status, data: await result.json() };
  }
  const initialize = { action: "initialize", catalogId: first.catalogId, revision: first.revision, packageName: first.packageName, confirmed: true };
  assert.equal((await request(a.token)).data.error.code, "lightroom_handoff_device_required");
  assert.equal((await request(paired.token)).status, 403);
  assert.equal((await request(owner.token, undefined, "capabilities")).data.lightroomHandoff, 1);
  assert.equal((await request(owner.token, { ...initialize, packageName: "../andere" })).status, 400);
  assert.equal((await request(owner.token, { ...initialize, revision: "0".repeat(64) })).data.error.code, "lightroom_handoff_package_changed");
  assert.equal((await request(owner.token)).data.head, null);
  assert.equal((await request(owner.token, initialize)).data.head.revision, first.revision);

  const assignmentId = randomUUID(), checkout = { action: "checkout", assignmentId, revision: first.revision };
  const firstCatalog = path.join(packageDirectory, first.packageName, "catalog", "FN.lrcat");
  const firstBytes = await fs.readFile(firstCatalog);
  await fs.writeFile(firstCatalog, "Beschädigte Erstfassung");
  assert.equal((await request(owner.token, checkout)).data.error.code, "lightroom_handoff_package_unavailable");
  assert.equal((await request(owner.token)).data.assignment, null);
  await fs.writeFile(firstCatalog, firstBytes);
  const granted = await request(owner.token, checkout);
  assert.equal(granted.status, 200);
  assert.equal(granted.data.assignment.id, assignmentId);
  assert.deepEqual((await request(owner.token, checkout)).data, granted.data);
  assert.equal((await request(otherOwner.token, { ...checkout, assignmentId: randomUUID() })).data.error.code, "lightroom_handoff_in_use");
  assert.equal((await request(samePersonOtherDevice.token, checkout)).data.error.code, "lightroom_handoff_in_use");
  assert.equal((await request(otherOwner.token)).data.assignment.ownDevice, false);
  assert.equal(Object.hasOwn((await request(otherOwner.token)).data.assignment, "id"), false);

  await service.close();
  store.close();
  clock += 13 * 60 * 60 * 1000;
  store = temp.open(options);
  await listen();
  const ownerRenewed = store.refresh(owner.device.token);
  const otherRenewed = store.refresh(otherOwner.device.token);
  const samePersonRenewed = store.refresh(samePersonOtherDevice.device.token);
  assert.equal((await request(otherRenewed.token)).data.assignment.ownDevice, false);
  assert.equal((await request(ownerRenewed.token)).data.assignment.id, assignmentId);

  const local = await transfer.restore({ packageRoot: path.join(packageDirectory, first.packageName),
    destination: path.join(temp.root, "pc-a"), expectedRevision: first.revision });
  await fs.writeFile(local.catalogPath, "Bearbeitete Fassung");
  const newName = "rueckgabe-eins", newRoot = path.join(packageDirectory, newName);
  const next = await transfer.prepare({ catalogPath: local.catalogPath, packageRoot: newRoot });
  const release = { action: "return", assignmentId, revision: next.revision, packageName: newName, confirmed: true };
  assert.equal((await request(samePersonRenewed.token, release)).data.error.code, "lightroom_handoff_not_holder");
  assert.equal((await request(ownerRenewed.token, { ...release, packageName: first.packageName })).data.error.code, "lightroom_handoff_package_reused");
  const transferredFile = path.join(newRoot, "catalog", "FN.lrcat");
  await fs.writeFile(transferredFile, "Verändertes Paket");
  assert.equal((await request(ownerRenewed.token, release)).data.error.code, "lightroom_handoff_package_unavailable");
  assert.equal((await request(ownerRenewed.token)).data.head.revision, first.revision);
  assert.equal((await request(ownerRenewed.token)).data.assignment.id, assignmentId);
  await fs.writeFile(transferredFile, "Bearbeitete Fassung");
  const incompleteName = "rueckgabe-ohne-begleiter";
  const incompleteRoot = path.join(packageDirectory, incompleteName);
  await fs.cp(newRoot, incompleteRoot, { recursive: true });
  await fs.unlink(path.join(incompleteRoot, "catalog", "FN.lrcat-data"));
  const incompleteManifest = path.join(incompleteRoot, "catalog", "fn-catalog-transfer.json");
  const { revision: oldRevision, ...body } = JSON.parse(await fs.readFile(incompleteManifest, "utf8"));
  body.entries = body.entries.filter(entry => entry.path !== "FN.lrcat-data");
  const incompleteRevision = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  assert.notEqual(incompleteRevision, oldRevision);
  await fs.writeFile(incompleteManifest, JSON.stringify({ ...body, revision: incompleteRevision }));
  assert.equal((await transfer.verify({ packageRoot: incompleteRoot })).companion, "absent");
  assert.equal((await request(ownerRenewed.token, { ...release, packageName: incompleteName, revision: incompleteRevision })).data.error.code,
    "lightroom_handoff_companion_missing");
  assert.equal((await request(ownerRenewed.token)).data.assignment.id, assignmentId);
  const returned = await request(ownerRenewed.token, release);
  assert.equal(returned.status, 200);
  assert.equal(returned.data.receipt.package.revision, next.revision);
  assert.deepEqual((await request(ownerRenewed.token, release)).data, returned.data);
  const nextAssignment = { action: "checkout", assignmentId: randomUUID(), revision: next.revision };
  const otherAssignment = { ...nextAssignment, assignmentId: randomUUID() };
  const races = await Promise.all([request(ownerRenewed.token, nextAssignment), request(otherRenewed.token, otherAssignment)]);
  const losingIndex = races[0].status === 200 ? 1 : 0;
  assert.equal(races[1 - losingIndex].status, 200);
  assert.ok(["lightroom_handoff_in_use", "lightroom_handoff_verifying"].includes(races[losingIndex].data.error.code));
  const retry = losingIndex === 0 ? await request(ownerRenewed.token, nextAssignment) : await request(otherRenewed.token, otherAssignment);
  assert.equal(retry.data.error.code, "lightroom_handoff_in_use");
  assert.deepEqual((await request(ownerRenewed.token, release)).data, returned.data);
  assert.equal((await request(ownerRenewed.token, checkout)).data.error.code, "lightroom_handoff_closed");
  const view = (await request(ownerRenewed.token)).data;
  assert.equal(view.head.revision, next.revision);
  assert.equal(view.previous.revision, first.revision);
  assert.ok(view.assignment);

  const snapshotDirectory = path.join(temp.root, "snapshot"), restoredPath = path.join(temp.root, "restored.sqlite");
  const backup = await createSharedProjectSnapshot({ filename: temp.filename, destination: snapshotDirectory,
    expectedProjectId: view.projectId, localStorageConfirmed: true });
  await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: restoredPath, expectedProjectId: view.projectId,
    expectedSha256: backup.sha256, localStorageConfirmed: true });
  const restored = createSharedProjectStore({ ...options, filename: restoredPath, localStorageConfirmed: true });
  try { assert.deepEqual(restored.lightroomHandoff.status(ownerRenewed.token), view); }
  finally { restored.close(); }

  clock += 31 * 24 * 60 * 60 * 1000;
  assert.throws(() => store.refresh(owner.device.token), error => error.code === "authentication_required");
  const original = losingIndex === 1 ? owner : otherOwner;
  const replacement = await desktop(original.user.username, "Neu registrierter PC");
  assert.notEqual(replacement.device.id, original.device.id);
  const locked = (await request(replacement.token)).data;
  assert.equal(locked.assignment.ownDevice, false);
  assert.equal(locked.head.revision, view.head.revision);
  assert.equal((await request(replacement.token, { ...nextAssignment, assignmentId: randomUUID() })).data.error.code, "lightroom_handoff_in_use");

  const db = new DatabaseSync(temp.filename);
  try {
    assert.equal(inspectSharedProjectDatabase(db).projectId, view.projectId);
    const row = db.prepare("SELECT value FROM meta WHERE key=?").get("lightroom_handoff:state");
    const state = JSON.parse(row.value);
    state.returnCount++;
    db.prepare("UPDATE meta SET value=? WHERE key=?").run(JSON.stringify(state), "lightroom_handoff:state");
    assert.throws(() => inspectSharedProjectDatabase(db), /Übergabe ist widersprüchlich/);
  } finally { db.close(); }
});

test("Zwei Explorer-Clients wechseln eine echte geprüfte Lightroom-Fassung über den Projektdienst", async t => {
  const temp = fixture(), clients = [];
  let service;
  t.after(async () => {
    for (const client of clients) await client.close();
    await service?.close();
    temp.cleanup();
  });
  const { first, packageDirectory } = await testPackage(temp);
  const { store } = await temp.initialized({ lightroomCatalogRoot: packageDirectory });
  service = createSharedProjectHttp({ store });
  const { url: baseUrl } = await service.listen();
  async function login(suffix) {
    const client = createSharedProjectClient({ filename: path.join(temp.root, `explorer-${suffix}.sqlite`),
      localStorageConfirmed: true, allowLoopbackHttp: true });
    clients.push(client);
    await client.connect({ baseUrl, username: `fixture-admin-${suffix}`, password: temp.password });
    return client;
  }
  const [a, b] = await Promise.all([login("a"), login("b")]);
  const { binding: bindingA, head } = await a.readLightroomHandoff();
  assert.equal(head, null);
  await a.applyLightroomHandoff({ binding: bindingA, input: { action: "initialize", catalogId: first.catalogId,
    revision: first.revision, packageName: first.packageName, confirmed: true } });
  const assignmentA = randomUUID();
  await a.applyLightroomHandoff({ binding: bindingA, input: { action: "checkout", assignmentId: assignmentA, revision: first.revision } });
  const readB = await b.readLightroomHandoff();
  const assignmentB = randomUUID();
  const attempt = revision => b.applyLightroomHandoff({ binding: readB.binding, input: { action: "checkout", assignmentId: assignmentB, revision } });
  assert.equal(readB.assignment.ownDevice, false);
  assert.equal(Object.hasOwn(readB.assignment, "id"), false);
  await assert.rejects(attempt(first.revision), error => error.code === "lightroom_handoff_in_use");

  const copy = await transfer.restore({ packageRoot: path.join(packageDirectory, first.packageName),
    destination: path.join(temp.root, "pc-a-work"), expectedRevision: first.revision });
  await fs.writeFile(copy.catalogPath, "Auf PC A aktualisiert");
  const packageName = "pc-a-rueckgabe";
  const next = await transfer.prepare({ catalogPath: copy.catalogPath, packageRoot: path.join(packageDirectory, packageName) });
  const result = await a.applyLightroomHandoff({ binding: bindingA, input: { action: "return", assignmentId: assignmentA,
    revision: next.revision, packageName, confirmed: true } });
  assert.equal(result.receipt.package.revision, next.revision);
  assert.equal(Object.hasOwn(result.receipt, "deviceId"), false);
  const assigned = await attempt(next.revision);
  assert.equal(assigned.assignment.ownDevice, true);
  assert.equal(assigned.previous.revision, first.revision);
  const secondCopy = await transfer.restore({ packageRoot: path.join(packageDirectory, assigned.head.packageName),
    destination: path.join(temp.root, "pc-b-work"), expectedRevision: assigned.head.revision });
  assert.equal(await fs.readFile(secondCopy.catalogPath, "utf8"), "Auf PC A aktualisiert");
});

test("Nur derselbe Admin mit dem gebundenen Nachweis erhält seine Zuteilung nach Geräteablauf zurück", async t => {
  const temp = fixture();
  let service;
  t.after(async () => { await service?.close(); temp.cleanup(); });
  let clock = Date.parse("2026-11-21T12:00:00Z");
  const { first, packageDirectory } = await testPackage(temp);
  const options = { lightroomCatalogRoot: packageDirectory, clock: () => clock };
  let { store } = await temp.initialized(options);
  const desktop = (name, label, extra) => store.login({ username: `fixture-admin-${name}`, password: temp.password,
    deviceLabel: label, ...extra });
  const original = await desktop("a", "Ausgangs-PC", { deviceRenewal: "desktop" });
  let baseUrl;
  async function listen() {
    service = createSharedProjectHttp({ store });
    ({ url: baseUrl } = await service.listen());
  }
  await listen();
  async function request(login, data) {
    const result = await fetch(`${baseUrl}/api/v1/${route}`, {
      method: data ? "POST" : "GET", headers: { authorization: `Bearer ${login.token}`, ...(data && { "content-type": "application/json" }) },
      ...(data && { body: JSON.stringify(data) }),
    });
    return { status: result.status, data: await result.json() };
  }
  const start = { action: "initialize", catalogId: first.catalogId, revision: first.revision, packageName: first.packageName, confirmed: true };
  assert.equal((await request(original, start)).status, 200);
  const recoveryProof = randomBytes(32).toString("hex"), recoveryHash = createHash("sha256").update(recoveryProof).digest("hex");
  const assignmentId = randomUUID(), revision = first.revision;
  const checkout = { action: "checkout", assignmentId, revision, recoveryHash };
  const reconnect = { action: "reconnect", assignmentId, revision, recoveryProof, confirmed: true };
  const granted = await request(original, checkout);
  assert.equal(granted.status, 200);
  assert.equal(granted.data.recoverySupported, true);
  assert.equal(Object.hasOwn(granted.data.assignment, "recoveryHash"), false);
  assert.deepEqual(await request(original, checkout), granted);
  assert.equal((await request(original, { action: "checkout", assignmentId, revision })).data.error.code, "lightroom_handoff_checkout_changed");
  assert.equal((await request(original, { ...checkout, recoveryHash: "f".repeat(64) })).data.error.code, "lightroom_handoff_checkout_changed");

  const expiry = Date.parse(original.device.expiresAt);
  clock = expiry - 60 * 60 * 1000;
  const premature = await desktop("a", "Vorzeitig registriert");
  assert.equal((await request(premature)).data.assignment.canReconnect, undefined);
  assert.equal((await request(premature, reconnect)).data.error.code, "lightroom_handoff_reconnect_unavailable");

  await service.close();
  store.close();
  clock = expiry;
  store = temp.open(options);
  await listen();
  const newcomer = await desktop("a", "Erneut angemeldet", { deviceRenewal: "desktop" });
  const challenger = await desktop("a", "Anderer PC desselben Kontos", { deviceRenewal: "desktop" });
  const otherAdmin = await desktop("b", "Anderer Benutzer", { deviceRenewal: "desktop" });
  const reader = await desktop("a", "Lesegerät", { scope: "read" });
  assert.notEqual(newcomer.device.id, original.device.id);
  const eligible = (await request(newcomer)).data.assignment;
  assert.deepEqual(Object.keys(eligible).sort(), ["baseRevision", "canReconnect", "ownDevice", "startedAt"]);
  assert.equal(eligible.canReconnect, true);
  assert.equal(eligible.ownDevice, false);
  assert.equal((await request(premature, reconnect)).data.error.code, "lightroom_handoff_reconnect_unavailable");
  assert.equal((await request(otherAdmin)).data.assignment.canReconnect, undefined);
  assert.equal((await request(otherAdmin, reconnect)).data.error.code, "lightroom_handoff_reconnect_denied");
  assert.equal((await request(reader, reconnect)).status, 403);
  assert.equal((await request(original, reconnect)).status, 401);
  assert.equal((await request(newcomer, { ...reconnect, revision: "0".repeat(64) })).data.error.code, "lightroom_handoff_reconnect_denied");
  assert.equal((await request(newcomer, { ...reconnect, recoveryProof: "0".repeat(64) })).data.error.code, "lightroom_handoff_reconnect_denied");
  assert.equal((await request(newcomer, { ...reconnect, confirmed: false })).status, 400);

  const races = await Promise.all([request(newcomer, reconnect), request(challenger, reconnect)]);
  const winner = races[0].status === 200 ? newcomer : challenger;
  const stalled = winner === newcomer ? challenger : newcomer;
  assert.deepEqual(races.map(result => result.status).sort(), [200, 409]);
  const rebound = await request(winner);
  assert.deepEqual(rebound.data.assignment, granted.data.assignment);
  assert.deepEqual(await request(winner, reconnect), rebound);
  assert.equal((await request(stalled)).data.assignment.canReconnect, undefined);
  assert.equal((await request(stalled, reconnect)).data.error.code, "lightroom_handoff_reconnect_unavailable");
  assert.ok(store.devices(winner.token).find(row => row.id === original.device.id).revoked);

  const working = await transfer.restore({ packageRoot: path.join(packageDirectory, first.packageName),
    destination: path.join(temp.root, "arbeitskopie"), expectedRevision: first.revision });
  await fs.writeFile(working.catalogPath, "Bearbeitung blieb auf demselben Testgerät");
  const packageName = "nach-wiederverbindung", next = await transfer.prepare({ catalogPath: working.catalogPath,
    packageRoot: path.join(packageDirectory, packageName) });
  const release = { action: "return", assignmentId, revision: next.revision, packageName, confirmed: true };
  assert.equal((await request(stalled, release)).data.error.code, "lightroom_handoff_not_holder");
  const returned = await request(winner, release);
  assert.equal(returned.status, 200);
  assert.equal(returned.data.receipt.deviceId, winner.device.id);
  assert.equal(Object.hasOwn(returned.data.receipt, "recoveryHash"), false);
  assert.deepEqual(await request(winner, release), returned);
  const recover = { ...release, action: "recover-return", recoveryProof };
  assert.deepEqual(await request(winner, recover), returned);
  assert.equal((await request(stalled, recover)).data.error.code, "lightroom_handoff_return_recovery_unavailable");

  const revokedProof = randomBytes(32).toString("hex"), revokedAssignment = randomUUID();
  const revokedCheckout = { action: "checkout", assignmentId: revokedAssignment, revision: next.revision,
    recoveryHash: createHash("sha256").update(revokedProof).digest("hex") };
  clock += 60 * 60 * 1000;
  const successor = await desktop("b", "PC mit der nächsten Fassung", { deviceRenewal: "desktop" });
  assert.equal((await request(successor, revokedCheckout)).status, 200);

  clock = Date.parse(winner.device.expiresAt);
  const authenticatedSuccessor = store.refresh(successor.device.token);
  const activeBefore = await request(authenticatedSuccessor);
  const receiptReader = await desktop("a", "Neu angemeldeter ursprünglicher PC", { deviceRenewal: "desktop" });
  assert.equal((await request(winner, recover)).status, 401);
  assert.equal((await request(authenticatedSuccessor, recover)).data.error.code, "lightroom_handoff_return_recovery_denied");
  assert.equal((await request(receiptReader, { ...recover, recoveryProof: "0".repeat(64) })).data.error.code, "lightroom_handoff_return_recovery_denied");
  assert.equal((await request(receiptReader, { ...recover, packageName: "anderes-paket" })).data.error.code, "lightroom_handoff_return_recovery_denied");
  assert.equal((await request(receiptReader, { ...recover, revision: first.revision })).data.error.code, "lightroom_handoff_return_recovery_denied");
  assert.deepEqual(await request(receiptReader, recover), returned);
  assert.deepEqual(await request(authenticatedSuccessor), activeBefore);
  assert.equal(store.devices(receiptReader.token).find(row => row.id === winner.device.id).revoked, false);
  store.revokeDevice(receiptReader.token, winner.device.id);
  assert.equal((await request(receiptReader, recover)).data.error.code, "lightroom_handoff_return_recovery_unavailable");
  assert.deepEqual(await request(authenticatedSuccessor), activeBefore);

  store.revokeDevice(authenticatedSuccessor.token, successor.device.id);
  clock = Date.parse(successor.device.expiresAt) + 1;
  const replacement = await desktop("b", "Nach Gerätewiderruf erneut angemeldet");
  assert.equal((await request(replacement)).data.assignment.canReconnect, undefined);
  assert.equal((await request(replacement, { action: "reconnect", assignmentId: revokedAssignment, revision: next.revision,
    recoveryProof: revokedProof, confirmed: true })).data.error.code, "lightroom_handoff_reconnect_unavailable");
  const db = new DatabaseSync(temp.filename);
  try {
    assert.equal(inspectSharedProjectDatabase(db).projectId, rebound.data.projectId);
    const audits = db.prepare("SELECT actor_id, target FROM audit WHERE action='lightroom-catalog-reconnect'").all();
    assert.deepEqual(audits.map(row => ({ ...row })), [{ actor_id: winner.user.id, target: first.catalogId }]);
  } finally { db.close(); }
});

test("Der Wiederanlauf braucht zwei verschiedene Admin-Konten und gibt nur die geprüfte Archivfassung frei", async t => {
  const temp = fixture();
  let service, url;
  t.after(async () => { await service?.close(); temp.cleanup(); });
  let clock = Date.parse("2026-11-21T12:00:00Z");
  const { first, packageDirectory } = await testPackage(temp);
  const options = { lightroomCatalogRoot: packageDirectory, clock: () => clock };
  let { store } = await temp.initialized(options);
  async function listen() {
    service = createSharedProjectHttp({ store });
    ({ url } = await service.listen());
  }
  async function request(session, body) {
    const response = await fetch(`${url}/api/v1/${route}`, { method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${session.token}`, ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  }
  const desktop = (account, deviceLabel) => store.login({ username: `fixture-admin-${account}`, password: temp.password, deviceLabel, deviceRenewal: "desktop" });
  await listen();
  const original = await desktop("a", "Erster PC"), observer = await desktop("b", "Zweiter PC");
  const assignmentId = randomUUID(), recoveryProof = randomBytes(32).toString("hex");
  const recoveryHash = createHash("sha256").update(recoveryProof).digest("hex");
  assert.equal((await request(original, { action: "initialize", catalogId: first.catalogId, revision: first.revision,
    packageName: first.packageName, confirmed: true })).status, 200);
  assert.equal((await request(original, { action: "checkout", assignmentId, revision: first.revision, recoveryHash })).status, 200);
  const proposal = (revision, generation) => ({ action: "recovery-propose", revision, generation, confirmed: true });
  assert.equal((await request(observer)).data.recoveryReviewSupported, true);
  assert.equal((await request(observer)).data.recoveryReview, undefined);
  assert.equal((await request(observer, proposal(first.revision, "0".repeat(64)))).data.error.code, "lightroom_handoff_recovery_ineligible");

  clock += 31 * 24 * 60 * 60 * 1000;
  const replacement = await desktop("a", "Erneuerter PC"), proposer = await desktop("b", "Vorschlag"), sameAccount = await desktop("b", "Anderer Browser");
  const firstGeneration = (await request(proposer)).data.recoveryReview.generation;
  assert.match(firstGeneration, /^[a-f0-9]{64}$/u);
  const pending = (await request(proposer, proposal(first.revision, firstGeneration))).data.recoveryReview;
  assert.equal(pending.state, "pending");
  assert.equal(pending.deviceStatus, "expired");
  assert.equal(pending.ownProposal, true);
  assert.deepEqual((await request(proposer, proposal(first.revision, firstGeneration))).data.recoveryReview, pending);
  assert.equal((await request(replacement)).data.recoveryReview.ownProposal, false);
  const approve = (review, revision) => ({ action: "recovery-approve", proposalId: review.proposalId, revision, confirmed: true });
  assert.equal((await request(sameAccount, approve(pending, first.revision))).data.error.code, "lightroom_handoff_recovery_second_admin");
  assert.equal((await request(replacement, { ...approve(pending, first.revision), action: "recovery-cancel" })).data.error.code,
    "lightroom_handoff_recovery_not_proposer");

  // A genuine rebind is still allowed while a fallback is pending. A stale approval must never retire that device.
  assert.equal((await request(replacement, { action: "reconnect", assignmentId, revision: first.revision, recoveryProof, confirmed: true })).status, 200);
  assert.equal((await request(proposer, approve(pending, first.revision))).data.error.code, "lightroom_handoff_recovery_ineligible");
  const local = await transfer.restore({ packageRoot: path.join(packageDirectory, first.packageName),
    destination: path.join(temp.root, "erhaltene-arbeitskopie"), expectedRevision: first.revision });
  await fs.writeFile(local.catalogPath, "Unveränderte Arbeitskopie nach Rückgabe");
  const packageName = "rueckgabe", packageRoot = path.join(packageDirectory, packageName);
  const next = await transfer.prepare({ catalogPath: local.catalogPath, packageRoot });
  const returned = await request(replacement, { action: "return", assignmentId, revision: next.revision, packageName, confirmed: true });
  assert.equal(returned.data.receipt.package.revision, next.revision);

  const displacedId = randomUUID(), checkout = { action: "checkout", assignmentId: displacedId, revision: next.revision };
  assert.equal((await request(replacement, checkout)).status, 200);
  store.revokeDevice(proposer.token, replacement.device.id);
  const approver = await desktop("a", "Prüfung und Zustimmung");
  const displacedGeneration = (await request(proposer)).data.recoveryReview.generation;
  const revoked = (await request(proposer, proposal(next.revision, displacedGeneration))).data.recoveryReview;
  assert.equal(revoked.deviceStatus, "revoked");
  const undone = (await request(sameAccount, { ...approve(revoked, next.revision), action: "recovery-cancel" })).data;
  assert.ok(undone.assignment);
  assert.equal(undone.recoveryReview.state, "available");
  assert.equal((await request(approver, approve(revoked, next.revision))).data.error.code, "lightroom_handoff_recovery_changed");

  const withdrawn = (await request(proposer, proposal(next.revision, displacedGeneration))).data.recoveryReview;
  store.revokeDevice(approver.token, proposer.device.id);
  assert.equal((await request(approver, approve(withdrawn, next.revision))).data.error.code, "lightroom_handoff_recovery_changed");
  const active = (await request(sameAccount, proposal(next.revision, displacedGeneration))).data.recoveryReview;
  await service.close();
  store.close();
  store = temp.open(options);
  await listen();
  assert.equal((await request(approver)).data.recoveryReview.proposalId, active.proposalId);

  const catalog = path.join(packageRoot, "catalog", "FN.lrcat");
  const catalogBytes = await fs.readFile(catalog);
  await fs.writeFile(catalog, "Ungültige Archivfassung");
  assert.equal((await request(approver, approve(active, next.revision))).data.error.code, "lightroom_handoff_package_unavailable");
  assert.ok((await request(approver)).data.assignment);
  await fs.writeFile(catalog, catalogBytes);
  const accepted = (await request(approver, approve(active, next.revision))).data;
  assert.equal(accepted.assignment, null);
  assert.equal(accepted.recoveryReview, undefined);
  assert.deepEqual(accepted.head, returned.data.receipt.package);
  assert.equal(accepted.previous.revision, first.revision);
  assert.equal((await request(approver, checkout)).data.error.code, "lightroom_handoff_retired");
  assert.deepEqual(await fs.readFile(catalog), catalogBytes);
  assert.equal(await fs.readFile(local.catalogPath, "utf8"), "Unveränderte Arbeitskopie nach Rückgabe");

  const disposition = { action: "recovery-disposition", assignmentId: displacedId, revision: next.revision };
  assert.equal((await request(sameAccount, disposition)).data.error.code, "lightroom_handoff_retirement_unknown");
  assert.equal((await request(approver, { ...disposition, revision: first.revision })).data.error.code, "lightroom_handoff_retirement_unknown");
  assert.equal((await request(replacement, disposition)).status, 401);
  const disclosed = await request(approver, disposition);
  assert.deepEqual(disclosed.data, { retirement: { assignmentId: displacedId, revision: next.revision, completedAt: new Date(clock).toISOString() } });
  assert.equal((await request(sameAccount, { ...checkout, assignmentId: randomUUID() })).data.assignment.ownDevice, true);
  assert.deepEqual((await request(approver, disposition)).data, disclosed.data);
  assert.ok((await request(approver)).data.assignment);

  // Another disabled assignment can still point at the same unchanged archive. An earlier proposal view must not apply to it.
  store.revokeDevice(approver.token, sameAccount.device.id);
  const later = (await request(approver)).data.recoveryReview;
  assert.equal(later.state, "available");
  assert.notEqual(later.generation, displacedGeneration);
  assert.equal((await request(approver, proposal(next.revision, displacedGeneration))).data.error.code, "lightroom_handoff_recovery_changed");
  assert.deepEqual((await request(approver)).data.recoveryReview, later);
  assert.equal((await request(approver, proposal(next.revision, later.generation))).data.recoveryReview.state, "pending");

  const snapshotDirectory = path.join(temp.root, "recovery-snapshot"), restoredPath = path.join(temp.root, "recovery-restored.sqlite");
  const backup = await createSharedProjectSnapshot({ filename: temp.filename, destination: snapshotDirectory,
    expectedProjectId: accepted.projectId, localStorageConfirmed: true });
  await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory, destination: restoredPath, expectedProjectId: accepted.projectId,
    expectedSha256: backup.sha256, localStorageConfirmed: true });
  const restored = createSharedProjectStore({ ...options, filename: restoredPath, localStorageConfirmed: true });
  try { assert.deepEqual(await restored.lightroomHandoff.act(approver.token, disposition), disclosed.data); }
  finally { restored.close(); }
  const database = new DatabaseSync(restoredPath);
  try {
    assert.equal(inspectSharedProjectDatabase(database).projectId, accepted.projectId);
    assert.equal(database.prepare("SELECT count(*) AS n FROM audit WHERE action=?").get("lightroom-recovery-approve").n, 1);
    database.prepare("UPDATE devices SET revoked=0 WHERE id=?").run(replacement.device.id);
    assert.throws(() => inspectSharedProjectDatabase(database), /Übergabe ist widersprüchlich/);
  } finally { database.close(); }
});

test("Bestehende Projekte ohne vorbereiteten Übergabeordner bieten die Zuteilung nicht an", async t => {
  const temp = fixture();
  const { store, a } = await temp.initialized();
  const service = createSharedProjectHttp({ store });
  t.after(async () => { await service.close(); temp.cleanup(); });
  const { url } = await service.listen();
  const headers = { authorization: `Bearer ${a.token}` };
  const capabilities = await (await fetch(`${url}/api/v1/capabilities`, { headers })).json();
  assert.equal(Object.hasOwn(capabilities, "lightroomHandoff"), false);
  assert.equal((await fetch(`${url}/api/v1/${route}`, { headers })).status, 404);
  const db = new DatabaseSync(temp.filename, { readOnly: true });
  try { assert.deepEqual(readLightroomArchiveRequirements(db, a.projectId), { catalogId: null, packages: [] }); }
  finally { db.close(); }
});

test("Lightroom-Archivbedarf folgt bestätigten Fassungen und lässt Arbeitsstände und private Belege aus", async t => {
  const temp = fixture();
  t.after(() => temp.cleanup());
  const { first, packageDirectory } = await testPackage(temp);
  const { store } = await temp.initialized({ lightroomCatalogRoot: packageDirectory });
  const session = await store.login({ username: "fixture-admin-a", password: temp.password, deviceLabel: "PC A", deviceRenewal: "desktop" });
  const act = input => store.lightroomHandoff.act(session.token, input);
  await act({ action: "initialize", catalogId: first.catalogId, revision: first.revision, packageName: first.packageName, confirmed: true });

  const known = [first];
  const recoveryHash = createHash("sha256").update(randomBytes(32)).digest("hex");
  const returnedAssignments = ["00000000-0000-4000-8000-000000000009", "00000000-0000-4000-8000-000000000001"];
  for (const [index, packageName] of ["zuerst-zurueck", "danach-zurueck", "nicht-bestaetigt"].entries()) {
    const base = known.at(-1), assignmentId = returnedAssignments[index] ?? randomUUID();
    await act({ action: "checkout", assignmentId, revision: base.revision, recoveryHash });
    const { catalogPath } = await transfer.restore({ packageRoot: path.join(packageDirectory, base.packageName),
      destination: path.join(temp.root, `arbeit-${index}`), expectedRevision: base.revision });
    await fs.writeFile(catalogPath, `Bearbeitete Fassung ${index}`);
    const descriptor = { ...await transfer.prepare({ catalogPath, packageRoot: path.join(packageDirectory, packageName) }), packageName };
    if (index < returnedAssignments.length) {
      await act({ action: "return", assignmentId, revision: descriptor.revision, packageName, confirmed: true });
      known.push(descriptor);
    }
  }

  const db = new DatabaseSync(temp.filename);
  try {
    assert.deepEqual(readLightroomArchiveRequirements(db, session.projectId), { catalogId: first.catalogId, packages: known });
    const key = `lightroom_handoff:return:${returnedAssignments[0]}`;
    const receipt = JSON.parse(db.prepare("SELECT value FROM meta WHERE key=?").get(key).value);
    assert.equal(receipt.recoveryHash, recoveryHash);
    receipt.ordinal = 2;
    db.prepare("UPDATE meta SET value=? WHERE key=?").run(JSON.stringify(receipt), key);
    assert.throws(() => readLightroomArchiveRequirements(db, session.projectId), { code: "lightroom_handoff_invalid_state" });
  } finally { db.close(); }
});
