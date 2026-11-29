import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const [source, html] = await Promise.all(["app-lightroom-handoff.js", "index.html"].map(file => readFile(new URL(`./public/${file}`, import.meta.url), "utf8")));
const context = vm.createContext({});
vm.runInContext(source, context);
const { setupLightroomHandoff } = context.SpeciesExplorerLightroomHandoff;
const flush = () => new Promise(setImmediate);
const ready = result => ({ ok: true, result });
const error = code => ({ ok: false, error: { code, message: "Fehler bei der Übergabe." } });
const head = { revision: "1".repeat(64), bytes: 2200 };
const assignment = { id: "assignment-a", baseRevision: head.revision, ownDevice: true, startedAt: "2026-11-21T11:00:00.000Z" };
const configuration = { archiveRoot: "\\\\nas\\projekt\\Katalogübergabe", workRoot: "D:\\Lightroom-Arbeitskopien" };
const workingPath = `${configuration.workRoot}\\Stand A\\FN.lrcat`;
const binding = { projectId: "fn-test", userId: "aaa", userVersion: 1, deviceBinding: "desktop-a" };
const view = fields => ({ available: true, binding, catalogId: "fn-katalog", head, assignment: null, configuration,
  local: { phase: "idle" }, ...fields });

function fixture({ native = true, initial = view(), onRequest, confirm = async () => true } = {}) {
  const nodes = new Map(), grouped = new Map();
  const dialogMarkup = html.slice(html.indexOf('<dialog id="lightroom-handoff-dialog"')).split("</dialog>", 1)[0];
  const openerMarkup = html.match(/<[a-z]+\b[^>]+id="lightroom-handoff-open"[^>]*>/u)?.[0];
  for (const [, attributes] of `${openerMarkup}\n${dialogMarkup}`.matchAll(/<[a-z][a-z0-9-]*\b([^>]+)>/giu)) {
    const id = /\bid="([^"]+)"/u.exec(attributes)?.[1];
    const dataset = {};
    const listeners = new Map();
    const node = {
      dataset, disabled: false, hidden: /\bhidden\b/u.test(attributes), value: "", open: false, textContent: "",
      addEventListener(type, handler) { listeners.set(type, handler); },
      async click() { if (!this.hidden && !this.disabled) listeners.get("click")?.(); await flush(); },
    };
    for (const [, kind, value] of attributes.matchAll(/\bdata-lightroom-([a-z]+)(?:="([^"]+)")?/gu)) {
      const key = `[data-lightroom-${kind}]`;
      dataset[`lightroom${kind[0].toUpperCase()}${kind.slice(1)}`] = value;
      grouped.set(key, [...(grouped.get(key) || []), node]);
    }
    if (id) nodes.set(`#${id}`, node);
  }
  const find = key => nodes.get(`#lightroom-handoff-${key}`);
  Object.assign(find("dialog"), { querySelector: selector => nodes.get(selector), querySelectorAll: selector => grouped.get(selector) || [] });
  const findAction = key => grouped.get("[data-lightroom-action]").find(item => item.dataset.lightroomAction === key);
  const findPicker = key => grouped.get("[data-lightroom-pick]").find(item => item.dataset.lightroomPick === key);
  const calls = [], confirmations = [];
  let displayed = initial, editable = true, modal;
  const controller = setupLightroomHandoff({ documentRef: { querySelector: selector => nodes.get(selector) },
    nativeWorkflow: native ? async request => {
      const input = structuredClone(request);
      calls.push(input);
      const reply = await onRequest?.(input, displayed);
      if (reply?.view) { displayed = reply.view; return ready(displayed); }
      return reply || ready(displayed);
    } : null,
    canEdit: () => editable, formatBytes: bytes => `${bytes} Bytes`,
    enableEditing() { editable = true; controller.editingModeChanged(); },
    createDialogController(config) {
      const { dialog, beforeClose, afterClose } = config;
      return modal = {
        open() { if (dialog.open) return false; dialog.open = true; return true; },
        isOpen: () => dialog.open,
        close() { if (!beforeClose()) return false; dialog.open = false; afterClose(); return true; },
      };
    },
    confirmAction(input) { confirmations.push(input); return confirm(input); },
  });
  return { controller, find, action: findAction, picker: findPicker, calls, confirmations, get modal() { return modal; },
    edit(value) { editable = value; controller.editingModeChanged(); } };
}

