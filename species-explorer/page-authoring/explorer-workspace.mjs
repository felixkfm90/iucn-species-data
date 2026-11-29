import { randomUUID } from 'node:crypto';
import { createPageAuthoringService } from './service.mjs';
import { createSharedPageDraftAdapter } from './shared-adapter.mjs';
import { encodePageAuthoringDraft,importPageAuthoringAsDraft,validateStoredDocument,validatePageAuthoringObject,pageAuthoringObjectId,PAGE_AUTHORING_TYPE } from './shared.mjs';
import { editableDocument, normalizeSpeciesSnapshot, pageAuthoringTargetPath, upgradePageTemplate } from './model.mjs';
import { CURRENT_PAGE_TEMPLATE_ID, LEGACY_PAGE_TEMPLATE_ID } from './templates.mjs';
import { check,clone,fields,digest,identifier,fingerprint,sha256,normalizeActor,PageAuthoringError } from './contract.mjs';
import { canonicalJson, objectJson } from '../shared-project/security.mjs';
import { validateEditorialSourceBindings } from '../shared-project/species-editorial-intent.mjs';
import { createExplorerCmsExecution } from './explorer-cms.mjs';
import { createPublishedSpeciesPageReader, websiteDraftFields, withoutWebsiteWebpExif } from './website-import.mjs';
import { reviewExistingWebsiteUpdate } from './website-update-review.mjs';
import { prepareExistingWebsiteTextUpdate } from './website-update-plan.mjs';
import { websiteRubricEdit } from './website-text-rubric-span.mjs';
import { websiteNewPageRubrics } from './website-new-page-rubrics.mjs';
import { applyDraftRubrics, compareDraftRubrics } from './website-draft-rubric-sync.mjs';
import { prepareWebsiteTextRollback } from './website-update-rollback.mjs';
import { buildWebsiteUpdateApproval,validateWebsiteUpdateApproval } from './website-update-approval.mjs';
import { createExplorerWebsiteTextExecution,websiteTextTransferSummary } from './explorer-website-text-execution.mjs';
import { WEBSITE_TEXT_DISPATCH,WEBSITE_TEXT_RECEIPT,WEBSITE_TEXT_RELEASE,websiteTextTransferSettled } from './website-update-execution-record.mjs';
import { galleryReorderCheckpoints, prepareWebsiteGalleryReorder } from './website-gallery-reorder.mjs';
import { WEBSITE_GALLERY_DISPATCH,WEBSITE_GALLERY_RECEIPT,WEBSITE_GALLERY_RELEASE,websiteGalleryTransferSettled } from './website-gallery-reorder-record.mjs';
import { createExplorerWebsiteGalleryReorder,websiteGalleryTransferSummary } from './explorer-website-gallery-reorder.mjs';
import { prepareWebsiteGalleryAppend } from './website-gallery-append.mjs';
import { WEBSITE_GALLERY_APPEND_DISPATCH,WEBSITE_GALLERY_APPEND_UPLOAD,WEBSITE_GALLERY_APPEND_RECEIPT,
  WEBSITE_GALLERY_APPEND_RELEASE,websiteGalleryAppendTransferSettled } from './website-gallery-append-record.mjs';
import { createExplorerWebsiteGalleryAppend,websiteGalleryAppendSummary } from './explorer-website-gallery-append.mjs';
import { SPECIES_RUBRICS } from '../shared-project/species-rubrics.mjs';
import { validateSpeciesRecord } from '../shared-project/species-record.mjs';

const missing = error => error?.status===404 || error?.statusCode===404 || ['not_found','object_not_found','shared_page_missing'].includes(error?.code);
const errorCode = error => /^[a-zA-Z0-9_-]{1,100}$/.test(error?.code||'') ? error.code : 'shared_page_unavailable';
const assets = document => [...Object.values(document.species.normalAssets).filter(Boolean),...document.images.map(image=>image.asset)];
const READER_PREVIEW_TTL=10*60*1000,READER_PREVIEW_LIMIT=64,writers=['admin','publisher','contributor'];
const websiteRubricIds=new Set(SPECIES_RUBRICS.map(({id})=>id));
const copyEditorial=value=>JSON.parse(canonicalJson(value,{maxBytes:2*1024*1024,maxNodes:300000}));

