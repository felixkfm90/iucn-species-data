import { createHash } from "node:crypto";
import { speciesRubricId } from "./shared-project/species-rubrics.mjs";
import { fluidCellStylesAreScoped, observeFluidGridStyles } from "./website-fluid-grid.mjs";

const WEBSITE_ORIGIN = "https://www.fnwildlifetravel.de";
const WEBSITE_HOSTS = new Set(["www.fnwildlifetravel.de", "fnwildlifetravel.de"]);
const IMAGE_HOSTS = new Set(["images.squarespace-cdn.com", "static1.squarespace.com", "static.squarespace.com", "images.squarespace.com"]);
const FN_LIBRARY = "67556be0338df718ea064210";
const FN_MEDIA_ALIAS = new RegExp(`^/content/v2/namespaces/website/libraries/(${FN_LIBRARY}/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/[^/]+)$`, "u");
const SQUARESPACE_IMAGE_WIDTH = /^(?:(?:100|200|300|500|750|1000|1500|2500)w|original)$/u;
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TAGS = new Set(["script", "style", "template", "noscript", "textarea"]);
const SAMPLE_TAGS = new Set(["pre", "code"]);
const CAPTION_CLASS = /(?:^|\s)(?:gallery-caption(?:-content|-wrapper)?|image-caption(?:-wrapper)?|sqs-image-caption(?:-content)?|sqs-gallery-meta(?:-container|-content)?|image-description)(?:\s|$)/;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
// Public overview pages can carry large embedded site models.
export const PUBLIC_HTML_IDENTITY_BYTE_LIMIT = 16 * 1024 * 1024;
const MAX_ELEMENTS = 100000;
const MAX_IMAGES = 2000;
const PRIVATE_PATH = /^(?:\/(?:api|config|account|accounts|login|logout|cart|checkout|commerce|search|auth|oauth|sso))(?:\/|$)/i;

function checkedUrl(value, base = WEBSITE_ORIGIN) {
  if (typeof value !== "string" || !value.trim() || value.length > 8192 || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error("Ungültige Website-Adresse");
  const url = new URL(value.trim(), base);
  if (url.protocol !== "https:" || url.port || url.username || url.password) throw new Error("Nur öffentliche HTTPS-Adressen ohne Zugangsdaten sind erlaubt");
  return url;
}

export function normalizeWebsitePageUrl(value) {
  const url = checkedUrl(value);
  if (!WEBSITE_HOSTS.has(url.hostname)) throw new Error("Seite gehört nicht zur FN-Website");
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { throw new Error("Ungültiger Seitenpfad"); }
  if (/[\\\u0000-\u001f\u007f]/u.test(pathname) || /%2f|%5c|%00/i.test(url.pathname)
      || PRIVATE_PATH.test(pathname)
      || /\.(?!html?$)[a-z0-9]{1,12}$/i.test(pathname) || pathname.split("/").includes("..")) throw new Error("Adresse ist keine öffentliche Inhaltsseite");
  url.hostname = "www.fnwildlifetravel.de";
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.href;
}

export function normalizeWebsiteImageUrl(value) {
  const url = checkedUrl(value);
  if (!WEBSITE_HOSTS.has(url.hostname) && !IMAGE_HOSTS.has(url.hostname)
      && !(url.hostname === "felixkfm90.github.io" && url.pathname.startsWith("/iucn-species-data/"))) {
    throw new Error("Bildquelle ist kein erlaubter Website-Bestand");
  }
  if (WEBSITE_HOSTS.has(url.hostname)) url.hostname = "www.fnwildlifetravel.de";
  const pathname = decodeURIComponent(url.pathname);
  if (/[\\\u0000-\u001f\u007f]/u.test(pathname) || /%2f|%5c|%00/i.test(url.pathname)
      || WEBSITE_HOSTS.has(url.hostname) && PRIVATE_PATH.test(pathname)) throw new Error("Ungültiger Bildpfad");
  url.hash = "";
  return url.href;
}

// Only Squarespace's known output-size parameter is representation metadata.
// Unknown parameters can select a different image and remain identity-bound.
export function canonicalWebsiteImageSource(value) {
  const url = new URL(normalizeWebsiteImageUrl(value));
  // Both routes serve the same library asset at the known image widths.
  // Keep the v1 identity understood by already installed app releases.
  const alias = url.hostname === "images.squarespace-cdn.com" && FN_MEDIA_ALIAS.exec(url.pathname);
  const transforms = [...url.searchParams];
  if (alias) {
    if (!/\.(?:jpe?g|png|webp)$/iu.test(alias[1]) || transforms.length > 1
        || !transforms.every(([name, format]) => name === "format" && SQUARESPACE_IMAGE_WIDTH.test(format))) {
      url.searchParams.sort();
      return url.href;
    }
    url.pathname = `/content/v1/${alias[1]}`;
  }
  if (IMAGE_HOSTS.has(url.hostname)) url.searchParams.delete("format");
  url.searchParams.sort();
  return url.href;
}

function htmlText(value, preserveText = false) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: preserveText ? "\u00a0" : " ", ndash: "–", mdash: "—",
    auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß" };
  return String(value || "").replace(/&(#x[\da-f]+|#\d+|[A-Za-z]+);/gi, (whole, entity) => {
    if (Object.hasOwn(named, entity)) return named[entity];
    const point = /^#x/i.test(entity) ? Number.parseInt(entity.slice(2), 16) : /^#\d+$/.test(entity) ? Number(entity.slice(1)) : NaN;
    return Number.isInteger(point) && point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
      ? String.fromCodePoint(point) : whole;
  });
}

function attributes(tag) {
  const values = new Map();
  const source = tag.replace(/^<\/?[\w:-]+/, "").replace(/\/?\s*>$/, "");
  const matcher = /([^\s=<>"'`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const match of source.matchAll(matcher)) {
    const name = match[1].toLowerCase(), value = htmlText(match[2] ?? match[3] ?? match[4] ?? "");
    if (!values.has(name)) values.set(name, []);
    values.get(name).push(value);
  }
  return { values, get: (name) => values.get(name)?.[0] ?? "", has: (name) => values.has(name) };
}

// A bounded, non-executing HTML inventory. Raw script/style/template text is
// skipped instead of pretending embedded strings are actual document images.
function documentTree(html, preserveTextMarkup = false, captureFluidStyles = false) {
  const root = { tag: "#document", children: [] }, stack = [root], all = [];
  let offset = 0;
  while (offset < html.length) {
    const start = html.indexOf("<", offset);
    if (start === -1) { stack.at(-1).children.push(htmlText(html.slice(offset), preserveTextMarkup)); break; }
    if (start > offset) stack.at(-1).children.push(htmlText(html.slice(offset, start), preserveTextMarkup));
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      if (end === -1) throw new Error("Unvollständiger HTML-Kommentar");
      offset = end + 3;
      continue;
    }
    let end = start + 1, quote = "";
    for (; end < html.length; end += 1) {
      const character = html[end];
      if (quote) { if (character === quote) quote = ""; }
      else if (character === '"' || character === "'") quote = character;
      else if (character === ">") break;
    }
    if (end >= html.length) throw new Error("Unvollständiges HTML-Element");
    const raw = html.slice(start, end + 1), match = /^<(\/)?([A-Za-z][\w:-]*)\b/.exec(raw);
    offset = end + 1;
    if (!match) continue;
    const name = match[2].toLowerCase();
    if (match[1]) {
      const index = stack.findLastIndex((node) => node.tag === name);
      if (index > 0) stack.length = index;
      continue;
    }
    if (RAW_TAGS.has(name)) {
      const closing = new RegExp(`</${name}\\s*>`, "ig");
      closing.lastIndex = offset;
      const found = closing.exec(html);
      if (!found) throw new Error(`Unvollständiges HTML-${name}-Element`);
      if (preserveTextMarkup) {
        if (all.length >= MAX_ELEMENTS) throw new Error("Zu komplexes HTML-Dokument");
        const marker = { tag: name, attrs: attributes(raw), children: [], parent: stack.at(-1),
          sourceHash: createHash("sha256").update(html.slice(offset, found.index)).digest("hex") };
        if (captureFluidStyles && name === "style") {
          marker.fluidStyle = html.slice(offset, found.index);
        }
        marker.parent.children.push(marker);
        all.push(marker);
      }
      offset = closing.lastIndex;
      continue;
    }
    if (all.length >= MAX_ELEMENTS || stack.length > 512) throw new Error("Zu komplexes HTML-Dokument");
    const node = { tag: name, attrs: attributes(raw), children: [], parent: stack.at(-1) };
    stack.at(-1).children.push(node);
    all.push(node);
    if (!VOID_TAGS.has(name) && !/\/\s*>$/.test(raw)) stack.push(node);
  }
  return { root, all };
}

