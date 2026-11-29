import { tmpdir } from "../scripts/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkProjectPublicationSources } from "./project-publication-check.mjs";
import { createProjectPublicationService } from "./project-publication.mjs";

const testRoot = tmpdir();

function git(root, ...args) {
  const result = spawnSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  return result.stdout.trim();
}

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function writeFixtureCatalog(root, generatedAt, commonName) {
  const catalog = join(root, "mobile", "catalog");
  await rm(catalog, { recursive: true, force: true });
  await mkdir(catalog, { recursive: true });
  const species = [{ id: "strixfixture", scientificName: "Strix fixture", commonName, taxonomy: [], sections: [],
    websiteUrl: "https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/strixfixture", media: { sounds: [], gallery: [] } }];
  const revision = sha256(`${JSON.stringify(species)}\n`);
  const payload = Buffer.from(`${JSON.stringify({ schemaVersion: 1, revision, generatedAt, species })}\n`);
  const catalogSha256 = sha256(payload), filename = `${catalogSha256}.json`;
  await writeFile(join(catalog, filename), payload);
  const manifest = `${JSON.stringify({ schemaVersion: 1, kind: "fn-public-catalog", revision, generatedAt,
    catalogSha256, speciesCount: 1, catalogBytes: payload.length })}\n`;
  await writeFile(join(catalog, "manifest.json"), manifest);
  return { manifest, filename, payload };
}

async function fixture(t) {
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(join(testRoot, "publication-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    ".gitattributes": "*.mjs text eol=lf\n*.json text eol=lf\n",
    "scripts/project-status.mjs": 'import { status } from "../species-explorer/status-model.mjs";\nconsole.log(status);\n',
    "scripts/validate-data-schema.mjs": 'import { validate } from "./data-schema.mjs";\nvalidate();\n',
    "scripts/data-schema.mjs": "export function validate() {}\n",
    "species-explorer/status-model.mjs": 'export { status } from "./status-fields.mjs";\n',
    "species-explorer/status-fields.mjs": 'export const status = "old format";\n',
    "lightroom-plugin/unrelated.lua": "return {}\n",
    "docs/project-status.md": "Original status\n",
    "species-assets-overrides.json": '{"version":1,"assets":{}}\n',
  };
  for (const [filename, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, filename)), { recursive: true });
    await writeFile(join(root, filename), content);
  }
  git(root, "init", "--quiet");
  git(root, "config", "user.email", "publication-fixture@example.invalid");
  git(root, "config", "user.name", "Publication fixture");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "Initial fixture");
  return root;
}

test("Datenübertragung akzeptiert denselben Generator trotz CRLF und fachfremder lokaler Änderung", async (t) => {
  const root = await fixture(t);
  const generator = join(root, "scripts", "project-status.mjs");
  await writeFile(generator, (await readFile(generator, "utf8")).replaceAll("\n", "\r\n"));
  await writeFile(join(root, "lightroom-plugin", "unrelated.lua"), "return { changed = true }\n");
  await writeFile(join(root, "species-assets-overrides.json"), '{"version":1,"assets":{"Amsel":{"map":{"protectFromPipeline":true}}}}\n');
  assert.deepEqual(checkProjectPublicationSources(root).files, []);
  assert.equal(checkProjectPublicationSources(root).ok, true);
});

test("Website-Übertragung bindet angezeigte Dateibytes und einen einzelnen geprüften Git-Commit", async (t) => {
  const root = await fixture(t);
  const remote = await mkdtemp(join(testRoot, "publication-remote-"));
  t.after(() => rm(remote, { recursive: true, force: true }));
  git(remote, "init", "--bare", "--quiet");
  git(root, "remote", "add", "fixture", remote);
  git(root, "push", "--quiet", "-u", "fixture", "HEAD:refs/heads/check");
  const service = createProjectPublicationService({ repoRoot: root });
  const managed = "species-assets-overrides.json", unrelated = "lightroom-plugin/unrelated.lua";
  const changed = join(root, managed);
  await writeFile(changed, "erste geprüfte Fassung\n");
  const review = await service.sharedWebsiteReleaseState();
  assert.deepEqual(review.files.map(entry => entry.path), [managed]);
  await writeFile(changed, "andere geprüfte Fassung\n");
  assert.notEqual((await service.sharedWebsiteReleaseState()).files[0].hash, review.files[0].hash);
  git(root, "add", "--", managed);
  await assert.rejects(service.sharedWebsiteReleaseState(), /vorgemerkte Dateien/);
  await assert.rejects(service.verifyStagedWebsiteRelease(review), /nach der Prüfung geändert/);
  await writeFile(changed, "erste geprüfte Fassung\n");
  await writeFile(join(root, unrelated), "return { unrelated = true }\n");
  git(root, "add", "--", managed, unrelated);
  await assert.rejects(service.verifyStagedWebsiteRelease(review), /geprüften Website-Umfang/);
  git(root, "restore", "--staged", "--", unrelated);
  const tree = await service.verifyStagedWebsiteRelease(review);
  git(root, "commit", "--quiet", "-m", "Website-Prüfcommit");
  assert.equal(await service.verifiedWebsiteCommit(review, tree), git(root, "rev-parse", "HEAD"));
  assert.equal(git(remote, "rev-parse", "refs/heads/check"), review.parent, "only the isolated initial seed was pushed");
  git(root, "add", "--", unrelated);
  git(root, "commit", "--quiet", "-m", "Fachfremder Prüfcommit");
  await assert.rejects(service.verifiedWebsiteCommit(review, tree), /Website-Commit/);
});

