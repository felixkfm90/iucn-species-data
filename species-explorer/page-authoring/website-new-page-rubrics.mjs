import { includePageSection } from './compose.mjs';
import { currentPageSectionId } from './model.mjs';
import { getPageTemplate } from './templates.mjs';
import { SPECIES_RUBRICS, speciesRubricId } from '../shared-project/species-rubrics.mjs';

/** Identify the managed rubrics the proposed page would actually send to Squarespace. */
export function websiteNewPageRubrics(document) {
  const template = getPageTemplate(document.templateId);
  const ids = new Set(document.sections.filter(section => section.kind === 'editorial' && includePageSection(template, section))
    .flatMap(section => [currentPageSectionId(section), speciesRubricId(section.title)]));
  return SPECIES_RUBRICS.filter(({ id }) => ids.has(id));
}
