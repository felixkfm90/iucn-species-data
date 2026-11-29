import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { encodePageAuthoringDraft, pageAuthoringObjectId } from './page-authoring/shared.mjs';
import { fingerprint, sha256 } from './page-authoring/contract.mjs';
import { createPageAuthoringExplorerFixture } from './server-page-authoring-fixtures.mjs';
import { createTestJpeg, createTestPng } from './server-test-fixtures.mjs';
import { createCmsBoundSaveTestProof, createCmsReadbackTestProof } from './page-authoring/cms-readback-test-fixture.mjs';
import { cmsGalleryAssetUrl, cmsGalleryFileName, cmsGalleryItemId } from './page-authoring/cms-gallery-progress.mjs';
import { prepareSquarespaceFigureGallery } from './desktop/squarespace-page-gallery.mjs';
import { exportSpeciesCatalog } from './species-content/export.mjs';
import { decodePublicAppCatalogPayload } from './species-content/public-app-catalog.mjs';
import { buildPublicCatalogRelease, discoverPublicCatalogSources } from '../mobile/tool/stage-public-catalog.mjs';
import { assertTestTempPath } from '../scripts/test-temp.mjs';
import { createProjectPublicationService } from './project-publication.mjs';
import { createWebsiteReleaseBindings } from './species-content/website-release-bindings.mjs';

const PUBLIC='https://felixkfm90.github.io/iucn-species-data/';
const ROOT='/api/page-authoring';
async function json(response,status,code) {
  const value=await response.json();
  assert.equal(response.status,status,JSON.stringify({code:value.code,error:value.error}));
  if(code!==undefined)assert.equal(value.code,code);
  return value;
}

