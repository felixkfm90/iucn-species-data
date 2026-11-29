import { tmpdir } from "../scripts/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { importTaxonomyPrototype } from "./taxonomy-import.mjs";
import { buildTaxonomyMasterCandidate } from "./taxonomy-master-candidate.mjs";
import { activateTaxonomyMasterCandidate } from "./taxonomy-master-lifecycle.mjs";
import { createTaxonomyReferenceService } from "./taxonomy-reference-service.mjs";

const FIXTURE_DIRECTORY = path.resolve(
  "scripts",
  "fixtures",
  "taxonomy",
  "col-xr-2026-07-17",
);

async function temporaryTaxonomyRoot(context, prefix) {
  const root = await fs.mkdtemp(path.join(tmpdir(), prefix));
  return {
    root,
    taxonomyRoot: path.join(root, "taxonomy"),
  };
}

function registerCleanup(context, service, root) {
  context.after(async () => {
    service.close();
    await fs.rm(root, { recursive: true, force: true });
  });
}

test("fehlende Referenzdaten blockieren die manuelle Artanlage nicht", async (context) => {
  const { root, taxonomyRoot } = await temporaryTaxonomyRoot(context, "taxonomy-reference-missing-");
  const service = createTaxonomyReferenceService({ taxonomyRoot });
  registerCleanup(context, service, root);

  assert.deepEqual(await service.status(), {
    available: false,
    reason: "not-installed",
    message: "Noch keine lokale Taxonomiereferenz installiert. Die Namen können weiterhin manuell eingegeben werden.",
    manualEntryAvailable: true,
  });
  await assert.rejects(
    service.kingdoms(),
    (error) => error.statusCode === 503 && /Noch keine/.test(error.message),
  );
});

test("der installierte Master liefert auswählbare Vorschläge und Details ohne separate CoL-Referenz", async (context) => {
  const { root, taxonomyRoot } = await temporaryTaxonomyRoot(context, "taxonomy-reference-master-only-");
  const service = createTaxonomyReferenceService({ taxonomyRoot, supplementService: {
    search: () => assert.fail("CoL-gebundene Ergänzungen dürfen ohne Referenz nicht durchsucht werden"),
    augmentTaxon: () => assert.fail("Masterdetails kommen aus der installierten Masterfassung"),
  } });
  registerCleanup(context, service, root);
  const species = "Carduelis carduelis";
  await buildTaxonomyMasterCandidate({ taxonomyRoot,
    colRelease: { releaseId: "col-fixture", providerVersion: "2026-fixture", recordCount: 1,
      importedAt: "2026-11-15T12:00:00Z", sourceUrl: "https://fixture.invalid/catalogue" },
    colRecords: [{ providerRecordId: "col-stieglitz", scientificName: species, rank: "species", kingdom: "Animalia",
      hierarchy: { kingdom: "Animalia", phylum: "Chordata", class: "Aves", order: "Passeriformes", family: "Fringillidae",
        genus: "Carduelis", species } }],
    projectTaxa: [{ projectTaxonKey: "cardueliscarduelis", projectSlug: "cardueliscarduelis", scientificName: species, rank: "species",
      kingdom: "Animalia", germanName: "Stieglitz", englishName: "European goldfinch" }] });
  await activateTaxonomyMasterCandidate(taxonomyRoot, { confirmed: true });

  const status = await service.status();
  assert.equal(status.available, true);
  assert.equal(status.master.available, true);
  assert.equal(status.releaseId, undefined, "der Master wird nicht als installierter CoL-Release ausgegeben");
  const kingdoms = await service.kingdoms();
  assert.equal(kingdoms.values[0].id, "Animalia");
  const masterStore = service.masterStore;
  const result = await service.search({ query: "Stieglitz", kingdomId: "Animalia", rank: "species" });
  assert.equal(result.masterAvailable, true);
  const reference = result.results[0].masterTaxonId;
  assert.match(reference, /^mtx_[a-f0-9]{32}$/);
  assert.equal(result.results[0].acceptedScientificName, species);
  assert.equal((await service.taxon(reference)).scientific_name, species);
  assert.deepEqual((await service.assertAssignable(reference)).assignmentBinding, { reference, providerRecords: [] });
  assert.equal(service.masterStore, masterStore, "fehlende CoL-Daten schließen den geöffneten Master nicht");
  await assert.rejects(service.assertAssignable("123"), { statusCode: 503 });
  await assert.rejects(service.assertAssignable("stx_" + "1".repeat(24)), { statusCode: 503 });
  await assert.rejects(service.assertAssignable("mtx_" + "1".repeat(32)), { statusCode: 409 });
  await assert.rejects(service.requireStore(), { statusCode: 503 });
});

