import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { assertTestTempPath, tmpdir } from "../../scripts/test-temp.mjs";
import { createWebsiteReleaseBindings } from "./website-release-bindings.mjs";

const run = promisify(execFile);
const sharedFile = "speciesData.json";
const secondaryFile = "species_list.json";
const initial = Buffer.from("[1]\n");
const updated = Buffer.from("[2]\n");
const updatedAgain = Buffer.from("[3]\n");
const first = { speciesId: "testusavis", revision: "original", sourceDataHash: "a".repeat(64), projectBinding: "b".repeat(64) };
const second = { ...first, speciesId: "testusavisalter", sourceDataHash: "c".repeat(64) };
const libraryUrl = new URL("./website-release-bindings.mjs", import.meta.url).href;
const gitState = { checkoutParent: "1".repeat(40), parent: "2".repeat(40), remote: "origin",
  remoteUrlHash: "3".repeat(64), ref: "refs/heads/main", branchRef: "refs/heads/pflege" };
const commit = "4".repeat(40);

async function fixture(t) {
  const location = await mkdtemp(join(tmpdir(), "release-binding-"));
  t.after(() => rm(assertTestTempPath(location), { recursive: true, force: true }));
  const repoRoot = join(location, "checkout"), storageRoot = join(location, "storage");
  const options = { repoRoot, storageRoot };
  await mkdir(repoRoot);
  await mkdir(storageRoot);
  const save = (path, bytes) => writeFile(join(repoRoot, path), bytes);
  await save(sharedFile, initial);
  const create = () => createWebsiteReleaseBindings(options);
  const readPrivate = async () => {
    const directory = join(storageRoot, "website-transfer");
    const [name] = await readdir(directory);
    assert.match(name, /^release-bindings-[a-f0-9]{64}\.json$/u);
    return join(directory, name);
  };
  return { create, options, readPrivate, save };
}

function patch(binding, before = initial, after = updated) {
  return { binding, originals: new Map([[sharedFile, before]]), changed: [[sharedFile, after]] };
}

async function apply(ledger, item, save) {
  const intent = await ledger.begin(item);
  for (const [path, bytes] of item.changed) await save(path, bytes);
  await ledger.complete(intent);
}

test("eine laufende FN-Übernahme ist exklusiv, ein belegter Abbruch behält den alten Nachweis", async t => {
  const f = await fixture(t);
  const ledger = f.create();
  const empty = await ledger.read();
  const id = await ledger.begin(patch(first));
  await assert.rejects(f.create().read(), { code: "website_release_binding_busy" });
  await assert.rejects(f.create().begin(patch(first)), { code: "website_release_binding_busy" });
  await ledger.cancel(id);
  assert.deepEqual(await f.create().read(), empty);
  assert.deepEqual(await readFile(join(f.options.repoRoot, sharedFile)), initial);
});

test("aufeinanderfolgende Arten behalten ihre Freigabebindung auch an derselben FN-Datei", async t => {
  const f = await fixture(t);
  const ledger = f.create();
  await apply(ledger, patch(first), f.save);
  const previous = await f.create().read();
  await apply(ledger, patch(second, updated, updatedAgain), f.save);
  await assert.rejects(ledger.begin(patch({ ...first, projectBinding: "d".repeat(64) }, updatedAgain)),
    { code: "website_release_binding_project" });
  const changed = { ...first, revision: "neue-freigabe" };
  await apply(ledger, { binding: changed, originals: new Map(), changed: [] }, f.save);
  const current = await f.create().read();
  assert.deepEqual(current.bindings, [changed, second]);
  assert.notEqual(current.fingerprint, previous.fingerprint);
  await f.save("notes.md", "Andere Arbeit\n");
  assert.deepEqual(await f.create().read(), current);
  await assert.rejects(ledger.confirm(previous.fingerprint), { code: "website_release_binding_changed" });
  await ledger.confirm(current.fingerprint);
  assert.deepEqual((await f.create().read()).bindings, []);
  assert.deepEqual(await readFile(join(f.options.repoRoot, sharedFile)), updatedAgain);
});

test("eine erneuerte Freigabe ohne Dateidifferenz erfordert einen bereits übernommenen Artstand", async t => {
  const f = await fixture(t);
  const ledger = f.create();
  await assert.rejects(ledger.begin({ binding: first, originals: new Map(), changed: [] }),
    { code: "website_release_binding_input" });
  await apply(ledger, patch(first), f.save);
  const changed = { ...first, revision: "neue-freigabe" };
  const previous = await ledger.read();
  const id = await ledger.begin({ binding: changed, originals: new Map(), changed: [] });
  await ledger.cancel(id);
  assert.deepEqual(await ledger.read(), previous);
});

