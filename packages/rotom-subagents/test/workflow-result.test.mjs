// Durable result start evidence for workflow and repair writers. Synthetic only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {probePiVersion} from '../../../rotom/runtime/verify-pi-runtime.mjs';
import {snapshot} from '../scripts/source.mjs';

const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'rotom-workflow-result-')));
const source=snapshot(root),load=file=>import(pathToFileURL(path.join(source,file)));
const pi=await probePiVersion({executable:process.env.ROTOM_PI??process.env.ROTOM_VERIFIED_PI_EXECUTABLE});
const parentURL=pathToFileURL(path.join(pi.packageRoot,'package.json')).href;
const hooks=registerHooks({resolve(specifier,ctx,next){return next(specifier,specifier.startsWith('@earendil-works/')?{...ctx,parentURL}:ctx)}});
const oldEnv={...process.env},oldFetch=globalThis.fetch;
const base=path.join(root,'store');
const {initializeExecutionStore}=await load('src/shared/execution-store.ts');
initializeExecutionStore(base);
Object.assign(process.env,{HOME:root,PI_SUBAGENTS_TEMP_ROOT:base,PI_SUBAGENTS_EXECUTION_SCOPE:'owned-process-groups-v2'});
delete process.env.PI_SUBAGENT_DEPTH;
globalThis.fetch=()=>{throw Error('Network forbidden in workflow result units')};
const {DIRS,EXECUTION_STORE,SUBAGENT_ASYNC_COMPLETE_EVENT}=await load('src/shared/types.ts');
const {createSubagentExecutor}=await load('src/runs/foreground/subagent-executor.ts');
const {buildTaskSnapshot}=await load('src/runs/background/task-snapshot.ts');
const {deliveryAttemptId}=await load('src/runs/background/delivery-ledger.ts');
const {writePrivateAtomicJson}=await load('src/shared/atomic-json.ts');
const {reconcileAsyncRun}=await load('src/runs/background/stale-run-reconciler.ts');
const {reconcileDetachedWorkflowChildCompletion}=await load('src/runs/foreground/workflow-detach-reconcile.ts');
const {workflowResultChildEntry,workflowStatusStep}=await load('src/runs/foreground/workflow-result-children.ts');
fs.mkdirSync(DIRS.async,{recursive:true,mode:0o700});
fs.mkdirSync(DIRS.results,{recursive:true,mode:0o700});
test.after(()=>{hooks.deregister();globalThis.fetch=oldFetch;for(const k of Object.keys(process.env))if(!(k in oldEnv))delete process.env[k];Object.assign(process.env,oldEnv);fs.rmSync(root,{recursive:true,force:true})});

const json=file=>{try{return JSON.parse(fs.readFileSync(file,'utf8'))}catch(error){if(error.code==='ENOENT')return undefined;throw error}};
async function until(read,label,timeoutMs=10000){
 const end=Date.now()+timeoutMs;
 for(;;){const value=read();if(value)return value;if(Date.now()>=end)throw Error(`deadline: ${label}`);await new Promise(resolve=>setTimeout(resolve,20));}
}
function workflowExecutor(sessionId,agents=[]){
 const state={baseCwd:root,currentSessionId:sessionId,asyncJobs:new Map(),fleetJobs:new Map(),foregroundRuns:new Map(),foregroundControls:new Map(),lastForegroundControlId:null};
 const pi={events:{on(){return()=>{}},emit(){}},getSessionName:()=>undefined};
 const deps={pi,state,config:{maxActiveAsyncRunsPerSession:4,asyncExecutionScope:EXECUTION_STORE.scope},asyncByDefault:true,tempArtifactsDir:root,
  getSubagentSessionRoot:()=>path.join(root,'sessions'),expandTilde:v=>v,discoverAgents:()=>({agents}),allowMutatingManagementActions:true};
 const executor=createSubagentExecutor(deps);
 const ctx={cwd:root,hasUI:false,ui:{},modelRegistry:{getAvailable:()=>[]},sessionManager:{getSessionId:()=>sessionId,getSessionFile:()=>null}};
 return {executor,ctx,state};
}
async function runWorkflow(script){
 const sessionId=randomUUID(),{executor,ctx,state}=workflowExecutor(sessionId);
 const receipt=await executor.execute(randomUUID(),{mission:false,async:true,workflowScript:script},new AbortController().signal,undefined,ctx);
 const runId=receipt.details.asyncId;
 assert.ok(runId,`workflow launch receipt carries an async id: ${JSON.stringify(receipt)}`);
 const resultPath=path.join(DIRS.results,`${runId}.json`);
 const result=await until(()=>json(resultPath),`workflow result ${runId}`);
 await until(()=>state.workflowControllers?.size===0,'workflow controller settle');
 const status=json(path.join(DIRS.async,runId,'status.json'));
 assert.ok(status,'workflow status exists before cleanup');
 return {sessionId,runId,result,status};
}
function resultOnlyTask(sessionId,runId){
 return buildTaskSnapshot({sessionId,asyncDirRoot:DIRS.async,resultsDir:DIRS.results,revision:()=>1},{id:runId}).tasks[0];
}

