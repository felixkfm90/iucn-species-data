import { isProxy } from 'node:util/types';
import { normalizeWebsitePageUrl, websiteTextBlockIdentity } from '../website-alt-parser.mjs';
import { SPECIES_RUBRICS, speciesRubricId } from '../shared-project/species-rubrics.mjs';
import { check, fingerprint } from './contract.mjs';
import { websiteRubricEdit, websiteRubricEditOutsideMarkup } from './website-text-rubric-span.mjs';

const baselineKeys = ['schemaVersion', 'url', 'collectionId', 'planFingerprint', 'beforeFingerprint', 'unchangedFingerprint',
  'regionalOverviewObserved', 'selectedBlocks', 'baselineHash'];
const rubricIds = new Set(SPECIES_RUBRICS.map(({ id }) => id));
const blockIdPattern = /^block-(?:[a-f0-9]{20}|[a-f0-9]{24}|yui_3_17_2_1_[0-9]{13}_[0-9]{1,12})$/u;
const pathPattern = /^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const equal = (left, right) => fingerprint(left) === fingerprint(right);
const bound = condition => check(condition, 'website_update_readback_binding',
  'Die öffentliche Rückprüfung gehört nicht eindeutig zum geprüften Website-Textplan.', 409);
const complete = condition => check(condition, 'website_update_readback_incomplete',
  'Die öffentliche Seite konnte nicht vollständig für die Rückprüfung gelesen werden.', 409);
const matches = condition => check(condition, 'website_update_readback_mismatch',
  'Die öffentliche Seite entspricht noch nicht exakt der freigegebenen Textänderung und den übrigen geprüften Inhalten.', 409);

function validUrl(url) {
  try { return normalizeWebsitePageUrl(url) === url && pathPattern.test(new URL(url).pathname); }
  catch { return false; }
}

/** Compare two fresh, identity-bound public observations for a whole-cell removal. */
export function verifyWebsiteStandaloneRubricRemoval(before, after) {
  const original = before?.fluidGrid, current = after?.fluidGrid;
  const observed = original?.selected;
  const isArea = area => Array.isArray(area) && area.length === 4
    && area.every(value => Number.isInteger(value) && value > 0 && value <= 9999)
    && area[0] < area[2] && area[1] < area[3];
  bound(validUrl(before?.url) && before.url === after?.url && typeof before.collectionId === 'string'
    && /^[a-f0-9]{24}$/u.test(before.collectionId) && before.collectionId === after.collectionId
    && original?.schemaVersion === 1 && current?.schemaVersion === 1
    && typeof original.sectionId === 'string' && /^[a-f0-9]{24}$/u.test(original.sectionId) && original.sectionId === current.sectionId
    && typeof original.blockId === 'string' && blockIdPattern.test(original.blockId) && original.blockId === current.blockId);
  const originalBlocks = Array.isArray(before.textBlocks) && before.textBlocks.filter(block => block?.blockId === original.blockId);
  complete(originalBlocks?.length === 1 && originalBlocks[0].observedMarkupSupported === true
    && rubricIds.has(observed?.rubricId) && digest(observed.markupFingerprint) && originalBlocks[0].markupFingerprint === observed.markupFingerprint
    && speciesRubricId(originalBlocks[0].blocks?.[0]?.text) === observed.rubricId
    && isArea(observed.mobile) && isArea(observed.desktop) && Array.isArray(after.textBlocks));
  matches(current.selected === null && !after.textBlocks.some(block => block?.blockId === current.blockId)
    && digest(original.outsideFingerprint) && original.outsideFingerprint === current.outsideFingerprint
    && typeof before.browserTitle === 'string' && before.browserTitle === after.browserTitle
    && equal(before.regionOverview ?? null, after.regionOverview ?? null));
}

