import fs from "node:fs/promises";
import path from "node:path";
import { check, ProjectError } from "../shared-project/errors.mjs";

export const LIGHTROOM_WORKFLOW_CHANNEL = "lightroom-catalog-workflow";

const pickKinds = new Set(["archiveRoot", "workRoot", "catalogPath"]);
const sameBinding = (left, right) => left && right && left.serverScope === right.serverScope
  && ["projectId", "userId", "userVersion", "deviceBinding"].every(key => right[key] !== undefined && left[key] === right[key]);

async function readCurrent(workflow, binding) {
  const view = await workflow.read();
  check(view?.available && sameBinding(view.binding, binding), 409, "lightroom_workflow_changed",
    "Das Projekt oder die Anmeldung hat sich geändert. Bitte den Lightroom-Stand neu laden.");
  return view;
}

async function openWorkCatalog(view, openPath) {
  const { assignment, local } = view;
  const filename = local?.catalogPath;
  check(assignment?.ownDevice && local?.phase === "working" && typeof filename === "string"
    && path.isAbsolute(filename) && !/^(?:\\\\|\/\/)/u.test(filename) && /\.lrcat$/iu.test(filename),
  409, "lightroom_work_copy_unavailable", "Für dieses Gerät ist gerade keine aktive lokale Lightroom-Arbeitskopie verfügbar.");
  const stat = await fs.lstat(filename);
  check(stat.isFile() && !path.relative(filename, await fs.realpath(filename)), 409, "lightroom_work_copy_unavailable",
    "Die gespeicherte Lightroom-Arbeitskopie ist am gewählten Ort nicht mehr verfügbar.");
  const failure = await openPath(filename);
  check(!failure, 409, "lightroom_open_unavailable", "Windows konnte die Arbeitskopie nicht öffnen. Öffne den angezeigten Katalog in Lightroom Classic.");
  return { opened: true };
}

export function createDesktopLightroomWorkflowBridge({ trustedContext, pickPath, openPath }) {
  const selected = new Map();
  let active = false;

  async function perform(event, request) {
    const context = trustedContext(event);
    check(context, 403, "lightroom_workflow_forbidden", "Die Lightroom-Übergabe benötigt das Hauptfenster des Arten-Explorers.");
    const { workflow, window } = context;
    const { operation, binding, ...input } = request ?? {};
    if (operation === "read") {
      if (!workflow) return { available: false };
      check(!active, 409, "lightroom_workflow_busy", "Die Lightroom-Übergabe läuft noch. Bitte den Abschluss abwarten.");
      return workflow.read();
    }
    check(workflow && ["pick", "apply", "open"].includes(operation), 400, "lightroom_workflow_invalid_action",
      "Die gewählte Lightroom-Aktion ist hier nicht verfügbar.");
    check(!active, 409, "lightroom_workflow_busy", "Die Lightroom-Übergabe läuft noch. Bitte den Abschluss abwarten.");
    active = true;
    try {
      const view = await readCurrent(workflow, binding);
      check(trustedContext(event)?.workflow === workflow, 409, "lightroom_workflow_changed",
        "Bitte die Aktion im aktuellen Explorer-Fenster erneut öffnen.");
      if (operation === "pick") {
        const { kind } = input;
        check(pickKinds.has(kind) && Object.keys(input).length === 1, 400, "lightroom_picker_invalid", "Bitte einen gültigen Ablageort oder Lightroom-Katalog auswählen.");
        const filename = await pickPath(window, kind);
        if (!filename) return { path: null };
        check(trustedContext(event)?.workflow === workflow, 409, "lightroom_workflow_changed", "Bitte die Auswahl im aktuellen Explorer-Fenster wiederholen.");
        const current = await readCurrent(workflow, binding);
        selected.set(kind, { path: filename, binding: current.binding, workflow });
        return { path: filename };
      }
      if (operation === "open") return await openWorkCatalog(view, openPath);
      function requireSelection(kind) {
        const choice = selected.get(kind);
        const unchanged = kind !== "catalogPath" && typeof input[kind] === "string" && input[kind] === view.configuration?.[kind];
        check(unchanged || choice?.workflow === workflow && choice.path === input[kind] && sameBinding(choice.binding, view.binding),
          409, "lightroom_picker_selection_required", "Bitte die Datei oder den Ordner über die Windows-Auswahl bestätigen.");
      }
      if (input.action === "configure") {
        requireSelection("archiveRoot");
        requireSelection("workRoot");
      }
      if (input.action === "register") requireSelection("catalogPath");
      const result = await workflow.apply({ ...input, binding });
      if (input.action === "configure") {
        selected.delete("archiveRoot");
        selected.delete("workRoot");
      }
      if (input.action === "register") selected.delete("catalogPath");
      return result;
    } finally { active = false; }
  }

  return {
    busy: () => active,
    async handle(event, request) {
      try { return { ok: true, result: await perform(event, request) }; }
      catch (error) {
        const problem = error instanceof ProjectError ? { code: error.code, message: error.message }
          : { code: "lightroom_workflow_unavailable", message: "Die Lightroom-Übergabe konnte nicht bestätigt werden. Bitte den aktuellen Stand neu laden." };
        return { ok: false, error: problem };
      }
    },
  };
}