test('workflow success and failure results carry the durable status startedAt',async()=>{
 for(const [script,state] of [['return 1;','complete'],['throw new Error("fixture workflow boom");','failed']]){
  const {sessionId,runId,result,status}=await runWorkflow(script);
  assert.equal(result.state,state);
  assert.equal(result.startedAt,status.startedAt,'result start evidence matches the durable status');
  const before=resultOnlyTask(sessionId,runId);
  assert.equal(before.attemptId,deliveryAttemptId(sessionId,runId,status.startedAt));
  fs.rmSync(path.join(DIRS.async,runId),{recursive:true,force:true});
  const after=resultOnlyTask(sessionId,runId);
  assert.equal(after.attemptId,before.attemptId,'attempt identity survives status cleanup');
 }
});

test('stale-run repair result carries the durable status startedAt',async()=>{
 const sessionId=randomUUID(),runId=randomUUID(),startedAt=Date.now()-5_000,dir=path.join(DIRS.async,runId);
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 writePrivateAtomicJson(path.join(dir,'status.json'),{runId,sessionId,mode:'single',state:'running',pid:process.pid,startedAt,lastUpdate:startedAt+100,cwd:root,
  steps:[{agent:'scout',status:'running',startedAt}]});
 const reconciled=reconcileAsyncRun(dir,{kill(){throw Object.assign(Error('fixture exited'),{code:'ESRCH'})},now:()=>startedAt+5_000,resultsDir:DIRS.results});
 assert.equal(reconciled.status?.state,'failed');
 assert.equal(reconciled.repaired,true);
 const result=json(path.join(DIRS.results,`${runId}.json`));
 assert.equal(result.startedAt,startedAt,'repair result start evidence matches the durable status');
 const before=resultOnlyTask(sessionId,runId);
 assert.equal(before.attemptId,deliveryAttemptId(sessionId,runId,startedAt));
 fs.rmSync(dir,{recursive:true,force:true});
 const after=resultOnlyTask(sessionId,runId);
 assert.equal(after.attemptId,before.attemptId,'repair attempt identity survives status cleanup');
});

test('legacy results without startedAt keep timestamp-duration attempt identity',()=>{
 const sessionId=randomUUID(),runId=randomUUID(),timestamp=1_700_000_010_000,durationMs=8_000;
 writePrivateAtomicJson(path.join(DIRS.results,`${runId}.json`),{runId,sessionId,state:'complete',success:true,mode:'single',agent:'scout',timestamp,durationMs});
 const task=resultOnlyTask(sessionId,runId);
 assert.equal(task.attemptId,deliveryAttemptId(sessionId,runId,timestamp-durationMs),'old result files still derive attempt identity from timestamp minus duration');
});

