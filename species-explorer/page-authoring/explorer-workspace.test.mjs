import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fixture as authoringFixture,CLOCK } from './test-fixture.mjs';
import { fixture as projectFixture } from '../shared-project/test-fixtures.mjs';
import { createSharedProjectHttp } from '../shared-project/http.mjs';
import { createSharedProjectClient,createMemoryCredentialStore } from '../shared-project/client.mjs';
import { createExplorerPageWorkspace } from './explorer-workspace.mjs';
import { createSqlitePageAuthoringRepository } from './repository.mjs';
import { editableDocument, emptySectionHash } from './model.mjs';
import { CURRENT_PAGE_TEMPLATE_ID, LEGACY_PAGE_TEMPLATE_ID } from './templates.mjs';
import { clone,fingerprint,sha256 } from './contract.mjs';
import { pageAuthoringObjectId,encodePageAuthoringDraft,pageImagesHash } from './shared.mjs';
import { assertTestTempPath } from '../../scripts/test-temp.mjs';
import { validatePageAuthoringJournal } from '../shared-project/project-journal-backup.mjs';
import { editorialIntegrationFixture } from '../shared-project/editorial-integration-fixtures.mjs';
import { speciesPageSourceHash } from '../shared-project/species-editorial.mjs';
import { createTestPng } from '../server-test-fixtures.mjs';
import { clientImageBase } from '../shared-project/client-image-media.mjs';
import { websiteGalleryEditorScope } from './website-gallery-reorder-record.mjs';
import { websiteTextBlockIdentity } from '../website-alt-parser.mjs';

const DEVICE='device-ec2d31f7-0485-4a04-96c4-b40e233b126a';
function inspect(filename,projectId) {const db=new DatabaseSync(filename,{readOnly:true});try{return validatePageAuthoringJournal(db,{deviceId:DEVICE,projectIds:[projectId,'project-a']});}finally{db.close();}}
async function scoped(t,operation) {
  const local=authoringFixture({after(){}}),project=projectFixture(),clients=[],servers=[],workspaces=[];
  try {
    const {store,a,b}=await project.initialized(),http=createSharedProjectHttp({store});servers.push(http);
    const address=(await http.listen()).url;
    for(const metadata of local.metadata.values())metadata.projectId=a.projectId;
    let serial=0;
    async function connect({user=a,origin=address,filename=`client-${++serial}.sqlite`,workspaceOptions={}}={}) {
      const requests=[],faults=new Map(),settings={offline:false},credentials=createMemoryCredentialStore();
      const client=createSharedProjectClient({filename:path.join(project.root,filename),localStorageConfirmed:true,allowLoopbackHttp:true,credentialStore:credentials,
        fetchImpl:async(url,options)=>{requests.push({url:String(url),method:options?.method||'GET'});if(settings.offline)throw new Error('synthetic offline');
          await settings.beforeFetch?.(url,options);const response=await fetch(url,options);
          return settings.afterFetch ? settings.afterFetch(url,response) : response;}});
      clients.push(client);await client.connect({baseUrl:origin,username:user.user.username,password:project.password});
      const calls=[];
      const proxy=new Proxy(client,{get(target,key){const value=target[key];if(typeof value!=='function')return value;
        return async(...args)=>{calls.push(key);const fault=faults.get(key);if(fault?.before)await fault.before(...args);const result=await value(...args);if(fault?.after)await fault.after(result,...args);return result;};}});
      let repo=local.repository,queue=Promise.resolve();
      const withClient=fn=>{const result=queue.then(async()=>{const status=await client.status(),online=status.connection==='online',writer=['admin','publisher','contributor'].includes(status.user?.role);
        return fn(proxy,{status,permissions:{canRead:Boolean(status.user),canEdit:writer&&!status.readOnlySession,canCreate:writer&&online,
          canApprove:['admin','publisher'].includes(status.user?.role)&&online}});});queue=result.catch(()=>{});return result;};
      const make=()=>{const workspace=createExplorerPageWorkspace({withClient,repository:repo,speciesAuthority:local.authorities.speciesAuthority,
        mediaFacade:local.authorities.mediaFacade,targetAuthority:null,now:()=>CLOCK,...workspaceOptions});workspaces.push(workspace);return workspace;};
      let workspace=make();
      return {client,proxy,requests,calls,faults,settings,user,origin,withClient,get workspace(){return workspace;},
        reopen(){repo=local.open();workspace=make();},
        async create(id='page-a',parentPath='/wildlife/heimische-tierwelt',templateId='fn-compact-20261031'){const list=await workspace.list();return workspace.create({sourceScope:list.sourceScope,draftId:id,mutationId:randomUUID(),
          templateId,slug:local.species.slug,parentPath});},
        async save(view,edit){const document=editableDocument(view.draft.document);edit(document);return workspace.save({sourceScope:view.sourceScope,
          draftId:view.draft.id,mutationId:randomUUID(),expectedRevision:view.draft.revision,document});},
        async sync(view,extra={}){return workspace.sync({sourceScope:view.sourceScope,draftId:view.draft.id,...extra});}};
    }
    await operation({local,project,store,a,b,address,connect,servers});
  } finally {for(const workspace of workspaces)await workspace.close();for(const client of clients)await client.close();for(const http of servers)await http.close();local.close();
    fs.rmSync(assertTestTempPath(local.directory),{recursive:true,force:true,maxRetries:8,retryDelay:50});project.cleanup();}
}

test('actual shared create, local save, existing queue and explicit sync retain the exact core revision across reopen',t=>scoped(t,async({connect,local,a,store})=>{
  const pc=await connect();let view=await pc.create();assert.equal(view.sync.state,'synced');assert.equal(view.published,false);
  const initial=view.draft.revision;view=await pc.save(view,document=>{document.title='Eigener dauerhafter Seitentitel';});
  assert.notEqual(view.draft.revision,initial);assert.equal(view.sync.state,'queued');assert.equal((await pc.client.status()).pending,1);
  const revision=view.draft.revision;pc.reopen();view=await pc.workspace.get('page-a');assert.equal(view.draft.revision,revision);
  assert.equal(view.draft.document.title,'Eigener dauerhafter Seitentitel');view=await pc.sync(view);
  assert.equal(view.sync.state,'synced');assert.equal(view.sync.localPending,false);
  assert.equal(store.getObject(a.token,'page',pageAuthoringObjectId('page-a')).data.revision,revision);
  const backup=inspect(local.filename,a.projectId);assert.equal(backup.coverage.mediaBytesIncluded,false);assert.equal(backup.counts.personalScopes,1);
  assert.ok(backup.requiredMedia.length>=2);assert.equal(backup.coverage.legacyScopeAssigned,false);
}));

test('new drafts select the confirmed service template and older services can still create a legacy draft',t=>scoped(t,async({connect,local,store,a})=>{
  const pc=await connect();
  const info=await pc.workspace.list();
  const input={sourceScope:info.sourceScope,draftId:'current-template',mutationId:randomUUID(),slug:local.species.slug,parentPath:'/wildlife/heimische-tierwelt'};
  const current=await pc.workspace.create(input);
  assert.equal(current.sync.state,'synced');
  assert.equal(current.editable.templateId,CURRENT_PAGE_TEMPLATE_ID);
  assert.deepEqual(current.editable.sections.map(({id})=>id),
    ['general','appearance','distribution','habitat','migration','reproduction','breeding','development','food','features','observation','map']);
  assert.ok(current.editable.sections.every(section=>section.requested===false));
  assert.equal(store.getObject(a.token,'page',pageAuthoringObjectId(input.draftId)).data.document.templateId,CURRENT_PAGE_TEMPLATE_ID);

  pc.faults.set('capabilities',{after(value){delete value.speciesPageRubrics;}});
  const legacyInput={...input,draftId:'legacy-template',mutationId:randomUUID(),parentPath:'/wildlife/island'};
  const legacy=await pc.workspace.create(legacyInput);
  assert.equal(legacy.sync.state,'synced');
  assert.equal(legacy.editable.templateId,LEGACY_PAGE_TEMPLATE_ID);
  await assert.rejects(pc.workspace.upgradeTemplate(cmsDraftRequest(legacy)),{code:'page_rubrics_server_required'});
  await assert.rejects(pc.workspace.create({...input,draftId:'blocked-template',mutationId:randomUUID(),templateId:CURRENT_PAGE_TEMPLATE_ID}),
    {code:'page_rubrics_server_required'});
  assert.equal((await pc.workspace.list()).drafts.length,2);
}));

test('explicitly upgrading a compact draft preserves its content, source and deliberate empty breeding decision',t=>scoped(t,async({connect,store,a})=>{
  const pc=await connect();
  const original=await pc.create();
  const source={id:'book-source',label:'FN-Quelle',url:'https://example.org/fn-source'};
  const saved=await pc.save(original,document=>{
    document.introduction=[{type:'paragraph',text:'Erhaltener Einstieg'}];
    document.sections.find(({id})=>id==='appearance').blocks=[{type:'paragraph',text:'Vorhandener Text'}];
    document.sections.find(({id})=>id==='reproduction').sources.push(source);
  });
  const marked=await pc.workspace.confirmEmpty({...cmsDraftRequest(saved),sectionId:'reproduction',confirmed:true,reason:'Bewusst keine Brutangaben'});
  const before=await pc.sync(marked);
  const upgraded=await pc.workspace.upgradeTemplate(cmsDraftRequest(before));
  const draft=upgraded.draft.document, breeding=draft.sections.find(({id})=>id==='breeding');
  assert.equal(upgraded.sync.state,'queued');
  assert.equal(draft.templateId,CURRENT_PAGE_TEMPLATE_ID);
  assert.deepEqual(draft.introduction,before.draft.document.introduction);
  assert.deepEqual(draft.sections.find(({id})=>id==='appearance'),before.draft.document.sections.find(({id})=>id==='appearance'));
  assert.deepEqual(breeding.sources,[source]);
  assert.equal(breeding.title,'Brut');
  assert.deepEqual(draft.emptyConfirmations.breeding,{...before.draft.document.emptyConfirmations.reproduction,sectionHash:emptySectionHash(breeding)});
  assert.equal(draft.emptyConfirmations.reproduction,undefined);
  assert.equal(draft.sections.find(({id})=>id==='migration').requested,false);
  assert.equal(upgraded.draft.parentRevision,before.draft.revision);
  assert.equal(store.getObject(a.token,'page',pageAuthoringObjectId(before.draft.id)).data.document.templateId,'fn-compact-20261031');
  const synced=await pc.sync(upgraded);
  assert.equal(synced.sync.state,'synced');
  assert.equal(store.getObject(a.token,'page',pageAuthoringObjectId(before.draft.id)).data.document.templateId,CURRENT_PAGE_TEMPLATE_ID);
}));

test('an older service leaves a v2-template edit queued and makes no write before reporting the missing support',t=>scoped(t,async({connect,local,store,a})=>{
  const pc=await connect();
  const {sourceScope}=await pc.workspace.list();
  const draftId='rubric-pending', objectId=pageAuthoringObjectId(draftId);
  const original=await pc.workspace.create({sourceScope,draftId,mutationId:randomUUID(),slug:local.species.slug,parentPath:'/wildlife/island'});
  assert.equal(original.editable.templateId,CURRENT_PAGE_TEMPLATE_ID);
  const edited=await pc.save(original,document=>{
    document.sections.find(({id})=>id==='migration').blocks=[{type:'paragraph',text:'Vorgemerkter Zugtext'}];
  });
  pc.settings.afterFetch=async (url,response)=>{
    if (!String(url).endsWith('/capabilities') || response.status!==200) return response;
    const capabilities=await response.json(); delete capabilities.speciesPageRubrics;
    return Response.json(capabilities);
  };
  const start=pc.requests.length;
  await assert.rejects(pc.client.sync({kind:'page',id:objectId}),{code:'page_rubrics_server_required'});
  assert.equal((await pc.client.status()).pending,1);
  assert.ok(!pc.requests.slice(start).some(request=>request.method!=='GET'));
  assert.equal(store.getObject(a.token,'page',objectId).data.revision,original.draft.revision);
  delete pc.settings.afterFetch;
  assert.equal((await pc.sync(edited)).sync.state,'synced');
  assert.equal(store.getObject(a.token,'page',objectId).data.revision,edited.draft.revision);
}));

test('the pilot takes its address from the exact saved project draft',t=>scoped(t,async({connect})=>{
  const selections=[];
  const cmsAdapter={
    pilotStatus:path=>({active:selections.includes(path),selectable:selections.length===0}),
    selectPilot:path=>selections.push(path),
  };
  const pc=await connect({workspaceOptions:{cmsAdapter}});
  const view=await pc.create('pilot-page','/wildlife/costarica');
  const input={sourceScope:view.sourceScope,draftId:view.draft.id,expectedRevision:view.draft.revision};
  assert.deepEqual(view.cmsPilot,{active:false,selectable:true});
  await assert.rejects(pc.workspace.selectSquarespacePilot({...input,expectedRevision:'a'.repeat(64)}),{code:'draft_conflict'});
  assert.deepEqual(selections,[]);
  const selected=await pc.workspace.selectSquarespacePilot(input);
  assert.deepEqual(selections,[`/wildlife/costarica/${view.editable.slug}`]);
  assert.deepEqual(selected.cmsPilot,{active:true,selectable:false});
  assert.equal(selected.draft.revision,view.draft.revision);
  assert.equal(selected.published,false);
}));

function cmsDraftRequest(view) {
  return {sourceScope:view.sourceScope,draftId:view.draft.id,expectedRevision:view.draft.revision,mutationId:randomUUID()};
}

function createCmsTestSpecies({ store, a, local }, editorialRubrics = {}) {
  const id = local.species.slug;
  return store.createObject(a.token, { kind:'species', id, data:{type:'fn-species-record', schemaVersion:1, id,
    input:{ genus:'Testus', species:'fixture', german:'Test-Art' }, generated:null, taxonomyOverride:null, assessmentBinding:null,
    assets:{ assetName:'Test-Art', files:{}, overrides:{}, credits:null, portraitMetadata:null },
    editorial:{ websiteUrl:null, sections:[], gallery:[], generalSectionId:null, embeddedGeneralText:null }, editorialRubrics} });
}

async function approveCmsDraft(pc, { templateId, empty = [] } = {}) {
  const initial=await pc.create(undefined,undefined,templateId);
  const edited=await pc.save(initial,document=>{
    document.title='Gemeinsam geprüfte Artseite';
    document.galleryRequested=false;
    for(const section of document.sections)if(!['general','map',...empty].includes(section.id))
      section.blocks=[{type:'paragraph',text:`Geprüfter Fachtext ${section.id}`}];
  });
  const synced=await pc.sync(edited);
  const preview=await pc.workspace.preview(cmsDraftRequest(synced));
  return pc.workspace.approve({...cmsDraftRequest(synced),previewId:preview.artifact.id,reportHash:preview.report.reportHash,
    review:{texts:true,images:true,layout:true},missingAltAcknowledged:[]});
}

test('CMS planning needs the explicit shared acknowledgement of the local human approval',t=>scoped(t,async ctx=>{
  const {connect,local}=ctx;
  createCmsTestSpecies(ctx);
  const pc=await connect({workspaceOptions:{targetAuthority:local.authorities.targetAuthority}});
  const localApproval=await approveCmsDraft(pc);
  assert.equal(localApproval.sync.sharedApprovalConfirmed,false);
  const prepare=view=>pc.workspace.prepareCmsPlan({...cmsDraftRequest(view),approvalId:view.approval.id});
  await assert.rejects(prepare(localApproval),{code:'cms_shared_approval_changed'});
  assert.equal(local.targetCalls,0);

  const sharedApproval=await pc.sync(localApproval);
  assert.equal(sharedApproval.sync.sharedApprovalConfirmed,true);
  assert.equal((await prepare(sharedApproval)).artifact.kind,'cms-plan');
  assert.equal(local.targetCalls,1);
}));

for(const timing of ['before-begin','before-browser','before-write','after-write']) {
  test(`a second PC changes the approved shared CMS source (${timing})`,t=>scoped(t,async ctx=>{
    const {connect,local,store,a,b}=ctx;
    createCmsTestSpecies(ctx);
    let adapterCalls=0,firstWrite=0,laterWrite=0;
    const cmsAdapter={pageAuthoringAvailable:true,async createUnpublishedPage(_plan,callbacks){
      adapterCalls++;
      if(timing==='before-write')await changeOnSecondPc();
      await callbacks.beforeWrite();
      firstWrite++;
      if(timing==='after-write')await changeOnSecondPc();
      try { await callbacks.assertCurrent(); }
      catch { throw new Error('The CMS adapter stopped its current write.'); }
      laterWrite++;
      throw new Error('The fixture must stop at the shared approval check.');
    }};
    const one=await connect({workspaceOptions:{cmsAdapter,targetAuthority:local.authorities.targetAuthority}});
    const approved=await one.sync(await approveCmsDraft(one));
    assert.equal(approved.sync.sharedApprovalConfirmed,true);
    const plan=(await one.workspace.prepareCmsPlan({...cmsDraftRequest(approved),approvalId:approved.approval.id})).artifact;
    const two=await connect({user:b});
    await two.client.refresh();
    const list=await two.workspace.list();
    const prior=await two.workspace.refreshFromProject({sourceScope:list.sourceScope,draftId:approved.draft.id,mutationId:randomUUID()});

    async function changeOnSecondPc() {
      const changed=await two.save(prior,document=>{document.title='Neuere Fassung am zweiten PC';});
      assert.equal((await two.sync(changed)).sync.state,'synced');
      const current=store.getObject(a.token,'page',pageAuthoringObjectId(approved.draft.id));
      assert.notEqual(current.data.contentHash,approved.draft.contentHash);
      assert.equal(current.data.approval,null);
    }

    const begin=()=>one.workspace.beginCmsAttempt({...cmsDraftRequest(approved),planId:plan.id});
    if(timing==='before-begin') {
      await changeOnSecondPc();
      await assert.rejects(begin(),{code:'cms_shared_approval_changed'});
      assert.equal((await one.workspace.get(approved.draft.id)).cms,null);
    } else {
      const attempt=(await begin()).result.attempt;
      if(timing==='before-browser')await changeOnSecondPc();
      const write=one.workspace.createUnpublishedPage({sourceScope:approved.sourceScope,draftId:approved.draft.id,
        attemptId:attempt.id,expectedStateRevision:attempt.stateRevision});
      if(timing==='after-write') {
        const outcome=await write;
        assert.equal(outcome.cms.status,'uncertain');
        assert.equal(outcome.cms.receipt.readback,null);
        assert.match(outcome.cms.receipt.reason,/Die gemeinsame Freigabe änderte sich/);
        assert.equal(outcome.published,false);
      } else {
        await assert.rejects(write,{code:'cms_shared_approval_changed'});
        const current=(await one.workspace.get(approved.draft.id)).cms;
        assert.equal(current.status,'prepared');
        assert.equal(current.stateRevision,attempt.stateRevision);
      }
    }
    assert.equal(adapterCalls,Number(timing==='before-write'||timing==='after-write'));
    assert.equal(firstWrite,Number(timing==='after-write'));
    assert.equal(laterWrite,0);
  }));
}

