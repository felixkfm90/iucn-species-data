import { isDeepStrictEqual } from 'node:util';
import { text } from './contract.mjs';
import { hasContent, normalizeBlocks } from './model.mjs';
import { speciesRubricId } from '../shared-project/species-rubrics.mjs';

const topHeading = block => block?.type === 'heading' && [1, 2, 3, 4].includes(block.level);

/** The editable body ends at the next heading on the same or a higher level. */
export function websiteRubricSpan(blocks, rubricId) {
  if (!rubricId || !Array.isArray(blocks) || blocks.length > 300) return null;
  const headings = blocks.flatMap((block, index) => topHeading(block) && speciesRubricId(block.text) === rubricId ? [index] : []);
  const [start] = headings;
  if (headings.length !== 1 || blocks[start].level !== 4) return null;
  const boundary = blocks.findIndex((block, index) => index > start && topHeading(block));
  const end = boundary < 0 ? blocks.length : boundary;
  return { start, end, blocks: blocks.slice(start, end) };
}

/** Standalone operations retain their original proof. Grouped edits bind all markup outside the body. */
export function websiteRubricOutsideMarkup(blocks, rubricId, elementFingerprints) {
  const span = websiteRubricSpan(blocks, rubricId);
  if (!span) return undefined;
  if (span.start === 0 && span.end === blocks.length) return null;
  if (!Array.isArray(elementFingerprints) || elementFingerprints.length !== blocks.length
      || !elementFingerprints.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash))) return undefined;
  return [...elementFingerprints.slice(0, span.start + 1), ...elementFingerprints.slice(span.end)];
}

function canonicalNativeBlocks(blocks) {
  try {
    return isDeepStrictEqual(blocks, blocks.map(block => topHeading(block)
      ? { type: 'heading', level: block.level, text: text(block.text, 100000) }
      : normalizeBlocks([block])[0]));
  } catch { return false; }
}

/** Check the whole native block and return only the selected rubric for the public comparison. */
export function websiteRubricReplacement(before, after, rubricId) {
  const original = websiteRubricSpan(before, rubricId), replacement = websiteRubricSpan(after, rubricId);
  if (!original || !replacement || !canonicalNativeBlocks(before) || !canonicalNativeBlocks(after)
      || !isDeepStrictEqual(original.blocks[0], replacement.blocks[0])
      || !hasContent(original.blocks.slice(1)) || !hasContent(replacement.blocks.slice(1))
      || isDeepStrictEqual(original.blocks, replacement.blocks)
      || !isDeepStrictEqual(before.slice(0, original.start), after.slice(0, replacement.start))
      || !isDeepStrictEqual(before.slice(original.end), after.slice(replacement.end))) return null;
  return { before: original.blocks, after: replacement.blocks };
}

function removeRubric(before, after, rubricId) {
  const span = websiteRubricSpan(before, rubricId);
  if (!span || !Array.isArray(after) || !canonicalNativeBlocks(before) || !canonicalNativeBlocks(after)
      || !hasContent(span.blocks.slice(1)) || !hasContent(after)
      || !isDeepStrictEqual(after, [...before.slice(0, span.start), ...before.slice(span.end)])) return null;
  return { kind: 'remove', grouped: true, before: span.blocks, after: [],
    beforeRange: { start: span.start, end: span.end }, afterRange: { start: span.start, end: span.start } };
}

/** Match an exact single-rubric transformation without rewriting surrounding native blocks. */
export function websiteRubricEdit(before, after, rubricId) {
  const replacement = websiteRubricReplacement(before, after, rubricId);
  if (replacement) {
    const prior = websiteRubricSpan(before, rubricId), next = websiteRubricSpan(after, rubricId);
    const grouped = prior.start > 0 || prior.end < before.length;
    return { kind: 'replace', ...replacement, grouped,
      beforeRange: { start: prior.start + Number(grouped), end: prior.end },
      afterRange: { start: next.start + Number(grouped), end: next.end } };
  }
  const removal = removeRubric(before, after, rubricId);
  if (removal) return removal;
  const reverse = removeRubric(after, before, rubricId);
  if (!reverse) return null;
  return { kind: 'insert', grouped: true, before: reverse.after, after: reverse.before,
    beforeRange: reverse.afterRange, afterRange: reverse.beforeRange };
}

export function websiteRubricEditOutsideMarkup(blocks, edit, phase, elementFingerprints) {
  if (!edit?.grouped) return edit ? null : undefined;
  if (!Array.isArray(blocks) || !Array.isArray(elementFingerprints) || elementFingerprints.length !== blocks.length
      || !elementFingerprints.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash))) return undefined;
  const range = phase === 'before' ? edit.beforeRange : edit.afterRange;
  return [...elementFingerprints.slice(0, range.start), ...elementFingerprints.slice(range.end)];
}