const project = (role, id = binding.userId) => ({ status: { projectId: binding.projectId, user: { role, id, version: 1 } } });

test("Die Lightroom-Übergabe erscheint im Windows-Explorer und blendet bekannte Lesekonten aus", async () => {
  const browser = fixture({ native: false });
  assert.equal(browser.find("open").hidden, true);
  await browser.find("open").click();
  assert.deepEqual(browser.calls, []);
  const desktop = fixture({ initial: { available: false } });
  desktop.controller.projectChanged(project("reader"));
  assert.equal(desktop.find("open").hidden, true);
  desktop.controller.projectChanged(project("admin"));
  await desktop.find("open").click();
  assert.deepEqual(desktop.calls, [{ operation: "read" }]);
  assert.match(desktop.find("status").textContent, /Übergabe.*nicht eingerichtet/u);
  assert.equal(desktop.find("setup").hidden, true);
});

test("Ein Admin kann Ordner im Lesemodus speichern und Katalogaktionen direkt im Dialog freischalten", async () => {
  const f = fixture({ initial: view({ head: null, configuration: null, configurationHint: "NAS-Verbindung prüfen" }),
    onRequest(input) {
      if (input.operation === "pick") return ready({ path: configuration[input.kind] });
      if (input.action === "configure") return { view: view({ head: null }) };
    } });
  f.controller.projectChanged(project("admin"));
  f.edit(false);
  await f.find("open").click();
  assert.equal(f.find("hint").textContent, "NAS-Verbindung prüfen");
  assert.equal(f.picker("archiveRoot").disabled, false);
  assert.equal(f.picker("workRoot").disabled, false);
  await f.picker("archiveRoot").click();
  await f.picker("workRoot").click();
  await f.action("configure").click();
  assert.deepEqual(f.calls.at(-1), { operation: "apply", action: "configure", binding, ...configuration });
  assert.equal(f.find("work-choice").title, configuration.workRoot);
  assert.equal(f.picker("catalogPath").disabled, true);
  await f.find("enable-editing").click();
  assert.equal(f.picker("catalogPath").disabled, false);
  assert.equal(f.action("register").disabled, true);
});

test("Ordner und Erstkatalog kommen aus der Dateiauswahl und der Sonderfall braucht Bestätigung", async () => {
  const first = "D:\\Vorhandener Testkatalog\\Wildlife.lrcat";
  let approve = false;
  const f = fixture({ initial: view({ head: null, configuration: null }), confirm: async () => approve,
    onRequest(input) {
      if (input.operation === "pick") return ready({ path: input.kind === "catalogPath" ? first : configuration[input.kind] });
      if (input.action === "configure") return { view: view({ head: null }) };
      if (input.action === "register") return { view: view() };
    } });
  await f.find("open").click();
  assert.equal(f.find("setup").open, true);
  assert.equal(f.action("configure").disabled, true);
  await f.picker("archiveRoot").click();
  assert.equal(f.find("archive-choice").textContent, "Katalogübergabe");
  assert.equal(f.controller.hasUnsavedChanges(), true);
  await f.picker("workRoot").click();
  await f.action("configure").click();
  assert.deepEqual(f.calls.at(-1), { operation: "apply", action: "configure", binding, ...configuration });
  assert.equal(f.controller.hasUnsavedChanges(), false);
  await f.picker("catalogPath").click();
  assert.equal(f.find("source-choice").textContent, "Wildlife.lrcat");
  f.find("legacy").checked = true;
  const callsBefore = f.calls.length;
  await f.action("register").click();
  assert.equal(f.calls.length, callsBefore);
  assert.match(f.confirmations.at(-1).message, /älteren Katalog/u);
  approve = true;
  await f.action("register").click();
  assert.deepEqual(f.calls.at(-1), { operation: "apply", action: "register", binding, catalogPath: first, allowMissingCompanion: true, confirmed: true });
  assert.equal(f.find("first").hidden, true);
  assert.equal(f.action("take").hidden, false);
});

