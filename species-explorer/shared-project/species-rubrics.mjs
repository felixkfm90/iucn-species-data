import { isProxy } from "node:util/types";
import { check } from "./errors.mjs";
import { canonicalJson } from "./security.mjs";

export const SPECIES_RUBRICS = Object.freeze([
  ["appearance", "Aussehen"], ["distribution", "Verbreitung"], ["habitat", "Lebensraum"], ["migration", "Zugverhalten"],
  ["reproduction", "Fortpflanzung"], ["breeding", "Brut"], ["development", "Entwicklung"], ["food", "Nahrung"],
  ["features", "Besonderheiten"], ["observation", "Beobachtungstipp"],
].map(([id, title]) => Object.freeze({ id, title })));

const rank = new Map(SPECIES_RUBRICS.map(({ id }, index) => [id, index]));
const normalizedTitle = (value) => value.normalize("NFC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("de");
const aliases = new Map([...SPECIES_RUBRICS.map(({ id, title }) => [normalizedTitle(title), id]), ["beobachtungstipps", "observation"]]);
const states = new Set(["active", "in-preparation", "not-relevant", "missing"]);

export function speciesRubricId(title) {
  return typeof title === "string" ? aliases.get(normalizedTitle(title)) : undefined;
}

export function orderSpeciesSections(sections) {
  const position = (section) => rank.get(speciesRubricId(section.title)) ?? rank.size;
  return [...sections].sort((a, b) => position(a) - position(b));
}

function valid(value) {
  check(value, 400, "invalid_species_rubrics", "Fachabschnitte brauchen eine bekannte Rubrik, einen gültigen Status und begrenzten Text.");
}

function dataEntries(value) {
  valid(value && typeof value === "object" && !isProxy(value) && Object.getPrototypeOf(value) === Object.prototype);
  const descriptors = Object.getOwnPropertyDescriptors(value), keys = Reflect.ownKeys(descriptors);
  valid(keys.every((key) => typeof key === "string" && descriptors[key].enumerable && Object.hasOwn(descriptors[key], "value")));
  return keys.map((key) => [key, descriptors[key].value]);
}

export function validateSpeciesRubrics(value) {
  return Object.fromEntries(dataEntries(value).map(([id, entry]) => {
    valid(rank.has(id));
    const fields = dataEntries(entry), { state, text } = Object.fromEntries(fields);
    valid(fields.length === 2 && states.has(state) && typeof text === "string" && text.length <= 100000
      && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text) && (state !== "active" || text.trim().length > 0));
    return [id, { state, text }];
  }));
}

function rubricFor(record, section) {
  if (section.kind === undefined ? section.id === record.editorial.generalSectionId : section.kind !== "editorial") return undefined;
  return speciesRubricId(section.title);
}

function sectionText(section) {
  if (typeof section.text === "string") return section.text.trim();
  return section.blocks.map((block) => block.items ? block.items.map((item, index) => `${block.type === "numbered-list" ? `${index + 1}.` : "•"} ${item}`).join("\n")
    : block.text).join("\n\n").trim();
}

function originalSections(record, sections) {
  const grouped = new Map();
  for (const section of sections) {
    const id = rubricFor(record, section);
    if (id === undefined) continue;
    const group = grouped.get(id) || [];
    group.push(section);
    grouped.set(id, group);
  }
  return grouped;
}

function originalText(sections) {
  return sections.map(sectionText).filter(Boolean).join("\n\n");
}

function visibleOriginal(record, section) {
  if (sectionText(section)) return true;
  if (section.kind !== undefined) return section.kind !== "editorial" || section.sources.length > 0;
  return section.id === record.editorial.generalSectionId || ["allgemein", "verbreitungskarte"].includes(normalizedTitle(section.title))
    || section.id === record.editorial.sections[0]?.id && /\s+[-–—]\s+/u.test(section.title);
}

export function readSpeciesRubrics(record) {
  const sections = originalSections(record, record.editorial.sections);
  return SPECIES_RUBRICS.map((definition) => {
    const overlay = record.editorialRubrics?.[definition.id];
    if (overlay) return { ...definition, state: overlay.state, text: overlay.text };
    const text = originalText(sections.get(definition.id) || []);
    return { ...definition, state: text ? "active" : "missing", text };
  });
}

function eachActiveSection(record, sections, makeSection) {
  const overlays = record.editorialRubrics || {};
  const grouped = originalSections(record, sections), changes = new Map(), used = new Set(sections.map(({ id }) => id));
  function newId(rubric) {
    let id = `rubric-${rubric}`, suffix = 1;
    while (used.has(id)) id = `rubric-${rubric}-${++suffix}`;
    used.add(id);
    return id;
  }
  for (const { id, title } of SPECIES_RUBRICS) {
    const overlay = overlays[id], imported = grouped.get(id) || [];
    if (!overlay) continue;
    if (overlay.state !== "active") changes.set(id, null);
    else if (overlay.text.trim() !== originalText(imported)) {
      changes.set(id, makeSection({ id: imported[0]?.id || newId(id), title, text: overlay.text }, imported));
    }
  }

  const projected = [];
  for (const section of sections) {
    const id = rubricFor(record, section);
    if (!changes.has(id)) {
      if (visibleOriginal(record, section)) projected.push(section);
    } else if (grouped.get(id)?.[0] === section && changes.get(id)) projected.push(changes.get(id));
  }
  for (const [id, addition] of changes) {
    if (!addition || grouped.has(id)) continue;
    const index = projected.findIndex((section) => section.kind === "map-module" || normalizedTitle(section.title) === "verbreitungskarte"
      || (rank.get(rubricFor(record, section)) ?? -1) > rank.get(id));
    projected.splice(index < 0 ? projected.length : index, 0, addition);
  }
  check(projected.length <= 100, 409, "species_rubrics_section_limit", "Die Fachabschnitte überschreiten den Umfang der Leserfassung.");
  const ordered = orderSpeciesSections(projected.filter((section) => rubricFor(record, section) !== undefined));
  let position = 0;
  return projected.map((section) => rubricFor(record, section) === undefined ? section : ordered[position++]);
}

export function projectLegacySpeciesSections(record, sections = record.editorial.sections) {
  return eachActiveSection(record, sections, (section) => ({ ...section, intentionallyEmpty: false }));
}

export function projectStructuredSpeciesSections(record) {
  return eachActiveSection(record, record.editorial.sections, ({ id, title, text }, original) => {
    const sources = [...new Map(original.flatMap((section) => section.sources).map((source) => [canonicalJson(source), source])).values()];
    check(sources.length <= 30, 409, "species_rubrics_source_limit", "Die zusammengehörigen Quellen überschreiten den Umfang eines Fachabschnitts.");
    return { id, kind: "editorial", title, requested: true, blocks: [{ type: "paragraph", text }], sources, emptyDecision: null };
  });
}
