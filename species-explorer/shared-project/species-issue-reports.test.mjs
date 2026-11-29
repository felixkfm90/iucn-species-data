import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createSpeciesIssueReports } from "./species-issue-reports.mjs";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE objects (kind TEXT, id TEXT, approved_revision TEXT);
    INSERT INTO objects VALUES ('species','draft',NULL);
    INSERT INTO meta VALUES ('project_id','other-private-record');`);
  const expectedRevision = randomUUID(), speciesId = "pantheraleo", reporter = randomUUID();
  db.prepare("INSERT INTO objects VALUES ('species',?,?)").run(speciesId, expectedRevision);
  let clock = Date.parse("2026-11-20T15:00:00Z");
  const issue = createSpeciesIssueReports({ db, clock: () => clock++ });
  const input = { requestId: randomUUID(), expectedRevision, contactEmail: "rueckfrage+art@example.invalid", message: "Prüfhinweis zur Karte.\r\nDie Legende überlappt." };
  function submit(data = input, actor = reporter, id = speciesId) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = issue.submit(actor, id, data);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return { db, issue, submit, input, reporter, speciesId };
}

test("Fehlermeldungen prüfen Kontakt und freigegebene Artfassung vor dem Speichern", t => {
  const f = fixture(t);
  assert.throws(() => f.issue.submit(f.reporter, f.speciesId, f.input), { code: "issue_transaction_required" });
  assert.throws(() => f.submit({ ...f.input, contactEmail: "keine Mail" }), { code: "issue_contact_required" });
  assert.throws(() => f.submit({ ...f.input, message: "  " }), { code: "invalid_species_issue" });
  assert.throws(() => f.submit({ ...f.input, expectedRevision: randomUUID() }), { code: "species_issue_revision_changed" });
  assert.throws(() => f.submit(f.input, f.reporter, "draft"), { code: "not_found" });
  assert.deepEqual(f.issue.list(), { reports: [], next: null });
  const receipt = f.submit();
  assert.deepEqual(receipt, { id: f.input.requestId, speciesId: f.speciesId, reportedRevision: f.input.expectedRevision, receivedAt: "2026-11-20T15:00:00.000Z" });
  assert.equal(f.issue.list().reports[0].message, "Prüfhinweis zur Karte.\nDie Legende überlappt.");
  assert.equal(f.issue.list().reports[0].contactEmail, f.input.contactEmail);
  assert.equal(f.db.prepare("SELECT approved_revision FROM objects WHERE kind='species' AND id=?").get(f.speciesId).approved_revision,
    f.input.expectedRevision);
});

test("Wiederholungen liefern dieselbe Quittung, auch nach der nächsten Artfreigabe", t => {
  const f = fixture(t), first = f.submit(), revision = randomUUID();
  f.db.prepare("UPDATE objects SET approved_revision=? WHERE id=?").run(revision, f.speciesId);
  assert.deepEqual(f.submit(), first);
  assert.throws(() => f.submit({ ...f.input, message: "Anderer Hinweis" }), { code: "species_issue_request_changed" });
  const next = f.submit({ ...f.input, expectedRevision: revision }, randomUUID());
  assert.equal(next.reportedRevision, revision);
  assert.equal(f.issue.list().reports.length, 2);
});

test("Redaktionsansicht zählt ausschließlich Meldungen und blättert stabil nach Eingang", t => {
  const f = fixture(t), first = f.submit(), second = f.submit({ ...f.input, requestId: randomUUID() });
  const recent = f.issue.list({ limit: 1 });
  assert.equal(recent.reports[0].id, second.id);
  assert.match(recent.next, /^[A-Za-z0-9_-]+$/u);
  const older = f.issue.list({ limit: 1, after: recent.next });
  assert.deepEqual(older.reports.map(report => report.id), [first.id]);
  assert.equal(older.next, null);
  assert.throws(() => f.issue.list({ after: "other-private-record" }), { code: "invalid_issue_cursor" });
});