test("Eine unterbrochene Übernahme lässt sich prüfen, öffnen und an den zweiten PC zurückgeben", async () => {
  const newHead = { revision: "2".repeat(64), bytes: 2400 };
  const f = fixture({ onRequest(input) {
    if (input.action === "take") return { view: view({ assignment, local: { phase: "restore-pending" } }) };
    if (input.action === "resume") return { view: view({ assignment, local: { phase: "working", catalogPath: workingPath } }) };
    if (input.operation === "open") return ready({ opened: true });
    if (input.action === "return") return { view: view({ head: newHead, local: { phase: "returned" } }) };
  } });
  await f.find("open").click();
  assert.equal(f.find("status").textContent, "Katalog ist frei");
  await f.action("take").click();
  assert.deepEqual(f.calls.at(-1), { operation: "apply", action: "take", binding, expectedRevision: head.revision, confirmed: true });
  assert.equal(f.action("open").hidden, true);
  await f.action("resume").click();
  assert.deepEqual(f.calls.at(-1), { operation: "apply", binding, action: "resume", confirmed: true });
  assert.equal(f.find("working-path").value, workingPath);
  await f.action("open").click();
  assert.deepEqual(f.calls.at(-1), { operation: "open", binding });
  await f.action("return").click();
  assert.deepEqual(f.calls.at(-1), { operation: "apply", binding, action: "return", assignmentId: assignment.id, expectedRevision: head.revision, confirmed: true });
  assert.equal(f.find("working-path").value, "");
  assert.match(f.find("hint").textContent, /Rückgabe ist bestätigt/u);
  assert.equal(f.find("status").textContent, "Katalog ist frei");
});

test("Anmeldewechsel während der Bestätigung und Lesemodus verhindern eine Übernahme", async () => {
  let confirm;
  const f = fixture({ confirm: () => new Promise(resolve => { confirm = resolve; }) });
  f.controller.projectChanged(project("admin"));
  await f.find("open").click();
  f.edit(false);
  await f.action("take").click();
  assert.equal(f.calls.length, 1);
  f.edit(true);
  await f.action("take").click();
  assert.equal(f.modal.close(), false);
  assert.equal(f.controller.hasUnsavedChanges(), true);
  f.controller.projectChanged(project("admin", "bbb"));
  confirm(true);
  await flush();
  assert.equal(f.calls.length, 1);
  assert.match(f.find("message").textContent, /Projektanmeldung wurde geändert/u);
});

test("Eine überholte wartende Übernahme bietet den neuen Stand an", async () => {
  const f = fixture({ initial: view({ local: { phase: "checkout-pending", superseded: true } }) });
  await f.find("open").click();
  assert.match(f.find("hint").textContent, /neueren Katalogstand/u);
  assert.equal(f.action("resume").hidden, true);
  assert.equal(f.action("take").hidden, false);
});

test("Nach einem fehlgeschlagenen Auftrag wird der belegte Katalog neu gelesen", async () => {
  let other = false;
  const f = fixture({ onRequest(input) {
    if (input.action === "take") { other = true; return error("lightroom_handoff_in_use"); }
    if (other) return { view: view({ assignment: { ownDevice: false }, local: { phase: "working", catalogPath: workingPath } }) };
  } });
  await f.find("open").click();
  await f.action("take").click();
  assert.deepEqual(f.calls.map(({ operation }) => operation), ["read", "apply", "read"]);
  assert.match(f.find("status").textContent, /einem anderen PC/u);
  assert.match(f.find("message").textContent, /einem anderen PC zugeteilt/u);
  assert.equal(f.find("working-path").value, "");
  for (const action of ["take", "open", "return"]) assert.equal(f.action(action).hidden, true);
});

