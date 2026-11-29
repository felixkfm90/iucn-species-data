import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createExplorerServer } from "./server.mjs";
import { createEditableFixture, registerFixtureCleanup, serverFixtureStoragePaths } from "./server-test-fixtures.mjs";
import { fixture } from "./shared-project/test-fixtures.mjs";
import { createSharedProjectHttp } from "./shared-project/http.mjs";
import { createMemoryCredentialStore } from "./shared-project/client.mjs";

const values = { german: "Gemeinsamer Testvogel", english: "Shared test bird", scientificName: "Fictus communis", size: "20 cm", weight: "50 g", lifeExpectancy: "5 Jahre" };
async function setup(t, { loseResponse = false, changeUserAtPost = false, failBeforePost = false } = {}) {
  const project = fixture(); let remote, server, writes = 0, origin, token;
  t.after(async () => { await server?.close(); await remote?.close(); project.cleanup(); });
  const initialized = await project.initialized(); remote = createSharedProjectHttp({ store: initialized.store }); const address = await remote.listen();
  const repoRoot = await createEditableFixture(), register = registerFixtureCleanup(t, repoRoot);
  const localFiles = ["species_list.json", "speciesData.json"];
  const original = await Promise.all(localFiles.map(name => fs.readFile(path.join(repoRoot, name))));
  const credentialStore = createMemoryCredentialStore();
  const options = { repoRoot, ...serverFixtureStoragePaths(repoRoot), port: 0,
    websitePagesService: { snapshot: async () => ({ pages: [] }) },
    websiteAltTextsService: { snapshot: async () => ({ transfer: { running: false } }), close: async () => {} },
    sharedProjectOptions: { filename: path.join(project.root, "personal.sqlite"), localStorageConfirmed: true, allowLoopbackHttp: true,
      credentialStore, fetchImpl: async (url, options) => {
        if (failBeforePost && options?.method === "POST" && String(url).endsWith("/api/v1/objects")) {
          failBeforePost = false;
          throw new Error("No create request reached the server");
        }
        if (changeUserAtPost && options?.method === "POST" && String(url).endsWith("/api/v1/objects")) {
          changeUserAtPost = false;
          const input = JSON.parse(options.body), current = initialized.store.me(initialized.a.token);
          assert.equal(input.boundSpeciesCreation, true); assert.equal(input.expectedUserVersion, current.version);
          initialized.store.updateUser(initialized.b.token, current.id, { expectedVersion: current.version, displayName: "Updated during own creation test" });
        }
        const response = await fetch(url, options);
        if (options?.method === "POST" && String(url).endsWith("/api/v1/objects")) {
          writes++;
          if (loseResponse) { loseResponse = false; await response.arrayBuffer(); throw new Error("Own lost write acknowledgement"); }
        }
        return response;
      } } };
  const start = async () => {
    server = await createExplorerServer(options);
    register(server);
    const local = await server.listen();
    origin = `http://127.0.0.1:${local.port}`;
    ({ token } = await (await fetch(`${origin}/api/session`)).json());
  };
  const post = async (route, body) => {
    const response = await fetch(`${origin}${route}`, { method: "POST", headers: { "Content-Type": "application/json", origin,
      "x-species-explorer-session": token }, body: JSON.stringify(body) });
    return { status: response.status, value: await response.json() };
  };
  const connect = user => post("/api/shared-project/connect", { baseUrl: address.url, username: user.username, password: project.password });
  await start();
  const connected = await connect(initialized.a.user);
  assert.equal(connected.status, 200); assert.ok(connected.value.status.user.version > 0);
  const workspace = await (await fetch(`${origin}/api/shared-project/species/workspace`)).json();
  return { ...initialized, repoRoot, post, connect, sourceScope: workspace.workspace.sourceScope, writes: () => writes,
    async reopen(user = initialized.a.user) { await server.close(); await start(); assert.equal((await connect(user)).status, 200); },
    async availability() {
      const response = await fetch(`${origin}/api/shared-project/species/new/availability`);
      return { status: response.status, value: await response.json() };
    },
    async assertLocalPreserved() {
      assert.deepEqual(await Promise.all(localFiles.map(name => fs.readFile(path.join(repoRoot, name)))), original);
      await assert.rejects(fs.access(path.join(repoRoot, "species-assets", values.german)), { code: "ENOENT" });
    } };
}

