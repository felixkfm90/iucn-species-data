import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import test from "node:test";
import { newSpeciesMessage, sendCatalogPush } from "./send-catalog-push.mjs";
import { readPublicCatalogBaseline } from "./stage-public-catalog.mjs";

const revision = "a".repeat(64);
const expectedSha256 = "b".repeat(64);
const previous = { revision: "c".repeat(64), species: [{ id: "loewe" }] };
const catalog = { revision, species: [{ id: "loewe" }, { id: "brautente", commonName: "Brautente", scientificName: "Aix sponsa" }] };
const readPublished = async () => ({ source: "published", sha256: expectedSha256, catalog });
const project = "fn-arten-explorer";

test("Erstbestand und unveränderte Revision bleiben ohne Versand", () => {
  assert.equal(newSpeciesMessage(null, catalog), null);
  assert.equal(newSpeciesMessage(catalog, catalog), null);
  assert.equal(newSpeciesMessage(previous, { ...catalog, revision: previous.revision }), null);
});

test("Korrekturen und Entfernungen führen nur zum stillen Katalogabgleich", () => {
  for (const [before, after] of [[previous, { revision, species: [{ id: "loewe", commonName: "Korrigiert" }] }], [catalog, previous]]) {
    assert.deepEqual(newSpeciesMessage(before, after), {
      topic: "public_new_species", data: { schema: "1", type: "catalog_changed", eventId: after.revision },
      android: { priority: "NORMAL", ttl: "900s" },
    });
  }
});

test("Neue öffentliche Arten lösen eine sichtbare Meldung ohne private Angaben oder Arttexte aus", () => {
  assert.deepEqual(newSpeciesMessage(previous, catalog), {
    topic: "public_new_species", data: { schema: "1", type: "public_species", eventId: revision,
      speciesId: "brautente", speciesName: "Brautente" },
    android: { priority: "HIGH", ttl: "900s" },
  });
});

test("Einzelziel verwendet ersatzweise den wissenschaftlichen Namen, nie fremde Zieladressen", () => {
  const details = { schema: "1", type: "public_species", eventId: revision };
  const single = species => newSpeciesMessage(previous, { revision, species: [species] }).data;
  assert.deepEqual(single({ id: "pantherapardus", commonName: " ", scientificName: "Panthera\npardus", websiteUrl: "https://example.org" }),
    { ...details, speciesId: "pantherapardus", speciesName: "Panthera pardus" });
  assert.deepEqual(single({ id: "../ziel", commonName: "Katze" }), details);
  assert.deepEqual(single({ id: "katze" }), details);
});

test("Sammelmeldung zählt nur neue Arten und enthält kein Einzelziel", () => {
  const species = [...catalog.species, { id: "pantherapardus", commonName: "Leopard" }];
  assert.deepEqual(newSpeciesMessage(previous, { revision, species }).data,
    { schema: "1", type: "public_species", eventId: revision, speciesCount: "2" });
});

test("Ein anderer öffentlicher Stand oder ein fremder Zugang löst keinen Versand aus", async () => {
  const fetchImpl = async () => assert.fail("Hier darf kein Netzwerkaufruf versucht werden.");
  const waits = [];
  let reads = 0;
  await assert.rejects(sendCatalogPush({ previous, readPublished: () => { reads++; return readPublished(); },
    expectedSha256: revision, fetchImpl, wait: async delay => waits.push(delay) }), /nicht erreichbar/);
  assert.equal(reads, 3);
  assert.deepEqual(waits, [4_000, 12_000]);
  await assert.rejects(sendCatalogPush({ previous, readPublished, expectedSha256, project, fetchImpl,
    credential: JSON.stringify({ type: "service_account", project_id: "anderes-projekt" }),
  }), /gehört nicht zum Projekt/);
  assert.equal(await sendCatalogPush({ previous: catalog, readPublished, expectedSha256, fetchImpl }), false);
});