test("CoL-Ergänzung dupliziert keinen Mastertreffer; alte Treffer öffnen dieselbe Namenswahl", async () => {
  const base = { taxonId: 123, acceptedScientificName: "Perdix perdix", rank: "species", kingdom: { id: "Animalia", scientificName: "Animalia" }, germanName: "Rebhuhn" };
  const master = { ...base, taxonId: "mtx_partridge", masterTaxonId: "mtx_partridge", germanName: "Feldhuhn", matchedTerm: "Rebhuhn" };
  const detail = { ...master, scientific_name: "Perdix perdix", kingdom: "Animalia", germanNames: [{ name: "Feldhuhn" }, { name: "Rebhuhn" }], hierarchy: [] };
  let duplicateIdentity = false;
  const service = createTaxonomyReferenceService({ taxonomyRoot: path.join(tmpdir(), "reference-merge-readonly"),
    readPointer: async () => ({ activeRelease: "col" }), readMasterManifest: async () => ({ candidateId: "master" }),
    readCorrectionPointer: async () => null,
    openStore: async () => ({ close() {}, status: () => ({ releaseId: "col" }), search: () => ({ results: [base] }), taxon: () => ({ ...base, scientific_name: "Perdix perdix" }) }),
    openMasterStore: async () => ({ close() {}, status: () => ({ candidateId: "master" }),
      search: () => ({ results: duplicateIdentity ? [master, { ...master, taxonId: "mtx_other", masterTaxonId: "mtx_other" }] : [master] }),
      findTaxonByScientificName: (name, options) => {
        assert.equal(name, "Perdix perdix"); assert.deepEqual(options, { rank: "species", kingdom: "Animalia" });
        return duplicateIdentity ? null : master;
      }, taxon: () => detail,
    }),
    supplementService: { search: async () => [{ ...base, germanName: "Feldhuhn", supplementScore: -20 }], augmentTaxon: async (value) => value },
  });
  try {
    const result = await service.search({ query: "Rebhuhn", kingdomId: "Animalia", rank: "species" });
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].masterTaxonId, master.masterTaxonId);
    const fromOld = await service.taxon("123");
    const fromMaster = await service.taxon(master.masterTaxonId);
    assert.deepEqual(fromOld, fromMaster);
    assert.equal(fromOld.releaseId, "master");
    assert.equal(fromOld.germanNames.length, 2);
    duplicateIdentity = true;
    const ambiguous = await service.search({ query: "Rebhuhn", kingdomId: "Animalia", rank: "species" });
    assert.equal(ambiguous.results.filter((row) => row.masterTaxonId).length, 2);
    assert.equal((await service.taxon("123")).masterTaxonId, undefined);
  } finally { service.close(); }
});

test("aktive Referenz liefert Reichsauswahl, Drei-Feld-Suche und Taxondetails", async (context) => {
  const { root, taxonomyRoot } = await temporaryTaxonomyRoot(context, "taxonomy-reference-ready-");
  await importTaxonomyPrototype({
    fixtureDirectory: FIXTURE_DIRECTORY,
    taxonomyRoot,
  });
  const service = createTaxonomyReferenceService({ taxonomyRoot });
  registerCleanup(context, service, root);

  const status = await service.status();
  assert.equal(status.available, true);
  assert.equal(status.releaseId, "col-xr-2026-07-17");
  assert.equal(status.manualEntryAvailable, true);

  const kingdoms = await service.kingdoms();
  assert.equal(kingdoms.defaultKingdom, "Animalia");
  assert.equal(kingdoms.values[0].label, "Tiere (Animalia)");

  const german = await service.search({
    query: "Stieg",
    kind: "vernacular",
    kingdomId: "Animalia",
    language: "de",
    rank: "species",
    limit: 12,
  });
  assert.equal(german.results[0].germanName, "Stieglitz");
  assert.equal(german.results[0].acceptedScientificName, "Carduelis carduelis");

  const scientific = await service.search({
    query: "Card",
    kind: "scientific",
    kingdomId: "Animalia",
    rank: "species",
    limit: 12,
  });
  const speciesResult = scientific.results.find(
    (entry) => entry.acceptedScientificName === "Carduelis carduelis",
  );
  assert.ok(speciesResult);
  const detail = await service.taxon(speciesResult.taxonId);
  assert.equal(detail.scientific_name, "Carduelis carduelis");
  assert.ok(detail.germanNames.some((entry) => entry.name === "Stieglitz"));
  assert.equal(detail.source, "Catalogue of Life");
  assert.equal(detail.releaseId, "col-xr-2026-07-17");
  assert.ok(detail.hierarchy.length > 1);
});