test("actual Explorer creates one source-bound shared draft while local species and media stay untouched", async t => {
  const f = await setup(t), availability = await f.availability();
  assert.equal(availability.status, 200); assert.deepEqual(availability.value, { available: true, source: "shared-project", sourceScope: f.sourceScope, creationJournalAvailable: true });
  assert.equal(f.writes(), 0); await f.assertLocalPreserved();
  const preview = await f.post("/api/shared-project/species/new/preview", { sourceScope: f.sourceScope, values });
  assert.equal(preview.status, 200, JSON.stringify(preview)); assert.equal(preview.value.species.id, "fictuscommunis");
  assert.equal(f.writes(), 0); await f.assertLocalPreserved();
  const created = await f.post("/api/shared-project/species/new/create", { token: preview.value.token });
  assert.equal(created.status, 200, JSON.stringify(created)); assert.equal(created.value.created, true);
  assert.equal(created.value.approvalPerformed, false); assert.equal(created.value.externalPublication, "not-performed");
  const object = f.store.getObject(f.a.token, "species", "fictuscommunis");
  assert.equal(object.approval, "draft"); assert.equal(object.data.input.german, values.german);
  assert.equal(object.data.generated, null); assert.deepEqual(object.data.assets.files, {});
  assert.equal(object.data.editorial.websiteUrl, null); assert.equal(f.writes(), 1); await f.assertLocalPreserved();
  const repeated = await f.post("/api/shared-project/species/new/create", { token: preview.value.token });
  assert.equal(repeated.status, 409); assert.equal(f.writes(), 1);
});

test("lost shared creation response recovers through explicit fresh server read without a second POST", async t => {
  const f = await setup(t, { loseResponse: true });
  const preview = await f.post("/api/shared-project/species/new/preview", { sourceScope: f.sourceScope, values }); assert.equal(preview.status, 200);
  const lost = await f.post("/api/shared-project/species/new/create", { token: preview.value.token }); assert.notEqual(lost.status, 200);
  assert.equal(f.writes(), 1); assert.equal(f.store.listObjects(f.a.token).length, 1);
  const refreshed = await f.post("/api/shared-project/refresh", {}); assert.equal(refreshed.status, 200);
  const recovered = await f.post("/api/shared-project/species/new/recover", { token: preview.value.token });
  assert.equal(recovered.status, 200, JSON.stringify(recovered)); assert.equal(recovered.value.recovered, true);
  assert.equal(recovered.value.created, false); assert.equal(f.writes(), 1); await f.assertLocalPreserved();
});

test("read-only recovery before any delivered create request cannot turn its ready token into a write", async t => {
  const f = await setup(t), preview = await f.post("/api/shared-project/species/new/preview", { sourceScope: f.sourceScope, values });
  assert.equal(preview.status, 200); assert.equal(f.writes(), 0);
  const recovered = await f.post("/api/shared-project/species/new/recover", { token: preview.value.token });
  assert.equal(recovered.status, 409); assert.equal(f.writes(), 0); assert.equal(f.store.listObjects(f.a.token).length, 0);
  const delayed = await f.post("/api/shared-project/species/new/create", { token: preview.value.token });
  assert.equal(delayed.status, 409); assert.equal(f.writes(), 0); await f.assertLocalPreserved();
});

test("actual Explorer creation stops a user-version change after client verification and before server commit", async t => {
  const f = await setup(t, { changeUserAtPost: true });
  const preview = await f.post("/api/shared-project/species/new/preview", { sourceScope: f.sourceScope, values }); assert.equal(preview.status, 200);
  const changed = await f.post("/api/shared-project/species/new/create", { token: preview.value.token });
  assert.equal(changed.status, 409, JSON.stringify(changed)); assert.match(JSON.stringify(changed.value), /Berechtigung|Person/);
  assert.equal(f.store.listObjects(f.a.token).length, 0); assert.equal(f.writes(), 1); await f.assertLocalPreserved();
});

const creationRoot = "/api/shared-project/species/new";
async function guidedDraft(f) {
  const preview = await f.post(`${creationRoot}/preview`, { sourceScope: f.sourceScope, values });
  assert.equal(preview.status, 200, JSON.stringify(preview));
  return f.post(`${creationRoot}/create`, { token: preview.value.token, guided: true });
}
const journal = (f, ref, action, extra = {}) => f.post(`${creationRoot}/journal`,
  { sourceScope: f.sourceScope, id: ref.id, stamp: ref.stamp, action, ...extra });