test('new Squarespace drafts check shared rubric status before planning and immediately before the first editor write',t=>scoped(t,async ctx=>{
  const {connect,local,store,b}=ctx;
  let source=createCmsTestSpecies(ctx, { appearance:{ state:'in-preparation', text:'Private Notiz' },
    migration:{ state:'missing', text:'' } });
  function setAppearance(state) {
    const data=clone(source.data);
    data.editorialRubrics.appearance={ state, text:'Redaktioneller Text' };
    source=store.submitChange(b.token,{ kind:'species', id:source.id, baseRevision:source.revision, changeId:randomUUID(), data }).object;
  }
  let adapterCalls=0, writes=0;
  const cmsAdapter={ pageAuthoringAvailable:true, async createUnpublishedPage(_plan, callbacks) {
    adapterCalls++;
    setAppearance('not-relevant');
    try { await callbacks.beforeWrite(); } catch { throw new Error('Editor did not get write permission.'); }
    writes++;
  } };
  const pc=await connect({workspaceOptions:{cmsAdapter,targetAuthority:local.authorities.targetAuthority}});
  const draft=await pc.sync(await approveCmsDraft(pc,{templateId:CURRENT_PAGE_TEMPLATE_ID,empty:['migration']}));
  const prepare=()=>pc.workspace.prepareCmsPlan({...cmsDraftRequest(draft),approvalId:draft.approval.id});
  await assert.rejects(prepare(),{code:'cms_species_rubrics_inactive',message:/„Aussehen“/});
  assert.equal(local.targetCalls,0);
  assert.equal((await pc.workspace.get(draft.draft.id)).draft.revision,draft.draft.revision);
  setAppearance('active');
  const plan=(await prepare()).artifact;
  assert.ok(plan.payload.structure.slots.some(slot=>slot.sectionId==='appearance'));
  assert.ok(!plan.payload.structure.slots.some(slot=>slot.sectionId==='migration'));
  const attempt=(await pc.workspace.beginCmsAttempt({...cmsDraftRequest(draft),planId:plan.id})).result.attempt;
  await assert.rejects(pc.workspace.createUnpublishedPage({sourceScope:draft.sourceScope,draftId:draft.draft.id,
    attemptId:attempt.id,expectedStateRevision:attempt.stateRevision}),{code:'cms_species_rubrics_inactive',message:/„Aussehen“/});
  assert.equal(adapterCalls,1);
  assert.equal(writes,0);
  const retained=await pc.workspace.get(draft.draft.id);
  assert.equal(retained.cms.status,'prepared');
  assert.equal(retained.draft.revision,draft.draft.revision);
  assert.equal(retained.draft.document.sections.find(({id})=>id==='appearance').blocks[0].text,'Geprüfter Fachtext appearance');
}));

test('shared art text comparison writes only the selected sections, and a source race at save leaves the draft unchanged',t=>scoped(t,async ctx=>{
  const {connect,store,b,a}=ctx;
  const paragraph=text=>({type:'paragraph',text});
  let source=createCmsTestSpecies(ctx,{appearance:{state:'active',text:'Neuer Arttext'},
    migration:{state:'in-preparation',text:'Interne Notiz'},food:{state:'active',text:'Neuer Nahrungstext'}});
  function changeAppearance(text) {
    const data=clone(source.data);
    data.editorialRubrics.appearance={state:'active',text};
    source=store.submitChange(b.token,{kind:'species',id:source.id,baseRevision:source.revision,changeId:randomUUID(),data}).object;
  }
  const pc=await connect();
  const initial=await pc.create('rubric-sync','/wildlife/afrika',CURRENT_PAGE_TEMPLATE_ID);
  const saved=await pc.sync(await pc.save(initial,document=>{
    document.title='Eigenständiger Seitentitel';
    document.introduction=[paragraph('Eigenständiger Einstieg')];
    document.images=[{id:'first',assetId:'photo-a',alt:'Testfoto',caption:'Bildtext',decorative:false}];
    const appearance=document.sections.find(item=>item.id==='appearance');
    appearance.blocks=[paragraph('Alter Seitentext')];
    document.sections.find(item=>item.id==='food').blocks=[paragraph('Eigener Nahrungstext')];
    document.sections.find(item=>item.id==='migration').blocks=[paragraph('Alter öffentlicher Zugtext')];
  }));
  const request={sourceScope:saved.sourceScope,draftId:saved.draft.id,expectedRevision:saved.draft.revision,
    expectedBindingRevision:saved.sync.bindingRevision};
  const apply=(token, selectedSectionIds)=>pc.workspace.draftRubricApply({sourceScope:saved.sourceScope,draftId:saved.draft.id,
    token,selectedSectionIds,mutationId:randomUUID(),confirmed:true});
  const first=await pc.workspace.draftRubricPreview(request);
  assert.deepEqual(first.rows.map(({id,change})=>[id,change]),[['appearance','replace'],['migration','omit'],['food','replace']]);
  assert.doesNotMatch(JSON.stringify(first), /Interne Notiz/);
  let refreshed=0;
  pc.faults.set('refresh',{before(){if(++refreshed===2)changeAppearance('Bearbeitung am zweiten PC');}});
  await assert.rejects(apply(first.token,['appearance']),{code:'art_text_review_changed'});
  pc.faults.delete('refresh');
  assert.equal(refreshed,2);
  assert.equal((await pc.workspace.get(saved.draft.id)).draft.revision,saved.draft.revision);
  await assert.rejects(apply(first.token,['appearance']),{code:'art_text_review_required'});

  const latest=await pc.workspace.draftRubricPreview(request);
  const queued=await apply(latest.token,['appearance','migration']);
  assert.equal(queued.sync.state,'queued');
  assert.equal(queued.draft.parentRevision,saved.draft.revision);
  assert.equal(queued.published,false);
  const {document}=queued.draft;
  assert.deepEqual(document.sections.find(item=>item.id==='appearance').blocks,[paragraph('Bearbeitung am zweiten PC')]);
  assert.deepEqual(document.sections.find(item=>item.id==='migration').blocks,[]);
  assert.deepEqual(document.sections.find(item=>item.id==='food').blocks,[paragraph('Eigener Nahrungstext')]);
  assert.deepEqual(document.introduction,saved.draft.document.introduction);
  assert.deepEqual(document.images,saved.draft.document.images);
  assert.equal(document.title,saved.draft.document.title);
  const pageId=pageAuthoringObjectId(saved.draft.id);
  assert.equal(store.getObject(a.token,'page',pageId).data.revision,saved.draft.revision);
  assert.equal((await pc.sync(queued)).sync.state,'synced');
  assert.equal(store.getObject(a.token,'page',pageId).data.revision,queued.draft.revision);
  assert.equal(store.getObject(a.token,'species',source.id).data.editorialRubrics.migration.text,'Interne Notiz');
}));

test('a lost create acknowledgement is read back after reopen and never automatically creates a second page',t=>scoped(t,async({connect,a,store})=>{
  const pc=await connect();let lost=true;pc.faults.set('createObject',{after(){if(lost){lost=false;throw new Error('lost create response');}}});
  let view=await pc.create();assert.equal(view.sync.state,'uncertain');assert.equal(view.localSaved,true);
  const localRevision=view.draft.revision;pc.reopen();view=await pc.workspace.get('page-a');assert.equal(view.draft.revision,localRevision);
  view=await pc.sync(view);assert.equal(view.sync.state,'synced');assert.equal(pc.calls.filter(value=>value==='createObject').length,1);
  assert.equal(store.getObject(a.token,'page',pageAuthoringObjectId('page-a')).data.document.title,view.draft.document.title);
}));

test('queue failure preserves the local version; a committed but lost queue acknowledgement resumes without a duplicate enqueue',t=>scoped(t,async({connect})=>{
  const pc=await connect();let view=await pc.create(),fail=true;
  pc.faults.set('editExistingObject',{after(){if(fail){fail=false;throw new Error('lost queue acknowledgement');}}});
  view=await pc.save(view,document=>{document.title='Trotz Quittungsverlust lokal erhalten';});
  assert.equal(view.sync.state,'local-only');assert.equal(view.localSaved,true);assert.equal((await pc.client.status()).pending,1);
  const revision=view.draft.revision;pc.reopen();view=await pc.workspace.get('page-a');assert.equal(view.draft.revision,revision);
  view=await pc.sync(view);assert.equal(view.sync.state,'synced');assert.equal(pc.calls.filter(value=>value==='editExistingObject').length,1);
}));

test('a lost server sync acknowledgement does not duplicate a server change after a later explicit retry',t=>scoped(t,async({connect,store,a})=>{
  const pc=await connect();let view=await pc.create();view=await pc.save(view,document=>{document.title='Einmaliger Serverauftrag';});
  let lost=true;pc.faults.set('sync',{after(){if(lost){lost=false;throw new Error('lost server sync response');}}});
  view=await pc.sync(view);assert.ok(view.sync.errorCode);const server=store.getObject(a.token,'page',pageAuthoringObjectId('page-a'));
  pc.reopen();view=await pc.workspace.get('page-a');view=await pc.sync(view);assert.equal(view.sync.state,'synced');
  assert.equal(store.getObject(a.token,'page',pageAuthoringObjectId('page-a')).revision,server.revision);
  assert.equal(pc.requests.filter(request=>request.method==='POST'&&new URL(request.url).pathname.endsWith('/changes')).length,1);
}));

test('a newer independent local successor after the server ACK remains untransferred instead of becoming part of the older acknowledgement',t=>scoped(t,async({connect,local,a})=>{
  const pc=await connect();let view=await pc.create();view=await pc.save(view,document=>{document.title='Übertragene Fassung';});
  let successor;
  pc.faults.set('sync',{after(){const repo=local.open().scoped({origin:pc.origin,actorId:a.user.id}),prior=repo.read(a.projectId,'page-a'),document=clone(prior.document);
    document.title='Neuere unabhängige lokale Fassung';successor=repo.commit({projectId:a.projectId,actorId:a.user.id,id:prior.id,expectedRevision:prior.revision,
      mutationId:randomUUID(),intentHash:fingerprint('independent successor'),document}).draft;}});
  view=await pc.sync(view);assert.equal(view.draft.revision,successor.revision);assert.equal(view.draft.document.title,'Neuere unabhängige lokale Fassung');
  assert.equal(view.sync.state,'local-only');assert.equal(view.sync.localPending,true);assert.equal((await pc.client.status()).pending,0);
  assert.equal(view.sync.hasNewerLocalChanges,true);assert.notEqual(view.sync.coveredLocalRevision,view.draft.revision);
}));

test('two real PCs import a shared draft without importing foreign active approval or CMS status and never automatically post the import',t=>scoped(t,async({connect,b,local})=>{
  const one=await connect();let view=await one.create();view=await one.save(view,document=>{document.title='Gemeinsamer Entwurf für zweiten PC';document.galleryRequested=false;
    for(const section of document.sections)if(section.kind!=='general-module' && section.kind!=='map-module' && !['general','map'].includes(section.id))
      section.blocks=[{type:'paragraph',text:`Menschlich gelieferter Abschnitt ${section.id}`}];});view=await one.sync(view);
  const preview=await one.workspace.preview({sourceScope:view.sourceScope,draftId:'page-a',mutationId:randomUUID(),expectedRevision:view.draft.revision});
  view=await one.workspace.approve({sourceScope:view.sourceScope,draftId:'page-a',mutationId:randomUUID(),expectedRevision:view.draft.revision,
    previewId:preview.artifact.id,reportHash:preview.report.reportHash,review:{texts:true,images:true,layout:true},missingAltAcknowledged:[]});
  const reviewed=(await one.client.getObject('page',pageAuthoringObjectId('page-a'))).data.approval.approvalHash;
  const beforeUnchangedSave=one.calls.filter(name=>name==='editExistingObject').length;
  view=await one.save(view,()=>{});assert.equal(view.result.unchanged,true);
  assert.equal((await one.client.getObject('page',pageAuthoringObjectId('page-a'))).data.approval.approvalHash,reviewed);
  assert.equal(one.calls.filter(name=>name==='editExistingObject').length,beforeUnchangedSave);
  view=await one.sync(view);assert.equal(view.externalEvidence.trusted,true);assert.equal(view.externalEvidence.approvals.length,1);
  const two=await connect({user:b});await two.client.refresh();const before=two.calls.filter(name=>['createObject','editExistingObject','sync'].includes(name)).length;
  const list=await two.workspace.list();assert.equal(list.drafts.length,0);assert.equal(list.remoteDrafts.length,1);
  let imported=await two.workspace.refreshFromProject({sourceScope:list.sourceScope,draftId:'page-a',mutationId:randomUUID()});
  assert.equal(imported.draft.document.title,'Gemeinsamer Entwurf für zweiten PC');assert.equal(imported.approval,null);assert.equal(imported.cms,null);
  assert.equal(imported.externalEvidence.approvals.length,1);assert.equal(imported.remote.data.approval.approvalHash,view.remote.data.approval.approvalHash);
  assert.equal(two.calls.filter(name=>['createObject','editExistingObject','sync'].includes(name)).length,before);
  imported=await two.save(imported,document=>{document.title='Eigene offene zweite Fassung';});
  await assert.rejects(two.workspace.refreshFromProject({sourceScope:imported.sourceScope,draftId:'page-a',mutationId:randomUUID(),expectedRevision:imported.draft.revision}),
    error=>error.code==='local_page_changed');
  assert.equal((await two.workspace.get('page-a')).draft.document.title,'Eigene offene zweite Fassung');
  assert.equal(inspect(local.filename,b.projectId).counts.personalScopes,2);
}));

test('person and Origin scopes cannot read or overwrite another local untransferred head with identical project and draft IDs',t=>scoped(t,async({connect,a,b,local,store,servers})=>{
  const one=await connect();let view=await one.create();one.faults.set('editExistingObject',{before(){throw new Error('queue unavailable');}});
  view=await one.save(view,document=>{document.title='Nur Person A lokal vorhanden';});assert.equal(view.sync.state,'local-only');
  const second=await connect({user:b});assert.equal((await second.workspace.list()).drafts.length,0);
  assert.equal((await second.workspace.get('page-a')).draft,null);
  const http=createSharedProjectHttp({store});servers.push(http);const otherAddress=(await http.listen()).url;
  const otherOrigin=await connect({user:a,origin:otherAddress});assert.equal((await otherOrigin.workspace.list()).drafts.length,0);
  assert.equal((await otherOrigin.workspace.get('page-a')).draft,null);
  assert.equal((await one.workspace.get('page-a')).draft.document.title,'Nur Person A lokal vorhanden');
  const summary=inspect(local.filename,a.projectId);assert.equal(summary.counts.personalScopes,3);assert.equal(summary.coverage.personalScopesIncluded,true);
}));

test('offline edits preserve already server-confirmed images without local bytes while new missing bytes cannot enter a local save',t=>scoped(t,async({connect,local})=>{
  const pc=await connect();let view=await pc.create();view=await pc.save(view,document=>{document.images=[{id:'photo-one',assetId:'photo-a',alt:'Vorhandene Aufnahme',caption:'Erste Beschriftung',decorative:false}];});view=await pc.sync(view);
  local.bytes.delete('photo-a');local.metadata.delete('photo-a');pc.settings.offline=true;await assert.rejects(pc.client.refresh());
  view=await pc.save(view,document=>{document.images[0].caption='Offline bewusst geänderte Beschriftung';});
  assert.equal(view.draft.document.images[0].caption,'Offline bewusst geänderte Beschriftung');assert.equal(view.sync.state,'queued');
  local.bytes.delete('photo-b');const revision=view.draft.revision;
  await assert.rejects(pc.save(view,document=>{document.images.push({id:'new-photo',assetId:'photo-b',alt:'Neue Aufnahme',caption:'',decorative:false});}),
    error=>error.code==='local_media_required');
  assert.equal((await pc.workspace.get('page-a')).draft.revision,revision);
}));

