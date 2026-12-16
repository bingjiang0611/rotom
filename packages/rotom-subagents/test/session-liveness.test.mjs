// R1: community session-liveness lease, continuation promises and extension wiring.
// A fake registry mirrors the documented "@agegr/pi-web/session-liveness/v1" shape;
// no Pi session, model or child process is started.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {probePiVersion} from '../../../rotom/runtime/verify-pi-runtime.mjs';
import {snapshot} from '../scripts/source.mjs';

const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'rotom-liveness-')));
const source=snapshot(root),load=file=>import(pathToFileURL(path.join(source,file)));
const pi=await probePiVersion({executable:process.env.ROTOM_PI??process.env.ROTOM_VERIFIED_PI_EXECUTABLE});
const parentURL=pathToFileURL(path.join(pi.packageRoot,'package.json')).href;
const hooks=registerHooks({resolve(specifier,ctx,next){return next(specifier,specifier.startsWith('@earendil-works/')?{...ctx,parentURL}:ctx)}});
const oldEnv={...process.env},oldFetch=globalThis.fetch;
const base=path.join(root,'store'),agentDir=path.join(root,'agent'),cwd=path.join(root,'business');
const {initializeExecutionStore}=await load('src/shared/execution-store.ts');
initializeExecutionStore(base);
Object.assign(process.env,{HOME:root,PI_CODING_AGENT_DIR:agentDir,PI_SUBAGENTS_TEMP_ROOT:base,PI_SUBAGENTS_EXECUTION_SCOPE:'owned-process-groups-v2'});
globalThis.fetch=()=>{throw Error('Network forbidden in liveness units')};
fs.mkdirSync(cwd,{mode:0o700});fs.mkdirSync(path.join(agentDir,'extensions/subagent'),{recursive:true,mode:0o700});
const {SESSION_LIVENESS_REGISTRY_KEY,createSessionLivenessLease,createContinuationTracker,findSessionLivenessRegistry}=await load('src/runs/background/session-liveness.ts');
const {default:registerSubagentNotify}=await load('src/runs/background/notify.ts');
const {default:register}=await load('src/extension/index.ts');
const registryKey=Symbol.for(SESSION_LIVENESS_REGISTRY_KEY);
test.after(()=>{hooks.deregister();delete globalThis[registryKey];globalThis.fetch=oldFetch;for(const k of Object.keys(process.env))if(!(k in oldEnv))delete process.env[k];Object.assign(process.env,oldEnv)});

function installRegistry(version=1) {
 const providers=new Map();
 const registry={
  version,
  register(provider){
   for(const field of ['name','sessionId'])assert.ok(typeof provider[field]==='string'&&provider[field].trim().length>0,`${field} must be a non-empty string`);
   if(provider.sessionFile!==undefined)assert.ok(typeof provider.sessionFile==='string'&&provider.sessionFile.length>0);
   assert.equal(typeof provider.isActive,'function');
   const token=Symbol(provider.name);
   providers.set(token,provider);
   return()=>providers.delete(token);
  },
  hasActiveProvider(session){
   const identities=new Set([session.sessionId,session.sessionFile].filter(Boolean));
   for(const provider of providers.values()) {
    if(!identities.has(provider.sessionId)&&(!provider.sessionFile||!identities.has(provider.sessionFile)))continue;
    try { if(provider.isActive()===true)return true; }
    catch { return true; }
   }
   return false;
  },
 };
 globalThis[registryKey]=registry;
 return {registry,providers};
}

test('lease registers one provider per exact session and releases it idempotently',()=>{
 const {registry,providers}=installRegistry();
 let active=false;
 const lease=createSessionLivenessLease({registry,signals:{isActive:()=>active}});
 assert.equal(lease.registered,false);
 assert.equal(lease.update({sessionId:'session-a',sessionFile:'/tmp/a.jsonl'}),true);
 assert.equal(providers.size,1);
 const provider=[...providers.values()][0];
 assert.equal(provider.name,'pi-subagents');
 assert.equal(provider.sessionId,'session-a');
 assert.equal(provider.sessionFile,'/tmp/a.jsonl');
 assert.equal(provider.isActive(),false);
 active=true;
 assert.equal(provider.isActive(),true);
 // Re-registering the same identity keeps the existing provider.
 assert.equal(lease.update({sessionId:'session-a',sessionFile:'/tmp/a.jsonl'}),true);
 assert.equal(providers.size,1);
 // A new identity replaces the old lease instead of leaking it.
 lease.update({sessionId:'session-b'});
 assert.equal(providers.size,1);
 assert.equal([...providers.values()][0].sessionId,'session-b');
 lease.release();
 lease.release();
 assert.equal(providers.size,0);
});

test('lease stays inert without a compatible registry and never installs or overwrites one',()=>{
 delete globalThis[registryKey];
 assert.equal(findSessionLivenessRegistry(),undefined);
 const inert=createSessionLivenessLease({signals:{isActive:()=>true}});
 assert.equal(inert.update({sessionId:'session-a'}),false);
 assert.doesNotThrow(()=>inert.release());
 assert.equal(globalThis[registryKey],undefined,'Rotom must not install the registry itself');
 const incompatible={version:2,register(){throw Error('must not be used')}};
 globalThis[registryKey]=incompatible;
 const lease=createSessionLivenessLease({signals:{isActive:()=>true}});
 assert.equal(lease.update({sessionId:'session-a'}),false);
 assert.equal(globalThis[registryKey],incompatible,'an incompatible registry is never replaced');
 delete globalThis[registryKey];
});