test("Die abgelaufene Zuteilung wird erst nach Bestätigung der Arbeitskopie auf diesem PC zugeordnet", async () => {
  let approve = false;
  const assignedElsewhere = { ownDevice: false, baseRevision: head.revision };
  const f = fixture({ initial: view({ assignment: assignedElsewhere, configuration: null, local: { phase: "blocked", canReconnect: true } }),
    confirm: async () => approve,
    onRequest(input) {
      if (input.action === "reconnect") return { view: view({ assignment, local: { phase: "working", catalogPath: workingPath } }) };
    } });
  await f.find("open").click();
  assert.match(f.find("status").textContent, /wartet auf Wiederverbindung/u);
  assert.equal(f.action("reconnect").hidden, false);
  for (const action of ["take", "resume", "open", "return"]) assert.equal(f.action(action).hidden, true);
  assert.equal(f.find("working-path").value, "");
  f.edit(false);
  assert.equal(f.action("reconnect").disabled, true);
  assert.match(f.find("hint").textContent, /Bearbeitungsmodus/u);
  f.edit(true);
  await f.action("reconnect").click();
  assert.equal(f.calls.length, 1);
  assert.match(f.confirmations[0].message, /Windows-Profil.*Admin-Konto/u);
  approve = true;
  await f.action("reconnect").click();
  assert.deepEqual(f.calls.at(-1), { operation: "apply", binding, action: "reconnect", confirmed: true });
  assert.match(f.find("message").textContent, /wieder mit diesem PC verbunden/u);
  assert.equal(f.action("reconnect").hidden, true);
  assert.equal(f.action("return").hidden, false);
  assert.equal(f.find("working-path").value, workingPath);
});

test("Eine ausstehende Wiederverbindung lässt sich gezielt wiederholen und bleibt ohne bestätigte Eignung gesperrt", async () => {
  const assignmentWithoutAccess = { ownDevice: false };
  const blocked = "Die Zuordnung dieser lokalen Arbeitskopie ist derzeit gesperrt.";
  for (const phase of ["blocked", "reconnect-pending"]) {
    const f = fixture({ initial: view({ assignment: assignmentWithoutAccess, local: { phase, message: blocked } }) });
    await f.find("open").click();
    for (const action of ["take", "open", "return", "resume", "reconnect"]) assert.equal(f.action(action).hidden, true);
    assert.equal(f.find("working-path").value, "");
    const expected = phase === "blocked" ? blocked : "Die Wiederverbindung der Arbeitskopie muss noch bestätigt werden.";
    assert.equal(f.find("hint").textContent, expected);
  }
  const waiting = fixture({ initial: view({ assignment: assignmentWithoutAccess, local: { phase: "reconnect-pending", canReconnect: true } }) });
  await waiting.find("open").click();
  assert.equal(waiting.action("resume").hidden, true);
  await waiting.action("reconnect").click();
  assert.deepEqual(waiting.calls.at(-1), { operation: "apply", binding, action: "reconnect", confirmed: true });
  assert.match(waiting.find("message").textContent, /wartet noch auf Bestätigung/u);
});

test("Die gespeicherte Rückgabe lässt sich bestätigen, während der andere PC die neue Fassung bearbeitet", async () => {
  const newHead = { revision: "2".repeat(64), bytes: 2400 };
  const other = { ownDevice: false, baseRevision: newHead.revision };
  const initial = view({ head: newHead, assignment: other,
    local: { phase: "reconnect-pending", canReconnect: true, pendingReturnRecovery: true } });
  const f = fixture({ initial, onRequest(input) {
    if (input.action === "reconnect") return { view: view({ head: newHead, assignment: other, local: { phase: "returned" } }) };
  } });
  await f.find("open").click();
  assert.equal(f.find("status").textContent, "Rückgabebestätigung steht noch aus");
  assert.match(f.find("hint").textContent, /gespeicherte Rückgabe bestätigt/u);
  assert.equal(f.action("reconnect").textContent, "Rückgabe prüfen");
  for (const action of ["take", "open", "return", "resume"]) assert.equal(f.action(action).hidden, true);
  await f.action("reconnect").click();
  assert.equal(f.confirmations[0].confirmLabel, "Rückgabe prüfen");
  assert.match(f.confirmations[0].message, /genau die gespeicherte Rückgabe/u);
  assert.deepEqual(f.calls.at(-1), { operation: "apply", binding, action: "reconnect", confirmed: true });
  assert.equal(f.find("message").textContent, "Die gespeicherte Rückgabe ist bestätigt.");
  assert.equal(f.find("status").textContent, "Katalog ist einem anderen PC zugeteilt");
  assert.equal(f.action("reconnect").hidden, true);
  assert.equal(f.find("working-path").value, "");
});

