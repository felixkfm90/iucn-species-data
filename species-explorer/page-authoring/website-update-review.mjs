import { check, fingerprint } from './contract.mjs';
import { includePageSection } from './compose.mjs';
import { currentPageSectionId, pageAuthoringTargetPath } from './model.mjs';
import { getPageTemplate } from './templates.mjs';
import { matchesWebsiteGalleryUsage } from './website-gallery-reorder.mjs';
import { WEBSITE_OVERVIEW_WARNING } from './website-import.mjs';
import { SPECIES_RUBRICS, speciesRubricId } from '../shared-project/species-rubrics.mjs';
import { normalizeWebsitePageUrl } from '../website-alt-parser.mjs';

const sectionKey = heading => {
  const label = heading?.normalize('NFC').trim().toLocaleLowerCase('de');
  return speciesRubricId(label) || (label ? `heading-${fingerprint(label).slice(0, 24)}` : 'without-heading');
};
const normalizeLine = value => value.normalize('NFC').replace(/\s+/gu, ' ').trim();
const rubricTitles = new Map(SPECIES_RUBRICS.map(({ id, title }) => [id, title]));

function textLines(blocks) {
  return blocks.flatMap(block => {
    if (block.type === 'bullet-list') return block.items.map(item => `• ${normalizeLine(item)}`);
    if (block.type === 'numbered-list') return block.items.map((item, index) => `${index + 1}. ${normalizeLine(item)}`);
    const text = normalizeLine(block.text);
    if (block.type === 'heading') return [`Zwischenüberschrift: ${text}`];
    return text ? [text] : [];
  });
}

function sectionIndex(sections) {
  const rows = new Map(), occurrences = new Map();
  for (const section of sections) {
    const key = sectionKey(section.heading), number = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, number);
    rows.set(`${key}:${number}`, section);
  }
  return rows;
}

function imageLine(image, index, title) {
  return [`${index + 1}. ${title}`, ...(image.alt ? [`Alternativtext: ${normalizeLine(image.alt)}`] : []),
    ...(image.caption ? [`Beschreibung: ${normalizeLine(image.caption)}`] : []),
    ...(image.attribution ? [`Quelle: ${normalizeLine(image.attribution)}`] : []),
    ...(image.decorative ? ['Dekorativ'] : [])].join('\n');
}

function galleryReviewRows(presentation, document, galleryBefore, galleryAfter) {
  const positions = rows => new Map(rows.map(({ id }, index) => [id, index + 1]));
  const draft = positions(galleryAfter), website = positions(galleryBefore);
  const retained = (rows, other) => rows.filter(row => other.has(row.id)).map(row => row.id);
  const placementAffected = role => {
    const current = presentation[role];
    const proposed = document.presentation?.[role];
    return Boolean(current && !draft.has(current.imageId) || proposed && !website.has(proposed.imageId));
  };
  return {
    before: galleryBefore.map(({ id, source, alt, caption, attribution }) => ({ id, source, alt, caption, attribution,
      draftPosition: draft.get(id) ?? null })),
    after: galleryAfter.map(({ id, assetId, alt, caption, attribution, decorative }) => ({ id, assetId, alt, caption, attribution,
      decorative, websitePosition: website.get(id) ?? null })),
    orderChanged: fingerprint(retained(galleryBefore, draft)) !== fingerprint(retained(galleryAfter, website)),
    heroAffected: placementAffected('hero'), regionAffected: placementAffected('overview'),
  };
}

function placementLines(placement, images) {
  if (!placement) return null;
  const index = images.findIndex(image => image.id === placement.imageId);
  const percent = value => Number((value * 100).toFixed(3));
  const focus = `Fokus: ${percent(placement.x)} % horizontal, ${percent(placement.y)} % vertikal`;
  return [index < 0 ? 'Bild außerhalb der Galerie' : `Galeriebild ${index + 1}`, focus,
    ...(placement.text ? [normalizeLine(placement.text)] : [])];
}