test('a cached existing page can be opened and edited offline before its first personal import, with conflicts preserved',t=>scoped(t,async({connect,b,store})=>{
  const one=await connect();let original=await one.create();
  const two=await connect({user:b,workspaceOptions:{speciesAuthority:{snapshot(){throw new Error('Offline import must not refresh the species source');}}}});
  two.settings.offline=true;await assert.rejects(two.client.refresh());
  const cached=await two.workspace.get('page-a'),requestsBefore=two.requests.length;
  assert.equal(cached.draft,null);assert.equal(cached.connection,'offline');
  const input={sourceScope:cached.sourceScope,draftId:'page-a',mutationId:randomUUID(),expectedBindingRevision:null,
    expectedCachedRevision:cached.remoteOnly.object.revision};
  await assert.rejects(two.workspace.refreshFromProject({...input,expectedCachedRevision:randomUUID()}),{code:'cached_page_changed'});
  let local=await two.workspace.refreshFromProject(input);
  assert.equal(local.connection,'offline');assert.equal(local.draft.document.title,original.draft.document.title);
  assert.equal(local.approval,null);assert.equal(local.cms,null);assert.equal(local.sync.localPending,false);
  local=await two.save(local,document=>{document.title='Zuerst offline bearbeitet';});
  assert.equal(local.sync.state,'queued');assert.equal(two.requests.length,requestsBefore);
  await assert.rejects(two.workspace.refreshFromProject({...input,mutationId:randomUUID(),expectedRevision:local.draft.revision}),{code:'local_page_changed'});
  original=await one.save(original,document=>{document.title='Inzwischen online bearbeitet';});await one.sync(original);
  two.settings.offline=false;await two.client.refresh();local=await two.sync(local);
  assert.equal(local.sync.state,'conflict');assert.equal(local.draft.document.title,'Zuerst offline bearbeitet');
  assert.equal(store.getObject(b.token,'page',pageAuthoringObjectId('page-a')).data.title,'Inzwischen online bearbeitet');
}));

test('a real foreign server edit conflicts with the existing offline queue without replacing either local working document',t=>scoped(t,async({connect,b,store})=>{
  const one=await connect();let first=await one.create();
  const two=await connect({user:b}),list=await two.workspace.list();
  let second=await two.workspace.refreshFromProject({sourceScope:list.sourceScope,draftId:'page-a',mutationId:randomUUID()});
  one.settings.offline=true;await assert.rejects(one.client.refresh());
  first=await one.save(first,document=>{document.title='Eigener Offlineentwurf auf PC1';});
  second=await two.save(second,document=>{document.title='Andere gemeinsame Fassung von PC2';});second=await two.sync(second);
  one.settings.offline=false;await one.client.refresh();first=await one.sync(first);
  assert.equal(first.sync.state,'conflict');assert.equal(first.draft.document.title,'Eigener Offlineentwurf auf PC1');
  assert.equal(store.getObject(b.token,'page',pageAuthoringObjectId('page-a')).data.document.title,'Andere gemeinsame Fassung von PC2');
  assert.equal((await two.workspace.get('page-a')).draft.document.title,'Andere gemeinsame Fassung von PC2');
  await assert.rejects(one.workspace.refreshFromProject({sourceScope:first.sourceScope,draftId:'page-a',mutationId:randomUUID(),expectedRevision:first.draft.revision}),
    error=>error.code==='local_page_changed');
}));

test('two profiles edit distinct pages while one is offline and synchronize only their own page versions',t=>scoped(t,async({connect,a,b,store})=>{
  const one=await connect(),two=await connect({user:b});
  let first=await one.create('page-a'),second=await two.create('page-b','/wildlife/costa-rica');
  one.settings.offline=true;await assert.rejects(one.client.refresh());
  [first,second]=await Promise.all([one.save(first,document=>{document.title='PC 1 offline an Seite A';}),
    two.save(second,document=>{document.title='PC 2 parallel an Seite B';})]);
  second=await two.sync(second);assert.equal(second.sync.state,'synced');
  assert.notEqual(store.getObject(b.token,'page',pageAuthoringObjectId('page-a')).data.title,first.draft.document.title);
  one.settings.offline=false;await one.client.refresh();first=await one.sync(first);
  assert.equal(first.sync.state,'synced');
  assert.equal(store.getObject(a.token,'page',pageAuthoringObjectId('page-a')).data.title,'PC 1 offline an Seite A');
  assert.equal(store.getObject(a.token,'page',pageAuthoringObjectId('page-b')).data.title,'PC 2 parallel an Seite B');
  assert.deepEqual(await one.client.listConflicts(),[]);assert.deepEqual(await two.client.listConflicts(),[]);
}));

async function submitPagesTogether(clients, queued) {
  const submissions = [];
  let release, timeout, overlapped = false;
  const bothSubmitted = new Promise(resolve => { release = resolve; });
  for (const [index, pc] of clients.entries()) {
    pc.settings.beforeFetch = async (url, options) => {
      if (options?.method !== 'POST' || !new URL(url).pathname.endsWith('/changes')) return;
      submissions.push({ account: index, change: JSON.parse(options.body) });
      if (submissions.length === 1) timeout = setTimeout(() => { timeout = null; release(); }, 4000);
      else if (submissions.length === 2 && timeout) {
        overlapped = true;
        clearTimeout(timeout);
        release();
      }
      await bothSubmitted;
    };
  }
  let results;
  try { results = await Promise.all(clients.map((pc, index) => pc.sync(queued[index]))); }
  finally {
    clearTimeout(timeout);
    release();
    for (const pc of clients) delete pc.settings.beforeFetch;
  }
  assert.deepEqual(submissions.map(item => item.account).sort(), [0, 1]);
  assert.equal(overlapped, true, 'both HTTP requests must be ready before either is sent');
  return { submissions, results };
}

test('simultaneous online submissions from two accounts on the same shared revision preserve the losing draft', t => scoped(t, async ({ connect, a, b, store }) => {
  const one = await connect(), two = await connect({ user: b });
  const first = await one.create();
  const list = await two.workspace.list();
  const second = await two.workspace.refreshFromProject({ sourceScope: list.sourceScope, draftId: 'page-a', mutationId: randomUUID() });
  const objectId = pageAuthoringObjectId('page-a');
  const initial = store.getObject(a.token, 'page', objectId);
  const queued = await Promise.all([one.save(first, document => { document.title = 'Artseite aus Konto 1'; }),
    two.save(second, document => { document.title = 'Artseite aus Konto 2'; })]);
  assert.deepEqual(queued.map(view => view.sync.state), ['queued', 'queued']);
  const { submissions, results } = await submitPagesTogether([one, two], queued);
  assert.ok(submissions.every(item => item.change.baseRevision === initial.revision && item.change.id === objectId));
  assert.deepEqual(results.map(view => view.sync.state).sort(), ['conflict', 'synced']);
  const conflictIndex = results.findIndex(view => view.sync.state === 'conflict');
  const local = results[conflictIndex], winner = results[1 - conflictIndex];
  const losingPc = [one, two][conflictIndex];
  const committed = store.getObject(a.token, 'page', objectId);
  assert.equal(committed.data.revision, winner.draft.revision);
  assert.equal(local.draft.revision, queued[conflictIndex].draft.revision);
  assert.notEqual(local.draft.document.title, committed.data.document.title);
  losingPc.reopen();
  const preserved = await losingPc.workspace.get('page-a');
  assert.equal(preserved.draft.revision, local.draft.revision);
  const comparison = await losingPc.workspace.conflictPreview({ sourceScope: preserved.sourceScope,
    draftId: preserved.draft.id, expectedRevision: preserved.draft.revision, expectedBindingRevision: preserved.sync.bindingRevision });
  assert.equal(comparison.localDocument.title, local.draft.document.title);
  assert.equal(comparison.serverDocument.title, committed.data.document.title);
}));

test('simultaneous online submissions on distinct pages commit both drafts independently', t => scoped(t, async ({ connect, a, b, store }) => {
  const one = await connect(), two = await connect({ user: b });
  const first = await one.create('page-a'), second = await two.create('page-b', '/wildlife/costa-rica');
  const queued = await Promise.all([one.save(first, document => { document.title = 'Bearbeitete Seite A'; }),
    two.save(second, document => { document.title = 'Bearbeitete Seite B'; })]);
  const { submissions, results } = await submitPagesTogether([one, two], queued);
  assert.deepEqual(results.map(view => view.sync.state), ['synced', 'synced']);
  for (const { account, change } of submissions) {
    const expected = queued[account].draft;
    assert.equal(change.id, pageAuthoringObjectId(expected.id));
    const committed = store.getObject(a.token, 'page', change.id);
    assert.equal(committed.data.revision, expected.revision);
    assert.equal(committed.data.document.title, expected.document.title);
  }
  assert.deepEqual(await one.client.listConflicts(), []);
  assert.deepEqual(await two.client.listConflicts(), []);
}));

test('a decided page conflict can adopt the reviewed common version as a fresh local revision and preserve the offline draft',t=>scoped(t,async({connect,a,b,local,store})=>{
  const one=await connect();let first=await one.create();
  const two=await connect({user:b}),list=await two.workspace.list();
  let second=await two.workspace.refreshFromProject({sourceScope:list.sourceScope,draftId:'page-a',mutationId:randomUUID()});
  one.settings.offline=true;await assert.rejects(one.client.refresh());
  first=await one.save(first,document=>{document.title='Erhaltener lokaler Offlineentwurf';});
  second=await two.save(second,document=>{document.title='Gemeinsame Fassung nach Konflikt';});second=await two.sync(second);
  one.settings.offline=false;await one.client.refresh();first=await one.sync(first);
  const base={sourceScope:first.sourceScope,draftId:first.draft.id,expectedRevision:first.draft.revision,expectedBindingRevision:first.sync.bindingRevision};
  let comparison=await one.workspace.conflictPreview(base);
  const adopt=(review,confirmed=true)=>one.workspace.conflictAdopt({...base,serverRevision:review.serverRevision,serverDataHash:review.serverDataHash,
    mutationId:randomUUID(),confirmed});
  assert.equal(comparison.localDocument.title,'Erhaltener lokaler Offlineentwurf');
  assert.equal(comparison.serverDocument.title,'Gemeinsame Fassung nach Konflikt');assert.equal(comparison.queueOpen,true);
  await assert.rejects(adopt(comparison),{code:'shared_page_conflict'});
  const [conflict]=await one.client.listConflicts();
  await one.client.resolveConflict(conflict.id,{strategy:'current',expectedRevision:comparison.serverRevision});
  await assert.rejects(one.workspace.refreshFromProject({sourceScope:first.sourceScope,draftId:'page-a',mutationId:randomUUID(),expectedRevision:first.draft.revision}),
    {code:'local_page_changed'});
  comparison=await one.workspace.conflictPreview(base);assert.equal(comparison.queueOpen,false);
  await assert.rejects(adopt(comparison,false),{code:'confirmation_required'});
  second=await two.save(second,document=>{document.title='Nochmals aktualisierte gemeinsame Fassung';});second=await two.sync(second);
  await assert.rejects(adopt(comparison),{code:'workspace_conflict'});
  assert.equal((await one.workspace.get('page-a')).draft.revision,first.draft.revision);
  comparison=await one.workspace.conflictPreview(base);
  const snapshot=local.authorities.speciesAuthority.snapshot;
  let changedDuringSpeciesRead=false;
  local.authorities.speciesAuthority.snapshot=async(context,slug)=>{
    if(!changedDuringSpeciesRead && context.actor.id===a.user.id){
      changedDuringSpeciesRead=true;
      second=await two.save(second,document=>{document.title='Während der Artprüfung neu gespeicherte Fassung';});
      second=await two.sync(second);
    }
    return snapshot(context,slug);
  };
  await assert.rejects(adopt(comparison),{code:'workspace_conflict'});
  assert.equal(changedDuringSpeciesRead,true);
  const preserved=await one.workspace.get('page-a');
  assert.equal(preserved.draft.revision,first.draft.revision);
  assert.equal(preserved.sync.bindingRevision,first.sync.bindingRevision);
  comparison=await one.workspace.conflictPreview(base);
  const before=store.getObject(a.token,'page',pageAuthoringObjectId('page-a')), adopted=await adopt(comparison);
  assert.equal(adopted.draft.document.title,'Während der Artprüfung neu gespeicherte Fassung');
  assert.equal(adopted.draft.parentRevision,first.draft.revision);assert.equal(adopted.approval,null);assert.equal(adopted.published,false);
  assert.equal(adopted.sync.state,'synced');assert.deepEqual(store.getObject(a.token,'page',pageAuthoringObjectId('page-a')),before);
  const retained=local.open().scoped({origin:one.origin,actorId:a.user.id}).read(a.projectId,'page-a',first.draft.revision);
  assert.equal(retained.document.title,'Erhaltener lokaler Offlineentwurf');
}));

test('a concurrent baseline change rolls back imported document and mutation together instead of leaving an unbound foreign head',t=>scoped(t,async({connect,b,local,a})=>{
  const one=await connect();const first=await one.create();const two=await connect({user:b}),list=await two.workspace.list();
  let other=await two.workspace.refreshFromProject({sourceScope:list.sourceScope,draftId:'page-a',mutationId:randomUUID()});
  other=await two.save(other,document=>{document.title='Neue zu importierende gemeinsame Fassung';});await two.sync(other);
  const original=local.authorities.speciesAuthority.snapshot;let changed=false;
  local.authorities.speciesAuthority.snapshot=async(context,slug)=>{
    if(!changed && context.actor.id===a.user.id){changed=true;const repo=local.open().scoped({origin:one.origin,actorId:a.user.id}),link=repo.workspaceLink(a.projectId,'page-a');
      repo.putWorkspaceLink({projectId:a.projectId,draftId:'page-a',expectedBindingRevision:link.bindingRevision,binding:{...link.binding,errorCode:'concurrent_baseline_update'}});}
    return original(context,slug);
  };
  await assert.rejects(one.workspace.refreshFromProject({sourceScope:first.sourceScope,draftId:'page-a',mutationId:randomUUID(),expectedRevision:first.draft.revision}),
    error=>error.code==='workspace_conflict');
  const preserved=await one.workspace.get('page-a');assert.equal(preserved.draft.revision,first.draft.revision);
  assert.equal(preserved.draft.document.title,first.draft.document.title);assert.equal(preserved.sync.errorCode,'concurrent_baseline_update');
}));

test('definitively missing shared creation needs a fresh explicit confirmedCreate and never follows a lost request automatically',t=>scoped(t,async({connect})=>{
  const pc=await connect();pc.faults.set('createObject',{before(){throw new Error('request never reached server');}});
  let view=await pc.create();assert.equal(view.sync.state,'uncertain');
  await assert.rejects(pc.sync(view),error=>error.code==='create_confirmation_required');
  assert.equal(pc.calls.filter(name=>name==='createObject').length,1);
  pc.faults.delete('createObject');view=await pc.sync(view,{confirmedCreate:true});assert.equal(view.sync.state,'synced');
  assert.equal(pc.calls.filter(name=>name==='createObject').length,2);
}));

test('replaying an old save acknowledgement never queues its older revision over a newer local successor',t=>scoped(t,async({connect})=>{
  const pc=await connect();let view=await pc.create();const document=editableDocument(view.draft.document);document.title='Erste gespeicherte Fassung';
  const input={sourceScope:view.sourceScope,draftId:'page-a',mutationId:randomUUID(),expectedRevision:view.draft.revision,document};
  view=await pc.workspace.save(input);view=await pc.save(view,next=>{next.title='Neuere erhaltene Fassung';});
  const calls=pc.calls.filter(name=>name==='editExistingObject').length,latestRevision=view.draft.revision;
  const replay=await pc.workspace.save(input);
  assert.equal(replay.result.idempotentReplay,true);assert.equal(replay.draft.revision,latestRevision);
  assert.equal((await pc.client.getObject('page',pageAuthoringObjectId('page-a'))).data.document.title,'Neuere erhaltene Fassung');
  assert.equal(pc.calls.filter(name=>name==='editExistingObject').length,calls);
}));

test('v0 migration preserves unassigned history and new scoped heads never inherit its ownership',async t=>{
  const f=authoringFixture(t),legacy=await f.ready();f.close();
  const db=new DatabaseSync(f.filename);db.exec('DROP TABLE workspace_links; DROP TABLE workspace_scopes; PRAGMA user_version=0;');db.close();
  assert.equal(inspect(f.filename,'project-a').counts.drafts,1);
  const repo=createSqlitePageAuthoringRepository({filename:f.filename,localStorageConfirmed:true,now:()=>CLOCK});
  try {
    assert.equal(repo.read('project-a',legacy.id).revision,legacy.revision);
    const personal=repo.scoped({origin:'https://project.example.org',actorId:'real-person'});
    assert.deepEqual(personal.list('project-a'),[]);assert.equal(personal.read('project-a',legacy.id),null);
    assert.equal(inspect(f.filename,'project-a').counts.personalScopes,1);
  }finally{repo.close();}
});

test('unknown future repository versions are rejected without a migration write or lingering database handle',async t=>{
  const f=authoringFixture(t);await f.create();f.close();const db=new DatabaseSync(f.filename);db.exec('PRAGMA user_version=2');db.close();
  const before=sha256(fs.readFileSync(f.filename));
  assert.throws(()=>createSqlitePageAuthoringRepository({filename:f.filename,localStorageConfirmed:true}),error=>error.code==='repository_version');
  assert.equal(sha256(fs.readFileSync(f.filename)),before);
});

