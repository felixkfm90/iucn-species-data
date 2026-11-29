import { randomUUID } from 'node:crypto';
import { check, fields, fingerprint, identifier } from './contract.mjs';
import { buildWebsiteUpdateReadbackBaseline, verifyWebsiteUpdateReadback } from './website-update-readback.mjs';
import { buildWebsiteUpdateDispatch, buildWebsiteUpdateReceipt, buildWebsiteUpdateRelease, compactWebsiteTextPlan,
  validateWebsiteUpdateEditorProof, websiteTextTransferSettled, websiteUpdateEditorScope } from './website-update-execution-record.mjs';

export function websiteTextTransferSummary(transfer) {
  if (!transfer) return null;
  const { dispatch, receipt } = transfer, settled=websiteTextTransferSettled(transfer);
  return { dispatchId:dispatch.id, approvalId:dispatch.payload.approvalId, revision:dispatch.revision,targetUrl:dispatch.payload.plan.target.url,
    ...(dispatch.payload.rollbackOf && {rollbackOf:dispatch.payload.rollbackOf}),
    state:settled ? receipt.payload.state : 'check-required',
    externalPublication:settled ? receipt.payload.state === 'published' ? 'confirmed' : 'not-performed' : 'unconfirmed' };
}

function input(value, checking) {
  fields(value, ['sourceScope','draftId',...(checking ? ['dispatchId'] : ['approvalId','confirmed'])]);
  if (!checking) check(value.confirmed === true,'confirmation_required','Bitte die Übertragung auf die veröffentlichte Seite ausdrücklich bestätigen.');
  return { sourceScope:value.sourceScope,draftId:identifier(value.draftId),
    ...(checking ? {dispatchId:identifier(value.dispatchId)} : {approvalId:identifier(value.approvalId)}) };
}