test('detached workflow completion event carries snapshot identity and attemptId',()=>{
 const sessionId=randomUUID(),workflowRunId=randomUUID(),childA=randomUUID(),childB=randomUUID(),startedAt=Date.now()-5_000,dir=path.join(DIRS.async,workflowRunId);
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const steps=[
  {workflowKey:'alpha',agent:'scout',runId:childA,status:'completed',startedAt},
  {workflowKey:'beta',agent:'builder',runId:childB,status:'paused',activityState:'needs_attention',startedAt},
 ];
 const status={runId:workflowRunId,sessionId,mode:'workflow',state:'paused',startedAt,lastUpdate:startedAt+100,cwd:root,steps,workflow:{trace:[],emits:[],console:[]}};
 writePrivateAtomicJson(path.join(dir,'status.json'),status);
 const job={asyncId:workflowRunId,asyncDir:dir,status:'paused',sessionId,startedAt,updatedAt:startedAt+100,mode:'workflow',agents:['scout','builder'],steps};
 const state={currentSessionId:sessionId,asyncJobs:new Map([[workflowRunId,job]]),fleetJobs:new Map(),foregroundRuns:new Map(),foregroundControls:new Map()};
 const emitted=[];
 const events={emit(name,data){emitted.push({name,data})}};
 assert.equal(reconcileDetachedWorkflowChildCompletion({state,workflowRunId,childRunId:childB,workflowKey:'beta',result:{agent:'builder',success:true,exitCode:0,output:'beta done'},events}),true);
 const event=emitted.find((entry)=>entry.name===SUBAGENT_ASYNC_COMPLETE_EVENT);
 assert.ok(event,'the detached completion emits the async-complete event');
 assert.equal(event.data.runId,workflowRunId);
 assert.equal(event.data.sessionId,sessionId);
 assert.equal(event.data.attemptId,deliveryAttemptId(sessionId,workflowRunId,startedAt),'event attempt identity matches the snapshot formula');
 assert.equal(event.data.displayTitle,'scout, builder','event title matches the workflow public identity');
 assert.equal(event.data.agentName,'scout','event role matches the workflow public identity');
 const task=resultOnlyTask(sessionId,workflowRunId);
 assert.equal(task.attemptId,event.data.attemptId,'consumers can match the event to the snapshot task');
 assert.equal(task.displayTitle,event.data.displayTitle);
 assert.equal(task.agentName,event.data.agentName);
 fs.rmSync(dir,{recursive:true,force:true});
});

test('detached-child workflow reconciliation carries the durable status startedAt',()=>{
 const sessionId=randomUUID(),workflowRunId=randomUUID(),childRunId=randomUUID(),startedAt=Date.now()-5_000,dir=path.join(DIRS.async,workflowRunId);
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const steps=[{workflowKey:'child',agent:'scout',runId:childRunId,status:'paused',activityState:'needs_attention',startedAt}];
 const status={runId:workflowRunId,sessionId,mode:'workflow',state:'paused',startedAt,lastUpdate:startedAt+100,cwd:root,steps,workflow:{trace:[],emits:[],console:[]}};
 writePrivateAtomicJson(path.join(dir,'status.json'),status);
 const job={asyncId:workflowRunId,asyncDir:dir,status:'paused',sessionId,startedAt,updatedAt:startedAt+100,mode:'workflow',agents:['scout'],steps};
 const state={currentSessionId:sessionId,asyncJobs:new Map([[workflowRunId,job]]),fleetJobs:new Map(),foregroundRuns:new Map(),foregroundControls:new Map()};
 assert.equal(reconcileDetachedWorkflowChildCompletion({state,workflowRunId,childRunId,result:{agent:'scout',success:true,exitCode:0,output:'ok'}}),true);
 const result=json(path.join(DIRS.results,`${workflowRunId}.json`));
 assert.equal(result.state,'complete');
 assert.equal(result.startedAt,startedAt,'reconciled workflow result start evidence matches the durable status');
 const before=resultOnlyTask(sessionId,workflowRunId);
 assert.equal(before.attemptId,deliveryAttemptId(sessionId,workflowRunId,startedAt));
 fs.rmSync(dir,{recursive:true,force:true});
 const after=resultOnlyTask(sessionId,workflowRunId);
 assert.equal(after.attemptId,before.attemptId,'reconciled workflow attempt identity survives status cleanup');
});


const attemptsA=[
 {model:'model-a1',success:false,error:'temporary',usage:{input:10,output:0,cacheRead:0,cacheWrite:0,cost:0,turns:1}},
 {model:'model-a2',success:true,usage:{input:20,output:5,cacheRead:0,cacheWrite:0,cost:0.01,turns:1}},
];
const attemptsB=[{model:'model-b1',success:true,usage:{input:30,output:7,cacheRead:0,cacheWrite:0,cost:0.02,turns:1}}];
const attemptsStale=[{model:'model-stale',success:false}];
const attemptsGamma=[{model:'model-g1',success:true}];

