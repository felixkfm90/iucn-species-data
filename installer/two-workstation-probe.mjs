import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertTestTempPath } from "../scripts/test-temp.mjs";

const pageId = "setup-pair-probe";
const titles = {
  initial: "Synthetische Ausgangsfassung",
  offline: "Vorgemerkter Text vom Zweit-PC",
  onServer: "Bestätigter Text vom ersten PC",
  merged: "Gemeinsam geprüfte Textfassung",
};
const device = { first: "setup-probe-first", second: "setup-probe-second" };

// Run this function in each package's own Node process. No imported module can
// be reused from before the upgrade. Synthetic login input arrives on stdin.
async function installedClientPhase() {
  const assert = (await import("node:assert/strict")).default;
  const path = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  let stage = "input";
  try {
    process.stdin.setEncoding("utf8");
    let json = "";
    for await (const chunk of process.stdin) json += chunk;
    const { phase, filename, baseUrl, username, password, pageId, titles, serverRevision } = JSON.parse(json);
    const modulePath = pathToFileURL(path.resolve("species-explorer/shared-project/client.mjs"));
    const { createSharedProjectClient } = await import(modulePath.href);
    let offline = false;
    const client = createSharedProjectClient({
      filename, localStorageConfirmed: true, allowLoopbackHttp: true,
      fetchImpl: async (address, options) => {
        assert.equal(new URL(address).origin, baseUrl, "Synthetic client used another origin");
        if (offline) throw new Error("Synthetic network outage");
        return fetch(address, options);
      },
    });
    let result;
    try {
      stage = "recover-cache";
      if (phase === "resolve") assert.equal((await client.status()).pending, 1);
      stage = "connect";
      const connected = await client.connect({ baseUrl, username, password });
      assert.equal(connected.user.username, username);
      assert.equal(connected.user.role, "admin");
      const object = await client.getObject("page", pageId);
      const edit = (title) => ({ ...object.data, title });
      stage = phase;
      if (phase === "offline") {
        assert.equal(object.data.title, titles.initial);
        offline = true;
        await client.editExistingObject("page", pageId, edit(titles.offline));
        await assert.rejects(client.sync(), { code: "offline" });
        assert.equal((await client.getObject("page", pageId)).data.title, titles.offline);
        result = { pending: (await client.status()).pending };
      } else if (phase === "save") {
        assert.equal(object.data.title, titles.initial);
        await client.editExistingObject("page", pageId, edit(titles.onServer));
        const status = await client.sync();
        assert.equal(status.pending, 0);
        const saved = await client.getObject("page", pageId);
        assert.equal(saved.data.title, titles.onServer);
        assert.notEqual(saved.revision, object.revision);
        result = { revision: saved.revision };
      } else if (phase === "resolve") {
        assert.equal(object.data.title, titles.offline);
        assert.equal(connected.pending, 1);
        assert.equal((await client.sync()).conflicts, 1);
        const [conflict] = await client.listConflicts();
        assert.equal(conflict.objectId, pageId);
        assert.equal(conflict.base.title, titles.initial);
        assert.equal(conflict.current.title, titles.onServer);
        assert.equal(conflict.proposed.title, titles.offline);
        assert.equal((await client.getObject("page", pageId)).data.title, titles.offline);
        await client.resolveConflict(conflict.id, {
          strategy: "merged", data: edit(titles.merged), expectedRevision: serverRevision,
        });
        const status = await client.status();
        assert.equal(status.pending, 0);
        assert.equal(status.conflicts, 0);
        const agreed = await client.getObject("page", pageId);
        assert.equal(agreed.data.title, titles.merged);
        result = { revision: agreed.revision, conflictId: conflict.id };
      } else {
        assert.equal(phase, "confirm");
        assert.equal(object.data.title, titles.merged);
        result = { revision: object.revision };
      }
    } finally {
      await client.close();
    }
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    const code = String(error?.code ?? "");
    process.stdout.write(JSON.stringify({ failedStage: stage, code: /^[a-z0-9_]+$/i.test(code) ? code : "probe_error" }));
    process.exitCode = 1;
  }
}