/** The personal journal is written before native input. Recovery can only read. */
export function createExplorerWebsiteTextExecution({ adapter, prepare, load, dispatchWrite, receiptWrite, releaseWrite, reservation, readPublic, now }) {
  let active = null, closed = false;
  const assertOpen = () => check(!closed,'workspace_closed','Der Artseitenarbeitsbereich ist geschlossen.',409);
  function run(work) {
    assertOpen();
    check(!active,'website_update_busy','Eine Website-Übertragung oder Rückprüfung läuft bereits.',409);
    const controller = new AbortController(), task = Promise.resolve().then(()=>work(controller.signal));
    active = { controller,task };
    void task.finally(()=>{ if (active?.task === task) active=null; }).catch(()=>{});
    return task;
  }
  function available() {
    check(typeof adapter?.updateExistingText === 'function' && typeof adapter?.recheckExistingText === 'function',
      'website_update_adapter_unavailable','Die Squarespace-Übertragung ist in diesem Explorer nicht eingerichtet.',409);
  }
  const checked = (scope, plan, signal) => {
    assertOpen(); signal.throwIfAborted();
    check(fingerprint(scope) === fingerprint(websiteUpdateEditorScope(plan)),'website_update_target_changed',
      'Der Squarespace-Editor bezeichnet einen anderen Textauftrag.',409);
  };
  function reservationScope(operationId, plan) {
    return { operationId,collectionId:plan.target.collectionId,path:new URL(plan.target.url).pathname };
  }
  async function confirmedRelease(request,dispatch,receipt) {
    const transfer={dispatch,receipt};
    if (websiteTextTransferSettled(transfer)) return transfer;
    const { state,publicProof }=receipt.payload;
    await reservation(request,{ ...reservationScope(dispatch.payload.operationId,dispatch.payload.plan), action:'finish', outcome:state,
      proofHash:state==='published' ? publicProof.proofHash : publicProof.baselineHash });
    const payload=buildWebsiteUpdateRelease({dispatch,receipt,confirmedAt:now()});
    return {...transfer,release:await releaseWrite(request,dispatch,payload)};
  }
  async function finalReceipt(request, dispatch, state, editor, publicProof) {
    const payload = buildWebsiteUpdateReceipt({dispatch,state,editor,publicProof,checkedAt:now()});
    const receipt = await receiptWrite(request,dispatch,payload);
    const transfer=await confirmedRelease(request,dispatch,receipt);
    return {sourceScope:request.sourceScope,draftId:request.draftId,...websiteTextTransferSummary(transfer)};
  }
  const pendingResult = (request,dispatch) => ({ sourceScope:request.sourceScope,draftId:request.draftId,
    ...websiteTextTransferSummary({dispatch}),reason:'website_update_recheck_required' });

  return {
    execute(raw) { return run(async signal=>{
      const request=input(raw,false);
      available();
      const previous=await load(request);
      if (previous?.dispatch) {
        if (previous.dispatch.payload.approvalId === request.approvalId || !websiteTextTransferSettled(previous))
          return {sourceScope:request.sourceScope,draftId:request.draftId,...websiteTextTransferSummary(previous)};
      }
      const initial=await prepare(request,signal),plan=compactWebsiteTextPlan(initial.plan);
      const reservationIdentity=reservationScope(randomUUID(),plan);
      const lease=action=>reservation(request,{...reservationIdentity,action});
      let dispatch=null, beforeWriteCalled=false, saveAuthorized=false;
      const revalidate=async scope=>{
        checked(scope,plan,signal);
        const current=await prepare(request,signal);
        check(current.approval.payload.approvalHash === initial.approval.payload.approvalHash
          && current.plan.planFingerprint === plan.planFingerprint,'website_update_approval_changed',
        'Die freigegebene Textauswahl wurde während der Übertragung verändert.',409);
        checked(scope,plan,signal);
        return current;
      };
      const approved=initial.approval.payload;
      try {
        await reservation(request,{...reservationIdentity,action:'acquire',approvalId:initial.approval.id,
          pageObjectId:approved.remoteObjectId,pageRevision:approved.remoteRevision,approvalHash:approved.coreApproval.approvalHash,
          speciesId:initial.speciesId,speciesRevision:approved.speciesRevision});
        signal.throwIfAborted();
        const editor = await adapter.updateExistingText(plan,{signal,pageTitle:initial.before.browserTitle,
          beforeWrite:async scope=>{
            check(!beforeWriteCalled,'website_update_repeat_blocked','Der Website-Auftrag wurde bereits gestartet.',409);
            beforeWriteCalled=true;
            const current=await revalidate(scope);
            const baseline=buildWebsiteUpdateReadbackBaseline({before:current.before,plan});
            const payload=buildWebsiteUpdateDispatch({approval:current.approval,plan,baseline,
              browserTitle:current.before.browserTitle,startedAt:now(),operationId:reservationIdentity.operationId});
            dispatch=await dispatchWrite(request,current.approval,payload);
            await lease('mark');
            checked(scope,plan,signal);
            return true;
          },
          assertWritable:async scope=>{await revalidate(scope);await lease('assert');checked(scope,plan,signal);return true;},
          beforeSave:async scope=>{
            check(dispatch && !saveAuthorized,'website_update_repeat_blocked','Für diese Übertragung fehlt der offene Speicherversuch.',409);
            await revalidate(scope); await lease('assert'); checked(scope,plan,signal); saveAuthorized=true;
            return true;
          }});
        check(dispatch && saveAuthorized,'website_update_evidence_invalid','Der Editor hat keinen eindeutig gebundenen Speicherversuch bestätigt.',409);
        signal.throwIfAborted();
        const editorProof=validateWebsiteUpdateEditorProof(editor,plan,'after');
        const after=await readPublic(request,dispatch,signal);
        const publicProof=verifyWebsiteUpdateReadback({baseline:dispatch.payload.baseline,after,plan});
        return await finalReceipt(request,dispatch,'published',editorProof,publicProof);
      } catch(error) {
        if (dispatch) return pendingResult(request,dispatch);
        if (error?.code!=='website_text_reservation_server_required' && error?.code!=='website_text_reservation_busy')
          await lease('cancel').catch(()=>{ /* A reserved task expires without issuing an editor write. */ });
        throw error;
      }
    }); },
    recheck(raw) { return run(async signal=>{
      const request=input(raw,true);
      available();
      const stored=await load(request);
      check(stored?.dispatch,'website_update_review_required','Für diese Artseite fehlt ein begonnener persönlicher Übertragungsauftrag.',409);
      const { dispatch,receipt }=stored;
      if (websiteTextTransferSettled(stored)) return {sourceScope:request.sourceScope,draftId:request.draftId,...websiteTextTransferSummary(stored)};
      const { plan,baseline,browserTitle }=dispatch.payload;
      try {
        if (receipt) {
          const released=await confirmedRelease(request,dispatch,receipt);
          return {sourceScope:request.sourceScope,draftId:request.draftId,...websiteTextTransferSummary(released)};
        }
        const observed=await readPublic(request,dispatch,signal);
        const state=observed.fingerprint===baseline.beforeFingerprint ? 'unchanged' : 'published';
        const publicEvidence=after=>{
          if (state==='published') return verifyWebsiteUpdateReadback({baseline,after,plan});
          check(buildWebsiteUpdateReadbackBaseline({before:after,plan}).baselineHash===baseline.baselineHash,
            'website_update_source_changed','Der frühere öffentliche Stand ist nicht vollständig bestätigt.',409);
          return {baselineHash:baseline.baselineHash,beforeFingerprint:baseline.beforeFingerprint};
        };
        const firstEvidence=publicEvidence(observed);
        const phase=state==='published' ? 'after' : 'before';
        const editor=await adapter.recheckExistingText(plan,{pageTitle:browserTitle,phase,signal});
        const editorProof=validateWebsiteUpdateEditorProof(editor,plan,phase);
        signal.throwIfAborted();
        const after=await readPublic(request,dispatch,signal),publicProof=publicEvidence(after);
        check(fingerprint(firstEvidence)===fingerprint(publicProof),'website_update_source_changed',
          'Die öffentliche Seite wurde während der Rückprüfung geändert.',409);
        return await finalReceipt(request,dispatch,state,editorProof,publicProof);
      } catch {
        return pendingResult(request,dispatch);
      }
    }); },
    get busy(){return active!==null;},
    async close(){
      closed=true;
      if(active){active.controller.abort();await active.task.catch(()=>{});}
    },
  };
}