test("Geprüfter Website-Commit hält den normalen Index bis zum bestätigten Push frei", async (t) => {
  const root = await fixture(t);
  const remote = await mkdtemp(join(testRoot, "publication-atomic-remote-"));
  t.after(() => rm(remote, { recursive: true, force: true }));
  git(remote, "init", "--bare", "--quiet");
  git(root, "remote", "add", "fixture", remote);
  git(root, "push", "--quiet", "-u", "fixture", "HEAD:refs/heads/check");

  const service = createProjectPublicationService({ repoRoot: root });
  const managed = "species-assets-overrides.json", summary = "docs/project-status.md";
  const changed = join(root, managed), unrelated = "lightroom-plugin/unrelated.lua";
  await unlink(changed);
  await writeFile(join(root, summary), "Neu erzeugter Status\n");
  const review = await service.sharedWebsiteReleaseState();
  assert.deepEqual(review.files, [{ path: managed, hash: null }]);
  await writeFile(changed, "Ungeprüfter Ersatz\n");
  git(root, "add", "--", managed);
  await unlink(changed);
  await assert.rejects(service.verifyStagedWebsiteRelease(review), /nach der Prüfung geändert/);
  git(root, "restore", "--staged", "--", managed);

  const { tree, commit } = await service.prepareReviewedWebsiteCommit(review);
  assert.equal(await service.verifiedWebsiteCommit(review, tree, commit), commit);
  assert.deepEqual(git(root, "diff", "--name-only", review.parent, commit).split(/\r?\n/), [summary, managed]);
  assert.equal(git(root, "rev-parse", "HEAD"), review.parent);
  assert.equal(git(root, "diff", "--cached", "--name-only"), "");
  assert.equal(await service.finalizeReviewedWebsiteCommit(review, commit), false, "unconfirmed push must not modify the checkout");
  const restarted = createProjectPublicationService({ repoRoot: root });
  assert.equal(await restarted.resumeReviewedWebsiteCommit(review, commit), "not-published");
  assert.deepEqual(await service.sharedWebsiteReleaseState(), review, "a failed push can be retried from the same reviewed files");

  git(root, "push", `--force-with-lease=${review.ref}:${review.parent}`, review.remote, `${commit}:${review.ref}`);
  await writeFile(join(root, unrelated), "return { unrelated = true }\n");
  git(root, "add", "--", unrelated);
  const index = join(root, ".git", "index");
  const blocked = join(root, ".git", ...review.branchRef.split("/")) + ".lock";
  const beforeIndex = await readFile(index);
  await writeFile(blocked, "Concurrent branch lock\n", { flag: "wx" });
  await assert.rejects(service.finalizeReviewedWebsiteCommit(review, commit), { websitePublished: true });
  assert.deepEqual(await readFile(index), beforeIndex, "a branch lock rejection leaves the actual index byte-for-byte intact");
  assert.equal(git(root, "rev-parse", "HEAD"), review.parent);
  assert.equal(await readFile(blocked, "utf8"), "Concurrent branch lock\n");
  await unlink(blocked);
  await writeFile(changed, "Neue lokale Bearbeitung nach dem Push\n");
  assert.equal(await restarted.resumeReviewedWebsiteCommit(review, commit), "confirmed");
  assert.equal(await restarted.resumeReviewedWebsiteCommit(review, commit), "confirmed");
  assert.equal(git(root, "rev-parse", "HEAD"), commit);
  assert.equal(git(root, "diff", "--cached", "--name-only"), unrelated);
  assert.equal(await readFile(join(root, summary), "utf8"), "Neu erzeugter Status\n");
  assert.equal(git(remote, "ls-tree", commit, "--", managed), "");
  assert.equal(await readFile(changed, "utf8"), "Neue lokale Bearbeitung nach dem Push\n");
  git(root, "reset", "--quiet", review.checkoutParent, "--", managed);
  const alteredIndex = await readFile(index);
  await assert.rejects(restarted.resumeReviewedWebsiteCommit(review, commit), /lokalen Git-Index/);
  assert.deepEqual(await readFile(index), alteredIndex);
  assert.equal(git(remote, "rev-parse", review.ref), commit);
});