test('detached workflow reconciliation serializes per-step model attempts into the published result',()=>{
 const sessionId=randomUUID(),workflowRunId=randomUUID(),childA=randomUUID(),childB=randomUUID(),startedAt=Date.now()-5_000,dir=path.join(DIRS.async,workflowRunId);
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const steps=[
  {workflowKey:'alpha',agent:'scout',runId:childA,status:'completed',startedAt,modelAttempts:attemptsA},
  {workflowKey:'beta',agent:'builder',runId:childB,status:'paused',activityState:'needs_attention',startedAt},
 ];
 const status={runId:workflowRunId,sessionId,mode:'workflow',state:'paused',startedAt,lastUpdate:startedAt+100,cwd:root,steps,workflow:{trace:[],emits:[],console:[]}};
 writePrivateAtomicJson(path.join(dir,'status.json'),status);
 const job={asyncId:workflowRunId,asyncDir:dir,status:'paused',sessionId,startedAt,updatedAt:startedAt+100,mode:'workflow',agents:['scout','builder'],steps};
 const state={currentSessionId:sessionId,asyncJobs:new Map([[workflowRunId,job]]),fleetJobs:new Map(),foregroundRuns:new Map(),foregroundControls:new Map()};
 assert.equal(reconcileDetachedWorkflowChildCompletion({state,workflowRunId,childRunId:childB,workflowKey:'beta',result:{agent:'builder',success:true,exitCode:0,output:'beta done',modelAttempts:attemptsB}}),true);
 const result=json(path.join(DIRS.results,`${workflowRunId}.json`));
 assert.equal(result.state,'complete');
 assert.deepEqual(result.results.find((entry)=>entry.workflowKey==='alpha').modelAttempts,attemptsA,'an untouched sibling keeps its durable step attempts');
 assert.deepEqual(result.results.find((entry)=>entry.workflowKey==='beta').modelAttempts,attemptsB,'the completed child carries the attempts proven by its result');
 const updatedStatus=json(path.join(dir,'status.json'));
 assert.deepEqual(updatedStatus.steps.find((step)=>step.workflowKey==='beta').modelAttempts,attemptsB,'live status evidence agrees with the result');
 fs.rmSync(dir,{recursive:true,force:true});
 const task=resultOnlyTask(sessionId,workflowRunId);
 assert.deepEqual(task.modelAttempts?.map((attempt)=>attempt.model),['model-a1','model-a2','model-b1']);
 assert.equal(task.attemptId,deliveryAttemptId(sessionId,workflowRunId,startedAt));
});

test('detached workflow reconciliation writes output when a missing result matches by workflowKey only',()=>{
 const sessionId=randomUUID(),workflowRunId=randomUUID(),childRunId=randomUUID(),siblingRunId=randomUUID(),startedAt=Date.now()-5_000,dir=path.join(DIRS.async,workflowRunId),resultPath=path.join(DIRS.results,`${workflowRunId}.json`);
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 fs.rmSync(resultPath,{force:true});
 const steps=[
  {workflowKey:'alpha',agent:'scout',runId:siblingRunId,status:'completed',startedAt,modelAttempts:attemptsA},
  {workflowKey:'beta',agent:'builder',status:'paused',activityState:'needs_attention',startedAt},
  {workflowKey:'gamma',agent:'worker',status:'completed',startedAt,modelAttempts:attemptsGamma},
 ];
 const status={runId:workflowRunId,sessionId,mode:'workflow',state:'paused',startedAt,lastUpdate:startedAt+100,cwd:root,steps,workflow:{trace:[],emits:[],console:[]}};
 writePrivateAtomicJson(path.join(dir,'status.json'),status);
 const job={asyncId:workflowRunId,asyncDir:dir,status:'paused',sessionId,startedAt,updatedAt:startedAt+100,mode:'workflow',agents:['scout','builder'],steps};
 const state={currentSessionId:sessionId,asyncJobs:new Map([[workflowRunId,job]]),fleetJobs:new Map(),foregroundRuns:new Map(),foregroundControls:new Map()};
 assert.equal(fs.existsSync(resultPath),false,'the regression starts without any existing result file');
 assert.equal(reconcileDetachedWorkflowChildCompletion({state,workflowRunId,childRunId,workflowKey:'beta',result:{agent:'builder',success:true,exitCode:0,finalOutput:'beta done',modelAttempts:attemptsB}}),true);
 const result=json(resultPath);
 assert.equal(result.state,'complete');
 const alpha=result.results.find((entry)=>entry.workflowKey==='alpha');
 const beta=result.results.find((entry)=>entry.workflowKey==='beta');
 const gamma=result.results.find((entry)=>entry.workflowKey==='gamma');
 assert.equal(beta.output,'beta done','the workflowKey-matched step keeps the completed child output');
 assert.equal(beta.outputState,'present');
 assert.equal(beta.success,true);
 assert.equal('runId' in beta,false,'the status step had no runId, so the result does not invent one');
 assert.deepEqual(beta.modelAttempts,attemptsB);
 assert.equal(alpha.output,'','a sibling with a different run id never receives the completed output');
 assert.equal(alpha.outputState,'absent');
 assert.deepEqual(alpha.modelAttempts,attemptsA);
 assert.equal(gamma.output,'','a sibling that also lacks a run id is still isolated by its workflowKey');
 assert.equal(gamma.outputState,'absent');
 assert.deepEqual(gamma.modelAttempts,attemptsGamma);
 fs.rmSync(dir,{recursive:true,force:true});
});

