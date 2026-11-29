import { verify } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { importTaxonomyPairFromProject, isFreshTaxonomyPairTarget } from "./taxonomy-pair-transfer.mjs";
import { validateTaxonomyPairDescriptor } from "./taxonomy-pair-descriptor.mjs";

const feedPath = "/api/v1/taxonomy-bootstrap/";
const metadataTimeout = 20_000;
const downloadTimeout = 6 * 60 * 60_000;
const maximumPairBytes = 16 * 1024 ** 3;

async function boundedBytes(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of Readable.fromWeb(response.body)) {
    size += chunk.length;
    if (size > limit) throw new Error("Die Taxonomie-Freigabedaten sind zu groß.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createProjectTaxonomyBootstrap({ dataRoot, policy, getProjectAccess, fetchImpl = fetch }) {
  const controller = new AbortController();
  const { signal } = controller;
  let operation;
  let state = { status: "idle" };
  let retryAfter = 0;
  const origin = policy.allowedPackageOrigin;
  if (!policy.projectAuthentication || new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin) {
    throw new Error("Für die Taxonomie-Ersteinrichtung fehlt die private Projektbindung.");
  }

  async function request(suffix, timeout) {
    signal.throwIfAborted();
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const access = await getProjectAccess(origin, { signal: requestSignal });
    if (!access) throw new Error("Am gemeinsamen Projekt anmelden, um das Lightroom-Suchpaket zu laden.");
    const response = await fetchImpl(origin + feedPath + suffix, {
      redirect: "error", signal: requestSignal, headers: { Authorization: `Bearer ${access}` },
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Das geprüfte Lightroom-Suchpaket ist im Projekt derzeit nicht abrufbar.");
    }
    return response;
  }

  async function run() {
    if (!await isFreshTaxonomyPairTarget(dataRoot)) {
      state = { status: "existing" };
      return;
    }
    state = { status: "checking" };
    const descriptorBytes = await boundedBytes(await request("manifest", metadataTimeout), 64 * 1024);
    const signature = await boundedBytes(await request("signature", metadataTimeout), 64);
    if (signature.length !== 64 || !verify(null, descriptorBytes, policy.publicKeyPem, signature)) {
      throw new Error("Die Signatur des Lightroom-Suchpakets ist ungültig.");
    }
    const descriptor = validateTaxonomyPairDescriptor(JSON.parse(descriptorBytes.toString("utf8")));
    const totalBytes = Object.values(descriptor.files).reduce((total, binding) => total + binding.bytes, 0);
    if (!Number.isSafeInteger(totalBytes) || totalBytes > maximumPairBytes) throw new Error("Das Lightroom-Suchpaket ist zu groß.");
    let downloadedBytes = 0;
    state = { status: "downloading", downloadedBytes, totalBytes };
    await importTaxonomyPairFromProject({ dataRoot, descriptor,
      async receiveFile(filename, destination, binding) {
        const response = await request(`${descriptor.pair.id}/${filename}`, downloadTimeout);
        if (response.headers.get("content-length") !== String(binding.bytes) || response.headers.has("content-encoding")) {
          await response.body.cancel().catch(() => {});
          throw new Error("Die Größe der Taxonomie-Datei stimmt nicht mit der Freigabe überein.");
        }
        let written = 0;
        const count = new Transform({
          transform(chunk, _encoding, callback) {
            written += chunk.length;
            if (written > binding.bytes) return callback(new Error("Die Taxonomie-Datei ist zu groß."));
            downloadedBytes += chunk.length;
            state = { status: downloadedBytes === totalBytes ? "verifying" : "downloading", downloadedBytes, totalBytes };
            callback(null, chunk);
          },
        });
        await pipeline(Readable.fromWeb(response.body), count, createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal });
      },
      async beforeActivation() {
        signal.throwIfAborted();
        if (!await getProjectAccess(origin, { signal: AbortSignal.any([signal, AbortSignal.timeout(metadataTimeout)]) })) {
          throw new Error("Die Projektanmeldung wurde vor der Einrichtung gewechselt oder beendet.");
        }
        signal.throwIfAborted();
      },
    });
    state = { status: "ready", packageId: descriptor.pair.packageId };
  }

  return {
    status: () => ({ ...state }),
    start({ afterSignIn = false } = {}) {
      if (operation || signal.aborted || ["existing", "ready"].includes(state.status) || !afterSignIn && Date.now() < retryAfter) return operation;
      operation = run().catch(error => {
        if (signal.aborted) return;
        state = { status: "waiting", message: error.message };
        retryAfter = Date.now() + 60_000;
      }).finally(() => { operation = null; });
      return operation;
    },
    async close() { controller.abort(); await operation; },
  };
}