test("Nach einer vorübergehend fehlenden und einer alten Pages-Fassung wird genau einmal gesendet", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const email = `publisher@${project}.iam.gserviceaccount.com`;
  const credential = JSON.stringify({ type: "service_account", project_id: project, client_email: email,
    private_key: privateKey.export({ format: "pem", type: "pkcs8" }) });
  const calls = [], waits = [], pagesReads = [];
  const previousSha = "c".repeat(64);
  let reads = 0;
  const readWhileDeploying = async () => {
    reads++;
    if (reads === 1) return readPublicCatalogBaseline({ fetchImpl: async url => {
      const filename = new URL(url).pathname.split("/").at(-1);
      pagesReads.push(filename);
      if (filename === "manifest.json") return Response.json({ schemaVersion: 1, kind: "fn-public-catalog",
        catalogSha256: previousSha, catalogBytes: 20, revision, generatedAt: "2026-11-29T10:00:00.000Z", speciesCount: 1 });
      return new Response(null, { status: 404 });
    } });
    if (reads === 2) return { source: "published", sha256: previousSha, catalog: previous };
    return readPublished();
  };
  const fetchImpl = async (url, options) => {
    assert.equal(reads, 3, "Firebase wird erst nach dem Rücklesen der exakten neuen Fassung aufgerufen");
    calls.push(url);
    assert.equal(options.redirect, "error");
    if (url === "https://oauth2.googleapis.com/token") {
      const encoded = options.body.get("assertion").split(".");
      assert.equal(verify("RSA-SHA256", Buffer.from(encoded.slice(0, 2).join(".")), publicKey, Buffer.from(encoded[2], "base64url")), true);
      const claims = JSON.parse(Buffer.from(encoded[1], "base64url"));
      assert.equal(claims.scope, "https://www.googleapis.com/auth/firebase.messaging");
      assert.equal(claims.iss, email);
      return Response.json({ access_token: "test-token" });
    }
    assert.equal(options.headers.Authorization, "Bearer test-token");
    assert.deepEqual(JSON.parse(options.body), { message: newSpeciesMessage(previous, catalog) });
    return Response.json({ name: `projects/${project}/messages/test` });
  };
  assert.equal(await sendCatalogPush({ previous, readPublished: readWhileDeploying, expectedSha256, project, credential, fetchImpl,
    wait: async delay => waits.push(delay) }), true);
  assert.deepEqual(pagesReads, ["manifest.json", `${previousSha}.json`]);
  assert.deepEqual(waits, [4_000, 12_000]);
  assert.deepEqual(calls, ["https://oauth2.googleapis.com/token", `https://fcm.googleapis.com/v1/projects/${project}/messages:send`]);

  calls.length = 0;
  await assert.rejects(sendCatalogPush({ previous, readPublished, expectedSha256, project, credential,
    wait: () => assert.fail("Nach dem Firebase-Aufruf wird nicht wiederholt."),
    fetchImpl: async (url, options) => {
      if (url === "https://oauth2.googleapis.com/token") return fetchImpl(url, options);
      calls.push(url);
      return new Response(null, { status: 503 });
    },
  }), /Firebase Cloud Messaging meldet HTTP 503/);
  assert.deepEqual(calls, ["https://oauth2.googleapis.com/token", `https://fcm.googleapis.com/v1/projects/${project}/messages:send`]);
});

test("Anhaltende Fehler beim öffentlichen Lesen bleiben nach drei Versuchen ohne Firebase-Aufruf", async () => {
  const failure = new Error("Die öffentliche Katalogdatei weicht von ihrer Freigabedatei ab.");
  let reads = 0;
  await assert.rejects(sendCatalogPush({ previous, expectedSha256, wait: async () => {},
    readPublished: async () => { reads++; throw failure; },
    fetchImpl: async () => assert.fail("Hier darf Firebase nicht aufgerufen werden."),
  }), { message: "Die bestätigte Katalogfassung ist im öffentlichen Katalog nicht erreichbar.", cause: failure });
  assert.equal(reads, 3);
});
