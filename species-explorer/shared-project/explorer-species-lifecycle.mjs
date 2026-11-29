import { randomUUID } from "node:crypto";
import { check } from "./errors.mjs";
import { digest, transportJson } from "./security.mjs";

const lifetime = 15 * 60_000;
const actions = ["archive", "abort-creation", "restore-archive", "restore-version"];
const scope = ({ status }) => digest(transportJson([status.baseUrl || "", status.projectId || "", status.user?.id || ""]));

function binding(state) {
  const { status, permissions } = state;
  check(status.connection === "online" && permissions.canEdit, 403, "forbidden", "Diese Artaktion benötigt eine aktive gemeinsame Bearbeitungsanmeldung.");
  return { baseUrl: status.baseUrl, projectId: status.projectId, userId: status.user.id,
    role: status.user.role, userVersion: status.user.version };
}

export function createExplorerSpeciesLifecycle({ withClient, clock = Date.now } = {}) {
  const previews = new Map();
  function prune() {
    const now = clock();
    for (const [key, entry] of previews) if (entry.expiresAt <= now) previews.delete(key);
  }
  async function requireHead(client, id, expectedRevision) {
    const cached = await client.getObject("species", id);
    check(!cached.localPending && !cached.localConflict, 409, "species_lifecycle_pending", "Bitte zuerst offene Änderungen oder Konflikte dieser Art abgleichen.");
    check(cached.revision === expectedRevision, 409, "object_changed", "Die angezeigte Art wurde inzwischen geändert. Bitte neu laden.");
  }
  return Object.freeze({
    history: (id, { before } = {}) => withClient(async (client, state) => ({
      ...await client.readSpeciesLifecycle(id, before, { requiredBinding: binding(state) }), sourceScope: scope(state),
    })),
    archives: ({ after } = {}) => withClient(async (client, state) => ({
      ...await client.readSpeciesLifecycle(null, after, { requiredBinding: binding(state) }), sourceScope: scope(state),
    })),
    preview: (id, input = {}) => withClient(async (client, state) => {
      prune();
      const requiredBinding = binding(state);
      const { sourceScope, expectedRevision, action, revision, kind } = input;
      check(sourceScope === scope(state), 409, "project_changed", "Die Projektanmeldung der Ansicht hat sich geändert. Bitte neu öffnen.");
      check(actions.includes(action) && /^[a-f0-9-]{36}$/.test(expectedRevision), 400, "invalid_species_lifecycle", "Die Aktion benötigt eine aktuelle Artfassung.");
      if (action !== "restore-archive") await requireHead(client, id, expectedRevision);
      check(previews.size < 100, 429, "too_many_previews", "Bitte offene Artvorschauen zuerst abschließen.");
      const result = await client.previewSpeciesLifecycle(id, { expectedRevision, action, ...(action === "restore-version" ? { revision, kind } : {}) }, { requiredBinding });
      const { confirmation, ...view } = result;
      check(typeof confirmation === "string" && /^[a-f0-9-]{36}$/.test(confirmation) && view.action === action
        && view.species?.id === id && view.species.revision === expectedRevision && (action !== "restore-version" || view.revision === revision && view.kind === kind)
        && Array.isArray(view.effects) && Array.isArray(view.changes) && typeof view.applicable === "boolean",
      502, "invalid_response", "Die Antwort passt nicht zur aktuellen Artaktion.");
      const token = randomUUID();
      if (view.applicable) previews.set(token, { id, confirmation, action, expectedRevision, expiresAt: clock() + lifetime, requiredBinding });
      return { ...view, token, sourceScope };
    }),
    apply: (id, { token } = {}) => withClient(async (client, state) => {
      prune();
      const requiredBinding = binding(state), preview = previews.get(token);
      check(preview?.id === id && Object.keys(requiredBinding).every(key => requiredBinding[key] === preview.requiredBinding[key]), 409,
        "review_required", "Projekt, Anmeldung oder geprüfte Artaktion wurden geändert. Bitte neu prüfen.");
      if (preview.action !== "restore-archive") await requireHead(client, id, preview.expectedRevision);
      const result = await client.applySpeciesLifecycle(id, preview.confirmation, { requiredBinding, action: preview.action });
      previews.delete(token);
      // The local UI needs only success and the refreshed view, not the full private record.
      return { id, action: result.action, refreshConfirmed: result.refreshConfirmed, ...(result.warning ? { warning: result.warning } : {}), externalPublication: "not-performed" };
    }),
    close() { previews.clear(); },
  });
}
