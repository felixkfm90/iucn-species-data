import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertTestTempPath } from "../scripts/test-temp.mjs";

const publicRemote = "https://github.com/felixkfm90/iucn-species-data.git";
const catalogDirectory = "mobile/catalog";
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function gitEnvironment(git) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^GIT_|^PATH$/i.test(name)));
  return {
    ...env,
    PATH: path.dirname(git) + path.delimiter + (process.env.PATH || ""),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "file",
  };
}

function run(command, args, { cwd, env, input }) {
  const result = spawnSync(command, args, {
    cwd, env, input, windowsHide: true, timeout: 45_000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr.toString("utf8"));
  return result.stdout;
}

function ownPath(root, filename) {
  const target = assertTestTempPath(filename);
  const relative = path.relative(root, target);
  assert.ok(relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
  return target;
}

export async function verifyInstalledPublicationBaseline({ installedRepo, git }) {
  const repo = assertTestTempPath(installedRepo), command = assertTestTempPath(git);
  const env = gitEnvironment(command);
  const rawGit = (...args) => run(command, args, { cwd: repo, env });
  const textGit = (...args) => rawGit(...args).toString("utf8").trim();
  const head = textGit("rev-parse", "HEAD");
  assert.match(head, oid);
  assert.equal(textGit("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(textGit("config", "--local", "--get", "branch.main.remote"), "origin");
  assert.equal(textGit("config", "--local", "--get", "branch.main.merge"), "refs/heads/main");
  assert.equal(textGit("remote", "get-url", "origin"), publicRemote);
  assert.equal(textGit("remote", "get-url", "--push", "--all", "origin"), publicRemote);
  assert.equal(textGit("diff", "--cached", "--name-only"), "");
  const configuredKeys = rawGit("config", "--local", "--name-only", "--null", "--list")
    .toString("utf8").split("\0").filter(Boolean);
  const ownKeys = new Set([
    "core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates",
    "core.symlinks", "core.ignorecase", "core.precomposeunicode", "extensions.objectformat",
    "remote.origin.url", "remote.origin.fetch", "branch.main.remote", "branch.main.merge",
  ]);
  assert.ok(configuredKeys.every(key => ownKeys.has(key)),
    "Installed Git config has settings beyond the generated branch and repository defaults.");

  const directory = ownPath(repo, path.join(repo, catalogDirectory));
  const manifestBytes = await fs.readFile(ownPath(repo, path.join(directory, "manifest.json")));
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  assert.match(manifest.catalogSha256, /^[a-f0-9]{64}$/u);
  const payloadName = manifest.catalogSha256 + ".json";
  const names = ["manifest.json", payloadName].sort();
  assert.deepEqual((await fs.readdir(directory)).sort(), names);
  const paths = names.map(name => catalogDirectory + "/" + name).sort();
  assert.deepEqual(rawGit("ls-tree", "-r", "-z", "--name-only", head, "--", catalogDirectory)
    .toString("utf8").split("\0").filter(Boolean).sort(), paths);
  const payload = await fs.readFile(ownPath(repo, path.join(directory, payloadName)));
  assert.equal(manifest.catalogSha256, sha256(payload));
  assert.equal(manifest.catalogBytes, payload.length);
  assert.deepEqual(rawGit("cat-file", "blob", head + ":" + catalogDirectory + "/manifest.json"), manifestBytes);
  assert.deepEqual(rawGit("cat-file", "blob", head + ":" + catalogDirectory + "/" + payloadName), payload);
  const { decodePublicAppCatalogManifest, decodePublicAppCatalogPayload } = await import(pathToFileURL(
    ownPath(repo, path.join(repo, "species-explorer/species-content/public-app-catalog.mjs"))).href);
  const catalog = decodePublicAppCatalogPayload(payload, decodePublicAppCatalogManifest(manifestBytes));
  return { head, catalogSha256: manifest.catalogSha256, speciesCount: catalog.species.length,
    catalogFiles: 2, stockGitConfig: true, catalogMatchesHead: true };
}

// Invoked by the installed Node with imported code from the installed workspace.
async function exerciseInstalledPublication() {
  const assert = (await import("node:assert/strict")).default;
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { spawnSync } = await import("node:child_process");
  const { installedRepo, work, git, fixtureRemote, head, catalogSha256, nextCatalogSha256, resumeCommit } = JSON.parse(process.argv[1]);
  const load = filename => import(pathToFileURL(path.join(installedRepo, filename)).href);
  const { listPublicCatalogFiles } = await load("scripts/pages-artifact-policy.mjs");
  const { createProjectPublicationService } = await load("species-explorer/project-publication.mjs");
  const { createWebsiteReleaseBindings } = await load("species-explorer/species-content/website-release-bindings.mjs");
  const service = createProjectPublicationService({ repoRoot: work });
  const ledger = createWebsiteReleaseBindings({ repoRoot: work, storageRoot: path.join(path.dirname(work), "publication-receipt") });
  const localGit = (...args) => {
    const result = spawnSync(git, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 30_000 });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    return result.stdout.trim();
  };
  assert.equal(process.env.GIT_ALLOW_PROTOCOL, "file");
  assert.equal(localGit("remote", "get-url", "--push", "--all", "origin"), fixtureRemote);
  const edited = "species-assets-overrides.json";
  const managedFilePath = path.join(work, edited);
  const unrelated = "installer-probe-unrelated.txt";
  const preserved = "Unrelated local fixture text.\n";

  if (resumeCommit) {
    const saved = await ledger.readPublication();
    assert.equal(saved?.commit, resumeCommit);
    assert.equal(localGit("rev-parse", "HEAD"), head);
    const targetBefore = localGit("ls-remote", "--exit-code", "--refs", "origin", saved.state.ref);
    assert.equal(targetBefore, resumeCommit + "\t" + saved.state.ref);
    const localEdit = await fs.readFile(managedFilePath);
    assert.equal(await service.resumeReviewedWebsiteCommit(saved.state, saved.commit), "confirmed");
    await ledger.finishPublication(saved.fingerprint, saved.commit, { published: true });
    assert.equal(await ledger.readPublication(), null);
    assert.deepEqual((await ledger.read()).bindings, []);
    assert.equal(localGit("rev-parse", "HEAD"), resumeCommit);
    assert.equal(localGit("ls-remote", "--exit-code", "--refs", "origin", saved.state.ref), targetBefore);
    assert.equal(localGit("status", "--porcelain"), "M " + edited + "\n?? " + unrelated);
    assert.deepEqual(await fs.readFile(managedFilePath), localEdit);
    assert.equal(await fs.readFile(path.join(work, unrelated), "utf8"), preserved);
    assert.deepEqual(await listPublicCatalogFiles(work),
      ["mobile/catalog/manifest.json", "mobile/catalog/" + nextCatalogSha256 + ".json"]);
    console.log(JSON.stringify({ alignedAfterConfirmedLocalPush: true, recoveredAfterProcessRestart: true,
      publicationJournalCleared: true, preservedManagedLocalEdit: true, preservedUnrelatedEdit: true }));
    return;
  }

  assert.deepEqual(await listPublicCatalogFiles(installedRepo),
    ["mobile/catalog/manifest.json", "mobile/catalog/" + catalogSha256 + ".json"]);
  const { checkProjectPublicationSources } = await load("species-explorer/project-publication-check.mjs");
  const sources = checkProjectPublicationSources(installedRepo, { entryPoints: [
    "scripts/project-status.mjs", "scripts/validate-data-schema.mjs",
    "scripts/pages-artifact-policy.mjs", "mobile/tool/stage-public-catalog.mjs",
  ] });
  assert.ok(sources.ok ? sources.files.length === 0
    : sources.files.length > 0 && sources.message.includes("unveröffentlichten Code"), sources.message);

  const manifestPath = path.join(work, "mobile/catalog/manifest.json");
  const previous = await fs.readFile(manifestPath);
  // The update must reject any local drift before preparing the actual fixture commit.
  await fs.appendFile(manifestPath, "\n");
  await assert.rejects(service.sharedWebsiteReleaseState(), /geprüfte App-Katalog-Commits/);
  await fs.writeFile(manifestPath, previous);
  const original = await fs.readFile(managedFilePath);
  const changed = Buffer.concat([original, Buffer.from("\n")]);
  const binding = { speciesId: "turdusmerula", revision: "installer-probe-1",
    sourceDataHash: "7".repeat(64), projectBinding: "8".repeat(64) };
  const intent = await ledger.begin({ binding, originals: new Map([[edited, original]]), changed: [[edited, changed]] });
  await fs.writeFile(managedFilePath, changed);
  await ledger.complete(intent);
  await fs.writeFile(path.join(work, unrelated), preserved, { flag: "wx" });
  const review = await service.sharedWebsiteReleaseState();
  assert.equal(review.checkoutParent, head);
  assert.notEqual(review.parent, head);
  assert.equal(review.remote, "origin");
  assert.equal(review.ref, "refs/heads/main");
  assert.deepEqual(review.files.map(file => file.path), [edited]);
  const { tree, commit } = await service.prepareReviewedWebsiteCommit(review);
  assert.equal(await service.verifiedWebsiteCommit(review, tree, commit), commit);
  assert.equal(localGit("diff", "--name-only", review.parent, commit), edited);
  assert.equal(await service.finalizeReviewedWebsiteCommit(review, commit), false);
  assert.deepEqual(await fs.readFile(manifestPath), previous);
  const { fingerprint } = await ledger.read();
  await ledger.recordPublication(fingerprint, review, commit);
  assert.equal(await service.resumeReviewedWebsiteCommit(review, commit), "not-published");
  await ledger.finishPublication(fingerprint, commit, { published: false });
  assert.deepEqual((await ledger.read()).bindings, [binding]);
  await ledger.recordPublication(fingerprint, review, commit);
  localGit("push", "--quiet", "--force-with-lease=" + review.ref + ":" + review.parent,
    fixtureRemote, commit + ":" + review.ref);
  assert.equal(localGit("rev-parse", "HEAD"), head);
  await fs.appendFile(managedFilePath, "\n");
  console.log(JSON.stringify({ publicationGraphComplete: true, unpublishedSourceFiles: sources.files.length,
    preparedReviewedCommit: true, stoppedBeforeUnconfirmedPush: true, commit }));
}

export async function probeInstalledPublication({ installedRepo, fixtureRoot, git, node }) {
  const root = assertTestTempPath(fixtureRoot);
  const repo = ownPath(root, installedRepo), gitExe = ownPath(root, git), nodeExe = ownPath(root, node);
  const baseline = await verifyInstalledPublicationBaseline({ installedRepo: repo, git: gitExe });
  const { head, catalogSha256 } = baseline;
  const env = gitEnvironment(gitExe);
  const fixture = await fs.mkdtemp(path.join(root, "pub-"));
  const work = path.join(fixture, "work"), remote = path.join(fixture, "remote.git");
  const fixtureRemote = pathToFileURL(remote).href;
  const rawGit = (cwd, args, input) => run(gitExe, args, { cwd, env, input });
  const gitText = (cwd, ...args) => rawGit(cwd, args).toString("utf8").trim();
  try {
    await fs.mkdir(work);
    await fs.mkdir(remote);
    gitText(work, "init", "--quiet", "--template=", "--initial-branch=main");
    gitText(remote, "init", "--bare", "--quiet", "--template=", "--initial-branch=main");
    const originals = ownPath(repo, path.join(repo, ".git/objects")).split(path.sep).join("/");
    for (const gitRoot of [path.join(work, ".git"), remote]) {
      await fs.writeFile(path.join(gitRoot, "objects/info/alternates"), originals + "\n", { flag: "wx" });
      await fs.writeFile(path.join(gitRoot, "shallow"), head + "\n", { flag: "wx" });
    }
    for (const directory of [work, remote]) gitText(directory, "update-ref", "refs/heads/main", head);
    gitText(work, "remote", "add", "origin", fixtureRemote);
    gitText(work, "config", "--local", "branch.main.remote", "origin");
    gitText(work, "config", "--local", "branch.main.merge", "refs/heads/main");
    gitText(work, "config", "--local", "user.name", "Installer fixture");
    gitText(work, "config", "--local", "user.email", "installer-fixture@example.invalid");
    gitText(work, "read-tree", "HEAD");
    const materialized = [".gitattributes", "species-assets-overrides.json", "docs/project-status.md",
      catalogDirectory + "/manifest.json", catalogDirectory + "/" + catalogSha256 + ".json"];
    const omit = rawGit(work, ["ls-files", "-z"]).toString("utf8").split("\0")
      .filter(filename => filename && !materialized.includes(filename));
    rawGit(work, ["update-index", "--skip-worktree", "-z", "--stdin"], omit.join("\0") + "\0");
    gitText(work, "checkout-index", "--", ...materialized);
    assert.equal(gitText(work, "status", "--porcelain"), "");

    gitText(work, "switch", "--quiet", "-c", "catalog-update");
    const directory = path.join(work, catalogDirectory);
    const oldPayloadPath = path.join(directory, catalogSha256 + ".json");
    const previous = JSON.parse(await fs.readFile(oldPayloadPath, "utf8"));
    const generatedAt = new Date(Date.parse(previous.generatedAt) + 1000).toISOString();
    const payload = Buffer.from(JSON.stringify({ ...previous, generatedAt }) + "\n");
    const nextCatalogSha256 = sha256(payload);
    const manifestPath = path.join(directory, "manifest.json");
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    await fs.writeFile(path.join(directory, nextCatalogSha256 + ".json"), payload, { flag: "wx" });
    await fs.writeFile(manifestPath, JSON.stringify({
      ...manifest, generatedAt, catalogSha256: nextCatalogSha256, catalogBytes: payload.length,
    }) + "\n");
    await fs.unlink(oldPayloadPath);
    gitText(work, "add", "-A", "--", catalogDirectory);
    gitText(work, "commit", "--quiet", "-m", "Advance the isolated catalog");
    gitText(work, "push", "--quiet", fixtureRemote, "HEAD:refs/heads/main");
    gitText(work, "switch", "--quiet", "main");

    const worker = "(" + exerciseInstalledPublication.toString() + ")()";
    const input = { installedRepo: repo, work, git: gitExe, fixtureRemote, head, catalogSha256, nextCatalogSha256 };
    const args = ["--no-warnings", "--input-type=module", "-e", worker];
    const stageResult = run(nodeExe, [...args, JSON.stringify(input)], { cwd: repo, env });
    const { commit, ...checked } = JSON.parse(stageResult.toString("utf8"));
    assert.match(commit, oid);
    const resumeTrace = ownPath(root, path.join(fixture, "resume-git.trace"));
    const resumeEnv = { ...env, GIT_TRACE: resumeTrace.split(path.sep).join("/") };
    const result = run(nodeExe, [...args, JSON.stringify({ ...input, resumeCommit: commit })], { cwd: repo, env: resumeEnv });
    const trace = await fs.readFile(resumeTrace, "utf8");
    assert.match(trace, /built-in: git ls-remote/u);
    assert.doesNotMatch(trace, /built-in: git push|git-receive-pack/u);
    return { ...baseline, ...checked, ...JSON.parse(result.toString("utf8")), noRepeatPush: true };
  } finally {
    const owned = ownPath(root, fixture);
    assert.equal(path.dirname(owned), root);
    await fs.rm(owned, { recursive: true, force: true });
  }
}
