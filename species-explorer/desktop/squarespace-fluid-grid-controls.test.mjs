import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { squarespaceFluidGridControlsDom } from "./squarespace-fluid-grid-controls.mjs";

const admin = "https://vanilla-gerbil-jwnp.squarespace.com/config/pages";
const pageUrl = "https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/pruefart";
const sectionId = "69556be0338df718ea064210";
const foreignId = "a9556be0338df718ea064210";
const triggerOperation = "fluid-section-settings-trigger", rowOperation = "fluid-section-row-count";
const viewport = { width: 800, height: 600 };
const epoch = 17;

function matches(node, selector) {
  if (selector === ":disabled") return node.disabled === true;
  const tag = selector.match(/^[a-z][\w-]*/i)?.[0], id = selector.match(/#([a-z0-9_-]+)/i)?.[1];
  if (tag && node.tagName !== tag.toUpperCase() || id && node.getAttribute("id") !== id) return false;
  return [...selector.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/giu)].every(([, name, value]) => {
    const actual = node.getAttribute(name);
    return value === undefined ? actual !== null : actual === value;
  });
}

function node(tag, attrs = {}, left = 20) {
  const rect = { left, top: 30, right: left + 40, bottom: 60 };
  const matchesAny = (element, selector) => selector.split(",").some(part => matches(element, part));
  return {
    tagName: tag.toUpperCase(), attrs, rect, children: [], parentElement: null,
    style: { display: "block", visibility: "visible", opacity: "1" },
    getAttribute(name) { return this.attrs[name] ?? null; },
    getClientRects() { return [this.rect]; },
    getBoundingClientRect() { return this.rect; },
    matches(selector) { return matchesAny(this, selector); },
    closest(selector) {
      for (let current = this; current; current = current.parentElement) {
        if (matchesAny(current, selector)) return current;
      }
      return null;
    },
    append(...children) {
      for (const child of children) {
        if (child.parentElement) child.parentElement.children = child.parentElement.children.filter(other => other !== child);
        child.parentElement = this;
        this.children.push(child);
      }
    },
    contains(target) { return target === this || this.children.some(child => child.contains(target)); },
    querySelectorAll(selector) { return this.children.flatMap(child => [
      ...(matchesAny(child, selector) ? [child] : []), ...child.querySelectorAll(selector),
    ]); },
  };
}

function fixture() {
  const body = node("body");
  const frame = node("iframe", { id: "sqs-site-frame" });
  frame.src = pageUrl;
  const wrapper = node("div", { "data-test": "section-editor-ui" });
  const section = node("section", { "data-section-id": sectionId });
  const trigger = node("button", { "data-test": "toolbar-button-settings", "aria-label": "Open Section Settings" });
  const icon = node("span");
  const makeField = () => Object.assign(node("input", { id: "StringField-1", type: "number", "aria-label": "Zeilenanzahl",
    min: "1", max: "10000" }, 140), { value: "8", valueAsNumber: 8, validity: { valid: true } });
  const field = makeField();
  body.append(frame, wrapper);
  wrapper.append(section);
  section.append(trigger);
  trigger.append(icon);
  const hits = new Map([[40, icon], [160, field]]);
  const document = { URL: admin, baseURI: admin, documentElement: { clientWidth: viewport.width, clientHeight: viewport.height },
    activeElement: null, elementFromPoint: (x, y) => y === 45 ? hits.get(x) ?? null : null,
    querySelectorAll: selector => body.querySelectorAll(selector) };
  const probe = (operation, extra = {}) => JSON.parse(JSON.stringify(vm.runInNewContext(
    `(${squarespaceFluidGridControlsDom.toString()})(${JSON.stringify({ operation, pageUrl, sectionId, ...extra })})`,
    { document, URL, getComputedStyle: element => element.style, performance: { timeOrigin: epoch } },
  )));
  return { body, document, frame, wrapper, section, trigger, icon, field, makeField, hits, probe };
}

