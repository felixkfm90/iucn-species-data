import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";

class Node {
  constructor() { this.value = ""; this.textContent = ""; this.hidden = false; this.disabled = false; this.listeners = new Map(); this.classes = new Set();
    this.classList = { toggle: (key, value) => value ? this.classes.add(key) : this.classes.delete(key) }; }
  addEventListener(name, fn) { this.listeners.set(name, fn); }
  replaceChildren() { this.children = []; this.textContent = ""; }
  async emit(name) { await this.listeners.get(name)?.(); }
}
async function fixture({ dialog = false, readOnly = false, fail = false, fetchGate = null } = {}) {
  const selectors = ["species-workspace-status", "species-workspace-refresh", "species-workspace-sync", "new-species-button", "reload-button",
    "validation-data-label", "validation-assets-label", "validation-report-label", "species-count", "asset-issues", "nc-count", "manual-map-count", "validation-details", "validation-overall", "detail-panel", "species-list"];
  const nodes = new Map(selectors.map((id) => [`#${id}`, new Node()])); nodes.set(".validation-grid", new Node());
  const body = new Node(), documentRef = { body, querySelector: (selector) => nodes.get(selector) };
  const state = { workspace: "shared-project", editMode: !readOnly, selectedId: "old", notice: "Old local backup path", dataLoading: false,
    workspaceStatus: { source: "shared-project", connection: "online", pending: 1, conflicts: 0, permissions: { canEdit: true, canCreate: true } } };
  const calls = [], context = {};
  vm.runInNewContext(await fs.readFile(new URL("./public/app-workspace.js", import.meta.url), "utf8"), context);
  const controller = context.SpeciesExplorerWorkspace.setupSpeciesWorkspace({ state, documentRef,
    hasOpenDialog: () => dialog || nodes.get("#settings-dialog")?.open,
    fetchJson: async (...args) => {
      calls.push(args);
      if (fetchGate) await fetchGate;
      if (fail) throw fail instanceof Error ? fail : new Error("Synthetic offline");
      return {};
    },
    loadData: async () => { calls.push(["load"]); },
  });
  return { controller, state, nodes, body, calls };
}
async function settle() { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); }

test("reading server state and syncing remain explicit separate protected actions; read mode cannot send changes", async () => {
  const f = await fixture();
  await f.nodes.get("#species-workspace-refresh").emit("click"); await settle();
  assert.equal(f.calls[0][0], "/api/shared-project/refresh"); assert.equal(f.calls[0][1].method, "POST");
  await f.nodes.get("#species-workspace-sync").emit("click"); await settle();
  assert.ok(f.calls.some(([url]) => url === "/api/shared-project/sync"));
  assert.equal(f.state.notice, "", "a completed read/sync must not retain the earlier local-draft notice");
  const reader = await fixture({ readOnly: true });
  assert.equal(reader.nodes.get("#species-workspace-sync").disabled, true);
  await reader.nodes.get("#species-workspace-sync").emit("click"); await settle(); assert.equal(reader.calls.length, 0);
});

test("unavailable shared access hides former counters/details and does not silently select the local project", async () => {
  const f = await fixture(); f.state.workspaceStatus = { available: false, permissions: {} };
  f.nodes.get("#validation-overall").classList.toggle("ok", true);
  f.nodes.get("#validation-details").textContent = "Former private species name"; f.controller.render();
  assert.equal(f.state.workspace, "shared-project"); assert.equal(f.nodes.get("#species-count").textContent, "–");
  assert.equal(f.nodes.get(".validation-grid").hidden, true); assert.equal(f.nodes.get("#validation-details").textContent, "");
  assert.equal(f.nodes.get("#species-workspace-sync").disabled, true);
  assert.equal(f.nodes.get("#validation-overall").classes.has("ok"), false);
  assert.equal(f.nodes.get("#validation-overall").classes.has("error"), true);
});

