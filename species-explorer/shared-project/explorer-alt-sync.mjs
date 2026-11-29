import { createWebsiteAltSync, validateWebsiteAltRemoteObject, websiteAltObjectId } from "./website-alt-sync.mjs";
import { normalizeWebsitePageUrl } from "../website-alt-parser.mjs";

const failure = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const actions = new Map([["link", "link"], ["queue", "queue"], ["sync", "sync"], ["pull", "pull"], ["import", "importRemote"], ["resolve", "resolve"]]);
const digest = /^[a-f0-9]{64}$/u;

function confirmedPage(object) {
  const page = validateWebsiteAltRemoteObject(object, object.data?.pageUrl);
  const result = { pageUrl: page.url, title: page.title, pageRevision: object.data.pageRevision, remoteRevision: object.revision,
    count: page.images.length, drafts: page.images.filter(image => image.status === "draft").length };
  return { result, page };
}

function visibleImage(image) {
  const useDraft = image.status === "draft" || !image.approval && Boolean(image.draftSavedAt);
  const decorative = useDraft ? image.draftDecorative : image.approval?.decorative;
  const text = useDraft ? image.draftText : image.approval?.text ?? image.alt;
  return { previewUrl: image.previewSrc || image.src, status: image.status, text, decorative: decorative === true };
}

/** Page actions keep the legacy store separate from central sync and its local journal receipts. */
export function createExplorerWebsiteAltSync({ websiteAltTexts, sharedProject, bridgeFactory = createWebsiteAltSync, ...options } = {}) {
  if (!websiteAltTexts?.createSharedSyncStoreAdapter || !sharedProject?.createWebsiteAltSyncAdapter) {
    throw failure("Die kontrollierten lokalen und gemeinsamen Bildtextanschlüsse fehlen.");
  }
  const client = sharedProject.createWebsiteAltSyncAdapter();
  const bridge = bridgeFactory({ ...options, localStore: websiteAltTexts.createSharedSyncStoreAdapter(), client });
  let closing = false, closePromise = null;
  async function permissions() {
    const shared = await sharedProject.snapshot();
    return { ...shared.permissions, busy: shared.busy === true };
  }
  async function requireEditor() {
    const current = await permissions();
    if (!current.canEdit || current.busy) throw failure("Bitte mit redaktionellen Rechten am gemeinsamen Projekt anmelden und laufende Anfragen abwarten.", 403);
    return current;
  }
  async function readConfirmed(action, searchParams) {
    const detail = action === "page";
    const expected = detail ? ["view", "pageUrl", "scope"] : ["view"];
    if (expected.some(key => searchParams.getAll(key).length !== 1) || [...searchParams.keys()].some(key => !expected.includes(key))) {
      throw failure("Eine eindeutige gemeinsame Bildtextseite ist erforderlich.", 400);
    }
    const scope = searchParams.get("scope");
    if (detail && !digest.test(scope ?? "")) throw failure("Der gemeinsame Bildtextstand muss zuerst gelesen werden.", 400);
    if (typeof client.readConfirmedPages !== "function") throw failure("Das Lesen gemeinsamer Bildtexte ist nicht verfügbar.", 503);
    let pageUrl;
    if (detail) pageUrl = normalizeWebsitePageUrl(searchParams.get("pageUrl"));
    const reply = await client.readConfirmedPages(detail ? { objectId: websiteAltObjectId(pageUrl), sourceScope: scope } : {});
    if (closing) throw failure("Die gemeinsame Bildtextansicht wird geschlossen.");
    const fixed = { source: "shared-project", sourceScope: reply.sourceScope, connection: reply.connection };
    if (!detail) return { ...fixed, pages: reply.objects.map(object => confirmedPage(object).result)
      .sort((a, b) => a.title.localeCompare(b.title, "de") || a.pageUrl.localeCompare(b.pageUrl, "de")) };
    const object = reply.objects[0];
    if (object?.data?.pageUrl !== pageUrl) throw failure("Die gemeinsame Bildtextseite ist nicht vorhanden.", 404);
    const { result, page } = confirmedPage(object);
    return { ...fixed, ...result, images: page.images.map(visibleImage) };
  }
  return {
    async snapshot() {
      const current = await permissions();
      // A former writer's journal can retain unapproved server drafts. Readers never receive its pages.
      if (!current.canEdit) return { available: true, permissions: current, pages: [], busy: false,
        message: "Gemeinsame Bildtexte benötigen eine redaktionelle Projektanmeldung. Der lokale Bildtextbestand bleibt separat erhalten." };
      return { available: true, ...await bridge.snapshot(), permissions: current };
    },
    async operation({ action, payload = {}, searchParams } = {}) {
      if (closing) throw failure("Die gemeinsame Bildtextanbindung wird geschlossen.");
      if (["snapshot", "page"].includes(action) && searchParams?.has("view")) {
        if (searchParams.get("view") !== "shared") throw failure("Unbekannte Bildtextansicht.", 400);
        return readConfirmed(action, searchParams);
      }
      if (action === "snapshot") return this.snapshot();
      const current = await requireEditor();
      if (action === "page" || action === "conflicts") {
        if (searchParams?.getAll("pageUrl").length !== 1 || [...searchParams.keys()].some((key) => key !== "pageUrl")) throw failure("Eine eindeutige ausgewählte Seite ist erforderlich.", 400);
        const pageUrl = searchParams.get("pageUrl");
        return action === "page" ? { ...await bridge.read(pageUrl), permissions: current } : { conflicts: await bridge.conflicts(pageUrl) };
      }
      const method = actions.get(action);
      if (!method) throw failure("Unbekannte gemeinsame Bildtextaktion.", 404);
      return bridge[method](payload);
    },
    reconcileAfterProjectSync: (status) => bridge.reconcileAfterProjectSync(status),
    async blockingState() {
      try {
        const value = await bridge.snapshot();
        return { known: !value.localStateUnchecked && Number.isSafeInteger(value.pending) && Number.isSafeInteger(value.conflictCount),
          busy: value.busy === true, pending: value.pending, conflicts: value.conflictCount };
      } catch { return { known: false, busy: true, pending: null, conflicts: null }; }
    },
    backupProjectIds: () => bridge.backupProjectIds(),
    close() { closing = true; closePromise ||= bridge.close(); return closePromise; },
  };
}