test("Website-Freigabe baut auf überprüfter Remote-Katalogfortschreibung auf und erhält fremde Änderungen", async (t) => {
  const root = await fixture(t);
  const remote = await mkdtemp(join(testRoot, "publication-catalog-remote-"));
  t.after(() => rm(remote, { recursive: true, force: true }));
  git(remote, "init", "--bare", "--quiet");
  const original = await writeFixtureCatalog(root, "2026-11-18T12:00:00.000Z", "Testkauz");
  git(root, "add", "--", "mobile/catalog");
  git(root, "commit", "--quiet", "-m", "Initial public catalog");
  const branch = git(root, "branch", "--show-current"), checkoutParent = git(root, "rev-parse", "HEAD");
  git(root, "remote", "add", "fixture", remote);
  git(root, "push", "--quiet", "-u", "fixture", "HEAD:refs/heads/check");

  git(root, "switch", "-c", "catalog-update");
  const published = await writeFixtureCatalog(root, "2026-11-20T10:00:00.000Z", "Öffentlicher Testkauz");
  git(root, "add", "-A", "--", "mobile/catalog");
  git(root, "commit", "--quiet", "-m", "Catalog fast-forward");
  const catalogParent = git(root, "rev-parse", "HEAD");
  git(root, "push", "--quiet", "fixture", "HEAD:refs/heads/check");
  git(root, "switch", branch);

  const managed = "species-assets-overrides.json", foreign = "lightroom-plugin/unrelated.lua";
  const service = createProjectPublicationService({ repoRoot: root });
  const localCatalog = join(root, "mobile", "catalog");
  await writeFile(join(root, managed), "Geprüfte FN-Daten\n");
  await writeFile(join(root, foreign), "return { unsaved = true }\n");
  await writeFile(join(localCatalog, "manifest.json"), `${original.manifest}\n`);
  await assert.rejects(service.sharedWebsiteReleaseState(), /nur geprüfte App-Katalog-Commits ohne lokale Änderungen/);
  await writeFile(join(localCatalog, "manifest.json"), original.manifest);
  const review = await service.sharedWebsiteReleaseState();
  assert.equal(review.checkoutParent, checkoutParent);
  assert.equal(review.parent, catalogParent);
  const { tree, commit } = await service.prepareReviewedWebsiteCommit(review);
  assert.equal(await service.verifiedWebsiteCommit(review, tree, commit), commit);
  assert.equal(git(root, "diff", "--name-only", catalogParent, commit), managed);
  assert.equal(git(root, "rev-parse", "HEAD"), checkoutParent);
  assert.equal(await readFile(join(localCatalog, "manifest.json"), "utf8"), original.manifest);
  assert.equal(await service.finalizeReviewedWebsiteCommit(review, commit), false);
  assert.deepEqual(await readFile(join(localCatalog, original.filename)), original.payload);
  git(root, "push", `--force-with-lease=${review.ref}:${review.parent}`, review.remote, `${commit}:${review.ref}`);
  const catalogWriter = await mkdtemp(join(testRoot, "publication-catalog-writer-"));
  t.after(() => rm(catalogWriter, { recursive: true, force: true }));
  git(catalogWriter, "clone", "--quiet", "--branch", "check", remote, ".");
  git(catalogWriter, "config", "user.email", "publication-fixture@example.invalid");
  git(catalogWriter, "config", "user.name", "Publication fixture");
  await writeFixtureCatalog(catalogWriter, "2026-11-21T10:00:00.000Z", "Fortgeschriebener Testkauz");
  git(catalogWriter, "add", "-A", "--", "mobile/catalog");
  git(catalogWriter, "commit", "--quiet", "-m", "Catalog after accepted website transfer");
  const laterCatalog = git(catalogWriter, "rev-parse", "HEAD");
  git(catalogWriter, "push", "--quiet", "origin", "HEAD:refs/heads/check");
  const restarted = createProjectPublicationService({ repoRoot: root });
  assert.equal(await restarted.resumeReviewedWebsiteCommit(review, commit), "confirmed");
  assert.equal(await restarted.resumeReviewedWebsiteCommit(review, commit), "confirmed");
  assert.equal(git(remote, "rev-parse", review.ref), laterCatalog, "resuming must never push over the later catalog");
  assert.equal(git(root, "rev-parse", "HEAD"), commit);
  assert.equal(git(root, "status", "--porcelain"), `M ${foreign}`);
  assert.equal(await readFile(join(localCatalog, "manifest.json"), "utf8"), published.manifest);
  assert.deepEqual(await readFile(join(localCatalog, published.filename)), published.payload);
  await assert.rejects(readFile(join(localCatalog, original.filename)), { code: "ENOENT" });
  await writeFile(join(catalogWriter, foreign), "return { changed_remotely = true }\n");
  git(catalogWriter, "add", "--", foreign);
  git(catalogWriter, "commit", "--quiet", "-m", "Unrelated change after catalog");
  git(catalogWriter, "push", "--quiet", "origin", "HEAD:refs/heads/check");
  await assert.rejects(restarted.resumeReviewedWebsiteCommit(review, commit), /nur geprüfte App-Katalog-Commits/);
  assert.equal(git(root, "rev-parse", "HEAD"), commit);
  assert.equal(git(root, "status", "--porcelain"), `M ${foreign}`);
});