test('Löwen-Probe verbindet Neue Art, gespeicherten Afrika-Entwurf und die öffentliche FN-Datenübernahme', async t => {
  const speciesId = 'pantheraleo', parentPath = '/wildlife/afrika', targetPath = `${parentPath}/${speciesId}`;
  const draftId = 'lion-journey-fixture', pageRoute = `${ROOT}/drafts/${draftId}`;
  const speciesRoute = `/api/shared-project/species/${speciesId}`;
  const values = { german: 'Löwe', english: 'Lion', scientificName: 'Panthera leo', size: 'Prüfgröße', weight: 'Prüfgewicht', lifeExpectancy: 'Prüfalter' };
  const title = 'Löwe – Die Großkatze der Savanne';
  const intro = 'Ein synthetischer Einleitungstext für die Löwenprobe.';
  const overview = { imageId: 'lion-overview', x: 0.8, y: 0.35, text: 'Synthetischer Kurztext für Afrika.' };
  const hero = { imageId: 'lion-hero', x: 0.2, y: 0.65 };
  const photos = Array.from({ length: 36 }, (_, index) => createTestPng(14 + index, 10 + index % 3));
  const photoIds = photos.map((_, index) => [hero.imageId, overview.imageId][index] ?? `lion-gallery-${index + 1}`);
  const missingAltId = photoIds.at(-2), decorativeId = photoIds.at(-1);
  let cmsWrites = 0;
  const uploaded = [], breakAt = 18, pageId = 'a'.repeat(24);
  const galleryReceipts = new Map();
  const galleryFor = payload => payload.structure.slots.find(slot => slot.type === 'gallery').items;
  function photoReceipt(dispatch, image) {
    const fileName = cmsGalleryFileName(dispatch.dispatchId, image.order, image.mimeType);
    const assetId = `12345678-1234-1234-1234-${String(image.order + 1).padStart(12, '0')}`;
    return { fileName, assetId, sourceUrl: cmsGalleryAssetUrl(assetId, fileName) };
  }
  async function passPhoto(dispatch, image, { readMedia, recordGalleryProgress }, confirm = true) {
    assert.deepEqual(await readMedia(image.assetId), photos[image.order]);
    const receipt = photoReceipt(dispatch, image), { fileName } = receipt;
    galleryReceipts.set(image.id, receipt);
    await recordGalleryProgress({ pageId, index: image.order, fileName });
    uploaded.push(image.id);
    if (confirm) await recordGalleryProgress({ pageId, index: image.order, fileName, receipt });
  }
  const cmsAdapter = {
    pageAuthoringAvailable: true,
    async checkNewTarget(path) {
      assert.equal(path, targetPath);
      return { path, exists: false, parentPath, parentExists: true, online: true, observationId: randomUUID(), checkedAt: new Date().toISOString() };
    },
    async createUnpublishedPage(payload, callbacks) {
      const { beforeWrite, assertCurrent, readGalleryProgress, signal } = callbacks;
      signal.throwIfAborted();
      const dispatch = await beforeWrite({ signal });
      await assertCurrent();
      assert.equal(payload.target.path, targetPath);
      assert.equal(payload.structure.publish, false);
      assert.equal(payload.structure.title, title);
      assert.deepEqual(payload.structure.slots.filter(slot => slot.type === 'richtext')[0].html, `<p>${intro}</p>`);
      const gallery = galleryFor(payload);
      assert.deepEqual(gallery.map(item => item.id), photoIds);
      assert.deepEqual(gallery.slice(-2).map(item => [item.alt, item.decorative]), [['', false], ['', true]]);
      assert.equal(payload.structure.presentation.hero.assetId, gallery[0].assetId);
      assert.equal(payload.structure.presentation.overview.assetId, gallery[1].assetId);
      assert.equal(await readGalleryProgress(pageId), null);
      for (const image of gallery.slice(0, breakAt + 1)) await passPhoto(dispatch, image, callbacks, image.order < breakAt);
      cmsWrites++;
      throw Object.assign(new Error('Synthetic interrupted upload acknowledgement'), { code: 'SQUARESPACE_ASSET_UPLOAD_UNCONFIRMED' });
    },
    async continueUnpublishedPage(payload, callbacks) {
      const { beforeContinuation, existingPageId, exactExistingPage, dispatchBinding, readGalleryProgress,
        recordGalleryProgress, rememberSaveBinding } = callbacks;
      const gallery = galleryFor(payload);
      assert.equal(existingPageId, pageId);
      assert.equal(exactExistingPage, true);
      await beforeContinuation(pageId);
      const progress = await readGalleryProgress(pageId);
      assert.equal(progress.pageId, pageId);
      assert.deepEqual(progress.items, gallery.slice(0, breakAt + 1).map(image => {
        const receipt = photoReceipt(dispatchBinding, image);
        return image.order < breakAt ? { fileName: receipt.fileName, receipt } : { fileName: receipt.fileName };
      }));
      const recovered = photoReceipt(dispatchBinding, gallery[breakAt]);
      await recordGalleryProgress({ pageId, index: breakAt, fileName: recovered.fileName, receipt: recovered });
      for (const image of gallery.slice(breakAt + 1)) await passPhoto(dispatchBinding, image, callbacks);
      const { binding, proof } = createCmsBoundSaveTestProof(payload, dispatchBinding);
      for (const [index, image] of gallery.entries()) {
        const { assetId: cmsAssetId, fileName } = photoReceipt(dispatchBinding, image);
        const refs = { cmsAssetId, cmsItemId: cmsGalleryItemId(fileName) };
        Object.assign(proof.mediaBindings[index], refs);
        Object.assign(proof.readback.blocks.find(block => block.type === 'gallery').items[index], refs);
      }
      proof.readback.hero = { cmsAssetId: proof.mediaBindings[0].cmsAssetId, x: hero.x, y: hero.y };
      proof.readback.overview = { region: parentPath, path: targetPath, title: 'Löwe', imageIndex: 1,
        x: overview.x, y: overview.y, text: overview.text };
      await rememberSaveBinding(binding);
      return proof;
    },
  };
  const assessmentId = 321, providerCalls = [];
  const speciesEnrichmentProviders = () => ({ iucnToken: 'synthetic-fixture', xenoToken: 'synthetic-fixture',
    sleep: async () => {}, async fetch(address) {
      const { hostname, pathname } = new URL(address);
      providerCalls.push(pathname);
      if (pathname === '/api/v4/taxa/scientific_name') return Response.json({ taxon: { scientific_name: values.scientificName,
        kingdom_name: 'ANIMALIA', phylum_name: 'CHORDATA', class_name: 'MAMMALIA', order_name: 'CARNIVORA', family_name: 'FELIDAE',
        genus_name: 'Panthera', species_name: 'leo' }, assessments: [{ assessment_id: assessmentId, red_list_category_code: 'VU',
        year_published: 2026, scopes: [{ description: { en: 'Global' } }] }] });
      if (pathname === `/api/v4/assessment/${assessmentId}`) return Response.json({ population_trend: { description: { en: 'Decreasing' } },
        red_list_category: { code: 'VU' } });
      if (hostname === 'xeno-canto.org') return Response.json({ recordings: [], numPages: 1 });
      if (hostname === 'commons.wikimedia.org') return Response.json({ query: { pages: {} } });
      if (hostname === 'api.inaturalist.org') return Response.json({ results: [] });
      assert.fail(`Unerwartete Adresse im isolierten Quellenabruf: ${hostname}${pathname}`);
    } });
  const f = await createPageAuthoringExplorerFixture(t, { cmsAdapter, publicRuntimeAvailable: false, speciesEnrichmentProviders });
  await json(await f.post('/api/shared-project/connect', { baseUrl: f.address.url, username: f.a.user.username, password: f.project.password }), 200);
  const { sourceScope } = await json(await fetch(`${f.base}/api/shared-project/species/new/availability`), 200);
  const newPreview = await json(await f.post('/api/shared-project/species/new/preview', { sourceScope, values }), 200);
  assert.equal(newPreview.species.id, speciesId);
  const created = await json(await f.post('/api/shared-project/species/new/create', { token: newPreview.token }), 200);
  assert.equal(created.created, true);
  assert.equal(f.store.getObject(f.a.token, 'species', speciesId).approval, 'draft');

  const normalImage = createTestJpeg(160, 120).toString('base64');
  for (const slot of ['map.jpg', 'portrait.webp']) {
    const shown = await json(await fetch(`${f.base}${speciesRoute}`), 200);
    const candidate = await json(await f.post(`${speciesRoute}/enrichment/prepare-manual`, { sourceScope, slot,
      source: 'Synthetisches Prüfmaterial', reason: 'Löwenprobe', careMode: 'manual', originalName: 'test.jpg',
      expectedRevision: shown.revision, expectedEditRevision: shown.editRevision, imageBase64: normalImage }), 200);
    const staged = await json(await f.post(`${speciesRoute}/enrichment/stage`, { sourceScope,
      candidateId: candidate.candidateId, targetDataHash: candidate.targetDataHash }), 200);
    const synced = await json(await f.post(`${speciesRoute}/enrichment/sync`, { sourceScope, changeId: staged.changeId }), 200);
    assert.equal(synced.confirmedFiles, 1);
  }
  const afterMedia = await json(await fetch(`${f.base}${speciesRoute}`), 200);
  const details = await json(await f.post(`${speciesRoute}/enrichment/prepare`, { sourceScope, mode: 'missing',
    expectedRevision: afterMedia.revision, expectedEditRevision: afterMedia.editRevision }), 200);
  assert.equal(details.complete, true);
  assert.ok(details.changes.some(change => change.field === 'generated.Family'));
  const stagedDetails = await json(await f.post(`${speciesRoute}/enrichment/stage`, { sourceScope,
    candidateId: details.candidateId, targetDataHash: details.targetDataHash }), 200);
  await json(await f.post(`${speciesRoute}/enrichment/sync`, { sourceScope, changeId: stagedDetails.changeId }), 200);
  assert.equal(f.store.getObject(f.a.token, 'species', speciesId).data.generated['Assessment ID'], assessmentId);
  assert.ok(providerCalls.includes(`/api/v4/assessment/${assessmentId}`));

  let appearanceText = 'Synthetischer Text aus dem gemeinsamen Artbestand.';
  const migrationDraft = 'Interne Notiz wird noch geprüft.';
  const source = f.store.getObject(f.b.token, 'species', speciesId);
  const withRubrics = f.store.submitChange(f.b.token, { kind: 'species', id: speciesId, baseRevision: source.revision,
    changeId: randomUUID(), data: { ...source.data, editorialRubrics: { appearance: { state: 'active', text: appearanceText },
      migration: { state: 'in-preparation', text: migrationDraft } } } });
  assert.equal(withRubrics.object.data.editorialRubrics.appearance.text, appearanceText);

  const mutate = (action, payload) => f.post(`${pageRoute}/${action}`, { sourceScope, mutationId: randomUUID(), ...payload });
  let page = await json(await f.post(`${ROOT}/drafts`, { sourceScope, draftId, mutationId: randomUUID(),
    slug: speciesId, parentPath }), 200);
  assert.equal(page.editable.templateId, 'fn-extended-20261121');
  assert.equal(page.draft.document.species.runtimeReady, false);
  assert.deepEqual(page.editable.sections.find(section => section.id === 'appearance').blocks, [{ type: 'paragraph', text: appearanceText }]);
  assert.deepEqual(page.editable.sections.find(section => section.id === 'migration').blocks, []);
  assert.doesNotMatch(JSON.stringify(f.store.getObject(f.a.token, 'page', pageAuthoringObjectId(draftId)).data), /Interne Notiz/);
  appearanceText = 'Vom zweiten Konto ergänzter Text aus dem gemeinsamen Artbestand.';
  f.store.submitChange(f.b.token, { kind: 'species', id: speciesId, baseRevision: withRubrics.object.revision,
    changeId: randomUUID(), data: { ...withRubrics.object.data, editorialRubrics: { ...withRubrics.object.data.editorialRubrics,
      appearance: { state: 'active', text: appearanceText } } } });
  const textReview = await json(await f.post(`${pageRoute}/art-texts-preview`, { sourceScope, draftId,
    expectedRevision: page.draft.revision, expectedBindingRevision: page.sync.bindingRevision }), 200);
  assert.deepEqual(textReview.rows.map(({id})=>id), ['appearance']);
  page = await json(await mutate('art-texts-apply', { draftId, token: textReview.token,
    selectedSectionIds: ['appearance'], confirmed: true }), 200);
  assert.equal(page.sync.state, 'queued');
  page = await json(await mutate('sync', { expectedBindingRevision: page.sync.bindingRevision }), 200);
  assert.equal(page.sync.state, 'synced');
  const document = structuredClone(page.editable);
  document.title = title;
  document.introduction = [{ type: 'paragraph', text: intro }];
  for (const section of document.sections) {
    if (!['general', 'map', 'migration', 'appearance'].includes(section.id)) section.blocks = [{ type: 'paragraph', text: `Synthetischer Fachtext ${section.id}` }];
  }
  document.images = [];
  for (const [index, photo] of photos.entries()) {
    const { image } = await json(await f.post(`${ROOT}/images/import`, { sourceScope, dataBase64: photo.toString('base64'),
      attribution: 'Synthetisches Prüfmaterial' }), 200);
    const id = photoIds[index];
    document.images.push({ id, assetId: image.id, alt: [missingAltId, decorativeId].includes(id) ? '' : `Prüfaufnahme ${index + 1}`,
      caption: `Prüfbeschriftung ${index + 1}`, decorative: id === decorativeId });
  }
  document.presentation = { hero, overview };
  page = await json(await mutate('save', { expectedRevision: page.draft.revision, document }), 200);
  const expectedRevision = page.draft.revision;
  const preview = await json(await mutate('preview', { expectedRevision }), 200);
  assert.equal(preview.report.technicalReady, true, JSON.stringify(preview.report.findings));
  assert.equal(preview.report.findings.find(item => item.code === 'runtime_species_missing').blocking, false);
  assert.deepEqual(preview.report.findings.filter(item => item.code === 'alt_missing').map(item => item.id), [missingAltId]);
  const approval = { expectedRevision, previewId: preview.artifact.id, reportHash: preview.report.reportHash,
    review: { texts: true, images: true, layout: true } };
  const unconfirmed = await mutate('approve', { ...approval, missingAltAcknowledged: [] });
  assert.equal(unconfirmed.ok, false);
  assert.equal((await unconfirmed.json()).code, 'alt_acknowledgement_required');
  page = await json(await mutate('approve', { ...approval, missingAltAcknowledged: [missingAltId] }), 200);
  page = await json(await mutate('sync', { expectedBindingRevision: page.sync.bindingRevision }), 200);
  assert.equal(page.sync.sharedApprovalConfirmed, true);
  const plan = await json(await mutate('prepare-cms-plan', { expectedRevision, approvalId: page.approval.id }), 200);
  const headings = plan.artifact.payload.structure.slots.filter(slot => slot.type === 'heading').map(slot => slot.text);
  assert.ok(headings.includes('Fortpflanzung') && headings.includes('Brut'));
  assert.ok(!headings.includes('Zugverhalten'));
  assert.equal(plan.artifact.payload.structure.slots.find(slot => slot.type === 'richtext' && slot.sectionId === 'appearance').html,
    `<p>${appearanceText}</p>`);
  const begun = await json(await mutate('begin-cms-attempt', { expectedRevision, planId: plan.artifact.id }), 200);
  const interrupted = await json(await f.post(`${pageRoute}/create-unpublished-page`, { sourceScope, draftId,
    attemptId: begun.cms.id, expectedStateRevision: begun.cms.stateRevision }), 200);
  assert.equal(interrupted.cms.status, 'uncertain');
  assert.equal(interrupted.cms.canContinueDraft, true);
  assert.deepEqual(uploaded, photoIds.slice(0, breakAt + 1));
  assert.equal(Object.hasOwn(interrupted.cms, 'galleryProgress'), false);
  const resumed = await f.restart();
  const saved = await json(await resumed.post(`${pageRoute}/continue-squarespace-draft`, { sourceScope, draftId,
    attemptId: begun.cms.id, expectedStateRevision: interrupted.cms.stateRevision }), 200);
  assert.equal(saved.cms.status, 'saved-unpublished', JSON.stringify(saved.cms));
  assert.equal(saved.cms.receipt.readback.page.reopened, true);
  assert.equal(saved.cms.receipt.readback.page.enabled, false);
  assert.equal(saved.published, false);
  assert.equal(cmsWrites, 1);
  assert.deepEqual(uploaded, photoIds);

  const restarted = await f.restart();
  const reopened = await json(await fetch(`${restarted.base}${pageRoute}`), 200);
  assert.equal(reopened.cms.matchesCurrentRevision, true);
  assert.equal(reopened.editable.title, title);
  assert.deepEqual(reopened.editable.introduction, document.introduction);
  assert.deepEqual(reopened.editable.presentation, { hero, overview });
  assert.deepEqual(reopened.editable.images, document.images);
  for (const [index, image] of document.images.entries()) {
    const response = await fetch(`${restarted.base}${ROOT}/images/${image.assetId}?scope=${sourceScope}`);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), photos[index]);
  }
  assert.equal(f.store.getObject(f.a.token, 'species', speciesId).approval, 'draft');
  assert.deepEqual(await Promise.all(f.originalFiles.map(file => readFile(join(f.repoRoot, file)))), f.originalBytes);

  const amselDirectory = join(f.repoRoot, 'species-assets', f.record.assets.assetName);
  const amselPortraitMetadata = JSON.stringify({ version: 1, german_name: f.record.input.german,
    scientific_name: `${f.record.input.genus} ${f.record.input.species}`, type: 'Foto',
    sha256: f.record.assets.files['portrait.webp'].sha256 });
  await writeFile(join(amselDirectory, 'portrait.json'), amselPortraitMetadata, { flag: 'wx' });
  await writeFile(join(f.repoRoot, 'lastSavedAssessmentId.json'), '{}\n', { flag: 'wx' });
  const readJsonFile = async name => JSON.parse(await readFile(join(f.repoRoot, name), 'utf8'));
  const originalRegistry = await readJsonFile('species-assets-overrides.json');
  const amselFiles = f.record.assets.files;
  originalRegistry.assets[f.record.assets.assetName].spectrogram = {
    soundSha256: amselFiles['sound.mp3'].sha256, spectrogramSha256: amselFiles['spectrogram.webp'].sha256, stale: false,
  };
  await writeFile(join(f.repoRoot, 'species-assets-overrides.json'), JSON.stringify(originalRegistry));
  const [originalInput, originalData] = await Promise.all(['species_list.json', 'speciesData.json'].map(readJsonFile));
  const gitRoot = assertTestTempPath(f.repoRoot);
  const remote = assertTestTempPath(join(gitRoot, 'publication-fixture.git'));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=fixture-no-hooks', ...args], {
    cwd: gitRoot, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: join(gitRoot, 'fixture-no-config'), GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('init', '--quiet', '--bare', remote);
  git('config', 'user.name', 'Arten-Explorer publication fixture');
  git('config', 'user.email', 'publication@example.invalid');
  await writeFile(join(gitRoot, 'docs', 'project-status.md'), '# Isolierter Projektstatus\n', { flag: 'wx' });
  git('add', '--', ...f.originalFiles, 'lastSavedAssessmentId.json', 'species-assets/Amsel/portrait.json', 'docs/project-status.md');
  git('commit', '--quiet', '-m', 'Ausgangsstand für isolierte Veröffentlichung');
  const remoteBase = git('rev-parse', 'HEAD');
  git('remote', 'add', 'fixture', remote);
  git('push', '--quiet', '-u', 'fixture', 'HEAD:refs/heads/main');
  await json(await restarted.post('/api/shared-project/connect', { baseUrl: f.address.url, username: f.a.user.username, password: f.project.password }), 200);
  const art = await json(await fetch(`${restarted.base}${speciesRoute}`), 200);
  const sharedApproval = await json(await restarted.post(`${speciesRoute}/approval/preview`, { sourceScope,
    expectedRevision: art.revision, expectedEditRevision: art.editRevision, readerCatalogVersion: 2 }), 200);
  assert.deepEqual(sharedApproval.missingMedia, []);
  await json(await restarted.post(`${speciesRoute}/approval/approve`, { token: sharedApproval.token }), 200);
  const transferRoute = `${speciesRoute}/website-transfer`;
  const prepare = await json(await restarted.post(transferRoute, { sourceScope, expectedRevision: art.revision }), 200);
  assert.equal(prepare.repository.operation, 'create');
  assert.ok(prepare.repository.files.includes('docs/project-status.md'));
  assert.equal(prepare.soundIncluded, false);
  assert.deepEqual(await readJsonFile('species_list.json'), originalInput);
  assert.deepEqual(await readJsonFile('speciesData.json'), originalData);
  const applied = await json(await restarted.post(`${transferRoute}/apply`, { token: prepare.repository.token }), 200);
  assert.equal(applied.sha256, prepare.repository.sha256);
  assert.equal(applied.revision, art.revision);
  const preparedProjectStatus = await readFile(join(f.repoRoot, 'docs/project-status.md'), 'utf8');
  assert.match(preparedProjectStatus, /\| Aktive Arten \| 2 \|/u);
  const [input, data, missing] = await Promise.all(['species_list.json', 'speciesData.json', 'fehlende_elemente_report.json'].map(readJsonFile));
  assert.deepEqual(input.slice(0, -1), originalInput);
  assert.deepEqual(data.slice(0, -1), originalData);
  assert.equal(input.at(-1).german, values.german);
  assert.equal(data.at(-1).URLSlug, speciesId);
  assert.equal(data.at(-1)['Assessment ID'], assessmentId);
  assert.equal(missing.counts.totalSpecies, 2);
  assert.deepEqual(missing.missing.soundMp3, [values.german]);
  assert.ok(!missing.missing.maps.includes(values.german));
  const current = f.store.getObject(f.a.token, 'species', speciesId);
  for (const slot of ['map.jpg', 'portrait.webp']) {
    assert.equal(sha256(await readFile(join(f.repoRoot, 'species-assets', current.data.assets.assetName, slot))), current.data.assets.files[slot].sha256);
  }
  for (const [slot, file] of Object.entries(f.record.assets.files)) assert.equal(sha256(await readFile(join(amselDirectory, slot))), file.sha256);
  assert.equal(await readFile(join(amselDirectory, 'portrait.json'), 'utf8'), amselPortraitMetadata);
  assert.equal((await json(await fetch(`${restarted.base}${pageRoute}`), 200)).published, false);

  const origin = 'https://www.fnwildlifetravel.de';
  const amselUrl = `${origin}/wildlife/heimische-tierwelt/${f.record.id}`;
  const lionUrl = `${origin}${targetPath}`;
  const htmlPage = (url, body) => `<html><head><title>Öffentliche Prüfseite</title><link rel="canonical" href="${url}"></head><body><main>${body}</main></body></html>`;
  const pages = new Map([[f.record.id, { url: amselUrl, html: htmlPage(amselUrl,
    '<div class="sqs-block-html" id="amsel-text"><h3>Amsel</h3><h4>Allgemein</h4><h4>Aussehen</h4><p>Prüftext der bisherigen Art.</p></div>') }]]);
  const mediaRegistry = await readJsonFile('species-assets-overrides.json');
  const mediaFiles = new Map([...Object.entries(amselFiles).map(([slot]) => [
    `Amsel/${slot}`, join(amselDirectory, slot),
  ]), ['Amsel/portrait.json', join(amselDirectory, 'portrait.json')], ...['map.jpg', 'portrait.webp', 'portrait.json'].map(slot => [
    `${current.data.assets.assetName}/${slot}`, join(f.repoRoot, 'species-assets', current.data.assets.assetName, slot),
  ])]);
  async function verifyMedia(item) {
    const path = decodeURIComponent(new URL(item.url).pathname.split('/species-assets/').at(-1));
    assert.ok(mediaFiles.has(path));
    const bytes = await readFile(mediaFiles.get(path));
    assert.equal(bytes.length, item.bytes);
    assert.equal(sha256(bytes), item.sha256);
  }
  async function release(speciesData, generatedAt, options = {}) {
    const snapshot = await exportSpeciesCatalog({ speciesData, speciesList: input, pages, missingMediaReport: missing,
      assetsRoot: join(f.repoRoot, 'species-assets'), generatedAt });
    assert.equal(snapshot.complete, true, JSON.stringify(snapshot.issues));
    return buildPublicCatalogRelease({ snapshot, speciesData, pages, mediaRegistry, missingMediaReport: missing,
      verifyMedia, commit: 'a'.repeat(40), ...options });
  }

  const before = await release([originalData[0]], '2026-11-20T10:00:00.000Z');
  const baseline = { source: 'published', sha256: before.manifest.catalogSha256,
    catalog: decodePublicAppCatalogPayload(before.bytes, before.manifest) };
  const sitemap = [{ url: amselUrl }, { url: lionUrl }];
  const discover = () => discoverPublicCatalogSources(data, sitemap, baseline.catalog, undefined, {
    fetchImpl: async (url, options) => {
      assert.equal(options.credentials, 'omit');
      assert.ok(sitemap.some(entry => entry.url === url));
      const page = [...pages.values()].find(entry => entry.url === url);
      return page ? new Response(page.html, { headers: { 'content-type': 'text/html' } }) : new Response(null, { status: 404 });
    },
  });
  const disabled = await discover();
  assert.deepEqual(disabled.pending, [speciesId]);
  assert.deepEqual(disabled.speciesData, originalData);
  assert.equal((await release(disabled.speciesData, '2026-11-21T09:00:00.000Z', { baseline })).decision.status, 'unchanged');

  const cmsPlan = plan.artifact.payload, gallery = galleryFor(cmsPlan);
  const galleryMarkup = prepareSquarespaceFigureGallery(gallery, { layout: 'figures', blockId: `block-${pageId}`,
    mediaBindings: gallery.map(image => {
      const receipt = galleryReceipts.get(image.id);
      return { usageId: image.id, assetId: image.assetId, sha256: image.sha256, bytes: image.bytes,
        mimeType: image.mimeType, cmsAssetId: receipt.assetId, cmsItemId: cmsGalleryItemId(receipt.fileName), sourceUrl: receipt.sourceUrl };
    }) }, cmsPlan).html;
  const sections = cmsPlan.structure.slots.flatMap(slot => {
    if (slot.type === 'heading') return `<h${slot.level}>${slot.text}</h${slot.level}>`;
    if (slot.type === 'richtext') return slot.html;
    return [];
  }).join('');
  pages.set(speciesId, { url: lionUrl, html: htmlPage(lionUrl,
    `<div class="sqs-block-html" id="lion-text">${sections}</div>${galleryMarkup}`) });
  const enabled = await discover();
  assert.deepEqual(enabled.pending, []);
  const checkedGallery = new Set();
  const published = await release(enabled.speciesData, '2026-11-21T10:00:00.000Z', { baseline, verifyUnchangedMedia: false,
    verifyGalleryPhoto: url => checkedGallery.add(new URL(url).pathname) });
  const decoded = decodePublicAppCatalogPayload(published.bytes, published.manifest);
  assert.deepEqual(published.decision.addedSpecies, [speciesId]);
  assert.deepEqual(published.decision.changedSpecies, []);
  assert.equal(checkedGallery.size, photos.length);
  const lion = decoded.species.find(entry => entry.id === speciesId);
  assert.equal(lion.firstPublishedAt, '2026-11-21T10:00:00.000Z');
  assert.ok(lion.sections.some(section => section.title === 'Fortpflanzung' && section.text === 'Synthetischer Fachtext reproduction'));
  assert.deepEqual(lion.media.gallery.map(image => [new URL(image.url).pathname, image.alt, image.caption]),
    gallery.map(image => [new URL(galleryReceipts.get(image.id).sourceUrl).pathname, image.alt, image.caption]));

  const verified = await f.restart();
  const previewPath = '/api/pipeline/preview';
  const scopedReview = { mode: 'transfer', sharedReleaseScope: sourceScope };
  const legacy = await json(await verified.post(previewPath, { mode: 'transfer' }), 409);
  assert.match(legacy.error, /gemeinsame Artfassungen/u);
  assert.equal(typeof (await json(await verified.post(previewPath, scopedReview), 200)).token, 'string');
  const bytesBeforeRemoteEdit = await readFile(join(f.repoRoot, 'speciesData.json'));
  f.store.submitChange(f.b.token, { changeId: randomUUID(), kind: 'species', id: speciesId, baseRevision: current.revision,
    data: { ...current.data, editorialRubrics: { ...current.data.editorialRubrics,
      appearance: { state: 'active', text: 'Fachtext einer zweiten Redaktion.' } } } });
  const edited = f.store.getObject(f.b.token, 'species', speciesId);
  assert.notEqual(edited.revision, current.revision);
  assert.equal(edited.approval, 'draft');
  await json(await verified.post(previewPath, scopedReview), 409, 'public_transfer_approval_changed');
  f.store.approveObject(f.b.token, 'species', speciesId, { expectedRevision: edited.revision });
  await json(await verified.post(previewPath, scopedReview), 409, 'public_transfer_approval_changed');
  const recheck = await json(await verified.post(transferRoute, { sourceScope, expectedRevision: edited.revision }), 200);
  assert.equal(recheck.repository.operation, 'renew');
  assert.deepEqual(recheck.repository.files, []);
  const renewed = await json(await verified.post(`${transferRoute}/apply`, { token: recheck.repository.token }), 200);
  assert.equal(renewed.revision, edited.revision);
  assert.deepEqual(await readFile(join(f.repoRoot, 'speciesData.json')), bytesBeforeRemoteEdit);
  assert.equal(typeof (await json(await verified.post(previewPath, scopedReview), 200)).token, 'string');
  assert.equal(git('ls-remote', 'fixture', 'refs/heads/main'), `${remoteBase}\trefs/heads/main`);

  const publication = createProjectPublicationService({ repoRoot: gitRoot });
  const journal = createWebsiteReleaseBindings({ repoRoot: gitRoot, storageRoot: join(gitRoot, 'Daten') });
  const releaseState = await publication.sharedWebsiteReleaseState();
  const { tree, commit } = await publication.prepareReviewedWebsiteCommit(releaseState);
  await publication.verifiedWebsiteCommit(releaseState, tree, commit);
  assert.equal(git('show', `${commit}:docs/project-status.md`), preparedProjectStatus.trim());
  const { fingerprint: releaseFingerprint } = await journal.read();
  await journal.recordPublication(releaseFingerprint, releaseState, commit);

  const afterInterruptedCheck = await f.restart();
  const notYetPublished = await json(await afterInterruptedCheck.post(previewPath, scopedReview), 200);
  assert.equal(notYetPublished.websitePublicationRetry, true);
  assert.equal(typeof notYetPublished.token, 'string');
  assert.equal(await journal.readPublication(), null);
  assert.equal((await journal.read()).bindings.length, 1);
  assert.equal(git('ls-remote', 'fixture', 'refs/heads/main'), `${remoteBase}\trefs/heads/main`);

  await journal.recordPublication(releaseFingerprint, releaseState, commit);
  git('push', '--quiet', `--force-with-lease=${releaseState.ref}:${releaseState.parent}`, 'fixture', `${commit}:${releaseState.ref}`);
  assert.equal(git('rev-parse', 'HEAD'), remoteBase);
  f.store.submitChange(f.b.token, { changeId: randomUUID(), kind: 'species', id: speciesId, baseRevision: edited.revision,
    data: { ...edited.data, editorialRubrics: { ...edited.data.editorialRubrics,
      appearance: { state: 'active', text: 'Neue Arbeitsfassung nach der Veröffentlichung.' } } } });
  const afterPush = await f.restart();
  assert.equal((await json(await fetch(`${afterPush.base}/api/pending-changes`), 200)).websitePublicationPending, true);
  assert.deepEqual(await json(await afterPush.post(previewPath, scopedReview), 200), { websitePublicationRecovered: true });
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('ls-remote', 'fixture', 'refs/heads/main'), `${commit}\trefs/heads/main`);
  assert.equal(await journal.readPublication(), null);
  assert.deepEqual((await journal.read()).bindings, []);
});

