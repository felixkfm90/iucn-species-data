import {
  assertBrowserReadContext,
  assertLocalRequestHost,
  assertWriteRequest,
} from "./request-security.mjs";
import { matchProjectFeatureRoute } from "./project-feature-routes.mjs";
import { readPageImageScope } from "./page-authoring/routes.mjs";
import { readPageAiPayload } from "./local-ai/page-routes.mjs";
import {
  MAX_JSON_BODY_BYTES,
  parseByteRange,
  readJsonBody,
  safeAssetPath,
  safeGraphicsPath,
  safePublicPath,
  sendFile,
  sendJson,
  sendText,
} from "./http-routing.mjs";

const READ_RESOURCES = new Map([
  ["/api/health", "health"],
  ["/api/summary", "summary"],
  ["/api/species", "species"],
  ["/api/validation", "validation"],
  ["/api/revision", "revision"],
  ["/api/pending-changes", "pending-changes"],
  ["/api/settings", "settings"],
  ["/api/species/new/availability", "new-species-availability"],
  ["/api/pipeline/status", "pipeline-status"],
  ["/api/backup/status", "backup-status"],
  ["/api/backup/archives", "backup-archives"],
  ["/api/reload", "reload"],
  ["/api/website/species-pages", "website-species-pages"],
  ["/api/website/alt-texts", "website-alt-texts"],
]);