test('independent scoped SQLite connections enforce exact core and baseline CAS without affecting legacy heads',async t=>{
  const f=authoringFixture(t),legacy=await f.ready(),origin='https://project.example.org',actorId='felix';
  const first=f.repository.scoped({origin,actorId}),second=f.open().scoped({origin,actorId});
  const d=first.commit({projectId:'project-a',actorId,id:legacy.id,create:true,mutationId:'scoped-create',intentHash:fingerprint('scoped-create'),document:clone(legacy.document)}).draft;
  const document=clone(d.document);document.title='Einziger Gewinner im persönlichen Scope';
  const winner=first.commit({projectId:'project-a',actorId,id:d.id,expectedRevision:d.revision,mutationId:'scoped-first',intentHash:fingerprint('first'),document}).draft;
  assert.throws(()=>second.commit({projectId:'project-a',actorId,id:d.id,expectedRevision:d.revision,mutationId:'scoped-second',intentHash:fingerprint('second'),document:d.document}),
    error=>error.code==='draft_conflict');
  assert.equal(second.read('project-a',d.id).revision,winner.revision);assert.equal(f.repository.read('project-a',legacy.id).revision,legacy.revision);
  const binding={origin,actorId,projectId:'project-a',draftId:d.id,baseLocalRevision:null,remoteRevision:null,remoteDataHash:null,remoteObject:null,
    confirmedObject:null,frameLocalRevision:winner.revision,frameHash:fingerprint(encodePageAuthoringDraft(winner)),approvalId:null,state:'unlinked',errorCode:null};
  const linked=first.putWorkspaceLink({projectId:'project-a',draftId:d.id,expectedBindingRevision:null,binding});
  assert.throws(()=>second.putWorkspaceLink({projectId:'project-a',draftId:d.id,expectedBindingRevision:null,binding}),error=>error.code==='workspace_conflict');
  assert.equal(second.workspaceLink('project-a',d.id).bindingRevision,linked.bindingRevision);
});

test('backup project discovery reads every registered personal scope while logged out without authentication or network work',t=>scoped(t,async({connect,b,a})=>{
  const one=await connect();await one.create();const two=await connect({user:b}),list=await two.workspace.list();
  await two.workspace.refreshFromProject({sourceScope:list.sourceScope,draftId:'page-a',mutationId:randomUUID()});
  await one.client.disconnect();await two.client.disconnect();
  const requests=one.requests.length+two.requests.length,calls=one.calls.length+two.calls.length;
  assert.deepEqual(await one.workspace.backupProjectIds(),[a.projectId]);
  assert.equal(one.requests.length+two.requests.length,requests);assert.equal(one.calls.length+two.calls.length,calls);
}));

test('workspace close waits for its accepted operation and does not close the repository injected by its owner',t=>scoped(t,async({connect,local,a})=>{
  const pc=await connect(),list=await pc.workspace.list();let release,entered;
  const gate=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  pc.faults.set('createObject',{before(){entered();return gate;}});
  const creating=pc.workspace.create({sourceScope:list.sourceScope,draftId:'page-a',mutationId:randomUUID(),templateId:'fn-compact-20261031',
    slug:local.species.slug,parentPath:'/wildlife/heimische-tierwelt'});await started;
  let finished=false;const closing=pc.workspace.close().then(()=>{finished=true;});await Promise.resolve();assert.equal(finished,false);
  await assert.rejects(pc.workspace.list(),error=>error.code==='workspace_closed');
  release();const created=await creating;await closing;assert.equal(finished,true);assert.equal(created.sync.state,'synced');
  assert.deepEqual(await pc.workspace.backupProjectIds(),[a.projectId]);
  assert.equal(local.repository.scoped({origin:pc.origin,actorId:a.user.id}).read(a.projectId,'page-a').revision,created.draft.revision);
}));

test('an untrusted foreign CMS success claim remains separate evidence and cannot activate local approval or CMS state',async t=>{
  const f=authoringFixture(t),draft=await f.ready(),remote={kind:'page',id:pageAuthoringObjectId(draft.id),revision:randomUUID(),ordinal:1,
    data:encodePageAuthoringDraft(draft,{cms:{status:'saved-unpublished',attemptId:'foreign-attempt',revision:draft.revision,
      contentHash:draft.contentHash,imagesHash:pageImagesHash(draft.document),
      planHash:fingerprint('untrusted plan'),receiptHash:fingerprint('untrusted receipt'),pageId:'claimed-cms-page',unpublished:true}})};
  remote.pageAuthoringEvidence={schemaVersion:1,objectId:remote.id,objectRevision:remote.revision,objectOrdinal:1,trusted:true,approvals:[],cms:[]};
  let writes=0;const client={getObject:async()=>clone(remote),listObjects:async()=>[clone(remote)],refresh:async()=>{},
    createObject:async()=>{writes++;throw new Error('No create authorized');},editExistingObject:async()=>{writes++;throw new Error('No edit authorized');},sync:async()=>{writes++;throw new Error('No sync authorized');}};
  const state={status:{baseUrl:'https://project.example.org',projectId:'project-a',user:{id:'another-person',role:'publisher'},connection:'online'},
    permissions:{canRead:true,canEdit:true,canCreate:true,canApprove:true}};
  const workspace=createExplorerPageWorkspace({withClient:callback=>callback(client,state),repository:f.repository,
    speciesAuthority:f.authorities.speciesAuthority,mediaFacade:f.authorities.mediaFacade,now:()=>CLOCK});
  const list=await workspace.list(),imported=await workspace.refreshFromProject({sourceScope:list.sourceScope,draftId:draft.id,mutationId:randomUUID()});
  assert.equal(imported.approval,null);assert.equal(imported.cms,null);assert.equal(imported.published,false);
  assert.equal(imported.externalEvidence.trusted,false);assert.equal(imported.remote.data.cms.status,'saved-unpublished');
  assert.equal(imported.sync.sharedApprovalConfirmed,false);assert.equal(writes,0);
  await workspace.close();
});

test('an actual Admin to Reader role change cannot expose the same personal scope private editorial heads through list or get',t=>scoped(t,async({connect,store,a,b})=>{
  const pc=await connect();let view=await pc.create();pc.faults.set('editExistingObject',{before(){throw new Error('retain a private local draft');}});
  view=await pc.save(view,document=>{document.title='Unfreigegebene private Redaktionsfassung';});
  assert.equal(view.sync.state,'local-only');const revision=view.draft.revision;
  const changed=store.updateUser(b.token,a.user.id,{expectedVersion:a.user.version,role:'reader'});await pc.client.refresh();
  assert.equal((await pc.client.status()).user.role,'reader');
  await assert.rejects(pc.workspace.list(),error=>error.code==='forbidden');
  await assert.rejects(pc.workspace.get('page-a'),error=>error.code==='forbidden');
  await assert.rejects(pc.workspace.preview({sourceScope:view.sourceScope,draftId:'page-a',mutationId:randomUUID(),expectedRevision:revision}),error=>error.code==='forbidden');
  assert.deepEqual(await pc.workspace.backupProjectIds(),[a.projectId]);
  store.updateUser(b.token,a.user.id,{expectedVersion:changed.version,role:'admin'});await pc.client.refresh();
  const retained=await pc.workspace.get('page-a');assert.equal(retained.draft.revision,revision);
  assert.equal(retained.draft.document.title,'Unfreigegebene private Redaktionsfassung');
}));

test('an Admin app display mode stays separate from effective readonly project-session permissions',t=>scoped(t,async({connect,local})=>{
  const pc=await connect(),created=await pc.create();
  const make=readonly=>createExplorerPageWorkspace({withClient:callback=>pc.withClient((client,state)=>callback(client,{...state,editMode:false,
    permissions:{...state.permissions,...(readonly?{canEdit:false,canCreate:false,canApprove:false}:{})}})),repository:local.repository,
    speciesAuthority:local.authorities.speciesAuthority,mediaFacade:local.authorities.mediaFacade,now:()=>CLOCK});
  const appReadMode=make(false),readSession=make(true);
  assert.equal((await appReadMode.get('page-a')).draft.revision,created.draft.revision);
  assert.equal((await appReadMode.list()).drafts.length,1);
  await assert.rejects(readSession.list(),error=>error.code==='forbidden');
  await assert.rejects(readSession.get('page-a'),error=>error.code==='forbidden');
  await appReadMode.close();await readSession.close();
}));

// These cases use the real HTTP project service/client and the same persistent
// queue as normal editing. Only timing faults/local second-writer races are injected.
function readerSource({store,a,local}) {
  const source=editorialIntegrationFixture(store,a,{id:local.species.slug});
  Object.assign(local.species,clone(source.pageObject.data.document.species));return source;
}
const readerInput=view=>({sourceScope:view.sourceScope,draftId:view.draft.id,expectedRevision:view.draft.revision,
  expectedBindingRevision:view.sync.bindingRevision});
const adoptionInput=(view,preview)=>({sourceScope:view.sourceScope,draftId:view.draft.id,token:preview.token});
const changePosts=pc=>pc.requests.filter(request=>request.method==='POST'&&new URL(request.url).pathname.endsWith('/changes')).length;

test('reviewing a published website update follows the exact approved shared draft and makes no writes',t=>scoped(t,async ctx=>{
  const speciesId=ctx.local.species.slug;
  const expectedPath=`/wildlife/heimische-tierwelt/${speciesId}`,url=`https://www.fnwildlifetravel.de${expectedPath}`;
  ctx.store.createObject(ctx.a.token,{kind:'species',id:speciesId,data:{type:'fn-species-record',schemaVersion:1,id:speciesId,
    input:{genus:'Testus',species:'fixture',german:'Test-Art'},generated:null,taxonomyOverride:null,assessmentBinding:null,
    assets:{assetName:'Test-Art',files:{},overrides:{},credits:null,portraitMetadata:null},
    editorial:{websiteUrl:url,sections:[],gallery:[],generalSectionId:null,embeddedGeneralText:null},
    editorialRubrics:{habitat:{state:'in-preparation',text:'Vertrauliche Redaktionsnotiz'}}}});
  const observation={url,title:'Öffentlicher Seitentitel',introduction:[],sections:[
    {heading:'Aussehen',level:4,blocks:[{type:'paragraph',text:'Öffentlicher Fachtext'}]},
    {heading:'Lebensraum',level:4,blocks:[{type:'paragraph',text:'Bisher öffentlicher Text'}]},
  ],images:[{id:'website-photo',source:'https://images.squarespace-cdn.com/content/v1/gallery/website-photo.jpg',
    alt:'Öffentliches Galeriefoto',caption:'Vorhandene Beschreibung',attribution:''}],
  presentation:{hero:{imageId:'website-photo',x:0.5,y:0.5},overview:null},warnings:[]};
  const collectionId='a'.repeat(24),reads=[];
  const sectionId='c'.repeat(24),probes=[];
  let duringFetch, changedPublic=false, pilot=false, galleryDrift=false, driftOnProbe=false;
  const pc=await ctx.connect({workspaceOptions:{cmsAdapter:{
    pilotStatus(path){return {active:pilot && path===expectedPath,selectable:!pilot};},
    selectPilot(path){assert.equal(path,expectedPath);pilot=true;},
    async probeExistingGallery(target){
      probes.push(target);
      if(driftOnProbe)galleryDrift=true;
      return {pageId:target.collectionId,path:expectedPath,sectionId:target.nativeGallery.sectionId,items:target.nativeGallery.items};
    },
  },websiteReader:{
    async observeExistingTarget(id, boundUrl, options) {
      reads.push({id,boundUrl,options});
      await duringFetch?.();
      const page=clone(observation);
      if(changedPublic)page.sections[0].blocks[0].text='Öffentlich nachträglich bearbeitet';
      const textBlocks=[{blockId:'block-'+ 'c'.repeat(24),observedMarkupSupported:true,
        blocks:[{type:'heading',level:4,text:'Aussehen'},...page.sections[0].blocks],
        markupFingerprint:fingerprint(page.sections[0])}];
      const target={url,collectionId,observation:page,textBlocks};
      return {...target,fingerprint:fingerprint(target),nativeGallery:{sectionId,
        items:[{itemId:galleryDrift?'unrelated-public-slot':'public-item',source:page.images[0].source}]}};
    },
    readImage(){assert.fail('Der Vergleich lädt keine Bilddatei hoch oder herunter.');},
  }}});
  const pending=await approveCmsDraft(pc);
  await assert.rejects(pc.workspace.websiteUpdatePreview(readerInput(pending)),{code:'shared_page_unconfirmed'});
  assert.equal(reads.length,0);
  const approved=await pc.sync(pending),request=readerInput(approved),saved=ctx.store.getObject(ctx.a.token,'page',pageAuthoringObjectId(approved.draft.id));
  await assert.rejects(pc.workspace.websiteUpdatePreview({...request,expectedBindingRevision:'b'.repeat(64)}),{code:'workspace_conflict'});
  assert.equal(reads.length,0);
  const posts=changePosts(pc);
  const review=await pc.workspace.websiteUpdatePreview(request);
  assert.deepEqual(reads,[{id:speciesId,boundUrl:url,options:{publicSlug:speciesId,expectedPath}}]);
  assert.deepEqual(review.target,{url,collectionId});
  assert.deepEqual(review.galleryReview,{before:[{...observation.images[0],draftPosition:null}],after:[],
    orderChanged:false,heroAffected:true,regionAffected:false});
  assert.deepEqual(review.changes.find(change=>change.label==='Aussehen'),{
    id:'section:appearance:1',label:'Aussehen',before:['Aussehen','Öffentlicher Fachtext'],after:['Aussehen','Geprüfter Fachtext appearance'],
  });
  assert.deepEqual(review.changes.find(change=>change.label==='Lebensraum')?.after,null);
  assert.deepEqual(review.textBlockers.find(blocker=>blocker.rubricId==='habitat'),
    {rubricId:'habitat',title:'Lebensraum',code:'rubric-removal-requires-layout'});
  assert.ok(!JSON.stringify(review).includes('Vertrauliche Redaktionsnotiz'));
  assert.ok(!JSON.stringify(review).includes('Geprüfter Fachtext habitat'));
  assert.equal(review.externalPublication,'not-performed');
  assert.equal(changePosts(pc),posts);
  assert.equal((await pc.client.status()).pending,0);
  assert.equal(ctx.store.getObject(ctx.a.token,'page',saved.id).revision,saved.revision);
  assert.equal((await pc.workspace.get(approved.draft.id)).cms,null);
  assert.deepEqual(review.textUpdate.eligible.map(row=>row.rubricId),['appearance']);
  assert.equal(review.galleryEditorProbeSelectable,true);
  await assert.rejects(pc.workspace.websiteGalleryProbe({...request,expectedGalleryFingerprint:'a'.repeat(64)}),{code:'website_gallery_pilot_required'});
  const picked=await pc.workspace.selectSquarespacePilot({sourceScope:request.sourceScope,draftId:request.draftId,expectedRevision:request.expectedRevision});
  assert.equal(picked.websiteGalleryPilot.active,true);
  const active=await pc.workspace.websiteUpdatePreview(request);
  assert.equal(active.galleryEditorProbeAvailable,true);
  const probeInput={...request,expectedGalleryFingerprint:active.galleryEditorProbeFingerprint};
  galleryDrift=true;
  await assert.rejects(pc.workspace.websiteGalleryProbe(probeInput),{code:'website_gallery_changed'});
  assert.equal(probes.length,0);
  galleryDrift=false;
  assert.deepEqual(await pc.workspace.websiteGalleryProbe(probeInput),{...request,sectionId,imageCount:1});
  assert.equal(probes.length,1);
  driftOnProbe=true;
  await assert.rejects(pc.workspace.websiteGalleryProbe(probeInput),{code:'website_gallery_changed'});
  assert.equal(probes.length,2);
  driftOnProbe=false;galleryDrift=false;
  const readsBeforeApproval=reads.length;
  const approvalInput={sourceScope:request.sourceScope,draftId:request.draftId,token:active.textUpdate.token,rubricIds:['appearance'],confirmed:true};
  await assert.rejects(pc.workspace.websiteTextUpdateApprove({...approvalInput,confirmed:false}),{code:'confirmation_required'});
  changedPublic=true;
  await assert.rejects(pc.workspace.websiteTextUpdateApprove(approvalInput),{code:'website_update_source_changed'});
  changedPublic=false;
  await assert.rejects(pc.workspace.websiteTextUpdateApprove({...approvalInput,rubricIds:['habitat']}),{code:'website_update_selection_invalid'});
  const recorded=await pc.workspace.websiteTextUpdateApprove(approvalInput);
  assert.equal(recorded.externalPublication,'not-performed');
  assert.deepEqual(recorded.rubrics,['appearance']);
  assert.equal(changePosts(pc),posts);
  const reopenedRepo=ctx.local.open().scoped({origin:pc.origin,actorId:ctx.a.user.id});
  const artifact=reopenedRepo.artifact(ctx.a.projectId,recorded.approvalId);
  assert.equal(artifact.kind,'website-text-approval');
  assert.equal(artifact.payload.target.url,url);
  assert.equal(artifact.payload.selectedBlocks.length,1);
  assert.equal(artifact.payload.remoteRevision,saved.revision);
  assert.ok(!JSON.stringify(artifact).includes('Geprüfter Fachtext'));
  assert.ok(!JSON.stringify(artifact).includes('Öffentlicher Fachtext'));
  inspect(ctx.local.filename,ctx.a.projectId);
  pc.reopen();
  assert.deepEqual((await pc.workspace.get(approved.draft.id)).websiteTextApproval,recorded);
  assert.deepEqual(await pc.workspace.websiteTextUpdateApprove(approvalInput),recorded);
  await assert.rejects(pc.workspace.websiteTextUpdateApprove({...approvalInput,rubricIds:['habitat']}),{code:'mutation_reused'});
  assert.equal(reads.length,readsBeforeApproval+3);
  const resolveInput={sourceScope:request.sourceScope,draftId:request.draftId,approvalId:recorded.approvalId};
  const resolved=await pc.workspace.resolveApprovedWebsiteTextUpdate(resolveInput);
  assert.equal(resolved.plan.planFingerprint,artifact.payload.planFingerprint);
  assert.deepEqual(resolved.plan.operations.map(operation=>operation.rubricId),['appearance']);
  changedPublic=true;
  await assert.rejects(pc.workspace.resolveApprovedWebsiteTextUpdate(resolveInput),{code:'website_update_approval_changed'});
  changedPublic=false;

  const other=await ctx.connect({user:ctx.b});
  const list=await other.workspace.list();
  const before=await other.workspace.refreshFromProject({sourceScope:list.sourceScope,draftId:approved.draft.id,mutationId:randomUUID()});
  duringFetch=async()=>{
    const changed=await other.save(before,document=>{document.title='Anderer freigegebener Arbeitsstand';});
    assert.equal((await other.sync(changed)).sync.state,'synced');
  };
  await assert.rejects(pc.workspace.websiteUpdatePreview(request),{code:'cms_shared_approval_changed'});
  assert.equal(changePosts(pc),posts);
  assert.equal(reads.length,readsBeforeApproval+6);
  ctx.store.updateUser(ctx.b.token,ctx.a.user.id,{expectedVersion:ctx.a.user.version,role:'contributor'});
  await pc.client.refresh();
  await assert.rejects(pc.workspace.websiteUpdatePreview(request),{code:'forbidden'});
  assert.equal(reads.length,readsBeforeApproval+6);
}));

