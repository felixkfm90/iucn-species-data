import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./public/app-editor-sound.js", import.meta.url), "utf8");

test("Sound-Editor: Ablehnungen freigeben bleibt bewusst, artbezogen und schließbar", async () => {
  for (const scenario of ["save", "cancel", "empty", "error", "protected"]) {
    const button = { addEventListener: (_, fn) => { button.click = fn; } };
    const close = {}, message = {}, calls = [], state = {};
    const context = vm.createContext({ window: { confirm: () => scenario !== "cancel" }, setTimeout, clearTimeout });
    new vm.Script(source).runInContext(context);
    context.SpeciesExplorerSoundEditor.createSoundEditorController({
      species: { id: "frosch", germanName: "Rotaugenlaubfrosch", assets: { sound: { manuallyAdded: scenario === "protected" } } },
      state, form: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {} }, closeButtons: [close],
      soundMessage: message, soundResetRejectionsButton: button,
      fetchJson: async (url, options) => {
        calls.push({ url, body: JSON.parse(options.body) });
        if (url.endsWith("/rejections-preview")) return { count: scenario === "empty" ? 0 : 1, token: "test" };
        if (scenario === "error") throw new Error("Geändert; erneut prüfen");
        return { saved: true };
      },
    });
    await button.click();
    assert.equal(close.disabled, false);
    assert.equal(button.disabled, false);
    assert.equal(calls.length, ["cancel", "empty"].includes(scenario) ? 1 : 2);
    assert.equal(calls.every((call) => call.url.startsWith("/api/species/frosch/assets/sound/rejections-")), true);
    if (scenario === "save" || scenario === "protected") {
      assert.equal(state.reloadAfterEditClose, true);
      assert.deepEqual(calls[1].body, { token: "test", confirmed: true });
      assert.match(message.textContent, scenario === "protected" ? /manuell geschützt/ : /Automatisch suchen/);
    }
    if (scenario === "error") assert.match(message.textContent, /erneut prüfen/);
  }
});

function eventNode(properties = {}) {
  const listeners = new Map();
  return {
    ...properties,
    addEventListener(type, listener) { listeners.set(type, listener); },
    emit(type, event = {}) { listeners.get(type)?.(event); },
  };
}

function soundPositionFixture() {
  const timers = new Map();
  const schedule = (callback, milliseconds) => {
    const timer = { callback, milliseconds };
    timers.set(timer, timer);
    return timer;
  };
  const cancel = timer => timers.delete(timer);
  const timeline = eventNode({ getBoundingClientRect: () => ({ left: 40, width: 360 }) });
  const marker = { style: {} }, output = {};
  const previous = eventNode({ dataset: { soundPositionStep: "-0.1" } });
  const next = eventNode({ dataset: { soundPositionStep: "0.1" } });
  const nodes = { ".sound-editor-timeline": timeline, ".sound-editor-marker": marker, ".sound-editor-position": output };
  const form = eventNode({ querySelector: selector => nodes[selector], querySelectorAll: selector => selector === "[data-sound-position-step]" ? [previous, next] : [] });
  const audio = {
    currentTime: 0, duration: 20, paused: true, played: [],
    getAttribute() { return "sample.mp3"; },
    play() { this.paused = false; this.played.push(this.currentTime); return Promise.resolve(); },
    pause() { this.paused = true; },
  };
  const context = vm.createContext({ setTimeout: schedule, clearTimeout: cancel });
  new vm.Script(source).runInContext(context);
  const api = context.SpeciesExplorerSoundEditor;
  const settle = () => new Promise(setImmediate);
  const tick = () => { for (const timer of [...timers.values()]) { timers.delete(timer); timer.callback(); } };
  return { api, form, audio, timeline, marker, output, previous, next, timers, settle, tick };
}