test("Abschnittseinstellungen lassen sich nur über den sichtbaren und getroffenen gebundenen Werkzeugknopf öffnen", () => {
  const f = fixture();
  const trigger = { point: { x: 40, y: 45 }, viewport, epoch };
  assert.deepEqual(f.probe(triggerOperation), trigger);
  f.wrapper.append(f.trigger);
  assert.deepEqual(f.probe(triggerOperation), trigger);
  f.wrapper.append(node("section", { "data-section-id": foreignId }));
  assert.equal(f.probe(triggerOperation), null);
  f.section.append(f.trigger);
  assert.deepEqual(f.probe(triggerOperation), trigger);
  f.hits.set(40, f.frame);
  assert.equal(f.probe(triggerOperation), null);
  f.hits.set(40, f.icon);
  f.frame.src = pageUrl + "-fremd";
  assert.equal(f.probe(triggerOperation), null);
  f.frame.src = pageUrl;
  f.document.URL = "https://www.fnwildlifetravel.de/config/pages";
  assert.equal(f.probe(triggerOperation), null);
});

test("Das native Feld belegt Wert, Grenzen, Treffer und Fokus für denselben Abschnitt ohne Eingriffe", () => {
  const f = fixture();
  f.section.append(f.field);
  assert.equal(f.probe(triggerOperation), null);
  const row = { point: { x: 160, y: 45 }, viewport, epoch, fieldId: "StringField-1", value: 8, min: 1, max: 10000, focused: false };
  assert.deepEqual(f.probe(rowOperation), row);
  assert.equal(f.document.activeElement, null);
  f.document.activeElement = f.field;
  assert.deepEqual(f.probe(rowOperation), { ...row, focused: true });
  f.field.value = "11";
  f.field.valueAsNumber = 11;
  assert.deepEqual(f.probe(rowOperation), { ...row, value: 11, focused: true });
  f.hits.set(160, f.frame);
  assert.equal(f.probe(rowOperation), null);
  f.hits.set(160, f.field);
  f.field.value = "11.0";
  assert.equal(f.probe(rowOperation), null);
});

test("Ein portaliertes Feld braucht eine eindeutige Beziehung zum Trigger oder dessen geprüften Öffnungsepoch", () => {
  const f = fixture(), panel = node("div", { id: "native-settings-panel" });
  f.body.append(panel);
  panel.append(f.field);
  assert.equal(f.probe(triggerOperation), null);
  assert.equal(f.probe(rowOperation), null);
  assert.equal(f.probe(rowOperation, { openedAtEpoch: epoch + 1 }), null);
  assert.equal(f.probe(rowOperation, { openedAtEpoch: epoch }), null);
  panel.attrs.role = "dialog";
  assert.equal(f.probe(rowOperation, { openedAtEpoch: epoch })?.value, 8);
  f.frame.attrs["aria-hidden"] = "true";
  f.field.attrs.min = "6";
  assert.equal(f.probe(rowOperation, { openedAtEpoch: epoch })?.min, 6);
  assert.equal(f.probe(triggerOperation), null);
  f.field.attrs.min = "9";
  assert.equal(f.probe(rowOperation, { openedAtEpoch: epoch }), null);
  f.field.attrs.min = "1";
  delete f.frame.attrs["aria-hidden"];
  f.trigger.attrs["aria-controls"] = "native-settings-panel";
  f.trigger.attrs["aria-expanded"] = "true";
  assert.equal(f.probe(rowOperation)?.fieldId, "StringField-1");
  f.trigger.attrs["aria-controls"] = "anderes-panel";
  assert.equal(f.probe(rowOperation, { openedAtEpoch: epoch }), null);
  delete f.trigger.attrs["aria-controls"];
  const foreign = node("section", { "data-section-id": foreignId });
  f.body.append(foreign);
  foreign.append(f.field);
  assert.equal(f.probe(rowOperation, { openedAtEpoch: epoch }), null);
});

test("Verdeckte, mehrdeutige und ungültige Zahlenfelder sowie fremde Dialoge werden abgewiesen", () => {
  for (const mutate of [
    f => f.section.append(f.makeField()),
    f => f.body.append(node("div", { id: "StringField-1" })),
    f => f.body.append(node("div", { role: "dialog" })),
    f => f.body.append(node("iframe", { id: "sqs-site-frame" })),
    f => { f.section.style.opacity = "0"; },
    f => { f.field.attrs.max = "9999"; },
    f => { f.field.readOnly = true; },
    f => { f.field.valueAsNumber = NaN; },
    f => { f.field.validity.valid = false; },
    f => { f.field.rect.right = viewport.width + 1; },
  ]) {
    const f = fixture();
    f.section.append(f.field);
    mutate(f);
    assert.equal(f.probe(rowOperation), null);
  }
});