const oldAssignment = { ownDevice: false, baseRevision: head.revision, startedAt: assignment.startedAt };
const reviewAvailable = { state: "available", deviceStatus: "revoked", generation: "a".repeat(64) };
const pendingReview = { ...reviewAvailable, state: "pending", proposalId: "proposal-a", proposedAt: assignment.startedAt };
const recoveryView = recoveryReview => view({ assignment: oldAssignment, recoveryReview });

test("Eine Wiederanlauf-Anfrage lässt den Katalog zugeteilt und kann vom ersten Admin zurückgezogen werden", async () => {
  let approve = false;
  const first = fixture({ initial: recoveryView(reviewAvailable), confirm: async () => approve,
    onRequest(input) {
      if (input.action === "recovery-propose") return { view: recoveryView({ ...pendingReview, ownProposal: true }) };
      if (input.action === "recovery-cancel") return { view: recoveryView(reviewAvailable) };
    } });
  first.controller.projectChanged(project("admin"));
  await first.find("open").click();
  assert.equal(first.find("recovery-review").hidden, false);
  assert.match(first.find("recovery-status").textContent, /widerrufen/u);
  assert.equal(first.action("recovery-propose").hidden, false);
  await first.action("recovery-propose").click();
  assert.equal(first.calls.length, 1);
  assert.match(first.confirmations[0].message, /zweite.*Admin-Konto.*neuere Änderungen/u);
  approve = true;
  await first.action("recovery-propose").click();
  assert.deepEqual(first.calls.at(-1), { operation: "apply", binding, action: "recovery-propose", expectedRevision: head.revision,
    expectedGeneration: reviewAvailable.generation, confirmed: true });
  assert.match(first.find("recovery-status").textContent, /Deine Anfrage.*zweite Admin-Konto/u);
  assert.equal(first.action("take").hidden, true);
  assert.equal(first.action("recovery-approve").hidden, true);
  await first.action("recovery-cancel").click();
  assert.deepEqual(first.calls.at(-1), { operation: "apply", binding, action: "recovery-cancel", expectedRevision: head.revision,
    proposalId: pendingReview.proposalId, confirmed: true });
  assert.match(first.find("message").textContent, /zurückgezogen/u);
  assert.equal(first.action("take").hidden, true);
});

test("Nach einer abgelehnten Wiederanlauf-Anfrage muss der aktuell angezeigte Stand erneut bestätigt werden", async () => {
  const newReview = { ...reviewAvailable, generation: "b".repeat(64) };
  let stale = false;
  const f = fixture({ initial: recoveryView(reviewAvailable), onRequest(input) {
    if (input.action === "recovery-propose" && !stale) { stale = true; return error("lightroom_handoff_recovery_changed"); }
    if (input.operation === "read" && stale) return { view: recoveryView(newReview) };
    if (input.action === "recovery-propose") return { view: recoveryView({ ...pendingReview, generation: newReview.generation, ownProposal: true }) };
  } });
  await f.find("open").click();
  await f.action("recovery-propose").click();
  assert.deepEqual(f.calls.map(({ operation }) => operation), ["read", "apply", "read"]);
  assert.equal(f.calls[1].expectedGeneration, reviewAvailable.generation);
  await f.action("recovery-propose").click();
  assert.equal(f.confirmations.length, 2);
  assert.equal(f.calls.at(-1).expectedGeneration, newReview.generation);
  assert.equal(f.calls.at(-1).expectedRevision, head.revision);
});

test("Das zweite Admin-Konto kann nur die angezeigte Anfrage und Katalogfassung freigeben", async () => {
  const secondBinding = { ...binding, userId: "bbb", deviceBinding: "desktop-b" };
  const second = fixture({ initial: { ...recoveryView({ ...pendingReview, ownProposal: false }), binding: secondBinding },
    onRequest(input) { if (input.action === "recovery-approve") return { view: view({ binding: secondBinding }) }; } });
  second.controller.projectChanged(project("admin", secondBinding.userId));
  await second.find("open").click();
  assert.equal(second.action("recovery-cancel").hidden, true);
  assert.equal(second.action("recovery-propose").hidden, true);
  assert.equal(second.action("recovery-approve").hidden, false);
  second.edit(false);
  await second.action("recovery-approve").click();
  assert.equal(second.calls.length, 1);
  second.edit(true);
  await second.action("recovery-approve").click();
  assert.deepEqual(second.calls.at(-1), { operation: "apply", binding: secondBinding, action: "recovery-approve", expectedRevision: head.revision,
    proposalId: pendingReview.proposalId, confirmed: true });
  assert.match(second.confirmations[0].message, /zuletzt geprüfte NAS-Stand.*Neuere Änderungen.*auf dem bisherigen PC/u);
  assert.equal(second.confirmations[0].initialFocus, "cancel");
  assert.match(second.find("message").textContent, /kann wieder übernommen werden/u);
  assert.equal(second.find("recovery-review").hidden, true);
  assert.equal(second.action("take").hidden, false);
});