test('offline Explorer restart retains queued pages and images, permits existing species edits, and only sends on explicit sync',async t=>{
  const f=await createPageAuthoringExplorerFixture(t),draftId='offline-restart-page',pagePath=`${ROOT}/drafts/${draftId}`;
  const speciesPath=`/api/shared-project/species/${f.record.id}`;
  await json(await f.post('/api/shared-project/connect',{baseUrl:f.address.url,username:f.a.user.username,password:f.project.password}),200);
  const {sourceScope}=await json(await fetch(`${f.base}${ROOT}`),200);
  let page=await json(await f.post(`${ROOT}/drafts`,{sourceScope,draftId,mutationId:randomUUID(),templateId:'fn-compact-20261031',slug:f.record.id,parentPath:'/wildlife/heimische-tierwelt'}),200);
  const image=await json(await f.post(`${ROOT}/images/import`,{sourceScope,dataBase64:f.photo.toString('base64'),attribution:'Eigenes Testfoto'}),200);
  const document={...page.editable,title:'Bereits gespeicherter lokaler Seitentext',images:[{
    id:'offline-gallery-image',assetId:image.image.id,alt:'Synthetische Aufnahme',caption:'Vor dem Neustart',decorative:false}]};
  page=await json(await f.post(`${pagePath}/save`,{sourceScope,mutationId:randomUUID(),expectedRevision:page.draft.revision,document}),200);
  assert.equal(page.sync.state,'queued');
  const remotePageId=pageAuthoringObjectId(draftId),beforePage=f.store.getObject(f.a.token,'page',remotePageId);
  const beforeSpecies=f.store.getObject(f.a.token,'species',f.record.id);
  const seenProject=f.projectRequests.length,seenPublic=f.publicRequests.length;
  f.setOffline(true);
  const first=await f.restart();
  const cached=await json(await fetch(`${first.base}${ROOT}`),200);
  assert.equal(cached.connection,'offline');assert.equal(cached.sourceScope,sourceScope);
  assert.equal(cached.permissions.canEdit,true);assert.equal(cached.permissions.canCreate,false);assert.equal(cached.permissions.canApprove,false);
  const local=await json(await fetch(`${first.base}${pagePath}`),200);
  assert.equal(local.sync.state,'queued');assert.equal(local.draft.revision,page.draft.revision);
  const media=await fetch(`${first.base}${ROOT}/images/${image.image.id}?scope=${sourceScope}`);
  assert.equal(media.status,200);assert.deepEqual(Buffer.from(await media.arrayBuffer()),f.photo);
  const updated={...local.editable,images:[{...local.editable.images[0],caption:'Nach dem Neustart offline geändert'}]};
  page=await json(await first.post(`${pagePath}/save`,{sourceScope,mutationId:randomUUID(),expectedRevision:local.draft.revision,document:updated}),200);
  assert.equal(page.sync.state,'queued');
  const shown=await json(await fetch(`${first.base}${speciesPath}`),200);
  const speciesPreview=await json(await first.post(`${speciesPath}/preview`,{sourceScope,expectedEditRevision:shown.editRevision,
    values:{germanName:shown.germanName,englishName:shown.englishName,scientificName:shown.scientificName,...shown.manual,size:'24 cm'}}),200);
  const species=await json(await first.post(`${speciesPath}/save`,{token:speciesPreview.token}),200);
  assert.equal(species.queued,true);assert.equal(species.species.manual.size,'24 cm');
  const second=await f.restart();
  assert.equal((await json(await fetch(`${second.base}${speciesPath}`),200)).manual.size,'24 cm');
  const persisted=await json(await fetch(`${second.base}${pagePath}`),200);
  assert.equal(persisted.draft.revision,page.draft.revision);assert.equal(persisted.editable.images[0].caption,updated.images[0].caption);
  assert.equal(f.projectRequests.length,seenProject);assert.equal(f.publicRequests.length,seenPublic);
  assert.deepEqual(f.store.getObject(f.a.token,'page',remotePageId),beforePage);
  assert.deepEqual(f.store.getObject(f.a.token,'species',f.record.id),beforeSpecies);
  assert.equal((await second.server.readLocalWorkState()).pendingChanges.hasPendingChanges,true);
  f.setOffline(false);
  await json(await second.post('/api/shared-project/refresh'),200);
  assert.deepEqual(f.store.getObject(f.a.token,'page',remotePageId),beforePage);
  const completed=await json(await second.post('/api/shared-project/sync'),200);
  assert.deepEqual(completed.pageAuthoringReconciliation,{checked:true,confirmed:1,conflicts:0});
  assert.equal(f.store.getObject(f.a.token,'page',remotePageId).data.document.images[0].caption,updated.images[0].caption);
  const remoteSpecies=f.store.getObject(f.a.token,'species',f.record.id);
  assert.equal(remoteSpecies.data.input.size,'24 cm');assert.equal(remoteSpecies.approvedRevision,null);
  const synced=await json(await fetch(`${second.base}${pagePath}`),200);
  assert.equal(synced.sync.state,'synced');assert.equal(synced.sync.localPending,false);
  assert.equal((await second.server.readLocalWorkState()).pendingChanges.hasPendingChanges,false);
  assert.equal(synced.published,false);
  for(let index=0;index<f.originalFiles.length;index++)assert.deepEqual(await readFile(join(f.repoRoot,f.originalFiles[index])),f.originalBytes[index]);
});

