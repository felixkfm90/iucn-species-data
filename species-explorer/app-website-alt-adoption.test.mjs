import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("./public/app-website-alt-adoption.js", import.meta.url), "utf8");
const base = "/api/website/alt-texts/shared";
const binding = { origin: "https://project.example", projectId: "project-1", userId: "editor-1", role: "admin", userVersion: 1 };
const permissions = { busy: false, canEdit: true, canCreate: true, canApprove: true };
const pages = ["island", "afrika", "europa"].map((name, index) => ({
  pageUrl: `https://www.fnwildlifetravel.de/wildlife/${name}`, pageRevision: String(index + 1).repeat(64),
}));
const remoteRevision = "54029aa9-2b44-44a2-913f-013b6012e088";
const changedRevision = "f4028537-ae65-45b6-8998-cec376b50699";
const plain = value => JSON.parse(JSON.stringify(value));

function harness({ beforeRead, beforeLink, readAuthority, alreadyLinked = [], requestTimeoutMs } = {}) {
  const realm = { URL, AbortController, setTimeout, clearTimeout };
  vm.runInNewContext(source, realm);
  const records = new Map(pages.map((page, index) => [page.pageUrl, {
    ...page, schemaVersion: 1, objectId: `website-alt-${String(index + 1).repeat(64)}`,
    remote: null, linked: false, state: "unlinked", permissions,
    page: { url: page.pageUrl, inventoryStatus: "current", images: [
      { status: "draft", draftSavedAt: "2026-11-27T20:00:00.000Z" }, { approval: {}, verification: {} },
    ] },
  }]));
  function link(record) {
    record.linked = true;
    record.state = "linked";
    record.remote = { kind: "page", id: record.objectId, revision: remoteRevision,
      data: { type: "website-alt-page", schemaVersion: 1, pageUrl: record.pageUrl, pageRevision: record.pageRevision },
      websiteAltEvidence: { schemaVersion: 1, trusted: true, objectId: record.objectId, objectRevision: remoteRevision,
        pageRevision: record.pageRevision, receipts: [{ kind: "approval" }, { kind: "verification" }] } };
  }
  alreadyLinked.forEach(page => link(records.get(page.pageUrl)));
  const calls = [], writes = [];
  const controller = realm.SpeciesExplorerWebsiteAltAdoption.createWebsiteAltAdoption({
    readAuthority: readAuthority || (() => ({ ...binding, online: true })), requestTimeoutMs,
    async fetchJson(path, options) {
      calls.push(path);
      if (path === base) {
        return { available: true, busy: false, binding, localStateUnchecked: false, permissions,
          pages: [...records.values()].filter(record => record.linked).map(record => ({
            pageUrl: record.pageUrl, state: record.state, remoteRevision: record.remote?.revision,
            objectId: record.objectId, localPageRevision: record.pageRevision, localChanged: false,
          })) };
      }
      if (path.startsWith(`${base}/page?`)) {
        const pageUrl = new URL(path, "http://localhost").searchParams.get("pageUrl");
        const record = records.get(pageUrl);
        beforeRead?.(record);
        return plain(record);
      }
      assert.equal(path, `${base}/link`);
      assert.equal(options.method, "POST");
      const body = JSON.parse(options.body), record = records.get(body.pageUrl);
      assert.deepEqual(body, { pageUrl: record.pageUrl, expectedPageRevision: record.pageRevision, expectedBinding: binding,
        confirmed: true, adoptUnlinkedApprovals: true });
      writes.push(body.pageUrl);
      const alternate = await beforeLink?.(record, link, options.signal);
      if (alternate) return alternate;
      link(record);
      return { pageUrl: record.pageUrl, linked: true, reviewRequired: false, remoteRevision, externalPublication: "not-performed" };
    },
  });
  return { run: extra => controller.run({ pages, expectedBinding: binding, confirmed: true, adoptUnlinkedApprovals: true, ...extra }), calls, writes, records };
}