function callInstalledClient(repo, input) {
  const executable = assertTestTempPath(path.join(repo, "runtime", "node", "node.exe"));
  const worker = "(" + installedClientPhase.toString() + ")()";
  return new Promise((resolve, reject) => {
    const child = execFile(executable, ["--no-warnings", "--input-type=module", "-e", worker], {
      cwd: repo, windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024,
    }, (error, stdout) => {
      let result;
      try { result = JSON.parse(stdout); } catch { /* discard child output */ }
      if (error || !result || result.failedStage) {
        const hint = result?.failedStage ? " " + result.failedStage + " (" + result.code + ")" : "";
        reject(new Error("Installed pair probe failed in " + input.phase + "." + hint));
      } else resolve(result);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

function fixtureFile(root, filename) {
  const full = assertTestTempPath(filename);
  const relative = path.relative(root, full);
  assert.ok(relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
  return full;
}

export async function prepareInstalledPairUpgrade({ previousRepo, currentRepo, fixtureRoot }) {
  const root = assertTestTempPath(fixtureRoot);
  const previous = fixtureFile(root, previousRepo);
  const current = fixtureFile(root, currentRepo);
  assert.notEqual(previous, current);
  const sharedModule = (repo, file) => fixtureFile(root, path.join(repo, "species-explorer", "shared-project", file));
  const cache = {
    first: fixtureFile(root, path.join(root, "pair-first.sqlite")),
    second: fixtureFile(root, path.join(previous, "data", "pair-second.sqlite")),
  };
  const { createSharedProjectStore } = await import(pathToFileURL(sharedModule(current, "store.mjs")).href);
  const { createSharedProjectHttp } = await import(pathToFileURL(sharedModule(current, "http.mjs")).href);
  const store = createSharedProjectStore({
    filename: fixtureFile(root, path.join(root, "pair-service.sqlite")),
    localStorageConfirmed: true,
  });
  const password = "Synthetic-" + randomUUID();
  let server;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try { await server?.close(); } finally { store.close(); }
  }

  try {
    await store.bootstrap({
      confirmed: true,
      users: Object.values(device).map((username) => ({ username, displayName: username, password })),
    });
    const admin = await store.login({ username: device.first, password });
    const original = store.createObject(admin.token, {
      kind: "page", id: pageId, data: { title: titles.initial, text: "Isolated installer upgrade readback" },
    });
    store.approveObject(admin.token, "page", pageId, { expectedRevision: original.revision });
    server = createSharedProjectHttp({ store, host: "127.0.0.1", port: 0 });
    const { url: baseUrl } = await server.listen();
    const run = (which, phase, serverRevision) => callInstalledClient(which === "first" ? current : previous, {
      phase, filename: cache[which], baseUrl, username: device[which], password, pageId, titles, serverRevision,
    });
    assert.deepEqual(await run("second", "offline"), { pending: 1 });
    assert.equal(store.getObject(admin.token, "page", pageId).data.title, titles.initial);
    const queuedBytes = await fs.readFile(cache.second);
    const peer = await run("first", "save");
    assert.equal(store.getObject(admin.token, "page", pageId).revision, peer.revision);

    return {
      async verifyAfterUpgrade() {
        assert.deepEqual(await fs.readFile(cache.second), queuedBytes);
        for (const file of ["client.mjs", "client-store.mjs"]) {
          assert.deepEqual(await fs.readFile(sharedModule(previous, file)), await fs.readFile(sharedModule(current, file)));
        }
        const before = store.getObject(admin.token, "page", pageId);
        assert.equal(before.revision, peer.revision);
        assert.equal(before.data.title, titles.onServer);
        const merged = await run("second", "resolve", peer.revision);
        const conflict = store.getConflict(admin.token, merged.conflictId);
        assert.equal(conflict.resolution, "merged");
        assert.equal(conflict.current.title, titles.onServer);
        assert.equal(conflict.proposed.title, titles.offline);
        assert.deepEqual(await run("first", "confirm"), { revision: merged.revision });
        const after = store.getObject(admin.token, "page", pageId);
        assert.equal(after.revision, merged.revision);
        assert.equal(after.data.title, titles.merged);
        return { clientProcesses: 4, preservedOfflineEdits: 1, resolvedConflicts: 1,
          cacheBytesUnchangedBeforeReopening: true, bothClientsConfirmedSameRevision: true };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