test('public website compare and explicit adoption use a real shared journal, reject stale observation, and leave the species revision untouched',t=>scoped(t,async ctx=>{
  const source=readerSource(ctx),speciesId=source.speciesObject.id,draftId=source.pageObject.data.pageId;
  const url=`https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/${speciesId}`;
  const observation={url,parentPath:'/wildlife/heimische-tierwelt',title:'Öffentlicher Testkauz',introduction:[],images:[],
    sections:[{heading:'Aussehen',level:4,blocks:[{type:'paragraph',text:'Geprüfter Webseitentext'}]}],
    presentation:{hero:null,overview:null},warnings:[]};
  const pc=await ctx.connect({workspaceOptions:{websiteReader:{
    async observe(id){assert.equal(id,speciesId);return clone(observation);},
  }}});
  const listed=await pc.workspace.list(),initial=await pc.workspace.refreshFromProject({sourceScope:listed.sourceScope,draftId,mutationId:randomUUID()});
  const input={sourceScope:listed.sourceScope,speciesId,draftId,expectedRevision:initial.draft.revision};
  const first=await pc.workspace.websitePreview(input);
  assert.equal(first.proposed.title,observation.title);
  assert.equal(first.before.title,initial.draft.document.title);
  assert.equal((await pc.client.status()).pending,0);
  observation.title='Zwischenzeitlich geänderte Website';
  const confirm=preview=>pc.workspace.websiteAdopt({sourceScope:listed.sourceScope,speciesId,token:preview.token,confirmed:true});
  await assert.rejects(confirm(first),{code:'website_source_changed'});
  assert.equal((await pc.workspace.get(draftId)).draft.revision,initial.draft.revision);
  const second=await pc.workspace.websitePreview(input),adopted=await confirm(second);
  assert.equal(adopted.sync.state,'queued');
  assert.equal(adopted.editable.title,observation.title);
  assert.notEqual(adopted.draft.revision,initial.draft.revision);
  assert.equal(adopted.externalPublication,'not-performed');
  const synced=await pc.sync(adopted);
  assert.equal(synced.sync.state,'synced');
  assert.equal((await pc.workspace.readerPreview(readerInput(synced))).proposedEditorial.title,observation.title);
  assert.equal(ctx.store.getObject(ctx.a.token,'species',speciesId).revision,source.speciesObject.revision);
  await assert.rejects(confirm(second),{code:'website_review_required'});
}));

test('a qualified rubric omission is explicitly published and can only be reinstated through the bound rollback',t=>scoped(t,async ctx=>{
  const id=ctx.local.species.slug, parentPath='/wildlife/heimische-tierwelt', path=`${parentPath}/${id}`;
  const url=`https://www.fnwildlifetravel.de${path}`, collectionId='a'.repeat(24),blockId=`block-${'c'.repeat(24)}`;
  const source=createCmsTestSpecies(ctx,{food:{state:'not-relevant',text:'Private Notiz im Artbestand'}});
  ctx.local.species.dataSha256=speciesPageSourceHash(source.data);
  const group=(text,body)=>[{type:'heading',text,level:4},{type:'paragraph',text:body}];
  const appearance=group('Aussehen','Unveränderte Beschreibung'),food=group('Nahrung','Früher veröffentlichter Nahrungstext');
  const original=[...appearance,...food];
  let observed=original,writes=0;
  const websiteReader={async observeExistingTarget(){
    const sections=observed.filter(block=>block.type==='heading').map(heading=>({heading:heading.text,level:4,
      blocks:[observed[observed.indexOf(heading)+1]]}));
    const textBlocks=[{blockId,observedMarkupSupported:true,blocks:observed,
      markupFingerprint:fingerprint(observed),elementFingerprints:observed.map(block=>fingerprint({block,style:'unchanged'}))}];
    const binding={url,collectionId,browserTitle:'Test-Art',observation:{url,parentPath,title:'Test-Art',introduction:[],sections,images:[],
      presentation:{hero:null,overview:null},warnings:[]},textBlocks,heroSource:null};
    return {...binding,fingerprint:fingerprint({...binding,textBlocks:textBlocks.map(websiteTextBlockIdentity)}),regionOverview:null};
  }};
  const editorScope=plan=>({pageId:collectionId,path,planFingerprint:plan.planFingerprint,blockIds:[blockId]});
  const cmsAdapter={pilotStatus:()=>({active:true,selectable:false}),async updateExistingText(plan,{beforeWrite,beforeSave}){
    const scope=editorScope(plan);
    assert.deepEqual(plan.operations.map(({rubricId})=>rubricId),['food']);
    assert.deepEqual(plan.operations[0].before,observed);
    await beforeWrite(scope);await beforeSave(scope);
    observed=plan.operations[0].after;writes++;
    return {...scope,phase:'after',saved:true,reopened:true};
  },async recheckExistingText(plan,{phase}){
    assert.deepEqual(plan.operations[0][phase],observed);
    return {...editorScope(plan),phase,saved:true,reopened:true};
  }};
  const pc=await ctx.connect({workspaceOptions:{websiteReader,cmsAdapter}});
  const view=await pc.sync(await approveCmsDraft(pc,{templateId:CURRENT_PAGE_TEMPLATE_ID,empty:['food']})), request=readerInput(view);
  const review=await pc.workspace.websiteUpdatePreview(request);
  const removal=review.textUpdate.eligible.find(row=>row.rubricId==='food');
  assert.deepEqual(removal.before,food);assert.deepEqual(removal.after,[]);assert.equal(removal.kind,'remove');
  const approve=await pc.workspace.websiteTextUpdateApprove({sourceScope:request.sourceScope,draftId:request.draftId,
    token:review.textUpdate.token,rubricIds:['food'],confirmed:true});
  const publish=approvalId=>pc.workspace.applyWebsiteTextUpdate({sourceScope:request.sourceScope,draftId:request.draftId,approvalId,confirmed:true});
  assert.equal(writes,0);
  const first=await publish(approve.approvalId);
  assert.equal(first.state,'published');assert.deepEqual(observed,appearance);assert.equal(writes,1);
  const requestRollback={...request,dispatchId:first.dispatchId};
  await assert.rejects(pc.workspace.websiteTextRollbackPreview(requestRollback),{code:'website_update_rollback_rubric_inactive'});
  ctx.store.submitChange(ctx.b.token,{kind:'species',id,baseRevision:source.revision,changeId:randomUUID(),data:{...source.data,
    editorialRubrics:{food:{state:'active',text:'Redaktionelle Freigabe erneut aktiv'}}}});
  const rollback=await pc.workspace.websiteTextRollbackPreview(requestRollback);
  assert.deepEqual(rollback.rows.map(({kind,before,after})=>({kind,before,after})),[{kind:'insert',before:[],after:food}]);
  const permit=await pc.workspace.websiteTextRollbackApprove({sourceScope:request.sourceScope,draftId:request.draftId,dispatchId:first.dispatchId,
    token:rollback.token,confirmed:true});
  const restored=await publish(permit.approvalId);
  assert.equal(restored.state,'published');assert.equal(restored.rollbackOf,first.dispatchId);
  assert.deepEqual(observed,original);assert.equal(writes,2);
}));

for (const scenario of ['published','lost-after-save','aborted-before-input','external-drift-before-save','lost-release-reply','older-service',
  'aborted-before-open','lost-acquire-reply','rollback-success','rollback-recovery','rollback-aborted']) {
  test(`the website text dispatch journals before editor input and resolves ${scenario} without repeated writes`,t=>scoped(t,async ctx=>{
    const id=ctx.local.species.slug, parentPath='/wildlife/heimische-tierwelt', expectedPath=`${parentPath}/${id}`;
    const url=`https://www.fnwildlifetravel.de${expectedPath}`, collectionId='a'.repeat(24);
    const speciesObject=ctx.store.createObject(ctx.a.token,{kind:'species',id,data:{type:'fn-species-record',schemaVersion:1,id,
      input:{genus:'Testus',species:'fixture',german:'Test-Art'},generated:null,taxonomyOverride:null,assessmentBinding:null,
      assets:{assetName:'Test-Art',files:{},overrides:{},credits:null,portraitMetadata:null},
      editorial:{websiteUrl:url,sections:[],gallery:[],generalSectionId:null,embeddedGeneralText:null}}});
    ctx.local.species.dataSha256=speciesPageSourceHash(speciesObject.data);
    let bodyText='Bisher öffentlich', writes=0, saves=0, reviewReads=0, pc, pilot=expectedPath;
    const isRollbackScenario=scenario.startsWith('rollback-');
    const browserTitle='Testkauz — FN Wildlife & Travel', blockId='block-'+ 'c'.repeat(24);
    const websiteReader={async observeExistingTarget(speciesId,bound,settings) {
      assert.equal(speciesId,id); assert.equal(bound,url); assert.equal(settings.expectedPath,expectedPath);
      if(settings.expectedCollectionId)assert.equal(settings.expectedCollectionId,collectionId);
      const bodyBlocks=[{type:'paragraph',text:bodyText}];
      const observation={url,parentPath,title:'Testkauz',introduction:[],sections:[{heading:'Aussehen',level:4,blocks:bodyBlocks}],
        images:[],presentation:{hero:null,overview:null},warnings:[]};
      const textBlocks=[{blockId,observedMarkupSupported:true,blocks:[{type:'heading',level:4,text:'Aussehen'},...bodyBlocks],
        markupFingerprint:fingerprint(bodyBlocks)}];
      const article={url,collectionId,browserTitle,observation,textBlocks,heroSource:null};
      return {...article,fingerprint:fingerprint(article),regionOverview:null};
    }};
    const editorScope=plan=>({pageId:collectionId,path:expectedPath,planFingerprint:plan.planFingerprint,blockIds:[blockId]});
    const cmsAdapter={
      pilotStatus:path=>({active:path===pilot,selectable:pilot===null}),
      selectPilot:path=>{pilot=path;},
      async updateExistingText(plan,{beforeWrite,beforeSave,pageTitle}) {
        writes++;
        if(scenario==='aborted-before-open')throw Object.assign(new Error('Editor vor Start geschlossen'),{code:'fixture_editor_closed'});
        assert.equal(pageTitle,browserTitle);
        assert.deepEqual(plan.operations.map(item=>item.rubricId),['appearance']);
        const scope=editorScope(plan);
        const startingText=bodyText;
        await beforeWrite(scope);
        const repo=ctx.local.open().scoped({origin:pc.origin,actorId:ctx.a.user.id});
        const dispatch=repo.websiteTextTransfer(ctx.a.projectId,'page-a').dispatch;
        assert.equal(dispatch.payload.plan.operations[0].before[1].text,startingText);
        assert.match(dispatch.payload.operationId,/^[a-f0-9-]{36}$/);
        if(scenario==='published') {
          const other=await ctx.connect({user:ctx.b}),approved=repo.artifact(ctx.a.projectId,dispatch.payload.approvalId).payload;
          const requiredBinding={baseUrl:other.origin,projectId:ctx.b.projectId,userId:ctx.b.user.id,role:ctx.b.user.role,userVersion:ctx.b.user.version};
          await assert.rejects(other.client.websiteTextReservation({action:'acquire',operationId:randomUUID(),approvalId:randomUUID(),collectionId,path:expectedPath,
            pageObjectId:approved.remoteObjectId,pageRevision:approved.remoteRevision,approvalHash:approved.coreApproval.approvalHash,
            speciesId:id,speciesRevision:approved.speciesRevision},{requiredBinding}),error=>error.status===409 || error.statusCode===409);
        }
        if(scenario==='aborted-before-input' || scenario==='rollback-aborted' && writes===2)throw new Error('Fenster vor Eingabe geschlossen');
        if(scenario==='external-drift-before-save')bodyText='Zwischenzeitliche Websitefassung';
        await beforeSave(scope);
        saves++;
        bodyText=plan.operations[0].after[1].text;
        if(scenario==='lost-after-save' || scenario==='rollback-recovery' && writes===2)throw new Error('Antwort nach dem Speichern verloren');
        return {...scope,phase:'after',saved:true,reopened:true};
      },
      async recheckExistingText(plan,{phase}) {
        reviewReads++;
        assert.equal(pilot,expectedPath);
        assert.equal(bodyText,plan.operations[0][phase][1].text);
        return {...editorScope(plan),phase,saved:true,reopened:true};
      },
    };
    pc=await ctx.connect({workspaceOptions:{websiteReader,cmsAdapter}});
    const view=await pc.sync(await approveCmsDraft(pc)), request=readerInput(view);
    const review=await pc.workspace.websiteUpdatePreview(request);
    const approval=await pc.workspace.websiteTextUpdateApprove({sourceScope:request.sourceScope,draftId:request.draftId,
      token:review.textUpdate.token,rubricIds:['appearance'],confirmed:true});
    const apply={sourceScope:request.sourceScope,draftId:request.draftId,approvalId:approval.approvalId,confirmed:true};
    await assert.rejects(pc.workspace.applyWebsiteTextUpdate({...apply,confirmed:false}),{code:'confirmation_required'});
    assert.equal(writes,0);
    if(scenario==='older-service') {
      pc.settings.afterFetch=async (address,response)=>{
        if(!String(address).endsWith('/capabilities') || !response.ok)return response;
        const value=await response.json();
        delete value.websiteTextReservations;delete value.websiteGalleryPartialReorder;
        return Response.json(value);
      };
      await assert.rejects(pc.workspace.applyWebsiteTextUpdate(apply),error=>error.code==='website_text_reservation_server_required');
      assert.equal(writes,0);
      assert.ok(!pc.requests.some(request=>request.url.endsWith('/website-text-reservation')));
      return;
    }
    if(scenario==='lost-release-reply') {
      pc.settings.afterFetch=async (address,response)=>{
        if(!String(address).endsWith('/website-text-reservation') || !response.ok)return response;
        // The synthetic network drops the response after the service completed the command.
        if((await response.clone().json()).state==='published') {
          delete pc.settings.afterFetch;
          throw new Error('Antwort der gemeinsamen Abschlussbestätigung verloren');
        }
        return response;
      };
    }
    if(['aborted-before-open','lost-acquire-reply'].includes(scenario)) {
      if(scenario==='lost-acquire-reply') {
        pc.settings.afterFetch=async (address,response)=>{
          if(String(address).endsWith('/website-text-reservation') && response.ok && (await response.clone().json()).state==='reserved') {
            delete pc.settings.afterFetch;
            throw new Error('Antwort beim Reservieren verloren');
          }
          return response;
        };
        await assert.rejects(pc.workspace.applyWebsiteTextUpdate(apply));
      } else await assert.rejects(pc.workspace.applyWebsiteTextUpdate(apply),{code:'fixture_editor_closed'});
      assert.equal(writes,scenario==='aborted-before-open'?1:0);
      assert.equal(saves,0);
      assert.equal((await pc.workspace.get(request.draftId)).websiteTextTransfer,undefined);
      const repo=ctx.local.open().scoped({origin:pc.origin,actorId:ctx.a.user.id});
      const approved=repo.artifact(ctx.a.projectId,approval.approvalId).payload;
      const requiredBinding={baseUrl:pc.origin,projectId:ctx.a.projectId,userId:ctx.a.user.id,role:ctx.a.user.role,userVersion:ctx.a.user.version};
      const next=await pc.client.websiteTextReservation({action:'acquire',operationId:randomUUID(),approvalId:approval.approvalId,collectionId,path:expectedPath,
        pageObjectId:approved.remoteObjectId,pageRevision:approved.remoteRevision,approvalHash:approved.coreApproval.approvalHash,
        speciesId:id,speciesRevision:approved.speciesRevision},{requiredBinding});
      assert.equal(next.state,'reserved');
      return;
    }
    const first=await pc.workspace.applyWebsiteTextUpdate(apply);
    assert.equal(first.state,scenario==='published'||isRollbackScenario?'published':'check-required');
    assert.equal(writes,1);
    assert.equal(saves,['published','lost-after-save','lost-release-reply'].includes(scenario)||isRollbackScenario?1:0);
    inspect(ctx.local.filename, ctx.a.projectId);
    if(scenario==='aborted-before-input') {
      await pc.save(view,document=>{document.parentPath='/wildlife/island';});
      pilot=null;
    }
    if(scenario==='lost-release-reply')await pc.client.refresh();
    pc.reopen();
    const reopened=await pc.workspace.get(request.draftId);
    assert.equal(reopened.websiteTextTransfer.state,first.state);
    if(scenario==='aborted-before-input') {
      assert.equal(reopened.websiteTextTransfer.targetUrl,url);
      assert.equal(reopened.websiteTextPilot.selectable,true);
      const selected=await pc.workspace.selectSquarespacePilot({sourceScope:request.sourceScope,draftId:request.draftId,expectedRevision:reopened.draft.revision});
      assert.equal(selected.websiteTextTransferAvailable,true);
      assert.equal(selected.cmsPilot.active,false);
      assert.equal(pilot,expectedPath);
    }
    assert.equal((await pc.workspace.applyWebsiteTextUpdate(apply)).dispatchId,first.dispatchId);
    assert.equal(writes,1);
    const recheck=await pc.workspace.recheckWebsiteTextUpdate({sourceScope:request.sourceScope,draftId:request.draftId,dispatchId:first.dispatchId});
    assert.equal(recheck.state,scenario==='aborted-before-input'?'unchanged':scenario==='external-drift-before-save'?'check-required':'published');
    assert.equal(reviewReads,['lost-after-save','aborted-before-input'].includes(scenario)?1:0);
    assert.equal(writes,1);
    if(scenario==='aborted-before-input') {
      const repo=ctx.local.open().scoped({origin:pc.origin,actorId:ctx.a.user.id});
      const proof=repo.artifact(ctx.a.projectId,approval.approvalId).payload;
      const requiredBinding={baseUrl:pc.origin,projectId:ctx.a.projectId,userId:ctx.a.user.id,role:ctx.a.user.role,userVersion:ctx.a.user.version};
      await assert.rejects(pc.client.websiteTextReservation({action:'acquire',operationId:randomUUID(),approvalId:approval.approvalId,
        collectionId,path:expectedPath,pageObjectId:proof.remoteObjectId,pageRevision:proof.remoteRevision,approvalHash:proof.coreApproval.approvalHash,
        speciesId:id,speciesRevision:proof.speciesRevision},{requiredBinding}),error=>error.status===409 || error.statusCode===409);
    }
    if(scenario==='external-drift-before-save') {
      ctx.store.updateUser(ctx.b.token,ctx.a.user.id,{expectedVersion:ctx.a.user.version,role:'contributor'});
      await assert.rejects(pc.workspace.recheckWebsiteTextUpdate({sourceScope:request.sourceScope,draftId:request.draftId,dispatchId:first.dispatchId}),
        {code:'workspace_changed'});
      assert.equal(reviewReads,0);
    }
    inspect(ctx.local.filename, ctx.a.projectId);
    if(!isRollbackScenario)return;

    const shared=ctx.store.getObject(ctx.a.token,'page',pageAuthoringObjectId(request.draftId));
    assert.equal(bodyText,'Geprüfter Fachtext appearance');
    let current=await pc.workspace.get(request.draftId);
    if(scenario==='rollback-success') {
      // A newer approved local revision can coexist with the last actual public transfer.
      current=await pc.sync(await pc.save(current,document=>{document.introduction=[{type:'paragraph',text:'Neuere redaktionelle Idee'}];}));
      const composed=await pc.workspace.preview(cmsDraftRequest(current));
      current=await pc.sync(await pc.workspace.approve({...cmsDraftRequest(current),previewId:composed.artifact.id,
        reportHash:composed.report.reportHash,review:{texts:true,images:true,layout:true},missingAltAcknowledged:[]}));
      assert.notEqual(current.draft.revision,view.draft.revision);
    }
    const original=await pc.workspace.get(request.draftId);
    assert.equal(original.websiteTextRollbackCandidate.dispatchId,first.dispatchId);
    const backward=readerInput(current),rollbackInput={...backward,dispatchId:first.dispatchId};
    const previewRollback=()=>pc.workspace.websiteTextRollbackPreview(rollbackInput);
    const initial=await previewRollback();
    assert.deepEqual(initial.rows.map(row=>[row.rubricId,row.before[1].text,row.after[1].text]),
      [['appearance','Geprüfter Fachtext appearance','Bisher öffentlich']]);
    const accept={sourceScope:backward.sourceScope,draftId:backward.draftId,dispatchId:first.dispatchId,token:initial.token,confirmed:true};
    await assert.rejects(pc.workspace.websiteTextRollbackApprove({...accept,confirmed:false}),{code:'confirmation_required'});
    const code=error=>error.status===409 || error.statusCode===409;
    bodyText='Neue Änderung direkt auf der Website';
    await assert.rejects(pc.workspace.websiteTextRollbackApprove(accept),code);
    bodyText='Geprüfter Fachtext appearance';
    let allowed=await pc.workspace.websiteTextRollbackApprove(accept);
    assert.equal(allowed.rollbackOf,first.dispatchId);
    let reverse={sourceScope:backward.sourceScope,draftId:backward.draftId,approvalId:allowed.approvalId,confirmed:true};
    bodyText='Noch eine neuere öffentliche Fassung';
    await assert.rejects(pc.workspace.applyWebsiteTextUpdate(reverse),code);
    assert.equal(writes,1);
    bodyText='Geprüfter Fachtext appearance';
    let result=await pc.workspace.applyWebsiteTextUpdate(reverse);
    assert.equal(result.rollbackOf,first.dispatchId);
    if(scenario!=='rollback-success') {
      assert.equal(result.state,'check-required');
      assert.equal((await pc.workspace.get(request.draftId)).websiteTextRollbackAvailable,undefined);
      pc.reopen();
      result=await pc.workspace.recheckWebsiteTextUpdate({sourceScope:backward.sourceScope,draftId:backward.draftId,dispatchId:result.dispatchId});
    }
    if(scenario==='rollback-aborted') {
      assert.equal(result.state,'unchanged');
      assert.equal(bodyText,'Geprüfter Fachtext appearance');
      assert.equal((await pc.workspace.get(request.draftId)).websiteTextRollbackCandidate.dispatchId,first.dispatchId);
      const retried=await previewRollback();
      allowed=await pc.workspace.websiteTextRollbackApprove({...accept,token:retried.token});
      reverse={...reverse,approvalId:allowed.approvalId};
      result=await pc.workspace.applyWebsiteTextUpdate(reverse);
    }
    assert.equal(result.state,'published');
    assert.equal(result.rollbackOf,first.dispatchId);
    assert.equal(bodyText,'Bisher öffentlich');
    assert.equal(saves,2);
    assert.equal(writes,scenario==='rollback-aborted'?3:2);
    assert.equal((await pc.workspace.get(request.draftId)).websiteTextRollbackAvailable,undefined);
    assert.equal((await pc.workspace.applyWebsiteTextUpdate(reverse)).dispatchId,result.dispatchId);
    const currentShared=ctx.store.getObject(ctx.a.token,'page',shared.id);
    assert.equal(currentShared.data.revision,current.draft.revision);
    assert.equal(currentShared.data.document.sections.find(section=>section.id==='appearance').blocks[0].text,'Geprüfter Fachtext appearance');
    inspect(ctx.local.filename,ctx.a.projectId);
  }));
}

