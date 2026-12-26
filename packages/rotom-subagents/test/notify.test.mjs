// Completion previews: bounded text into the parent, the full text in a private file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {probePiVersion} from '../../../rotom/runtime/verify-pi-runtime.mjs';
import {snapshot} from '../scripts/source.mjs';

const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'rotom-notify-unit-')));
const source=snapshot(root),load=file=>import(pathToFileURL(path.join(source,file)));
const pi=await probePiVersion({executable:process.env.ROTOM_PI??process.env.ROTOM_VERIFIED_PI_EXECUTABLE});
const parentURL=pathToFileURL(path.join(pi.packageRoot,'package.json')).href;
registerHooks({resolve(specifier,ctx,next){return next(specifier,specifier.startsWith('@earendil-works/')?{...ctx,parentURL}:ctx)}});
const base=path.join(root,'store');
const {initializeExecutionStore}=await load('src/shared/execution-store.ts');
initializeExecutionStore(base);
Object.assign(process.env,{HOME:root,PI_SUBAGENTS_TEMP_ROOT:base,PI_SUBAGENTS_EXECUTION_SCOPE:'owned-process-groups-v2'});
const {EXECUTION_STORE}=await load('src/shared/types.ts');
const {boundCompletionPreview,buildCompletionDetails,formatSingleCompletion,parseSubagentNotifyContent,COMPLETION_PREVIEW_MAX_BYTES,COMPLETION_OUTPUT_RETENTION_MS}=await load('src/runs/background/notify.ts');
const registerSubagentNotify=(await load('src/runs/background/notify.ts')).default;

test('short completions pass through unchanged and write no file',()=>{
 const dir=path.join(root,'short');
 assert.equal(boundCompletionPreview('done',  'r1',{outputDir:dir}),'done');
 const exact='x'.repeat(COMPLETION_PREVIEW_MAX_BYTES);
 assert.equal(boundCompletionPreview(exact,'r1',{outputDir:dir}),exact);
 assert.equal(fs.existsSync(dir),false);
});

test('long completions keep head and tail, mark incompleteness and save the full text privately',()=>{
 const dir=path.join(root,'long');
 const full=`HEAD-${'a'.repeat(20000)}${'é'.repeat(3000)}-TAIL`;
 const preview=boundCompletionPreview(full,'run/../id',{outputDir:dir});
 assert.ok(Buffer.byteLength(preview,'utf8')<COMPLETION_PREVIEW_MAX_BYTES+600,'preview stays near the bound');
 assert.ok(preview.startsWith('HEAD-'));
 assert.ok(preview.endsWith('-TAIL'));
 assert.doesNotMatch(preview,/�/u,'multi-byte characters are not split');
 assert.match(preview,/This is not the complete result/u);
 const saved=preview.match(/saved at (\S+);/u)?.[1];
 assert.ok(saved,'preview names the saved file');
 assert.equal(path.dirname(saved),dir);
 assert.doesNotMatch(path.basename(saved),/[\/\\]/u,'run id cannot introduce a path separator');
 assert.equal(fs.readFileSync(saved,'utf8'),full);
 assert.equal(fs.statSync(saved).mode&0o777,0o600);
 assert.equal(fs.statSync(dir).mode&0o777,0o700);
});

test('an unwritable destination still bounds the text and says the full output is unavailable',()=>{
 const target=path.join(root,'elsewhere');fs.mkdirSync(target);
 const link=path.join(root,'link');fs.symlinkSync(target,link);
 const preview=boundCompletionPreview('z'.repeat(20000),'r2',{outputDir:link});
 assert.match(preview,/could not be saved/u);
 assert.deepEqual(fs.readdirSync(target),[]);
 assert.ok(Buffer.byteLength(preview,'utf8')<COMPLETION_PREVIEW_MAX_BYTES+600);
});

test('completion details default to the private execution store and stay parseable',()=>{
 const details=buildCompletionDetails({id:'abc',agent:'scout',success:true,summary:'y'.repeat(30000)});
 assert.equal(details.status,'completed');
 const saved=details.resultPreview.match(/saved at (\S+);/u)?.[1];
 assert.ok(saved?.startsWith(path.join(EXECUTION_STORE.root,'completion-output')+path.sep));
 const parsed=parseSubagentNotifyContent(formatSingleCompletion(details));
 assert.equal(parsed.agent,'scout');
 assert.match(parsed.resultPreview,/not the complete result/u);
 const paused=buildCompletionDetails({id:'p',agent:'worker',success:false,exitCode:1,summary:`Paused after interrupt. ${'q'.repeat(30000)}`});
 assert.equal(paused.status,'paused','status is derived from the raw summary');
});