/** Read document identity without executing scripts or following links. */
export function observeWebsitePublicHtmlIdentity(html) {
  if (typeof html !== "string" || Buffer.byteLength(html) > PUBLIC_HTML_IDENTITY_BYTE_LIMIT) throw new Error("Ungültiger HTML-Umfang");
  const { root, all } = documentTree(html);
  const unique = tag => {
    const matches = all.filter(node => node.tag === tag);
    if (matches.length !== 1) throw new Error("Uneindeutige HTML-Seitenstruktur");
    return matches[0];
  };
  const page = unique("html"), head = unique("head"), body = unique("body"), title = unique("title");
  if (page.parent !== root || head.parent !== page || body.parent !== page || title.parent !== head
      || title.children.some(child => typeof child !== "string") || !title.children.join("").trim()) throw new Error("Ungültige HTML-Seitenstruktur");

  const values = (node, name) => node.attrs.values.get(name) || [];
  const includes = (node, name, expected) => values(node, name).some(value => value.trim().toLowerCase() === expected);
  const authAction = value => {
    let url;
    try { url = new URL(value, WEBSITE_ORIGIN); } catch { return false; }
    return /^(?:login|account|auth)\.squarespace\.com$/i.test(url.hostname)
      || /(?:^|\/)(?:accounts?|auth|oauth2?|log-?in|sign-?in|sso)(?:\/|$)/i.test(url.pathname);
  };
  if (all.some(node => node.tag === "meta" && includes(node, "http-equiv", "refresh")
      || node.tag === "input" && includes(node, "type", "password")
      || node.tag === "form" && values(node, "action").some(authAction))) throw new Error("HTML enthält eine Umleitung oder Anmeldung");

  const canonicals = all.filter(node => node.tag === "link" && values(node, "rel")
    .some(value => value.toLowerCase().split(/\s+/u).includes("canonical")));
  const [canonical] = canonicals;
  if (canonicals.length > 1 || canonical && (canonical.parent !== head || values(canonical, "rel").length !== 1
      || !includes(canonical, "rel", "canonical") || values(canonical, "href").length !== 1 || !canonical.attrs.get("href"))) {
    throw new Error("Uneindeutige kanonische HTML-Adresse");
  }
  const bodyIds = values(body, "id"), collectionId = /^collection-([a-f0-9]{24})$/.exec(bodyIds[0] || "")?.[1] || null;
  if (bodyIds.length > 1 || !collectionId && /^collection-/i.test(bodyIds[0] || "")) throw new Error("Ungültige HTML-Collection");
  const robotsExcluded = all.some(node => node.tag === "meta" && values(node, "name").some(name => /^(?:robots|[a-z0-9-]*bot(?:-[a-z0-9-]+)?)$/iu.test(name.trim()))
    && values(node, "content").some(websiteCrawlerExcluded));
  return { canonicalUrl: canonical?.attrs.get("href") ?? null, collectionId, title: title.children.join(""), ...(robotsExcluded && { robotsExcluded }) };
}

export function websiteCrawlerExcluded(value) {
  return /(?:^|[\s,;:])(?:noindex|nofollow|none)(?:$|[\s,;:])/iu.test(value ?? "");
}