test('a published species without a draft imports gallery bytes and its exact picture positions into one shared draft',t=>scoped(t,async ctx=>{
  const speciesId=ctx.local.species.slug;
  ctx.store.createObject(ctx.a.token,{kind:'species',id:speciesId,data:{type:'fn-species-record',schemaVersion:1,id:speciesId,
    input:{genus:'Testus',species:'fixture',german:'Test-Art'},generated:null,taxonomyOverride:null,assessmentBinding:null,
    assets:{assetName:'Test-Art',files:{},overrides:{},credits:null,portraitMetadata:null},
    editorial:{websiteUrl:null,sections:[],gallery:[],generalSectionId:null,embeddedGeneralText:null}}});
  const url=`https://www.fnwildlifetravel.de/wildlife/island/${speciesId}`;
  const photo={id:'website-picture',source:'https://images.squarespace-cdn.com/test.jpg',alt:'Tier',caption:'Island',attribution:'Eigene Aufnahme'};
  const png=createTestPng(24,16),focus={imageId:photo.id,x:0.2,y:0.6};
  let imageReads=0;
  const pc=await ctx.connect({workspaceOptions:{
    mediaFacade:{async describe(context,id){return clientImageBase(await context.client.media.describeImage(id));},
      async read(context,id){return (await context.client.media.readImage(id)).buffer;}},
    websiteReader:{async observe(){return {url,parentPath:'/wildlife/island',title:'Test-Art',introduction:[],sections:[],
      images:[photo],presentation:{hero:focus,overview:{...focus,text:'Kurztext auf Island'}},warnings:[]};},
    async readImage(source){assert.equal(source,photo.source);imageReads++;return png;}},
  }});
  const before=await pc.workspace.list();
  const input={sourceScope:before.sourceScope,speciesId,draftId:null,expectedRevision:null};
  const proposal=await pc.workspace.websitePreview(input);
  assert.equal(imageReads,0);
  assert.equal((await pc.workspace.list()).drafts.length,0);
  const adopted=await pc.workspace.websiteAdopt({sourceScope:before.sourceScope,speciesId,token:proposal.token,confirmed:true});
  assert.equal(imageReads,1);
  assert.equal(adopted.sync.state,'synced');
  const { document }=ctx.store.getObject(ctx.a.token,'page',pageAuthoringObjectId(adopted.draft.id)).data;
  assert.deepEqual(document.presentation,{hero:focus,overview:{...focus,text:'Kurztext auf Island'}});
  assert.equal(document.images[0].asset.sha256,sha256(png));
  assert.deepEqual(ctx.store.readImageMedia(ctx.a.token,document.images[0].assetId).bytes,png);
  await assert.rejects(pc.workspace.websitePreview(input),{code:'website_source_changed'});
}));

async function adoptedGalleryWorkspace(ctx,scenario) {
  const append=scenario.startsWith('append-');
  const speciesId=ctx.local.species.slug,parentPath='/wildlife/island',pagePath=`${parentPath}/${speciesId}`;
  const url=`https://www.fnwildlifetravel.de${pagePath}`,collectionId='a'.repeat(24),sectionId='b'.repeat(24),browserTitle='Test-Art · FN Wildlife & Travel';
  const species=ctx.store.createObject(ctx.a.token,{kind:'species',id:speciesId,data:{type:'fn-species-record',schemaVersion:1,id:speciesId,
    input:{genus:'Testus',species:'fixture',german:'Test-Art'},generated:null,taxonomyOverride:null,assessmentBinding:null,
    assets:{assetName:'Test-Art',files:{},overrides:{},credits:null,portraitMetadata:null},
    editorial:{websiteUrl:url,sections:[],gallery:[],generalSectionId:null,embeddedGeneralText:null}}});
  ctx.local.species.dataSha256=speciesPageSourceHash(species.data);
  const gallery=(scenario==='partial'?[1,2,3]:[1,2]).map(number=>{
    const asset=`${String(number).repeat(8)}-abcd-4000-8000-112233445566`;
    const source=`https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210/${asset}/test-${number}.png`;
    return {item:{itemId:`public-usage-${number}`,source},cmsItemId:String(number).repeat(24),cmsAssetId:asset,
      photo:{id:`website-image-${fingerprint(source).slice(0,32)}`,source,
      alt:`Tierfoto ${number}`,caption:`Island ${number}`,attribution:'Eigene Aufnahme'},bytes:createTestPng(23+number,16)};
  });
  const hero={imageId:gallery[0].photo.id,x:0.2,y:0.6},overview={imageId:gallery[1].photo.id,x:0.4,y:0.5,text:'Kurztext auf Island'};
  const heroSource={source:gallery[0].photo.source,x:hero.x,y:hero.y};
  const regionOverview={url:new URL(parentPath,url).href,collectionId:'c'.repeat(24),...overview};
  const oldOrder=gallery.map(({item})=>item.itemId),desired=oldOrder.toReversed();
  const reads=[],reservations=[],native={writes:0,probes:0,inputs:0};
  const newPhotos=append?[1,2].map(number=>({id:`eigenes-neues-foto-${number}`,bytes:createTestPng(28+number,17),text:`Neues Galeriefoto ${number}`})):[];
  const added=[], publicRows=()=>[...gallery,...added], rowFor=itemId=>publicRows().find(({item})=>item.itemId===itemId);
  const control={order:oldOrder,changedBytes:false,changedUploadedBytes:false,bodyText:'Ein öffentlicher Fachtext.'};
  const section=()=>({heading:'Aussehen',level:4,blocks:[{type:'paragraph',text:control.bodyText}]});
  const currentArticle=()=>({url,parentPath,title:'Test-Art',introduction:[],sections:[section()],
    images:control.order.map(itemId=>rowFor(itemId).photo),presentation:{hero,overview:null},warnings:[]});
  let pilot=false;
  const cmsAdapter={
    pilotStatus(path){return {active:pilot&&path===pagePath,selectable:!pilot&&path===pagePath};},
    selectPilot(path){assert.equal(path,pagePath);pilot=true;},
    async reorderExistingGallery(plan,{beforeWrite,assertWritable,pageTitle}){
      native.writes++;
      assert.equal(pageTitle,browserTitle);
      assert.deepEqual(plan.order,desired);
      assert.deepEqual(plan.assets.map(({sha256:hash})=>hash),control.order.map(itemId=>sha256(gallery.find(({item})=>item.itemId===itemId).bytes)));
      const {phase,order,...scope}=websiteGalleryEditorScope(plan,'after');
      assert.equal(await beforeWrite(scope),true);
      assert.equal(await assertWritable(scope),true);
      if(scenario==='before-input')throw new Error('native editor closed before the first input');
      native.inputs++;
      if(scenario==='partial' && native.inputs===1) {
        control.order=[oldOrder[2],oldOrder[0],oldOrder[1]];
        throw new Error('native connection lost between confirmed drops');
      }
      control.order=order;
      if(scenario==='after-input')throw new Error('native acknowledgement was lost after the photos moved');
      return {...scope,phase,order};
    },
    async probeExistingGallery(target,{pageTitle}){
      native.probes++;
      assert.equal(pageTitle,browserTitle);
      assert.deepEqual(target.nativeGallery.items.map(({itemId})=>itemId),control.order);
      const items=target.nativeGallery.items.map(({itemId,source})=>{const row=rowFor(itemId); return {itemId,source,cmsItemId:row.cmsItemId,assetId:row.cmsAssetId};});
      return {pageId:collectionId,path:pagePath,sectionId,items};
    },
    ...(append&&{async appendExistingGallery(plan,{beforeWrite,assertWritable,pageTitle,readMedia,rememberUpload}){
      native.writes++;
      assert.equal(pageTitle,browserTitle);
      assert.equal(plan.showCaptions,true);
      assert.deepEqual(plan.target.nativeGallery.items,control.order.map(itemId=>rowFor(itemId).item));
      const scope={pageId:collectionId,path:pagePath,sectionId,planFingerprint:plan.planFingerprint},uploads=[];
      for(const addition of plan.additions) {
        const local=newPhotos.find(photo=>photo.id===addition.id);
        const bytes=await readMedia(addition.assetId);
        assert.deepEqual(bytes,local.bytes);
        assert.equal(await (uploads.length?assertWritable:beforeWrite)(scope),true);
        native.inputs++;
        const number=native.inputs+5,cmsItemId=String(number).repeat(24),cmsAssetId=`${String(number).repeat(8)}-abcd-4000-8000-112233445566`;
        const source=`https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210/${cmsAssetId}/${addition.fileName}`;
        const row={item:{itemId:`new-public-slot-${number}`,source},cmsItemId,cmsAssetId,
          photo:{id:`website-image-${fingerprint(source).slice(0,32)}`,source,alt:addition.alt,caption:addition.caption,attribution:''},bytes};
        added.push(row);control.order=[...control.order,row.item.itemId];
        if(scenario==='append-lost-ack'&&native.inputs===2) {
          row.photo.alt=addition.fileName;row.photo.caption='';
          throw new Error('native upload response was lost before the second image description');
        }
        const binding={usageId:addition.id,cmsItemId,cmsAssetId,sourceUrl:source,fileName:addition.fileName};
        assert.equal(await rememberUpload(scope,binding),true);uploads.push(binding);
        if(scenario==='append-partial'&&native.inputs===1)throw new Error('native connection lost after the first finished image');
      }
      const items=control.order.map(itemId=>{const {cmsItemId,cmsAssetId,item}=rowFor(itemId);return {cmsItemId,cmsAssetId,sourceUrl:item.source};});
      return {...scope,phase:'after',items,uploads};
    }}),
  };
  const pc=await ctx.connect({workspaceOptions:{cmsAdapter,
    mediaFacade:{async describe(context,id){return ctx.local.metadata.has(id)?ctx.local.authorities.mediaFacade.describe(context,id)
      :clientImageBase(await context.client.media.describeImage(id));},
    async read(context,id){return ctx.local.bytes.has(id)?ctx.local.authorities.mediaFacade.read(context,id)
      :(await context.client.media.readImage(id)).buffer;}},
    websiteReader:{
      async observe(){return clone({...currentArticle(),presentation:{hero,overview}});},
      async observeExistingTarget(id,address,{expectedPath,expectedCollectionId}){
        assert.equal(id,speciesId);assert.equal(address,url);assert.equal(expectedPath,pagePath);
        if(expectedCollectionId!==undefined)assert.equal(expectedCollectionId,collectionId);
        const current=section(),textBlocks=[{blockId:`block-${'d'.repeat(24)}`,observedMarkupSupported:true,
          blocks:[{type:'heading',level:4,text:current.heading},...current.blocks],markupFingerprint:fingerprint(current)}];
        const observed={url,collectionId,browserTitle,heroSource,textBlocks,observation:currentArticle()};
        return clone({...observed,fingerprint:fingerprint(observed),regionOverview,...(append&&{nativeGalleryShowCaptions:true}),
          nativeGallery:{sectionId,items:control.order.map(itemId=>rowFor(itemId).item)}});
      },
      async readImage(source,limit,variant){
        const image=publicRows().find(({photo})=>photo.source===source);
        assert.ok(image);assert.equal(limit,undefined);reads.push({source,variant});
        const changed=control.changedBytes&&image===gallery[1]||control.changedUploadedBytes&&added.includes(image);
        return changed?createTestPng(33,17):image.bytes;
      },
    },
  }});
  pc.settings.afterFetch=async(address,response)=>{
    if(String(address).endsWith('/website-text-reservation')&&response.ok)reservations.push(await response.clone().json());
    return response;
  };
  const {sourceScope}=await pc.workspace.list();
  const proposal=await pc.workspace.websitePreview({sourceScope,speciesId,draftId:null,expectedRevision:null});
  const adopted=await pc.workspace.websiteAdopt({sourceScope,speciesId,token:proposal.token,confirmed:true});
  assert.equal(reads.length,gallery.length);
  const additions=[];
  for(const photo of newPhotos) {
    const asset=await pc.client.media.importImage({buffer:photo.bytes,attribution:''});
    additions.push({id:photo.id,assetId:asset.id,alt:photo.text,caption:photo.text,decorative:false});
  }
  const edited=await pc.save(adopted,document=>{
    if(append) {
      document.images.push(...additions);
      document.presentation={hero:{imageId:additions[0].id,x:0.2,y:0.3},
        overview:{imageId:additions[1].id,x:0.6,y:0.4,text:'Spätere neue Regionskachel'}};
    } else document.images.reverse();
    for(const rubric of document.sections.filter(({kind})=>kind==='editorial'))if(rubric.blocks.length===0)
      rubric.blocks=[{type:'paragraph',text:'Geprüfter gemeinsamer Entwurf'}];
  });
  const ready=await pc.sync(edited), preview=await pc.workspace.preview(cmsDraftRequest(ready));
  assert.equal(preview.report.technicalReady,true,JSON.stringify(preview.report.findings));
  const localApproval=await pc.workspace.approve({...cmsDraftRequest(ready),previewId:preview.artifact.id,reportHash:preview.report.reportHash,
    review:{texts:true,images:true,layout:true},missingAltAcknowledged:[]});
  const approved=await pc.sync(localApproval);
  assert.equal(approved.sync.sharedApprovalConfirmed,true);
  return {pc,approved,native,reads,reservations,control,oldOrder,desired,newPhotos,added};
}