test("re-entering an aborted shared creation offers the exact archived draft for an explicit restore", async t => {
  const f = await setup(t), created = await guidedDraft(f);
  assert.equal(created.status, 200, JSON.stringify(created));
  const { species: { id, revision, germanName, scientificName }, creationJournal: stamp } = created.value;
  const lifecycle = `/api/shared-project/species/${id}/lifecycle`;
  const abort = await f.post(`${lifecycle}/preview`, { action: "abort-creation", expectedRevision: revision, sourceScope: f.sourceScope });
  assert.equal(abort.status, 200, JSON.stringify(abort));
  assert.equal((await f.post(`${lifecycle}/apply`, { token: abort.value.token })).status, 200);
  assert.equal((await journal(f, { id, stamp }, "dismiss")).status, 200);
  assert.equal(f.store.listObjects(f.a.token).length, 0);

  const repeated = await f.post(`${creationRoot}/preview`, { values, sourceScope: f.sourceScope });
  assert.equal(repeated.status, 200, JSON.stringify(repeated));
  assert.deepEqual(repeated.value, { source: "shared-project", sourceScope: f.sourceScope,
    archivedSpecies: { id, germanName, scientificName, revision } });
  assert.equal(f.store.listObjects(f.a.token).length, 0);
  assert.equal(f.writes(), 1);

  const restore = await f.post(`${lifecycle}/preview`, { action: "restore-archive", expectedRevision: revision, sourceScope: f.sourceScope });
  assert.equal(restore.status, 200, JSON.stringify(restore));
  assert.equal((await f.post(`${lifecycle}/apply`, { token: restore.value.token })).status, 200);
  const [restored] = f.store.listObjects(f.a.token);
  assert.equal(restored.id, id);
  assert.equal(restored.parentRevision, revision);
  assert.equal(restored.approvedRevision, null);
  assert.equal(f.writes(), 1);
  assert.equal((await f.post(`${creationRoot}/preview`, { values, sourceScope: f.sourceScope })).status, 409);
  await f.assertLocalPreserved();
});

test("shared guided creation resumes the same confirmed revision and last media step on the same desktop after reopening", async t => {
  const f = await setup(t), created = await guidedDraft(f);
  assert.equal(created.status, 200, JSON.stringify(created));
  const { species, creationJournal: stamp } = created.value;
  const next = await journal(f, { id: species.id, stamp }, "progress", { step: 3, revision: species.revision });
  assert.equal(next.status, 200, JSON.stringify(next));
  await f.reopen(f.b.user);
  assert.equal((await f.availability()).value.resume, undefined);
  await f.reopen();
  const available = await f.availability();
  assert.equal(available.status, 200, JSON.stringify(available));
  const ref = available.value.resume;
  assert.deepEqual(ref, { state: "confirmed", id: species.id, name: values.german, revision: species.revision, step: 3,
    abortRevision: species.revision, stamp: next.value.stamp });
  const stale = await journal(f, { ...ref, stamp }, "finish", { revision: ref.revision });
  assert.equal(stale.status, 409);
  const finished = await journal(f, ref, "finish", { revision: ref.revision });
  assert.equal(finished.status, 200, JSON.stringify(finished)); assert.equal(finished.value.cleared, true);
  await f.reopen();
  assert.equal((await f.availability()).value.resume, undefined);
  assert.equal(f.store.getObject(f.a.token, "species", species.id).revision, species.revision);
  assert.equal(f.writes(), 1); await f.assertLocalPreserved();
});

test("restart after a lost create acknowledgement recognizes only the exact own initial draft without replay", async t => {
  const f = await setup(t, { loseResponse: true }), lost = await guidedDraft(f);
  assert.notEqual(lost.status, 200);
  await f.reopen();
  const { value } = await f.availability(), ref = value.resume;
  assert.equal(ref.state, "confirmed"); assert.equal(ref.step, 2); assert.equal(ref.abortRevision, "");
  assert.equal(ref.revision, f.store.getObject(f.a.token, "species", ref.id).revision);
  assert.equal(f.writes(), 1);
});

test("a missing or meanwhile approved shared draft can only be read and its local reference dismissed", async t => {
  const missing = await setup(t, { failBeforePost: true }), absent = await guidedDraft(missing);
  assert.notEqual(absent.status, 200);
  await missing.reopen();
  const missingRef = (await missing.availability()).value.resume;
  assert.equal(missingRef.state, "missing");
  assert.equal((await journal(missing, missingRef, "dismiss")).status, 200);
  assert.equal(missing.writes(), 0);
  const f = await setup(t), known = await guidedDraft(f);
  const { id, revision } = known.value.species;
  f.store.approveObject(f.a.token, "species", id, { expectedRevision: revision });
  await f.reopen();
  const ref = (await f.availability()).value.resume;
  assert.equal(ref.state, "changed"); assert.equal(ref.revision, undefined);
  assert.equal((await journal(f, ref, "progress", { revision, step: 4 })).status, 409);
  assert.equal((await journal(f, ref, "dismiss")).status, 200);
  assert.equal(f.store.getObject(f.a.token, "species", id).approval, "approved");
  assert.equal(f.writes(), 1);
});