test("nach einem fehlgeschlagenen Abschluss bleibt die Prüfung einer exakten Rücknahme möglich", async t => {
  const f = await fixture(t);
  const ledger = f.create();
  const id = await ledger.begin(patch(first));
  await f.save(sharedFile, updatedAgain);
  await assert.rejects(ledger.complete(id), { code: "website_release_binding_recovery" });
  await assert.rejects(f.create().read(), { code: "website_release_binding_busy" });
  await f.save(sharedFile, initial);
  await ledger.cancel(id);
  assert.deepEqual((await f.create().read()).bindings, []);
});

test("ein unbestätigter Git-Transfer hält die genaue Bindung über ein Prozessende hinweg offen", async t => {
  const f = await fixture(t);
  const ledger = f.create();
  await apply(ledger, patch(first), f.save);
  const before = await ledger.read();
  const journal = await f.readPrivate();
  assert.equal(Object.hasOwn(JSON.parse(await readFile(journal, "utf8")), "publication"), false);
  assert.equal(await ledger.readPublication(), null);
  await assert.rejects(ledger.recordPublication("0".repeat(64), gitState, commit), { code: "website_release_publication_changed" });
  const source = [
    "import { createWebsiteReleaseBindings } from " + JSON.stringify(libraryUrl) + ";",
    "const { options, fingerprint, state, commit } = JSON.parse(process.argv[1]);",
    "await createWebsiteReleaseBindings(options).recordPublication(fingerprint, state, commit);",
  ].join("\n");
  await run(process.execPath, ["--input-type=module", "-e", source, JSON.stringify({
    options: f.options, fingerprint: before.fingerprint,
    state: { ...gitState, files: [{ path: sharedFile, privateValue: "Darf nicht gespeichert werden" }] }, commit,
  })], { cwd: f.options.repoRoot, windowsHide: true, timeout: 10_000 });

  const restarted = f.create();
  assert.deepEqual(await restarted.readPublication(), { fingerprint: before.fingerprint, state: gitState, commit });
  assert.deepEqual(await restarted.read(), { ...before, publicationPending: true });
  assert.doesNotMatch(await readFile(journal, "utf8"), /privateValue|Darf nicht gespeichert werden/u);
  await assert.rejects(restarted.begin(patch(second, updated, updatedAgain)), { code: "website_release_publication_pending" });
  await assert.rejects(restarted.confirm(before.fingerprint), { code: "website_release_publication_pending" });
  await assert.rejects(restarted.recordPublication(before.fingerprint, gitState, commit), { code: "website_release_publication_pending" });
  await assert.rejects(restarted.finishPublication(before.fingerprint, "5".repeat(40), { published: true }),
    { code: "website_release_publication_changed" });
  await assert.rejects(restarted.finishPublication(before.fingerprint, commit, { published: "ja" }),
    { code: "website_release_publication_changed" });
  assert.deepEqual(await restarted.readPublication(), { fingerprint: before.fingerprint, state: gitState, commit });

  await restarted.finishPublication(before.fingerprint, commit, { published: false });
  assert.deepEqual(await restarted.read(), before);
  assert.equal(await restarted.readPublication(), null);
  await restarted.recordPublication(before.fingerprint, gitState, "5".repeat(40));
  await restarted.finishPublication(before.fingerprint, "5".repeat(40), { published: true });
  assert.deepEqual((await f.create().read()).bindings, []);
  assert.equal(await f.create().readPublication(), null);
  assert.deepEqual(await readFile(join(f.options.repoRoot, sharedFile)), updated);
});

test("auch ohne gebundene Art bleibt eine geprüfte Git-Übertragung bis zur Bestätigung gebunden", async t => {
  const f = await fixture(t);
  const ledger = f.create();
  const empty = await ledger.read();
  for (const state of [
    { ...gitState, remote: "-fremd" }, { ...gitState, remoteUrlHash: "https://example.invalid" },
    { ...gitState, ref: "refs/tags/main" }, { ...gitState, branchRef: "refs/heads/team//main" },
  ]) {
    await assert.rejects(ledger.recordPublication(empty.fingerprint, state, commit), { code: "website_release_publication_changed" });
  }
  await assert.rejects(ledger.recordPublication(empty.fingerprint, gitState, gitState.parent), { code: "website_release_publication_changed" });
  await assert.rejects(ledger.recordPublication(empty.fingerprint, gitState, "a".repeat(64)), { code: "website_release_publication_changed" });
  assert.equal(await ledger.readPublication(), null);
  await ledger.recordPublication(empty.fingerprint, gitState, commit);
  assert.deepEqual(await f.create().read(), { ...empty, publicationPending: true });
  await ledger.finishPublication(empty.fingerprint, commit, { published: true });
  assert.deepEqual(await f.create().read(), empty);
});