test("own inspection dialog permits explicit refresh/sync, while other dialogs, read rights and source changes remain guarded", async () => {
  const f = await fixture({ dialog: true });
  f.nodes.set("#inspection-dialog", { open: true });
  await f.nodes.get("#species-workspace-refresh").emit("click"); await settle();
  await f.nodes.get("#species-workspace-sync").emit("click"); await settle();
  assert.deepEqual(f.calls.map(([url]) => url), ["/api/shared-project/refresh", "load", "/api/shared-project/sync", "load"]);
  const count = f.calls.length;
  f.nodes.set("dialog[open]:not(#inspection-dialog)", { open: true });
  await f.nodes.get("#species-workspace-refresh").emit("click"); await settle();
  await f.nodes.get("#species-workspace-sync").emit("click"); await settle();
  assert.equal(f.calls.length, count);
  f.nodes.delete("dialog[open]:not(#inspection-dialog)"); f.state.editMode = false;
  await f.nodes.get("#species-workspace-sync").emit("click"); await settle();
  assert.equal(f.calls.length, count, "Lesemodus überträgt auch im eigenen Prüfdialog nichts");
});

test("login changes preserve an open form and request a fresh view after it closes", async () => {
  const f = await fixture({ dialog: true });
  const detail = f.nodes.get("#detail-panel"); detail.textContent = "Unsaved prior-person input";
  detail.querySelector = () => ({ open: true });
  f.controller.projectChanged({ status: { projectId: "new-project", user: { id: "new-person", role: "admin" } }, permissions: { canRead: true, canEdit: true } });
  await settle();
  assert.equal(detail.textContent, "Unsaved prior-person input"); assert.equal(detail.inert, true);
  assert.equal(f.state.workspaceEpoch, 1); assert.equal(f.state.pendingRevisionReload, true);
  assert.equal(f.state.notice, ""); assert.deepEqual(f.calls, []);
});

test("a failed sync preserves the local-draft notice and reports the unresolved connection", async () => {
  const f = await fixture({ fail: true }); f.state.notice = "Local draft preserved";
  await f.nodes.get("#species-workspace-sync").emit("click"); await settle();
  assert.equal(f.state.notice, "Local draft preserved");
  assert.match(f.nodes.get("#species-workspace-status").textContent, /Abgleich nicht bestätigt/);
});

test("an incompatible editor keeps read access available and explains why queued changes cannot sync", async () => {
  const f = await fixture();
  const notice = f.nodes.get("#species-workspace-status"), sync = f.nodes.get("#species-workspace-sync");
  const refresh = f.nodes.get("#species-workspace-refresh"), create = f.nodes.get("#new-species-button");
  f.state.workspaceStatus = { connection: "online", editorUpdateRequired: true, pending: 1, permissions: { canRead: true, canEdit: false, canCreate: false } };
  f.controller.render();
  assert.equal(sync.disabled, true);
  assert.equal(create.hidden, true);
  assert.equal(refresh.disabled, false);
  assert.match(notice.textContent, /neuere Version des Arten-Explorers.*Entwürfe bleiben erhalten/);
  await sync.emit("click");
  await refresh.emit("click");
  await settle();
  assert.deepEqual(f.calls.map(([url]) => url), ["/api/shared-project/refresh", "load"]);
  assert.equal(f.state.workspaceStatus.pending, 1);

  const fail = Object.assign(new Error("Synthetic incompatible editor"), { code: "editor_update_required" });
  const stale = await fixture({ fail });
  await stale.nodes.get("#species-workspace-sync").emit("click");
  await settle();
  assert.match(stale.nodes.get("#species-workspace-status").textContent, /neuere Version des Arten-Explorers.*Entwürfe bleiben erhalten/);
});

test("known shared login changes immediately invalidate the old view once without a refresh loop", async () => {
  const f = await fixture();
  const project = { status: { baseUrl: "https://project.example.org", projectId: "project", user: { id: "person-a", role: "admin" } }, permissions: { canRead: true, canEdit: true } };
  f.controller.projectChanged(project); await settle();
  assert.equal(f.state.workspaceEpoch, 1); const before = f.calls.length;
  f.controller.projectChanged(project); await settle(); assert.equal(f.calls.length, before);
  f.state.species = [{ id: "prior-person" }]; f.nodes.get("#detail-panel").textContent = "Prior person data";
  f.controller.projectChanged({ ...project, status: { ...project.status, user: { id: "person-b", role: "reader" } }, permissions: { canRead: true, canEdit: false } });
  await settle(); assert.equal(f.state.workspaceEpoch, 2); assert.equal(f.state.species.length, 0);
  assert.equal(f.nodes.get("#detail-panel").textContent, "Artbestand wird geladen…");
  assert.equal(f.nodes.get("#species-workspace-sync").disabled, true);
});

