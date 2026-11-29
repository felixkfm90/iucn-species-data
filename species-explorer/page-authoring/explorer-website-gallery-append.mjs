import { check, fields, fingerprint, identifier, sha256 } from './contract.mjs';
import { canonicalWebsiteImageSource } from '../website-alt-parser.mjs';
import { validateWebsiteGalleryAppendPlan, verifyWebsiteGalleryAppend } from './website-gallery-append.mjs';
import { buildWebsiteGalleryAppendDispatch, buildWebsiteGalleryAppendUpload, buildWebsiteGalleryAppendReceipt,
  buildWebsiteGalleryAppendRelease, websiteGalleryAppendTransferSettled } from './website-gallery-append-record.mjs';

export function websiteGalleryAppendSummary(transfer) {
  if (!transfer) return null;
  const { dispatch, receipt } = transfer;
  return { dispatchId: dispatch.id, operationId: dispatch.payload.operationId, revision: dispatch.revision,
    url: dispatch.payload.plan.target.url, state: websiteGalleryAppendTransferSettled(transfer) ? receipt.payload.state : 'check-required' };
}

/** Journal the public write before sending bytes, then keep every distinct upload acknowledgement. */
export function createExplorerWebsiteGalleryAppend({ adapter, prepare, readMedia, verifyRecoveredMedia, verifyCurrent, load, dispatchWrite, uploadWrite,
  receiptWrite, releaseWrite, reservation, readPublic, now }) {
  let active = null, closed = false;
  function run(work) {
    check(!closed && !active, 'website_gallery_append_busy', 'Eine Galerieübertragung oder Rückprüfung läuft bereits.', 409);
    const controller = new AbortController(), task = Promise.resolve().then(() => work(controller.signal));
    active = { controller, task };
    void task.finally(() => { if (active?.task === task) active = null; }).catch(() => {});
    return task;
  }
  const result = (request, transfer) => ({ sourceScope: request.sourceScope, draftId: request.draftId, ...websiteGalleryAppendSummary(transfer) });
  const scopeFor = plan => ({ pageId: plan.target.collectionId, path: new URL(plan.target.url).pathname,
    sectionId: plan.target.nativeGallery.sectionId, planFingerprint: plan.planFingerprint });
  const leaseFor = (operationId, plan) => ({ operationId, collectionId: plan.target.collectionId, path: new URL(plan.target.url).pathname });
  function assertScope(scope, plan, signal) {
    signal.throwIfAborted();
    check(fingerprint(scope) === fingerprint(scopeFor(plan)), 'website_gallery_append_changed', 'Der Galerieeditor gehört nicht zur freigegebenen Bildauswahl.', 409);
  }
  async function release(request, dispatch, receipt) {
    const { state, publicProof } = receipt.payload;
    await reservation(request, { ...leaseFor(dispatch.payload.operationId, dispatch.payload.plan), action: 'finish', outcome: state, proofHash: publicProof.proofHash });
    const payload = buildWebsiteGalleryAppendRelease({ dispatch, receipt, confirmedAt: now() });
    return { dispatch, receipt, release: await releaseWrite(request, dispatch, payload) };
  }
  async function finish(request, dispatch, phase, editor, publicProof, uploads) {
    const payload = buildWebsiteGalleryAppendReceipt({ dispatch, phase, editor, publicProof, checkedAt: now(), uploads });
    return result(request, await release(request, dispatch, await receiptWrite(request, dispatch, payload)));
  }
  const bindings = uploads => uploads.map(upload => upload.payload.binding);

  return {
    execute(raw) { return run(async signal => {
      fields(raw, ['sourceScope', 'draftId', 'token', 'confirmed']);
      check(raw.confirmed === true, 'confirmation_required', 'Bitte das Hinzufügen der ausgewählten Fotos ausdrücklich bestätigen.');
      check(typeof adapter?.appendExistingGallery === 'function', 'website_gallery_append_unavailable', 'Die Galerieübertragung ist in diesem Explorer nicht verfügbar.', 409);
      const request = { sourceScope: raw.sourceScope, draftId: identifier(raw.draftId), operationId: identifier(raw.token) };
      const previous = await load(request);
      if (previous) return result(request, previous);
      const initial = await prepare(request, signal, { verifyAssets: true }), plan = validateWebsiteGalleryAppendPlan(initial.plan);
      const lease = (action, details) => reservation(request, { ...leaseFor(request.operationId, plan), action, ...details });
      let dispatch = null, starting = false;
      const uploads = [];
      const authorize = async scope => {
        assertScope(scope, plan, signal);
        check(dispatch, 'website_gallery_append_repeat', 'Der Galerieauftrag wurde noch nicht gesichert.', 409);
        await verifyCurrent(request, dispatch);
        await lease('assert');
        assertScope(scope, plan, signal);
        return true;
      };
      try {
        await lease('acquire', { approvalId: request.operationId, pageObjectId: initial.remoteObjectId,
          pageRevision: initial.remoteRevision, approvalHash: initial.approval.payload.approvalHash,
          speciesId: initial.speciesId, speciesRevision: initial.speciesRevision });
        signal.throwIfAborted();
        const editor = await adapter.appendExistingGallery(plan, { signal, pageTitle: initial.browserTitle,
          readMedia: async assetId => {
            const asset = plan.additions.find(item => item.assetId === assetId);
            check(asset, 'website_gallery_append_changed', 'Die Datei gehört nicht zur freigegebenen Bildauswahl.', 409);
            signal.throwIfAborted();
            const bytes = await readMedia(request, asset, signal);
            check(bytes instanceof Uint8Array && bytes.byteLength === asset.bytes && sha256(bytes) === asset.sha256,
              'website_gallery_append_image_changed', 'Eine ausgewählte Bilddatei hat sich geändert.', 409);
            signal.throwIfAborted();
            return bytes;
          },
          beforeWrite: async scope => {
            assertScope(scope, plan, signal);
            check(!starting, 'website_gallery_append_repeat', 'Der Galerieauftrag wurde bereits gestartet.', 409);
            starting = true;
            const current = await prepare(request, signal);
            check(current.plan.planFingerprint === plan.planFingerprint && current.bindingRevision === initial.bindingRevision
              && current.approval.id === initial.approval.id, 'website_gallery_append_changed', 'Galerie oder Freigabe wurde inzwischen geändert.', 409);
            dispatch = await dispatchWrite(request, buildWebsiteGalleryAppendDispatch({ ...current, operationId: request.operationId, startedAt: now() }));
            await lease('mark');
            assertScope(scope, plan, signal);
            return true;
          },
          assertWritable: authorize,
          rememberUpload: async (scope, binding) => {
            assertScope(scope, plan, signal);
            check(dispatch, 'website_gallery_append_repeat', 'Für dieses Foto fehlt der begonnene Galerieauftrag.', 409);
            const payload = buildWebsiteGalleryAppendUpload({ dispatch, binding, uploads, confirmedAt: now() });
            uploads.push(await uploadWrite(request, dispatch, payload));
            return true;
          } });
        check(dispatch && uploads.length === plan.additions.length, 'website_gallery_append_repeat', 'Der Galerieauftrag ist noch nicht vollständig belegt.', 409);
        const after = await readPublic(request, dispatch, signal);
        const publicProof = verifyWebsiteGalleryAppend({ plan, observation: after, receipts: bindings(uploads), phase: 'after' });
        return await finish(request, dispatch, 'after', editor, publicProof, uploads);
      } catch (error) {
        if (dispatch) return result(request, { dispatch });
        if (!['website_text_reservation_server_required', 'website_text_reservation_busy'].includes(error?.code)) await lease('cancel').catch(() => {});
        throw error;
      }
    }); },
    recheck(raw) { return run(async signal => {
      fields(raw, ['sourceScope', 'draftId', 'dispatchId']);
      const request = { sourceScope: raw.sourceScope, draftId: identifier(raw.draftId), dispatchId: identifier(raw.dispatchId) };
      const stored = await load(request);
      check(stored?.dispatch, 'website_gallery_append_missing', 'Für diese Artseite fehlt der gespeicherte Galerieauftrag.', 409);
        const { dispatch, receipt } = stored, { plan, browserTitle } = dispatch.payload;
        const uploads = [...stored.uploads];
      if (websiteGalleryAppendTransferSettled(stored)) return result(request, stored);
      try {
        if (receipt) return result(request, await release(request, dispatch, receipt));
        const first = await readPublic(request, dispatch, signal);
        const retained = plan.target.nativeGallery.items.length, count = first.nativeGallery?.items?.length - retained;
        check(Number.isSafeInteger(count) && count >= 0 && count <= plan.additions.length, 'website_gallery_append_changed',
          'Die Galerie enthält eine andere Bildauswahl als der gespeicherte Auftrag.', 409);
        const phase = count === 0 ? 'before' : count === plan.additions.length ? 'after' : 'partial';
        const completed = bindings(uploads).slice(0, count);
        const proofFor = observation => verifyWebsiteGalleryAppend({ plan, receipts: completed, phase, observation,
          ...(phase === 'partial' && { checkpoint: count }) });
        if (completed.length === count) proofFor(first);
        else check(first.nativeGallery.items.slice(retained).every(({ source }, index) => new URL(source).pathname.endsWith(`/${plan.additions[index].fileName}`)),
          'website_gallery_append_changed', 'Die neuen Galeriefotos lassen sich dem gespeicherten Auftrag nicht eindeutig zuordnen.', 409);
        const { url, collectionId, nativeGallery } = first;
        const observed = await adapter.probeExistingGallery({ url, collectionId, nativeGallery }, { pageTitle: browserTitle, signal });
        const scope = scopeFor(plan);
        check(observed?.pageId === scope.pageId && observed.path === scope.path && observed.sectionId === scope.sectionId
          && fingerprint(observed.items?.map(item => item.itemId) ?? []) === fingerprint(nativeGallery.items.map(item => item.itemId)),
        'website_gallery_append_changed', 'Die Galerie im Editor weicht vom gespeicherten Auftrag ab.', 409);
        const items = observed.items.map(({ cmsItemId, assetId, source }) => ({ cmsItemId, cmsAssetId: assetId, sourceUrl: canonicalWebsiteImageSource(source) }));
        const recovered = [];
        for (const [index, item] of items.slice(retained + completed.length).entries()) {
          const addition = plan.additions[completed.length + index];
          recovered.push({ usageId: addition.id, ...item, fileName: addition.fileName });
        }
        completed.push(...recovered);
        const proof = proofFor(first);
        for (const [index, binding] of recovered.entries()) {
          await verifyRecoveredMedia(request, plan.additions[uploads.length + index], binding.sourceUrl, signal);
        }
        const publicProof = proofFor(await readPublic(request, dispatch, signal));
        check(proof.proofHash === publicProof.proofHash, 'website_gallery_append_changed', 'Die öffentliche Galerie wurde während der Rückprüfung geändert.', 409);
        for (const binding of recovered) {
          const payload = buildWebsiteGalleryAppendUpload({ dispatch, binding, uploads, confirmedAt: now() });
          uploads.push(await uploadWrite(request, dispatch, payload));
        }
        return await finish(request, dispatch, phase, { ...scope, phase, items, uploads: completed }, publicProof, uploads);
      } catch { return result(request, { dispatch }); }
    }); },
    get busy() { return active !== null; },
    async close() {
      closed = true;
      if (active) { active.controller.abort(); await active.task.catch(() => {}); }
    },
  };
}