test('regular Explorer routes review and adopt a decided shared page conflict without a new remote version',async t=>{
  const f=await createPageAuthoringExplorerFixture(t),draftId='page-conflict-http',objectId=pageAuthoringObjectId(draftId),path=`${ROOT}/drafts/${draftId}`;
  await json(await f.post('/api/shared-project/connect',{baseUrl:f.address.url,username:f.a.user.username,password:f.project.password}),200);
  const {sourceScope}=await json(await fetch(`${f.base}${ROOT}`),200);
  let local=await json(await f.post(`${ROOT}/drafts`,{sourceScope,draftId,mutationId:randomUUID(),templateId:'fn-compact-20261031',slug:f.record.id,parentPath:'/wildlife/heimische-tierwelt'}),200);
  const initial=f.store.getObject(f.a.token,'page',objectId),localDocument={...local.editable,title:'Persönliche Fassung für den Verlauf'};
  local=await json(await f.post(`${path}/save`,{sourceScope,mutationId:randomUUID(),expectedRevision:local.draft.revision,document:localDocument}),200);
  const serverDocument={...initial.data.document,title:'Parallel bearbeitete gemeinsame Fassung'};
  f.store.submitChange(f.b.token,{changeId:'page-conflict-http-edit',kind:'page',id:objectId,baseRevision:initial.revision,
    data:encodePageAuthoringDraft({id:draftId,revision:fingerprint('http fixture remote revision'),document:serverDocument,contentHash:fingerprint(serverDocument)})});
  const completed=await json(await f.post('/api/shared-project/sync'),200);
  assert.deepEqual(completed.pageAuthoringReconciliation,{checked:true,confirmed:0,conflicts:1});
  local=await json(await fetch(`${f.base}${path}`),200);
  assert.equal(local.sync.state,'conflict');
  const input={sourceScope,expectedRevision:local.draft.revision,expectedBindingRevision:local.sync.bindingRevision};
  const preview=await json(await f.post(`${path}/conflict-preview`,input),200);
  assert.equal(preview.queueOpen,true);assert.equal(preview.serverDocument.title,serverDocument.title);assert.equal(preview.localDocument.title,localDocument.title);
  await json(await f.post(`${path}/conflict-preview?scope=${sourceScope}`,input),400,'invalid_scope');
  const [conflict]=await json(await fetch(`${f.base}/api/shared-project/conflicts`),200);
  assert.match(conflict.pageReview.hash,/^[a-f0-9]{64}$/);
  const decision={expectedRevision:preview.serverRevision,pageChoice:{reviewHash:conflict.pageReview.hash,changeId:null}};
  await json(await f.post(`/api/shared-project/conflicts/${conflict.id}/resolve`,{...decision,pageChoice:{...decision.pageChoice,reviewHash:'0'.repeat(64)}}),409,'conflict_review_changed');
  await json(await f.post(`/api/shared-project/conflicts/${conflict.id}/resolve`,decision),200);
  const ready=await json(await f.post(`${path}/conflict-preview`,input),200);assert.equal(ready.queueOpen,false);
  const before=f.store.getObject(f.a.token,'page',objectId);
  const updated=await json(await f.post(`${path}/conflict-adopt`,{...input,serverRevision:ready.serverRevision,serverDataHash:ready.serverDataHash,mutationId:randomUUID(),confirmed:true}),200);
  assert.equal(updated.draft.document.title,serverDocument.title);assert.equal(updated.draft.parentRevision,local.draft.revision);
  assert.equal(updated.approval,null);assert.equal(updated.cms,null);assert.equal(updated.published,false);
  assert.deepEqual(f.store.getObject(f.a.token,'page',objectId),before);
});