for(const scenario of ['completed','after-input','before-input']) {
  test(`existing gallery reorder keeps its shared approval, real reservation and personal receipt (${scenario})`,t=>scoped(t,async ctx=>{
    const {pc,approved,native,reads,reservations,control,oldOrder,desired}=await adoptedGalleryWorkspace(ctx,scenario);
    const request=readerInput(approved),{sourceScope,draftId}=request;
    const shared=ctx.store.getObject(ctx.a.token,'page',pageAuthoringObjectId(draftId));
    const compare=()=>pc.workspace.websiteUpdatePreview(request);
    assert.equal((await compare()).galleryReorder,undefined);
    await pc.workspace.selectSquarespacePilot({sourceScope,draftId,expectedRevision:request.expectedRevision});
    const stale=await compare(), latest=await compare();
    assert.equal(latest.galleryReorder.imageCount,2);
    assert.equal(reads.length,2);
    const apply={sourceScope,draftId,token:latest.galleryReorder.token,confirmed:true};
    await assert.rejects(pc.workspace.applyWebsiteGalleryReorder({...apply,confirmed:false}),{code:'confirmation_required'});
    await assert.rejects(pc.workspace.applyWebsiteGalleryReorder({...apply,token:stale.galleryReorder.token}),{code:'website_gallery_reorder_changed'});
    control.changedBytes=true;
    await assert.rejects(pc.workspace.applyWebsiteGalleryReorder(apply),{code:'website_gallery_reorder_image_changed'});
    assert.deepEqual(native,{writes:0,probes:0,inputs:0});
    assert.deepEqual(reservations,[]);
    control.changedBytes=false;
    let outcome=await pc.workspace.applyWebsiteGalleryReorder(apply);
    const started=outcome.dispatchId;
    assert.ok(started);
    const recheck={sourceScope,draftId,dispatchId:started};
    if(scenario!=='completed') {
      assert.equal(outcome.state,'check-required');
      assert.equal((await pc.workspace.get(draftId)).websiteGalleryTransfer.state,'check-required');
      pc.reopen();
      const oldText=control.bodyText;
      control.bodyText='Unabhängige öffentliche Änderung';
      assert.equal((await pc.workspace.recheckWebsiteGalleryReorder(recheck)).state,'check-required');
      assert.equal(native.probes,0);
      control.bodyText=oldText;
      outcome=await pc.workspace.recheckWebsiteGalleryReorder(recheck);
    }
    const expected=scenario==='before-input'?'unchanged':'published';
    assert.equal(outcome.state,expected);
    assert.deepEqual(control.order,expected==='published'?desired:oldOrder);
    assert.equal((await pc.workspace.applyWebsiteGalleryReorder(apply)).dispatchId,started);
    assert.equal((await pc.workspace.recheckWebsiteGalleryReorder(recheck)).state,expected);
    assert.deepEqual(native,{writes:1,probes:Number(scenario!=='completed'),inputs:Number(scenario!=='before-input')});
    assert.deepEqual(reservations.map(({state})=>state),['reserved','writing','writing',expected]);
    assert.ok(reservations.every(({operationId})=>operationId===apply.token));
    assert.equal(ctx.store.getObject(ctx.a.token,'page',shared.id).revision,shared.revision);
    const journal=ctx.local.open().scoped({origin:pc.origin,actorId:ctx.a.user.id});
    const transfer=journal.websiteGalleryTransfer(ctx.a.projectId,draftId,apply.token);
    assert.equal(transfer.dispatch.id,started);
    assert.equal(transfer.receipt.payload.state,expected);
    assert.equal(transfer.release.payload.receiptHash,transfer.receipt.payload.receiptHash);
    const serverFile=new DatabaseSync(ctx.project.filename,{readOnly:true});
    try {
      const reservation=JSON.parse(serverFile.prepare('SELECT value FROM meta WHERE key=?').get(`website_text_reservation:operation:${apply.token}`).value);
      assert.equal(reservation.state,expected);
      assert.equal(reservation.proofHash,transfer.receipt.payload.publicProof.proofHash);
    } finally { serverFile.close(); }
    inspect(ctx.local.filename,ctx.a.projectId);
  }));
}

test('a verified partial gallery reorder releases the shared reservation and the next explicit comparison finishes it',t=>scoped(t,async ctx=>{
  const {pc,approved,native,reservations,control,oldOrder,desired}=await adoptedGalleryWorkspace(ctx,'partial');
  const request=readerInput(approved),{sourceScope,draftId}=request;
  await pc.workspace.selectSquarespacePilot({sourceScope,draftId,expectedRevision:request.expectedRevision});
  pc.settings.afterFetch=async(address,response)=>{
    if(String(address).endsWith('/capabilities')&&response.ok) {
      const old=await response.json();delete old.websiteGalleryPartialReorder;return Response.json(old);
    }
    if(String(address).endsWith('/website-text-reservation')&&response.ok)reservations.push(await response.clone().json());
    return response;
  };
  assert.equal((await pc.workspace.websiteUpdatePreview(request)).galleryReorder,undefined);
  pc.settings.afterFetch=async(address,response)=>{
    if(String(address).endsWith('/website-text-reservation')&&response.ok)reservations.push(await response.clone().json());
    return response;
  };
  const first=(await pc.workspace.websiteUpdatePreview(request)).galleryReorder;
  assert.equal(first.imageCount,3);
  const apply=token=>pc.workspace.applyWebsiteGalleryReorder({sourceScope,draftId,token,confirmed:true});
  const started=await apply(first.token);
  assert.equal(started.state,'check-required');
  assert.deepEqual(control.order,[oldOrder[2],oldOrder[0],oldOrder[1]]);
  pc.reopen();
  const checked=await pc.workspace.recheckWebsiteGalleryReorder({sourceScope,draftId,dispatchId:started.dispatchId});
  assert.equal(checked.state,'partial');
  assert.equal(reservations.at(-1).state,'partial');
  assert.equal((await apply(first.token)).state,'partial');
  const rest=(await pc.workspace.websiteUpdatePreview(request)).galleryReorder;
  assert.notEqual(rest.token,first.token);
  assert.equal((await apply(rest.token)).state,'published');
  assert.deepEqual(control.order,desired);
  assert.deepEqual(native,{writes:2,probes:1,inputs:2});
  assert.deepEqual(reservations.map(({state})=>state),['reserved','writing','writing','partial','reserved','writing','writing','published']);
  inspect(ctx.local.filename,ctx.a.projectId);
}));

for(const scenario of ['append-completed','append-lost-ack','append-partial']) {
  test(`existing gallery append verifies approved bytes and can read back ${scenario}`,t=>scoped(t,async ctx=>{
    const {pc,approved,native,reads,reservations,control,oldOrder,newPhotos,added}=await adoptedGalleryWorkspace(ctx,scenario);
    const request=readerInput(approved),{sourceScope,draftId}=request;
    const shared=ctx.store.getObject(ctx.a.token,'page',pageAuthoringObjectId(draftId));
    const read=()=>pc.workspace.websiteUpdatePreview(request);
    assert.equal((await read()).galleryAppend,undefined);
    await pc.workspace.selectSquarespacePilot({sourceScope,draftId,expectedRevision:request.expectedRevision});
    const prior=await read(), latest=await read();
    assert.equal(latest.galleryAppend.imageCount,2);
    assert.equal(latest.galleryReorder,undefined);
    assert.ok(latest.changes.some(({id})=>id==='hero'));
    assert.ok(latest.changes.some(({id})=>id==='overview'));
    assert.equal(reads.length,2);
    const apply=token=>pc.workspace.applyWebsiteGalleryAppend({sourceScope,draftId,token,confirmed:true});
    await assert.rejects(pc.workspace.applyWebsiteGalleryAppend({sourceScope,draftId,token:latest.galleryAppend.token,confirmed:false}),{code:'confirmation_required'});
    await assert.rejects(apply(prior.galleryAppend.token),{code:'website_gallery_append_changed'});
    const token=latest.galleryAppend.token;
    control.changedBytes=true;
    await assert.rejects(apply(token),{code:'website_gallery_reorder_image_changed'});
    assert.equal(native.writes,0);
    assert.deepEqual(reservations,[]);
    control.changedBytes=false;
    const begun=await apply(token), recheck={sourceScope,draftId,dispatchId:begun.dispatchId};
    assert.ok(begun.dispatchId);
    assert.deepEqual(control.order.slice(0,2),oldOrder);
    const transferFor=operationId=>ctx.local.open().scoped({origin:pc.origin,actorId:ctx.a.user.id}).websiteGalleryAppendTransfer(ctx.a.projectId,draftId,operationId);
    let first=begun;
    if(scenario!=='append-completed') {
      assert.equal(begun.state,'check-required');
      assert.equal(transferFor(token).uploads.length,1);
      pc.reopen();
      if(scenario==='append-lost-ack') {
        const pendingGallery=()=>pc.workspace.recheckWebsiteGalleryAppend(recheck);
        assert.equal((await pendingGallery()).state,'check-required');
        assert.equal(transferFor(token).uploads.length,1);
        added[1].photo.alt=newPhotos[1].text;
        added[1].photo.caption=newPhotos[1].text;
        const changedSource=added[1].item.source,lastRead=reads.length;
        control.changedUploadedBytes=true;
        assert.equal((await pendingGallery()).state,'check-required');
        assert.ok(reads.slice(lastRead).some(item=>item.source===changedSource));
        assert.equal(transferFor(token).uploads.length,1);
        control.changedUploadedBytes=false;
      }
      first=await pc.workspace.recheckWebsiteGalleryAppend(recheck);
    }
    const partial=scenario==='append-partial',expected=partial?'partial':'published';
    assert.equal(first.state,expected);
    assert.equal((await apply(token)).dispatchId,begun.dispatchId);
    assert.equal((await pc.workspace.recheckWebsiteGalleryAppend(recheck)).state,expected);
    assert.equal(native.writes,1);
    assert.equal(native.inputs,partial?1:2);
    const transfer=transferFor(token);
    assert.equal(transfer.uploads.length,partial?1:2);
    assert.equal(transfer.receipt.payload.state,expected);
    assert.equal(transfer.release.payload.receiptHash,transfer.receipt.payload.receiptHash);
    assert.equal(reservations.at(-1).state,expected);
    const serverFile=new DatabaseSync(ctx.project.filename,{readOnly:true});
    try {
      const reservation=JSON.parse(serverFile.prepare('SELECT value FROM meta WHERE key=?').get(`website_text_reservation:operation:${token}`).value);
      assert.equal(reservation.state,expected);
      assert.equal(reservation.proofHash,transfer.receipt.payload.publicProof.proofHash);
    } finally { serverFile.close(); }
    if(partial) {
      const remaining=(await read()).galleryAppend;
      assert.equal(remaining.imageCount,1);
      assert.equal((await apply(remaining.token)).state,'published');
      assert.equal(native.writes,2);
      assert.equal(native.inputs,2);
    }
    assert.deepEqual(added.map(row=>row.photo.alt),newPhotos.map(photo=>photo.text));
    assert.equal((await read()).galleryAppend,undefined);
    assert.equal(ctx.store.getObject(ctx.a.token,'page',shared.id).revision,shared.revision);
    inspect(ctx.local.filename,ctx.a.projectId);
  }));
}

function independentPage(ctx,pc,edit) {
  const repo=ctx.local.open().scoped({origin:pc.origin,actorId:ctx.a.user.id}),prior=repo.read(ctx.a.projectId,'page-a'),document=clone(prior.document);
  edit(document);return repo.commit({projectId:ctx.a.projectId,actorId:ctx.a.user.id,id:prior.id,expectedRevision:prior.revision,
    mutationId:randomUUID(),intentHash:fingerprint({independent:randomUUID()}),document}).draft;
}

test('reader adoption: exact synced preview stages one private species draft with rich data and never syncs or approves it',t=>scoped(t,async ctx=>{
  const source=readerSource(ctx),pc=await ctx.connect();let view=await pc.create();
  const editorialId=view.draft.document.sections.find(value=>value.kind==='editorial').id;
  view=await pc.save(view,document=>{document.title='Menschlich geprüfter Seitentitel';document.galleryRequested=false;
    document.introduction=[{type:'paragraph',text:'Eigene Einleitung'}];
    const section=document.sections.find(value=>value.id===editorialId);
    section.blocks=[{type:'heading',level:5,text:'Eigene Zwischenüberschrift'},{type:'bullet-list',items:['Erster Punkt','Zweiter Punkt']}];
    section.sources=[{id:'own-source',label:'Bewusst gewählte Fachquelle',url:'https://example.org/source'}];});
  view=await pc.sync(view);const posts=changePosts(pc),localRevision=view.draft.revision,server=ctx.store.getObject(ctx.a.token,'species',source.speciesObject.id);
  let innerToken;pc.faults.set('previewPageEditorial',{after(result){innerToken=result.token;}});
  const preview=await pc.workspace.readerPreview(readerInput(view));
  assert.equal(preview.sourceScope,view.sourceScope);assert.equal(preview.draftId,'page-a');assert.notEqual(preview.token,innerToken);
  assert.deepEqual(preview.beforeEditorial,server.data.editorial);assert.equal(preview.proposedEditorial.title,view.draft.document.title);
  assert.deepEqual(preview.proposedEditorial.introduction,view.draft.document.introduction);
  assert.deepEqual(preview.proposedEditorial.sections.find(value=>value.kind==='editorial').blocks,view.draft.document.sections.find(value=>value.kind==='editorial').blocks);
  assert.equal(preview.readerApproved,false);assert.equal(preview.externalPublication,'not-performed');
  assert.ok(Date.parse(preview.expiresAt)>Date.now());assert.ok(Date.parse(preview.expiresAt)<=Date.now()+10*60*1000);
  assert.equal((await pc.client.status()).pending,0);assert.equal(changePosts(pc),posts);
  const result=await pc.workspace.readerAdopt(adoptionInput(view,preview));
  assert.deepEqual(Object.keys(result).sort(),['changeId','draftId','externalPublication','queued','readerApproved','sourceScope','speciesId'].sort());
  assert.equal(result.queued,true);assert.equal(result.speciesId,source.speciesObject.id);assert.equal(result.readerApproved,false);
  const staged=await pc.client.getObject('species',result.speciesId);assert.equal(staged.localPending,true);assert.equal(staged.data.schemaVersion,2);
  assert.deepEqual(staged.data.editorial,preview.proposedEditorial);assert.equal((await pc.client.status()).pending,1);
  assert.equal(ctx.store.getObject(ctx.a.token,'species',result.speciesId).revision,server.revision);
  assert.equal((await pc.workspace.get('page-a')).draft.revision,localRevision);assert.equal(changePosts(pc),posts);
  await assert.rejects(pc.workspace.readerAdopt(adoptionInput(view,preview)),error=>error.code==='reader_preview_required');
  await assert.rejects(pc.workspace.readerPreview(readerInput(view)),error=>error.code==='pending_review');
}));

