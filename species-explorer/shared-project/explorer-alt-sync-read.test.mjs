import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createWebsiteAltStore } from "../website-alt-store.mjs";
import { createExplorerWebsiteAltSync } from "./explorer-alt-sync.mjs";
import { createExplorerSharedProjectService } from "./explorer-service.mjs";
import { createSharedProjectHttp } from "./http.mjs";
import { fixture } from "./test-fixtures.mjs";
import { websiteAltObjectId } from "./website-alt-sync.mjs";

const pageUrl = "https://www.fnwildlifetravel.de/wildlife/island";
const clock = () => new Date("2026-11-29T12:00:00.000Z");
function image(name) {
  const src = `https://images.squarespace-cdn.com/content/v1/fixture/${name}.jpg`;
  return { src, previewSrc: `${src}?format=750w`, context: "content", kind: "image", alt: "", caption: "", altPresent: false,
    key: createHash("sha256").update(`${src}\ncontent\nimage`).digest("hex") };
}

test("a second editor reads confirmed shared image texts with no local inventory or link", async () => {
  const f = fixture(), close = [];
  try {
    const { store, a, b } = await f.initialized(), http = createSharedProjectHttp({ store });
    const address = await http.listen();
    close.push(() => http.close());
    async function side(label, user) {
      const dataRoot = join(f.root, `data-${label}`), local = createWebsiteAltStore({ dataRoot, now: clock });
      const client = createExplorerSharedProjectService({ filename: join(f.root, `${label}-client.sqlite`), localStorageConfirmed: true, allowLoopbackHttp: true });
      close.push(() => client.close());
      await client.connect({ baseUrl: address.url, username: user.username, password: f.password });
      const journal = join(f.root, `${label}-alt.sqlite`), bridge = createExplorerWebsiteAltSync({
        sharedProject: client, websiteAltTexts: { createSharedSyncStoreAdapter: () => local }, filename: journal, localStorageConfirmed: true,
      });
      close.push(() => bridge.close());
      return { local, bridge, client, journal, dataRoot };
    }
    const first = await side("first", a.user);
    const images = [image("preexisting"), image("draft")];
    let local = await first.local.mergeScan({ pages: [{ url: pageUrl, title: "Island", checkedAt: clock().toISOString(), images }],
      discoveredUrls: [pageUrl], completedAt: clock().toISOString(), complete: true, errors: [], coverageNotes: [] });
    local = await first.local.approve({ revision: local.revision, pageUrl, imageKey: images[0].key, text: "Freigegebener Text", decorative: false });
    await first.local.draft({ revision: local.revision, pageUrl, imageKey: images[1].key, text: "Unveröffentlichter Text", decorative: false });
    const saved = await first.local.exportPage({ pageUrl });
    const linked = await first.bridge.operation({ action: "link", payload: { pageUrl, expectedPageRevision: saved.pageRevision,
      confirmed: true, adoptUnlinkedApprovals: true } });
    store.createObject(a.token, { kind: "page", id: "separate-page", data: { title: "Other page" } });

    const second = await side("second", b.user);
    const sharedRead = (action, params) => second.bridge.operation({ action, searchParams: new URLSearchParams({ view: "shared", ...params }) });
    const result = await sharedRead("snapshot");
    assert.equal(result.connection, "online");
    assert.equal(result.source, "shared-project");
    assert.deepEqual(result.pages, [{ pageUrl, title: "Island", pageRevision: saved.pageRevision,
      remoteRevision: linked.remoteRevision, count: 2, drafts: 1 }]);
    const detail = await sharedRead("page", { pageUrl, scope: result.sourceScope });
    assert.deepEqual(detail.images.map(entry => entry.text).sort(), ["Freigegebener Text", "Unveröffentlichter Text"]);

    const dir = join(second.dataRoot, "website"), path = join(dir, "alt-texts.json");
    await mkdir(dir, { recursive: true });
    const damaged = Buffer.from("{ deliberately invalid local inventory ");
    await writeFile(path, damaged);
    await assert.rejects(second.bridge.operation({ action: "page", searchParams: new URLSearchParams({ pageUrl }) }), /nicht lesbar/u);
    assert.deepEqual(await sharedRead("snapshot"), result);
    assert.deepEqual(await sharedRead("page", { pageUrl, scope: result.sourceScope }), detail);
    assert.deepEqual(await readFile(path), damaged);
    await assert.rejects(sharedRead("page", { pageUrl, scope: "f".repeat(64) }), error => error.code === "website_alt_binding_changed");
    await assert.rejects(sharedRead("page", { pageUrl, scope: result.sourceScope, extra: "ignored" }), error => error.statusCode === 400);
    await assert.rejects(sharedRead("snapshot", { view: "invalid" }), error => error.statusCode === 400);
    const journal = new DatabaseSync(second.journal, { readOnly: true });
    try { assert.equal(journal.prepare("SELECT count(*) AS n FROM links").get().n, 0); }
    finally { journal.close(); }
    assert.equal(store.getObject(b.token, "page", websiteAltObjectId(pageUrl)).revision, linked.remoteRevision);

    const reader = await store.createUser(a.token, { username: "fixture-reader", displayName: "Synthetic Reader", password: f.password, role: "reader" });
    const limited = await side("reader", reader);
    await assert.rejects(limited.bridge.operation({ action: "snapshot", searchParams: new URLSearchParams({ view: "shared" }) }), error => error.code === "forbidden");
  } finally {
    for (const cleanup of close.reverse()) await cleanup();
    f.cleanup();
  }
});