const POST_ROUTES = new Map([
  ["/api/website/alt-texts/discover", { name: "website-alt-texts", action: "discover" }],
  ["/api/website/alt-texts/scan", { name: "website-alt-texts", action: "scan" }],
  ["/api/website/alt-texts/draft", { name: "website-alt-texts", action: "draft" }],
  ["/api/website/alt-texts/approve", { name: "website-alt-texts", action: "approve" }],
  ["/api/website/alt-texts/verify", { name: "website-alt-texts", action: "verify" }],
  ["/api/website/alt-texts/keep-existing", { name: "website-alt-texts", action: "keepExisting" }],
  ["/api/website/alt-texts/connect-transfer", { name: "website-alt-texts", action: "connectTransfer" }],
  ["/api/website/alt-texts/transfer", { name: "website-alt-texts", action: "transfer" }],
  ["/api/pipeline/preview", { name: "pipeline", action: "preview" }],
  ["/api/pipeline/start", { name: "pipeline", action: "start" }],
  ["/api/settings/backup", { name: "backup-settings", action: "save" }],
  ["/api/settings/workspace", { name: "workspace-settings", action: "save" }],
  ["/api/backup/preview", { name: "backup", action: "preview" }],
  ["/api/backup/start", { name: "backup", action: "start" }],
  ["/api/taxonomy/update/preview", { name: "taxonomy-maintenance", action: "preview" }],
  ["/api/taxonomy/update/start", { name: "taxonomy-maintenance", action: "start" }],
  ["/api/taxonomy/update/sequence-start", { name: "taxonomy-maintenance", action: "sequence-start" }],
  ["/api/taxonomy/update/sequence-resume", { name: "taxonomy-maintenance", action: "sequence-resume" }],
  ["/api/taxonomy/update/sequence-restart-preview", { name: "taxonomy-maintenance", action: "sequence-restart-preview" }],
  ["/api/taxonomy/update/sequence-restart-build", { name: "taxonomy-maintenance", action: "sequence-restart-build" }],
  ["/api/taxonomy/update/sequence-pause", { name: "taxonomy-maintenance", action: "sequence-pause" }],
  ["/api/taxonomy/update/lightroom-close", { name: "taxonomy-maintenance", action: "lightroom-close" }],
  ["/api/taxonomy/update/rollback", { name: "taxonomy-maintenance", action: "rollback" }],
  ["/api/taxonomy/project-conflicts/decide", { name: "taxonomy-maintenance", action: "decide-project-conflict" }],
  ["/api/taxonomy/corrections/save", { name: "taxonomy-correction", action: "save" }],
  ["/api/taxonomy/corrections/reset", { name: "taxonomy-correction", action: "reset" }],
  ["/api/taxonomy/name-preference/preview", { name: "taxonomy-correction", action: "preference-preview" }],
  ["/api/taxonomy/name-preference/save", { name: "taxonomy-correction", action: "preference-save" }],
  ["/api/taxonomy/master/build", { name: "taxonomy-master", action: "build" }],
  ["/api/taxonomy/master/build-baseline", { name: "taxonomy-master", action: "build-baseline" }],
  ["/api/taxonomy/master/apply-corrections", { name: "taxonomy-master", action: "apply-corrections" }],
  ["/api/taxonomy/master/conflicts/decide", { name: "taxonomy-master", action: "decide" }],
  ["/api/taxonomy/master/identity/preview", { name: "taxonomy-master", action: "identity-preview" }],
  ["/api/taxonomy/master/classification/preview", { name: "taxonomy-master", action: "classification-preview" }],
  ["/api/taxonomy/master/classification/automatic-preview", { name: "taxonomy-master", action: "classification-automatic-preview" }],
  ["/api/taxonomy/master/classification/automatic-save", { name: "taxonomy-master", action: "classification-automatic-save" }],
  ["/api/taxonomy/master/catalog-usage/preview", { name: "taxonomy-master", action: "catalog-usage-preview" }],
  ["/api/taxonomy/master/catalog-usage/save", { name: "taxonomy-master", action: "catalog-usage-save" }],
  ["/api/taxonomy/master/classification/save", { name: "taxonomy-master", action: "classification-save" }],
  ["/api/taxonomy/master/classification/deferral-preview", { name: "taxonomy-master", action: "classification-deferral-preview" }],
  ["/api/taxonomy/master/classification/deferral-save", { name: "taxonomy-master", action: "classification-deferral-save" }],
  ["/api/taxonomy/master/identity/save", { name: "taxonomy-master", action: "identity-save" }],
  ["/api/taxonomy/master/identity/browse", { name: "taxonomy-master", action: "identity-browse" }],
  ["/api/taxonomy/master/identity/discard-preview", { name: "taxonomy-master", action: "identity-discard-preview" }],
  ["/api/taxonomy/master/identity/discard", { name: "taxonomy-master", action: "identity-discard" }],
  ["/api/taxonomy/master/activate", { name: "taxonomy-master", action: "activate" }],
  ["/api/taxonomy/master/rollback", { name: "taxonomy-master", action: "rollback" }],
  ["/api/taxonomy/master/sync-lightroom", { name: "taxonomy-master", action: "sync-lightroom" }],
  ["/api/taxonomy/master/pause-build", { name: "taxonomy-master", action: "pause-build" }],
  ["/api/taxonomy/master/resume-build", { name: "taxonomy-master", action: "resume-build" }],
  ["/api/taxonomy/master/storage-preview", { name: "taxonomy-master", action: "storage-preview" }],
  ["/api/taxonomy/master/storage-clean", { name: "taxonomy-master", action: "storage-clean" }],
  ["/api/pipeline/assets/review", { name: "pipeline-asset-review", action: "save" }],
    ["/api/species/new/preview", { name: "new-species", action: "preview" }],
    ["/api/species/new/discard", { name: "new-species", action: "discard" }],
  ["/api/species/new/save", { name: "new-species", action: "save" }],
  ["/api/species/new/sessions", { name: "new-species", action: "sessions" }],
  ["/api/species/new/abort", { name: "new-species", action: "abort" }],
  ["/api/species/new/portrait-prompt", { name: "new-species", action: "portrait-prompt" }],
  ["/api/species/new/portrait-preview", { name: "new-species", action: "portrait-preview" }],
]);

const ASSET_ACTIONS = {
  map: "preview|save|delete-preview|delete|restore-preview|restore",
  sound: "preview|edit-preview|save|reject|rejections-preview|rejections-reset|delete-preview|delete|restore-preview|restore",
  portrait: "prompt|preview|save|delete-preview|delete|restore-preview|restore",
};

