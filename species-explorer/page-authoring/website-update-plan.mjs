import { check, clone, fingerprint } from './contract.mjs';
import { currentPageSectionId, hasContent, normalizeBlocks } from './model.mjs';
import { getPageTemplate } from './templates.mjs';
import { reviewExistingWebsiteUpdate } from './website-update-review.mjs';
import { websiteRubricEdit, websiteRubricOutsideMarkup, websiteRubricSpan } from './website-text-rubric-span.mjs';
import { SPECIES_RUBRICS, speciesRubricId, validateSpeciesRubrics } from '../shared-project/species-rubrics.mjs';

const rubrics = new Map(SPECIES_RUBRICS.map(rubric => [rubric.id, rubric.title]));
const blockIdPattern = /^block-(?:[a-f0-9]{20}|[a-f0-9]{24}|yui_3_17_2_1_[0-9]{13}_[0-9]{1,12})$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const normalizedLine = value => value.replace(/\s+/gu, ' ').trim();
const collapsedHtmlSpace = value => value.replace(/[\t\n\f\r ]+/gu, ' ').replace(/^ | $/gu, '');

function comparableRubricBlocks(blocks) {
  return blocks.map(block => block.items
    ? { ...block, items: block.items.map(collapsedHtmlSpace) }
    : { ...block, text: collapsedHtmlSpace(block.text) });
}

function approvedRubric(section) {
  const storedId = currentPageSectionId(section), titleId = speciesRubricId(section.title);
  return rubrics.has(storedId) ? storedId : titleId;
}

function editorialOutline(blocks) {
  return blocks.flatMap(block => {
    if (['numbered-list', 'bullet-list'].includes(block.type)) return block.items.map(normalizedLine).filter(Boolean)
      .map(text => ({ type: 'list-item', text }));
    const text = normalizedLine(block.text);
    if (!text) return [];
    return [block.type === 'heading' ? { type: 'heading', level: block.level, text } : { type: 'paragraph', text }];
  });
}

function publishedRubricSections(sections, rubricId) {
  const topLevel = section => section.heading && (section.level ?? 4) <= 4;
  const spans = [];
  for (const [index, section] of sections.entries()) {
    if (!topLevel(section) || speciesRubricId(section.heading) !== rubricId) continue;
    const following = sections.slice(index + 1), boundary = following.findIndex(topLevel);
    const parts = [section, ...(boundary < 0 ? following : following.slice(0, boundary))];
    spans.push(parts.flatMap(part => [
      ...(part.heading ? [{ type: 'heading', level: part.level ?? 4, text: part.heading }] : []), ...part.blocks,
    ]));
  }
  return spans;
}

function eligibleBlock(target, rubricId, published) {
  const candidates = target.textBlocks.flatMap(block => {
    const span = block.observedMarkupSupported === true && websiteRubricSpan(block.blocks, rubricId);
    return span ? [{ block, span }] : [];
  });
  if (candidates.length > 1) return { code: 'rubric-block-ambiguous' };
  const { block, span } = candidates[0] ?? {};
  if (!block || typeof block.blockId !== 'string' || !blockIdPattern.test(block.blockId)
      || typeof block.markupFingerprint !== 'string' || !digestPattern.test(block.markupFingerprint)) return { code: 'rubric-block-unqualified' };
  if (target.textBlocks.filter(item => item.blockId === block.blockId).length !== 1) return { code: 'rubric-block-ambiguous' };
  if (websiteRubricOutsideMarkup(block.blocks, rubricId, block.elementFingerprints) === undefined) return { code: 'rubric-block-unqualified' };
  // The public article parser also sees adjacent native blocks. A continuation
  // outside the candidate would make replacing this whole rubric incomplete.
  if (fingerprint(editorialOutline(span.blocks)) !== fingerprint(editorialOutline(published))) return { code: 'rubric-split-across-blocks' };
  return { block, span };
}