test("Ein Rollenwechsel während der Bestätigung stoppt den Wiederanlauf", async () => {
  let resolveConfirmation;
  const f = fixture({ initial: recoveryView({ ...pendingReview, ownProposal: false }),
    confirm: () => new Promise(resolve => { resolveConfirmation = resolve; }) });
  f.controller.projectChanged(project("admin"));
  await f.find("open").click();
  await f.action("recovery-approve").click();
  f.controller.projectChanged(project("reader"));
  resolveConfirmation(true);
  await flush();
  assert.deepEqual(f.calls, [{ operation: "read" }]);
  assert.equal(f.find("recovery-review").hidden, true);
});

test("Eine andere Projektadresse verwirft die ausstehende Freigabe auch bei gleichen Kennungen", async () => {
  let resolveConfirmation;
  const f = fixture({ initial: recoveryView({ ...pendingReview, ownProposal: false }),
    confirm: () => new Promise(resolve => { resolveConfirmation = resolve; }) });
  const admin = project("admin");
  f.controller.projectChanged({ status: { ...admin.status, baseUrl: "https://projekt.example" } });
  await f.find("open").click();
  await f.action("recovery-approve").click();
  f.controller.projectChanged({ status: { ...admin.status, baseUrl: "https://anderes-projekt.example" } });
  resolveConfirmation(true);
  await flush();
  assert.deepEqual(f.calls, [{ operation: "read" }]);
  assert.equal(f.find("recovery-review").hidden, true);
});

test("Eine aufgehobene lokale Zuteilung bewahrt den alten Pfad und bietet die neue Übernahme an", async () => {
  const f = fixture({ initial: view({ local: { phase: "blocked", canCheckRetired: true } }),
    onRequest(input) {
      if (input.action === "recovery-check-local") return { view: view({ local: {
        phase: "idle", preservedCatalogPath: workingPath, retiredAt: assignment.startedAt,
      } }) };
    } });
  await f.find("open").click();
  assert.equal(f.action("recovery-check-local").hidden, false);
  assert.equal(f.action("take").hidden, true);
  assert.equal(f.find("retired-copy").hidden, true);
  await f.action("recovery-check-local").click();
  assert.deepEqual(f.calls.at(-1), { operation: "apply", binding, action: "recovery-check-local", confirmed: true });
  assert.equal(f.find("retired-path").value, workingPath);
  assert.equal(f.find("retired-copy").hidden, false);
  assert.equal(f.action("recovery-check-local").hidden, true);
  assert.equal(f.action("open").hidden, true);
  assert.equal(f.action("return").hidden, true);
  assert.equal(f.action("take").hidden, false);
});

test("Die Prüfung einer früheren Zuteilung bleibt auch während einer offenen Rückgabe erreichbar", async () => {
  const f = fixture({ initial: view({ local: { phase: "return-pending", canCheckRetired: true } }),
    onRequest(input) { if (input.action === "recovery-check-local") return error("lightroom_handoff_retirement_unavailable"); } });
  await f.find("open").click();
  assert.equal(f.action("resume").hidden, false);
  assert.equal(f.action("recovery-check-local").hidden, false);
  await f.action("recovery-check-local").click();
  assert.deepEqual(f.calls.map(({ operation }) => operation), ["read", "apply", "read"]);
  assert.equal(f.action("resume").hidden, false);
  assert.equal(f.find("retired-copy").hidden, true);
  assert.doesNotMatch(f.find("message").textContent, /ist aufgehoben/u);
});