/** Compare the published article with an approved draft. No renderer input becomes a target or content. */
export function reviewExistingWebsiteUpdate({ target, document, editorialRubrics = {} }) {
  const { observation } = target;
  const expectedPath = pageAuthoringTargetPath(document);
  let url;
  try { url = normalizeWebsitePageUrl(target.url); } catch { /* Checked below. */ }
  check(url === target.url && target.url === observation.url && new URL(url).pathname === expectedPath
    && /^[a-f0-9]{24}$/.test(target.collectionId), 'website_update_target_changed',
  'Die freigegebene Seitenadresse stimmt nicht mit der veröffentlichten Artseite überein.', 409);
  const template = getPageTemplate(document.templateId), changes = [];
  const warnings = observation.warnings.filter(warning => !target.regionOverview || warning !== WEBSITE_OVERVIEW_WARNING);
  if (target.textBlocks?.some(block => !block.observedMarkupSupported)) {
    warnings.push('Einige Textblöcke enthalten Formatierungen, die der Explorer beim Vergleichen nur als Text lesen kann.');
  }
  const compare = (id, label, before, after, equal = fingerprint(before) === fingerprint(after)) => {
    if (!equal) changes.push({ id, label, before, after });
  };
  compare('title', 'Seitentitel', [observation.title], [document.title]);
  compare('introduction', 'Einleitung', textLines(observation.introduction), textLines(document.introduction));

  const published = sectionIndex(observation.sections);
  const eligible = document.sections.filter(section => {
    if (!includePageSection(template, section)) return false;
    if (section.kind !== 'editorial') return true;
    const inactive = [currentPageSectionId(section), speciesRubricId(section.title)].find(id =>
      id && editorialRubrics[id] && editorialRubrics[id].state !== 'active');
    if (!inactive) return true;
    warnings.push(`„${rubricTitles.get(inactive)}“ ist im Artbestand derzeit nicht aktiv. Der Entwurfstext bleibt intern.`);
    return false;
  });
  const approved = sectionIndex(eligible.map(section => ({
    heading: section.title,
    lines: [...textLines(section.blocks), ...section.sources.map(source => source.url ? `${source.label} · ${source.url}` : source.label)],
  })));
  for (const id of new Set([...published.keys(), ...approved.keys()])) {
    const before = published.get(id), after = approved.get(id);
    compare(`section:${id}`, after?.heading || before?.heading || 'Text ohne Überschrift',
      before ? [before.heading, ...textLines(before.blocks)].filter(Boolean) : null,
      after ? [after.heading, ...after.lines] : null);
  }
  const commonBefore = [...published.keys()].filter(id => approved.has(id)), commonAfter = [...approved.keys()].filter(id => published.has(id));
  compare('section-order', 'Reihenfolge der Rubriken', commonBefore.map(id => published.get(id).heading || 'Text ohne Überschrift'),
    commonAfter.map(id => approved.get(id).heading || 'Text ohne Überschrift'), fingerprint(commonBefore) === fingerprint(commonAfter));

  const identities = new Map();
  for (const image of observation.images) {
    const exact = document.images.find(candidate => candidate.id === image.id);
    if (exact) { identities.set(image.id, exact.id); continue; }
    const candidates = document.images.filter(candidate => matchesWebsiteGalleryUsage(image.source, candidate));
    if (candidates.length === 1) identities.set(image.id, candidates[0].id);
  }
  const assigned = new Map();
  for (const id of identities.values()) assigned.set(id, (assigned.get(id) ?? 0) + 1);
  const boundId = id => assigned.get(identities.get(id)) === 1 ? identities.get(id) : id;
  const galleryBefore = observation.images.map(image => ({ ...image, id: boundId(image.id), decorative: false }));
  const imagePositions = new Map(galleryBefore.map(({ id }, index) => [id, index + 1]));
  const galleryAfter = document.images.map(image => ({ id: image.id, assetId: image.assetId, alt: image.alt, caption: image.caption,
    attribution: image.asset.attribution, decorative: image.decorative }));
  const galleryBasis = rows => rows.map(({ id, alt, caption, attribution, decorative }) => ({ id, decorative,
    alt: normalizeLine(alt), caption: normalizeLine(caption), attribution: normalizeLine(attribution) }));
  const galleryChanged = fingerprint(galleryBasis(galleryBefore)) !== fingerprint(galleryBasis(galleryAfter));
  compare('gallery', 'Galeriefotos, Reihenfolge und Bildtexte',
    galleryBefore.map((image, index) => imageLine(image, index, `Websitefoto ${index + 1}`)),
    galleryAfter.map((image, index) => imageLine(image, index, imagePositions.has(image.id)
      ? `Websitefoto ${imagePositions.get(image.id)}` : 'Bild aus dem Entwurf')),
    !galleryChanged);

  const regionPlacement = target.regionOverview
    ? Object.fromEntries(['imageId', 'x', 'y', 'text'].map(key => [key, target.regionOverview[key]]))
    : observation.presentation.overview;
  const knownPlacement = value => value && { ...value, imageId: boundId(value.imageId) };
  const publishedPlacement = { hero: knownPlacement(observation.presentation.hero), overview: knownPlacement(regionPlacement) };
  for (const [role, label] of [['hero', 'Titelbild und Fokus'], ['overview', 'Regionskachel, Fokus und Kurztext']]) {
    const before = publishedPlacement[role];
    const after = document.presentation?.[role];
    if (after) compare(role, label, placementLines(before, galleryBefore), placementLines(after, document.images),
      fingerprint(before ?? null) === fingerprint(after));
    else if (before) warnings.push(`Für „${label}“ ist im Entwurf keine Auswahl gespeichert. Die vorhandene Website-Einstellung bleibt zur Prüfung sichtbar.`);
  }
  const externalSources = document.sources.filter(source => source.id !== 'public-fn-artseite');
  if (externalSources.length) warnings.push('Allgemeine Quellen im Entwurf müssen vor einer Übertragung ihrer Stelle auf der Artseite zugeordnet werden.');
  return { target: { url: target.url, collectionId: target.collectionId }, changes, warnings,
    ...(galleryChanged && { galleryReview: galleryReviewRows(publishedPlacement, document, galleryBefore, galleryAfter) }) };
}