const ASSET_PREVIEW_MESSAGES = {
  map: "Kartenvorschau nicht gefunden",
  sound: "Soundvorschau nicht gefunden",
  portrait: "Artporträt-Vorschau nicht gefunden",
};

const retiredReads = new Set(["summary", "species", "validation", "revision", "reload", "new-species-availability"]);
const retiredActions = new Set(["new-species", "edit-species", "edit-taxonomy", "delete-species", "edit-backups",
  "asset", "asset-preview-file", "workspace-settings", "pipeline-asset-review"]);

function retiredWorkspace() {
  return Object.assign(new Error("Der frühere lokale Artbestand ist abgelöst. Bitte den Artbestand in der Projektverbindung öffnen."),
    { statusCode: 410, code: "local_workspace_retired" });
}

export function matchExplorerRoute(method, pathname) {
  const normalizedMethod = String(method || "GET").toUpperCase();
  const normalizedPath = String(pathname || "/");
  const projectFeature = matchProjectFeatureRoute(normalizedMethod, normalizedPath);
  if (projectFeature) return projectFeature;

  if (normalizedPath === "/api/session") return { name: "session" };

  if (normalizedMethod === "GET" || normalizedMethod === "HEAD") {
    const backupsRoute = normalizedPath.match(/^\/api\/species\/([^/]+)\/backups$/);
    if (backupsRoute) return { name: "edit-backups", encodedId: backupsRoute[1], action: "list" };
    const previewFileRoute = normalizedPath.match(
      /^\/api\/species\/([^/]+)\/assets\/(map|sound|portrait)\/preview-file$/,
    );
    if (previewFileRoute) {
      return {
        name: "asset-preview-file",
        encodedId: previewFileRoute[1],
        assetType: previewFileRoute[2],
      };
    }
  }

  if (normalizedMethod === "POST") {
    const exactRoute = POST_ROUTES.get(normalizedPath);
    if (exactRoute) return { ...exactRoute };
    const restoreRoute = normalizedPath.match(/^\/api\/species\/([^/]+)\/backups\/(preview|restore)$/);
    if (restoreRoute) return { name: "edit-backups", encodedId: restoreRoute[1], action: restoreRoute[2] };

    for (const [assetType, actions] of Object.entries(ASSET_ACTIONS)) {
      const assetRoute = normalizedPath.match(
        new RegExp(`^/api/species/([^/]+)/assets/${assetType}/(${actions})$`),
      );
      if (assetRoute) {
        return {
          name: "asset",
          encodedId: assetRoute[1],
          assetType,
          action: assetRoute[2],
        };
      }
    }

    const deleteRoute = normalizedPath.match(/^\/api\/species\/([^/]+)\/delete\/(preview|save)$/);
    if (deleteRoute) {
      return { name: "delete-species", encodedId: deleteRoute[1], action: deleteRoute[2] };
    }
    const taxonomyRoute = normalizedPath.match(/^\/api\/species\/([^/]+)\/taxonomy\/(preview|save)$/);
    if (taxonomyRoute) {
      return { name: "edit-taxonomy", encodedId: taxonomyRoute[1], action: taxonomyRoute[2] };
    }
    const editRoute = normalizedPath.match(/^\/api\/species\/([^/]+)\/(preview|save)$/);
    if (editRoute) {
      return { name: "edit-species", encodedId: editRoute[1], action: editRoute[2] };
    }
  }

  if (normalizedMethod !== "GET" && normalizedMethod !== "HEAD") {
    return { name: "method-not-allowed" };
  }

  const taxonomyResource = normalizedPath.match(
    /^\/api\/taxonomy\/(status|kingdoms|search|review)$/,
  );
  if (taxonomyResource) {
    return { name: "taxonomy-read", resource: taxonomyResource[1] };
  }
  if (normalizedPath === "/api/taxonomy/master/status") {
    return { name: "taxonomy-read", resource: "master-status" };
  }
  if (normalizedPath === "/api/taxonomy/update/sequence-status") {
    return { name: "taxonomy-read", resource: "sequence-status" };
  }
  if (normalizedPath === "/api/taxonomy/update/lightroom-status") {
    return { name: "taxonomy-read", resource: "lightroom-status" };
  }
  const taxonomyTaxon = normalizedPath.match(/^\/api\/taxonomy\/taxa\/([^/]+)$/);
  if (taxonomyTaxon) {
    return {
      name: "taxonomy-read",
      resource: "taxon",
      encodedReference: taxonomyTaxon[1],
    };
  }

  const resource = READ_RESOURCES.get(normalizedPath);
  if (resource) return { name: "read", resource };
  if (normalizedMethod === "GET" && normalizedPath === "/api/pipeline/assets/backup-file") {
    return { name: "pipeline-backup-file" };
  }
  if (normalizedPath.startsWith("/assets/")) return { name: "asset-file", pathname: normalizedPath };
  if (normalizedPath.startsWith("/graphics/")) return { name: "graphics-file", pathname: normalizedPath };
  return { name: "public-file", pathname: normalizedPath };
}

