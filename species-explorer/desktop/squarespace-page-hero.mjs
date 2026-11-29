import { identifySquarespacePageAsset } from "./squarespace-page-observation.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const normalizedPoint = value => [value.x, value.y].every(coordinate => Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 1);

export function bindSquarespaceHero(plan, mediaBindings) {
  const expected = plan.structure.presentation?.hero;
  if (!expected) return null;
  const matching = mediaBindings?.filter(binding => binding.usageId === expected.imageId) ?? [];
  const [binding] = matching;
  if (matching.length !== 1 || binding.assetId !== expected.assetId || binding.sha256 !== expected.sha256
      || binding.bytes !== expected.bytes || binding.mimeType !== expected.mimeType || !uuid.test(binding.cmsAssetId || "")
      || !normalizedPoint(expected)) {
    throw Object.assign(new Error("Das ausgewählte Titelbild stimmt nicht eindeutig mit einem bestätigten Upload überein."),
      { code: "SQUARESPACE_HERO_MEDIA_UNCONFIRMED", statusCode: 409 });
  }
  return { cmsAssetId: binding.cmsAssetId, x: expected.x, y: expected.y, sourceUrl: binding.sourceUrl ?? null };
}

export function matchesSquarespaceHeroFocus(expected, observed) {
  // The focal point is set with native screen input. Round-trip confirmation
  // allows at most half a percent of coordinate quantization.
  return normalizedPoint(observed) && Math.abs(observed.x - expected.x) <= 0.005 + Number.EPSILON
    && Math.abs(observed.y - expected.y) <= 0.005 + Number.EPSILON;
}

export function confirmSquarespaceHero(expected, observed) {
  if (!expected || !observed) return null;
  const asset = identifySquarespacePageAsset(observed.sourceUrl);
  if (asset.identity?.assetId !== expected.cmsAssetId || !matchesSquarespaceHeroFocus(expected, observed)) return null;
  return { cmsAssetId: expected.cmsAssetId, x: observed.x, y: observed.y };
}

