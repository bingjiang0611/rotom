// Async status snapshot: safe public names for hosts and widgets. Synthetic only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {snapshot} from '../scripts/source.mjs';

const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'rotom-async-status-snapshot-')));
const source=snapshot(root),load=file=>import(pathToFileURL(path.join(source,file)));
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const {buildAsyncStatusSnapshot,buildAsyncStatusSnapshotForState}=await load('src/runs/background/async-status-snapshot.ts');

test('status snapshot exposes display titles and agent roles without prompt text',()=>{
 const snapshot=buildAsyncStatusSnapshot([
  {asyncId:'wf',sessionId:'s1',status:'running',mode:'workflow',startedAt:1,agents:['scout','builder'],steps:[
   {agent:'scout',status:'running',workflowKey:'wf-scout',label:'Recon',description:'secret prompt text',index:0},
   {agent:'builder',status:'queued',workflowKey:'wf-builder',phase:'Build phase',description:'[prompt redacted]',index:1},
   {status:'queued',workflowKey:'wf-anon',index:2},
  ]},
  {asyncId:'single',sessionId:'s1',status:'queued',mode:'single',startedAt:2,agent:'worker',agents:['worker']},
 ],{generatedAt:10});
 const workflow=snapshot.runs.find((run)=>run.id==='wf'), single=snapshot.runs.find((run)=>run.id==='single');
 assert.equal(workflow.label,'scout, builder');
 assert.equal(workflow.displayTitle,'Recon','the running step explicit label wins the title');
 assert.equal(workflow.agentName,'scout');
 const scout=workflow.children.find((child)=>child.id==='wf-scout');
 assert.equal(scout.label,'Recon');
 assert.equal(scout.displayTitle,'Recon');
 assert.equal(scout.agentName,'scout');
 const builder=workflow.children.find((child)=>child.id==='wf-builder');
 assert.equal(builder.label,'builder');
 assert.equal(builder.displayTitle,'Build phase','an explicit phase is a public title');
 assert.equal(builder.agentName,'builder');
 const anonymous=workflow.children.find((child)=>child.id==='wf-anon');
 assert.equal(anonymous.displayTitle,'Step 3','a stable step ordinal is the last-resort title');
 assert.equal('agentName' in anonymous,false,'an unknown role is omitted, not invented');
 assert.equal(single.displayTitle,'worker');
 assert.equal(single.agentName,'worker');
 assert.doesNotMatch(JSON.stringify(snapshot),/prompt redacted|secret prompt text/u,'prompt text and placeholders never enter public names');
});

test('nested composite roles select the proven role list, not the chain label or prompt text',()=>{
 const snapshot=buildAsyncStatusSnapshot([
  {asyncId:'wf',sessionId:'s1',status:'running',mode:'workflow',startedAt:1,agents:['scout','builder'],nestedChildren:[
   {id:'nested-chain',state:'running',mode:'chain',agent:'chain:scout->builder',agents:['scout','builder'],description:'secret prompt text',startedAt:2,lastUpdate:3},
  ]},
 ],{generatedAt:10});
 const chain=snapshot.runs[0].children.find((child)=>child.id==='nested-chain');
 assert.ok(chain);
 assert.equal(chain.displayTitle,'scout, builder','a proven role list wins over the composite chain label');
 assert.equal(chain.agentName,'scout','a composite chain label is not one agent role');
 assert.doesNotMatch(String(chain.displayTitle),/^(?:chain|parallel):/u);
 assert.doesNotMatch(JSON.stringify(snapshot),/secret prompt text/u,'prompt text never enters public names');
});

test('mixed composite role lists expose only proven roles',()=>{
 const snapshot=buildAsyncStatusSnapshot([
  {asyncId:'mixed',sessionId:'s1',status:'running',mode:'workflow',startedAt:1,agents:['chain:scout->builder','scout','builder'],nestedChildren:[
   {id:'nested-mixed',state:'running',mode:'parallel',agent:'parallel:scout+builder',agents:['parallel:scout+builder','scout','builder'],startedAt:2},
  ]},
  {asyncId:'chain-only',sessionId:'s1',status:'running',mode:'single',startedAt:3,agents:['chain:scout->builder']},
 ],{generatedAt:10});
 const mixed=snapshot.runs.find((run)=>run.id==='mixed');
 assert.equal(mixed.displayTitle,'scout, builder','only proven roles join the title');
 assert.equal(mixed.agentName,'scout');
 const nested=mixed.children.find((child)=>child.id==='nested-mixed');
 assert.equal(nested.displayTitle,'scout, builder');
 assert.equal(nested.agentName,'scout');
 const chainOnly=snapshot.runs.find((run)=>run.id==='chain-only');
 assert.equal('displayTitle' in chainOnly,false,'a single composite label is not a title');
 assert.equal('agentName' in chainOnly,false,'a composite label is not one role');
 assert.doesNotMatch(`${mixed.displayTitle} ${mixed.agentName} ${nested.displayTitle} ${nested.agentName}`,/chain:|parallel:/u);
});

test('state snapshot keeps only jobs of the requested session',()=>{
 const state={currentSessionId:'s1',asyncJobs:new Map([
  ['a',{asyncId:'a',sessionId:'s1',status:'running',mode:'single',startedAt:1,agent:'worker',agents:['worker']}],
  ['b',{asyncId:'b',sessionId:'s2',status:'running',mode:'single',startedAt:2,agent:'other',agents:['other']}],
 ])};
 const snapshot=buildAsyncStatusSnapshotForState(state,'s1',{generatedAt:10});
 assert.deepEqual(snapshot.runs.map((run)=>run.id),['a']);
 assert.equal(snapshot.runs[0].displayTitle,'worker');
 assert.equal(buildAsyncStatusSnapshotForState(state,'s2',{generatedAt:10}).runs.length,0);
});
