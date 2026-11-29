import { check, fingerprint, sourceBinding } from './contract.mjs';
import { hasContent, normalizeBlocks } from './model.mjs';
import { projectLegacySpeciesSections, projectStructuredSpeciesSections, speciesRubricId } from '../shared-project/species-rubrics.mjs';

function plainParagraphs(text) {
  return text.replace(/\r\n?/gu, '\n').split(/\n(?:[\t ]*\n)+/u)
    .filter(part => part.trim()).map(part => ({ type: 'paragraph', text: part }));
}

/** Copy the visible, applicable rubrics from a validated shared species into a new draft. */
export function websiteNewPageTexts(record, template) {
  const targets = new Map(template.sections.filter(section => section.kind === 'editorial')
    .map(({ id, title }) => [speciesRubricId(title), id]));
  const rich = record.schemaVersion === 2;
  const originals = new Set(record.editorial.sections);
  const projected = rich ? projectStructuredSpeciesSections(record) : projectLegacySpeciesSections(record);
  const groups = new Map();
  for (const section of projected) {
    const editorial = rich ? section.kind === 'editorial' : section.id !== record.editorial.generalSectionId;
    const target = editorial && targets.get(speciesRubricId(section.title));
    if (!target) continue;
    const group = groups.get(target) ?? { blocks: [], sources: [] };
    if (!rich) group.blocks.push(...plainParagraphs(section.text));
    // A new structured section from the projector represents an active plain-text rubric override.
    else if (!originals.has(section)) group.blocks.push(...plainParagraphs(section.blocks[0].text));
    else group.blocks.push(...section.blocks);
    if (rich) group.sources.push(...section.sources);
    groups.set(target, group);
  }
  const texts = new Map();
  for (const [id, { blocks, sources }] of groups) {
    if (!hasContent(blocks)) continue;
    const uniqueSources = [...new Map(sources.map(source => [fingerprint(source), sourceBinding(source)])).values()];
    const title = template.sections.find(section => section.id === id).title;
    check(blocks.length <= 300 && uniqueSources.length <= 30, 'page_seed_too_large',
      `Für „${title}“ sind zu viele Textblöcke oder Quellen für einen Artseitenabschnitt vorhanden. Der vollständige Text und seine Quellen bleiben im Artbestand erhalten.`, 409);
    texts.set(id, { blocks: normalizeBlocks(blocks), sources: uniqueSources });
  }
  return texts;
}