/** Serialized into the bound preview frame. Confirms a dedicated first section. */
export function squarespaceHeroPreviewDom({ pageId, contentSectionId, heroSectionId } = {}) {
  if (!/^[a-f0-9]{24}$/.test(pageId || "") || document.body?.id !== `collection-${pageId}`) return null;
  const articles = [...document.querySelectorAll("main#page article")];
  if (articles.length !== 1) return null;
  const sections = [...articles[0].querySelectorAll("section[data-section-id]")];
  const [section, content] = sections;
  if (sections.length !== (contentSectionId === undefined ? 1 : 2)
      || !/^[a-f0-9]{24}$/.test(section?.getAttribute("data-section-id") || "")
      || heroSectionId !== undefined && section.getAttribute("data-section-id") !== heroSectionId
      || contentSectionId !== undefined && (section.getAttribute("data-section-id") === contentSectionId
        || content?.getAttribute("data-section-id") !== contentSectionId || section.contains(content))
      || section.getAttribute("data-sqsp-section") !== "fluid-engine"
      || section.querySelector(".fe-block,[data-block-id],[data-sqsp-block],video,iframe,canvas,object,embed")) return null;
  const backgrounds = [...section.querySelectorAll(":scope > .section-border > .section-background")];
  const images = [...section.querySelectorAll("img")];
  if (backgrounds.length !== 1 || images.length > 1) return null;
  if (!images.length) return { status: "empty" };
  const [image] = images;
  if (!backgrounds[0].contains(image)) return null;
  const value = image.getAttribute("data-image-focal-point"), sourceUrl = image.getAttribute("data-image") || image.getAttribute("data-src");
  if (typeof sourceUrl !== "string" || !sourceUrl || sourceUrl.length > 4096
      || !/^(?:0(?:\.\d+)?|1(?:\.0+)?),(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(value || "")) return null;
  const [x, y] = value.split(",").map(Number);
  return { status: "observed", sourceUrl, x, y };
}

/** Serialized into the administration frame. Locates controls without mutating the editor. */
export function squarespaceHeroControlsDom({ operation, pageUrl, sectionId, epoch, cmsAssetId, panelKey, fileName } = {}) {
  const admin = "https://vanilla-gerbil-jwnp.squarespace.com";
  const site = "https://www.fnwildlifetravel.de";
  const origins = [admin, site, "https://fnwildlifetravel.de"];
  if (document.URL !== `${admin}/config/pages` || !/^[a-f0-9]{24}$/.test(sectionId || "")) return null;
  const all = (scope, selector) => [...scope.querySelectorAll(selector)];
  const unique = nodes => nodes.length === 1 ? nodes[0] : null;
  const path = value => {
    try {
      const url = new URL(value);
      return origins.includes(url.origin) && !url.username && !url.password && !url.search && !url.hash ? url.pathname : null;
    } catch { return null; }
  };
  const frame = unique(all(document, "iframe#sqs-site-frame"));
  const currentPath = path(pageUrl);
  const now = performance.timeOrigin;
  if (!frame?.getClientRects().length || !currentPath || path(frame.src) !== currentPath
      || !Number.isFinite(now) || now <= 0 || epoch !== now) return null;

  const visible = (node, ignoreInert = false) => {
    if (!node?.getClientRects().length) return false;
    for (; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (node.hidden || !ignoreInert && (node.inert || node.getAttribute("aria-hidden") === "true") || style.display === "none"
          || ["hidden", "collapse"].includes(style.visibility) || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  const label = node => (node.getAttribute("aria-label") || node.textContent || "").trim().replace(/\s+/gu, " ");
  const buttonSelector = 'button,[role="tab"],[role="button"]';
  const named = (scope, names) => unique(all(scope, buttonSelector).filter(node => visible(node) && names.includes(label(node))));
  const enabled = node => !node.matches(":disabled") && node.getAttribute("disabled") === null && !node.closest('[aria-disabled="true"]');
  const { clientWidth: width, clientHeight: height } = document.documentElement;
  if (![width, height].every(value => Number.isFinite(value) && value > 0)) return null;
  function hit(node, x, y) {
    if (!node || !visible(node) || !enabled(node)) return null;
    const point = { x: Math.floor(x), y: Math.floor(y) };
    if (!(point.x >= 0 && point.x < width && point.y >= 0 && point.y < height)) return null;
    return node.contains(document.elementFromPoint(point.x, point.y)) ? point : null;
  }
  const target = node => {
    if (!node) return null;
    const bounds = node.getBoundingClientRect();
    const point = hit(node, (bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2);
    return point && { point, viewport: { width, height }, epoch: now };
  };
  function assetMatches(image) {
    try {
      const url = new URL(image.currentSrc || image.src || image.getAttribute("src"));
      if (url.origin !== "https://images.squarespace-cdn.com" || url.username || url.password || url.hash) return false;
      const prefixes = ["content/v1/67556be0338df718ea064210", "content/v2/namespaces/website/libraries/67556be0338df718ea064210",
        "content/67556be0338df718ea064210"];
      return prefixes.some(prefix => url.pathname.startsWith(`/${prefix}/${cmsAssetId}/`));
    } catch { return false; }
  }
  const scopeSelector = '[role="dialog"],dialog[open]';
  const dialogs = all(document, scopeSelector).filter(dialog => visible(dialog));
  const settingsLabel = ["Hintergrund", "Background"];
  const identity = panel => panel.getAttribute("data-modal-id") || panel.getAttribute("id");
  const pickerOpen = ["select-asset", "apply-asset", "search-asset"].includes(operation);
  const settingsPanels = all(document, scopeSelector).filter(dialog => visible(dialog, pickerOpen)
    && all(dialog, buttonSelector).some(node => visible(node, pickerOpen) && settingsLabel.includes(label(node))));
  const ownedPanel = unique(settingsPanels);
  if (!ownedPanel) return null;
  const observedKey = identity(ownedPanel);
  if (!/^[A-Za-z0-9_:-]{1,120}$/.test(observedKey || "") || panelKey !== undefined && panelKey !== observedKey) return null;
  const parentSection = ownedPanel.closest("[data-section-id]");
  if (parentSection && parentSection.getAttribute("data-section-id") !== sectionId) return null;
  const background = named(ownedPanel, settingsLabel);
  if (operation === "tab") {
    const point = dialogs.length === 1 && target(background);
    return point ? { ...point, panelKey: observedKey } : null;
  }
  if (panelKey === undefined) return null;
  if (operation === "asset-picker") {
    return dialogs.length === 1 ? target(named(ownedPanel, ["Aus Bibliothek auswählen", "Select from Library", "Aus Bibliothek hinzufügen"])) : null;
  }
  if (operation === "add-image") {
    const art = named(ownedPanel, ["Bild", "Image"]);
    return dialogs.length === 1 && (!art?.hasAttribute("aria-selected") || art.getAttribute("aria-selected") === "true")
      ? target(named(ownedPanel, ["Bild hinzufügen", "Add an image", "Add Image"])) : null;
  }
  if (operation === "image-mode") return dialogs.length === 1 ? target(named(ownedPanel, ["Bild", "Image"])) : null;
  if (pickerOpen) {
    const other = unique(dialogs.filter(dialog => dialog !== ownedPanel));
    if (!other || dialogs.length > 2) return null;
    if (operation === "search-asset") {
      const search = unique(all(other, 'input[type="text"][data-test="asset-search-field"][role="combobox"]').filter(node => visible(node)));
      if (!search || !/^[a-z0-9][a-z0-9_.-]{1,159}\.(?:png|jpe?g|webp)$/i.test(fileName || "")
          || search.readOnly || search.value !== "" && search.value !== fileName) return null;
      const point = target(search);
      return point ? { ...point, empty: search.value === "", focused: document.activeElement === search } : null;
    }
    const assets = all(other, '[data-test="asset-item"]').filter(node => visible(node)
      && all(node, "img").filter(image => visible(image) && assetMatches(image)).length === 1);
    const card = unique(assets);
    if (!card) return null;
    const selected = card.getAttribute("aria-pressed") === "true" || card.getAttribute("aria-selected") === "true"
      || unique(all(card, 'input[type="checkbox"]'))?.checked === true;
    if (operation === "apply-asset") return selected ? target(named(other, ["Hinzufügen", "Einfügen", "Auswählen", "Add", "Select", "Insert"])) : null;
    return selected ? null : target(card);
  }
  if (operation === "preview-image") {
    const image = unique(all(ownedPanel, "img").filter(image => visible(image) && assetMatches(image)));
    return dialogs.length === 1 ? target(image) : null;
  }
  if (operation === "focal-point") {
    if (dialogs.length !== 1) return null;
    const image = unique(all(ownedPanel, "img").filter(image => visible(image) && assetMatches(image)));
    const marker = named(ownedPanel, ["Fokuspunkt", "Focal Point", "Focal point", "Bildfokus"]);
    if (!image || !marker || marker.parentElement !== image.parentElement || !enabled(marker)) return null;
    const rect = image.getBoundingClientRect();
    const from = target(marker)?.point;
    if (!from || rect.left < 0 || rect.top < 0 || rect.right > width || rect.bottom > height
        || rect.width < 100 || rect.height < 100 || from.x < rect.left || from.x > rect.right || from.y < rect.top || from.y > rect.bottom
        || getComputedStyle(image).objectFit === "cover" || !image.naturalWidth || !image.naturalHeight
        || Math.abs(rect.width / rect.height - image.naturalWidth / image.naturalHeight) > 0.03) return null;
    return { from, image: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }, viewport: { width, height }, epoch: now };
  }
  return null;
}