function textOf(node, work = null) {
  const parts = [], queue = [node];
  while (queue.length) {
    if (work && --work.remaining < 0) throw new Error("Zu komplexe Bildbeschriftungsstruktur");
    const value = queue.pop();
    if (typeof value === "string") parts.push(value);
    else for (let index = value.children.length - 1; index >= 0; index -= 1) queue.push(value.children[index]);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function ancestors(node) {
  const result = [];
  for (let current = node; current?.tag !== "#document"; current = current.parent) result.push(current);
  return result;
}

function captionOf(node, cache, work) {
  const figure = ancestors(node).find((value) => value.tag === "figure" || /(?:^|\s)(?:slide|gallery-item|sqs-gallery-design-grid-slide)(?:\s|$)/.test(value.attrs.get("class")));
  if (!figure) return node.attrs.get("data-description").trim();
  if (cache.has(figure)) return cache.get(figure);
  const pending = [...figure.children].reverse(), captions = [];
  while (pending.length) {
    if (--work.remaining < 0) throw new Error("Zu komplexe Bildbeschriftungsstruktur");
    const value = pending.pop();
    if (typeof value === "string") continue;
    if (value.tag === "figcaption" || CAPTION_CLASS.test(value.attrs.get("class"))) captions.push(textOf(value, work));
    else for (let index = value.children.length - 1; index >= 0; index -= 1) pending.push(value.children[index]);
  }
  const caption = [...new Set(captions.filter(Boolean))].join(" ");
  cache.set(figure, caption);
  return caption;
}

function imageSource(node, pageUrl) {
  for (const candidate of [node.attrs.get("data-src"), node.attrs.get("data-image"), node.attrs.get("src"),
    node.attrs.get("srcset").split(/,\s*/)[0]?.trim().split(/\s+/)[0]]) {
    if (!candidate) continue;
    try { return normalizeWebsiteImageUrl(new URL(candidate, pageUrl).href); } catch { /* A lazy real source may follow an ineligible placeholder. */ }
  }
  return null;
}

function galleryImageAddresses(image) {
  const sources = ["src", "data-image", "data-src"].map(name => image.attrs.get(name)).filter(Boolean);
  for (const source of image.attrs.get("srcset").split(/,\s*/u)) {
    const address = source.trim().split(/\s+/u)[0];
    if (address) sources.push(address);
  }
  return sources;
}

function fnGalleryImageSource(image, pageUrl) {
  const sources = galleryImageAddresses(image);
  const identities = new Set();
  try {
    for (const source of sources) identities.add(canonicalWebsiteImageSource(new URL(source, pageUrl).href));
  } catch { return { issue: "unsupported-gallery-source" }; }
  if (identities.size === 0) return { issue: "unsupported-gallery-source" };
  if (identities.size > 1) return { issue: "ambiguous-fn-gallery-source" };
  return { source: [...identities][0] };
}

function structureChildren(node) {
  if (node.children.some(child => typeof child === "string" && child.trim())) return null;
  return node.children.filter(child => typeof child !== "string");
}

function exactAttribute(node, name, expected) {
  const values = node.attrs.values.get(name);
  return values?.length === 1 && (expected === undefined || values[0] === expected);
}

function hiddenElement(node) {
  return node.attrs.has("hidden") || node.attrs.get("aria-hidden").trim().toLowerCase() === "true";
}

function fnFigureText(node, image) {
  const children = structureChildren(node);
  if (!children || children.length > 2 || children[0] !== image) return null;
  const [, figcaption] = children;
  const result = { caption: "", attribution: "" };
  if (!figcaption) return result;
  const fields = structureChildren(figcaption);
  if (figcaption.tag !== "figcaption" || hiddenElement(figcaption) || !fields?.length || fields.length > 2) return null;
  for (const field of fields) {
    if (hiddenElement(field) || !field.children.every(child => typeof child === "string")) return null;
    const text = field.children.join("").replace(/\r\n?/gu, "\n");
    if (!text.trim()) return null;
    if (field.tag === "span" && exactAttribute(field, "data-fn-caption", "") && !result.caption && !result.attribution && text.length <= 3000) result.caption = text;
    else if (field.tag === "small" && exactAttribute(field, "data-fn-credit", "") && !result.attribution && text.length <= 8000) result.attribution = text;
    else return null;
  }
  return result;
}

/** Recognize only the static figure gallery emitted by the Explorer code block. */
function fnFigureGallery(node) {
  if (node.tag !== "div" || !exactAttribute(node, "data-fn-art-gallery", "1")) return null;
  const figures = structureChildren(node);
  if (!figures?.length || figures.length > 500) return null;
  const marked = figures[0].attrs.has("data-fn-item-id"), itemIds = new Set(), images = [];
  for (const [index, figure] of figures.entries()) {
    if (figure.tag !== "figure" || hiddenElement(figure) || !exactAttribute(figure, "data-fn-position", String(index + 1))
        || figure.attrs.has("data-fn-item-id") !== marked) return null;
    const [image] = structureChildren(figure) ?? [];
    if (image?.tag !== "img" || hiddenElement(image)
        || (image.attrs.has("alt") ? !exactAttribute(image, "alt") : !marked)
        || !["src", "srcset", "data-src", "data-image"].every(name => !image.attrs.has(name) || exactAttribute(image, name))
        || !fnFigureText(figure, image)) return null;
    if (marked) {
      const id = figure.attrs.get("data-fn-item-id");
      if (!exactAttribute(figure, "data-fn-item-id") || !/^fn-figure-[a-f0-9]{24}$/u.test(id) || itemIds.has(id)) return null;
      itemIds.add(id);
    }
    images.push(image);
  }
  return images;
}

// Only actual background declarations count. A semicolon inside a quoted URL
// or function is not a declaration boundary; CSS variables and quoted example
// text must not invent image uses. This does not evaluate stylesheets or vars.
function inlineBackgroundSources(style) {
  const declarations = [];
  let current = "", quote = "", depth = 0, comment = false;
  for (let index = 0; index < style.length; index += 1) {
    const character = style[index], next = style[index + 1];
    if (comment) {
      if (character === "*" && next === "/") { comment = false; index += 1; }
      continue;
    }
    if (character === "\\") {
      current += character + (next || "");
      index += 1;
      continue;
    }
    if (quote) {
      current += character;
      if (character === quote) quote = "";
      continue;
    }
    if (character === "/" && next === "*") { current += " "; comment = true; index += 1; continue; }
    if (character === '"' || character === "'") quote = character;
    else if (character === "(") depth += 1;
    else if (character === ")") depth = Math.max(0, depth - 1);
    else if (character === ";" && depth === 0) { declarations.push(current); current = ""; continue; }
    current += character;
  }
  if (!quote && !comment && depth === 0) declarations.push(current);
  const sources = [];
  for (const declaration of declarations) {
    const property = /^\s*background(?:-image)?\s*:\s*([\s\S]*)$/i.exec(declaration);
    if (!property) continue;
    // Consume standalone strings before looking for URL functions. Strings
    // inside url(...) are consumed by that complete function instead.
    const tokens = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?<![\w-])url\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^)]*))\s*\)/gi;
    for (const match of property[1].matchAll(tokens)) {
      if (/^url\(/i.test(match[0])) sources.push((match[1] ?? match[2] ?? match[3]).trim());
    }
  }
  return sources;
}

function nativeGallerySlot(node) {
  const chain = ancestors(node);
  const section = chain.find(parent => parent.tag === "section" && exactAttribute(parent, "data-sqsp-section", "gallery"));
  const sectionId = section?.attrs.get("data-section-id"), validSection = section && exactAttribute(section, "data-section-id")
    && /^[a-f0-9]{24}$/u.test(sectionId);
  const itemId = /^[a-z0-9_-]{1,80}$/iu;
  const figure = chain.find(parent => parent.tag === "figure");
  const lightbox = chain.find(parent => hasElementClass(parent, "gallery-lightbox-outer-wrapper"));
  const isMirror = figure && hasElementClass(figure, "gallery-lightbox-item");
  if (lightbox || isMirror) {
    const id = figure?.attrs.get("data-slide-url");
    const dialog = chain.find(parent => hasElementClass(parent, "gallery-lightbox"));
    if (!validSection || !lightbox || !isMirror || !dialog || !exactAttribute(dialog, "role", "dialog")
        || !exactAttribute(lightbox, "data-lightbox", "true") || !exactAttribute(lightbox, "data-lightbox-section-id", sectionId)
        || !exactAttribute(figure, "data-test", "gallery-lightbox-item") || !exactAttribute(figure, "data-slide-url") || !itemId.test(id)) return false;
    return { section, id, mirror: true, wrapper: lightbox, figure, image: node };
  }
  const link = chain.find(parent => parent.tag === "a" && hasElementClass(parent, "gallery-grid-lightbox-link"));
  if (!link) return null;
  const id = /^\?itemId=([a-z0-9_-]{1,80})$/iu.exec(link.attrs.get("href"))?.[1];
  const grid = chain.find(parent => hasElementClass(parent, "gallery-grid-wrapper"));
  if (!validSection || !figure || !hasElementClass(figure, "gallery-grid-item") || !grid
      || !exactAttribute(link, "data-test", "gallery-lightbox-link") || !exactAttribute(link, "href") || !id) return false;
  return { section, id, mirror: false, wrapper: grid, figure, image: node };
}

function nativeGallerySourceMatches(image, source, pageUrl) {
  const attributes = ["src", "data-image", "data-src", "srcset"];
  if (attributes.some(name => image.attrs.has(name) && !exactAttribute(image, name))) return false;
  try {
    return galleryImageAddresses(image).every(value => {
      const address = new URL(value, pageUrl), transforms = [...address.searchParams];
      return !address.hash && transforms.length <= 1 && transforms.every(([name, format]) => name === "format" && SQUARESPACE_IMAGE_WIDTH.test(format))
        && canonicalWebsiteImageSource(address.href) === source;
    });
  } catch { return false; }
}

