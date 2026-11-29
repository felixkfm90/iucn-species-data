import { check, clone, fields, fingerprint, sourceBinding } from './contract.mjs';
import { currentPageSectionId, editableDocument, hasContent, normalizeBlocks } from './model.mjs';
import { getPageTemplate } from './templates.mjs';
import { websiteNewPageTexts } from './website-new-page-texts.mjs';
import { speciesRubricId } from '../shared-project/species-rubrics.mjs';

function comparableSlots(document, template) {
  const sections = new Map(document.sections.filter(section => section.kind === 'editorial').map(section => [section.id, section]));
  const modernBreeding = template.sections.some(section => section.id === 'breeding');
  return template.sections.flatMap(slot => {
    const section = sections.get(slot.id);
    if (!section || slot.kind !== 'editorial') return [];
    const storedRubric = speciesRubricId(slot.title), displayedRubric = speciesRubricId(section.title);
    // An older draft can keep a Brut text in its shared reproduction slot.
    if (!modernBreeding && currentPageSectionId(section) === 'breeding') return [{ ...slot, title: 'Brut' }];
    return storedRubric && (!displayedRubric || displayedRubric === storedRubric) ? [slot] : [];
  });
}

const contents = ({ blocks, sources }) => ({ blocks, sources });
const empty = () => ({ blocks: [], sources: [] });
const equal = (a, b) => fingerprint(a) === fingerprint(b);

export function compareDraftRubrics(document, record) {
  check(document.slug === record.id, 'species_changed', 'Die Arttexte gehören zu einer anderen Art.', 409);
  const template = getPageTemplate(document.templateId), slots = comparableSlots(document, template);
  const mapped = new Map(slots.map(slot => [slot.id, speciesRubricId(slot.title)]));
  const projected = websiteNewPageTexts(record, { ...template, sections: slots });
  const rows = [];
  for (const section of document.sections) {
    const { id, title } = section, rubric = mapped.get(id);
    if (!rubric) continue;
    const before = contents(section), replacement = projected.get(id);
    if (replacement && !equal(before, replacement)) {
      rows.push({ id, title, change: 'replace', before: clone(before), after: replacement });
    } else if (template.omitEmptyEditorialSections && ['in-preparation', 'not-relevant', 'missing'].includes(record.editorialRubrics?.[rubric]?.state)
      && (hasContent(before.blocks) || before.sources.length > 0 || section.requested && !document.emptyConfirmations[id])) {
      rows.push({ id, title, change: 'omit', before: clone(before), after: empty() });
    }
  }
  return rows;
}

export function applyDraftRubrics(document, rows, sectionIds) {
  check(Array.isArray(sectionIds) && sectionIds.length > 0 && sectionIds.length <= rows.length
    && new Set(sectionIds).size === sectionIds.length, 'page_rubric_selection_invalid', 'Bitte wähle die Rubriken für die Übernahme eindeutig aus.', 400);
  const byId = new Map(rows.map(row => [row.id, row]));
  check(byId.size === rows.length && sectionIds.every(id => byId.has(id)), 'page_rubric_selection_invalid',
    'Mindestens eine ausgewählte Rubrik fehlt im geprüften Vergleich.', 400);
  const template = getPageTemplate(document.templateId), slots = comparableSlots(document, template);
  const targetIds = new Set(slots.map(slot => slot.id));
  const editable = editableDocument(document), sections = new Map(editable.sections.map(section => [section.id, section]));
  for (const id of sectionIds) {
    const row = byId.get(id), section = sections.get(id);
    check(targetIds.has(id) && section?.title === row.title && equal(contents(section), row.before), 'page_rubric_review_changed',
      'Eine ausgewählte Rubrik hat sich seit dem Vergleich geändert. Bitte den Vergleich erneut öffnen.', 409);
    fields(row.after, ['blocks', 'sources']);
    check(Array.isArray(row.after.sources) && row.after.sources.length <= 30, 'invalid_section', 'Eine begrenzte Quellenliste ist erforderlich.');
    const blocks = normalizeBlocks(row.after.blocks), sources = row.after.sources.map(sourceBinding);
    check(row.change === 'replace' && hasContent(blocks) || row.change === 'omit' && template.omitEmptyEditorialSections
      && blocks.length === 0 && sources.length === 0, 'page_rubric_selection_invalid', 'Der geprüfte Änderungsauftrag passt zu keiner übernehmbaren Rubrik.', 400);
    Object.assign(section, { requested: row.change === 'replace', blocks, sources });
  }
  return editable;
}