/** One core journal, the existing client queue and borrowed CMS browser. No publication or automatic network retry. */
export function createExplorerPageWorkspace({withClient,repository,speciesAuthority,mediaFacade,targetAuthority=null,cmsAdapter=null,
  websiteReader=createPublishedSpeciesPageReader(),now=()=>new Date().toISOString(),clock=Date.now,tokenId=randomUUID}={}) {
  check(typeof withClient==='function' && typeof repository?.scoped==='function' && typeof repository?.backupProjectIds==='function' && typeof speciesAuthority?.snapshot==='function'
    && typeof mediaFacade?.describe==='function' && typeof mediaFacade?.read==='function' && typeof clock==='function' && typeof tokenId==='function','workspace_required','Der Artseitenarbeitsbereich ist nicht vollständig eingerichtet.');
  let closed=false,closing=null;const pending=new Set(),readerPreviews=new Map(),websitePreviews=new Map(),websiteUpdatePreviews=new Map(),
    websiteRollbackPreviews=new Map(),galleryReorderPreviews=new Map(),galleryAppendPreviews=new Map(),draftRubricPreviews=new Map();
  function usingClient(operation) {
    if(closed)return Promise.reject(new PageAuthoringError(409,'workspace_closed','Der Artseitenarbeitsbereich ist geschlossen.'));
    const task=Promise.resolve().then(()=>withClient(operation));pending.add(task);
    void task.finally(()=>pending.delete(task)).catch(()=>{});return task;
  }
  function setup(client,state,{trustedCms=false}={}) {
    check(state.permissions?.canRead===true && state.permissions.canEdit===true,'forbidden','Der Artseiten-Redaktionsbereich benötigt eine wirksame Bearbeitungsberechtigung. Freigegebene Arten stehen im Nachschlagewerk bereit.',403);
    const status=state.status,a=normalizeActor({id:status.user?.id,projectId:status.projectId,role:status.user?.role,online:status.connection==='online',
      ...(trustedCms?{channel:'cms-adapter'}:{})});
    const origin=status.baseUrl,sourceScope=fingerprint([origin,a.projectId,a.id]),repo=repository.scoped({origin,actorId:a.id});
    const context={client,state,actor:a,sourceScope},actorAuthority={resolve:async()=>a},shared=createSharedPageDraftAdapter({client,actorAuthority});
    function core(id) {
      const known=repo.workspaceLink(a.projectId,id)?.binding.confirmedObject;
      const confirmed=new Map(known ? assets(known.data.document).map(asset=>[asset.id,asset]) : []);
      const facade={read:(context,assetId)=>mediaFacade.read(context,assetId),async describe(context,assetId) {
        let metadata;
        try {metadata=await mediaFacade.describe(context,assetId);}catch(error){if(!confirmed.has(assetId))throw error;metadata=clone(confirmed.get(assetId));}
        const previous=confirmed.get(assetId);
        if(!previous || fingerprint(previous)!==fingerprint(metadata)) {
          const bytes=await mediaFacade.read(context,assetId);
          check((Buffer.isBuffer(bytes)||bytes instanceof Uint8Array) && bytes.byteLength===metadata.bytes && sha256(bytes)===metadata.sha256,
            'local_media_required','Neue oder geänderte Bilder müssen vor dem Speichern vollständig lokal bereitstehen.',409);
        }
        return metadata;
      }};
      return createPageAuthoringService({repository:repo,actorAuthority,speciesAuthority,mediaFacade:facade,targetAuthority,now});
    }
    return {client,state,a,origin,sourceScope,repo,context,shared,core};
  }
  function inputFor(env,input) {
    check(input?.sourceScope===env.sourceScope,'workspace_changed','Person oder Projektadresse hat sich geändert. Eigene Eingaben bleiben erhalten.',409);
    const {sourceScope,...body}=input;return body;
  }
  async function preferredTemplate(env) {
    if (!env.a.online || env.state.editMode===false || env.state.status.readOnlySession!==false
      || typeof env.client.capabilities!=='function') return LEGACY_PAGE_TEMPLATE_ID;
    try {
      const support = await env.client.capabilities();
      await conflictAuthority(env);
      return support.speciesPageRubrics===1 ? CURRENT_PAGE_TEMPLATE_ID : LEGACY_PAGE_TEMPLATE_ID;
    } catch(error) {
      if (error?.code==='species_record_server_required') return LEGACY_PAGE_TEMPLATE_ID;
      throw error;
    }
  }
  async function requireTemplate(env,templateId) {
    if (templateId!==CURRENT_PAGE_TEMPLATE_ID) return;
    check(await preferredTemplate(env)===CURRENT_PAGE_TEMPLATE_ID,'page_rubrics_server_required',
      'Der Projektdienst benötigt ein Update für die erweiterten Artseitenrubriken. Gespeicherte Entwürfe bleiben erhalten.',409);
  }
  function initial(env,id) {return {origin:env.origin,actorId:env.a.id,projectId:env.a.projectId,draftId:id,baseLocalRevision:null,
    remoteRevision:null,remoteDataHash:null,remoteObject:null,confirmedObject:null,frameLocalRevision:null,frameHash:null,approvalId:null,state:'unlinked',errorCode:null};}
  function update(env,id,link,changes) {
    return env.repo.putWorkspaceLink({projectId:env.a.projectId,draftId:id,expectedBindingRevision:link?.bindingRevision??null,
      binding:{...(link?.binding||initial(env,id)),...changes}});
  }
  async function readRemote(env,id,serverOnly=false) {try{return await env.shared.read(env.context,id,{serverOnly});}catch(error){if(missing(error))return null;throw error;}}
  async function verifySharedCmsApproval(env, draft, approvalHash) {
    const unchanged = condition => check(condition, 'cms_shared_approval_changed',
      'Die Freigabe gehört nicht mehr zur aktuellen gemeinsamen Seitenfassung. Bitte den Seitenstand prüfen und die Freigabe abgleichen.', 409);
    const projectId = env.a.projectId;
    const link = env.repo.workspaceLink(projectId, draft.id), binding = link?.binding;
    const confirmed = binding?.confirmedObject;
    unchanged(typeof approvalHash === 'string' && binding?.state === 'synced' && binding.baseLocalRevision === draft.revision
      && !binding.frameLocalRevision && !binding.frameHash && confirmed?.revision === binding.remoteRevision
      && confirmed?.pageAuthoringEvidence?.trusted === true && confirmed.data?.approval?.approvalHash === approvalHash
      && confirmed.data.revision === draft.revision && confirmed.data.contentHash === draft.contentHash);
    const requiredBinding = { baseUrl: env.origin, projectId, userId: env.a.id, role: env.a.role, userVersion: env.state.status.user.version };
    const latest = await env.client.readCurrentPage(confirmed.id, { requiredBinding }).catch(error => {
      if (!missing(error)) throw error;
      unchanged(false);
    });
    const cached = await readRemote(env, draft.id);
    unchanged(latest.revision === confirmed.revision && fingerprint(latest.data) === binding.remoteDataHash
      && latest.pageAuthoringEvidence?.trusted === true && latest.data.approval?.approvalHash === approvalHash
      && cached && !cached.localPending && !cached.localConflict
      && env.repo.workspaceLink(projectId, draft.id)?.bindingRevision === link.bindingRevision
      && env.repo.read(projectId, draft.id)?.revision === draft.revision);
  }
  async function verifyNewPageRubrics(env, draft) {
    const rubrics = websiteNewPageRubrics(draft.document);
    if (!rubrics.length) return;
    const { slug } = draft.document;
    const requiredBinding = { baseUrl: env.origin, projectId: env.a.projectId, userId: env.a.id, role: env.a.role,
      userVersion: env.state.status.user.version };
    const current = await env.client.readCurrentSpecies(slug, { requiredBinding });
    const cached = await env.client.getObject('species', slug, { requiredBinding });
    check(!cached.localConflict && !cached.localPending, 'cms_species_rubrics_pending',
      'Für diese Art sind Änderungen offen. Gleiche sie im gemeinsamen Bestand ab und prüfe den Squarespace-Entwurf erneut.', 409);
    const states = validateSpeciesRecord(current.data, slug).editorialRubrics;
    const inactive = rubrics.filter(({ id }) => states?.[id] && states[id].state !== 'active');
    check(!inactive.length, 'cms_species_rubrics_inactive',
      `Im gemeinsamen Artbestand fehlt der aktive Status bei ${inactive.map(({ title }) => `„${title}“`).join(', ')}. Prüfe den Status direkt am Arttext oder lasse die Rubrik in der Squarespace-Fassung leer.`, 409);
  }
  async function verifySharedNewPageApproval(env, draft, approvalHash) {
    await verifySharedCmsApproval(env, draft, approvalHash);
    await verifyNewPageRubrics(env, draft);
  }
  function frame(env,value,link,approvalId=null) {
    const baseline=link?.binding.remoteObject?.data;
    const history=baseline?importPageAuthoringAsDraft(baseline).history:[];
    const approval=approvalId?env.repo.artifact(env.a.projectId,approvalId):null;
    check(!approvalId || approval?.kind==='approval' && approval.revision===value.revision,'stale_approval','Die vorbereitete interne Freigabe passt nicht zur lokalen Fassung.',409);
    return encodePageAuthoringDraft(value,{history,approval:approval?.payload||null,adoptUnlinkedApprovals:Boolean(approval)});
  }
  async function view(env,id,extra={}) {
    const value=env.repo.read(env.a.projectId,id),link=env.repo.workspaceLink(env.a.projectId,id);
    const local=value?await env.core(id).getDraft(env.context,id):null;
    const cmsPilot=local?.editable && typeof cmsAdapter?.pilotStatus==='function'
      ?cmsAdapter.pilotStatus(pageAuthoringTargetPath(value.document)):null;
    const cms=local?.cms ? { ...local.cms, canContinueDraft: local.cms.canContinueDraft===true
      && (!cmsPilot || cmsPilot.active)
      && cmsAdapter?.pageAuthoringAvailable===true && typeof cmsAdapter?.continueUnpublishedPage==='function',
      canRecheckSave: local.cms.canRecheckSave===true && (!cmsPilot || cmsPilot.active)
      && typeof cmsAdapter?.recheckUnpublishedPage==='function' } : null;
    const documentChanged=Boolean(value && value.contentHash!==link?.binding.confirmedObject?.data.contentHash);
    const dirty=Boolean(value && (value.revision!==link?.binding.baseLocalRevision || documentChanged));
    const lastTextApproval=value && env.repo.latestArtifact(env.a.projectId,id,'website-text-approval',value.revision);
    const websiteTextApproval=lastTextApproval && lastTextApproval.payload.bindingRevision===link?.bindingRevision
      && lastTextApproval.payload.coreApproval.approvalHash===local?.approval?.payload.approvalHash
      && lastTextApproval.payload.actor.role===env.a.role && lastTextApproval.payload.actor.userVersion===env.state.status.user.version
      ? websiteTextApprovalResult(env,{artifact:lastTextApproval}) : null;
    const transfer=value ? env.repo.websiteTextTransfer(env.a.projectId,id) : null;
    const websiteTextTransfer=websiteTextTransferSummary(transfer);
    const galleryTransfer=value ? env.repo.websiteGalleryTransfer(env.a.projectId,id) : null;
    const websiteGalleryTransfer=websiteGalleryTransferSummary(galleryTransfer);
    const appendTransfer=value ? env.repo.websiteGalleryAppendTransfer(env.a.projectId,id) : null;
    const websiteGalleryAppendTransfer=websiteGalleryAppendSummary(appendTransfer);
    const rollbackCandidate=websiteTextTransferSummary(value && env.repo.websiteTextRollbackCandidate(env.a.projectId,id));
    const websiteTextTransferConfigured=typeof cmsAdapter?.updateExistingText==='function' && typeof cmsAdapter?.recheckExistingText==='function';
    const websiteTextPilot=value && websiteTextTransferConfigured && typeof cmsAdapter?.pilotStatus==='function'
      ? cmsAdapter.pilotStatus(websiteTextDestination(value.document,transfer)) : null;
    const websiteGalleryPilot=value && websiteGalleryPilotState(env,value,transfer,galleryTransfer,appendTransfer);
    const websiteGalleryRecoveryPilot=galleryTransfer && !websiteGalleryTransferSettled(galleryTransfer)
      ? cmsAdapter?.pilotStatus?.(new URL(galleryTransfer.dispatch.payload.plan.target.url).pathname) : null;
    const websiteGalleryAppendRecoveryPilot=appendTransfer && !websiteGalleryAppendTransferSettled(appendTransfer)
      ? cmsAdapter?.pilotStatus?.(new URL(appendTransfer.dispatch.payload.plan.target.url).pathname) : null;
    return {source:'shared-project',sourceScope:env.sourceScope,connection:env.state.status.connection,draft:local?.draft||null,
      editable:local?.editable||null,approval:local?.approval||null,cms,published:false,externalPublication:'not-performed',
      ...(cmsPilot && {cmsPilot}),...(websiteTextApproval && {websiteTextApproval}),...(websiteTextTransfer && {websiteTextTransfer}),
      ...(rollbackCandidate && {websiteTextRollbackAvailable:true,websiteTextRollbackCandidate:rollbackCandidate}),
      ...(websiteGalleryPilot && {websiteGalleryPilot}),
      ...(websiteGalleryRecoveryPilot && {websiteGalleryRecoveryPilot}),
      ...(websiteGalleryTransfer && {websiteGalleryTransfer}),
      ...(websiteGalleryAppendTransfer && {websiteGalleryAppendTransfer}),
      ...(websiteGalleryAppendRecoveryPilot && {websiteGalleryAppendRecoveryPilot}),
      ...(websiteTextTransferConfigured && {websiteTextTransferConfigured,
        websiteTextTransferAvailable:!websiteTextPilot || websiteTextPilot.active===true || Boolean(transfer?.receipt && !websiteTextTransferSettled(transfer)),
        ...(websiteTextPilot && {websiteTextPilot})}),
      sync:{state:link?.binding.state==='synced' && dirty?'local-only':link?.binding.state||'unlinked',bindingRevision:link?.bindingRevision||null,
        localRevision:value?.revision||null,remoteRevision:link?.binding.remoteRevision||null,localPending:dirty||Boolean(link?.binding.frameLocalRevision),
        coveredLocalRevision:link?.binding.baseLocalRevision||null,queuedLocalRevision:link?.binding.frameLocalRevision||null,
        hasNewerLocalChanges:Boolean(value && (value.revision!==(link?.binding.frameLocalRevision||link?.binding.baseLocalRevision)
          || !link?.binding.frameLocalRevision && documentChanged)),
        localConflict:link?.binding.state==='conflict',errorCode:link?.binding.errorCode||null,
        sharedApprovalConfirmed:Boolean(local?.approval && link?.binding.confirmedObject?.pageAuthoringEvidence?.trusted
          && link.binding.confirmedObject.data.approval?.approvalHash===local.approval.payload.approvalHash)},
      externalEvidence:link?.binding.confirmedObject?.pageAuthoringEvidence||null,
      remote:link?.binding.confirmedObject||null,...extra};
  }
  function bindRemote(env,id,link,remote,localRevision,frameHash,approvalId) {
    const object={...remote.object,pageAuthoringEvidence:remote.evidence};
    return update(env,id,link,{remoteObject:object,remoteRevision:remote.object.revision,remoteDataHash:fingerprint(remote.data),
      confirmedObject:remote.localPending?link?.binding.confirmedObject||null:object,baseLocalRevision:localRevision,
      frameLocalRevision:remote.localPending?localRevision:null,frameHash:remote.localPending?frameHash:null,
      approvalId:remote.localPending?approvalId:null,state:remote.localConflict?'conflict':remote.localPending?'queued':'synced',errorCode:null});
  }
  async function stage(env,id,value,approvalId=null) {
    let link=env.repo.workspaceLink(env.a.projectId,id);
    check(link?.binding.remoteObject,'shared_page_unlinked','Der lokale Entwurf besitzt noch keine bestätigte gemeinsame Ausgangsfassung.',409);
    const data=frame(env,value,link,approvalId),hash=fingerprint(data);
    link=update(env,id,link,{state:'queueing',frameLocalRevision:value.revision,frameHash:hash,approvalId,errorCode:null});
    try {
      let current=await readRemote(env,id);
      check(current && !current.localConflict,'shared_page_conflict','Der gemeinsame Entwurf besitzt einen offenen Konflikt.',409);
      const actual=fingerprint(current.data);
      if(actual!==hash) {
        check(current.object.revision===link.binding.remoteRevision && actual===link.binding.remoteDataHash,'shared_page_conflict','Die gemeinsame Ausgangsfassung wurde geändert. Beide Fassungen bleiben erhalten.',409);
        current=await env.shared.queue(env.context,{pageId:id,data,expectedObjectRevision:current.object.revision,expectedDataHash:actual});
      }
      bindRemote(env,id,link,current,value.revision,hash,approvalId);
    } catch(error) {
      update(env,id,link,{state:error?.code==='shared_page_conflict'?'conflict':'local-only',errorCode:errorCode(error)});
    }
  }
  async function createRemote(env,id,value,link) {
    const data=frame(env,value,link),hash=fingerprint(data);
    link=update(env,id,link,{state:'creating',frameLocalRevision:value.revision,frameHash:hash,approvalId:null,errorCode:null});
    try {const remote=await env.shared.create(env.context,value);bindRemote(env,id,link,remote,value.revision,hash,null);}
    catch(error){update(env,id,link,{state:'uncertain',errorCode:errorCode(error)});}
  }
  async function saved(env,operation,input) {
    const body=inputFor(env,input),id=identifier(body.draftId),result=await env.core(id)[operation](env.context,body);
    const targetRevision=result.draft?.revision||result.artifact?.revision,value=env.repo.read(env.a.projectId,id,targetRevision),head=env.repo.read(env.a.projectId,id);
    if(result.idempotentReplay || result.unchanged || head.revision!==value.revision)
      return view(env,id,{localSaved:true,result});
    const approvalId=operation==='approve'?result.artifact.id:null;
    try {await stage(env,id,value,approvalId);}catch(error){const link=env.repo.workspaceLink(env.a.projectId,id);update(env,id,link,{state:'local-only',errorCode:errorCode(error)});}
    return view(env,id,{localSaved:true,result});
  }
  function readerActive() {
    check(!closed,'workspace_closed','Der Artseitenarbeitsbereich ist geschlossen.',409);
    const time=clock();check(Number.isFinite(time),'invalid_clock','Die Übernahmevorschau konnte zeitlich nicht gebunden werden.',500);
    for(const [token,preview] of readerPreviews)if(time>=preview.deadline||time<preview.createdAt)readerPreviews.delete(token);
    for(const [token,preview] of websitePreviews)if(time>=preview.deadline||time<preview.createdAt)websitePreviews.delete(token);
    for(const [token,preview] of websiteUpdatePreviews)if(time>=preview.deadline||time<preview.createdAt)websiteUpdatePreviews.delete(token);
    for(const [token,preview] of websiteRollbackPreviews)if(time>=preview.deadline||time<preview.createdAt)websiteRollbackPreviews.delete(token);
    for(const [token,preview] of galleryReorderPreviews)if(time>=preview.deadline||time<preview.createdAt)galleryReorderPreviews.delete(token);
    for(const [token,preview] of galleryAppendPreviews)if(time>=preview.deadline||time<preview.createdAt)galleryAppendPreviews.delete(token);
    for(const [token,preview] of draftRubricPreviews)if(time>=preview.deadline||time<preview.createdAt)draftRubricPreviews.delete(token);
    return time;
  }
  function readerAuthority(env,status=env.state.status) {
    check(env.state.permissions?.canRead===true && env.state.permissions.canEdit===true && env.state.editMode!==false && status.readOnlySession===false
      && writers.includes(status.user?.role),'forbidden','Die Artübernahme benötigt eine volle persönliche Redaktionsanmeldung.',403);
    check(status.connection==='online','online_required','Die Artübernahme benötigt eine bestätigte Onlineverbindung.',409);
    return fingerprint({origin:status.baseUrl,projectId:status.projectId,actorId:status.user.id,role:status.user.role,
      userVersion:status.user.version??null,permissions:env.state.permissions});
  }
  async function readerCurrent(env,authority) {
    readerActive();const status=await env.client.status();readerActive();
    check(readerAuthority(env,status)===authority,'workspace_changed','Person, Projekt oder Berechtigung wurde während der Artübernahme geändert. Bitte erneut prüfen.',409);
  }

  async function websiteBasis(env, speciesId, draftId, revision, authority) {
    check(typeof speciesId==='string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(speciesId) && speciesId.length <= 120,
      'invalid_slug', 'Bitte zuerst die Art auswählen.');
    await env.client.refresh();
    await readerCurrent(env, authority);
    const species=await env.client.getObject('species',speciesId);
    check(species.kind==='species' && species.id===speciesId && species.data?.type==='fn-species-record'
      && !species.localPending && !species.localConflict, 'website_source_changed',
    'Bitte zuerst die offenen Änderungen an dieser Art abgleichen.',409);
    const local=env.repo.list(env.a.projectId).filter(item=>item.document.slug===speciesId);
    const remote=(await env.client.listObjects()).filter(object=>object.kind==='page' && object.data?.type===PAGE_AUTHORING_TYPE
      && object.data.document.slug===speciesId);
    const ids=new Set([...local.map(item=>item.id),...remote.map(item=>item.data.pageId)]);
    if (draftId===null) {
      check(revision===null && env.state.permissions.canCreate===true && ids.size===0,'website_source_changed',
        'Ein gemeinsamer Artseitenentwurf ist bereits vorhanden oder kann gerade nicht angelegt werden.',409);
      return { speciesRevision:species.revision, url:species.data.editorial?.websiteUrl || null,
        publicSlug: species.data.generated?.URLSlug || speciesId, prior:null, version:null };
    }
    identifier(draftId);digest(revision);
    const draft=env.repo.assertCurrent(env.a.projectId,draftId,revision),link=env.repo.workspaceLink(env.a.projectId,draftId);
    const current=await readRemote(env,draftId,true);
    check(ids.size===1 && ids.has(draftId) && draft.document.slug===speciesId && link?.binding.state==='synced'
      && link.binding.baseLocalRevision===revision && current?.object.revision===link.binding.remoteRevision
      && fingerprint(current.data)===link.binding.remoteDataHash && !current.localConflict && !current.localPending,
    'website_source_changed','Der Entwurf wurde geändert oder ist noch nicht abgeglichen. Bitte zuerst den gemeinsamen Stand prüfen.',409);
    const priorUrl=draft.document.sources.find(source=>source.id==='public-fn-artseite')?.url;
    return { speciesRevision:species.revision, url:priorUrl || species.data.editorial?.websiteUrl || null,
      publicSlug: species.data.generated?.URLSlug || speciesId, originalUrl: species.data.editorial?.websiteUrl || null,
      prior:draft.document, version:link.bindingRevision, editorialRubrics:species.data.editorialRubrics };
  }

  function sameWebsiteBasis(before, after) {
    check(before.speciesRevision===after.speciesRevision && before.version===after.version && before.url===after.url
      && before.publicSlug===after.publicSlug && before.originalUrl===after.originalUrl,
      'website_source_changed','Projekt, Art oder Seitenfassung wurde seit dem Einlesen geändert. Bitte erneut prüfen.',409);
  }

  function websiteUpdateAuthority(env) {
    check(['admin','publisher'].includes(env.a.role) && env.state.permissions.canApprove===true,'forbidden',
      'Die Website-Aktualisierung benötigt aktuelle Veröffentlichungsberechtigung.',403);
    return readerAuthority(env);
  }
  function websiteTextDestination(document,transfer) {
    return transfer && !websiteTextTransferSettled(transfer) ? new URL(transfer.dispatch.payload.plan.target.url).pathname : pageAuthoringTargetPath(document);
  }

  async function websiteUpdateBasis(env, {draftId,expectedRevision,expectedBindingRevision}, authority) {
    const basis=readerBasis(env,identifier(draftId),digest(expectedRevision),digest(expectedBindingRevision));
    const {draft,approval}=await env.core(draftId).getDraft(env.context,draftId);
    check(draft.revision===basis.revision,'draft_conflict','Der Entwurf wurde seit der Anzeige geändert.',409);
    await verifySharedCmsApproval(env,draft,approval?.payload.approvalHash);
    const source=await websiteBasis(env,basis.speciesId,draftId,expectedRevision,authority);
    check(source.version===basis.bindingRevision && typeof websiteReader.observeExistingTarget==='function',
      'website_update_target_changed','Die gebundene Seite kann für die Aktualisierung nicht geprüft werden.',409);
    return {basis,draft,approval,source};
  }

  async function observeWebsiteUpdate(env, context, authority, expectedTarget, signal) {
    const {basis,draft,approval,source}=context;
    const target=await websiteReader.observeExistingTarget(basis.speciesId,expectedTarget?.url ?? source.url ?? undefined,{
      publicSlug:source.publicSlug, expectedPath:pageAuthoringTargetPath(source.prior),
      ...(expectedTarget && {expectedCollectionId:expectedTarget.collectionId}),
      ...(signal && {signal}),
    });
    check(target,'website_update_target_changed','Für diesen Entwurf wurde keine veröffentlichte Artseite eindeutig bestätigt.',409);
    await verifySharedCmsApproval(env,draft,approval.payload.approvalHash);
    sameWebsiteBasis(source,await websiteBasis(env,basis.speciesId,basis.draftId,basis.revision,authority));
    await readerCheck(env,basis,authority);
    return target;
  }

  function websiteGalleryFingerprint(target) {
    return fingerprint({ article:target.fingerprint, gallery:target.nativeGallery, region:target.regionOverview ?? null });
  }

  function websiteGalleryPilotState(env, draft, transfer = env.repo.websiteTextTransfer(env.a.projectId,draft.id),
    gallery = env.repo.websiteGalleryTransfer(env.a.projectId,draft.id),append = env.repo.websiteGalleryAppendTransfer(env.a.projectId,draft.id)) {
    const path=pageAuthoringTargetPath(draft.document);
    return typeof cmsAdapter?.probeExistingGallery==='function' && websiteTextDestination(draft.document,transfer)===path
      && (!gallery || websiteGalleryTransferSettled(gallery)) && (!append || websiteGalleryAppendTransferSettled(append))
      ? cmsAdapter.pilotStatus?.(path) : null;
  }

  function freshGalleryAppend(env,draft) {
    if(typeof cmsAdapter?.appendExistingGallery!=='function' || websiteGalleryPilotState(env,draft)?.active!==true) return false;
    const textTransfer=env.repo.websiteTextTransfer(env.a.projectId,draft.id);
    return !textTransfer || websiteTextTransferSettled(textTransfer);
  }

  function freshGalleryReorder(env,draft) {
    if(typeof cmsAdapter?.reorderExistingGallery!=='function' || websiteGalleryPilotState(env,draft)?.active!==true) return false;
    const textTransfer=env.repo.websiteTextTransfer(env.a.projectId,draft.id),gallery=env.repo.websiteGalleryTransfer(env.a.projectId,draft.id);
    return (!textTransfer || websiteTextTransferSettled(textTransfer)) && (!gallery || websiteGalleryTransferSettled(gallery));
  }

  function websiteTextApprovalResult(env, saved) {
    check(saved.artifact?.kind==='website-text-approval','website_update_approval_invalid',
      'Der gespeicherte Beleg gehört nicht zur Website-Textfreigabe.',409);
    return {sourceScope:env.sourceScope,draftId:saved.artifact.draftId,expectedRevision:saved.artifact.revision,
      approvalId:saved.artifact.id,approvedAt:saved.artifact.payload.approvedAt,
      ...(saved.artifact.payload.rollbackOf && {rollbackOf:saved.artifact.payload.rollbackOf}),
      rubrics:saved.artifact.payload.selectedBlocks.map(block=>block.rubricId),externalPublication:'not-performed'};
  }

  function websiteTextApprovalPayload(env, {basis,draft,approval,source}, plan, approvedAt, rollback) {
    return buildWebsiteUpdateApproval({draft,approval,sourceScope:env.sourceScope,bindingRevision:basis.bindingRevision,
      remoteObjectId:basis.page.objectId,remoteRevision:basis.page.objectRevision,remoteDataHash:basis.page.dataHash,speciesRevision:source.speciesRevision,
      actor:{id:env.a.id,projectId:env.a.projectId,role:env.a.role,userVersion:env.state.status.user.version},
      target:plan.target,plan,approvedAt,rollback});
  }

  async function currentWebsiteRollback(env,context,authority,dispatchId,signal,ongoingApprovalId) {
    const {basis,source}=context,projectId=env.a.projectId;
    const read=()=>env.repo.websiteTextRollbackCandidate(projectId,basis.draftId,{ongoingApprovalId});
    const transfer=read();
    const unchanged=condition=>check(condition,'website_update_rollback_changed',
      'Die Website-Rücknahme gehört nicht mehr zur zuletzt veröffentlichten Fassung. Bitte den aktuellen Stand prüfen.',409);
    unchanged(transfer?.dispatch.id===dispatchId);
    const destination=transfer.dispatch.payload.plan.target;
    unchanged(new URL(destination.url).pathname===pageAuthoringTargetPath(source.prior));
    const approval=env.repo.artifact(projectId,transfer.dispatch.payload.approvalId);
    const before=await observeWebsiteUpdate(env,context,authority,destination,signal);
    unchanged(read()?.dispatch.id===dispatchId);
    const reversal=prepareWebsiteTextRollback({transfer:{...transfer,approval},current:before,editorialRubrics:source.editorialRubrics});
    return {...reversal,before};
  }

  async function materializeWebsiteImages(env, observation, document, prior, authority) {
    const originals=new Map(prior?.images.map(image=>[image.id,image]) || []);
    async function importImage(image, previous) {
      const squarespace=new URL(image.source).hostname==='images.squarespace-cdn.com';
      const variants=squarespace ? ['1500w','original','1000w'] : ['1500w'];
      let failure;
      async function bindBytes(bytes) {
        const hash=sha256(bytes);
        const asset=previous?.sha256===hash && previous.attribution===image.attribution
          ? previous : await env.client.media.importImage({buffer:bytes,attribution:image.attribution});
        check(asset.sha256===hash && asset.bytes===bytes.length,
          'website_image_changed','Ein Galeriefoto stimmt nicht mit seinen gelesenen Bilddaten überein.',409);
        return asset;
      }
      for(const variant of variants) {
        try {
          const bytes=await websiteReader.readImage(image.source,undefined,variant);
          await readerCurrent(env,authority);
          try {
            return await bindBytes(bytes);
          } catch(error) {
            const cleaned=squarespace && error.code==='invalid_image_media' ? withoutWebsiteWebpExif(bytes) : null;
            if(!cleaned)throw error;
            await readerCurrent(env,authority);
            return await bindBytes(cleaned);
          }
        } catch(error) {
          if(!['invalid_image_media','website_image_overflow','website_image_unavailable'].includes(error.code))throw error;
          failure=error;
        }
      }
      throw failure;
    }
    for (const [index, image] of observation.images.entries()) {
      const asset=await importImage(image,originals.get(image.id)?.asset);
      document.images[index].assetId=asset.id;
    }
  }
  function readerBasis(env,id,expectedRevision,expectedBindingRevision) {
    readerActive();const value=env.repo.read(env.a.projectId,id),link=env.repo.workspaceLink(env.a.projectId,id);
    check(value,'draft_not_found','Dieser persönliche Seitenentwurf ist nicht vorhanden.',404);
    validateStoredDocument(value.document);
    check(value.id===id && value.projectId===env.a.projectId && value.actorId===env.a.id && value.current===true
      && value.revision===fingerprint({projectId:env.a.projectId,id,sequence:value.sequence,parent:value.parentRevision,bodyHash:value.contentHash,actorId:env.a.id}),
      'invalid_draft_source','Die persönliche Seitenfassung besitzt keine unveränderte eigene Quellenbindung.',409);
    check(value.revision===expectedRevision,'draft_conflict','Der Seitenentwurf wurde seit der Anzeige geändert. Bitte zuerst speichern und abgleichen.',409);
    check(link?.bindingRevision===expectedBindingRevision,'workspace_conflict','Die gemeinsame Seitenbasis wurde inzwischen geändert. Bitte erneut prüfen.',409);
    const binding=link.binding,confirmed=binding.confirmedObject;
    check(binding.state==='synced' && binding.baseLocalRevision===value.revision && !binding.frameLocalRevision && !binding.frameHash
      && confirmed && !confirmed.localPending && !confirmed.localConflict,'shared_page_unconfirmed',
      'Die Artübernahme benötigt eine vollständig gemeinsam bestätigte Seitenfassung ohne offene lokale Änderungen oder Konflikte.',409);
    validatePageAuthoringObject(confirmed.data,confirmed.id);
    check(confirmed.kind==='page' && confirmed.id===pageAuthoringObjectId(id) && confirmed.revision===binding.remoteRevision
      && binding.remoteObject?.revision===confirmed.revision && fingerprint(confirmed.data)===binding.remoteDataHash
      && fingerprint(binding.remoteObject.data)===binding.remoteDataHash && value.contentHash===fingerprint(value.document)
      && confirmed.data.contentHash===value.contentHash && fingerprint(confirmed.data.document)===value.contentHash,
      'shared_page_unconfirmed','Die lokale Seite entspricht nicht exakt der gemeinsam bestätigten Fassung. Bitte ausdrücklich abgleichen.',409);
    return {draftId:id,revision:value.revision,bindingRevision:link.bindingRevision,speciesId:value.document.slug,
      page:{objectId:confirmed.id,objectRevision:confirmed.revision,dataRevision:confirmed.data.revision,
        contentHash:confirmed.data.contentHash,imagesHash:confirmed.data.imagesHash,dataHash:binding.remoteDataHash}};
  }
  async function readerCheck(env,basis,authority) {
    await readerCurrent(env,authority);
    const actual=readerBasis(env,basis.draftId,basis.revision,basis.bindingRevision);
    check(fingerprint(actual)===fingerprint(basis),'workspace_conflict','Die bestätigte Seitenbasis wurde während der Übernahme geändert.',409);
  }
  async function draftRubricSource(env,basis,authority) {
    await env.client.refresh();
    await readerCheck(env,basis,authority);
    const page=await readRemote(env,basis.draftId,true);
    check(page?.object.revision===basis.page.objectRevision && !page.localPending && !page.localConflict
      && fingerprint(page.data)===basis.page.dataHash,'art_text_review_changed',
      'Der gemeinsame Seitenentwurf wurde geändert. Lies seinen aktuellen Stand ein und vergleiche die Texte erneut.',409);
    const requiredBinding={baseUrl:env.origin,projectId:env.a.projectId,userId:env.a.id,role:env.a.role,userVersion:env.state.status.user.version};
    const species=await env.client.getObject('species',basis.speciesId,{serverOnly:true,requiredBinding});
    check(species.kind==='species' && species.id===basis.speciesId && !species.localPending && !species.localConflict,
      'pending_review','Gleiche die offenen Bearbeitungen dieser Art ab und vergleiche die Texte erneut.',409);
    const record=validateSpeciesRecord(species.data,basis.speciesId);
    await readerCheck(env,basis,authority);
    return {record,source:fingerprint({ revision:species.revision, dataHash:sha256(objectJson(record)) })};
  }
  function conflictBasis(env,id,body) {
    check(!closed,'workspace_closed','Der Artseitenarbeitsbereich ist geschlossen.',409);
    check(env.a.online && env.state.status.readOnlySession===false,'online_required','Die Konfliktfassung benötigt eine volle Online-Anmeldung.',409);
    const old=env.repo.read(env.a.projectId,id),link=env.repo.workspaceLink(env.a.projectId,id);
    check(old?.revision===digest(body.expectedRevision) && link?.bindingRevision===digest(body.expectedBindingRevision)
      && link.binding.state==='conflict','workspace_conflict','Der persönliche Entwurf oder seine Konfliktbasis wurde geändert. Bitte erneut vergleichen.',409);
    return {old,link};
  }
  async function conflictAuthority(env) {
    const status=await env.client.status();
    check(!closed && status.connection==='online' && !status.readOnlySession && status.baseUrl===env.origin && status.projectId===env.a.projectId
      && status.user?.id===env.a.id && status.user.role===env.a.role && status.user.version===env.state.status.user?.version,
      'workspace_changed','Die Projektanmeldung wurde während des Vergleichs geändert.',409);
  }
  async function conflictRemote(env,id,body) {
    conflictBasis(env,id,body);
    await env.client.refresh();const remote=await readRemote(env,id,true);await conflictAuthority(env);
    check(remote,'shared_page_missing','Die aktuelle gemeinsame Seite ist nicht verfügbar.',409);
    const basis=conflictBasis(env,id,body);
    check(remote.data.document.slug===basis.old.document.slug,'draft_identity_changed','Die gemeinsame Fassung ist inzwischen einer anderen Art zugeordnet.',409);
    return {...basis,remote};
  }
  function checkReviewedConflictPage(body,remote) {
    check(!remote.localPending && !remote.localConflict,'shared_page_conflict','Bitte zuerst den offenen Konflikt unter Gemeinsames Projekt entscheiden.',409);
    check(remote.object.revision===identifier(body.serverRevision) && fingerprint(remote.data)===digest(body.serverDataHash),
      'workspace_conflict','Die gemeinsame Fassung wurde seit dem Vergleich erneut geändert. Bitte neu vergleichen.',409);
  }
  async function importRemote(env,id,body,{old,link,remote,forceRevision=false,cached=false}) {
    const imported=importPageAuthoringAsDraft(remote.data),document=clone(imported.document);
    // Offline the exact embedded snapshot is part of the reviewed cached server revision.
    if(!cached)document.species=normalizeSpeciesSnapshot(await speciesAuthority.snapshot(env.context,document.slug),env.a.projectId,document.slug);
    validateStoredDocument(document);
    if(forceRevision) {
      const latest=await conflictRemote(env,id,body);
      checkReviewedConflictPage(body,latest.remote);
      remote=latest.remote;
    }
    const object={...remote.object,pageAuthoringEvidence:remote.evidence};
    const binding={...initial(env,id),remoteObject:object,confirmedObject:object,remoteRevision:remote.object.revision,
      remoteDataHash:fingerprint(remote.data),state:fingerprint(document)===remote.data.contentHash?'synced':'local-only'};
    env.repo.commit({projectId:env.a.projectId,actorId:env.a.id,id,create:!old,expectedRevision:old?.revision,mutationId:identifier(body.mutationId),
      intentHash:fingerprint({operation:forceRevision?'workspace-conflict-import':'workspace-import',input:body,remoteRevision:remote.object.revision,remoteHash:binding.remoteDataHash}),
      document,forceRevision,workspace:{expectedBindingRevision:link?.bindingRevision??null,binding}});
    return view(env,id);
  }
  const cmsExecution=createExplorerCmsExecution({withClient,setup,inputFor,view,cmsAdapter,now,mediaFacade,
    verifySharedCmsApproval:verifySharedNewPageApproval,
    assertOpen(){check(!closed,'workspace_closed','Der Artseitenarbeitsbereich ist geschlossen.',409);}});
  const resolveApprovedWebsiteTextUpdate=(input,signal)=>usingClient(async(client,state)=>{
    fields(input,['sourceScope','draftId','approvalId']);
    const env=setup(client,state),{draftId,approvalId}=inputFor(env,input),authority=websiteUpdateAuthority(env);
    const id=identifier(draftId),saved=env.repo.artifact(env.a.projectId,identifier(approvalId));
    check(saved?.kind==='website-text-approval' && saved.draftId===id && saved.actorId===env.a.id,
      'website_update_review_required','Für diese Artseite fehlt eine persönliche Website-Textfreigabe.',409);
    const previous=validateWebsiteUpdateApproval(saved.payload,{actorId:env.a.id,sourceScope:env.sourceScope,createdAt:saved.createdAt});
    const unchanged=condition=>check(condition,'website_update_approval_changed',
      'Diese Website-Textfreigabe gehört nicht mehr zur aktuellen Artseite. Bitte erneut vergleichen und freigeben.',409);
    unchanged(previous.actor.role===env.a.role && previous.actor.userVersion===state.status.user.version
      && env.repo.latestArtifact(env.a.projectId,id,'website-text-approval',saved.revision)?.id===saved.id);
    const context=await websiteUpdateBasis(env,{draftId:id,expectedRevision:previous.revision,
      expectedBindingRevision:previous.bindingRevision},authority);
    unchanged(previous.speciesRevision===context.source.speciesRevision && previous.coreApproval.id===context.approval.id);
    const rollback=previous.rollbackOf ? await currentWebsiteRollback(env,context,authority,previous.rollbackOf,signal,saved.id) : null;
    const before=rollback?.before ?? await observeWebsiteUpdate(env,context,authority,previous.target,signal);
    const plan=rollback?.plan ?? prepareExistingWebsiteTextUpdate({target:before,document:context.source.prior,
      editorialRubrics:context.source.editorialRubrics,selectedRubricIds:previous.selectedBlocks.map(block=>block.rubricId)});
    unchanged(plan.applicable && websiteTextApprovalPayload(env,context,plan,previous.approvedAt,rollback?.original).approvalHash===previous.approvalHash
      && env.repo.latestArtifact(env.a.projectId,id,'website-text-approval',saved.revision)?.id===saved.id);
    return {approval:saved,plan,before,speciesId:context.basis.speciesId};
  });
  async function transferContext(request,work,{recoverConnection=false}={}) {
    if(recoverConnection)await usingClient(async(client,state)=>{
      const env=setup(client,state); inputFor(env,request);
      check(['admin','publisher'].includes(env.a.role) && state.status.readOnlySession===false && state.editMode!==false,'forbidden',
        'Die Website-Aktualisierung benötigt aktuelle Veröffentlichungsberechtigung.',403);
      if(state.status.connection!=='online')await client.capabilities();
    });
    return usingClient(async(client,state)=>{
      const env=setup(client,state);
      inputFor(env,request);
      const authority=websiteUpdateAuthority(env);
      await client.capabilities();
      await readerCurrent(env,authority);
      return work(env);
    });
  }

  function reserveWebsiteTransfer(request,action) {
    return transferContext(request,async env=>{
      check(typeof env.client.websiteTextReservation==='function','website_text_reservation_server_required',
        'Der Projektdienst braucht ein Update für die gemeinsame Reservierung der Website-Seite.',409);
      const requiredBinding={baseUrl:env.origin,projectId:env.a.projectId,userId:env.a.id,role:env.a.role,userVersion:env.state.status.user.version};
      const result=await env.client.websiteTextReservation(action,{requiredBinding});
      const expected={acquire:'reserved',mark:'writing',assert:'writing',cancel:'cancelled',finish:action.outcome}[action.action];
      check(result?.state===expected && result.operationId===action.operationId && result.collectionId===action.collectionId && result.path===action.path,
        'website_text_reservation_changed','Der Projektdienst hat die gemeinsame Reservierung nicht bestätigt.',409);
      return result;
    },{recoverConnection:action.action==='cancel'});
  }
  function readWebsiteTransferPublic(request,dispatch,signal) {
    return transferContext(request,async env=>{
      const original=env.repo.read(env.a.projectId,request.draftId,dispatch.revision);
      check(original,'website_update_target_changed','Der gespeicherte Entwurf für diese Rückprüfung fehlt.',409);
      const {url,collectionId}=dispatch.payload.plan.target,expectedPath=new URL(url).pathname;
      const target=await websiteReader.observeExistingTarget(original.document.slug,url,{publicSlug:expectedPath.split('/').at(-1),
        expectedPath,expectedCollectionId:collectionId,signal});
      await env.client.capabilities();
      await readerCurrent(env,websiteUpdateAuthority(env));
      return target;
    });
  }

  async function publishedGalleryFileMatches(source,asset,signal) {
    const matches=(bytes,asset)=>bytes?.byteLength===asset.bytes && sha256(bytes)===asset.sha256;
    for(const variant of ['1500w','original','1000w']) {
      signal.throwIfAborted();
      try {
        const bytes=await websiteReader.readImage(source,undefined,variant,{signal});
        if(matches(bytes,asset) || matches(withoutWebsiteWebpExif(bytes),asset))return true;
      } catch(error) {
        signal.throwIfAborted();
        if(!['website_image_unavailable','website_image_overflow','invalid_image_media'].includes(error?.code))throw error;
      }
    }
    return false;
  }

  async function verifyPublishedGalleryBytes(plan,signal) {
    const sources=new Map(plan.target.nativeGallery.items.map(item=>[item.itemId,item.source]));
    for(let offset=0;offset<plan.assets.length;offset+=4) {
      const results=await Promise.allSettled(plan.assets.slice(offset,offset+4).map(asset=>publishedGalleryFileMatches(sources.get(asset.itemId),asset,signal)));
      const failed=results.find(result=>result.status==='rejected');
      if(failed)throw failed.reason;
      check(results.every(result=>result.value===true),'website_gallery_reorder_image_changed',
        'Mindestens ein vorhandenes Foto im Entwurf hat andere Bilddaten als auf der Website. Bitte die Fotoauswahl erneut prüfen.',409);
    }
  }

  function prepareGalleryReorder(request,signal,{verifyAssets=false}={}) {
    return transferContext(request,async env=>{
      readerActive();
      const authority=websiteUpdateAuthority(env),preview=galleryReorderPreviews.get(request.operationId);
      const changed=matches=>check(matches,'website_gallery_reorder_changed','Bitte den aktuellen Galerievergleich erneut öffnen.',409);
      changed(preview?.sourceScope===env.sourceScope && preview.authority===authority && preview.draftId===request.draftId);
      const context=await websiteUpdateBasis(env,preview,authority),{basis,draft,source,approval}=context;
      changed(freshGalleryReorder(env,draft) && approval.id===preview.approvalId && source.speciesRevision===preview.speciesRevision);
      const target=await observeWebsiteUpdate(env,context,authority,preview.target,signal);
      const plan=prepareWebsiteGalleryReorder({target,document:draft.document});
      changed(plan?.planFingerprint===preview.planFingerprint);
      if(galleryReorderCheckpoints(plan).length>1)check((await clientGalleryRecovery(env))===1,
        'website_gallery_recovery_server_required','Der Projektdienst benötigt die Rückprüfung mehrstufiger Galerieänderungen.',409);
      if(verifyAssets)await verifyPublishedGalleryBytes(plan,signal);
      await readerCheck(env,basis,authority);
      changed(readerActive()<preview.deadline && galleryReorderPreviews.get(request.operationId)===preview);
      return {plan,approval,sourceScope:env.sourceScope,bindingRevision:basis.bindingRevision,remoteObjectId:basis.page.objectId,
        remoteRevision:basis.page.objectRevision,remoteDataHash:basis.page.dataHash,speciesId:basis.speciesId,
        speciesRevision:source.speciesRevision,browserTitle:target.browserTitle};
    });
  }

  async function clientGalleryRecovery(env) {
    return (await env.client.capabilities()).websiteGalleryPartialReorder;
  }

  function verifyGalleryWriteCurrent(request,dispatch) {
    return transferContext(request,async env=>{
      const {bindingRevision,approvalId,approvalHash,speciesRevision}=dispatch.payload,authority=websiteUpdateAuthority(env);
      const {approval,source}=await websiteUpdateBasis(env,{draftId:dispatch.draftId,expectedRevision:dispatch.revision,
        expectedBindingRevision:bindingRevision},authority);
      check(approval.id===approvalId && approval.payload.approvalHash===approvalHash && source.speciesRevision===speciesRevision,
        'website_gallery_reorder_changed','Die gemeinsame Freigabe wurde während der Galerieübertragung geändert.',409);
    });
  }

  function prepareGalleryAppend(request,signal,{verifyAssets=false}={}) {
    return transferContext(request,async env=>{
      readerActive();
      const authority=websiteUpdateAuthority(env),preview=galleryAppendPreviews.get(request.operationId);
      const changed=matches=>check(matches,'website_gallery_append_changed','Bitte den aktuellen Galerievergleich erneut öffnen.',409);
      changed(preview?.sourceScope===env.sourceScope && preview.authority===authority && preview.draftId===request.draftId);
      const context=await websiteUpdateBasis(env,preview,authority),{basis,draft,source,approval}=context;
      changed(freshGalleryAppend(env,draft) && approval.id===preview.approvalId && source.speciesRevision===preview.speciesRevision);
      check((await clientGalleryRecovery(env))===1,'website_gallery_recovery_server_required',
        'Der Projektdienst benötigt die Rückprüfung von Galerie-Zwischenständen.',409);
      const target=await observeWebsiteUpdate(env,context,authority,preview.target,signal);
      const plan=prepareWebsiteGalleryAppend({target,document:draft.document,operationId:request.operationId});
      changed(plan?.planFingerprint===preview.planFingerprint);
      if(verifyAssets)await verifyPublishedGalleryBytes(plan,signal);
      await readerCheck(env,basis,authority);
      changed(readerActive()<preview.deadline && galleryAppendPreviews.get(request.operationId)===preview);
      return {plan,approval,sourceScope:env.sourceScope,bindingRevision:basis.bindingRevision,remoteObjectId:basis.page.objectId,
        remoteRevision:basis.page.objectRevision,remoteDataHash:basis.page.dataHash,speciesId:basis.speciesId,
        speciesRevision:source.speciesRevision,browserTitle:target.browserTitle};
    });
  }

  function appendEvidence(request,dispatch,payload,kind,key,hash) {
    return transferContext(request,env=>env.repo.recordArtifact({projectId:env.a.projectId,actorId:env.a.id,
      mutationId:key,intentHash:hash,draftId:request.draftId,expectedRevision:dispatch.revision,kind,payload}).artifact);
  }

  const galleryAppendExecution=createExplorerWebsiteGalleryAppend({adapter:cmsAdapter,prepare:prepareGalleryAppend,now,
    verifyCurrent:verifyGalleryWriteCurrent,
    readMedia:(request,asset)=>transferContext(request,env=>mediaFacade.read(env.context,asset.assetId)),
    verifyRecoveredMedia:(request,asset,source,signal)=>transferContext(request,async()=>{
      check(await publishedGalleryFileMatches(source,asset,signal),'website_gallery_append_image_changed',
        'Die veröffentlichte Datei stimmt nicht mit der freigegebenen Datei des Galerieauftrags überein.',409);
    }),
    load:request=>transferContext(request,env=>{
      if(request.dispatchId) {
        const dispatch=env.repo.artifact(env.a.projectId,request.dispatchId);
        return dispatch?.kind===WEBSITE_GALLERY_APPEND_DISPATCH && dispatch.actorId===env.a.id && dispatch.draftId===request.draftId
          ? env.repo.websiteGalleryAppendTransferFromDispatch(env.a.projectId,dispatch) : null;
      }
      const stored=env.repo.websiteGalleryAppendTransfer(env.a.projectId,request.draftId,request.operationId);
      const latest=env.repo.websiteGalleryAppendTransfer(env.a.projectId,request.draftId);
      return stored ?? (latest && !websiteGalleryAppendTransferSettled(latest) ? latest : null);
    }),
    dispatchWrite:(request,payload)=>transferContext(request,env=>{
      const saved=env.repo.recordArtifact({projectId:env.a.projectId,actorId:env.a.id,mutationId:`website-gallery-append-start-${request.operationId}`,
        intentHash:payload.dispatchHash,draftId:request.draftId,expectedRevision:env.repo.artifact(env.a.projectId,payload.approvalId)?.revision,
        expectedBindingRevision:payload.bindingRevision,kind:WEBSITE_GALLERY_APPEND_DISPATCH,payload});
      check(saved.idempotentReplay===false,'website_gallery_append_repeat','Diese Bildauswahl war bereits im Einsatz.',409);
      galleryAppendPreviews.delete(request.operationId);
      return saved.artifact;
    }),
    uploadWrite:(request,dispatch,payload)=>appendEvidence(request,dispatch,payload,WEBSITE_GALLERY_APPEND_UPLOAD,
      `website-gallery-append-upload-${dispatch.id}-${fingerprint(payload.binding.usageId).slice(0,24)}`,payload.uploadHash),
    receiptWrite:(request,dispatch,payload)=>appendEvidence(request,dispatch,payload,WEBSITE_GALLERY_APPEND_RECEIPT,
      `website-gallery-append-finish-${dispatch.id}`,payload.receiptHash),
    releaseWrite:(request,dispatch,payload)=>transferContext(request,env=>env.repo.websiteGalleryAppendTransferFromDispatch(env.a.projectId,dispatch).release
      ?? env.repo.recordArtifact({projectId:env.a.projectId,actorId:env.a.id,mutationId:`website-gallery-append-release-${dispatch.id}`,
        intentHash:payload.releaseHash,draftId:request.draftId,expectedRevision:dispatch.revision,kind:WEBSITE_GALLERY_APPEND_RELEASE,payload}).artifact),
    reservation:reserveWebsiteTransfer,readPublic:readWebsiteTransferPublic,
  });

  const galleryExecution=createExplorerWebsiteGalleryReorder({adapter:cmsAdapter,prepare:prepareGalleryReorder,now,
    verifyCurrent:verifyGalleryWriteCurrent,
    load:request=>transferContext(request,env=>{
      if(request.dispatchId) {
        const dispatch=env.repo.artifact(env.a.projectId,request.dispatchId);
        return dispatch?.kind===WEBSITE_GALLERY_DISPATCH && dispatch.actorId===env.a.id && dispatch.draftId===request.draftId
          ? env.repo.websiteGalleryTransferFromDispatch(env.a.projectId,dispatch) : null;
      }
      const stored=env.repo.websiteGalleryTransfer(env.a.projectId,request.draftId,request.operationId);
      const latest=env.repo.websiteGalleryTransfer(env.a.projectId,request.draftId);
      return stored ?? (latest && !websiteGalleryTransferSettled(latest) ? latest : null);
    }),
    dispatchWrite:(request,payload)=>transferContext(request,env=>{
      const saved=env.repo.recordArtifact({projectId:env.a.projectId,actorId:env.a.id,mutationId:`website-gallery-start-${request.operationId}`,
        intentHash:payload.dispatchHash,draftId:request.draftId,expectedRevision:env.repo.artifact(env.a.projectId,payload.approvalId)?.revision,
        expectedBindingRevision:payload.bindingRevision,kind:WEBSITE_GALLERY_DISPATCH,payload});
      check(saved.idempotentReplay===false,'website_gallery_reorder_repeat','Diese Galerieauswahl wurde bereits verwendet.',409);
      galleryReorderPreviews.delete(request.operationId);
      return saved.artifact;
    }),
    receiptWrite:(request,dispatch,payload)=>transferContext(request,env=>env.repo.recordArtifact({projectId:env.a.projectId,actorId:env.a.id,
      mutationId:`website-gallery-finish-${dispatch.id}`,intentHash:payload.receiptHash,draftId:request.draftId,
      expectedRevision:dispatch.revision,kind:WEBSITE_GALLERY_RECEIPT,payload}).artifact),
    releaseWrite:(request,dispatch,payload)=>transferContext(request,env=>env.repo.websiteGalleryTransferFromDispatch(env.a.projectId,dispatch).release
      ?? env.repo.recordArtifact({projectId:env.a.projectId,actorId:env.a.id,mutationId:`website-gallery-release-${dispatch.id}`,
        intentHash:payload.releaseHash,draftId:request.draftId,expectedRevision:dispatch.revision,kind:WEBSITE_GALLERY_RELEASE,payload}).artifact),
    reservation:reserveWebsiteTransfer,readPublic:readWebsiteTransferPublic,
  });
  const updateExecution=createExplorerWebsiteTextExecution({adapter:cmsAdapter,prepare:resolveApprovedWebsiteTextUpdate,now,
    load:request=>transferContext(request,env=>{
      if (request.dispatchId) {
        const dispatch=env.repo.artifact(env.a.projectId,request.dispatchId);
        return dispatch?.kind===WEBSITE_TEXT_DISPATCH && dispatch.actorId===env.a.id && dispatch.draftId===request.draftId
          ? env.repo.websiteTextTransferFromDispatch(env.a.projectId,dispatch) : null;
      }
      const latest=env.repo.websiteTextTransfer(env.a.projectId,request.draftId);
      return websiteTextTransferSettled(latest) ? env.repo.websiteTextTransfer(env.a.projectId,request.draftId,request.approvalId) : latest;
    }),
    dispatchWrite:(request,approval,payload)=>transferContext(request,env=>{
      const saved=env.repo.recordArtifact({projectId:env.a.projectId,actorId:env.a.id,
        mutationId:`website-text-start-${approval.id}`,intentHash:payload.dispatchHash,draftId:request.draftId,
        expectedRevision:approval.revision,kind:WEBSITE_TEXT_DISPATCH,payload});
      check(saved.idempotentReplay===false,'website_update_repeat_blocked','Diese Website-Freigabe wurde bereits verwendet.',409);
      return saved.artifact;
    }),
    receiptWrite:(request,dispatch,payload)=>transferContext(request,env=>env.repo.recordArtifact({projectId:env.a.projectId,
      actorId:env.a.id,mutationId:`website-text-finish-${dispatch.id}`,intentHash:payload.receiptHash,draftId:request.draftId,
      expectedRevision:dispatch.revision,kind:WEBSITE_TEXT_RECEIPT,payload}).artifact),
    releaseWrite:(request,dispatch,payload)=>transferContext(request,env=>{
      const transfer=env.repo.websiteTextTransferFromDispatch(env.a.projectId,dispatch);
      if(transfer.release)return transfer.release;
      return env.repo.recordArtifact({projectId:env.a.projectId,
        actorId:env.a.id,mutationId:`website-text-release-${dispatch.id}`,intentHash:payload.releaseHash,draftId:request.draftId,
        expectedRevision:dispatch.revision,kind:WEBSITE_TEXT_RELEASE,payload}).artifact;
    }),
    reservation:reserveWebsiteTransfer,readPublic:readWebsiteTransferPublic,
  });
  return Object.freeze({
    backupProjectIds:async()=>repository.backupProjectIds(),
    cmsBlockingState:()=>{
      const state=cmsExecution.blockingState();
      return {...state,busy:state.busy||updateExecution.busy||galleryExecution.busy||galleryAppendExecution.busy};
    },
    beginCmsAttempt:input=>cmsExecution.begin(input),
    createUnpublishedPage:input=>cmsExecution.execute(input),
    continueSquarespaceDraft:input=>cmsExecution.continueDraft(input),
    recheckSquarespaceSave:input=>cmsExecution.recheck(input),
    applyWebsiteTextUpdate:input=>updateExecution.execute(input),
    recheckWebsiteTextUpdate:input=>updateExecution.recheck(input),
    applyWebsiteGalleryReorder:input=>galleryExecution.execute(input),
    recheckWebsiteGalleryReorder:input=>galleryExecution.recheck(input),
    applyWebsiteGalleryAppend:input=>galleryAppendExecution.execute(input),
    recheckWebsiteGalleryAppend:input=>galleryAppendExecution.recheck(input),
    close(){if(!closing){closed=true;readerPreviews.clear();websitePreviews.clear();websiteUpdatePreviews.clear();websiteRollbackPreviews.clear();
      galleryReorderPreviews.clear();galleryAppendPreviews.clear();draftRubricPreviews.clear();
      closing=Promise.allSettled([cmsExecution.close(),updateExecution.close(),galleryExecution.close(),galleryAppendExecution.close(),...pending]).then(()=>{});}return closing;},
    reconcileAfterProjectSync:expected=>usingClient(async(client,state)=>{
      const status=state.status;
      if(!expected || !state.permissions?.canEdit || status?.connection!=='online' || status.baseUrl!==expected.baseUrl
        || status.projectId!==expected.projectId || status.user?.id!==expected.user?.id || status.user?.role!==expected.user?.role
        || status.user?.version!==expected.user?.version || status.readOnlySession!==expected.readOnlySession)return {checked:false};
      const env=setup(client,state);
      let confirmed=0,conflicts=0;
      for(const id of env.repo.workspaceLinkIds(env.a.projectId)) {
        const link=env.repo.workspaceLink(env.a.projectId,id),binding=link.binding;
        if(!['queued','queueing'].includes(binding.state) || !binding.frameLocalRevision || !binding.frameHash)continue;
        const remote=await readRemote(env,id,true);
        if(!remote)continue;
        const hash=fingerprint(remote.data);
        if(remote.localConflict || !remote.localPending && hash!==binding.frameHash && remote.object.revision!==binding.remoteRevision) {
          update(env,id,link,{state:'conflict',errorCode:'shared_page_conflict'});conflicts++;
        } else if(!remote.localPending && hash===binding.frameHash) {
          bindRemote(env,id,link,remote,binding.frameLocalRevision,binding.frameHash,binding.approvalId);confirmed++;
        }
      }
      return {checked:true,confirmed,conflicts};
    }),
    list:()=>usingClient(async(client,state)=>{
      const env=setup(client,state),local=env.repo.list(env.a.projectId),objects=(await client.listObjects()).filter(object=>object.kind==='page' && object.data?.type===PAGE_AUTHORING_TYPE);
      for(const object of objects)validatePageAuthoringObject(object.data,object.id);
      return {source:'shared-project',sourceScope:env.sourceScope,connection:state.status.connection,
        drafts:await Promise.all(local.map(value=>view(env,value.id))),remoteDrafts:objects.filter(object=>!local.some(value=>value.id===object.data.pageId))
          .map(object=>({draftId:object.data.pageId,slug:object.data.document.slug,title:object.data.title,remoteRevision:object.revision,localPending:object.localPending===true,localConflict:object.localConflict===true})),externalPublication:'not-performed'};
    }),
    get:id=>usingClient(async(client,state)=>{const env=setup(client,state);identifier(id);const local=env.repo.read(env.a.projectId,id);
      return view(env,id,local?{}:{remoteOnly:await readRemote(env,id)});}),
    create:input=>usingClient(async(client,state)=>{
      const env=setup(client,state,true),body=inputFor(env,input),id=identifier(body.draftId);
      check(state.permissions.canCreate===true,'online_required','Neue Artseiten benötigen bestätigte Onlineberechtigung.',409);
      const storedTemplate=env.repo.read(env.a.projectId,id)?.document.templateId;
      const templateId=body.templateId===undefined ? storedTemplate ?? await preferredTemplate(env) : body.templateId;
      if (body.templateId!==undefined || storedTemplate) await requireTemplate(env,templateId);
      const result=await env.core(id).createDraft(env.context,{...body,templateId});
      if(!env.repo.workspaceLink(env.a.projectId,id))await createRemote(env,id,result.draft,null);
      return view(env,id,{localSaved:true,result});
    }),
    websitePreview:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','speciesId','draftId','expectedRevision']);
      const env=setup(client,state,true),body=inputFor(env,input),{speciesId,draftId,expectedRevision}=body;
      const authority=readerAuthority(env),basis=await websiteBasis(env,speciesId,draftId,expectedRevision,authority);
      const observation=await websiteReader.observe(speciesId,basis.url,{ publicSlug:basis.publicSlug, originalUrl:basis.originalUrl });
      sameWebsiteBasis(basis,await websiteBasis(env,speciesId,draftId,expectedRevision,authority));
      if (!observation) return {sourceScope:env.sourceScope,speciesId,draftId,found:false};
      const preferred=await preferredTemplate(env);
      const templateId=preferred===CURRENT_PAGE_TEMPLATE_ID ? preferred : basis.prior?.templateId ?? preferred;
      check(templateId!==CURRENT_PAGE_TEMPLATE_ID || preferred===CURRENT_PAGE_TEMPLATE_ID,'page_rubrics_server_required',
        'Der Projektdienst benötigt ein Update für die erweiterten Artseitenrubriken. Gespeicherte Entwürfe bleiben erhalten.',409);
      const createdAt=readerActive(),deadline=createdAt+READER_PREVIEW_TTL,token=identifier(tokenId());
      check(websitePreviews.size<READER_PREVIEW_LIMIT && !websitePreviews.has(token),
        'website_review_limit','Zu viele offene Website-Vorschauen. Bitte eine vorhandene Prüfung abschließen.',429);
      websitePreviews.set(token,{authority,basis,observation,createdAt,deadline,sourceScope:env.sourceScope,speciesId,draftId,expectedRevision,templateId});
      return {sourceScope:env.sourceScope,speciesId,draftId,expectedRevision,found:true,token,expiresAt:new Date(deadline).toISOString(),
        url:observation.url,before:basis.prior ? editableDocument(basis.prior) : null,
        publicImagePreviews:observation.images.map(({id,source})=>({id,url:source})),
        proposed:websiteDraftFields(observation,speciesId,basis.prior,{templateId}),warnings:observation.warnings};
    }),
    websiteAdopt:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','speciesId','token','confirmed']);
      const env=setup(client,state,true),body=inputFor(env,input);
      check(body.confirmed===true,'confirmation_required','Bitte die eingelesene Websitefassung ausdrücklich bestätigen.');
      readerActive();const preview=websitePreviews.get(identifier(body.token));
      check(preview?.sourceScope===env.sourceScope && preview.speciesId===body.speciesId,
        'website_review_required','Bitte die Websitefassung für diese Art erneut einlesen.',409);
      websitePreviews.delete(body.token);
      const { authority,basis,observation,speciesId,draftId,expectedRevision,templateId }=preview;
      await readerCurrent(env,authority);
      sameWebsiteBasis(basis,await websiteBasis(env,speciesId,draftId,expectedRevision,authority));
      await requireTemplate(env,templateId);
      const document=websiteDraftFields(observation,speciesId,basis.prior,{templateId});
      await materializeWebsiteImages(env,observation,document,basis.prior,authority);
      const current=await websiteReader.observe(speciesId,basis.url,{ publicSlug:basis.publicSlug, originalUrl:basis.originalUrl });
      check(current && fingerprint(observation)===fingerprint(current),'website_source_changed',
        'Die öffentliche Artseite wurde während der Übernahme geändert. Bitte erneut prüfen.',409);
      sameWebsiteBasis(basis,await websiteBasis(env,speciesId,draftId,expectedRevision,authority));
      check(readerActive()<preview.deadline,'website_review_required','Die Website-Vorschau ist abgelaufen. Bitte erneut einlesen.',409);
      const id=draftId ?? `website-page-${fingerprint(observation.url).slice(0,32)}`;
      const request={draftId:id,mutationId:body.token,expectedRevision,document};
      env.context.verifyWebsiteBasis=async()=>sameWebsiteBasis(basis,await websiteBasis(env,speciesId,draftId,expectedRevision,authority));
      if (draftId) return saved(env,'importWebsiteDraft',{...request,sourceScope:env.sourceScope});
      const result=await env.core(id).importWebsiteDraft(env.context,request);
      if (!env.repo.workspaceLink(env.a.projectId,id)) await createRemote(env,id,result.draft,null);
      return view(env,id,{localSaved:true,result});
    }),
    websiteUpdatePreview:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','expectedRevision','expectedBindingRevision']);
      const env=setup(client,state),request=inputFor(env,input),{draftId,expectedRevision,expectedBindingRevision}=request;
      const authority=websiteUpdateAuthority(env),context=await websiteUpdateBasis(env,request,authority);
      const {basis,draft,approval,source}=context,target=await observeWebsiteUpdate(env,context,authority);
      const result=reviewExistingWebsiteUpdate({target,document:source.prior,editorialRubrics:source.editorialRubrics});
      const plan=prepareExistingWebsiteTextUpdate({target,document:source.prior,editorialRubrics:source.editorialRubrics});
      const createdAt=readerActive();
      for(const [key,preview] of websiteUpdatePreviews) {
        if(preview.sourceScope===env.sourceScope && preview.basis.draftId===draftId) websiteUpdatePreviews.delete(key);
      }
      let textUpdate;
      if(plan.eligible.length) {
        const token=identifier(tokenId()),deadline=createdAt+READER_PREVIEW_TTL;
        check(websiteUpdatePreviews.size<READER_PREVIEW_LIMIT && !websiteUpdatePreviews.has(token),'website_review_limit',
          'Zu viele Website-Vergleiche sind geöffnet. Bitte eine Prüfung abschließen oder den Ablauf abwarten.',429);
        const {prior:_prior,editorialRubrics:_editorialRubrics,...sourceBinding}=source;
        websiteUpdatePreviews.set(token,{createdAt,deadline,sourceScope:env.sourceScope,authority,basis,source:sourceBinding,
          approvalHash:approval.payload.approvalHash,target:plan.target,eligibleHash:fingerprint(plan.eligible)});
        textUpdate={token,expiresAt:new Date(deadline).toISOString(),eligible:plan.eligible.map(({rubricId,title,blockId,before,after})=>{
          const edit=websiteRubricEdit(before,after,rubricId);
          return {rubricId,title,blockId,kind:edit.kind,before:edit.before,after:edit.after};
        }),
          remainingChanges:plan.manualChanges};
      }
      const changedRows=new Set(plan.manualChanges.map(row=>row.id));
      const textBlockers=plan.blockers.filter(blocker=>changedRows.has(`section:${blocker.rubricId}:1`));
      const galleryPilot=result.galleryReview && target.nativeGallery && websiteGalleryPilotState(env,draft);
      for(const [key,preview] of galleryReorderPreviews) {
        if(preview.sourceScope===env.sourceScope && preview.draftId===draftId)galleryReorderPreviews.delete(key);
      }
      const orderPlan=galleryPilot?.active===true && freshGalleryReorder(env,draft) ? prepareWebsiteGalleryReorder({target,document:draft.document}) : null;
      let galleryReorder;
      if(orderPlan && (galleryReorderCheckpoints(orderPlan).length===1 || (await clientGalleryRecovery(env))===1)) {
        const token=randomUUID(),deadline=createdAt+READER_PREVIEW_TTL;
        check(galleryReorderPreviews.size<READER_PREVIEW_LIMIT,'website_review_limit','Zu viele Website-Vergleiche sind geöffnet.',429);
        galleryReorderPreviews.set(token,{sourceScope:env.sourceScope,authority,draftId,expectedRevision,expectedBindingRevision,
          target:orderPlan.target,planFingerprint:orderPlan.planFingerprint,approvalId:approval.id,speciesRevision:source.speciesRevision,createdAt,deadline});
        galleryReorder={token,expiresAt:new Date(deadline).toISOString(),imageCount:orderPlan.order.length};
      }
      if(orderPlan && !galleryReorder) result.warnings.push('Für diese mehrstufige Umsortierung braucht der Projektdienst die Rückprüfung von Zwischenständen.');
      for(const [key,preview] of galleryAppendPreviews) {
        if(preview.sourceScope===env.sourceScope && preview.draftId===draftId)galleryAppendPreviews.delete(key);
      }
      let galleryAppend;
      if(galleryPilot?.active===true && freshGalleryAppend(env,draft)) {
        const token=randomUUID(),append=prepareWebsiteGalleryAppend({target,document:draft.document,operationId:token});
        if(append && (await clientGalleryRecovery(env))===1) {
          const deadline=createdAt+READER_PREVIEW_TTL;
          check(galleryAppendPreviews.size<READER_PREVIEW_LIMIT,'website_review_limit','Zu viele Website-Vergleiche sind geöffnet.',429);
          galleryAppendPreviews.set(token,{sourceScope:env.sourceScope,authority,draftId,expectedRevision,expectedBindingRevision,
            target:append.target,planFingerprint:append.planFingerprint,approvalId:approval.id,speciesRevision:source.speciesRevision,createdAt,deadline});
          galleryAppend={token,expiresAt:new Date(deadline).toISOString(),imageCount:append.additions.length};
        }
        if(append && !galleryAppend)result.warnings.push('Für neue Fotos braucht der Projektdienst die Rückprüfung von Galerie-Zwischenständen.');
      }
      return {sourceScope:env.sourceScope,draftId,expectedRevision,expectedBindingRevision,...result,textBlockers,
        ...(galleryPilot?.active===true && {galleryEditorProbeAvailable:true,galleryEditorProbeFingerprint:websiteGalleryFingerprint(target)}),
        ...(galleryPilot?.selectable===true && {galleryEditorProbeSelectable:true}),
        ...(galleryReorder && {galleryReorder}),
        ...(galleryAppend && {galleryAppend}),
        ...(textUpdate && {textUpdate}),externalPublication:'not-performed'};
    }),
    websiteGalleryProbe:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','expectedRevision','expectedBindingRevision','expectedGalleryFingerprint']);
      const env=setup(client,state),request=inputFor(env,input),{draftId,expectedRevision,expectedBindingRevision}=request;
      const expected=digest(request.expectedGalleryFingerprint),authority=websiteUpdateAuthority(env);
      const context=await websiteUpdateBasis(env,request,authority);
      const path=pageAuthoringTargetPath(context.draft.document);
      const current=target=>target.nativeGallery && websiteGalleryFingerprint(target)===expected;
      check(websiteGalleryPilotState(env,context.draft)?.active===true,'website_gallery_pilot_required','Die Galerieprüfung benötigt den aktiven Squarespace-Pilot für diese Artseite.',409);
      const target=await observeWebsiteUpdate(env,context,authority);
      const changed=matched=>check(matched,'website_gallery_changed','Die redaktionelle Fassung oder Galerie stimmt nicht eindeutig mit dem Vergleich überein. Bitte erneut prüfen.',409);
      changed(current(target));
      const {url,collectionId,nativeGallery}=target;
      const observed=await cmsAdapter.probeExistingGallery({url,collectionId,nativeGallery},{pageTitle:target.browserTitle});
      changed(observed?.pageId===collectionId && observed.path===path && observed.sectionId===nativeGallery.sectionId
        && observed.items?.length===nativeGallery.items.length
        && observed.items.every((item,index)=>item.itemId===nativeGallery.items[index].itemId));
      changed(current(await observeWebsiteUpdate(env,context,authority,target)) && websiteGalleryPilotState(env,context.draft)?.active===true);
      return {sourceScope:env.sourceScope,draftId,expectedRevision,expectedBindingRevision,
        sectionId:nativeGallery.sectionId,imageCount:observed.items.length};
    }),
    websiteTextUpdateApprove:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','token','rubricIds','confirmed']);
      const env=setup(client,state),body=inputFor(env,input),authority=websiteUpdateAuthority(env),id=identifier(body.draftId);
      check(body.confirmed===true,'confirmation_required','Die ausgewählten Website-Texte müssen ausdrücklich bestätigt werden.');
      check(Array.isArray(body.rubricIds) && body.rubricIds.length>0 && body.rubricIds.length<=websiteRubricIds.size
        && body.rubricIds.every(rubricId=>websiteRubricIds.has(rubricId)) && new Set(body.rubricIds).size===body.rubricIds.length,
      'website_update_selection_invalid','Bitte gültige und eindeutig ausgewählte Fachrubriken bestätigen.');
      const token=identifier(body.token),selectedRubricIds=[...body.rubricIds].sort();
      const mutation={projectId:env.a.projectId,actorId:env.a.id,mutationId:token,
        intentHash:fingerprint({operation:'website-text-update-approve',sourceScope:env.sourceScope,draftId:id,selectedRubricIds})};
      const existing=env.repo.replay(mutation);
      if(existing) {
        await readerCurrent(env,authority);
        return websiteTextApprovalResult(env,existing);
      }
      readerActive();
      const preview=websiteUpdatePreviews.get(token);
      check(preview?.sourceScope===env.sourceScope && preview.authority===authority && preview.basis.draftId===id,
        'website_update_review_required','Bitte den aktuellen Website-Vergleich erneut öffnen.',409);
      const context=await websiteUpdateBasis(env,{draftId:id,expectedRevision:preview.basis.revision,
        expectedBindingRevision:preview.basis.bindingRevision},authority);
      const {basis,draft,approval,source}=context;
      check(approval.payload.approvalHash===preview.approvalHash,'cms_shared_approval_changed',
        'Die gemeinsame Freigabe wurde seit dem Vergleich geändert. Bitte erneut prüfen.',409);
      sameWebsiteBasis(preview.source,source);
      const target=await observeWebsiteUpdate(env,context,authority,preview.target);
      const plan=prepareExistingWebsiteTextUpdate({target,document:source.prior,editorialRubrics:source.editorialRubrics,selectedRubricIds});
      check(fingerprint(plan.target)===fingerprint(preview.target) && fingerprint(plan.eligible)===preview.eligibleHash,
        'website_update_source_changed','Die öffentliche Artseite wurde seit dem Vergleich geändert. Bitte erneut prüfen.',409);
      check(!plan.selectionBlockers.some(({code})=>code==='rubrics-share-native-block'), 'website_update_selection_invalid',
        'Wähle je Squarespace-Textblock eine Rubrik und starte danach einen neuen Vergleich für die weiteren Änderungen.',409);
      check(plan.applicable,'website_update_selection_invalid','Diese ausgewählten Texte können am aktuellen Seitenstand nicht eindeutig zugeordnet werden.',409);
      check(readerActive()<preview.deadline && websiteUpdatePreviews.get(token)===preview,
        'website_update_review_required','Der Website-Vergleich ist abgelaufen. Bitte erneut prüfen.',409);
      const payload=websiteTextApprovalPayload(env,context,plan,now());
      const saved=env.repo.recordArtifact({...mutation,draftId:id,expectedRevision:draft.revision,
        expectedBindingRevision:basis.bindingRevision,kind:'website-text-approval',payload});
      websiteUpdatePreviews.delete(token);
      return websiteTextApprovalResult(env,saved);
    }),
    websiteTextRollbackPreview:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','dispatchId','expectedRevision','expectedBindingRevision']);
      const env=setup(client,state),request=inputFor(env,input),dispatchId=identifier(request.dispatchId);
      const authority=websiteUpdateAuthority(env),context=await websiteUpdateBasis(env,request,authority);
      const {basis,approval,source}=context;
      const reversal=await currentWebsiteRollback(env,context,authority,dispatchId);
      const createdAt=readerActive(),deadline=createdAt+READER_PREVIEW_TTL,token=identifier(tokenId());
      for(const [key,preview] of websiteRollbackPreviews) {
        if(preview.sourceScope===env.sourceScope && preview.basis.draftId===basis.draftId) websiteRollbackPreviews.delete(key);
      }
      check(websiteRollbackPreviews.size<READER_PREVIEW_LIMIT && !websiteRollbackPreviews.has(token),'website_review_limit',
        'Zu viele Website-Vergleiche sind geöffnet. Bitte eine Prüfung abschließen oder den Ablauf abwarten.',429);
      websiteRollbackPreviews.set(token,{createdAt,deadline,sourceScope:env.sourceScope,authority,basis,dispatchId,
        approvalHash:approval.payload.approvalHash,speciesRevision:source.speciesRevision,planHash:reversal.plan.planFingerprint,
        original:reversal.original});
      return {sourceScope:env.sourceScope,draftId:basis.draftId,dispatchId,expectedRevision:basis.revision,
        expectedBindingRevision:basis.bindingRevision,url:reversal.plan.target.url,token,expiresAt:new Date(deadline).toISOString(),rows:reversal.changes};
    }),
    websiteTextRollbackApprove:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','dispatchId','token','confirmed']);
      const env=setup(client,state),body=inputFor(env,input),authority=websiteUpdateAuthority(env);
      check(body.confirmed===true,'confirmation_required','Bitte die geprüfte Rücknahme der Website-Texte ausdrücklich bestätigen.');
      const draftId=identifier(body.draftId),dispatchId=identifier(body.dispatchId),token=identifier(body.token);
      const mutation={projectId:env.a.projectId,actorId:env.a.id,mutationId:token,
        intentHash:fingerprint({operation:'website-text-rollback-approve',sourceScope:env.sourceScope,draftId,dispatchId})};
      const existing=env.repo.replay(mutation);
      if(existing) {
        await readerCurrent(env,authority);
        return websiteTextApprovalResult(env,existing);
      }
      readerActive();
      const preview=websiteRollbackPreviews.get(token);
      check(preview?.sourceScope===env.sourceScope && preview.authority===authority && preview.basis.draftId===draftId && preview.dispatchId===dispatchId,
        'website_update_review_required','Bitte die Rücknahmevorschau erneut öffnen.',409);
      const context=await websiteUpdateBasis(env,{draftId,expectedRevision:preview.basis.revision,
        expectedBindingRevision:preview.basis.bindingRevision},authority);
      const reversal=await currentWebsiteRollback(env,context,authority,dispatchId);
      check(context.approval.payload.approvalHash===preview.approvalHash && context.source.speciesRevision===preview.speciesRevision
        && reversal.plan.planFingerprint===preview.planHash && fingerprint(reversal.original)===fingerprint(preview.original)
        && readerActive()<preview.deadline && websiteRollbackPreviews.get(token)===preview,
      'website_update_rollback_changed','Die Artseite oder ihre Freigabe hat sich seit der Vorschau geändert. Bitte erneut prüfen.',409);
      const payload=websiteTextApprovalPayload(env,context,reversal.plan,now(),reversal.original);
      const saved=env.repo.recordArtifact({...mutation,draftId,expectedRevision:context.draft.revision,
        expectedBindingRevision:context.basis.bindingRevision,kind:'website-text-approval',payload});
      websiteRollbackPreviews.delete(token);
      return websiteTextApprovalResult(env,saved);
    }),
    // The browser never provides a text plan or an external target.
    resolveApprovedWebsiteTextUpdate,
    save:input=>usingClient((client,state)=>saved(setup(client,state,true),'saveDraft',input)),
    upgradeTemplate:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','mutationId','expectedRevision']);
      const env=setup(client,state,true),body=inputFor(env,input),id=identifier(body.draftId);
      const local=env.repo.assertCurrent(env.a.projectId,id,digest(body.expectedRevision));
      const link=env.repo.workspaceLink(env.a.projectId,id);
      if (local.document.templateId===CURRENT_PAGE_TEMPLATE_ID) return view(env,id);
      await requireTemplate(env,CURRENT_PAGE_TEMPLATE_ID);
      check(link?.binding.state==='synced' && !link.binding.frameLocalRevision
        && link.binding.baseLocalRevision===local.revision,'shared_page_unconfirmed',
        'Bitte den gespeicherten Artseitenentwurf zuerst mit dem gemeinsamen Projekt abgleichen.',409);
      return saved(env,'saveDraft',{...input,document:upgradePageTemplate(local.document)});
    }),
    confirmEmpty:input=>usingClient((client,state)=>saved(setup(client,state,true),'confirmEmpty',input)),
    refreshSpecies:input=>usingClient((client,state)=>saved(setup(client,state,true),'refreshSpecies',input)),
    approve:input=>usingClient(async(client,state)=>{const env=setup(client,state,true);check(state.permissions.canApprove===true,'forbidden','Die menschliche Endfreigabe benötigt aktuelle Veröffentlichungsberechtigung.',403);return saved(env,'approve',input);}),
    preview:input=>usingClient(async(client,state)=>{const env=setup(client,state,true),body=inputFor(env,input),result=await env.core(body.draftId).preview(env.context,body);
      return {...await view(env,body.draftId),...result};}),
    selectSquarespacePilot:input=>usingClient(async(client,state)=>{
      const env=setup(client,state),body=inputFor(env,input);
      check(env.a.online && ['admin','publisher'].includes(env.a.role) && state.status.readOnlySession===false
        && state.permissions.canApprove===true && state.editMode!==false,'forbidden','Der Pilotmodus benötigt eine aktive Projektanmeldung mit Freigaberecht.',403);
      check(typeof cmsAdapter?.selectPilot==='function','cms_adapter_unavailable','Dieser Explorer bietet keine Pilotauswahl.',409);
      const value=env.repo.assertCurrent(env.a.projectId,identifier(body.draftId),digest(body.expectedRevision));
      const pendingGallery=env.repo.websiteGalleryTransfer(env.a.projectId,value.id);
      const pendingAppend=env.repo.websiteGalleryAppendTransfer(env.a.projectId,value.id);
      cmsAdapter.selectPilot(pendingAppend && !websiteGalleryAppendTransferSettled(pendingAppend)
        ? new URL(pendingAppend.dispatch.payload.plan.target.url).pathname : pendingGallery && !websiteGalleryTransferSettled(pendingGallery)
        ? new URL(pendingGallery.dispatch.payload.plan.target.url).pathname
        : websiteTextDestination(value.document,env.repo.websiteTextTransfer(env.a.projectId,value.id)));
      return view(env,body.draftId);
    }),
    prepareCmsPlan:input=>usingClient(async(client,state)=>{
      const env=setup(client,state,true),body=inputFor(env,input);
      check(state.permissions.canApprove===true,'forbidden','Für diesen CMS-Plan fehlt die Veröffentlichungsberechtigung.',403);
      const core=env.core(body.draftId), current=await core.getDraft(env.context,body.draftId);
      if (current.draft.revision===body.expectedRevision && current.approval && current.approval.id===body.approvalId) {
        await verifySharedNewPageApproval(env,current.draft,current.approval.payload.approvalHash);
      }
      const result=await core.prepareCmsPlan(env.context,body);
      return {...await view(env,body.draftId),...result};}),
    readerPreview:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','expectedRevision','expectedBindingRevision']);
      const env=setup(client,state),body=inputFor(env,input),id=identifier(body.draftId);digest(body.expectedRevision);digest(body.expectedBindingRevision);
      const authority=readerAuthority(env),basis=readerBasis(env,id,body.expectedRevision,body.expectedBindingRevision);
      await readerCheck(env,basis,authority);
      check(readerPreviews.size<READER_PREVIEW_LIMIT,'reader_preview_limit','Es sind bereits 64 Übernahmevorschauen offen. Bitte eine abschließen oder ihren Ablauf abwarten.',429);
      const result=await client.previewPageEditorial(basis.page.objectId,basis.speciesId);
      await readerCheck(env,basis,authority);
      const source=validateEditorialSourceBindings(result?.sourceBindings);
      check(source.projectId===env.a.projectId && source.species.id===basis.speciesId && fingerprint(source.page)===fingerprint(basis.page)
        && result.readerApproved===false && result.externalPublication==='not-performed','editorial_adoption_changed',
        'Die frisch gelesene gemeinsame Seite stimmt nicht mit dieser gespeicherten Seitenfassung überein. Bitte abgleichen und erneut prüfen.',409);
      const createdAt=readerActive(),deadline=Math.min(createdAt+READER_PREVIEW_TTL,Date.parse(result.expiresAt));
      check(typeof result.token==='string' && result.token.length>0 && Number.isFinite(deadline) && deadline>createdAt,
        'reader_preview_required','Die Übernahmevorschau ist nicht mehr gültig. Bitte erneut prüfen.',409);
      const beforeEditorial=copyEditorial(result.beforeEditorial),proposedEditorial=copyEditorial(result.proposedEditorial),token=identifier(tokenId());
      check(readerPreviews.size<READER_PREVIEW_LIMIT,'reader_preview_limit','Es sind bereits 64 Übernahmevorschauen offen. Bitte eine abschließen oder ihren Ablauf abwarten.',429);
      check(!readerPreviews.has(token),'reader_preview_required','Die Übernahmevorschau konnte nicht eindeutig gebunden werden.',500);
      readerPreviews.set(token,{sourceScope:env.sourceScope,authority,basis,clientToken:result.token,createdAt,deadline});
      return {sourceScope:env.sourceScope,draftId:id,token,expiresAt:new Date(deadline).toISOString(),beforeEditorial,proposedEditorial,
        ...(result.rubricComparisons?.length && {rubricComparisons:structuredClone(result.rubricComparisons),rubricChoicesAvailable:result.rubricChoicesAvailable===true}),
        readerApproved:false,externalPublication:'not-performed'};
    }),
    draftRubricPreview:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','expectedRevision','expectedBindingRevision']);
      const env=setup(client,state),body=inputFor(env,input),draftId=identifier(body.draftId);
      const expectedRevision=digest(body.expectedRevision),expectedBindingRevision=digest(body.expectedBindingRevision);
      const authority=readerAuthority(env),basis=readerBasis(env,draftId,expectedRevision,expectedBindingRevision);
      const {record,source}=await draftRubricSource(env,basis,authority);
      const {document}=env.repo.assertCurrent(env.a.projectId,draftId,expectedRevision);
      const rows=compareDraftRubrics(document,record),createdAt=readerActive();
      for(const [key,preview] of draftRubricPreviews) {
        if(preview.sourceScope===env.sourceScope && preview.basis.draftId===draftId)draftRubricPreviews.delete(key);
      }
      const result={sourceScope:env.sourceScope,draftId,expectedRevision,expectedBindingRevision,rows};
      if(!rows.length)return result;
      const token=identifier(tokenId()),deadline=createdAt+READER_PREVIEW_TTL;
      check(draftRubricPreviews.size<READER_PREVIEW_LIMIT && !draftRubricPreviews.has(token),'reader_preview_limit',
        'Zu viele Textvergleiche sind geöffnet. Bitte schließe einen Vergleich ab.',429);
      draftRubricPreviews.set(token,{sourceScope:env.sourceScope,authority,basis,source,rowsHash:fingerprint(rows),createdAt,deadline});
      return {...result,token,expiresAt:new Date(deadline).toISOString()};
    }),
    draftRubricApply:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','token','selectedSectionIds','mutationId','confirmed']);
      const env=setup(client,state),body=inputFor(env,input),draftId=identifier(body.draftId),token=identifier(body.token);
      const mutationId=identifier(body.mutationId),authority=readerAuthority(env);
      readerActive();const preview=draftRubricPreviews.get(token);
      check(preview?.sourceScope===env.sourceScope && preview.authority===authority && preview.basis.draftId===draftId,
        'art_text_review_required','Bitte öffne einen neuen Vergleich der Arttexte für diesen Entwurf.',409);
      check(body.confirmed===true,'art_text_review_required','Bestätige die ausgewählten Rubriken ausdrücklich.',409);
      draftRubricPreviews.delete(token);
      const {basis}=preview;
      async function currentSource() {
        const current=await draftRubricSource(env,basis,authority);
        check(current.source===preview.source,'art_text_review_changed',
          'Die Arttexte wurden seit dem Vergleich geändert. Bitte vergleiche den aktuellen Stand erneut.',409);
        check(readerActive()<preview.deadline,'art_text_review_required','Der Textvergleich ist abgelaufen. Bitte starte ihn erneut.',409);
        return current.record;
      }
      const record=await currentSource(),{document}=env.repo.assertCurrent(env.a.projectId,draftId,basis.revision);
      const rows=compareDraftRubrics(document,record);
      check(fingerprint(rows)===preview.rowsHash,'art_text_review_changed','Die verglichenen Texte wurden geändert.',409);
      const edited=applyDraftRubrics(document,rows,body.selectedSectionIds);
      return saved({...env,context:{...env.context,verifyDraftRubricBasis:currentSource}},'saveDraft',
        {sourceScope:env.sourceScope,draftId,expectedRevision:basis.revision,mutationId,document:edited});
    }),
    readerAdopt:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','token','rubricChoices']);readerActive();
      const env=setup(client,state),body=inputFor(env,input),id=identifier(body.draftId),preview=readerPreviews.get(body.token);
      // A rejected or uncertain click always needs a fresh review; never retry a possibly queued adoption.
      if(preview)readerPreviews.delete(body.token);
      check(preview && preview.basis.draftId===id && preview.sourceScope===env.sourceScope,'reader_preview_required',
        'Diese Übernahmevorschau ist ungültig, verbraucht, abgelaufen oder gehört zu einer anderen Seite. Bitte erneut prüfen.',409);
      const authority=readerAuthority(env);
      check(authority===preview.authority,'workspace_changed','Die persönliche Anmeldung oder Berechtigung wurde seit der Vorschau geändert.',409);
      await readerCheck(env,preview.basis,authority);
      check(readerActive()<preview.deadline,'reader_preview_required','Die Übernahmevorschau ist abgelaufen. Bitte erneut prüfen.',409);
      const result=await client.adoptPageEditorial(preview.clientToken,body.rubricChoices);
      check(typeof result?.changeId==='string' && /^[a-f0-9-]{36}$/.test(result.changeId) && result.object?.kind==='species'
        && result.object.id===preview.basis.speciesId && result.readerApproved===false && result.externalPublication==='not-performed',
        'editorial_adoption_unconfirmed','Die Vormerkung ist nicht eindeutig bestätigt. Bitte die vorhandene Projektqueue prüfen; nicht automatisch wiederholen.',409);
      const queued={sourceScope:env.sourceScope,draftId:id,queued:true,changeId:result.changeId,speciesId:preview.basis.speciesId,
        readerApproved:false,externalPublication:'not-performed'};
      try {await readerCheck(env,preview.basis,authority);}
      catch{return {...queued,localPageChanged:true,
        message:'Die geprüfte Fassung wurde als Artentwurf vorgemerkt. Inzwischen geänderte Seiteneingaben bleiben erhalten. Bitte vor einer weiteren Übernahme die aktuelle Seite erneut prüfen.'};}
      return queued;
    }),
    refreshFromProject:input=>usingClient(async(client,state)=>{
      const env=setup(client,state),body=inputFor(env,input),id=identifier(body.draftId),old=env.repo.read(env.a.projectId,id),link=env.repo.workspaceLink(env.a.projectId,id);
      if(body.expectedCachedRevision!==undefined) {
        check(state.status.connection==='offline','workspace_changed','Die Projektverbindung hat sich geändert. Bitte den Entwurf erneut öffnen.',409);
        check(!old && !link,'local_page_changed','Eine bestehende eigene Fassung bleibt erhalten. Offline wird nur ein noch nicht persönlich geöffneter Entwurf eingelesen.',409);
        const expected=identifier(body.expectedCachedRevision),remote=await readRemote(env,id,true);
        check(remote?.object.revision===expected && remote.evidence.trusted && !remote.localPending && !remote.localConflict,
          'cached_page_changed','Der zuletzt geladene Entwurf ist nicht mehr eindeutig verfügbar. Bitte den Seitenstand neu prüfen.',409);
        return importRemote(env,id,body,{old,link,remote,cached:true});
      }
      check(env.a.online,'online_required','Die gemeinsame Fassung muss ausdrücklich online gelesen werden.',409);
      if(old)check(body.expectedRevision===old.revision && link && link.binding.baseLocalRevision===old.revision && !link.binding.frameLocalRevision
        && link.binding.state==='synced','local_page_changed','Eigene lokale oder noch nicht übertragene Texte werden durch Einlesen nicht ersetzt.',409);
      if(body.expectedBindingRevision!==undefined)check(body.expectedBindingRevision===(link?.bindingRevision??null),'workspace_conflict','Die Seitenbasis wurde inzwischen geändert.',409);
      await client.refresh();const remote=await readRemote(env,id,true);
      check(remote && !remote.localPending && !remote.localConflict,'shared_page_conflict','Der gemeinsame Entwurf ist nicht eindeutig bestätigt.',409);
      return importRemote(env,id,body,{old,link,remote});
    }),
    conflictPreview:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','expectedRevision','expectedBindingRevision']);
      const env=setup(client,state),body=inputFor(env,input),id=identifier(body.draftId);
      const {old,link,remote}=await conflictRemote(env,id,body);
      return {sourceScope:env.sourceScope,draftId:id,localRevision:old.revision,bindingRevision:link.bindingRevision,
        serverRevision:remote.object.revision,serverDataHash:fingerprint(remote.data),localDocument:old.document,
        serverDocument:importPageAuthoringAsDraft(remote.data).document,queueOpen:remote.localPending||remote.localConflict};
    }),
    conflictAdopt:input=>usingClient(async(client,state)=>{
      fields(input,['sourceScope','draftId','expectedRevision','expectedBindingRevision','serverRevision','serverDataHash','mutationId','confirmed']);
      check(input.confirmed===true,'confirmation_required','Bitte die angezeigte gemeinsame Fassung ausdrücklich bestätigen.');
      const env=setup(client,state),body=inputFor(env,input),id=identifier(body.draftId);
      const {old,link,remote}=await conflictRemote(env,id,body);
      checkReviewedConflictPage(body,remote);
      return importRemote(env,id,body,{old,link,remote,forceRevision:true});
    }),
    sync:input=>usingClient(async(client,state)=>{
      const env=setup(client,state,true),body=inputFor(env,input),id=identifier(body.draftId);
      check(env.a.online,'online_required','Der gemeinsame Abgleich benötigt eine bestätigte Verbindung.',409);
      let link=env.repo.workspaceLink(env.a.projectId,id),value=env.repo.read(env.a.projectId,id);
      check(value,'draft_not_found','Dieser persönliche Entwurf ist nicht vorhanden.',404);
      if(body.expectedRevision!==undefined)check(body.expectedRevision===value.revision,'draft_conflict','Der lokale Entwurf hat sich seit der Anzeige geändert.',409);
      if(body.expectedBindingRevision!==undefined)check(body.expectedBindingRevision===(link?.bindingRevision??null),'workspace_conflict','Die gemeinsame Ausgangsfassung wurde inzwischen geändert.',409);
      if(!link?.binding.remoteObject) {
        await client.refresh();const remote=await readRemote(env,id,true);
        if(remote) {
          const expected=link?.binding.frameHash||fingerprint(frame(env,value,link));
          check(fingerprint(remote.data)===expected,'shared_page_conflict','Die bereits vorhandene gemeinsame Fassung unterscheidet sich. Beide Fassungen bleiben erhalten.',409);
          bindRemote(env,id,link,remote,link?.binding.frameLocalRevision||value.revision,expected,null);
        } else {
          check(body.confirmedCreate===true,'create_confirmation_required','Die gemeinsame Erstellung ist nicht bestätigt. Nach dem frischen Einlesen muss eine erneute Erstellung ausdrücklich bestätigt werden.',409);
          check(state.permissions.canCreate===true,'forbidden','Die aktuelle Anmeldung erlaubt keine neue gemeinsame Seite.',403);
          await createRemote(env,id,value,link);
        }
        return view(env,id);
      }
      if(link.binding.frameLocalRevision)value=env.repo.read(env.a.projectId,id,link.binding.frameLocalRevision);
      if(link.binding.state!=='queued' && (value.revision!==link.binding.baseLocalRevision || link.binding.state!=='synced'
        || value.contentHash!==link.binding.confirmedObject?.data.contentHash))await stage(env,id,value,link.binding.approvalId);
      link=env.repo.workspaceLink(env.a.projectId,id);
      if(['conflict','local-only'].includes(link.binding.state))return view(env,id);
      const expected=link.binding.frameHash||fingerprint(link.binding.remoteObject.data),covered=link.binding.frameLocalRevision||link.binding.baseLocalRevision;
      try {
        const remote=await env.shared.synchronize(env.context,id);
        check(fingerprint(remote.data)===expected,'shared_page_conflict','Die Serverantwort gehört zu einer anderen Nachfolgefassung.',409);
        bindRemote(env,id,link,remote,covered,expected,link.binding.approvalId);
      }catch(error){update(env,id,link,{state:error?.code==='shared_page_conflict'?'conflict':link.binding.state,errorCode:errorCode(error)});}
      return view(env,id);
    }),
  });
}
