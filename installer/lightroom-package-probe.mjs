import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { assertTestTempPath } from "../scripts/test-temp.mjs";
import { buildTaxonomyMasterCandidate } from "../species-explorer/taxonomy-master-candidate.mjs";
import { openTaxonomyMasterStore } from "../species-explorer/taxonomy-master-store.mjs";
import { publishTaxonomyPair } from "../species-explorer/taxonomy-publication.mjs";
import { readTaxonomyPublication } from "../species-explorer/taxonomy-publication-storage.mjs";

export async function probeInstalledLightroomPair({ root, workspace, node, run, refreshInstalledPair = false }) {
  const fixture = await fs.mkdtemp(path.join(assertTestTempPath(root), "lr ö-"));
  const source = path.join(fixture, "source"), target = path.join(fixture, "target");
  const taxonomyRoot = path.join(source, "taxonomy"), searchRoot = path.join(source, "lightroom");
  const now = () => new Date("2026-11-15T12:00:00Z");
  const scientificName = "Calidris alpina", germanName = "Installer-Test-Strandläufer";
  const taxon = { scientificName, rank: "species", kingdom: "Animalia" };
  async function publishFixture(clock, corrections) {
    await buildTaxonomyMasterCandidate({ taxonomyRoot, now: clock,
      colRelease: { releaseId: "col-fixture", providerVersion: "installer-fixture", recordCount: 1,
        importedAt: now().toISOString(), sourceUrl: "https://fixture.invalid/catalogue" },
      colRecords: [{ ...taxon, providerRecordId: "col-calidris-alpina",
        hierarchy: { kingdom: "Animalia", phylum: "Chordata", class: "Aves", order: "Charadriiformes",
          family: "Scolopacidae", genus: "Calidris", species: scientificName } }],
      projectTaxa: [{ ...taxon, projectTaxonKey: "calidrisalpina", projectSlug: "calidrisalpina",
        germanName: "Alpenstrandläufer", englishName: "Dunlin" }],
    });
    await publishTaxonomyPair({ taxonomyRoot, searchRoot, confirmed: true, now: clock, corrections });
  }
  await publishFixture(now, [{ scientificName, germanName }]);
  const master = await openTaxonomyMasterStore({ taxonomyRoot });
  let masterTaxonId;
  try {
    const original = master.findTaxonByScientificName(scientificName, { rank: taxon.rank, kingdom: taxon.kingdom });
    assert.equal(original.currentGermanName || original.germanName, germanName);
    masterTaxonId = original.masterTaxonId;
    assert.match(masterTaxonId, /^mtx_[a-f0-9]{32}$/);
  } finally { master.close(); }

  const options = dataRoot => ({ cwd: workspace,
    env: { ...process.env, PATH: "", FN_EXPLORER_DATA_ROOT: dataRoot, FN_LIGHTROOM_SEARCH_ROOT: "", IUCN_TAXONOMY_DIR: "" } });
  const transfer = path.join(workspace, "scripts", "taxonomy-pair-transfer.mjs");
  const packageArgument = `--package-root=${path.join(fixture, "portable")}`;
  const runTransfer = async (dataRoot, ...args) => JSON.parse(await run(node, ["--no-warnings", transfer, ...args], options(dataRoot)));
  const exported = await runTransfer(source, "export", packageArgument);
  assert.equal(exported.status, "exported");
  const imported = await runTransfer(target, "import", packageArgument, "--confirm-fresh-device");
  assert.deepEqual(imported, { ...exported, status: "imported" });

  const helper = path.join(workspace, "species-explorer", "lightroom-search-helper.mjs");
  async function request(phase, command, fields = {}) {
    const requestId = `${phase}-${command}`;
    const requestPath = path.join(fixture, `${requestId}-request.json`);
    const responsePath = path.join(fixture, `${requestId}-response.json`);
    await fs.writeFile(requestPath, JSON.stringify({ command, requestId, ...fields }), { flag: "wx" });
    await run(node, ["--no-warnings", helper, `--request=${requestPath}`, `--response=${responsePath}`], options(target));
    const response = JSON.parse(await fs.readFile(responsePath, "utf8"));
    assert.equal(response.ok, true, response.error?.message);
    assert.equal(response.requestId, requestId);
    return response.result;
  }
  async function checkSearch(phase, pair, expectedName) {
    const status = await request(phase, "status");
    assert.equal(status.available, true);
    assert.equal(status.masterVersion, pair.masterVersion);
    assert.equal(status.packageId, pair.packageId);
    const [result] = await request(phase, "search", { query: expectedName, kingdom: taxon.kingdom });
    assert.equal(result.masterTaxonId, masterTaxonId);
    assert.equal(result.acceptedScientificName, scientificName);
    assert.equal(result.germanName, expectedName);
  }
  await checkSearch("initial", imported, germanName);
  const evidence = { publicationId: imported.publicationId, masterVersion: imported.masterVersion,
    packageId: imported.packageId, masterTaxonId, scientificName, germanName };
  if (!refreshInstalledPair) return evidence;

  const relativeWorkspace = path.relative(assertTestTempPath(root), assertTestTempPath(workspace));
  assert.ok(relativeWorkspace && relativeWorkspace !== ".." && !relativeWorkspace.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relativeWorkspace), "Der Folgeimport darf nur die isolierte Testinstallation verwenden.");
  const editable = assertTestTempPath(path.join(workspace, "taxonomy-reference-corrections.json"));
  const editableStat = await fs.lstat(editable);
  assert.ok(editableStat.isFile() && editableStat.nlink === 1, "Die mitgelieferte Namenskorrektur muss eine eigene reguläre Datei sein.");
  const installedSeed = await fs.readFile(editable);
  const newName = "Installer-Folgepaket-Strandläufer", corrections = [{ scientificName, germanName: newName }];
  await publishFixture(() => new Date("2026-11-16T12:00:00Z"), corrections);
  const nextArgument = `--package-root=${path.join(fixture, "portable-next")}`;
  const next = await runTransfer(source, "export", nextArgument);
  assert.notEqual(next.masterVersion, imported.masterVersion);
  assert.notEqual(next.packageId, imported.packageId);
  const editableFixture = `${JSON.stringify({ schemaVersion: 1, entries: corrections })}\n`;
  let refreshed;
  try {
    await fs.writeFile(editable, editableFixture);
    const review = await runTransfer(target, "compare", nextArgument);
    assert.equal(review.update.state, "reviewable");
    assert.equal(review.update.kind, "pair");
    refreshed = await runTransfer(target, "refresh", nextArgument, `--review=${review.update.review}`);
    assert.deepEqual(refreshed, { ...next, status: "refreshed" });
    const pointer = readTaxonomyPublication(path.join(target, "taxonomy"));
    assert.equal(pointer.active.id, refreshed.publicationId);
    assert.equal(pointer.previous.id, imported.publicationId);
    assert.equal(await fs.readFile(editable, "utf8"), editableFixture);
    await checkSearch("follow-up", refreshed, newName);
  } finally {
    await fs.writeFile(editable, installedSeed);
  }
  assert.deepEqual(await fs.readFile(editable), installedSeed);
  return { ...evidence, followUp: refreshed, followUpGermanName: newName, activeMasterTaxonId: masterTaxonId,
    previousPublicationId: imported.publicationId, installedSeedRestored: true };
}
