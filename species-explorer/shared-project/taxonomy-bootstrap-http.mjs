import { verify } from "node:crypto";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { TAXONOMY_PAIR_FILES, TAXONOMY_PUBLICATION_ID, validateTaxonomyPairDescriptor } from "../taxonomy-pair-descriptor.mjs";
import { check } from "./errors.mjs";
import { openRegularReleaseFile, readSmallReleaseFile } from "./windows-update-http.mjs";

export const TAXONOMY_BOOTSTRAP_PATH = "/api/v1/taxonomy-bootstrap/";
const descriptorLimit = 64 * 1024;
const fileLimit = 16 * 1024 ** 3;

export function createTaxonomyBootstrapReader(releaseRoot) {
  if (releaseRoot === undefined) return null;
  const root = path.join(releaseRoot, "taxonomy-bootstrap");
  let activeTransfers = 0;
  return async function respond(pathname, response, cors) {
    const suffix = pathname.slice(TAXONOMY_BOOTSTRAP_PATH.length);
    const marker = JSON.parse((await readSmallReleaseFile(path.join(root, "active.json"), 128)).toString("utf8"));
    check(typeof marker?.publicationId === "string" && TAXONOMY_PUBLICATION_ID.test(marker.publicationId),
      503, "taxonomy_bootstrap_unavailable", "Die Taxonomie-Freigabe ist nicht verfügbar.");
    const release = path.join(root, marker.publicationId);
    const descriptor = await readSmallReleaseFile(path.join(release, "taxonomy-pair.json"), descriptorLimit);
    const signature = await readSmallReleaseFile(path.join(release, "taxonomy-pair.sig"), 64);
    const key = await readSmallReleaseFile(path.join(releaseRoot, "public-key.pem"), 4096);
    check(signature.length === 64 && verify(null, descriptor, key, signature),
      503, "taxonomy_bootstrap_unavailable", "Die Taxonomie-Freigabe ist nicht verfügbar.");
    const { pair, files } = validateTaxonomyPairDescriptor(JSON.parse(descriptor.toString("utf8")));
    check(pair.id === marker.publicationId, 503, "taxonomy_bootstrap_unavailable", "Die Taxonomie-Freigabe ist nicht eindeutig gebunden.");
    const headers = { ...cors, "Cache-Control": "private, no-store", Vary: cors.Vary ? "Origin, Authorization" : "Authorization",
      "Content-Type": "application/octet-stream", "X-Content-Type-Options": "nosniff" };
    if (suffix === "manifest" || suffix === "signature") {
      const bytes = suffix === "manifest" ? descriptor : signature;
      response.writeHead(200, { ...headers, "Content-Length": bytes.length });
      response.end(bytes);
      return;
    }
    const entry = Object.entries(TAXONOMY_PAIR_FILES).find(([name, file]) => files[name] && suffix === `${pair.id}/${file}`);
    check(entry, 404, "taxonomy_bootstrap_file_not_found", "Diese Taxonomie-Datei ist nicht verfügbar.");
    check(activeTransfers < 2, 429, "taxonomy_bootstrap_busy", "Die Taxonomie-Bereitstellung ist ausgelastet.");
    const [name, file] = entry;
    activeTransfers++;
    try {
      const { handle, stat } = await openRegularReleaseFile(path.join(release, file), fileLimit);
      try {
        check(stat.size === BigInt(files[name].bytes), 503, "taxonomy_bootstrap_unavailable", "Die Taxonomie-Datei ist unvollständig.");
        response.writeHead(200, { ...headers, "Content-Length": files[name].bytes });
        await pipeline(handle.createReadStream({ autoClose: false, end: files[name].bytes - 1 }), response);
      } finally { await handle.close(); }
    } finally { activeTransfers--; }
  };
}