for (const chooseLocal of [true,false]) test(`two retained local page versions support an explicit ${chooseLocal?'local':'server'} choice against the latest server revision`,async t=>{
  const f=await createPageAuthoringExplorerFixture(t),draftId='page-followups-http',objectId=pageAuthoringObjectId(draftId),path=`${ROOT}/drafts/${draftId}`;
  await json(await f.post('/api/shared-project/connect',{baseUrl:f.address.url,username:f.a.user.username,password:f.project.password}),200);
  const {sourceScope}=await json(await fetch(`${f.base}${ROOT}`),200);
  let local=await json(await f.post(`${ROOT}/drafts`,{sourceScope,draftId,mutationId:randomUUID(),templateId:'fn-compact-20261031',slug:f.record.id,parentPath:'/wildlife/heimische-tierwelt'}),200);
  async function save(title) {local=await json(await f.post(`${path}/save`,{sourceScope,mutationId:randomUUID(),expectedRevision:local.draft.revision,document:{...local.editable,title}}),200);}
  await save('Erster lokaler Entwurf');
  f.setChangeRequestsUncertain(true);
  local=await json(await f.post(`${path}/sync`,{sourceScope,expectedRevision:local.draft.revision,expectedBindingRevision:local.sync.bindingRevision}),200);
  assert.equal(local.sync.errorCode,'offline');
  await save('Zweiter lokaler Entwurf');
  const history=[{kind:'approval',decision:{marker:'historische Serverentscheidung'}}];
  function foreign(title,base){const document={...base.data.document,title};return f.store.submitChange(f.b.token,{changeId:randomUUID(),kind:'page',id:objectId,baseRevision:base.revision,
    data:encodePageAuthoringDraft({id:draftId,revision:fingerprint(title),document,contentHash:fingerprint(document)},{history})}).object;}
  const firstServer=foreign('Änderung am zweiten PC',f.store.getObject(f.b.token,'page',objectId));
  f.setChangeRequestsUncertain(false);
  await json(await f.post('/api/shared-project/sync'),200);
  const getConflict=async()=> (await json(await fetch(`${f.base}/api/shared-project/conflicts`),200))[0];
  let conflict=await getConflict();
  assert.deepEqual(conflict.localVersions.map(version=>version.data.document.title),['Erster lokaler Entwurf','Zweiter lokaler Entwurf']);
  const resolve=entry=>f.post(`/api/shared-project/conflicts/${entry.id}/resolve`,{expectedRevision:entry.latestServer.revision,
    pageChoice:{reviewHash:entry.pageReview.hash,changeId:chooseLocal?entry.localVersions[1].changeId:null}});
  const newerServer=foreign('Spätere Änderung am zweiten PC',firstServer);
  await json(await resolve(conflict),409,'object_changed');
  assert.deepEqual(f.store.getObject(f.b.token,'page',objectId),newerServer);
  await json(await f.post('/api/shared-project/refresh'),200);
  conflict=await getConflict();
  assert.equal(conflict.latestServer.revision,newerServer.revision);
  const chosen=await json(await resolve(conflict),200);
  assert.equal(chosen.data.document.title,chooseLocal?'Zweiter lokaler Entwurf':'Spätere Änderung am zweiten PC');
  if(!chooseLocal)assert.equal(chosen.revision,newerServer.revision);
  assert.deepEqual(chosen.data.history,history);
  assert.equal(chosen.data.approval,null);assert.equal(chosen.data.cms,null);
  assert.equal(chosen.localPending,false);assert.equal(chosen.localConflict,false);
  assert.equal(f.store.getObject(f.b.token,'page',objectId).revision,chosen.revision);
});

