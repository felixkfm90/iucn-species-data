import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./public/app-website-alt-texts.js", import.meta.url), "utf8");
const pageUrl = "https://www.fnwildlifetravel.de/wildlife/island";
const sourceScope = "a".repeat(64);
const base = "/api/website/alt-texts/shared";
const flush = () => new Promise(setImmediate);

class Node {
  constructor(tag) { this.tag = tag; this.children = []; this.value = ""; this.textContent = ""; this.listeners = new Map(); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(type, handler) { this.listeners.set(type, handler); }
  removeEventListener(type) { this.listeners.delete(type); }
  setAttribute() {}
  fire(type) { return this.listeners.get(type)?.(); }
  toText() { return [this.textContent, ...this.children.map(child => child.toText())].join(" "); }
  all(tag) { return [...(this.tag === tag ? [this] : []), ...this.children.flatMap(child => child.all(tag))]; }
}

function fixture(fetchPage) {
  const globals = { URL, URLSearchParams, AbortController };
  vm.runInNewContext(source, globals);
  const dialog = new Node("dialog"), openButton = new Node("button"), calls = [];
  let open = false, binding = "account A";
  const reader = globals.SpeciesExplorerWebsiteAltTexts.createSharedWebsiteAltReader({
    dialog, openButton, documentRef: { createElement: tag => new Node(tag) }, getLanguageBinding: () => binding,
    createDialogController({ afterClose }) { return { open() { open = true; return true; }, close() { open = false; afterClose(); }, isOpen: () => open, destroy() {} }; },
    async fetchJson(path, options) {
      calls.push(path);
      assert.equal(options.method, undefined);
      if (path === `${base}?view=shared`) return { source: "shared-project", sourceScope, connection: "online", pages: [{ pageUrl, title: "Island" }] };
      const url = new URL(path, "http://localhost");
      assert.equal(url.pathname, `${base}/page`);
      assert.deepEqual([...url.searchParams], [["view", "shared"], ["pageUrl", pageUrl], ["scope", sourceScope]]);
      return fetchPage(options.signal);
    },
  });
  return { dialog, openButton, reader, calls, changeAccount() { binding = "account B"; reader.bindingChanged(); }, isOpen: () => open };
}

test("the separate normal reader uses only shared reads and renders the stored text as text", async () => {
  const f = fixture(() => ({ source: "shared-project", sourceScope, connection: "online", pageUrl, drafts: 1,
    images: [{ status: "draft", text: "<b>Entwurf</b>", previewUrl: "https://images.squarespace-cdn.com/content/v1/fixture/image.jpg" },
      { status: "verified", decorative: true, previewUrl: "file:///private.jpg" }] }));
  f.openButton.fire("click"); await flush();
  assert.match(f.dialog.toText(), /1 gemeinsame Seite.*Island/u);
  const select = f.dialog.all("select")[0];
  select.value = pageUrl;
  await select.fire("change");
  assert.match(f.dialog.toText(), /2 Bildverwendungen.*Entwurf.*<b>Entwurf<\/b>.*Öffentlich bestätigt.*Dekoratives Bild/u);
  assert.equal(f.dialog.all("img").length, 1);
  assert.equal(f.dialog.all("textarea").length, 0);
  assert.equal(f.calls.length, 2);
});

test("a personal project change clears previous text and aborts a pending read", async () => {
  let release, pendingSignal;
  const f = fixture(signal => { pendingSignal = signal; return new Promise(resolve => { release = resolve; }); });
  f.openButton.fire("click"); await flush();
  const select = f.dialog.all("select")[0]; select.value = pageUrl;
  const reading = select.fire("change");
  f.changeAccount();
  assert.equal(f.isOpen(), false);
  assert.equal(pendingSignal.aborted, true);
  release({ source: "shared-project", sourceScope, connection: "online", pageUrl, images: [{ text: "Text des vorherigen Kontos" }] });
  await reading;
  assert.doesNotMatch(f.dialog.toText(), /Text des vorherigen Kontos|Island/u);
});
