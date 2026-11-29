export const LEGACY_EDITOR_PROTOCOL = 1;
export const EDITOR_PROTOCOL = 2;
export const EDITOR_PROTOCOL_HEADER = "x-fn-editor-protocol";
export const EDITOR_UPDATE_REQUIRED = "editor_update_required";
export const EDITOR_UPDATE_MESSAGE = "Zum Bearbeiten im gemeinsamen Projekt ist ein neuerer Arten-Explorer erforderlich. Gespeicherte Entwürfe bleiben erhalten.";
export const EDITOR_PROTOCOL_STATE_PREFIX = "minimumEditorProtocol:";

export function isEditorProtocol(value) {
  return Number.isSafeInteger(value) && value >= LEGACY_EDITOR_PROTOCOL && value <= 9999;
}
