import assert from "node:assert/strict";
import test from "node:test";
import { SPECIES_RUBRICS, orderSpeciesSections, projectLegacySpeciesSections, readSpeciesRubrics, speciesRubricId, validateSpeciesRubrics }
  from "./species-rubrics.mjs";

const section = (id, title, text = "") => ({ id, title, text, intentionallyEmpty: text === "" });

test("ordered canonical rubrics match known titles without treating other editorial or technical headings as aliases", () => {
  assert.deepEqual(SPECIES_RUBRICS.map(({ id }) => id),
    ["appearance", "distribution", "habitat", "migration", "reproduction", "breeding", "development", "food", "features", "observation"]);
  assert.equal(speciesRubricId("  BeObAcHtUnGsTiPpS  "), "observation");
  for (const title of ["Verbreitungskarte", "Allgemein", "Nahrung und Jagd", "Brut und Fortpflanzung", "Zug"]) assert.equal(speciesRubricId(title), undefined);
  const sections = [section("first-custom", "Spezielle Beobachtungen"), section("breeding", "Brut"), section("appearance", "Aussehen"), section("last-custom", "Jagd")];
  assert.deepEqual(orderSpeciesSections(sections).map(({ id }) => id), ["appearance", "breeding", "first-custom", "last-custom"]);
  assert.equal(sections[0].id, "first-custom");
});

test("strict overlay states keep hidden text and reject unknown, missing, oversized or computed data", () => {
  const chosen = Object.fromEntries(["active", "in-preparation", "not-relevant", "missing"].map((state, index) => [SPECIES_RUBRICS[index].id, { state, text: "Erhaltener\nText" }]));
  const verified = validateSpeciesRubrics(chosen);
  assert.deepEqual(verified, chosen); assert.notEqual(verified.appearance, chosen.appearance);
  const computed = Object.defineProperty({}, "appearance", { enumerable: true, get: () => assert.fail("No execution during validation") });
  for (const invalid of [null, [], { specials: { state: "active", text: "Keine bekannte Rubrik" } },
    { appearance: { state: "active", text: "\n\t" } }, { appearance: { state: "in-preparation" } },
    { appearance: { state: "missing", text: "", source: "unlisted" } }, { appearance: { state: "active", text: "Invalid\0text" } },
    { appearance: { state: "active", text: "x".repeat(100001) } }, computed, new Proxy({}, {})]) {
    assert.throws(() => validateSpeciesRubrics(invalid), { code: "invalid_species_rubrics" });
  }
});

test("the editor reads approved originals and hidden working text, while the legacy projection uses only the resulting active content", () => {
  const sections = [section("intro", "Testkauz – Details"), section("general", "Allgemein", "Grundwerte"),
    section("look", "Aussehen", "Alt"), section("space", "Lebensraum", "Nicht mehr anzeigen"),
    section("tip", "Beobachtungstipps", "Unverändert"), section("rubric-migration", "Abweichender Arttext", "Eigener Inhalt"),
    section("map", "Verbreitungskarte")];
  const record = { editorial: { generalSectionId: "general", sections } };
  const initial = readSpeciesRubrics(record);
  assert.deepEqual(initial.find(({ id }) => id === "migration"), { id: "migration", title: "Zugverhalten", state: "missing", text: "" });
  assert.deepEqual(initial.find(({ id }) => id === "habitat"), { id: "habitat", title: "Lebensraum", state: "active", text: "Nicht mehr anzeigen" });
  assert.deepEqual(projectLegacySpeciesSections(record), sections);

  record.editorialRubrics = { appearance: { state: "active", text: "Neuer Haupttext" }, habitat: { state: "not-relevant", text: "Entwurf" },
    migration: { state: "active", text: "Neuer Zugtext" }, observation: { state: "active", text: "Unverändert" } };
  assert.deepEqual(readSpeciesRubrics(record).find(({ id }) => id === "habitat"), { id: "habitat", title: "Lebensraum", state: "not-relevant", text: "Entwurf" });
  const before = structuredClone(record), projected = projectLegacySpeciesSections(record);
  assert.deepEqual(projected, [sections[0], sections[1], section("look", "Aussehen", "Neuer Haupttext"), section("rubric-migration-2", "Zugverhalten", "Neuer Zugtext"),
    sections[4], sections[5], sections[6]]);
  assert.deepEqual(record, before);
});

test("a new projected rubric cannot exceed the existing reader section bound", () => {
  const sections = Array.from({ length: 100 }, (_, index) => section(`private-${index}`, `Eigener Arttext ${index}`, "Inhalt"));
  const record = { editorial: { sections }, editorialRubrics: { habitat: { state: "active", text: "Neuer Lebensraum" } } };
  assert.throws(() => projectLegacySpeciesSections(record), { code: "species_rubrics_section_limit" });
});

test("legacy records project known rubrics in canonical order, retain anchors and skip empty custom headings without an overlay", () => {
  const sections = [section("intro", "Testkauz – Verhaltensstudie"), section("general", "Allgemein", "Grunddaten"),
    section("food", "Nahrung", "Futter"), section("custom", "Jagdtechnik", "Eigener Text"), section("look", "Aussehen", "Federkleid"),
    section("empty-custom", "Offener Zusatz"), section("map", "Verbreitungskarte")];
  const record = { editorial: { generalSectionId: "general", sections } };
  assert.deepEqual(projectLegacySpeciesSections(record).map(({ id }) => id), ["intro", "general", "look", "custom", "food", "map"]);
  assert.equal(projectLegacySpeciesSections(record).find(({ id }) => id === "food").text, "Futter");
  assert.deepEqual(record.editorial.sections, sections);
});