test("Ergänzungsnamen werden nach exaktem Eigennamen priorisiert und direkt am CoL-Taxon angezeigt", async (context) => {
  const { root, taxonomyRoot } = await temporaryTaxonomyRoot(
    context,
    "taxonomy-reference-supplement-",
  );
  await importTaxonomyPrototype({
    fixtureDirectory: FIXTURE_DIRECTORY,
    taxonomyRoot,
  });
  const correctionCalls = [];
  const supplementService = {
    async status() {
      return {
        available: true,
        stale: false,
        entryCount: 1,
        correctionCount: 0,
      };
    },
    async search({ store }) {
      const base = store.findTaxonByScientificName("Carduelis carduelis", {
        rank: "species",
      });
      return [{
        ...base,
        germanName: "Distelfink",
        germanNames: ["Distelfink", ...(base.germanNames || [])],
        englishName: "European goldfinch",
        englishNames: ["European goldfinch"],
        displayName: "Distelfink",
        displayNameLanguage: "de",
        matchedTerm: "Distelfink",
        matchType: "supplement_vernacular",
        source: "Eigene Korrektur",
        supplementSources: ["Eigene Korrektur"],
        supplementScore: -20,
        hasVerifiedGermanName: true,
      }];
    },
    async augmentTaxon(detail) {
      return {
        ...detail,
        germanNames: [{
          name: "Distelfink",
          source: "Eigene Korrektur",
          confidence: 1,
        }],
        englishNames: [{
          name: "European goldfinch",
          source: "iNaturalist",
          confidence: 0.86,
        }],
        supplement: {
          sources: ["Eigene Korrektur", "iNaturalist"],
          correction: true,
        },
      };
    },
    async saveCorrection(payload) {
      correctionCalls.push({ action: "save", payload });
    },
    async resetCorrection(scientificName) {
      correctionCalls.push({ action: "reset", scientificName });
      return { removed: true };
    },
  };
  const service = createTaxonomyReferenceService({
    taxonomyRoot,
    supplementService,
  });
  registerCleanup(context, service, root);

  const search = await service.search({
    query: "Distelfink",
    kind: "vernacular",
    kingdomId: "Animalia",
    language: "de",
    rank: "species",
    limit: 12,
  });
  assert.equal(search.results[0].germanName, "Distelfink");
  assert.equal(search.results[0].acceptedScientificName, "Carduelis carduelis");
  assert.equal(search.results[0].source, "Eigene Korrektur");

  const detail = await service.taxon(search.results[0].taxonId);
  assert.equal(detail.germanNames[0].name, "Distelfink");
  assert.equal(detail.englishNames[0].name, "European goldfinch");
  const kingdom = detail.hierarchy.find((entry) => entry.rank === "kingdom");
  assert.equal(kingdom.displayName, "Tiere");
  assert.equal(kingdom.scientificName, "Animalia");

  await service.saveCorrection({
    scientificName: "Carduelis carduelis",
    germanName: "Distelfink",
  });
  assert.equal(correctionCalls[0].payload.scientificName, "Carduelis carduelis");
  assert.deepEqual(
    await service.resetCorrection({ scientificName: "Carduelis carduelis" }),
    { ok: true, removed: true },
  );
  await assert.rejects(
    service.resetCorrection({ scientificName: "nicht-vorhanden" }),
    (error) => error.statusCode === 400 && /CoL-Referenz/.test(error.message),
  );
  await assert.rejects(
    service.saveCorrection({
      scientificName: "Carduelis carduelis",
      germanName: "D".repeat(121),
    }),
    (error) => error.statusCode === 400 && /höchstens 120 Zeichen/.test(error.message),
  );
});

test("Suchparameter und unbekannte Taxa werden an der API-Grenze validiert", async (context) => {
  const { root, taxonomyRoot } = await temporaryTaxonomyRoot(context, "taxonomy-reference-validation-");
  await importTaxonomyPrototype({
    fixtureDirectory: FIXTURE_DIRECTORY,
    taxonomyRoot,
  });
  const service = createTaxonomyReferenceService({ taxonomyRoot });
  registerCleanup(context, service, root);

  await assert.rejects(
    service.search({ query: "", kind: "all" }),
    (error) => error.statusCode === 400 && /Suchbegriff/.test(error.message),
  );
  await assert.rejects(
    service.search({ query: "Amsel", kind: "unknown" }),
    (error) => error.statusCode === 400 && /Suchart/.test(error.message),
  );
  await assert.rejects(
    service.search({ query: "Amsel", rank: "unknown" }),
    (error) => error.statusCode === 400 && /Rang/.test(error.message),
  );
  await assert.rejects(
    service.search({ query: "Amsel", language: "unknown" }),
    (error) => error.statusCode === 400 && /Suchsprache/.test(error.message),
  );
  await assert.rejects(
    service.search({ query: "Amsel", limit: 13 }),
    (error) => error.statusCode === 400 && /zwischen 1 und 12/.test(error.message),
  );
  await assert.rejects(
    service.taxon("nicht-vorhanden"),
    (error) => error.statusCode === 404 && /nicht gefunden/.test(error.message),
  );
});