function observeNativeGallery(section, content, states, items, mirrors, pageUrl) {
  const sectionId = section.attrs.get("data-section-id");
  if (content.filter(node => node.tag === "section" && node.attrs.values.get("data-section-id")?.includes(sectionId)).length !== 1) return null;
  const children = content.filter(node => states.get(node).gallerySection === section && !states.get(node).sample);
  const grids = children.filter(node => hasElementClass(node, "gallery-grid-wrapper"));
  const lightboxes = children.filter(node => hasElementClass(node, "gallery-lightbox-outer-wrapper"));
  if (grids.length !== 1 || lightboxes.length !== 1) return null;
  const figures = children.filter(node => node.tag === "figure" && (hasElementClass(node, "gallery-grid-item") || hasElementClass(node, "gallery-lightbox-item")));
  const observedFigures = new Set();
  for (const [source, item] of items) {
    const mirror = mirrors.get(source);
    if (item.section !== section || item.wrapper !== grids[0] || states.get(item.image).hidden || mirror?.wrapper !== lightboxes[0]
        || !nativeGallerySourceMatches(item.image, source, pageUrl) || !nativeGallerySourceMatches(mirror.image, source, pageUrl)) return null;
    observedFigures.add(item.figure);
    observedFigures.add(mirror.figure);
  }
  if (observedFigures.size !== items.size * 2 || figures.length !== observedFigures.size || figures.some(figure => !observedFigures.has(figure))) return null;
  const controllers = children.filter(node => hasElementClass(node, "gallery-grid"));
  const [controller] = controllers;
  const captionMode = controller?.attrs.get("data-show-captions");
  const knownMode = controllers.length === 1 && controller.tag === "div" && ancestors(grids[0]).includes(controller)
    && exactAttribute(controller, "data-controller", "GalleryGrid") && exactAttribute(controller, "data-section-id", sectionId)
    && exactAttribute(controller, "data-show-captions") && ["true", "false"].includes(captionMode);
  return { gallery: { sectionId, items: [...items].map(([source, { id: itemId }]) => ({ itemId, source })) },
    ...(knownMode && { showCaptions: captionMode === "true" }) };
}

export function parseWebsiteEditorialPage(html, pageUrl, { requireDistinctGalleryImages = false } = {}) {
  if (typeof html !== "string" || Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) throw new Error("Ungültiger oder zu großer Seiteninhalt");
  const url = normalizeWebsitePageUrl(pageUrl);
  const { all } = documentTree(html);
  const hasClass = (node, name) => node.attrs?.get("class").split(/\s+/).includes(name);
  const editorialText = (node) => {
    const parts = [], pending = [node];
    while (pending.length) {
      const item = pending.pop();
      if (typeof item === "string") { parts.push(item); continue; }
      const boundary = /^(?:p|li|div|ul|ol|h[1-6]|br)$/.test(item.tag);
      if (boundary) { parts.push(" "); pending.push(" "); }
      for (let index = item.children.length - 1; index >= 0; index -= 1) pending.push(item.children[index]);
    }
    return parts.join("").replace(/\s+/g, " ").trim();
  };
  const states = new WeakMap(), content = [], groups = [], blocks = [], sections = [], issues = [], figureImages = new Set(), nativeSections = [];
  for (const node of all) {
    const parent = states.get(node.parent) || {};
    const excluded = parent.excluded || ["header", "footer", "nav"].includes(node.tag)
      || /^(?:header|footer|footer-sections)$/.test(node.attrs.get("id"));
    const inside = !excluded && (parent.inside || node.tag === "main"
      || node.tag === "section" && node.attrs.has("data-section-id"));
    const isBlock = inside && hasClass(node, "sqs-block-html");
    if (isBlock && parent.group) throw new Error("Verschachtelte redaktionelle Textblöcke sind nicht eindeutig");
    const group = isBlock ? { node, units: [] } : parent.group;
    const textNode = /^h[1-6]$/.test(node.tag) || ["p", "li"].includes(node.tag);
    const insideText = !isBlock && parent.insideText;
    const declaresGallery = inside && node.attrs.get("data-sqsp-section") === "gallery";
    const gallery = inside && (parent.gallery || declaresGallery);
    const gallerySection = declaresGallery ? node : parent.gallerySection;
    const sample = parent.sample || SAMPLE_TAGS.has(node.tag);
    const hidden = parent.hidden || hiddenElement(node);
    const figureGallery = inside && !sample && (parent.figureGallery || node.attrs.has("data-fn-art-gallery"));
    states.set(node, { excluded, inside, group, insideText: insideText || textNode, gallery, gallerySection, figureGallery, sample, hidden });
    if (!inside) continue;
    if (requireDistinctGalleryImages && declaresGallery && !sample) nativeSections.push(node);
    if (figureGallery && node.attrs.has("data-fn-art-gallery")) {
      const images = !gallery && !parent.figureGallery && !hidden && fnFigureGallery(node);
      if (!images) issues.push({ code: "unverified-fn-gallery-structure", blockId: node.attrs.get("id") || null });
      else for (const image of images) figureImages.add(image);
    }
    content.push(node);
    if (isBlock) groups.push(group);
    if (group && node !== group.node && textNode && !insideText) {
      const text = editorialText(node);
      if (text) group.units.push({ kind: /^h/.test(node.tag) ? "heading" : node.tag === "li" ? "list-item" : "paragraph",
        level: /^h/.test(node.tag) ? Number(node.tag[1]) : null, text });
    }
  }
  let active = null;
  for (const { node: block, units } of groups) {
    const fullText = editorialText(block), assigned = units.map((unit) => unit.text).join(" ");
    const record = { blockId: block.attrs.get("id") || null, fullText, units,
      complete: fullText === assigned, sha256: createHash("sha256").update(fullText).digest("hex") };
    blocks.push(record);
    if (!record.complete) issues.push({ code: "unassigned-editorial-text", blockId: record.blockId, text: fullText });
    for (const unit of units) {
      if (unit.kind === "heading") {
        active = { heading: unit.text, level: unit.level, blockId: record.blockId, paragraphs: [] };
        sections.push(active);
      } else {
        if (!active) { active = { heading: null, level: null, blockId: record.blockId, paragraphs: [] }; sections.push(active); }
        active.paragraphs.push({ kind: unit.kind, text: unit.text });
      }
    }
  }
  const gallerySources = new Map(), nativeItems = new Map(), nativeMirrors = new Map();
  for (const node of content) {
    if (node.tag !== "img") continue;
    const managed = figureImages.has(node), state = states.get(node);
    if (!managed && (!state.gallery || state.figureGallery)) continue;
    const qualified = managed ? fnGalleryImageSource(node, url) : { source: imageSource(node, url) };
    if (!qualified.source) { issues.push({ code: qualified.issue ?? "unsupported-gallery-source" }); continue; }
    const canonical = managed ? qualified.source : canonicalWebsiteImageSource(qualified.source);
    if (!managed && requireDistinctGalleryImages) {
      const slot = nativeGallerySlot(node);
      if (slot === false || slot?.mirror && nativeMirrors.has(canonical)) {
        issues.push({ code: "ambiguous-fn-gallery-source" });
        continue;
      }
      if (slot?.mirror) { nativeMirrors.set(canonical, slot); continue; }
      if (slot && !nativeItems.has(canonical)) nativeItems.set(canonical, slot);
    }
    if (!gallerySources.has(canonical)) gallerySources.set(canonical, managed);
    else if (requireDistinctGalleryImages || managed || gallerySources.get(canonical)) issues.push({ code: "ambiguous-fn-gallery-source" });
  }
  const identities = new Map(), nativeSectionIds = new Map(), mirrorOrder = new Map();
  for (const [source, mirror] of nativeMirrors) {
    const order = mirrorOrder.get(mirror.section) || [];
    order.push(mirror.id);
    mirrorOrder.set(mirror.section, order);
    if (!nativeItems.has(source)) issues.push({ code: "ambiguous-fn-gallery-source" });
  }
  for (const [source, slot] of nativeItems) {
    const mirror = nativeMirrors.get(source), inSection = identities.get(slot.section) || new Set();
    if (inSection.has(slot.id) || mirror?.section !== slot.section || mirror?.id !== slot.id) issues.push({ code: "ambiguous-fn-gallery-source" });
    inSection.add(slot.id);
    identities.set(slot.section, inSection);
  }
  for (const [section, ids] of identities) {
    const sectionId = section.attrs.get("data-section-id"), order = mirrorOrder.get(section) || [];
    if (nativeSectionIds.has(sectionId) || ids.size !== order.length || [...ids].some((id, index) => id !== order[index])) {
      issues.push({ code: "ambiguous-fn-gallery-source" });
    }
    nativeSectionIds.set(sectionId, section);
  }
  const complete = issues.length === 0;
  const native = complete && nativeSections.length === 1 && nativeItems.size > 0 && nativeItems.size === gallerySources.size
    ? observeNativeGallery(nativeSections[0], content, states, nativeItems, nativeMirrors, url) : null;
  return { url, sections, blocks, gallerySources: [...gallerySources.keys()], complete, issues,
    ...(requireDistinctGalleryImages && { nativeGallery: native?.gallery ?? null,
      ...(typeof native?.showCaptions === "boolean" && { nativeGalleryShowCaptions: native.showCaptions }) }) };
}