test('provider answers fail safe and a throwing registry does not break Rotom',()=>{
 const {registry,providers}=installRegistry();
 const throwing=createSessionLivenessLease({registry,signals:{isActive:()=>{throw Error('probe failed')}}});
 throwing.update({sessionId:'session-a'});
 assert.equal([...providers.values()][0].isActive(),true,'unknown state preserves the session');
 const ambiguous=createSessionLivenessLease({registry,signals:{isActive:()=>undefined}});
 ambiguous.update({sessionId:'session-b'});
 assert.equal([...providers.values()].find(p=>p.sessionId==='session-b').isActive(),true);
 const broken={version:1,register(){throw Error('registry rejected provider')}};
 const errors=[];
 const lease=createSessionLivenessLease({registry:broken,signals:{isActive:()=>true},onError:error=>errors.push(error)});
 assert.equal(lease.update({sessionId:'session-c'}),false);
 assert.equal(errors.length,1);
 assert.equal(lease.registered,false);
});

test('continuation promises clear on the next turn and expire instead of pinning the session',()=>{
 let now=1000;
 const tracker=createContinuationTracker({now:()=>now,ttlMs:100});
 assert.equal(tracker.pending(),false);
 tracker.promise();
 assert.equal(tracker.pending(),true);
 now+=101;
 assert.equal(tracker.pending(),false,'an unstarted promised turn expires');
 tracker.promise();tracker.promise();
 assert.equal(tracker.pending(),true);
 tracker.started();
 assert.equal(tracker.pending(),false,'one started turn settles every queued promise');
 tracker.promise();tracker.clear();
 assert.equal(tracker.pending(),false);
});

test('notification batching and accepted continuations are visible to liveness',async()=>{
 const session=randomUUID(),events=new EventEmitter(),sent=[],promised=[];
 const notifier=registerSubagentNotify(
  {events:{on:(name,fn)=>{events.on(name,fn);return()=>events.off(name,fn)},emit:(...args)=>events.emit(...args)},sendMessage:(...args)=>sent.push(args)},
  {currentSessionId:session,completionOwnerId:'owner-1'},
  {onContinuationPromised:()=>promised.push(true)},
 );
 const result={sessionId:session,completionOwnerId:'owner-1',source:'async',agent:'scout',success:true,state:'complete',summary:'done',triggerTurn:true};
 assert.equal(notifier.hasPendingWork(),false);
 const delivery=notifier.deliver(result);
 assert.equal(notifier.hasPendingWork(),true,'a batched notification is pending work');
 assert.equal(await delivery,true);
 assert.equal(notifier.hasPendingWork(),false);
 assert.equal(sent.length,1);
 assert.equal(promised.length,1,'an accepted triggerTurn promises a native continuation');
 notifier.dispose();
 assert.equal(notifier.hasPendingWork(),false);
});

test('extension registers at session start with the real identity and releases on shutdown',async()=>{
 const {providers}=installRegistry();
 fs.writeFileSync(path.join(agentDir,'extensions/subagent/config.json'),JSON.stringify({fleetView:false,asyncWidget:false}));
 const handlers=new Map(),emitters=new EventEmitter(),publications=[];
 const api={
  events:{on(name,fn){emitters.on(name,fn);return()=>emitters.off(name,fn)},emit:(...args)=>emitters.emit(...args)},
  on(name,fn){handlers.set(name,[...(handlers.get(name)??[]),fn]);return()=>{}},
  registerTool(){},registerCommand(){},registerShortcut(){},registerMessageRenderer(){},
  getActiveTools(){return[]},getAllTools(){return[]},
  sendMessage(...args){publications.push(args)},sendUserMessage(...args){publications.push(args)},appendEntry(){},
  exec(){throw Error('No external command authorized')},
 };
 const sessionId=randomUUID(),sessionFile=path.join(root,'sessions',`${sessionId}.jsonl`);
 fs.mkdirSync(path.dirname(sessionFile),{recursive:true,mode:0o700});fs.writeFileSync(sessionFile,'');
 const sessionManager={getSessionId:()=>sessionId,getSessionFile:()=>sessionFile,getBranch:()=>[],getEntries:()=>[],getLeafId:()=>undefined};
 const ctx={cwd,hasUI:false,mode:'print',sessionManager,isIdle:()=>true,ui:{notify(){},setStatus(){},setWidget(){},theme:{fg:(_color,text)=>text}}};
 register(api);
 assert.equal(providers.size,0,'registration only happens for a started session');
 for(const fn of handlers.get('session_start')??[])await fn({reason:'startup'},ctx);
 assert.equal(providers.size,1);
 const provider=[...providers.values()][0];
 assert.equal(provider.sessionId,sessionId);
 assert.equal(provider.sessionFile,sessionFile);
 assert.equal(provider.isActive(),false,'an idle session is not pinned');
 assert.deepEqual(publications,[]);
 for(const fn of handlers.get('session_shutdown')??[])await fn({reason:'quit'},ctx);
 assert.equal(providers.size,0,'shutdown releases the lease');
});
