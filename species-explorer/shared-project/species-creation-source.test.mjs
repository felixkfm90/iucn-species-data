import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { fixture } from "./test-fixtures.mjs";
import { createSpeciesCreateOperations } from "../species-create.mjs";

const values = { german: "Neuer Testkauz", english: "New test owl", scientificName: "Strix nova", size: "30 cm", weight: "300 g", lifeExpectancy: "10 Jahre" };
const hashText = text => createHash("sha256").update(text).digest("hex");
async function scoped(fn) {
  const f = fixture(), filename = path.join(f.root, "species_list.json"), model = { species: [] };
  try {
    await fs.writeFile(filename, "[]\n", { flag: "wx" });
    const make = options => createSpeciesCreateOperations({ repoRoot: f.root, speciesListPath: filename, getModel: () => model, hashText,
      previewTokens: new Map(), cleanupPreviewTokens: () => { throw new Error("Shared preparation must not clean unrelated local previews."); }, ...options });
    await fn({ f, filename, model, make });
  } finally { f.cleanup(); }
}

test("shared preparation uses the normal input and name resolver without writes or invented media and taxonomy", () => scoped(async ({ f, filename, make }) => {
  const before = await fs.readFile(filename), operations = make();
  const prepared = await operations.prepareSharedNewSpecies({ values });
  assert.equal(prepared.derived.slug, "strixnova"); assert.equal(prepared.derived.safeName, "Neuer Testkauz");
  assert.equal(prepared.entry.genus, "Strix"); assert.equal(prepared.entry.species, "nova");
  assert.match(prepared.sourceHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(await fs.readFile(filename), before);
  assert.deepEqual((await fs.readdir(f.root)).sort(), ["species_list.json"]);
  assert.equal(prepared.entry.taxonomyReference, undefined);
  assert.deepEqual(await operations.prepareSharedNewSpecies({ values }), prepared);
}));

test("the shared preparation binding tracks the selected taxonomy and the submitted species data", () => scoped(async ({ make }) => {
  let generation = 1;
  const reference = "mtx_" + "a".repeat(32), payload = { values, masterTaxonId: reference, taxonomyReference: reference };
  const operations = make({ assertTaxonomyAssignable: async id => ({ id, assignmentBinding: { reference: id, providerRecords: [{ generation }] } }) });
  const first = await operations.prepareSharedNewSpecies(payload);
  assert.equal(first.entry.masterTaxonId, reference); assert.equal(first.entry.taxonomyReference, reference);
  assert.deepEqual(first.entry.taxonomyBinding, { reference, providerRecords: [{ generation: 1 }] });
  generation++;
  assert.notEqual((await operations.prepareSharedNewSpecies(payload)).sourceHash, first.sourceHash);
  generation--;
  assert.deepEqual(await operations.prepareSharedNewSpecies(payload), first);
  const changed = { ...payload, values: { ...values, weight: "301 g" } };
  assert.notEqual((await operations.prepareSharedNewSpecies(changed)).sourceHash, first.sourceHash);
  await assert.rejects(make().prepareSharedNewSpecies(payload), /Taxonomie kann gerade nicht geprüft werden/);
}));

test("shared preparation is independent of the legacy catalog, cached model and asset directory", () => scoped(async ({ f, filename, model, make }) => {
  const operations = make();
  const baseline = await operations.prepareSharedNewSpecies({ values });
  const localSpecies = { genus: "Strix", species: "nova", german: "Andere Benennung" };
  const catalog = JSON.stringify([localSpecies]);
  await fs.writeFile(filename, catalog);
  model.species.push({ id: "strixnova", slug: "strixnova", scientificName: "Strix nova", safeName: "Neuer Testkauz" });
  await fs.mkdir(path.join(f.root, "species-assets", "Neuer Testkauz"), { recursive: true });
  const sentinel = path.join(f.root, "species-assets", "Neuer Testkauz", "portrait.webp");
  await fs.writeFile(sentinel, "Existing protected file");
  assert.deepEqual(await operations.prepareSharedNewSpecies({ values }), baseline);
  assert.equal(await fs.readFile(sentinel, "utf8"), "Existing protected file");
  assert.equal(await fs.readFile(filename, "utf8"), catalog);
  await fs.unlink(filename);
  assert.deepEqual(await operations.prepareSharedNewSpecies({ values }), baseline);
}));