test('saving a full output prunes saved files older than the retention window, and nothing else',()=>{
 const dir=path.join(root,'retention');fs.mkdirSync(dir,{mode:0o700});
 const now=Date.now(),old=path.join(dir,'old.md'),fresh=path.join(dir,'fresh.md'),other=path.join(dir,'keep.txt'),linked=path.join(dir,'link.md');
 for(const file of [old,fresh,other])fs.writeFileSync(file,'x');
 const outside=path.join(root,'outside.md');fs.writeFileSync(outside,'x');fs.symlinkSync(outside,linked);
 const past=(now-COMPLETION_OUTPUT_RETENTION_MS-60000)/1000;
 for(const file of [old,other,outside])fs.utimesSync(file,past,past);
 fs.lutimesSync(linked,past,past);
 boundCompletionPreview('w'.repeat(20000),'r3',{outputDir:dir,now:()=>now});
 assert.equal(fs.existsSync(old),false,'expired saved output is removed');
 assert.ok(fs.existsSync(fresh));assert.ok(fs.existsSync(other),'non-.md files are not touched');
 assert.ok(fs.lstatSync(linked).isSymbolicLink(),'links are never followed or removed');assert.ok(fs.existsSync(outside));
});

test('completion details carry proven correlation and never let a placeholder title through',()=>{
 const details=buildCompletionDetails({id:'abc',runId:'run-9',attemptId:'attempt-9',agent:'scout',label:'[prompt redacted]',displayTitle:'Recon',success:true,summary:'done'});
 assert.equal(details.runId,'run-9');
 assert.equal(details.attemptId,'attempt-9');
 assert.equal(details.displayTitle,'Recon');
 assert.equal(details.agentName,'scout');
 const noTitle=buildCompletionDetails({id:'abc',agent:'scout',label:'[prompt redacted]',success:true,summary:'done'});
 assert.equal(noTitle.displayTitle,'scout','a redacted placeholder falls back to the role name');
 assert.equal(noTitle.agentName,'scout');
 const chain=buildCompletionDetails({id:'abc',agent:'chain:scout->builder',displayTitle:'Recon',results:[{agent:'scout'},{agent:'builder'}],success:true,summary:'done'});
 assert.equal(chain.agentName,'scout','a composite chain label is not one agent role');
 assert.equal(chain.displayTitle,'Recon','the durable result title wins');
 const chainLabel=buildCompletionDetails({id:'abc',agent:'chain:scout->builder',label:'parallel:scout+builder',results:[{agent:'scout'},{agent:'builder'}],success:true,summary:'done'});
 assert.equal(chainLabel.agentName,'scout');
 assert.equal(chainLabel.displayTitle,'scout','a composite label falls back to the proven role, not the chain string');
 const explicitLabel=buildCompletionDetails({id:'abc',agent:'chain:scout->builder',label:'Release check',success:true,summary:'done'});
 assert.equal(explicitLabel.displayTitle,'Release check','an explicit label is kept as the title');
 assert.equal('agentName' in explicitLabel,false);
 const noAttempt=buildCompletionDetails({id:'abc',agent:'scout',success:true,summary:'done'});
 assert.equal('attemptId' in noAttempt,false,'an unproven attempt stays absent');
});

