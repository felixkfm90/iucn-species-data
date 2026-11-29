// Split the generated stylesheet at rule boundaries, leaving the declarations
// (including native nested mobile rules) byte-for-byte intact.
function rules(source) {
  const result = [];
  let start = 0, opening = null, depth = 0, quote = null;
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (quote) {
      if (character === "\\") index++;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") { quote = character; continue; }
    if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      if (end < 0) return null;
      index = end + 1;
      continue;
    }
    if (character === "{") {
      if (depth++ === 0) opening = index;
    } else if (character === "}") {
      if (depth === 0) return null;
      if (--depth === 0) {
        const selector = source.slice(start, opening).trim();
        if (!selector) return null;
        result.push({ selector, body: source.slice(opening + 1, index) });
        start = index + 1;
      }
    }
  }
  return depth === 0 && !quote && !source.slice(start).trim() ? result : null;
}

const desktop = "@media (min-width: 768px)";
const cellDeclaration = /^\s*grid-area:\s*([1-9]\d{0,3})\s*\/\s*([1-9]\d{0,3})\s*\/\s*([1-9]\d{0,3})\s*\/\s*([1-9]\d{0,3})\s*;/u;
const cellRemainder = /^\s*z-index:\s*\d+\s*;\s*(?:@media \(max-width: 767px\)\s*\{\s*\}\s*)?$/u;
const cellAlignment = /^\s*(?:justify-content|align-items):\s*(?:flex-start|flex-end|center|stretch)\s*;\s*$/u;
const cellMobileOverrides = "@media screen and (max-width: 767px)";

/** A native cell can carry styles of its own. Ignore it only if those styles stay inside that cell. */
export function fluidCellStylesAreScoped(source, blockId, cellClass) {
  if (typeof source !== "string" || source.length > 32 * 1024) return false;
  const owned = new Set([`#${blockId}`, `#${blockId} .sqs-html-content`, `.${cellClass}`]);
  const local = ({ selector, body }) => owned.has(selector) && !/[{}@\\]/u.test(body);
  return rules(source)?.every(rule => rule.selector === cellMobileOverrides
    ? rules(rule.body)?.every(local) : local(rule)) === true;
}

/** Ignore only the generated rules exclusively owned by the selected cell. */
export function observeFluidGridStyles(source, gridClass, cellClass) {
  if (typeof source !== "string" || source.length > 256 * 1024) return null;
  const selected = `.${cellClass}`;
  const blockId = cellClass.slice(3);
  const owned = new Set([selected, `${selected} .sqs-block`, `${selected} .sqs-block-alignment-wrapper`]);
  const base = rules(source);
  if (!base) return null;
  const areas = { mobile: null, desktop: null };

  function measure(entries, viewport) {
    const retained = [];
    const seen = new Set();
    for (const { selector, body } of entries) {
      if (selector === desktop && viewport === "mobile") {
        const nested = rules(body);
        const remainder = nested && measure(nested, "desktop");
        if (!remainder) return null;
        if (remainder.length) retained.push([selector, remainder]);
      } else if (owned.has(selector)) {
        if (seen.has(selector) || body.includes(blockId)) return null;
        seen.add(selector);
        if (selector === selected) {
          const match = cellDeclaration.exec(body);
          if (!match || !cellRemainder.test(body.slice(match[0].length))) return null;
          const area = match.slice(1).map(Number);
          if (areas[viewport] || area[0] >= area[2] || area[1] >= area[3]) return null;
          areas[viewport] = area;
        } else if (!cellAlignment.test(body)) return null;
      } else {
        if (selector.includes(blockId) || body.includes(blockId)) return null;
        retained.push([selector, body]);
      }
    }
    return seen.size && !seen.has(selected) ? null : retained;
  }

  const retained = measure(base, "mobile");
  if (!retained || Boolean(areas.mobile) !== Boolean(areas.desktop)) return null;
  const gridRule = entry => entry[0] === `.${gridClass}` && /\bgrid-template-rows\s*:/u.test(entry[1]);
  if (retained.filter(gridRule).length !== 1 || retained.filter(entry => entry[0] === desktop
      && entry[1].filter(gridRule).length === 1).length !== 1) return null;
  return { areas: areas.mobile ? areas : null, retained };
}