test("shared creation is available only for an online writer with explicit create permission and rendering performs no request", async () => {
  const f = await fixture(), button = f.nodes.get("#new-species-button");
  const allowed = { source: "shared-project", connection: "online", permissions: { canEdit: true, canCreate: true } };
  for (const [label, editMode, status, expected] of [
    ["online writer", true, allowed, true],
    ["read mode", false, allowed, false],
    ["offline writer", true, { ...allowed, connection: "offline" }, false],
    ["unknown connection", true, { ...allowed, connection: "disconnected" }, false],
    ["unavailable workspace", true, { ...allowed, available: false }, false],
    ["missing create permission", true, { ...allowed, permissions: { canEdit: true } }, false],
    ["reader permission", true, { ...allowed, permissions: { canRead: true, canCreate: false } }, false],
    ["no permissions", true, { ...allowed, permissions: undefined }, false],
    ["no workspace status", true, null, false],
  ]) {
    f.state.editMode = editMode; f.state.workspaceStatus = status; f.controller.render();
    assert.equal(button.hidden, !expected, label); assert.equal(button.disabled, !expected, label);
  }
  assert.deepEqual(f.calls, []);
});

test("workspace loading and an explicit pending refresh block creation until the operation has ended", async () => {
  let release;
  const fetchGate = new Promise((resolve) => { release = resolve; });
  const f = await fixture({ fetchGate }), button = f.nodes.get("#new-species-button");
  f.state.dataLoading = true; f.controller.render();
  assert.equal(button.hidden, false); assert.equal(button.disabled, true); assert.deepEqual(f.calls, []);
  f.state.dataLoading = false; f.controller.render(); assert.equal(button.disabled, false);
  await f.nodes.get("#species-workspace-refresh").emit("click");
  assert.equal(button.hidden, false); assert.equal(button.disabled, true);
  assert.deepEqual(f.calls.map(([url]) => url), ["/api/shared-project/refresh"]);
  release(); await settle();
  assert.equal(button.hidden, false); assert.equal(button.disabled, false);
});

test("a changed user version invalidates the workspace even when the person and role stay the same, once per signature", async () => {
  const f = await fixture();
  const project = { status: { baseUrl: "https://project.example.org", projectId: "project", user: { id: "person", role: "contributor", version: 1 } },
    permissions: { canRead: true, canEdit: true, canCreate: true } };
  f.controller.projectChanged(project); await settle();
  assert.equal(f.state.workspaceEpoch, 1); assert.equal(f.calls.length, 1);
  const changed = { ...project, status: { ...project.status, user: { ...project.status.user, version: 2 } } };
  f.controller.projectChanged(changed); await settle();
  assert.equal(f.state.workspaceEpoch, 2); assert.equal(f.calls.length, 2);
  f.controller.projectChanged({ ...changed, permissions: { ...changed.permissions } }); await settle();
  assert.equal(f.state.workspaceEpoch, 2); assert.equal(f.calls.length, 2);
});

test("changed create permission invalidates the source but preserves an already open draft without a reload loop", async () => {
  const f = await fixture({ dialog: true }), detail = f.nodes.get("#detail-panel");
  detail.textContent = "Unsaved species creator inputs"; detail.querySelector = () => ({ open: true });
  const project = { status: { baseUrl: "https://project.example.org", projectId: "project", user: { id: "person", role: "contributor", version: 1 } },
    permissions: { canRead: true, canEdit: true, canCreate: true } };
  f.controller.projectChanged(project);
  const changed = { ...project, permissions: { ...project.permissions, canCreate: false } };
  f.controller.projectChanged(changed); f.controller.projectChanged(changed); await settle();
  assert.equal(f.state.workspaceEpoch, 2); assert.equal(f.state.pendingRevisionReload, true);
  assert.equal(detail.textContent, "Unsaved species creator inputs"); assert.equal(detail.inert, true);
  assert.equal(f.nodes.get("#new-species-button").hidden, true); assert.equal(f.nodes.get("#new-species-button").disabled, true);
  assert.deepEqual(f.calls, []);
});