test('reader adoption: a bound desktop rubric choice preserves the source structure and the other rubric statuses',t=>scoped(t,async ctx=>{
  const source=readerSource(ctx), prior=source.speciesObject;
  const data=clone(prior.data);
  data.editorialRubrics={appearance:{state:'active',text:'Direkt gepflegter Bestandstext'},habitat:{state:'missing',text:'Redaktioneller Hinweis'}};
  const base=ctx.store.submitChange(ctx.a.token,{kind:'species',id:prior.id,baseRevision:prior.revision,changeId:randomUUID(),data}).object;
  const pc=await ctx.connect(),created=await pc.create();
  const blocks=[{type:'paragraph',text:'Geprüfter Seitenabsatz'},{type:'bullet-list',items:['Geprüfter Listenpunkt']}];
  const saved=await pc.save(created,document=>{document.sections.find(section=>section.id==='appearance').blocks=blocks;});
  const view=await pc.sync(saved),preview=await pc.workspace.readerPreview(readerInput(view));
  assert.equal(preview.rubricChoicesAvailable,true);
  assert.deepEqual(preview.rubricComparisons.map(row=>[row.id,row.state,row.requiresChoice]),[['appearance','active',true],['habitat','missing',false]]);
  const result=await pc.workspace.readerAdopt({...adoptionInput(view,preview),rubricChoices:{appearance:'use-page'}});
  assert.equal(result.queued,true);
  const staged=await pc.client.getObject('species',prior.id);
  assert.deepEqual(staged.data.editorial.sections.find(section=>section.id==='appearance').blocks,blocks);
  assert.deepEqual(staged.data.editorialRubrics,{habitat:data.editorialRubrics.habitat});
  assert.equal(ctx.store.getObject(ctx.a.token,'species',prior.id).revision,base.revision);
}));

test('reader adoption: pending local frames, stale display CAS and unconfirmed core successors stop before any client preview',t=>scoped(t,async ctx=>{
  readerSource(ctx);const pc=await ctx.connect();let view=await pc.create();const base=clone(view);
  await assert.rejects(pc.workspace.readerPreview({...readerInput(view),expectedRevision:fingerprint('stale core')}),error=>error.code==='draft_conflict');
  await assert.rejects(pc.workspace.readerPreview({...readerInput(view),expectedBindingRevision:fingerprint('stale link')}),error=>error.code==='workspace_conflict');
  view=await pc.save(view,document=>{document.title='Noch nicht abgeglichene Änderungen';});
  await assert.rejects(pc.workspace.readerPreview(readerInput(view)),error=>error.code==='shared_page_unconfirmed');
  assert.ok(!pc.calls.includes('previewPageEditorial'));view=await pc.sync(view);
  independentPage(ctx,pc,document=>{document.title='Nur eigener neuer SQLite-Kernstand';});
  const current=await pc.workspace.get('page-a');assert.equal(current.sync.localPending,true);
  await assert.rejects(pc.workspace.readerPreview(readerInput(current)),error=>error.code==='shared_page_unconfirmed');
  assert.ok(!pc.calls.includes('previewPageEditorial'));assert.notEqual(current.draft.revision,base.draft.revision);
}));

test('reader adoption: shared-source drift between local confirmation and fresh client preview never returns an applicable wrapper token',t=>scoped(t,async ctx=>{
  readerSource(ctx);const pc=await ctx.connect(),view=await pc.create(),server=ctx.store.getObject(ctx.a.token,'page',pageAuthoringObjectId('page-a'));
  pc.faults.set('previewPageEditorial',{after(result){result.sourceBindings.page.imagesHash=fingerprint('a different image binding');}});
  await assert.rejects(pc.workspace.readerPreview(readerInput(view)),error=>error.code==='editorial_adoption_changed');pc.faults.delete('previewPageEditorial');
  const document=clone(server.data.document);document.title='Inzwischen serverseitig geändert';
  const data=encodePageAuthoringDraft({id:'page-a',revision:fingerprint('foreign page successor'),document});
  ctx.store.submitChange(ctx.b.token,{changeId:randomUUID(),kind:'page',id:server.id,baseRevision:server.revision,data});
  await assert.rejects(pc.workspace.readerPreview(readerInput(view)),error=>error.code==='editorial_adoption_changed');
  assert.equal((await pc.client.status()).pending,0);assert.ok(!pc.calls.includes('adoptPageEditorial'));
  assert.equal((await pc.workspace.get('page-a')).draft.revision,view.draft.revision);
  const conflicted=await pc.save(view,local=>{local.title='Eigene konfliktbehaftete Seitenfassung';});
  assert.equal(conflicted.sync.state,'conflict');
  await assert.rejects(pc.workspace.readerPreview(readerInput(conflicted)),error=>error.code==='shared_page_unconfirmed');
  assert.equal((await pc.workspace.get('page-a')).draft.revision,conflicted.draft.revision);
}));

test('reader adoption: a concurrent local revision or baseline change while preview is delayed preserves both states and rejects the result',t=>scoped(t,async ctx=>{
  readerSource(ctx);const pc=await ctx.connect();let view=await pc.create();
  pc.faults.set('previewPageEditorial',{after(){independentPage(ctx,pc,document=>{document.title='Neuere lokale Fassung während Vorschau';});}});
  await assert.rejects(pc.workspace.readerPreview(readerInput(view)),error=>error.code==='draft_conflict');
  view=await pc.sync(await pc.workspace.get('page-a'));assert.equal(view.sync.state,'synced');
  pc.faults.set('previewPageEditorial',{after(){const repo=ctx.local.open().scoped({origin:pc.origin,actorId:ctx.a.user.id}),link=repo.workspaceLink(ctx.a.projectId,'page-a');
    repo.putWorkspaceLink({projectId:ctx.a.projectId,draftId:'page-a',expectedBindingRevision:link.bindingRevision,binding:{...link.binding,errorCode:'concurrent_read'}});}});
  await assert.rejects(pc.workspace.readerPreview(readerInput(view)),error=>error.code==='workspace_conflict');
  assert.equal((await pc.client.status()).pending,0);assert.ok(!pc.calls.includes('adoptPageEditorial'));
  assert.equal((await pc.workspace.get('page-a')).draft.document.title,'Neuere lokale Fassung während Vorschau');
}));

test('reader adoption: wrapper token cannot cross page, person, role or expiry and cannot survive close/reopen',t=>scoped(t,async ctx=>{
  readerSource(ctx);let time=Date.now();const pc=await ctx.connect({workspaceOptions:{clock:()=>time}});let view=await pc.create();await pc.create('page-b','/wildlife/afrika');
  let preview=await pc.workspace.readerPreview(readerInput(view));
  await assert.rejects(pc.workspace.readerAdopt({...adoptionInput(view,preview),draftId:'page-b'}),error=>error.code==='reader_preview_required');
  preview=await pc.workspace.readerPreview(readerInput(view));time+=10*60*1000+1;
  await assert.rejects(pc.workspace.readerAdopt(adoptionInput(view,preview)),error=>error.code==='reader_preview_required');time=Date.now();
  preview=await pc.workspace.readerPreview(readerInput(view));await pc.workspace.close();pc.reopen();
  await assert.rejects(pc.workspace.readerAdopt(adoptionInput(view,preview)),error=>error.code==='reader_preview_required');
  preview=await pc.workspace.readerPreview(readerInput(view));
  ctx.store.updateUser(ctx.b.token,ctx.a.user.id,{expectedVersion:ctx.a.user.version,role:'publisher'});await pc.client.refresh();
  await assert.rejects(pc.workspace.readerAdopt(adoptionInput(view,preview)),error=>error.code==='workspace_changed');
  view=await pc.workspace.get('page-a');preview=await pc.workspace.readerPreview(readerInput(view));
  await pc.client.connect({baseUrl:pc.origin,username:ctx.b.user.username,password:ctx.project.password});
  await assert.rejects(pc.workspace.readerAdopt(adoptionInput(view,preview)),error=>error.code==='workspace_changed');
  assert.ok(!pc.calls.includes('adoptPageEditorial'));assert.equal((await pc.client.status()).pending,0);
}));

test('reader adoption: changed identity during a delayed real preview and changed project permissions cannot expose an earlier review',t=>scoped(t,async ctx=>{
  readerSource(ctx);const pc=await ctx.connect(),view=await pc.create();
  pc.faults.set('previewPageEditorial',{after:()=>pc.client.connect({baseUrl:pc.origin,username:ctx.b.user.username,password:ctx.project.password})});
  await assert.rejects(pc.workspace.readerPreview(readerInput(view)),error=>error.code==='workspace_changed');
  await pc.client.connect({baseUrl:pc.origin,username:ctx.a.user.username,password:ctx.project.password});pc.faults.delete('previewPageEditorial');
  const denied=createExplorerPageWorkspace({withClient:callback=>pc.withClient((client,state)=>callback(client,{...state,
    permissions:{...state.permissions,canEdit:false}})),repository:ctx.local.repository,...ctx.local.authorities});
  await assert.rejects(denied.readerPreview(readerInput(view)),error=>error.code==='forbidden');await denied.close();
  const appRead=createExplorerPageWorkspace({withClient:callback=>pc.withClient((client,state)=>callback(client,{...state,editMode:false})),
    repository:ctx.local.repository,...ctx.local.authorities});
  await assert.rejects(appRead.readerPreview(readerInput(view)),error=>error.code==='forbidden');await appRead.close();
  ctx.store.updateUser(ctx.b.token,ctx.a.user.id,{expectedVersion:ctx.a.user.version,role:'reader'});await pc.client.refresh();
  await assert.rejects(pc.workspace.readerPreview(readerInput(view)),error=>error.code==='forbidden');
  assert.equal((await pc.client.status()).pending,0);assert.ok(!pc.calls.includes('adoptPageEditorial'));
}));

test('reader adoption: a new local page before the acceptance stops staging; a second writer after staging is returned honestly without leaking species data',t=>scoped(t,async ctx=>{
  readerSource(ctx);const pc=await ctx.connect();let view=await pc.create(),preview=await pc.workspace.readerPreview(readerInput(view));
  independentPage(ctx,pc,document=>{document.title='Vor dem Klick neuere eigene Seitenfassung';});
  await assert.rejects(pc.workspace.readerAdopt(adoptionInput(view,preview)),error=>error.code==='draft_conflict');
  assert.equal((await pc.client.status()).pending,0);assert.ok(!pc.calls.includes('adoptPageEditorial'));
  view=await pc.sync(await pc.workspace.get('page-a'));preview=await pc.workspace.readerPreview(readerInput(view));let later;
  pc.faults.set('adoptPageEditorial',{after(){later=independentPage(ctx,pc,document=>{document.title='Nach Stage neuere eigene Seitenfassung';});}});
  const posts=changePosts(pc),result=await pc.workspace.readerAdopt(adoptionInput(view,preview));
  assert.equal(result.queued,true);assert.equal(result.localPageChanged,true);assert.equal(result.sourceScope,view.sourceScope);assert.equal(result.draftId,'page-a');
  assert.equal(result.readerApproved,false);assert.equal(result.externalPublication,'not-performed');assert.match(result.message,/vorgemerkt/);
  assert.equal(Object.hasOwn(result,'object'),false);assert.equal(Object.hasOwn(result,'data'),false);
  const current=await pc.workspace.get('page-a');assert.equal(current.draft.revision,later.revision);assert.equal(current.sync.localPending,true);
  const staged=await pc.client.getObject('species',ctx.local.species.slug);assert.equal(staged.data.editorial.title,view.draft.document.title);
  assert.notEqual(staged.data.editorial.title,current.draft.document.title);assert.equal((await pc.client.status()).pending,1);assert.equal(changePosts(pc),posts);
}));

test('reader adoption: lost stage acknowledgement consumes the wrapper and never repeats an already queued change',t=>scoped(t,async ctx=>{
  readerSource(ctx);const pc=await ctx.connect(),view=await pc.create(),preview=await pc.workspace.readerPreview(readerInput(view));
  pc.faults.set('adoptPageEditorial',{after(){throw new Error('lost local stage acknowledgement');}});
  await assert.rejects(pc.workspace.readerAdopt(adoptionInput(view,preview)),/lost local stage acknowledgement/);
  assert.equal((await pc.client.status()).pending,1);const called=pc.calls.filter(method=>method==='adoptPageEditorial').length;
  await assert.rejects(pc.workspace.readerAdopt(adoptionInput(view,preview)),error=>error.code==='reader_preview_required');
  await assert.rejects(pc.workspace.readerPreview(readerInput(view)),error=>error.code==='pending_review');
  assert.equal(pc.calls.filter(method=>method==='adoptPageEditorial').length,called);assert.equal(changePosts(pc),0);
}));

test('reader adoption: 64 RAM previews are bounded before another client request and a close rejects an already accepted delayed preview',t=>scoped(t,async ctx=>{
  readerSource(ctx);const pc=await ctx.connect(),view=await pc.create();
  for(let index=0;index<64;index++)await pc.workspace.readerPreview(readerInput(view));
  assert.equal(pc.calls.filter(method=>method==='previewPageEditorial').length,64);
  await assert.rejects(pc.workspace.readerPreview(readerInput(view)),error=>error.code==='reader_preview_limit');
  assert.equal(pc.calls.filter(method=>method==='previewPageEditorial').length,64);assert.equal(changePosts(pc),0);
  await pc.workspace.close();pc.reopen();await pc.client.connect({baseUrl:pc.origin,username:ctx.a.user.username,password:ctx.project.password});
  let entered,release;const gate=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  pc.faults.set('previewPageEditorial',{after(){entered();return gate;}});
  const opening=pc.workspace.readerPreview(readerInput(view)),rejected=assert.rejects(opening,error=>error.code==='workspace_closed');await started;
  let closed=false;const closing=pc.workspace.close().then(()=>{closed=true;});await Promise.resolve();assert.equal(closed,false);
  release();await rejected;await closing;assert.equal(closed,true);assert.equal((await pc.client.status()).pending,0);
  await assert.rejects(pc.workspace.readerAdopt({sourceScope:view.sourceScope,draftId:'page-a',token:randomUUID()}),error=>error.code==='workspace_closed');
}));

test('reader adoption: an exactly imported page uses its actual remote data revision, not the newly assigned personal journal revision',t=>scoped(t,async ctx=>{
  readerSource(ctx);const one=await ctx.connect(),original=await one.create(),two=await ctx.connect({user:ctx.b}),list=await two.workspace.list();
  const imported=await two.workspace.refreshFromProject({sourceScope:list.sourceScope,draftId:'page-a',mutationId:randomUUID()});
  assert.notEqual(imported.draft.revision,original.draft.revision);assert.deepEqual(imported.draft.document,original.draft.document);
  const preview=await two.workspace.readerPreview(readerInput(imported));assert.equal(preview.sourceScope,imported.sourceScope);
  assert.equal((await two.client.status()).pending,0);assert.equal(changePosts(two),0);
  const result=await two.workspace.readerAdopt(adoptionInput(imported,preview));assert.equal(result.queued,true);
  assert.equal((await two.client.status()).pending,1);assert.equal(changePosts(two),0);assert.equal((await one.client.status()).pending,0);
  assert.equal((await two.client.getObject('species',ctx.local.species.slug)).data.editorial.sourceBindings.page.dataRevision,original.draft.revision);
}));

test('reader adoption: an imported fresh Authority snapshot stays local-only until explicit sync confirms its exact changed document',t=>scoped(t,async ctx=>{
  readerSource(ctx);const one=await ctx.connect(),original=await one.create(),two=await ctx.connect({user:ctx.b}),list=await two.workspace.list();
  ctx.local.species.runtimeReady=true;
  let view=await two.workspace.refreshFromProject({sourceScope:list.sourceScope,draftId:'page-a',mutationId:randomUUID()});
  assert.equal(view.draft.document.species.runtimeReady,true);assert.equal(view.remote.data.document.species.runtimeReady,false);
  assert.equal(view.sync.state,'local-only');assert.equal(view.sync.localPending,true);assert.equal(view.sync.hasNewerLocalChanges,true);
  assert.equal((await two.client.status()).pending,0);assert.equal(changePosts(two),0);
  await assert.rejects(two.workspace.readerPreview(readerInput(view)),error=>error.code==='shared_page_unconfirmed');
  const imported=view.draft.revision;two.reopen();view=await two.workspace.get('page-a');assert.equal(view.sync.state,'local-only');
  assert.equal(ctx.local.repository.workspacePendingState().localOnly,1);view=await two.sync(view);
  assert.equal(view.draft.revision,imported);assert.equal(view.sync.state,'synced');assert.equal(view.sync.localPending,false);assert.equal(changePosts(two),1);
  const server=ctx.store.getObject(ctx.a.token,'page',pageAuthoringObjectId('page-a'));
  assert.equal(server.data.document.species.runtimeReady,true);assert.equal(server.data.revision,imported);assert.notEqual(server.data.revision,original.draft.revision);
  assert.ok((await two.workspace.readerPreview(readerInput(view))).token);assert.equal((await two.client.status()).pending,0);
}));
