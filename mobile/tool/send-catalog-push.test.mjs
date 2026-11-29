import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import test from "node:test";
import { newSpeciesMessage, sendCatalogPush } from "./send-catalog-push.mjs";

const revision = "a".repeat(64);
const expectedSha256 = "b".repeat(64);
const previous = { species: [{ id: "loewe" }] };
const catalog = { revision, species: [{ id: "loewe" }, { id: "brautente", name: "Brautente" }] };
const readPublished = async () => ({ source: "published", sha256: expectedSha256, catalog });
const project = "fn-arten-explorer";

test("Nur neue öffentliche Arten lösen Push aus, ohne private Angaben oder Arttexte", () => {
  assert.equal(newSpeciesMessage(null, catalog), null);
  assert.equal(newSpeciesMessage(previous, { revision, species: [{ id: "loewe", name: "Korrigiert" }] }), null);
  assert.equal(newSpeciesMessage(catalog, previous), null);
  assert.deepEqual(newSpeciesMessage(previous, catalog), {
    topic: "public_new_species", data: { schema: "1", type: "public_species", eventId: revision },
    android: { priority: "HIGH", ttl: "900s" },
  });
});

test("Ein anderer öffentlicher Stand oder ein fremder Zugang löst keinen Versand aus", async () => {
  const fetchImpl = async () => assert.fail("Hier darf kein Netzwerkaufruf versucht werden.");
  await assert.rejects(sendCatalogPush({ previous, readPublished, expectedSha256: revision, fetchImpl }), /nicht erreichbar/);
  await assert.rejects(sendCatalogPush({ previous, readPublished, expectedSha256, project, fetchImpl,
    credential: JSON.stringify({ type: "service_account", project_id: "anderes-projekt" }),
  }), /gehört nicht zum Projekt/);
  assert.equal(await sendCatalogPush({ previous: catalog, readPublished, expectedSha256, fetchImpl }), false);
});

test("Geprüfte neue Arten gehen über Google OAuth und die FCM-HTTP-v1-Schnittstelle", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const email = `publisher@${project}.iam.gserviceaccount.com`;
  const credential = JSON.stringify({ type: "service_account", project_id: project, client_email: email,
    private_key: privateKey.export({ format: "pem", type: "pkcs8" }) });
  const calls = [];
  const fetchImpl = async (url, options) => {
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
  assert.equal(await sendCatalogPush({ previous, readPublished, expectedSha256, project, credential, fetchImpl }), true);
  assert.deepEqual(calls, ["https://oauth2.googleapis.com/token", `https://fcm.googleapis.com/v1/projects/${project}/messages:send`]);
});
