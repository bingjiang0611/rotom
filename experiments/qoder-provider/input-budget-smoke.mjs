// Native SDK regression: default requests omit an output limit, while explicit
// budgets above/below 4096 still use Pi's managed context headroom. An oversized
// history still reduces an explicit budget to 1; that cliff is not hidden.
// Synthetic upstream only. Run with the maintenance network blocker.
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {readFileSync,realpathSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,isAbsolute,resolve} from 'node:path';
import {createHash,createHmac} from 'node:crypto';
import {decodeProbeBody} from './probe-wire.mjs';
const root=process.env.ROTOM_QODER_PROBE_PRODUCT_ROOT??resolve(import.meta.dirname,'../../rotom'),pi=process.env.ROTOM_PI;
assert(isAbsolute(root)&&realpathSync(root)===root&&pi&&isAbsolute(pi)&&realpathSync(pi)===pi&&process.execArgv.includes('--experimental-import-meta-resolve'));
const piURL=pathToFileURL(pi).href,piAI=await import(import.meta.resolve('@earendil-works/pi-ai',piURL)),openAI=await import(import.meta.resolve('@earendil-works/pi-ai/api/openai-completions',piURL));
const {createQoderProvider}=await import(pathToFileURL(join(root,'extensions/qoder/provider.mjs')).href),{CATALOG_URL}=await import(pathToFileURL(join(root,'extensions/qoder/catalog-auth.mjs')).href),{LEGACY_URL}=await import(pathToFileURL(join(root,'extensions/qoder/legacy.mjs')).href);
const cases=[];
for(const id of ['ultimate','kmodel_latest','dfmodel']){
 let serializedMaxTokens=0,calls=0;
 const provider=await createQoderProvider({piAI,openAI,authMode:'qodercli',getCredential:async()=>({accessToken:'fixture',uid:'fixture',org:'',machineId:'fixture-machine',fingerprint:'a'.repeat(64)}),fetchImpl:async(url,init)=>{
  if(url===CATALOG_URL)return Response.json({assistant:[{key:id,display_name:'Synthetic',source:'system',enable:true,format:'openai',is_vl:true,max_input_tokens:1000000,context_config:{'400K':{token_count:400000}}}]});
  assert.equal(url,LEGACY_URL);calls++;const body=decodeProbeBody(init.body);assert.equal(body.parameters.context_length,400000);serializedMaxTokens=body.parameters.max_tokens;return new Response('',{status:403});
 }});
 await provider.refreshModels({allowNetwork:true,signal:new AbortController().signal,publish:async p=>p.update()});
 const model=provider.getModels().find(m=>m.id===id);assert.equal(model.contextWindow,272000);
 const history=input=>({messages:[{role:'user',content:'Synthetic previous request',timestamp:Date.now()},{role:'assistant',provider:model.provider,model:id,api:model.api,timestamp:Date.now(),content:[{type:'text',text:'Synthetic previous answer'}],stopReason:'stop',usage:{input,output:100,cacheRead:0,cacheWrite:0,totalTokens:input+100,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}},{role:'user',content:'Continue synthetically',timestamp:Date.now()}]});
 // 244000 stays inside the maintainer's reserveTokens=27200 compaction trigger.
 const governed=await provider.streamSimple(model,history(244000),{maxTokens:4096}).result();assert.equal(governed.stopReason,'error');assert.equal(calls,1);assert.equal(serializedMaxTokens,4096);
 // An oversized single turn cannot be compacted away; record the real cliff.
 const starved=await provider.streamSimple(model,history(272000),{maxTokens:4096}).result();assert.equal(starved.stopReason,'error');assert.equal(calls,2);assert.equal(serializedMaxTokens,1);
 const capped=await provider.streamSimple(model,history(244000),{maxTokens:128}).result();assert.equal(capped.stopReason,'error');assert.equal(calls,3);assert.equal(serializedMaxTokens,128);
 const larger=await provider.streamSimple(model,history(244000),{maxTokens:16384}).result();assert.equal(larger.stopReason,'error');assert.equal(calls,4);assert.equal(serializedMaxTokens,16384);
 const defaultBudget=await provider.streamSimple(model,history(244000)).result();assert.equal(defaultBudget.stopReason,'error');assert.equal(calls,5);assert.equal(serializedMaxTokens,undefined);
 cases.push({id,pass:true,contextWindow:model.contextWindow,governedInput:244000,governedMaxTokens:4096,oversizedInput:272000,oversizedMaxTokens:1,callerMaxTokens:128,largerMaxTokens:16384,defaultOutputLimitOmitted:true});
}
// Also traverse the actual bundled extension entry and Pi's jiti aliases. Stop
// at onPayload, before credentials/HTTP, after the native budget helper ran.
const sdk=await import(import.meta.resolve('@earendil-works/pi-coding-agent',piURL));
const dir=realpathSync(mkdtempSync(join(tmpdir(),'qoder-budget-loader-')));
try {
 const loader=new sdk.DefaultResourceLoader({cwd:dir,agentDir:dir,settingsManager:sdk.SettingsManager.inMemory(),noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true,additionalExtensionPaths:[join(root,'extensions/qoder/index.ts')]});
 await loader.reload();assert.deepEqual(loader.getExtensions().errors,[]);
 const provider=loader.getExtensions().runtime.pendingNativeProviderRegistrations.find(r=>r.provider.id==='qoder').provider;
 const model=provider.getModels().find(m=>m.id==='gmodel_latest');let observed=0;
 assert.equal(model.contextWindow,128000);
 assert.equal(model.maxTokens,0);
 const machineId='12345678-1234-4234-8234-123456789abc',uid='synthetic-user',org='';
 const credential={type:'oauth',qoderAuthVersion:1,access:'fixture-access',refresh:'fixture-refresh',expires:Date.now()+86400000,refreshExpires:Date.now()+172800000,machineId,uid,org,fingerprint:createHmac('sha256',machineId).update(JSON.stringify(['rotom-qoder-browser-v1',uid,org])).digest('hex')};
 await provider.refreshModels({credential,allowNetwork:false,signal:new AbortController().signal,stored:{scope:credential.fingerprint,checkedAt:Date.now(),metadata:{version:1,assistant:[{source:'system',key:'gmodel_latest',display_name:'GLM-5.4',enable:true,format:'openai',max_input_tokens:128000,is_vl:false,is_reasoning:true}]}},publish:async published=>{published.update?.();return true;}});
 const apiKey=(await provider.auth.oauth.toAuth(credential)).apiKey;
 for(const [input,maxTokens,expected] of [[116000,4096,4096],[128000,4096,1],[116000,16384,7904],[116000,undefined,undefined]]) {
  const context={messages:[{role:'assistant',provider:model.provider,model:model.id,api:model.api,timestamp:0,content:[{type:'text',text:'fixture'}],stopReason:'stop',usage:{input,output:0,cacheRead:0,cacheWrite:0,totalTokens:input,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}]};
  const result=await provider.streamSimple(model,context,{maxTokens,apiKey,onPayload(payload){assert.equal(payload.max_tokens,expected);assert.equal(Object.hasOwn(payload,'max_tokens'),expected!==undefined);observed++;throw new Error('synthetic-budget-stop');}}).result();
  assert.equal(result.stopReason,'error');assert.match(result.errorMessage,/synthetic-budget-stop/);
 }
 assert.equal(observed,4);
}finally{rmSync(dir,{recursive:true,force:true});}
console.log(JSON.stringify({pass:true,scope:'offline native SDK and bundled extension loader, synthetic upstream',productRoot:root,piEntry:pi,piEntrySha256:createHash('sha256').update(readFileSync(pi)).digest('hex'),extensionBudget:true,cases},null,2));