const PUBLIC_BLOCK_ID = /^block-(?:[a-f0-9]{20}|[a-f0-9]{24}|yui_3_17_2_1_[0-9]{13}_[0-9]{1,12})$/u;
const hasElementClass = (node, name) => node.attrs.get("class").split(/\s+/u).includes(name);
const meaningfulChildren = node => node.children.filter(child => typeof child !== "string" || /[^\t\n\r ]/u.test(child));
const hiddenPublicText = node => hiddenElement(node) || node.attrs.has("inert")
  || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/iu.test(node.attrs.get("style"));

function plainPublicTextAttributes(node, extra = () => false) {
  return [...node.attrs.values].every(([name, values]) => values.length === 1 && (
    name === "class" && values[0] === "" || name === "style" && /^white-space\s*:\s*pre-wrap\s*;?$/u.test(values[0].trim())
    || name === "data-rte-preserve-empty" && values[0] === "true"
    || extra(name, values[0])));
}

function publicInlineText(node, maximum) {
  const pieces = node.children.map(child => typeof child === "string" ? child : child.tag === "br" && child.attrs.values.size === 0 ? "\n" : null);
  if (pieces.includes(null)) return null;
  const value = pieces.join("").replace(/\r\n?/gu, "\n");
  return value.length <= maximum && !/&[a-z0-9#]|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/iu.test(value) ? value : null;
}

function publicTextBlock(node) {
  if (typeof node === "string") return null;
  const { tag } = node;
  if (tag === "p" || /^h[1-6]$/u.test(tag)) {
    const text = plainPublicTextAttributes(node) ? publicInlineText(node, 100000) : null;
    if (text === null) return null;
    return tag === "p" ? { type: "paragraph", text } : { type: "heading", level: Number(tag[1]), text };
  }
  if (!["ul", "ol"].includes(tag) || !plainPublicTextAttributes(node, (name, value) => tag === "ol" && name === "start" && value === "1")) return null;
  const children = meaningfulChildren(node);
  if (!children.length || children.length > 100 || children.some(child => child.tag !== "li" || !plainPublicTextAttributes(child))) return null;
  const items = children.map(item => {
    const content = meaningfulChildren(item);
    const [paragraph] = content;
    return content.length === 1 && paragraph.tag === "p" && plainPublicTextAttributes(paragraph)
      ? publicInlineText(paragraph, 10000) : publicInlineText(item, 10000);
  });
  return items.some(item => item === null || !item.trim()) ? null : { type: tag === "ul" ? "bullet-list" : "numbered-list", items };
}

function publicTextBlockBody(block) {
  if (block.tag !== "div" || block.attrs.get("data-sqsp-block") !== "text"
      || block.attrs.get("data-definition-name") !== "website.components.html"
      || !["", "1337"].includes(block.attrs.get("data-block-type"))) return null;
  let current = block;
  for (const className of ["sqs-block-content", "sqs-text-block-container", "sqs-html-content"]) {
    const [content, ...siblings] = meaningfulChildren(current);
    if (content?.tag !== "div" || !hasElementClass(content, className)
        || hiddenPublicText(content) || [...content.attrs.values.values()].some(values => values.length !== 1)) return null;
    // Squarespace's native block CSS is adjacent to the text body and stays in
    // the outer block fingerprint. It does not belong to the editable text.
    if (siblings.length) {
      const styleNames = siblings.map(node => {
        if (node.tag !== "style" || !node.sourceHash || node.attrs.values.size !== 1) return null;
        const [[name, values]] = node.attrs.values;
        if (values.length !== 1) return null;
        const [value] = values;
        return name === "id" && ["container-styles", "override-container-styles"].includes(value)
          || name === "class" && value === "transform-overrides-vars" ? value : null;
      });
      if (className !== "sqs-html-content" || styleNames.includes(null) || new Set(styleNames).size !== styleNames.length) return null;
    }
    current = content;
  }
  return current.attrs.values.get("data-sqsp-text-block-content")?.length === 1 ? current : null;
}

function publicTextMarkupFingerprint(node, { omittedCell, grid, style, layoutHash } = {}) {
  const digest = createHash("sha256");
  function visit(current) {
    if (typeof current === "string") { digest.update(JSON.stringify(current)); return; }
    const attributes = [...current.attrs.values.entries()].sort(([a], [b]) => a < b ? -1 : Number(a > b));
    digest.update(JSON.stringify([current.tag, attributes, current === style ? layoutHash : current.sourceHash ?? null]));
    digest.update("[");
    for (const child of current === grid ? meaningfulChildren(current) : current.children) {
      if (omittedCell === undefined || child !== omittedCell) visit(child);
    }
    digest.update("]");
  }
  visit(node);
  return digest.digest("hex");
}

/** Keep the established complete-block identity stable when additional element evidence is available. */
export function websiteTextBlockIdentity(block) {
  if (!block || !Object.hasOwn(block, "elementFingerprints")) return block;
  const { elementFingerprints: _elementFingerprints, ...identity } = block;
  return identity;
}

/** Ordered public text evidence; only native IDs and lossless markup can become edit targets. */
export function observeWebsitePublicTextBlocks(html) {
  if (typeof html !== "string" || Buffer.byteLength(html) > MAX_HTML_BYTES) throw new Error("Ungültiger oder zu großer Seiteninhalt");
  const { all } = documentTree(html, true);
  const main = all.filter(node => node.tag === "main");
  if (main.length !== 1) throw new Error("Uneindeutiger HTML-Hauptinhalt");
  const counts = new Map();
  for (const node of all) {
    for (const id of node.attrs.values.get("id") || []) counts.set(id, (counts.get(id) || 0) + 1);
  }
  const candidates = all.filter(node => hasElementClass(node, "sqs-block-html") && ancestors(node).includes(main[0]));
  if (!candidates.length || candidates.length > 300) throw new Error("Kein begrenzter HTML-Textbereich vorhanden");
  return candidates.map(node => {
    const ancestry = ancestors(node).slice(1), id = node.attrs.get("id");
    const blockId = PUBLIC_BLOCK_ID.test(id) && counts.get(id) === 1 ? id : null;
    const nested = ancestry.some(parent => parent.attrs?.get("id").startsWith("block-"));
    const hidden = [node, ...ancestry].some(parent => hiddenPublicText(parent) || ["header", "nav", "footer", "template", "pre", "code"].includes(parent.tag));
    const body = blockId && !nested && !hidden && publicTextBlockBody(node);
    const children = body ? meaningfulChildren(body) : [];
    const blocks = children.length <= 300 ? children.map(publicTextBlock) : [];
    const observedMarkupSupported = blocks.length > 0 && blocks.every(Boolean)
      && [...node.attrs.values.values()].every(values => values.length === 1);
    return { blockId, blocks: observedMarkupSupported ? blocks : [], observedMarkupSupported,
      markupFingerprint: publicTextMarkupFingerprint(node),
      ...(observedMarkupSupported && { elementFingerprints: children.map(child => publicTextMarkupFingerprint(child)) }) };
  });
}

const sectionIdPattern = /^[a-f0-9]{24}$/u;
const gridClassPattern = /^fe-[a-f0-9]{24}$/u;
const nativeTextClasses = new Set(["sqs-block", "website-component-block", "sqs-block-website-component", "sqs-block-html", "html-block"]);
const nativeTextAttributes = new Set(["class", "id", "data-block-type", "data-sqsp-block", "data-definition-name",
  "data-website-component-id", "data-block-css", "data-block-scripts"]);

function nativeTextComponentAsset(block, name, extension) {
  if (!block.attrs.has(name)) return true;
  let asset;
  try { asset = JSON.parse(block.attrs.get(name)); } catch { return false; }
  const prefix = "https://definitions.sqspcdn.com/website-component-definition/static-assets/website.components.html/";
  const versionedAsset = /^[a-f0-9-]{36}_\d+\/website\.components\.html\.(styles\.css|visitor\.js)$/u;
  return Array.isArray(asset) && asset.length === 1 && typeof asset[0] === "string"
    && asset[0].startsWith(prefix) && versionedAsset.exec(asset[0].slice(prefix.length))?.[1] === extension;
}

function isStandaloneTextShell(cell, block, body, blockId, cellClass) {
  const cellClasses = cell.attrs.get("class").trim().split(/\s+/u);
  if (cell.attrs.values.size !== 1 || cellClasses.length !== 2 || !cellClasses.includes("fe-block")
      || !cellClasses.includes(cellClass) || !hasElementClass(block, "sqs-block-html")
      || !block.attrs.get("class").trim().split(/\s+/u).every(name => nativeTextClasses.has(name))
      || [...block.attrs.values.keys()].some(key => !nativeTextAttributes.has(key))
      || block.attrs.has("data-website-component-id") && block.attrs.get("data-website-component-id") !== blockId.slice(6)
      || !nativeTextComponentAsset(block, "data-block-css", "styles.css")
      || !nativeTextComponentAsset(block, "data-block-scripts", "visitor.js")) return false;
  const [content, container, wrapper] = ancestors(body);
  return content.attrs.values.size === 2 && content.attrs.get("class") === "sqs-html-content"
    && content.attrs.get("data-sqsp-text-block-content") === ""
    && container.attrs.values.size === 1 && container.attrs.get("class") === "sqs-text-block-container"
    && wrapper.attrs.values.size === 1 && wrapper.attrs.get("class") === "sqs-block-content";
}

/** Read the original grid with or without one standalone rubric. No editor action is authorized here. */
export function observeWebsitePublicFluidGrid(html, { blockId, sectionId: expectedSectionId } = {}) {
  if (typeof html !== "string" || Buffer.byteLength(html) > MAX_HTML_BYTES
      || typeof blockId !== "string" || !PUBLIC_BLOCK_ID.test(blockId)
      || expectedSectionId !== undefined && (typeof expectedSectionId !== "string" || !sectionIdPattern.test(expectedSectionId))) return null;
  const { all } = documentTree(html, true, true);
  const unique = (name, value) => all.filter(node => node.attrs.values.get(name)?.includes(value));
  const main = all.filter(node => node.tag === "main");
  const blocks = unique("id", blockId);
  if (main.length !== 1 || blocks.length > 1 || (!blocks.length && !expectedSectionId)) return null;
  const [block] = blocks;
  const sectionId = expectedSectionId ?? ancestors(block).find(node => node.tag === "section")?.attrs.get("data-section-id");
  if (!sectionIdPattern.test(sectionId)) return null;
  const sections = unique("data-section-id", sectionId);
  const [section] = sections;
  if (sections.length !== 1 || section.tag !== "section" || !section.attrs.has("data-fluid-engine-section")
      || section.attrs.get("data-sqsp-section") !== "fluid-engine" || !ancestors(section).includes(main[0])) return null;
  const engines = all.filter(node => node.attrs.get("data-fluid-engine") === "true" && ancestors(node).includes(section));
  if (engines.length !== 1) return null;
  const [style, grid, ...extras] = meaningfulChildren(engines[0]);
  if (extras.length || style?.tag !== "style" || style.attrs.values.size !== 0
      || grid?.tag !== "div" || !hasElementClass(grid, "fluid-engine")) return null;
  const gridClasses = grid.attrs.get("class").split(/\s+/u).filter(name => gridClassPattern.test(name));
  if (gridClasses.length !== 1 || all.filter(node => hasElementClass(node, gridClasses[0])).length !== 1
      || ancestors(grid).some(node => hiddenPublicText(node)
        || [...node.attrs.values.values()].some(values => values.length !== 1))) return null;

  const cellClass = `fe-${blockId}`, cell = block?.parent;
  const cells = meaningfulChildren(grid);
  if (!cells.length || cells.length > 300 || cells.some(node => node.tag !== "div" || !hasElementClass(node, "fe-block"))) return null;
  const matchingCells = all.filter(node => hasElementClass(node, cellClass));
  let selected = null;
  if (block) {
    if (matchingCells.length !== 1 || matchingCells[0] !== cell || cell.parent !== grid
        || meaningfulChildren(cell).length !== 1 || [cell, block].some(hiddenPublicText)
        || [cell, block].some(node => [...node.attrs.values.values()].some(values => values.length !== 1))) return null;
    const body = publicTextBlockBody(block);
    if (!body || !isStandaloneTextShell(cell, block, body, blockId, cellClass)) return null;
    const contents = meaningfulChildren(body).map(publicTextBlock);
    const heading = contents[0];
    const rubricId = heading?.type === "heading" && heading.level === 4 && speciesRubricId(heading.text);
    if (!rubricId || contents.length < 2 || contents.slice(1).some(item => !item || item.type === "heading")) return null;
    const ownedStyles = all.filter(node => node.tag === "style" && ancestors(node).includes(cell));
    if (ownedStyles.some(node => !fluidCellStylesAreScoped(node.fluidStyle, blockId, cellClass))) return null;
    selected = { rubricId, markupFingerprint: publicTextMarkupFingerprint(block) };
  } else if (matchingCells.length) return null;
  if (cells.length <= Number(Boolean(cell))) return null;
  const layout = observeFluidGridStyles(style.fluidStyle, gridClasses[0], cellClass);
  if (!layout || Boolean(layout.areas) !== Boolean(selected)) return null;
  const layoutHash = createHash("sha256").update(JSON.stringify(layout.retained)).digest("hex");
  const mainHash = publicTextMarkupFingerprint(main[0], { omittedCell: cell, grid, style, layoutHash });
  const pageAttributes = ancestors(main[0]).slice(1).map(node => [node.tag, [...node.attrs.values]]);
  const headStyles = all.filter(node => (node.tag === "style"
    || node.tag === "link" && node.attrs.get("rel").split(/\s+/u).includes("stylesheet"))
    && ancestors(node).some(parent => parent.tag === "head"));
  const outsideFingerprint = createHash("sha256")
    .update(JSON.stringify([mainHash, pageAttributes, headStyles.map(node => publicTextMarkupFingerprint(node))])).digest("hex");
  return { schemaVersion: 1, sectionId, blockId, selected: selected && { ...selected, ...layout.areas },
    outsideFingerprint };
}

/** Only read explicitly bound FN region markers and the first Squarespace section background. */
export function parseWebsiteSpeciesPresentation(html, pageUrl, gallerySources) {
  const url = new URL(normalizeWebsitePageUrl(pageUrl));
  const { all } = documentTree(html);
  const inMain = node => ancestors(node).some(parent => parent.tag === "main")
    && !ancestors(node).some(parent => SAMPLE_TAGS.has(parent.tag));
  const point = /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/;
  const marker = all.filter(node => inMain(node) && node.attrs.get("data-fn-region-card") === "1");
  let overview = null;
  if (marker.length) {
    const [node] = marker;
    const x = node.attrs.get("data-focus-x"), y = node.attrs.get("data-focus-y");
    const index = node.attrs.get("data-image-index");
    if (marker.length !== 1 || node.tag !== "div" || !node.attrs.has("hidden")
        || node.attrs.get("data-species-path") !== url.pathname
        || node.attrs.get("data-region") !== url.pathname.split("/")[2]
        || !/^\d+$/.test(index) || !gallerySources[Number(index)] || !point.test(x) || !point.test(y)
        || node.children.some(child => typeof child !== "string")) throw new Error("Die FN-Regionskachel ist nicht eindeutig.");
    overview = { source: gallerySources[Number(index)], x: Number(x), y: Number(y), text: node.children.join("").trim() };
  }
  const section = all.find(node => inMain(node) && node.tag === "section" && node.attrs.has("data-section-id"));
  const background = section && all.filter(node => node.tag === "img" && ancestors(node).includes(section)
    && ancestors(node).some(parent => parent.attrs?.get("class").split(/\s+/).includes("section-background")));
  const image = background?.length === 1 ? background[0] : null;
  const coordinates = image?.attrs.get("data-image-focal-point").split(",") || [];
  const source = image && imageSource(image, url.href);
  const hero = source && coordinates.length === 2 && coordinates.every(value => point.test(value))
    ? { source: canonicalWebsiteImageSource(source), x: Number(coordinates[0]), y: Number(coordinates[1]) } : null;
  return { hero, overview };
}

const excludedOverviewText = node => SAMPLE_TAGS.has(node.tag) || hiddenPublicText(node);

function nativeOverviewCards(all, region, pages) {
  const cards = new Map();
  for (const link of all.filter(node => node.tag === "a" && hasElementClass(node, "list-item-content__button"))) {
    if (link.attrs.values.get("href")?.length !== 1) continue;
    let href;
    try { href = new URL(link.attrs.get("href"), region); } catch { continue; }
    if (!pages.has(href.href) || href.href.slice(0, href.href.lastIndexOf("/")) !== region) continue;
    const chain = ancestors(link);
    if (!chain.some(parent => parent.tag === "main") || chain.some(excludedOverviewText)) continue;
    const card = chain.find(parent => parent.tag === "li" && hasElementClass(parent, "list-item"));
    if (!card) continue;
    if (!cards.has(href.href)) cards.set(href.href, new Set());
    cards.get(href.href).add(card);
  }
  return cards;
}

function overviewParagraphText(node, preserveWhitespace = false) {
  const preserve = preserveWhitespace || /(?:^|;)\s*white-space\s*:\s*pre-wrap\s*(?:;|$)/iu.test(node.attrs.get("style"));
  const parts = [];
  for (const child of node.children) {
    if (typeof child === "string") parts.push(preserve ? child.replace(/\r\n?/gu, "\n") : child.replace(/[\t\n\r ]+/gu, " "));
    else if (!excludedOverviewText(child)) parts.push(child.tag === "br" ? "\n" : overviewParagraphText(child, preserve));
  }
  return parts.join("");
}

function overviewDescriptionText(description) {
  const paragraphs = meaningfulChildren(description);
  return paragraphs.every(node => node.tag === "p")
    ? paragraphs.filter(node => !excludedOverviewText(node)).map(node => overviewParagraphText(node))
      .map(value => value.trim()).filter(Boolean).join("\n\n")
    : overviewParagraphText(description).trim();
}

/** Read only visible descriptions from native cards, bound to exact public art links. */
export function parseWebsiteSpeciesOverviewTexts(html, overviewUrl, pageUrls) {
  const region = normalizeWebsitePageUrl(overviewUrl);
  const identity = observeWebsitePublicHtmlIdentity(html);
  if (identity.canonicalUrl !== region || identity.robotsExcluded) return null;
  const { all } = documentTree(html);
  const cards = nativeOverviewCards(all, region, new Set(pageUrls));
  const descriptions = new Map();
  for (const node of all.filter(node => hasElementClass(node, "list-item-content__description"))) {
    const chain = ancestors(node);
    if (chain.some(excludedOverviewText)) continue;
    const card = chain.find(parent => parent.tag === "li" && hasElementClass(parent, "list-item"));
    if (!card) continue;
    if (!descriptions.has(card)) descriptions.set(card, []);
    descriptions.get(card).push(node);
  }
  const results = new Map();
  for (const [pageUrl, matches] of cards) {
    const [card] = matches, nodes = descriptions.get(card) ?? [];
    if (matches.size !== 1 || nodes.length !== 1) {
      results.set(pageUrl, undefined);
      continue;
    }
    results.set(pageUrl, overviewDescriptionText(nodes[0]));
  }
  return results;
}

/** Read the explicitly bound marker behind a generated regional art card. */
export function parseWebsiteGeneratedSpeciesOverviewText(html, pageUrl) {
  const url = new URL(normalizeWebsitePageUrl(pageUrl));
  const identity = observeWebsitePublicHtmlIdentity(html);
  if (identity.canonicalUrl !== url.href || identity.robotsExcluded) return;
  const { all } = documentTree(html);
  const main = all.filter(node => node.tag === "main" && exactAttribute(node, "id", "page"));
  if (main.length !== 1) return;
  const withinMain = node => ancestors(node).includes(main[0]);
  const markers = all.filter(node => withinMain(node) && node.attrs.has("data-fn-region-card"));
  const galleries = all.filter(node => withinMain(node) && node.attrs.has("data-fn-art-gallery"));
  const [marker] = markers, [gallery] = galleries;
  if (markers.length !== 1 || galleries.length !== 1 || marker.tag !== "div" || !exactAttribute(marker, "hidden")
      || !exactAttribute(marker, "data-fn-region-card", "1") || marker.parent !== gallery.parent
      || marker.children.some(child => typeof child !== "string") || ancestors(gallery).some(excludedOverviewText)) return;
  const siblings = meaningfulChildren(gallery.parent);
  const region = url.pathname.slice(0, url.pathname.lastIndexOf("/"));
  if (siblings[siblings.indexOf(gallery) + 1] !== marker || !exactAttribute(marker, "data-region", region)
      || !exactAttribute(marker, "data-species-path", url.pathname)) return;
  const title = marker.attrs.get("data-title").trim(), index = marker.attrs.get("data-image-index");
  const focus = ["data-focus-x", "data-focus-y"];
  if (!exactAttribute(marker, "data-title") || !title || title.length > 300 || !exactAttribute(marker, "data-image-index")
      || !/^\d{1,3}$/u.test(index) || !focus.every(name => exactAttribute(marker, name)
        && /^\d(?:\.\d{1,17})?(?:e-\d{1,3})?$/iu.test(marker.attrs.get(name)) && Number(marker.attrs.get(name)) <= 1)) return;
  const photo = fnFigureGallery(gallery)?.[Number(index)];
  if (!photo || !exactAttribute(photo, "src") || !/^https:\/\/images\.squarespace-cdn\.com\/content\/v1\/67556be0338df718ea064210\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/[^/?#]+\.(?:jpe?g|png|webp)$/iu.test(photo.attrs.get("src"))) return;
  const text = marker.children.join("").replace(/\r\n?/gu, "\n").trim();
  return text || undefined;
}

/** Read the existing Squarespace list card using its exact art link. */
export function parseWebsiteSpeciesOverviewCard(html, overviewUrl, pageUrl, { requireUnambiguous = false } = {}) {
  const region = normalizeWebsitePageUrl(overviewUrl), page = normalizeWebsitePageUrl(pageUrl);
  const identity = observeWebsitePublicHtmlIdentity(html);
  if (!identity.canonicalUrl || normalizeWebsitePageUrl(identity.canonicalUrl) !== region
    || page.slice(0, page.lastIndexOf("/")) !== region) return null;
  const { all } = documentTree(html);
  const cards = nativeOverviewCards(all, region, new Set([page])).get(page) ?? new Set();
  if (requireUnambiguous && cards.size > 1) throw new Error("Uneindeutige regionale Artkacheln");
  if (cards.size !== 1) return null;
  const [card] = cards;
  const owned = all.filter(node => ancestors(node).includes(card));
  const images = owned.filter(node => node.tag === "img" && hasElementClass(node, "list-image"));
  const descriptions = owned.filter(node => hasElementClass(node, "list-item-content__description") && !ancestors(node).some(excludedOverviewText));
  if (images.length !== 1 || descriptions.length !== 1) return null;
  const source = imageSource(images[0], region);
  const point = /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/;
  const values = images[0].attrs.get("data-image-focal-point").split(",");
  if (!source || values.length !== 2 || !values.every(value => point.test(value))) return null;
  return { source: canonicalWebsiteImageSource(source), x: Number(values[0]), y: Number(values[1]), text: overviewDescriptionText(descriptions[0]) };
}

export function parseWebsiteAltPage(html, pageUrl) {
  const url = normalizeWebsitePageUrl(pageUrl);
  if (typeof html !== "string" || Buffer.byteLength(html) > MAX_HTML_BYTES) throw new Error("Website-HTML ist zu groß oder ungültig");
  const { all } = documentTree(html), images = new Map(), links = new Set(), captionCache = new WeakMap();
  const captionWork = { remaining: MAX_ELEMENTS * 4 };
  let unsupportedImages = 0;
  function addImage(node, src, kind) {
    const chain = ancestors(node);
    if (chain.some(value => SAMPLE_TAGS.has(value.tag)) && chain.some(value => value.attrs.has("data-fn-art-gallery"))) return;
    if (!src) { unsupportedImages += 1; return; }
    const context = chain.some((value) => value.tag === "header" || value.attrs.get("id") === "header") ? "header"
      : chain.some((value) => value.tag === "footer" || /^(?:footer|footer-sections)$/.test(value.attrs.get("id"))) ? "footer" : "content";
    const sourceUrl = canonicalWebsiteImageSource(src);
    const key = createHash("sha256").update(`${sourceUrl}\n${context}\n${kind}`).digest("hex");
    const figure = node.tag === "img" && node.parent?.tag === "figure" && node.parent.parent?.attrs?.get("data-fn-art-gallery") === "1"
      ? fnFigureText(node.parent, node) : null;
    const alt = node.tag === "img" ? node.attrs.get("alt") : "", caption = figure?.caption ?? captionOf(node, captionCache, captionWork);
    const existing = images.get(key);
    if (existing) {
      existing.occurrences += 1;
      if (!existing.altVariants.includes(alt)) existing.altVariants.push(alt);
      if (!existing.captionVariants.includes(caption)) existing.captionVariants.push(caption);
      if (!existing.caption && caption) existing.caption = caption;
      if (figure) {
        existing.attributionVariants ??= [];
        if (!existing.attributionVariants.includes(figure.attribution)) existing.attributionVariants.push(figure.attribution);
      }
      existing.altPresent = existing.altPresent && node.attrs.has("alt");
      existing.duplicateAltValues = [...new Set([...existing.duplicateAltValues, ...(node.attrs.values.get("alt") || []).slice(1)])];
      return;
    }
    if (images.size >= MAX_IMAGES) throw new Error("Zu viele Bilder auf einer Seite");
    const preview = new URL(src);
    if (IMAGE_HOSTS.has(preview.hostname)) preview.searchParams.set("format", "750w");
    images.set(key, { key, src, previewSrc: preview.href, sourceUrl, alt, caption, context, kind,
      altPresent: node.attrs.has("alt"), altVariants: [alt], captionVariants: [caption], occurrences: 1,
      ...(figure && { attributionVariants: [figure.attribution] }),
      duplicateAltValues: (node.attrs.values.get("alt") || []).slice(1) });
  }
  for (const node of all) {
    if (node.tag === "a" && node.attrs.get("href")) {
      try { links.add(normalizeWebsitePageUrl(new URL(node.attrs.get("href"), url).href)); } catch { /* External links, downloads and actions are not crawl inputs. */ }
    }
    if (node.tag === "img") {
      const isBackground = ancestors(node).some((value) => /(?:^|\s)section-background(?:\s|$)/.test(value.attrs.get("class")))
        || node.attrs.get("elementtiming") === "nbf-background";
      addImage(node, imageSource(node, url), isBackground ? "background" : "image");
    }
    for (const source of inlineBackgroundSources(node.attrs.get("style"))) {
      let src = null;
      try { src = normalizeWebsiteImageUrl(new URL(source, url).href); } catch { /* Unsupported background is reported as a coverage limit. */ }
      addImage(node, src, "background");
    }
  }
  const coverageNotes = ["Erfasst ist öffentliches statisches HTML. Skriptgenerierte Bilder, externe Stylesheets, nicht zugängliche Seiten und CMS-Entwürfe benötigen eine gesonderte Prüfung."];
  if (unsupportedImages) coverageNotes.push(`${unsupportedImages} Bildverwendung(en) ohne erlaubte eindeutige Quelle konnten nicht zugeordnet werden.`);
  if ([...images.values()].some((image) => image.altVariants.length > 1)) coverageNotes.push("Dieselbe Bildquelle hat innerhalb einer Verwendung unterschiedliche Alternativtexte; die Einzelverwendungen müssen geprüft werden.");
  return { url, title: textOf(all.find((node) => node.tag === "title") || all.find((node) => node.tag === "h1") || { children: [] }),
    images: [...images.values()], links: [...links].sort(), unsupportedImageCount: unsupportedImages, coverageNotes };
}