function decodeRouteId(encodedId) {
  try {
    return decodeURIComponent(encodedId);
  } catch {
    const error = new Error("Artkennung ist ungültig");
    error.statusCode = 400;
    throw error;
  }
}

export function createExplorerRequestHandler({
  host,
  sessionToken,
  sessionProtection = true,
  repoRoot,
  publicDir,
  retireLocalWorkspace = false,
  bodyLimits = {},
  operations,
}) {
  const resolvedBodyLimits = {
    map: bodyLimits.map ?? MAX_JSON_BODY_BYTES,
    sound: bodyLimits.sound ?? MAX_JSON_BODY_BYTES,
    portrait: bodyLimits.portrait ?? MAX_JSON_BODY_BYTES,
  };

  return async function explorerRequestHandler(request, response) {
    try {
      const expectedOrigin = assertLocalRequestHost(request, host);
      const url = new URL(request.url, expectedOrigin);
      if (url.origin !== expectedOrigin) {
        const error = new Error("Absolute oder fremde Anfrage-URL ist nicht erlaubt");
        error.statusCode = 400;
        throw error;
      }

      const route = matchExplorerRoute(request.method, url.pathname);
      if (route.name === "session") {
        if (request.method !== "GET") {
          response.setHeader("Allow", "GET");
          sendText(response, 405, "Sitzungsinformationen sind nur lesbar");
          return;
        }
        assertBrowserReadContext(request, expectedOrigin);
        sendJson(response, 200, { token: sessionToken });
        return;
      }

      if (request.method === "POST") {
        assertWriteRequest(request, { expectedOrigin, sessionToken, sessionProtection });
      }
      if (retireLocalWorkspace && (retiredActions.has(route.name) || route.name === "read" && retiredReads.has(route.resource))) {
        throw retiredWorkspace();
      }

      if (route.name === "page-authoring" && route.action === "image-content") {
        assertBrowserReadContext(request, expectedOrigin);
        const sourceScope = readPageImageScope(url.searchParams);
        const { metadata, buffer } = await operations.pageAuthoringImage(route.id, { sourceScope });
        if (!Buffer.isBuffer(buffer) || !["image/jpeg", "image/png", "image/webp"].includes(metadata?.mimeType)) {
          throw Object.assign(new Error("Das Bild ist nicht vollständig bereitgestellt."), { statusCode: 409 });
        }
        response.writeHead(200, { "Content-Type": metadata.mimeType, "Content-Length": buffer.length,
          "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "default-src 'none'; sandbox" });
        response.end(request.method === "HEAD" ? undefined : buffer);
        return;
      }

      if (route.name === "shared-project" && ["species-enrichment-file", "species-normal-content", "species-gallery-content"].includes(route.action)) {
        assertBrowserReadContext(request, expectedOrigin);
        const gallery = route.action === "species-gallery-content";
        let payload;
        if (route.action === "species-enrichment-file") payload = { sourceScope: readPageImageScope(url.searchParams) };
        else {
          const sourceScope = url.searchParams.get("scope"), expectedRevision = url.searchParams.get("revision"), expectedEditRevision = url.searchParams.get("stamp");
          const usageId = gallery ? url.searchParams.get("usage") : undefined;
          const cacheOnly = !gallery && url.searchParams.get("cache") === "local";
          if (url.searchParams.size !== (gallery || cacheOnly ? 4 : 3) || ![sourceScope, expectedEditRevision].every(value => /^[a-f0-9]{64}$/.test(value || ""))
            || gallery && !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(usageId || "")
            || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(expectedRevision || "")) {
            throw Object.assign(new Error("Die Artdatei benötigt ihre genaue Projekt- und Artfassung."), { statusCode: 400, code: "invalid_media_scope" });
          }
          payload = { sourceScope, expectedRevision, expectedEditRevision, ...(gallery ? { usageId } : {}), ...(cacheOnly ? { cacheOnly: true } : {}) };
        }
        const cancellation = new AbortController(), cancelled = () => { if (!response.writableEnded) cancellation.abort(); };
        response.once("close", cancelled);
        let metadata, buffer;
        try { ({ metadata, buffer } = await operations.sharedProject({ ...route, payload, signal: cancellation.signal })); }
        finally { response.removeListener("close", cancelled); }
        if (cancellation.signal.aborted) return;
        const mimes = gallery ? ["image/jpeg", "image/webp", "image/png"] : ["image/jpeg", "image/webp", "audio/mpeg"];
        if (!Buffer.isBuffer(buffer) || !mimes.includes(metadata?.mimeType)) {
          throw Object.assign(new Error("Die Artdatei ist nicht vollständig verfügbar."), { statusCode: 409 });
        }
        const headers = { "Content-Type": metadata.mimeType, "Cache-Control": "no-store", "Accept-Ranges": "bytes",
          "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; sandbox" };
        const range = request.headers.range && parseByteRange(request.headers.range, buffer.length);
        if (request.headers.range && !range) {
          response.writeHead(416, { ...headers, "Content-Range": `bytes */${buffer.length}` }); response.end(); return;
        }
        const bytes = range ? buffer.subarray(range.start, range.end + 1) : buffer;
        response.writeHead(range ? 206 : 200, { ...headers, "Content-Length": bytes.length,
          ...(range ? { "Content-Range": `bytes ${range.start}-${range.end}/${buffer.length}` } : {}) });
        response.end(request.method === "HEAD" ? undefined : bytes);
        return;
      }

      if (["shared-project", "update-completion", "local-ai", "website-alt-sync", "page-authoring", "language-check"].includes(route.name)) {
        assertBrowserReadContext(request, expectedOrigin);
        const payload = request.method === "POST" ? await readJsonBody(request, {
          maxBytes: route.name === "page-authoring" && route.action === "import-image" ? Math.ceil(20 * 1024 * 1024 / 3) * 4 + 64 * 1024
            : route.name === "shared-project" && route.action === "species-enrichment-prepare-manual" ? resolvedBodyLimits.portrait
            : route.name === "shared-project" && route.action === "species-enrichment-prepare-manual-sound" ? resolvedBodyLimits.sound
            : route.name === "shared-project" && route.action === "species-preview" ? 4 * 1024 * 1024 + MAX_JSON_BODY_BYTES
            : route.name === "page-authoring" && route.action === "save" ? 2 * 1024 * 1024 + MAX_JSON_BODY_BYTES
            : route.name === "page-authoring" && route.action === "approve" ? 64 * 1024
            : route.name === "local-ai" ? 32 * 1024
            : route.name === "language-check" ? 128 * 1024
            : (route.name === "shared-project" && ["create", "editExisting", "resolve"].includes(route.action)
              || route.name === "website-alt-sync" && route.action === "resolve")
              ? 2 * 1024 * 1024 + MAX_JSON_BODY_BYTES : MAX_JSON_BODY_BYTES,
        }) : route.name === "page-authoring" && route.action === "image-metadata"
          ? { sourceScope: readPageImageScope(url.searchParams) } : {};
        const operation = route.name === "shared-project" ? operations.sharedProject
          : route.name === "local-ai" ? operations.localAi : route.name === "website-alt-sync" ? operations.websiteAltSync
            : route.name === "page-authoring" ? operations.pageAuthoring
              : route.name === "language-check" ? operations.languageCheck : operations.updateCompletion;
        const operationPayload = route.name === "local-ai" && route.pageAuthoring ? readPageAiPayload(route, payload, url.searchParams) : payload;
        if (retireLocalWorkspace && route.name === "shared-project" && (["import-prepare", "import-start", "import-media", "import-compare-stage",
          "import-compare-preview", "import-compare"].includes(route.action) || route.action === "species-enrichment-prepare-local" && (!payload || !Object.hasOwn(payload, "archiveGroup")))) {
          throw retiredWorkspace();
        }
        if (typeof operation !== "function") throw Object.assign(new Error("Diese lokale Funktion ist noch nicht verfügbar."), { statusCode: 503 });
        const cancellable = route.name === "language-check" || route.action?.startsWith("species-enrichment-prepare")
          || route.action === "species-media-maintenance-preview";
        const cancellation = cancellable ? new AbortController() : null;
        const cancelled = () => { if (!response.writableEnded) cancellation?.abort(); };
        if (cancellation) response.once("close", cancelled);
        try {
          const result = await operation({ ...route, payload: operationPayload, searchParams: url.searchParams,
            ...(cancellation ? { signal: cancellation.signal } : {}) });
          if (!cancellation?.signal.aborted) sendJson(response, 200, result);
        } finally { if (cancellation) response.removeListener("close", cancelled); }
        return;
      }

      if (route.name === "asset-preview-file") {
        const id = decodeRouteId(route.encodedId);
        const token = String(url.searchParams.get("token") ?? "");
        const stagingPath = await operations.previewAssetFile({
          assetType: route.assetType,
          id,
          token,
          kind: String(url.searchParams.get("kind") ?? ""),
        });
        if (!stagingPath) {
          sendText(response, 404, ASSET_PREVIEW_MESSAGES[route.assetType]);
          return;
        }
        await sendFile(request, response, stagingPath);
        return;
      }

      if (route.name === "asset") {
        const id = decodeRouteId(route.encodedId);
        const payload = await readJsonBody(request, {
          maxBytes: route.action === "preview"
            ? resolvedBodyLimits[route.assetType]
            : MAX_JSON_BODY_BYTES,
        });
        const result = await operations.asset({
          assetType: route.assetType,
          id,
          action: route.action,
          payload,
        });
        sendJson(response, 200, result);
        return;
      }

      if (route.name === "edit-backups") {
        assertBrowserReadContext(request, expectedOrigin);
        const id = decodeRouteId(route.encodedId);
        const payload = route.action === "list" ? {} : await readJsonBody(request);
        sendJson(response, 200, await operations.editBackups({ id, action: route.action, payload }));
        return;
      }

      if (route.name === "pipeline") {
        const payload = await readJsonBody(request);
        if (retireLocalWorkspace && route.action === "preview"
          && (payload?.mode !== "transfer" || !/^[a-f0-9]{64}$/.test(payload?.sharedReleaseScope || ""))) throw retiredWorkspace();
        sendJson(response, 200, await operations.pipeline({ action: route.action, payload }));
        return;
      }

      if (route.name === "website-alt-texts") {
        const payload = await readJsonBody(request);
        sendJson(response, 200, await operations.websiteAltTexts({ action: route.action, payload }));
        return;
      }

      if (route.name === "backup-settings") {
        const payload = await readJsonBody(request);
        sendJson(response, 200, await operations.backupSettings({ payload }));
        return;
      }

      if (route.name === "workspace-settings") {
        const payload = await readJsonBody(request);
        sendJson(response, 200, await operations.workspaceSettings({ payload }));
        return;
      }

      if (route.name === "backup") {
        const payload = await readJsonBody(request);
        sendJson(response, 200, await operations.backup({ action: route.action, payload }));
        return;
      }

      if (route.name === "taxonomy-maintenance") {
        const payload = await readJsonBody(request);
        sendJson(
          response,
          200,
          await operations.taxonomyMaintenance({ action: route.action, payload }),
        );
        return;
      }

      if (route.name === "taxonomy-correction") {
        const payload = await readJsonBody(request);
        sendJson(
          response,
          200,
          await operations.taxonomyCorrection({ action: route.action, payload }),
        );
        return;
      }

      if (route.name === "taxonomy-master") {
        const payload = await readJsonBody(request);
        sendJson(
          response,
          200,
          await operations.taxonomyMaster({ action: route.action, payload }),
        );
        return;
      }

      if (route.name === "pipeline-asset-review") {
        const payload = await readJsonBody(request);
        sendJson(response, 200, await operations.pipelineAssetReview({ payload }));
        return;
      }

      if (route.name === "new-species") {
        const payload = await readJsonBody(request, {
          maxBytes: route.action === "portrait-preview"
            ? resolvedBodyLimits.portrait
            : MAX_JSON_BODY_BYTES,
        });
        sendJson(response, 200, await operations.newSpecies({ action: route.action, payload }));
        return;
      }

      if (["delete-species", "edit-species", "edit-taxonomy"].includes(route.name)) {
        const id = decodeRouteId(route.encodedId);
        const payload = await readJsonBody(request);
        const operation = {
          "delete-species": operations.deleteSpecies,
          "edit-species": operations.editSpecies,
          "edit-taxonomy": operations.editTaxonomy,
        }[route.name];
        sendJson(response, 200, await operation({ id, action: route.action, payload }));
        return;
      }

      if (route.name === "method-not-allowed") {
        response.setHeader("Allow", "GET, HEAD, POST");
        sendText(response, 405, "Nur definierte Lese- und Bearbeitungsrouten sind erlaubt.");
        return;
      }

      if (route.name === "read") {
        if (["backup-archives", "website-species-pages", "website-alt-texts"].includes(route.resource)) assertBrowserReadContext(request, expectedOrigin);
        sendJson(response, 200, await operations.read({ resource: route.resource,
          ...(route.resource === "website-species-pages" ? { searchParams: url.searchParams } : {}) }));
        return;
      }

      if (route.name === "taxonomy-read") {
        const reference = route.encodedReference
          ? decodeRouteId(route.encodedReference)
          : "";
        sendJson(response, 200, await operations.taxonomyRead({
          resource: route.resource,
          reference,
          searchParams: url.searchParams,
        }));
        return;
      }

      if (route.name === "pipeline-backup-file") {
        await operations.pipelineBackupFile({ url, request, response });
        return;
      }

      if (route.name === "asset-file") {
        await sendFile(request, response, safeAssetPath(route.pathname, repoRoot));
        return;
      }
      if (route.name === "graphics-file") {
        await sendFile(request, response, safeGraphicsPath(route.pathname, repoRoot));
        return;
      }
      await sendFile(request, response, safePublicPath(route.pathname, publicDir));
    } catch (error) {
      sendJson(response, error.statusCode ?? 500, {
        error: error.message,
        code: /^[a-zA-Z0-9_]{1,80}$/.test(error.code || "") ? error.code : undefined,
        details: error.details ?? [],
        fieldErrors: error.fieldErrors ?? {},
      });
    }
  };
}
