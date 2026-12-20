import { execFileSync } from "node:child_process";
import { sign } from "node:crypto";
import { appendFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { decodePublicAppCatalogManifest, decodePublicAppCatalogPayload } from "../../species-explorer/species-content/public-app-catalog.mjs";
import { readPublicCatalogBaseline } from "./stage-public-catalog.mjs";

const sha256 = /^[a-f0-9]{64}$/u;
const projectId = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u;
const oauthUrl = "https://oauth2.googleapis.com/token";
const scope = "https://www.googleapis.com/auth/firebase.messaging";
const topic = "public_new_species";
const manifestPath = "mobile/catalog/manifest.json";

export function newSpeciesMessage(previous, published) {
  if (!previous) return null;
  const existing = new Set(previous.species.map(species => species.id));
  const added = published.species.filter(species => !existing.has(species.id));
  if (!sha256.test(published.revision ?? "")) throw new Error("Die öffentliche Katalogrevision ist ungültig.");
  if (previous.revision === published.revision) return null;
  if (!added.length) return {
    topic,
    data: { schema: "1", type: "catalog_changed", eventId: published.revision },
    android: { priority: "NORMAL", ttl: "900s" },
  };
  const data = { schema: "1", type: "public_species", eventId: published.revision };
  if (added.length === 1) {
    const { id, commonName, scientificName } = added[0];
    const name = [commonName, scientificName].find(value => typeof value === "string" && value.trim());
    if (typeof id === "string" && id.length <= 120 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id) && name && name.length <= 300) {
      data.speciesId = id;
      data.speciesName = name.trim().replace(/\s+/gu, " ");
    }
  } else {
    data.speciesCount = String(added.length);
  }
  return {
    topic,
    data,
    android: { priority: "HIGH", ttl: "900s" },
  };
}

function assertion(rawCredential, project, clock) {
  let account;
  try { account = JSON.parse(rawCredential); }
  catch { throw new Error("Der private Firebase-Zugang fehlt oder ist ungültig."); }
  if (account?.type !== "service_account" || account.project_id !== project ||
      typeof account.client_email !== "string" || !account.client_email.endsWith(`@${project}.iam.gserviceaccount.com`) ||
      typeof account.private_key !== "string") throw new Error("Der Firebase-Zugang gehört nicht zum Projekt des Arten-Explorers.");
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(clock() / 1000);
  const payload = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: account.client_email,
    scope, aud: oauthUrl, iat: now, exp: now + 300 })}`;
  try { return `${payload}.${sign("RSA-SHA256", Buffer.from(payload), account.private_key).toString("base64url")}`; }
  catch { throw new Error("Der private Firebase-Zugang konnte nicht verwendet werden."); }
}

async function post(fetchImpl, url, headers, body, label) {
  let response;
  try {
    response = await fetchImpl(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch { throw new Error(`${label} war nicht erreichbar.`); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${label} meldet HTTP ${response.status}.`);
  }
  try { return await response.json(); }
  catch { throw new Error(`${label} hat ungültig geantwortet.`); }
}

export async function sendCatalogPush({ previous, readPublished, expectedSha256, project, credential,
  fetchImpl = globalThis.fetch, clock = Date.now, wait = pause }) {
  if (!sha256.test(expectedSha256 ?? "")) throw new Error("Die Prüfsumme des veröffentlichten Katalogs fehlt.");
  // A stale Pages manifest can still point to a payload that has already been removed.
  let published, readError;
  for (const delay of [0, 4_000, 12_000]) {
    if (delay) await wait(delay);
    let observed;
    try {
      observed = await readPublished();
      readError = undefined;
    } catch (error) {
      readError = error;
      continue;
    }
    if (observed.source === "published" && observed.sha256 === expectedSha256) {
      published = observed;
      break;
    }
  }
  if (!published) throw new Error("Die bestätigte Katalogfassung ist im öffentlichen Katalog nicht erreichbar.", { cause: readError });
  const message = newSpeciesMessage(previous, published.catalog);
  if (!message) return false;
  if (!projectId.test(project ?? "")) throw new Error("Das Firebase-Projekt des Arten-Explorers fehlt.");
  const tokenResponse = await post(fetchImpl, oauthUrl, { "Content-Type": "application/x-www-form-urlencoded" },
    new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: assertion(credential, project, clock) }), "Google OAuth");
  if (typeof tokenResponse?.access_token !== "string" || !/^[\w.~-]+$/u.test(tokenResponse.access_token)) {
    throw new Error("Google OAuth hat keinen gültigen Zugriff bestätigt.");
  }
  const result = await post(fetchImpl, `https://fcm.googleapis.com/v1/projects/${project}/messages:send`, {
    "Content-Type": "application/json", Authorization: `Bearer ${tokenResponse.access_token}`,
  }, JSON.stringify({ message }), "Firebase Cloud Messaging");
  if (typeof result?.name !== "string" || !result.name.startsWith(`projects/${project}/messages/`)) {
    throw new Error("Firebase Cloud Messaging hat den Versand nicht bestätigt.");
  }
  return true;
}

function previousCatalog() {
  const git = (...args) => execFileSync("git", args, { maxBuffer: 17 * 1024 * 1024 });
  if (!git("ls-tree", "--name-only", "HEAD^", manifestPath).length) return null;
  const manifest = decodePublicAppCatalogManifest(git("show", `HEAD^:${manifestPath}`));
  return decodePublicAppCatalogPayload(git("show", `HEAD^:mobile/catalog/${manifest.catalogSha256}.json`), manifest);
}

if (import.meta.main) {
  const env = process.env;
  const sent = await sendCatalogPush({ previous: previousCatalog(), expectedSha256: env.CATALOG_SHA256,
    readPublished: () => readPublicCatalogBaseline({ fetchImpl: (url, options) => fetch(url, { ...options, cache: "no-store" }) }),
    project: env.PUBLIC_MOBILE_FCM_PROJECT, credential: env.PUBLIC_MOBILE_FCM_SERVICE_ACCOUNT });
  const status = sent ? "Firebase hat die Katalogmeldung angenommen." : "Kein Versand bei Erstbestand oder unveränderter Katalogrevision.";
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${status}\n`);
  console.log(status);
}