test('detached workflow reconciliation updates existing child results without mixing sibling attempts',()=>{
 const sessionId=randomUUID(),workflowRunId=randomUUID(),childA=randomUUID(),childB=randomUUID(),startedAt=Date.now()-5_000,dir=path.join(DIRS.async,workflowRunId);
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const oldAttemptsB=[{model:'model-old-b',success:false}];
 writePrivateAtomicJson(path.join(DIRS.results,`${workflowRunId}.json`),{id:workflowRunId,runId:workflowRunId,sessionId,mode:'workflow',state:'paused',startedAt,timestamp:startedAt+100,
  results:[
   {workflowKey:'alpha',agent:'scout',runId:childA,success:true,output:'alpha',outputState:'present',modelAttempts:attemptsA},
   {workflowKey:'beta',agent:'builder',runId:childB,success:false,output:'',outputState:'absent',detached:true,modelAttempts:oldAttemptsB},
  ]});
 const steps=[
  {workflowKey:'alpha',agent:'scout',runId:childA,status:'completed',startedAt,modelAttempts:attemptsA},
  {workflowKey:'beta',agent:'builder',runId:childB,status:'paused',activityState:'needs_attention',startedAt,modelAttempts:oldAttemptsB},
 ];
 const status={runId:workflowRunId,sessionId,mode:'workflow',state:'paused',startedAt,lastUpdate:startedAt+100,cwd:root,steps,workflow:{trace:[],emits:[],console:[]}};
 writePrivateAtomicJson(path.join(dir,'status.json'),status);
 const job={asyncId:workflowRunId,asyncDir:dir,status:'paused',sessionId,startedAt,updatedAt:startedAt+100,mode:'workflow',agents:['scout','builder'],steps};
 const state={currentSessionId:sessionId,asyncJobs:new Map([[workflowRunId,job]]),fleetJobs:new Map(),foregroundRuns:new Map(),foregroundControls:new Map()};
 assert.equal(reconcileDetachedWorkflowChildCompletion({state,workflowRunId,childRunId:childB,workflowKey:'beta',result:{agent:'builder',success:true,exitCode:0,output:'beta done',modelAttempts:attemptsB}}),true);
 const result=json(path.join(DIRS.results,`${workflowRunId}.json`));
 assert.equal(result.state,'complete');
 assert.deepEqual(result.results.find((entry)=>entry.workflowKey==='alpha').modelAttempts,attemptsA);
 assert.deepEqual(result.results.find((entry)=>entry.workflowKey==='beta').modelAttempts,attemptsB);
 fs.rmSync(dir,{recursive:true,force:true});
 const task=resultOnlyTask(sessionId,workflowRunId);
 assert.deepEqual(task.modelAttempts?.map((attempt)=>attempt.model),['model-a1','model-a2','model-b1']);
});