for(const recover of [false,true])test(recover ? 'HTTP recheck confirms only the already bound draft after an Explorer restart'
  : 'HTTP can save and read back an unpublished draft before the public FN data is available',async t=>{
  const calls=[];let f,observed;
  const cmsAdapter={pageAuthoringAvailable:true,async checkNewTarget(path){calls.push('target');return {path,exists:false,parentPath:path.slice(0,path.lastIndexOf('/')),
    parentExists:true,online:true,observationId:randomUUID(),checkedAt:new Date().toISOString()};},
  async createUnpublishedPage(payload,{beforeWrite,assertCurrent,readMedia,rememberSaveBinding,signal}) {
    calls.push('browser');signal.throwIfAborted();const dispatch=await beforeWrite({signal});calls.push('dispatched');await assertCurrent();
    const gallery=payload.structure.slots.find(slot=>slot.type==='gallery');
    for(const image of gallery.items)assert.deepEqual(await readMedia(image.assetId),f.photo);
    if(recover) {
      observed=createCmsBoundSaveTestProof(payload,dispatch);
      await rememberSaveBinding(observed.binding);
      throw Object.assign(new Error('Synthetic save response lost'),{code:'SQUARESPACE_PAGE_SAVE_UNCONFIRMED'});
    }
    return createCmsReadbackTestProof({payload});
  },async recheckUnpublishedPage(payload,{saveBinding,assertCurrent,signal,...options}) {
    calls.push('recheck');assert.equal(recover,true);assert.equal(payload.planHash,observed.binding.planHash);
    assert.deepEqual(options,{});assert.deepEqual(saveBinding,observed.binding);signal.throwIfAborted();await assertCurrent();
    return observed.proof;
  }};
  f=await createPageAuthoringExplorerFixture(t,{cmsAdapter,speciesSlug:'fn-cms-http-fixture',publicRuntimeAvailable:recover});
  await json(await f.post('/api/shared-project/connect',{baseUrl:f.address.url,username:f.a.user.username,password:f.project.password}),200);
  const state=await json(await fetch(`${f.base}${ROOT}`),200);assert.equal(state.cmsAvailable,true);
  const sourceScope=state.sourceScope,draftId='cms-http-fixture',path=`${ROOT}/drafts/${draftId}`;
  let page=await json(await f.post(`${ROOT}/drafts`,{sourceScope,draftId,mutationId:randomUUID(),templateId:'fn-compact-20261031',slug:f.record.id,parentPath:'/wildlife/heimische-tierwelt'}),200);
  assert.equal(page.draft.document.species.runtimeReady,recover);
  const image=await json(await f.post(`${ROOT}/images/import`,{sourceScope,dataBase64:f.photo.toString('base64'),attribution:'Nur synthetische CMS-Prüfung'}),200);
  const document=structuredClone(page.editable);
  for(const section of document.sections)if(!['general','map'].includes(section.id))section.blocks=[{type:'paragraph',text:`Synthetischer Fachtext ${section.id}`}];
  document.images=[{id:'cms-http-image',assetId:image.image.id,alt:'Synthetische Aufnahme',caption:'Geprüfte Beschriftung',decorative:false}];
  page=await json(await f.post(`${path}/save`,{sourceScope,mutationId:randomUUID(),expectedRevision:page.draft.revision,document}),200);
  const expectedRevision=page.draft.revision,preview=await json(await f.post(`${path}/preview`,{sourceScope,mutationId:randomUUID(),expectedRevision}),200);
  if(!recover)assert.equal(preview.report.findings.find(item=>item.code==='runtime_species_missing').blocking,false);
  page=await json(await f.post(`${path}/approve`,{sourceScope,mutationId:randomUUID(),expectedRevision,previewId:preview.artifact.id,
    reportHash:preview.report.reportHash,review:{texts:true,images:true,layout:true},missingAltAcknowledged:[]}),200);
  page=await json(await f.post(`${path}/sync`,{sourceScope,expectedBindingRevision:page.sync.bindingRevision}),200);
  assert.equal(page.sync.sharedApprovalConfirmed,true);
  const plan=await json(await f.post(`${path}/prepare-cms-plan`,{sourceScope,mutationId:randomUUID(),expectedRevision,approvalId:page.approval.id}),200);
  const begun=await json(await f.post(`${path}/begin-cms-attempt`,{sourceScope,mutationId:randomUUID(),expectedRevision,planId:plan.artifact.id}),200);
  assert.equal(begun.cms.status,'prepared');assert.equal(calls.includes('browser'),false);
  const execute={sourceScope,draftId,attemptId:begun.cms.id,expectedStateRevision:begun.cms.stateRevision};
  await json(await f.post(`${path}/create-unpublished-page`,{...execute,readback:{page:{enabled:false}},role:'admin'}),400,'invalid_fields');
  let done=await json(await f.post(`${path}/create-unpublished-page`,execute),200);
  const active=recover ? await f.restart() : f;
  if(recover) {
    assert.equal(done.cms.status,'uncertain');assert.equal(done.cms.canRecheckSave,true);
    await json(await active.post('/api/shared-project/refresh'),200);
    const pending=await json(await fetch(`${active.base}${path}`),200);
    assert.equal(pending.connection,'online');
    assert.equal(pending.cms.canRecheckSave,true);
    const recheck={...execute,expectedStateRevision:pending.cms.stateRevision};
    await json(await active.post(`${path}/recheck-squarespace-save`,{...recheck,saveBinding:observed.binding}),400,'invalid_fields');
    done=await json(await active.post(`${path}/recheck-squarespace-save`,recheck),200);
    assert.equal(done.cms.canRecheckSave,false);
    assert.equal(calls.filter(call=>call==='recheck').length,1);
  }
  assert.equal(done.cms.status,'saved-unpublished');assert.equal(done.cms.matchesCurrentRevision,true);assert.equal(done.published,false);
  assert.equal(done.externalPublication,'not-performed');assert.equal(done.cms.receipt.schemaVersion,2);
  assert.equal(done.cms.receipt.readback.page.enabled,false);assert.equal(done.cms.receipt.mediaBindings[0].assetId,image.image.id);
  await json(await active.post(`${path}/create-unpublished-page`,execute),409,'cms_repeat_blocked');
  assert.equal(calls.filter(call=>call==='browser').length,1);
  const remote=f.store.getObject(f.a.token,'page',pageAuthoringObjectId(draftId));
  assert.equal(remote.data.cms,null,'local CMS proof does not invent a trusted shared execution receipt');
  for(let index=0;index<f.originalFiles.length;index++)assert.deepEqual(await readFile(join(f.repoRoot,f.originalFiles[index])),f.originalBytes[index]);
});