test('notifications attach run, attempt and title correlation to single and grouped details',async()=>{
 const sent=[];
 const pi={events:{on:()=>()=>{}},sendMessage:(message,options)=>sent.push({message,options})};
 const session='sess-correlate', owner='owner-correlate';
 const notifier=registerSubagentNotify(pi,{currentSessionId:session,completionOwnerId:owner},{batchConfig:{debounceMs:5,maxWaitMs:20}});
 const base={sessionId:session,completionOwnerId:owner,source:'async',success:true,state:'complete',triggerTurn:false,summary:'RESULT-BODY'};
 try{
  assert.equal(await notifier.deliver({...base,id:'run-a',runId:'run-a',attemptId:'attempt-a',agent:'scout',displayTitle:'Recon'}),true);
  await new Promise((resolve)=>setTimeout(resolve,40));
  assert.equal(sent.length,1);
  assert.equal(sent[0].message.details.runId,'run-a');
  assert.equal(sent[0].message.details.attemptId,'attempt-a');
  assert.equal(sent[0].message.details.displayTitle,'Recon');
  assert.equal(sent[0].message.details.agent,'scout');
  assert.equal(sent[0].message.details.agentName,'scout');
  const delivered=await Promise.all([
   notifier.deliver({...base,id:'run-b',runId:'run-b',attemptId:'attempt-b',agent:'worker',summary:'BODY-B'}),
   notifier.deliver({...base,id:'run-c',runId:'run-c',attemptId:'attempt-c',agent:'builder',displayTitle:'Build step',summary:'BODY-C'}),
  ]);
  assert.deepEqual(delivered,[true,true]);
  await new Promise((resolve)=>setTimeout(resolve,40));
  const grouped=sent[1].message;
  assert.equal(grouped.customType,'subagent-notify');
  assert.deepEqual(grouped.details.items.map((item)=>({runId:item.runId,attemptId:item.attemptId,agent:item.agent,agentName:item.agentName,displayTitle:item.displayTitle})),[
   {runId:'run-b',attemptId:'attempt-b',agent:'worker',agentName:'worker',displayTitle:'worker'},
   {runId:'run-c',attemptId:'attempt-c',agent:'builder',agentName:'builder',displayTitle:'Build step'},
  ]);
  assert.equal(grouped.details.items.some((item)=>'resultPreview' in item||'summary' in item),false,'grouped details carry correlation only');
 }finally{notifier.dispose();}
});

test('detached foreground children keep child identity and independent full-output files',()=>{
 const dir=path.join(root,'detached-children'),now=1_700_000_000_000;
 const fullA=`A-HEAD-${'a'.repeat(20000)}-A-TAIL`,fullB=`B-HEAD-${'b'.repeat(20000)}-B-TAIL`;
 const first=buildCompletionDetails({id:'parent:0',runId:'parent',agent:'scout',source:'foreground',success:true,summary:fullA},{outputDir:dir,now:()=>now});
 const second=buildCompletionDetails({id:'parent:1',runId:'parent',agent:'builder',source:'foreground',success:true,summary:fullB},{outputDir:dir,now:()=>now});
 assert.equal(first.runId,'parent');assert.equal(first.childId,'parent:0');
 assert.equal(second.runId,'parent');assert.equal(second.childId,'parent:1');
 const firstSaved=first.resultPreview.match(/saved at (\S+);/u)?.[1];
 const secondSaved=second.resultPreview.match(/saved at (\S+);/u)?.[1];
 assert.ok(firstSaved&&secondSaved);
 assert.notEqual(firstSaved,secondSaved,'sibling children sharing a run id do not collide in one millisecond');
 assert.match(path.basename(firstSaved),/parent_0/u);
 assert.match(path.basename(secondSaved),/parent_1/u);
 assert.equal(fs.readFileSync(firstSaved,'utf8'),fullA);
 assert.equal(fs.readFileSync(secondSaved,'utf8'),fullB);
});

test('foreground notifications keep the parent run id and each child id distinct',async()=>{
 const sent=[];
 const pi={events:{on:()=>()=>{}},sendMessage:(message,options)=>sent.push({message,options})};
 const session='sess-foreground',owner='owner-foreground';
 const notifier=registerSubagentNotify(pi,{currentSessionId:session,completionOwnerId:owner},{});
 const base={sessionId:session,completionOwnerId:owner,source:'foreground',success:true,state:'complete',triggerTurn:false,summary:'ok'};
 try{
  assert.equal(await notifier.deliver({...base,id:'parent:0',runId:'parent',agent:'scout'}),true);
  assert.equal(await notifier.deliver({...base,id:'parent:1',runId:'parent',agent:'builder'}),true);
  assert.equal(sent.length,2);
  assert.deepEqual(sent.map(({message})=>[message.details.runId,message.details.childId,message.details.agent]),[
   ['parent','parent:0','scout'],
   ['parent','parent:1','builder'],
  ]);
 }finally{notifier.dispose();}
});