test("ein Git-Transferbeleg für eine abweichende Freigabefassung wird nicht benutzt oder gelöscht", async t => {
  const f = await fixture(t);
  const ledger = f.create();
  await apply(ledger, patch(first), f.save);
  await ledger.recordPublication((await ledger.read()).fingerprint, gitState, commit);
  const journal = await f.readPrivate();
  const mismatch = JSON.parse(await readFile(journal, "utf8"));
  mismatch.publication.fingerprint = "0".repeat(64);
  const tampered = JSON.stringify(mismatch);
  await writeFile(journal, tampered);
  await assert.rejects(ledger.readPublication(), { code: "website_release_binding_journal" });
  assert.equal(await readFile(journal, "utf8"), tampered);
});

async function stopAfterWrite(f, mode) {
  const source = `
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    import { createWebsiteReleaseBindings } from ${JSON.stringify(libraryUrl)};
    const { options, binding, mode } = JSON.parse(process.argv[1]);
    const files = ["speciesData.json", "species_list.json"];
    await createWebsiteReleaseBindings(options).begin({ binding,
      originals: new Map(files.map(path => [path, Buffer.from("[1]\\n")])),
      changed: files.map(path => [path, Buffer.from("[2]\\n")]) });
    if (mode !== "before") await writeFile(join(options.repoRoot, files[0]), "[2]\\n");
    if (mode === "after") await writeFile(join(options.repoRoot, files[1]), "[2]\\n");
  `;
  await run(process.execPath, ["--input-type=module", "-e", source, JSON.stringify({ options: f.options, binding: first, mode })],
    { cwd: f.options.repoRoot, windowsHide: true, timeout: 10_000 });
}

for (const phase of ["before", "after", "partial"]) {
  test(`nach Prozessende wertet die FN-Übernahme den tatsächlichen Dateistand aus (${phase})`, async t => {
    const f = await fixture(t);
    await f.save(secondaryFile, initial);
    await stopAfterWrite(f, phase);
    const ledger = f.create();
    if (phase === "partial") {
      const journal = await f.readPrivate();
      const before = await readFile(journal);
      await assert.rejects(ledger.read(), { code: "website_release_binding_recovery" });
      assert.deepEqual(await readFile(journal), before);
      assert.deepEqual(await readFile(join(f.options.repoRoot, sharedFile)), updated);
      assert.deepEqual(await readFile(join(f.options.repoRoot, secondaryFile)), initial);
      await f.save(sharedFile, initial);
    }
    assert.deepEqual((await ledger.read()).bindings, phase === "after" ? [first] : []);
    if (phase === "after") {
      await f.save(sharedFile, updatedAgain);
      assert.deepEqual((await ledger.read()).bindings, [first]);
    }
  });
}

test("wiederhergestellte Dateien löschen die Bindung erst bei unverändertem Git-Arbeitsstand ohne vorgemerkte Änderungen", async t => {
  const f = await fixture(t);
  const git = (...args) => run("git", args, { cwd: f.options.repoRoot, windowsHide: true, timeout: 10_000 });
  await git("init", "-b", "release-fixture");
  await git("add", "--", sharedFile);
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Baseline");
  const ledger = f.create();
  await apply(ledger, patch(first), f.save);
  await git("add", "--", sharedFile);
  await f.save(sharedFile, initial);
  assert.deepEqual((await ledger.read()).bindings, [first]);
  await git("restore", "--staged", "--", sharedFile);
  assert.deepEqual((await ledger.read()).bindings, []);

  await apply(ledger, patch(first), f.save);
  const { fingerprint } = await ledger.read();
  await ledger.recordPublication(fingerprint, gitState, commit);
  await f.save(sharedFile, initial);
  assert.deepEqual((await ledger.read()).bindings, [first]);
  assert.equal((await ledger.read()).publicationPending, true);
  await ledger.finishPublication(fingerprint, commit, { published: false });
  assert.deepEqual((await ledger.read()).bindings, []);
});

test("ein beschädigter privater Freigabenachweis bleibt erhalten und stoppt die Freigabe", async t => {
  const f = await fixture(t);
  const ledger = f.create();
  await apply(ledger, patch(first), f.save);
  const journal = await f.readPrivate();
  const unsafe = JSON.parse(await readFile(journal, "utf8"));
  unsafe.originals[0].path = "../speciesData.json";
  const tampered = JSON.stringify(unsafe);
  await writeFile(journal, tampered);
  await assert.rejects(ledger.read(), { code: "website_release_binding_journal" });
  assert.equal(await readFile(journal, "utf8"), tampered);
});

test("eine Verzeichnisverknüpfung als privater Nachweisordner wird verworfen", async t => {
  const f = await fixture(t);
  const type = process.platform === "win32" ? "junction" : "dir";
  try { await symlink(f.options.repoRoot, join(f.options.storageRoot, "website-transfer"), type); }
  catch (error) {
    if (["EPERM", "EACCES"].includes(error.code)) return t.skip("Der Windows-Prüfkontext kann die Verknüpfung nicht anlegen.");
    throw error;
  }
  await assert.rejects(f.create().read(), { code: "website_release_binding_path" });
  assert.deepEqual(await readdir(f.options.repoRoot), [sharedFile]);
});
