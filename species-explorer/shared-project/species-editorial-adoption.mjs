import { isProxy } from 'node:util/types';
import { check } from './errors.mjs';
import { canonicalJson, digest } from './security.mjs';
import { validateSpeciesRecord } from './species-record.mjs';
import { readSpeciesRubrics } from './species-rubrics.mjs';
import { projectPageEditorial } from './species-editorial.mjs';
import { readerEditorialFromProjection } from './species-editorial-data.mjs';
import { createPageEditorialIntent, validateEditorialRubricChoices, validatePageEditorialIntent } from './species-editorial-intent.mjs';
import { identifier } from '../page-authoring/contract.mjs';

const LIMITS = { maxBytes: 8 * 1024 * 1024, maxNodes: 300000 };
const canonical = value => canonicalJson(value, LIMITS);
const changedMessage = 'Seite, Artgrundlage, Person oder redaktionelle Übernahme wurde geändert. Bitte den aktuellen Stand erneut prüfen.';
const changed = condition => check(condition, 409, 'editorial_adoption_changed', changedMessage);

export function isPageEditorialAdoptionChange(base, next) {
  return next?.type === 'fn-species-record' && next.schemaVersion === 2
    && (base?.schemaVersion !== 2 || canonical(base.editorial) !== canonical(next.editorial));
}

function actorBinding(actor, projectId) {
  check(actor && typeof actor === 'object' && !isProxy(actor) && !Array.isArray(actor)
    && Object.getPrototypeOf(actor) === Object.prototype
    && Object.values(Object.getOwnPropertyDescriptors(actor)).every(value => 'value' in value),
  400, 'invalid_editorial_intent', 'Die redaktionelle Übernahme benötigt eine tatsächliche persönliche Projektbindung.');
  try { identifier(projectId); identifier(actor.id); identifier(actor.projectId); }
  catch { check(false, 400, 'invalid_editorial_intent', 'Die persönliche Projektbindung ist ungültig.'); }
  changed(actor.projectId === projectId && ['admin', 'publisher', 'contributor'].includes(actor.role)
    && (actor.scope === undefined || actor.scope === 'full'));
  return { projectId, userId: actor.id, role: actor.role };
}

/**
 * Pure candidate, not a write or authorization grant. The caller obtains the
 * actual page HEAD and exact species base version; no lookup or retry occurs.
 * Reader approval and CMS stay separate. Version 1 submissions retain the
 * historical projection. Explicit choices can replace individual overrides.
 */
export function buildPageEditorialAdoption({ pageObject, speciesObject, projectId, actor, rubricChoices, adoptWebsiteUrl = true } = {}) {
  const binding = actorBinding(actor, projectId);
  const projection = projectPageEditorial({ pageObject, speciesObject, projectId, adoptWebsiteUrl });
  const previous = validateSpeciesRecord(speciesObject.data, speciesObject.id);
  const editorial = readerEditorialFromProjection(projection);
  const overlays = previous.editorialRubrics ?? {};
  const rubricComparisons = readSpeciesRubrics({ editorial }).flatMap(({ id, title, text: pageText }) => {
    const overlay = overlays[id];
    if (!overlay) return [];
    return [{ id, title, state: overlay.state, currentText: overlay.text, pageText,
      requiresChoice: overlay.state === 'active' && overlay.text.trim() !== pageText }];
  });
  const choices = rubricChoices === undefined ? undefined : validateEditorialRubricChoices(rubricChoices);
  const next = { ...previous, schemaVersion: 2, editorial };
  if (choices !== undefined) {
    const required = rubricComparisons.filter(row => row.requiresChoice);
    check(Object.keys(choices).length === required.length && required.every(({ id }) => Object.hasOwn(choices, id)),
      409, 'editorial_rubric_choices_required', 'Bitte für jede abweichende aktive Rubrik genau eine Fassung auswählen.');
    if (required.some(({ id }) => choices[id] === 'use-page'))
      next.editorialRubrics = Object.fromEntries(Object.entries(overlays).filter(([id]) => choices[id] !== 'use-page'));
  }
  const data = validateSpeciesRecord(next, speciesObject.id);
  const intent = createPageEditorialIntent({ sourceBindings: projection.sourceBindings,
    projectionHash: digest(canonical(projection)), actor: binding, rubricChoices: choices });
  return { data, intent, projection, rubricComparisons };
}

/**
 * Verify a supplied claim against caller-owned current page HEAD and species
 * BASE (not a concurrent species head). Normal server CAS/conflict handling is
 * deliberately outside this pure function. No supplied data/intent is trusted.
 */
export function verifyPageEditorialAdoption({ pageObject, speciesObject, projectId, actor, data, intent } = {}) {
  let claim;
  try { claim = validatePageEditorialIntent(intent); }
  catch { check(false, 400, 'invalid_editorial_intent', 'Der redaktionelle Übernahmebeleg ist ungültig oder unvollständig.'); }
  const binding = actorBinding(actor, projectId);
  changed(canonical(binding) === canonical(claim.binding) && claim.sourceBindings.projectId === projectId);
  changed(pageObject?.id === claim.sourceBindings.page.objectId
    && pageObject?.revision === claim.sourceBindings.page.objectRevision
    && speciesObject?.id === claim.sourceBindings.species.id
    && speciesObject?.revision === claim.sourceBindings.species.objectRevision);
  const input = { pageObject, speciesObject, projectId, actor, rubricChoices: claim.rubricChoices };
  let candidate;
  try { candidate = buildPageEditorialAdoption(input); }
  catch { changed(false); }
  if (claim.projectionHash !== candidate.intent.projectionHash) {
    // An older queued change can prove only the fields it originally presented for review.
    const previous = speciesObject.data.editorial;
    const variants = [candidate];
    if (candidate.projection.websiteUrl !== previous.websiteUrl) {
      variants.push(buildPageEditorialAdoption({ ...input, adoptWebsiteUrl: false }));
    }
    for (const variant of variants.slice()) {
      if (variant.projection.overviewText && !previous.overviewText) {
        const { overviewText, ...projection } = variant.projection;
        const { overviewText: omitted, ...editorial } = variant.data.editorial;
        variants.push({ ...variant, projection, data: { ...variant.data, editorial },
          intent: { ...variant.intent, projectionHash: digest(canonical(projection)) } });
      }
    }
    candidate = variants.find(variant => variant.intent.projectionHash === claim.projectionHash);
    changed(Boolean(candidate));
  }
  let supplied;
  try { validateSpeciesRecord(data, speciesObject.id); supplied = canonical(data); }
  catch { changed(false); }
  changed(supplied === canonical(candidate.data) && canonical(claim) === canonical(candidate.intent));
  return candidate;
}
