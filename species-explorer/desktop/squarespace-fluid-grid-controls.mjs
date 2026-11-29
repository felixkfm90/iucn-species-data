/** Serialized into the Squarespace administration frame. Observes native controls without changing the DOM. */
export function squarespaceFluidGridControlsDom({ operation, pageUrl, sectionId, openedAtEpoch } = {}) {
  const triggerOperation = operation === "fluid-section-settings-trigger";
  if (!triggerOperation && operation !== "fluid-section-row-count") return null;
  if (!/^[a-f0-9]{24}$/.test(sectionId || "")) return null;

  const admin = "https://vanilla-gerbil-jwnp.squarespace.com";
  const pageOrigins = [admin, "https://www.fnwildlifetravel.de", "https://fnwildlifetravel.de"];
  const sectionSelector = "[data-section-id]";
  const wrapperSelector = 'div[data-test="section-editor-ui"]';
  const triggerSelector = 'button[data-test="toolbar-button-settings"][aria-label="Open Section Settings"]';
  const fieldSelector = 'input[type="number"][aria-label="Zeilenanzahl"]';
  const all = (root, selector) => [...root.querySelectorAll(selector)];

  const pagePath = value => {
    if (typeof value !== "string" || !value) return null;
    try {
      const url = new URL(value, document.baseURI);
      return pageOrigins.includes(url.origin) && !url.username && !url.password && !url.search && !url.hash
        ? url.pathname : null;
    } catch { return null; }
  };
  const path = pagePath(pageUrl);
  if (document.URL !== `${admin}/config/pages` || !path || path === "/" || path === "/config/pages") return null;

  function visible(node) {
    if (!node?.getClientRects().length) return false;
    for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      if (ancestor.hidden || ancestor.inert || ancestor.getAttribute("aria-hidden") === "true"
          || style.display === "none" || ["hidden", "collapse"].includes(style.visibility)
          || Number(style.opacity) === 0 || style.contentVisibility === "hidden") return false;
    }
    return true;
  }
  const frames = all(document, "iframe#sqs-site-frame");
  const [frame] = frames;
  if (frames.length !== 1 || !frame.getClientRects().length || pagePath(frame.src) !== path
      || triggerOperation && !visible(frame)) return null;

  function sectionFor(node) {
    const nearest = node.closest(sectionSelector);
    if (nearest) return nearest.getAttribute("data-section-id");
    const wrapper = node.closest(wrapperSelector);
    if (!wrapper) return null;
    const sections = all(wrapper, sectionSelector).filter(section => section.closest(wrapperSelector) === wrapper && visible(section));
    const ids = new Set(sections.map(section => section.getAttribute("data-section-id")));
    return ids.size === 1 ? ids.values().next().value : false;
  }
  function enabled(node) {
    return !node.disabled && !node.matches(":disabled") && node.getAttribute("disabled") === null
      && !node.closest('[aria-disabled="true"]');
  }
  const { clientWidth: width, clientHeight: height } = document.documentElement;
  const epoch = performance.timeOrigin;
  if (![width, height, epoch].every(value => Number.isFinite(value) && value > 0)) return null;
  function clickPoint(node, acceptsHit) {
    const { left, top, right, bottom } = node.getBoundingClientRect();
    if (![left, top, right, bottom].every(Number.isFinite) || left < 0 || top < 0
        || left >= right || top >= bottom || right > width || bottom > height) return null;
    const point = { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) };
    const hit = document.elementFromPoint(point.x, point.y);
    return hit && acceptsHit(hit) ? point : null;
  }

  const fields = all(document, fieldSelector).filter(visible);
  const dialogs = all(document, '[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open]').filter(visible);
  const triggers = all(document, triggerSelector).filter(button => visible(button) && sectionFor(button) === sectionId);
  if (triggerOperation) {
    const [trigger] = triggers;
    if (triggers.length !== 1 || !enabled(trigger) || fields.length || dialogs.length
        || trigger.getAttribute("aria-expanded") === "true") return null;
    const point = clickPoint(trigger, hit => hit.closest('button,input,a,select,textarea,[role="button"]') === trigger);
    return point ? { point, viewport: { width, height }, epoch } : null;
  }

  function belongsToTrigger(field, fieldId) {
    const fieldSection = sectionFor(field);
    if (fieldSection !== null) return fieldSection === sectionId;
    const [trigger] = triggers;
    if (triggers.length > 1) return false;
    const expanded = trigger?.getAttribute("aria-expanded");
    const controlledId = trigger?.getAttribute("aria-controls");
    if (expanded === "false") return false;
    if (expanded === "true" && controlledId) {
      if (!/^[A-Za-z0-9_:-]{1,120}$/.test(controlledId)) return false;
      const panels = all(document, `[id="${controlledId}"]`);
      return panels.length === 1 && visible(panels[0]) && panels[0].contains(field);
    }
    // The settings popover can live outside the section toolbar's DOM. The caller
    // may pass this epoch only after it has clicked the previously verified trigger.
    return openedAtEpoch === epoch && /^StringField-[1-9]\d{0,5}$/.test(fieldId)
      && dialogs.length === 1 && dialogs[0].getAttribute("role") === "dialog" && dialogs[0].contains(field);
  }
  const [field] = fields;
  const fieldId = field?.getAttribute("id");
  if (fields.length !== 1 || !/^[A-Za-z0-9_:-]{1,120}$/.test(fieldId || "")
      || all(document, `[id="${fieldId}"]`).length !== 1 || !belongsToTrigger(field, fieldId) || !enabled(field) || field.readOnly
      || field.getAttribute("readonly") !== null || field.getAttribute("aria-readonly") === "true"
      || field.getAttribute("aria-invalid") === "true" || field.validity?.valid !== true
      || dialogs.length > 1 || dialogs.length === 1 && !dialogs[0].contains(field)) return null;
  const minText = field.getAttribute("min"), max = 10_000;
  const min = /^[1-9]\d{0,4}$/.test(minText || "") ? Number(minText) : null;
  const step = field.getAttribute("step");
  const value = field.valueAsNumber;
  if (min === null || min > max || field.getAttribute("max") !== String(max)
      || step !== null && step !== "1" || !Number.isSafeInteger(value) || value < min || value > max
      || field.value !== String(value)) return null;
  const point = clickPoint(field, hit => hit === field);
  const focused = document.activeElement === field;
  return point ? { point, viewport: { width, height }, epoch, fieldId, value, min, max, focused } : null;
}