function assessRubric({ target, document, rubricsState, rubricId, title }) {
  const approved = document.sections.filter(section => section.kind === 'editorial' && approvedRubric(section) === rubricId);
  const published = publishedRubricSections(target.observation.sections, rubricId);
  const overlay = rubricsState[rubricId];
  const [section] = approved;
  if (approved.length > 1 || published.length > 1) return { code: 'rubric-heading-ambiguous' };
  if (overlay && overlay.state !== 'active') {
    if (!published.length) return {};
    const manual = { code: 'rubric-removal-requires-layout' };
    if (!section || hasContent(section.blocks) || section.sources.length || !getPageTemplate(document.templateId).omitEmptyEditorialSections
        || (section.requested && !document.emptyConfirmations?.[section.id])) return manual;
    const approvedTitleId = speciesRubricId(section.title);
    if (approvedTitleId && approvedTitleId !== rubricId) return { code: 'rubric-heading-ambiguous' };
    const binding = eligibleBlock(target, rubricId, published[0]);
    if (binding.code) return binding;
    const { block, span } = binding, after = clone([...block.blocks.slice(0, span.start), ...block.blocks.slice(span.end)]);
    if (websiteRubricEdit(block.blocks, after, rubricId)?.kind !== 'remove') return manual;
    return { operation: { rubricId, title, blockId: block.blockId, markupFingerprint: block.markupFingerprint,
      before: clone(block.blocks), after } };
  }
  if (!section || !hasContent(section.blocks)) return published.length ? { code: 'rubric-removal-requires-layout' } : {};
  if (!published.length) return { code: 'rubric-addition-requires-layout' };
  const approvedTitleId = speciesRubricId(section.title);
  if (approvedTitleId && approvedTitleId !== rubricId) return { code: 'rubric-heading-ambiguous' };
  if (section.sources.length) return { code: 'rubric-sources-require-manual-update' };
  const binding = eligibleBlock(target, rubricId, published[0]);
  if (binding.code) return binding;
  const { block, span } = binding;
  const [heading] = span.blocks;
  const manualHeading = section.title === heading.text ? null : { id: `heading:${rubricId}`, label: `Überschrift ${title}`,
    before: [heading.text], after: [section.title] };
  const approvedBlocks = normalizeBlocks(section.blocks);
  // Ignore spacing collapsed by HTML rendering only when deciding whether the rubric changed.
  if (fingerprint(comparableRubricBlocks(span.blocks.slice(1))) === fingerprint(comparableRubricBlocks(approvedBlocks))) return { manualHeading };
  const after = clone([...block.blocks.slice(0, span.start + 1), ...approvedBlocks, ...block.blocks.slice(span.end)]);
  if (websiteRubricEdit(block.blocks, after, rubricId)?.kind !== 'replace') return { code: 'rubric-block-unqualified' };
  return { manualHeading, operation: { rubricId, title, blockId: block.blockId, markupFingerprint: block.markupFingerprint,
    before: clone(block.blocks), after } };
}

/** Prepare exact text changes to existing, individually identified Squarespace blocks. */
export function prepareExistingWebsiteTextUpdate({ target, document, editorialRubrics = {}, selectedRubricIds = [] }) {
  const rubricsState = validateSpeciesRubrics(editorialRubrics);
  const review = reviewExistingWebsiteUpdate({ target, document, editorialRubrics: rubricsState });
  check(typeof target.fingerprint === 'string' && digestPattern.test(target.fingerprint) && Array.isArray(target.textBlocks),
    'website_update_target_changed', 'Die öffentliche Artseite besitzt keine bestätigte Textblockbeobachtung.', 409);
  const schemaVersion = 1, targetBinding = { ...review.target, fingerprint: target.fingerprint };
  const eligible = [], blockers = [], headings = [];
  for (const { id: rubricId, title } of SPECIES_RUBRICS) {
    const assessment = assessRubric({ target, document, rubricsState, rubricId, title });
    if (assessment.operation) eligible.push(assessment.operation);
    if (assessment.code) blockers.push({ rubricId, title, code: assessment.code });
    if (assessment.manualHeading) headings.push(assessment.manualHeading);
  }

  const standardSectionChanges = new Map([...rubrics.keys()].map(id => [`section:${id}:1`, id]));
  const headedRubrics = new Set(headings.map(heading => heading.id.slice('heading:'.length)));
  const automaticRubrics = new Map(eligible.map(item => [item.rubricId, item]));
  const manualChanges = review.changes.filter(({ id }) => !automaticRubrics.has(standardSectionChanges.get(id))
    && !headedRubrics.has(standardSectionChanges.get(id)));
  manualChanges.push(...headings);

  const selected = new Set(), selectedBlocks = new Set(), selectionBlockers = [];
  if (!Array.isArray(selectedRubricIds) || selectedRubricIds.length > SPECIES_RUBRICS.length) {
    selectionBlockers.push({ rubricId: null, title: 'Rubrikauswahl', code: 'rubric-selection-invalid' });
  } else {
    for (const rubricId of selectedRubricIds) {
      const title = rubrics.get(rubricId);
      const operation = automaticRubrics.get(rubricId);
      if (!title) selectionBlockers.push({ rubricId: null, title: 'Rubrikauswahl', code: 'rubric-selection-unknown' });
      else if (selected.has(rubricId)) selectionBlockers.push({ rubricId, title, code: 'rubric-selection-duplicate' });
      else if (!operation) selectionBlockers.push(blockers.find(item => item.rubricId === rubricId)
        || { rubricId, title, code: 'rubric-no-qualified-change' });
      else if (selectedBlocks.has(operation.blockId)) selectionBlockers.push({ rubricId, title, code: 'rubrics-share-native-block' });
      if (title) selected.add(rubricId);
      if (operation) selectedBlocks.add(operation.blockId);
    }
  }
  const applicable = selected.size > 0 && selectionBlockers.length === 0;
  const operations = applicable ? eligible.filter(item => selected.has(item.rubricId)) : [];
  const planFingerprint = fingerprint({ schemaVersion, target: targetBinding, operations });
  return { schemaVersion, target: targetBinding, applicable, eligible, operations, blockers, selectionBlockers,
    manualChanges, planFingerprint };
}