test('echter Explorer verbindet Artseitenredaktion, verwaltete Bilder und interne Freigabe mit Shared HTTP und erhält Originaldateien',async t=>{
  const f=await createPageAuthoringExplorerFixture(t);
  const loggedOut=await json(await fetch(`${f.base}${ROOT}`),200);
  assert.equal(loggedOut.available,false);assert.deepEqual(loggedOut.drafts,[]);assert.equal(f.publicRequests.length,0);
  await t.test('fremder Browserursprung und fehlende lokale Sitzung werden vor jeder Entwurfsaktion abgewiesen',async()=>{
    await json(await fetch(`${f.base}${ROOT}`,{headers:{Origin:'https://foreign.example','Sec-Fetch-Site':'cross-site'}}),403);
    await json(await fetch(`${f.base}${ROOT}/drafts`,{method:'POST',headers:{'Content-Type':'application/json',Origin:f.base},body:'{}'}),403);
    await json(await f.post(`${ROOT}/drafts`,{}, {Origin:'https://foreign.example'}),403);
    assert.equal(f.store.listObjects(f.a.token).filter(object=>object.kind==='page').length,0);
  });
  await json(await f.post('/api/shared-project/connect',{baseUrl:f.address.url,username:f.a.user.username,password:f.project.password}),200);
  const status=await json(await fetch(`${f.base}${ROOT}`),200);
  assert.equal(status.available,true);assert.equal(status.permissions.canApprove,true);assert.equal(status.templates.length,3);
  assert.equal(f.publicRequests.length,0,'status reads only cached/local state');
  const sourceScope=status.sourceScope,badScope=sourceScope==='a'.repeat(64)?'b'.repeat(64):'a'.repeat(64),draftId='http-page-fixture';
  const createInput={sourceScope,draftId,mutationId:randomUUID(),templateId:'fn-compact-20261031',slug:f.record.id,parentPath:'/wildlife/heimische-tierwelt'};
  await t.test('ungültige Fachfelder ergeben HTTP 400 statt eines internen Serverfehlers',async()=>{
    await json(await f.post(`${ROOT}/drafts`,{...createInput,mutationId:randomUUID(),role:'admin'}),400,'invalid_fields');
  });
  await t.test('eine fremde persönliche Quellenbindung ergibt HTTP 409 und erstellt keine Seite',async()=>{
    await json(await f.post(`${ROOT}/drafts`,{...createInput,mutationId:randomUUID(),sourceScope:badScope}),409,'workspace_changed');
    assert.equal(f.store.listObjects(f.a.token).filter(object=>object.kind==='page').length,0);
  });
  let page=await json(await f.post(`${ROOT}/drafts`,createInput),200);
  assert.equal(page.draft.document.species.runtimeReady,true);assert.equal(page.draft.document.species.assetName,'Amsel');
  assert.equal(page.draft.document.species.slug,f.record.id);assert.equal(page.sync.state,'synced');assert.equal(page.cms,null);
  assert.equal(JSON.stringify(page).includes('private original'),false);
  const createdRevision=page.draft.revision,objectId=pageAuthoringObjectId(draftId),initialRemote=f.store.getObject(f.a.token,'page',objectId);
  const image=await json(await f.post(`${ROOT}/images/import`,{sourceScope,dataBase64:f.photo.toString('base64'),attribution:'Eigene synthetische Aufnahme'}),200);
  assert.match(image.image.id,/^image-[a-f0-9-]{36}$/);assert.equal(image.image.localAvailable,true);assert.equal(image.image.remoteBacked,false);
  assert.equal(image.image.sha256,sha256(f.photo));assert.equal(Object.hasOwn(image.image,'buffer'),false);
  const beforeUpload=await fetch(`${f.address.url}/api/v1/media/${image.image.id}`,{headers:{Authorization:`Bearer ${f.a.token}`}});
  assert.equal(beforeUpload.status,404);await beforeUpload.text();
  const imagePath=`${ROOT}/images/${image.image.id}`;
  await t.test('die Bildroute verlangt Browserursprung und eindeutige aktuelle Quellenbindung',async()=>{
    await json(await fetch(`${f.base}${imagePath}`),400,'invalid_image_scope');
    await json(await fetch(`${f.base}${imagePath}?scope=${sourceScope}`,{headers:{Origin:'https://foreign.example','Sec-Fetch-Site':'cross-site'}}),403);
    await json(await fetch(`${f.base}${imagePath}?scope=${badScope}`),409,'workspace_changed');
  });
  const served=await fetch(`${f.base}${imagePath}?scope=${sourceScope}`);
  assert.equal(served.status,200);assert.equal(served.headers.get('content-type'),'image/png');
  assert.equal(served.headers.get('x-content-type-options'),'nosniff');assert.equal(served.headers.get('cache-control'),'no-store');
  assert.deepEqual(Buffer.from(await served.arrayBuffer()),f.photo);
  const document=structuredClone(page.editable);document.title='Vollständiger synthetischer Amselentwurf';
  document.introduction=[{type:'paragraph',text:'Nur synthetischer Prüfinhalt, keine Veröffentlichung.'}];
  for(const section of document.sections)if(!['general','map'].includes(section.id))section.blocks=[{type:'paragraph',text:`Gelieferter synthetischer Fachtext für ${section.id}`}];
  document.images=[{id:'gallery-use-one',assetId:image.image.id,alt:'Synthetisches Amsel-Prüfbild',caption:'Bewusst erhaltene Beschriftung ohne Punkt',decorative:false}];
  page=await json(await f.post(`${ROOT}/drafts/${draftId}/save`,{sourceScope,mutationId:randomUUID(),expectedRevision:page.draft.revision,document}),200);
  assert.equal(page.sync.state,'queued');assert.equal(page.draft.document.images[0].asset.sha256,image.image.sha256);
  assert.equal(page.draft.document.images[0].caption,document.images[0].caption);
  const savedRevision=page.draft.revision;
  await t.test('veraltetes Entwurfs-CAS ergibt HTTP 409 und überschreibt keine neuere Fassung',async()=>{
    await json(await f.post(`${ROOT}/drafts/${draftId}/save`,{sourceScope,mutationId:randomUUID(),expectedRevision:createdRevision,document}),409,'draft_conflict');
    const kept=await json(await fetch(`${f.base}${ROOT}/drafts/${draftId}`),200);assert.equal(kept.draft.revision,savedRevision);
  });
  const preview=await json(await f.post(`${ROOT}/drafts/${draftId}/preview`,{sourceScope,mutationId:randomUUID(),expectedRevision:savedRevision}),200);
  assert.equal(preview.report.technicalReady,true,JSON.stringify(preview.report.findings));
  assert.equal(preview.report.publicVerification,'not-performed');assert.equal(preview.artifact.kind,'preview');
  assert.match(preview.html,/Bewusst erhaltene Beschriftung ohne Punkt/);assert.match(preview.html,/data:image\/png;base64,/);
  assert.equal(f.store.getObject(f.a.token,'page',objectId).revision,initialRemote.revision,'preview never synchronizes');
  page=await json(await f.post(`${ROOT}/drafts/${draftId}/approve`,{sourceScope,mutationId:randomUUID(),expectedRevision:savedRevision,
    previewId:preview.artifact.id,reportHash:preview.report.reportHash,review:{texts:true,images:true,layout:true},missingAltAcknowledged:[]}),200);
  assert.equal(page.approval.revision,savedRevision);assert.equal(page.sync.sharedApprovalConfirmed,false);
  assert.equal(page.externalPublication,'not-performed');assert.equal(page.published,false);assert.equal(page.cms,null);
  assert.equal(f.store.getObject(f.a.token,'page',objectId).revision,initialRemote.revision,'human review does not silently sync');
  const completed=await json(await f.post('/api/shared-project/sync'),200);
  assert.deepEqual(completed.pageAuthoringReconciliation,{checked:true,confirmed:1,conflicts:0});
  page=await json(await fetch(`${f.base}${ROOT}/drafts/${draftId}`),200);
  assert.equal(page.sync.state,'synced');assert.equal(page.sync.localPending,false);assert.equal(page.sync.sharedApprovalConfirmed,true);
  const persisted=f.store.getObject(f.a.token,'page',objectId);
  assert.equal(persisted.data.revision,savedRevision);assert.equal(persisted.data.document.images[0].asset.sha256,sha256(f.photo));
  assert.equal(persisted.pageAuthoringEvidence.trusted,true);assert.equal(persisted.pageAuthoringEvidence.approvals.length,1);
  assert.equal(persisted.data.cms,null);assert.equal(persisted.approvedRevision,null,'no generic catalog or public publication is invented');
  const remoteImage=f.store.getImageMedia(f.a.token,image.image.id);assert.equal(remoteImage.complete,true);assert.equal(remoteImage.sha256,sha256(f.photo));
  const metadata=await json(await fetch(`${f.base}${imagePath}/metadata?scope=${sourceScope}`),200);
  assert.equal(metadata.image.localAvailable,true);assert.equal(metadata.image.remoteBacked,true);assert.equal(metadata.sourceScope,sourceScope);
  await t.test('fehlende CMS-Zielautorität bleibt HTTP 409 und erzeugt keinen CMS-Plan oder Schreibversuch',async()=>{
    await json(await f.post(`${ROOT}/drafts/${draftId}/prepare-cms-plan`,{sourceScope,mutationId:randomUUID(),expectedRevision:savedRevision,approvalId:page.approval.id}),
      409,'target_authority_required');
  });
  const changed=f.store.updateUser(f.b.token,f.a.user.id,{expectedVersion:f.a.user.version,role:'reader'});
  try {
    await json(await f.post('/api/shared-project/refresh'),200);
    const reader=await json(await fetch(`${f.base}${ROOT}`),200);assert.equal(reader.available,false);assert.deepEqual(reader.drafts,[]);
    await t.test('tatsächlich entzogene Redaktionsrechte ergeben HTTP 403 für private Entwürfe und Bildbytes',async()=>{
      await json(await fetch(`${f.base}${ROOT}/drafts/${draftId}`),403,'forbidden');
      await json(await fetch(`${f.base}${imagePath}?scope=${sourceScope}`),403,'forbidden');
    });
  }finally {
    f.store.updateUser(f.b.token,f.a.user.id,{expectedVersion:changed.version,role:'admin'});
    await json(await f.post('/api/shared-project/refresh'),200);
  }
  const final=await json(await fetch(`${f.base}${ROOT}/drafts/${draftId}`),200);
  assert.equal(final.draft.revision,savedRevision);assert.equal(final.draft.document.images[0].caption,document.images[0].caption);
  assert.equal(final.published,false);assert.equal(final.cms,null);
  assert.deepEqual(await Promise.all(f.originalFiles.map(filename=>readFile(join(f.repoRoot,filename)))),f.originalBytes);
  assert.ok(f.publicRequests.length>0);assert.ok(f.publicRequests.every(request=>request.url.startsWith(PUBLIC)));
  assert.ok(['jpeg','webp','png'].every(format=>f.decodeCalls.some(call=>call.format===format)));
  await f.server.close();await f.server.close();assert.equal(f.authorityCloseCount(),1);assert.equal(f.server.server.listening,false);
  const db=new DatabaseSync(f.authoringFile,{readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,1);
    const scopes=db.prepare('SELECT * FROM workspace_scopes').all();assert.equal(scopes.length,1);assert.equal(scopes[0].actor_id,f.a.user.id);assert.equal(scopes[0].origin,f.address.url);
    for(const table of ['cms_attempts','cms_receipts'])assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}_${scopes[0].scope_id}`).get().n,0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name LIKE '%image_blobs%'").get().n,0);
  }finally{db.close();}
  assert.deepEqual(await Promise.all(f.originalFiles.map(filename=>readFile(join(f.repoRoot,filename)))),f.originalBytes);
});