function planBinding(plan) {
  const { schemaVersion, target, operations, planFingerprint } = plan ?? {};
  bound(schemaVersion === 1 && plan.applicable === true && target && validUrl(target.url)
    && typeof target.collectionId === 'string' && /^[a-f0-9]{24}$/u.test(target.collectionId)
    && digest(target.fingerprint) && digest(planFingerprint)
    && Array.isArray(operations) && operations.length > 0 && operations.length <= rubricIds.size);
  const byRubric = new Map(), byBlock = new Map(), selectedBlocks = [];
  for (const operation of operations) {
    const { rubricId, blockId, markupFingerprint, before, after } = operation ?? {};
    bound(rubricIds.has(rubricId) && !byRubric.has(rubricId) && typeof blockId === 'string' && blockIdPattern.test(blockId)
      && !byBlock.has(blockId) && digest(markupFingerprint));
    const edit = websiteRubricEdit(before, after, rubricId);
    bound(edit);
    byRubric.set(rubricId, edit);
    byBlock.set(blockId, { operation, edit });
    selectedBlocks.push({ rubricId, blockId, markupFingerprint, beforeHash: fingerprint(before), afterHash: fingerprint(after) });
  }
  bound(planFingerprint === fingerprint({ schemaVersion, target, operations }));
  return { target, planFingerprint, byRubric, byBlock, selectedBlocks };
}

function trustedTarget(value, expected) {
  const { url, collectionId, browserTitle, fingerprint: observed, observation, textBlocks, regionOverview, heroSource } = value ?? {};
  bound(url === expected.url && collectionId === expected.collectionId);
  complete(digest(observed) && typeof browserTitle === 'string' && observation?.url === url
    && typeof observation.title === 'string' && typeof observation.parentPath === 'string'
    && Array.isArray(observation.introduction) && Array.isArray(observation.sections) && Array.isArray(observation.images)
    && Array.isArray(observation.warnings) && observation.presentation && Object.hasOwn(observation.presentation, 'hero')
    && Object.hasOwn(observation.presentation, 'overview') && Array.isArray(textBlocks) && textBlocks.length > 0
    && (regionOverview === null || regionOverview && typeof regionOverview === 'object'));
  const includesHeroSource = Object.hasOwn(value, 'heroSource');
  if (includesHeroSource) complete(heroSource === null || heroSource && typeof heroSource.source === 'string'
    && [heroSource.x, heroSource.y].every(point => Number.isFinite(point) && point >= 0 && point <= 1));
  bound(observed === fingerprint({ url, collectionId, browserTitle, observation, textBlocks: textBlocks.map(websiteTextBlockIdentity),
    ...(includesHeroSource && { heroSource }) }));
  return value;
}

const textLine = value => value.replace(/\s+/gu, ' ').trim();

// The article parser groups visible list items into lists without retaining the
// numbering mode. The native block comparison below retains that exact mode.
function articleOutline(blocks) {
  return blocks.flatMap(block => {
    if (block.type === 'bullet-list' || block.type === 'numbered-list') {
      return block.items.map(textLine).filter(Boolean).map(text => ({ type: 'list-item', text }));
    }
    const text = textLine(block.text);
    if (!text) return [];
    return [block.type === 'heading' ? { type: 'heading', level: block.level, text } : { type: 'paragraph', text }];
  });
}

function unchangedArticleSections(sections, binding, phase) {
  const found = new Set(), unchanged = [];
  complete(sections.every(section => section && (section.heading === null || typeof section.heading === 'string') && Array.isArray(section.blocks)));
  const headingAtTop = section => section.heading && section.level <= 4;
  for (let index = 0; index < sections.length; index++) {
    const section = sections[index], rubricId = section.level === 4 ? speciesRubricId(section.heading) : undefined;
    const edit = binding.byRubric.get(rubricId);
    if (!edit) { unchanged.push(section); continue; }
    matches(edit[phase].length > 0 && !found.has(rubricId));
    found.add(rubricId);
    const outline = [];
    do {
      const { heading, level, blocks } = sections[index];
      if (heading) outline.push({ type: 'heading', level, text: heading });
      outline.push(...blocks);
      index++;
    } while (index < sections.length && !headingAtTop(sections[index]));
    index--;
    matches(equal(articleOutline(outline), articleOutline(edit[phase])));
    // Preserve historical replacement fingerprints. Structural edits have no
    // article entry on one side, and their position is bound by the native block.
    if (edit.kind === 'replace') unchanged.push({ selectedRubric: rubricId });
  }
  matches(found.size === [...binding.byRubric.values()].filter(edit => edit[phase].length > 0).length);
  return unchanged;
}

