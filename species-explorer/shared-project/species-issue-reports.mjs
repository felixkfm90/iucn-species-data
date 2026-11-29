import { check } from "./errors.mjs";

const prefix = "species_issue_report:";
const nextPrefix = "species_issue_report;";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const speciesKey = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const email = /^[^\s@<>()\[\]\\,;:"]+@[^\s@<>()\[\]\\,;:".]+(?:\.[^\s@<>()\[\]\\,;:".]+)+$/u;
const control = /[\u0000-\u0008\u000b-\u001f\u007f]/u;

function cursorFor(key) {
  return Buffer.from(key.slice(prefix.length)).toString("base64url");
}

function cursorKey(cursor) {
  check(typeof cursor === "string" && /^[A-Za-z0-9_-]{98}$/u.test(cursor), 400, "invalid_issue_cursor", "Ungültige Fortsetzung der Fehlermeldungen.");
  const key = prefix + Buffer.from(cursor, "base64url").toString();
  const [reporterId, requestId] = key.slice(prefix.length).split(":");
  check(uuid.test(reporterId) && uuid.test(requestId) && cursorFor(key) === cursor,
    400, "invalid_issue_cursor", "Ungültige Fortsetzung der Fehlermeldungen.");
  return key;
}

function reportInput(input) {
  check(input && typeof input === "object" && !Array.isArray(input)
    && Object.keys(input).sort().join(",") === "contactEmail,expectedRevision,message,requestId"
    && typeof input.requestId === "string" && uuid.test(input.requestId)
    && typeof input.expectedRevision === "string" && uuid.test(input.expectedRevision),
  400, "invalid_species_issue", "Die Fehlermeldung braucht eine eindeutige Artfassung und Kennung.");
  check(typeof input.contactEmail === "string" && input.contactEmail.length <= 254
    && !control.test(input.contactEmail) && email.test(input.contactEmail.trim()),
  400, "issue_contact_required", "Bitte eine gültige Kontakt-E-Mail für Rückfragen eingeben.");
  check(typeof input.message === "string" && input.message.length <= 2000,
    400, "invalid_species_issue", "Bitte einen Hinweis mit höchstens 2000 Zeichen eingeben.");
  const message = input.message.replace(/\r\n?/gu, "\n").trim();
  check(message && !control.test(message), 400, "invalid_species_issue", "Bitte einen Hinweis zur Art eingeben.");
  return { requestId: input.requestId, reportedRevision: input.expectedRevision, contactEmail: input.contactEmail.trim(), message };
}

const receipt = ({ id, speciesId, reportedRevision, receivedAt }) => ({ id, speciesId, reportedRevision, receivedAt });

/** The caller authorizes submissions and moderator reads separately. Reports never enter the project sync journal. */
export function createSpeciesIssueReports({ db, clock = Date.now } = {}) {
  const stored = db.prepare("SELECT value FROM meta WHERE key=?");
  const insert = db.prepare("INSERT INTO meta(key,value) VALUES (?,?)");
  const approved = db.prepare("SELECT approved_revision FROM objects WHERE kind='species' AND id=?");
  const page = db.prepare(`WITH reports AS (
    SELECT key, value, json_extract(value,'$.receivedAt') AS received_at FROM meta WHERE key>=? AND key<?
  ) SELECT key, value FROM reports WHERE ? IS NULL OR received_at<? OR (received_at=? AND key<?)
    ORDER BY received_at DESC, key DESC LIMIT ?`);
  return {
    submit(reporterId, speciesId, input) {
      check(db.isTransaction, 500, "issue_transaction_required", "Die Fehlermeldung benötigt eine Projekttransaktion.");
      check(typeof reporterId === "string" && uuid.test(reporterId), 401, "authentication_required", "Bitte anmelden.");
      check(typeof speciesId === "string" && speciesId.length <= 120 && speciesKey.test(speciesId),
        400, "invalid_species_issue", "Ungültige Artkennung für die Fehlermeldung.");
      const { requestId, reportedRevision, contactEmail, message } = reportInput(input);
      const key = `${prefix}${reporterId}:${requestId}`;
      const existing = stored.get(key);
      if (existing) {
        const report = JSON.parse(existing.value);
        check(report.speciesId === speciesId && report.reportedRevision === reportedRevision
          && report.contactEmail === contactEmail && report.message === message,
        409, "species_issue_request_changed", "Diese Meldungskennung wurde bereits für einen anderen Hinweis verwendet.");
        return receipt(report);
      }
      const state = approved.get(speciesId);
      check(state?.approved_revision, 404, "not_found", "Für diese Art ist keine Lesefassung freigegeben.");
      check(state.approved_revision === reportedRevision, 409, "species_issue_revision_changed",
        "Die angezeigte Artfassung wurde inzwischen geändert. Bitte die Art neu öffnen und den Hinweis erneut prüfen.");
      const report = { id: requestId, reporterId, speciesId, reportedRevision, contactEmail, message, receivedAt: new Date(clock()).toISOString() };
      insert.run(key, JSON.stringify(report));
      return receipt(report);
    },
    list({ after = null, limit = 30 } = {}) {
      check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, 400, "invalid_issue_limit", "Ungültiger Umfang der Fehlermeldungen.");
      const key = after === null ? null : cursorKey(after);
      const previous = key === null ? null : stored.get(key);
      check(key === null || previous, 400, "invalid_issue_cursor", "Die Fortsetzung der Fehlermeldungen wurde nicht gefunden.");
      const receivedAt = previous ? JSON.parse(previous.value).receivedAt : null;
      const rows = page.all(prefix, nextPrefix, receivedAt, receivedAt, receivedAt, key, limit + 1);
      const last = rows.length > limit ? cursorFor(rows[limit - 1].key) : null;
      return { reports: rows.slice(0, limit).map(row => JSON.parse(row.value)), next: last };
    },
  };
}