test("Soundeditor synchronisiert den roten Anzeiger mit der Wiedergabe und dem Sprung ins Spektrogramm", () => {
  const { api, form, audio, timeline, marker, output, next } = soundPositionFixture();
  audio.duration = NaN;
  const control = api.createSoundPositionControl(form, () => audio);
  assert.equal(timeline.disabled, true);
  assert.equal(next.disabled, true);
  audio.duration = 20;
  form.emit("loadedmetadata", { target: audio });
  assert.equal(timeline.disabled, false);
  timeline.emit("click", { detail: 1, clientX: 310 });
  assert.equal(audio.currentTime, 15);
  assert.equal(marker.style.left, "75%");
  assert.equal(output.textContent, "15,00 s");

  audio.paused = false;
  audio.currentTime = 6;
  form.emit("timeupdate", { target: audio });
  assert.equal(marker.style.left, "30%");
  next.emit("click");
  assert.equal(control.time(), 6.1);
  assert.equal(audio.paused, false);
  assert.deepEqual(audio.played, []);
});

test("Soundeditor spielt je Zehntelsekunde kurz vor und behält bei raschen Schritten die letzte genaue Position", async () => {
  const { api, form, audio, timeline, marker, output, previous, next, timers, settle, tick } = soundPositionFixture();
  audio.currentTime = 5;
  const control = api.createSoundPositionControl(form, () => audio);
  next.emit("click");
  await settle();
  assert.deepEqual([...timers.values()].map(timer => timer.milliseconds), [160]);
  assert.equal(output.textContent, "5,10 s");
  audio.currentTime = 5.2;
  form.emit("timeupdate", { target: audio });
  assert.equal(control.time(), 5.1);

  previous.emit("click");
  next.emit("click");
  await settle();
  assert.deepEqual(audio.played, [5.1, 5, 5.1]);
  assert.equal(timers.size, 1);
  tick();
  assert.equal(audio.paused, true);
  assert.equal(audio.currentTime, 5.1);

  let prevented = false;
  audio.currentTime = 0.04;
  timeline.emit("keydown", { key: "ArrowLeft", preventDefault() { prevented = true; } });
  await settle();
  assert.equal(prevented, true);
  assert.equal(control.time(), 0);
  assert.equal(marker.style.left, "0%");
  control.setBusy(true);
  assert.equal(timers.size, 0);
  assert.equal(audio.paused, true);
});

test("Eine abgelehnte oder fehlgeschlagene Hörprobe lässt den Positionsanzeiger benutzbar", async () => {
  for (const play of [() => { throw new Error("Kein Audio"); }, () => Promise.reject(new Error("Kein Audio"))]) {
    const { api, form, audio, next, timers, settle } = soundPositionFixture();
    audio.play = play;
    const control = api.createSoundPositionControl(form, () => audio);
    next.emit("click");
    await settle();
    assert.equal(timers.size, 0);
    assert.equal(audio.paused, true);
    assert.equal(control.time(), 0.1);
    assert.equal(next.disabled, false);
  }
});

test("Aktuelle Position übernimmt im Schnitteditor die Cursorzeit und beendet eine noch laufende Hörprobe", async () => {
  const { api, form, audio, next, marker, output, timers, settle } = soundPositionFixture();
  const start = {}, end = {}, message = {};
  const row = { querySelector: selector => ({ ".sound-segment-start": start, ".sound-segment-end": end })[selector] };
  const soundSegmentList = eventNode({ querySelectorAll: selector => selector === ".sound-segment-row" ? [row] : [] });
  api.createSoundEditorController({ form, currentSoundAudio: audio, closeButtons: [], soundSegmentList, soundMessage: message });
  function choose(endpoint) {
    const button = { classList: { contains: name => name === `sound-segment-use-${endpoint}` }, closest: () => row };
    soundSegmentList.emit("click", { target: { closest: () => button } });
  }
  audio.currentTime = 7.2;
  next.emit("click");
  await settle();
  audio.currentTime = 7.45;
  choose("start");
  assert.equal(start.value, "7.30");
  assert.equal(output.textContent, "7,30 s");
  assert.equal(Number.parseFloat(marker.style.left).toFixed(1), "36.5");
  assert.equal(timers.size, 0);
  assert.equal(audio.paused, true);
  choose("end");
  assert.equal(end.value, "7.30");
  assert.match(message.textContent, /Aktuelle Abspielposition übernommen/);
});