test("skips a linked, identical pilot and only adopts reviewed, saved pages once", async () => {
  const { run, calls, writes } = harness({ alreadyLinked: [pages[0]] });
  const progress = [];
  const first = plain(await run({ onProgress: value => progress.push(value) }));
  assert.equal(first.status, "complete");
  assert.deepEqual(first.results.map(item => item.state), ["unchanged", "linked", "linked"]);
  assert.ok(first.results.every(item => item.remoteRevision === remoteRevision));
  assert.deepEqual(writes, pages.slice(1).map(item => item.pageUrl));
  assert.equal(progress.at(-1).linked, 2);
  assert.equal(calls.filter(path => path === base).length, 5);
  const again = await run();
  assert.equal(again.status, "complete");
  assert.equal(again.linked, 0);
  assert.equal(again.unchanged, 3);
  assert.equal(writes.length, 2);
});

test("stops at a revision changed on disk, keeps earlier receipts and resumes with them unchanged", async () => {
  const { run, writes, records } = harness();
  records.get(pages[1].pageUrl).pageRevision = "f".repeat(64);
  const first = await run();
  assert.equal(first.status, "stopped");
  assert.equal(first.linked, 1);
  assert.equal(first.stop.code, "website_alt_local_changed");
  assert.equal(first.stop.mayHaveLinked, false);
  assert.deepEqual(writes, [pages[0].pageUrl]);
  records.get(pages[1].pageUrl).pageRevision = pages[1].pageRevision;
  const second = await run();
  assert.equal(second.status, "complete");
  assert.equal(second.unchanged, 1);
  assert.equal(second.linked, 2);
});

test("preserves the bound user role throughout the request", async () => {
  let calls = 0;
  const { run, writes } = harness({ readAuthority: () => ({ ...binding, role: ++calls > 1 ? "publisher" : "admin", online: true }) });
  const result = await run();
  assert.equal(result.stop.code, "website_alt_binding_changed");
  assert.deepEqual(writes, []);
});

test("stops on a divergent existing remote version, without trying to overwrite it", async () => {
  const { run, writes } = harness({ beforeLink(record) {
    record.linked = true;
    record.state = "unrelated";
    return { pageUrl: record.pageUrl, linked: true, reviewRequired: true, remoteRevision, externalPublication: "not-performed" };
  } });
  const first = await run();
  assert.equal(first.stop.code, "website_alt_review_required");
  assert.equal(first.linked, 0);
  assert.equal(first.stop.mayHaveLinked, true);
  const second = await run();
  assert.equal(second.stop.code, "website_alt_review_required");
  assert.equal(second.stop.mayHaveLinked, false);
  assert.deepEqual(writes, [pages[0].pageUrl]);
});

test("stops after an unconfirmed POST and records the possibility that it finished", async () => {
  const { run, writes } = harness({ requestTimeoutMs: 5, beforeLink: () => new Promise(() => {}) });
  const result = await run();
  assert.equal(result.stop.code, "timeout");
  assert.equal(result.stop.mayHaveLinked, true);
  assert.equal(result.linked, 0);
  assert.deepEqual(writes, [pages[0].pageUrl]);
});

test("requires the controlled server acknowledgement to match the readback revision", async () => {
  const { run, writes } = harness({ beforeLink(record, link) {
    link(record);
    return { pageUrl: record.pageUrl, linked: true, reviewRequired: false, remoteRevision: changedRevision, externalPublication: "not-performed" };
  } });
  const result = await run();
  assert.equal(result.stop.code, "website_alt_not_confirmed");
  assert.equal(result.linked, 0);
  assert.equal(result.stop.mayHaveLinked, true);
  assert.deepEqual(writes, [pages[0].pageUrl]);
});

test("accepts neither missing confirmation nor duplicate or external URLs", async () => {
  const { run, calls } = harness();
  await assert.rejects(run({ adoptUnlinkedApprovals: false }), /bestätigen/u);
  await assert.rejects(run({ pages: [pages[0], pages[0]] }), /mehrfach/u);
  await assert.rejects(run({ pages: [{ ...pages[0], pageUrl: "https://other.example/" }] }), /gültige Adresse/u);
  assert.deepEqual(calls, []);
});

test("honors a pause between pages while keeping the verified first page", async () => {
  const { run, writes } = harness();
  const controller = new AbortController();
  const result = await run({ onProgress: () => controller.abort(), signal: controller.signal });
  assert.equal(result.stop.code, "cancelled");
  assert.equal(result.linked, 1);
  assert.equal(result.stop.mayHaveLinked, false);
  assert.deepEqual(writes, [pages[0].pageUrl]);
});