test('workflow result children attach attempts by workflow key rather than array position',()=>{
 const children=[
  {key:'alpha',agent:'scout',runId:'child-a',ok:true,output:'alpha',artifactPaths:[],results:[{agent:'scout',modelAttempts:attemptsA}]},
  {key:'beta',agent:'builder',runId:'child-b',ok:true,output:'beta',artifactPaths:[]},
  {key:'gamma',agent:'worker',runId:'child-c',ok:false,output:'gamma',error:'failed',artifactPaths:[]},
  {key:'delta',agent:'worker',runId:'child-d',ok:true,output:'delta',artifactPaths:[]},
 ];
 const steps=[
  {workflowKey:'gamma',agent:'worker',runId:'child-c',status:'failed',modelAttempts:attemptsGamma},
  {workflowKey:'alpha',agent:'scout',runId:'child-a',status:'completed',modelAttempts:attemptsStale},
  {workflowKey:'beta',agent:'builder',runId:'child-b',status:'completed',modelAttempts:attemptsB},
 ];
 const entries=children.map((child)=>workflowResultChildEntry(child,workflowStatusStep(steps,{workflowKey:child.key,runId:child.runId})));
 assert.deepEqual(entries[0].modelAttempts,attemptsA,'direct child result attempts win over a matching step');
 assert.deepEqual(entries[1].modelAttempts,attemptsB,'a child without direct attempts uses its key-matched step');
 assert.deepEqual(entries[2].modelAttempts,attemptsGamma,'failed children keep their own key-matched attempts');
 assert.equal('modelAttempts' in entries[3],false,'an unmatched child without direct attempts never borrows a neighbor position');
 assert.equal(entries[1].workflowKey,'beta');
 assert.equal(entries[1].runId,'child-b');
});


test('workflow results keep real child model attempts after status cleanup',async()=>{
 const stub=path.join(root,'stub-pi.sh');
 fs.writeFileSync(stub,'#!/bin/sh\necho "fixture model unavailable" >&2\nexit 2\n');fs.chmodSync(stub,0o755);
 const agent={name:'scout',description:'fixture',systemPrompt:'',systemPromptMode:'replace',inheritProjectContext:false,inheritSkills:false,source:'project',filePath:path.join(root,'scout.md'),tools:['read'],extensions:[]};
 const previous=process.env.PI_SUBAGENT_PI_BINARY;
 process.env.PI_SUBAGENT_PI_BINARY=stub;
 try{
  for(const [script,expectedState] of [
   ["const results = await runs.all([{ key: 'scout', agent: 'scout', task: 'probe' }]); return results[0].output;",'complete'],
   ["return await runs.run('scout', { agent: 'scout', task: 'probe' });",'failed'],
  ]){
   const sessionId=randomUUID(),{executor,ctx,state}=workflowExecutor(sessionId,[agent]);
   const receipt=await executor.execute(randomUUID(),{mission:false,async:true,workflowScript:script},new AbortController().signal,undefined,ctx);
   const runId=receipt.details.asyncId;
   assert.ok(runId,`workflow launch receipt carries an async id: ${JSON.stringify(receipt)}`);
   const resultPath=path.join(DIRS.results,`${runId}.json`);
   const result=await until(()=>json(resultPath),`workflow result ${runId}`);
   await until(()=>state.workflowControllers?.size===0,'workflow controller settle');
   assert.equal(result.state,expectedState);
   const child=result.results?.find((entry)=>entry.workflowKey==='scout');
   assert.ok(Array.isArray(child?.modelAttempts)&&child.modelAttempts.length>0,'the child result carries real model attempts');
   assert.equal(child.modelAttempts[0].success,false);
   assert.match(child.modelAttempts[0].error,/fixture model unavailable/u);
   const status=json(path.join(DIRS.async,runId,'status.json'));
   assert.ok(status.steps.find((step)=>step.workflowKey==='scout')?.modelAttempts?.length>0,'the durable workflow step keeps the attempts');
   const live=buildTaskSnapshot({sessionId,asyncDirRoot:DIRS.async,resultsDir:DIRS.results,revision:()=>1},{id:runId});
   const stepTask=live.tasks.find((task)=>task.kind==='step'&&task.childId==='scout');
   assert.ok(stepTask?.modelAttempts?.length>0,'the live step task keeps the child attempts');
   fs.rmSync(path.join(DIRS.async,runId),{recursive:true,force:true});
   const after=resultOnlyTask(sessionId,runId);
   assert.deepEqual(after.modelAttempts?.map((attempt)=>({model:attempt.model,success:attempt.success})),stepTask.modelAttempts.map((attempt)=>({model:attempt.model,success:attempt.success})),'result-only attempts match the live step task after status cleanup');
  }
 }finally{
  if(previous===undefined)delete process.env.PI_SUBAGENT_PI_BINARY;
  else process.env.PI_SUBAGENT_PI_BINARY=previous;
 }
});