function unchangedNativeBlocks(textBlocks, binding, phase) {
  const found = new Set();
  const unchanged = textBlocks.map(block => {
    complete(block && Array.isArray(block.blocks) && (block.blockId === null || typeof block.blockId === 'string' && blockIdPattern.test(block.blockId))
      && typeof block.observedMarkupSupported === 'boolean' && digest(block.markupFingerprint));
    const selected = binding.byBlock.get(block.blockId);
    if (!selected) return websiteTextBlockIdentity(block);
    const { operation, edit } = selected;
    matches(!found.has(block.blockId) && block.observedMarkupSupported === true && equal(block.blocks, operation[phase])
      && (phase === 'before' ? block.markupFingerprint === operation.markupFingerprint : block.markupFingerprint !== operation.markupFingerprint));
    const outsideMarkup = websiteRubricEditOutsideMarkup(block.blocks, edit, phase, block.elementFingerprints);
    matches(outsideMarkup !== undefined);
    found.add(block.blockId);
    return { selectedNativeBlock: block.blockId, ...(outsideMarkup !== null && { outsideMarkup }) };
  });
  matches(found.size === binding.byBlock.size);
  return unchanged;
}

function unchangedFingerprint(value, binding, phase) {
  const { fingerprint: _observed, textBlocks, observation, ...outsideArticle } = value;
  const { sections, ...aroundRubrics } = observation;
  return fingerprint({ outsideArticle, aroundRubrics, sections: unchangedArticleSections(sections, binding, phase),
    textBlocks: unchangedNativeBlocks(textBlocks, binding, phase) });
}

/** Retain only hashes and IDs so a later read-only verification can resume. */
export function buildWebsiteUpdateReadbackBaseline({ before, plan }) {
  const binding = planBinding(plan), source = trustedTarget(before, binding.target);
  bound(source.fingerprint === binding.target.fingerprint);
  const body = { schemaVersion: 1, url: source.url, collectionId: source.collectionId, planFingerprint: binding.planFingerprint,
    beforeFingerprint: source.fingerprint, unchangedFingerprint: unchangedFingerprint(source, binding, 'before'),
    regionalOverviewObserved: source.regionOverview !== null, selectedBlocks: binding.selectedBlocks };
  return { ...body, baselineHash: fingerprint(body) };
}

function checkBaseline(value, binding) {
  bound(value && typeof value === 'object' && !isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === baselineKeys.length && baselineKeys.every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
    }) && value.schemaVersion === 1
    && value.url === binding.target.url && value.collectionId === binding.target.collectionId
    && value.planFingerprint === binding.planFingerprint && value.beforeFingerprint === binding.target.fingerprint
    && digest(value.unchangedFingerprint) && typeof value.regionalOverviewObserved === 'boolean'
    && Array.isArray(value.selectedBlocks) && equal(value.selectedBlocks, binding.selectedBlocks));
  const { baselineHash, ...body } = value;
  bound(digest(baselineHash) && baselineHash === fingerprint(body));
}

/** Validate a fresh public observation. This never certifies an editor-side acknowledgement. */
export function verifyWebsiteUpdateReadback({ before, baseline, after, plan }) {
  bound((before === undefined) !== (baseline === undefined));
  const binding = planBinding(plan);
  const source = baseline ?? buildWebsiteUpdateReadbackBaseline({ before, plan });
  checkBaseline(source, binding);
  const current = trustedTarget(after, binding.target);
  matches(unchangedFingerprint(current, binding, 'after') === source.unchangedFingerprint
    && source.regionalOverviewObserved === (current.regionOverview !== null));
  const body = { schemaVersion: 1, url: current.url, collectionId: current.collectionId, planFingerprint: binding.planFingerprint,
    beforeFingerprint: source.beforeFingerprint, afterFingerprint: current.fingerprint, unchangedFingerprint: source.unchangedFingerprint,
    regionalOverviewObserved: source.regionalOverviewObserved,
    selectedBlocks: source.selectedBlocks.map(({ rubricId, blockId, afterHash }) => ({ rubricId, blockId, afterHash })) };
  return { ...body, proofHash: fingerprint(body) };
}