test("Wiederaufnahme bindet den lokalen Branch, den Remote und den vorbereiteten Commit", async (t) => {
  const root = await fixture(t);
  const remote = await mkdtemp(join(testRoot, "publication-bound-remote-"));
  const other = await mkdtemp(join(testRoot, "publication-other-remote-"));
  t.after(() => rm(remote, { recursive: true, force: true }));
  t.after(() => rm(other, { recursive: true, force: true }));
  git(remote, "init", "--bare", "--quiet");
  git(other, "init", "--bare", "--quiet");
  git(root, "remote", "add", "fixture", remote);
  git(root, "push", "--quiet", "-u", "fixture", "HEAD:refs/heads/check");
  await writeFile(join(root, "species-assets-overrides.json"), "Geprüfte FN-Daten\n");
  const service = createProjectPublicationService({ repoRoot: root });
  const review = await service.sharedWebsiteReleaseState();
  const { commit } = await service.prepareReviewedWebsiteCommit(review);
  const before = git(root, "status", "--porcelain");
  await assert.rejects(service.resumeReviewedWebsiteCommit({ ...review, parent: commit }, review.parent), /geprüften Git-Ausgangspunkt/);
  git(root, "switch", "-c", "another-branch");
  git(root, "branch", "--set-upstream-to=fixture/check");
  await assert.rejects(service.resumeReviewedWebsiteCommit(review, commit), /Git-Branch oder das Git-Ziel/);
  git(root, "switch", review.branchRef.slice("refs/heads/".length));
  git(root, "push", "--quiet", other, `${commit}:refs/heads/check`);
  git(root, "remote", "set-url", "fixture", other);
  await assert.rejects(service.resumeReviewedWebsiteCommit(review, commit), /Git-Branch oder das Git-Ziel/);
  assert.equal(git(root, "rev-parse", "HEAD"), review.checkoutParent);
  assert.equal(git(root, "status", "--porcelain"), before);
  assert.equal(git(remote, "rev-parse", review.ref), review.parent);
});

test("Eine sonstige oder ungültige Remote-Änderung lässt sich nicht als Katalogfortschreibung übernehmen", async (t) => {
  const root = await fixture(t);
  const remote = await mkdtemp(join(testRoot, "publication-diverged-remote-"));
  t.after(() => rm(remote, { recursive: true, force: true }));
  git(remote, "init", "--bare", "--quiet");
  const branch = git(root, "branch", "--show-current");
  git(root, "remote", "add", "fixture", remote);
  git(root, "push", "--quiet", "-u", "fixture", "HEAD:refs/heads/check");
  git(root, "switch", "-c", "remote-update");
  const invalid = await writeFixtureCatalog(root, "2026-11-20T10:00:00.000Z", "Ungültiger Testkauz");
  await writeFile(join(root, "mobile", "catalog", invalid.filename), "{\"unverified\":true}\n");
  git(root, "add", "--", "mobile/catalog");
  git(root, "commit", "--quiet", "-m", "Invalid catalog snapshot");
  git(root, "push", "--quiet", "fixture", "HEAD:refs/heads/check");
  git(root, "switch", branch);

  const service = createProjectPublicationService({ repoRoot: root });
  await assert.rejects(service.sharedWebsiteReleaseState(), /nur geprüfte App-Katalog-Commits/);
  git(root, "switch", "remote-update");
  await writeFile(join(root, "lightroom-plugin", "unrelated.lua"), "return { remote = true }\n");
  git(root, "add", "--", "lightroom-plugin/unrelated.lua");
  git(root, "commit", "--quiet", "-m", "Unrelated update");
  git(root, "push", "--quiet", "fixture", "HEAD:refs/heads/check");
  git(root, "switch", branch);
  await assert.rejects(service.sharedWebsiteReleaseState(), /nur geprüfte App-Katalog-Commits/);
});

