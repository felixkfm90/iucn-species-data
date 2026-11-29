import { check, fields, fingerprint, identifier } from './contract.mjs';
import { classifyWebsiteGalleryReorderObservation, galleryReorderTarget, validateWebsiteGalleryReorderPlan,
  verifyWebsiteGalleryReorder } from './website-gallery-reorder.mjs';
import { buildWebsiteGalleryDispatch, buildWebsiteGalleryReceipt, buildWebsiteGalleryRelease, websiteGalleryTransferSettled } from './website-gallery-reorder-record.mjs';

export function websiteGalleryTransferSummary(transfer) {
  if (!transfer) return null;
  const { dispatch, receipt } = transfer;
  return { dispatchId: dispatch.id, operationId: dispatch.payload.operationId, revision: dispatch.revision,
    url: dispatch.payload.plan.target.url, state: websiteGalleryTransferSettled(transfer) ? receipt.payload.state : 'check-required' };
}

/** The first sort key may persist the gallery. The recovery path only reads. */
export function createExplorerWebsiteGalleryReorder({ adapter, prepare, verifyCurrent, load, dispatchWrite, receiptWrite,
  releaseWrite, reservation, readPublic, now }) {
  let active = null, closed = false;
  const open = () => check(!closed && !active, 'website_gallery_reorder_busy', 'Eine Galerieprüfung oder Übertragung läuft bereits.', 409);
  function run(work) {
    open();
    const controller = new AbortController(), task = Promise.resolve().then(() => work(controller.signal));
    active = { controller, task };
    void task.finally(() => { if (active?.task === task) active = null; }).catch(() => {});
    return task;
  }
  const response = (request, transfer) => ({ sourceScope: request.sourceScope, draftId: request.draftId, ...websiteGalleryTransferSummary(transfer) });
  const scopeFor = plan => ({ pageId: plan.target.collectionId, path: new URL(plan.target.url).pathname,
    sectionId: plan.target.nativeGallery.sectionId, planFingerprint: plan.planFingerprint });
  const leaseFor = (operationId, plan) => ({ operationId, collectionId: plan.target.collectionId, path: new URL(plan.target.url).pathname });
  function assertScope(scope, plan, signal) {
    signal.throwIfAborted();
    check(fingerprint(scope) === fingerprint(scopeFor(plan)), 'website_gallery_reorder_changed', 'Der Galerieeditor gehört nicht zum freigegebenen Auftrag.', 409);
  }
  async function release(request, dispatch, receipt) {
    const { state, publicProof } = receipt.payload;
    await reservation(request, { ...leaseFor(dispatch.payload.operationId, dispatch.payload.plan), action: 'finish', outcome: state, proofHash: publicProof.proofHash });
    const payload = buildWebsiteGalleryRelease({ dispatch, receipt, confirmedAt: now() });
    return { dispatch, receipt, release: await releaseWrite(request, dispatch, payload) };
  }
  async function finish(request, dispatch, phase, editor, publicProof) {
    const payload = buildWebsiteGalleryReceipt({ dispatch, phase, editor, publicProof, checkedAt: now() });
    const receipt = await receiptWrite(request, dispatch, payload);
    return response(request, await release(request, dispatch, receipt));
  }

  return {
    execute(raw) { return run(async signal => {
      fields(raw, ['sourceScope', 'draftId', 'token', 'confirmed']);
      check(raw.confirmed === true, 'confirmation_required', 'Bitte die neue Galeriereihenfolge auf der öffentlichen Website ausdrücklich bestätigen.');
      check(typeof adapter?.reorderExistingGallery === 'function', 'website_gallery_reorder_unavailable', 'Die Galerieübertragung ist in diesem Explorer nicht verfügbar.', 409);
      const request = { sourceScope: raw.sourceScope, draftId: identifier(raw.draftId), operationId: identifier(raw.token) };
      const previous = await load(request);
      if (previous) return response(request, previous);
      const binding = await prepare(request, signal, { verifyAssets: true }), plan = validateWebsiteGalleryReorderPlan(binding.plan);
      const lease = (action, details) => reservation(request, { ...leaseFor(request.operationId, plan), action, ...details });
      let dispatch = null, starting = false;
      try {
        await lease('acquire', { approvalId: request.operationId, pageObjectId: binding.remoteObjectId,
          pageRevision: binding.remoteRevision, approvalHash: binding.approval.payload.approvalHash,
          speciesId: binding.speciesId, speciesRevision: binding.speciesRevision });
        signal.throwIfAborted();
        const editor = await adapter.reorderExistingGallery(plan, { signal, pageTitle: binding.browserTitle,
          beforeWrite: async scope => {
            assertScope(scope, plan, signal);
            check(!starting, 'website_gallery_reorder_repeat', 'Der Galerieauftrag wurde bereits gestartet.', 409);
            starting = true;
            const current = await prepare(request, signal);
            check(current.plan.planFingerprint === plan.planFingerprint && current.bindingRevision === binding.bindingRevision
              && current.approval.id === binding.approval.id, 'website_gallery_reorder_changed', 'Die Galerie oder gemeinsame Freigabe wurde inzwischen geändert.', 409);
            dispatch = await dispatchWrite(request, buildWebsiteGalleryDispatch({ ...current, operationId: request.operationId, startedAt: now() }));
            await lease('mark');
            assertScope(scope, plan, signal);
            return true;
          },
          assertWritable: async scope => {
            assertScope(scope, plan, signal);
            check(dispatch, 'website_gallery_reorder_repeat', 'Der Galerieauftrag wurde noch nicht gesichert.', 409);
            await verifyCurrent(request, dispatch);
            await lease('assert');
            assertScope(scope, plan, signal);
            return true;
          } });
        check(dispatch, 'website_gallery_reorder_repeat', 'Der Galerieauftrag wurde vor der Änderung nicht gesichert.', 409);
        signal.throwIfAborted();
        const observed = await readPublic(request, dispatch, signal);
        const publicProof = verifyWebsiteGalleryReorder({ plan, observation: observed, phase: 'after' });
        return await finish(request, dispatch, 'after', editor, publicProof);
      } catch (error) {
        if (dispatch) return response(request, { dispatch });
        if (error?.code !== 'website_text_reservation_server_required' && error?.code !== 'website_text_reservation_busy')
          await lease('cancel').catch(() => {});
        throw error;
      }
    }); },
    recheck(raw) { return run(async signal => {
      fields(raw, ['sourceScope', 'draftId', 'dispatchId']);
      const request = { sourceScope: raw.sourceScope, draftId: identifier(raw.draftId), dispatchId: identifier(raw.dispatchId) };
      const stored = await load(request);
      check(stored?.dispatch, 'website_gallery_reorder_missing', 'Für diese Artseite fehlt der gespeicherte Galerieauftrag.', 409);
      const { dispatch, receipt } = stored, { plan, browserTitle } = dispatch.payload;
      if (websiteGalleryTransferSettled(stored)) return response(request, stored);
      try {
        if (receipt) return response(request, await release(request, dispatch, receipt));
        const first = await readPublic(request, dispatch, signal);
        const observedStage = classifyWebsiteGalleryReorderObservation({ plan, observation: first });
        if (!observedStage) return response(request, { dispatch });
        const { phase, checkpoint } = observedStage;
        const firstProof = verifyWebsiteGalleryReorder({ plan, observation: first, ...observedStage });
        const target = galleryReorderTarget(plan, phase, checkpoint), order = target.nativeGallery.items.map(item => item.itemId);
        const observed = await adapter.probeExistingGallery(target, { pageTitle: browserTitle, signal });
        const scope = scopeFor(plan);
        check(observed?.pageId === scope.pageId && observed.path === scope.path && observed.sectionId === scope.sectionId
          && fingerprint(observed.items?.map(item => item.itemId) ?? []) === fingerprint(order), 'website_gallery_reorder_changed', 'Die Galerie im Editor weicht vom gespeicherten Auftrag ab.', 409);
        const publicProof = verifyWebsiteGalleryReorder({ plan, observation: await readPublic(request, dispatch, signal), ...observedStage });
        check(publicProof.proofHash === firstProof.proofHash, 'website_gallery_reorder_changed', 'Die öffentliche Galerie wurde während der Prüfung geändert.', 409);
        return await finish(request, dispatch, phase, { ...scope, phase, order }, publicProof);
      } catch { return response(request, { dispatch }); }
    }); },
    get busy() { return active !== null; },
    async close() {
      closed = true;
      if (active) { active.controller.abort(); await active.task.catch(() => {}); }
    },
  };
}