test("Artadressen werden erst mit derselben veröffentlichten Pages- und App-Auswertung übertragen", async (t) => {
  const root = await fixture(t);
  await mkdir(join(root, "mobile", "tool"), { recursive: true });
  const pages = "scripts/pages-artifact-policy.mjs", app = "mobile/tool/stage-public-catalog.mjs", listing = "species-public-aliases.json";
  await writeFile(join(root, pages), "export const format = 1;\n");
  await writeFile(join(root, app), "export const format = 1;\n");
  await writeFile(join(root, listing), '{"version":1,"species":{}}\n');
  const service = createProjectPublicationService({ repoRoot: root });
  assert.deepEqual((await service.readPendingProjectChanges()).files.map(file => file.path), [listing]);
  assert.deepEqual(checkProjectPublicationSources(root).files, [app, pages]);
  git(root, "add", pages, app);
  git(root, "commit", "--quiet", "-m", "Publish fixture support");
  assert.equal(checkProjectPublicationSources(root).ok, true);
});

test("Unveröffentlichter neuer Status stoppt vor Statusschreiben und lässt Originaldateien und Index erhalten", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "scripts", "project-status.mjs"), 'import { writeFileSync } from "node:fs";\nwriteFileSync("docs/project-status.md", "new format");\n');
  const before = git(root, "status", "--porcelain");
  const service = createProjectPublicationService({ repoRoot: root });
  await assert.rejects(service.synchronizeProjectStatusForPublication(), /unveröffentlichten Code: scripts\/project-status\.mjs/);
  assert.equal(await readFile(join(root, "docs", "project-status.md"), "utf8"), "Original status\n");
  assert.equal(git(root, "status", "--porcelain"), before);
  assert.equal(git(root, "diff", "--cached", "--name-only"), "");
});

test("Rekursive Modellabhängigkeit blockiert auch bei unverändertem Generator; neue Prüfung nach Codecommit erlaubt Wiederholung", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "species-explorer", "status-fields.mjs"), 'export const status = "new map care format";\n');
  const failed = checkProjectPublicationSources(root);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.files, ["species-explorer/status-fields.mjs"]);
  git(root, "add", "species-explorer/status-fields.mjs");
  assert.equal(checkProjectPublicationSources(root).ok, false);
  git(root, "commit", "--quiet", "-m", "Publish updated generator dependency");
  assert.equal(checkProjectPublicationSources(root).ok, true);
});

test("Neue unversionierte Kartenabhängigkeit und neues Schema werden ausdrücklich erkannt", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "species-explorer", "status-model.mjs"), 'import { status } from "../scripts/map-provenance.mjs";\nexport { status };\n');
  await writeFile(join(root, "scripts", "map-provenance.mjs"), 'export const status = "browser import";\n');
  await writeFile(join(root, "scripts", "data-schema.mjs"), "export function validate() { return true; }\n");
  const result = checkProjectPublicationSources(root);
  assert.equal(result.ok, false);
  assert.deepEqual(result.files, ["scripts/data-schema.mjs", "scripts/map-provenance.mjs", "species-explorer/status-model.mjs"]);
});

test("Fehlende Abhängigkeit oder nicht lesbarer Git-Stand erlauben keine Datenveröffentlichung", async (t) => {
  const root = await fixture(t);
  await unlink(join(root, "species-explorer", "status-fields.mjs"));
  assert.equal(checkProjectPublicationSources(root).ok, false);
  assert.match(checkProjectPublicationSources(root).message, /Veröffentlichungsgrundlage konnte nicht geprüft werden/);
  await writeFile(join(root, "species-explorer", "status-fields.mjs"), 'export const status = "old format";\n');
  const isolated = join(root, "without-git");
  await mkdir(isolated);
  const result = checkProjectPublicationSources(isolated, { entryPoints: [] });
  assert.equal(result.ok, false);
});
