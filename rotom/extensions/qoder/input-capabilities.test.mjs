import * as transcript from '../../runtime/pi/node_modules/@earendil-works/pi-ai/dist/utils/transcript.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createQoderProvider} from './provider.mjs';
import {SUPPORTED_MODEL_IDS,EXPANDED_INPUT_MODEL_IDS,DEFAULT_CONTEXT_WINDOW,inputCapabilities,imageByteLength} from './transport.mjs';
import {CATALOG_URL} from './catalog-auth.mjs';
import {LEGACY_URL} from './legacy.mjs';
import {parseCatalog} from './catalog.mjs';
import {decodeProbeBody} from '../../../experiments/qoder-provider/probe-wire.mjs';
const png=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.alloc(16)]).toString('base64');
const image={type:'image',mimeType:'image/png',data:png};
const raw=id=>({key:id,display_name:'Fixture',source:'system',enable:true,format:'openai',is_vl:true,max_input_tokens:id==='kmodel_latest'?180000:1000000,context_config:{'400K':{token_count:400000}}});
async function harness(id){
 let entry=raw(id),reads=0;const requests=[];
 const p=await createQoderProvider({authMode:'qodercli',clampMaxTokens:(_m,_c,cap)=>cap,piAI:{ ...transcript,createProvider:p=>p,lazyStream:(_m,fn)=>fn()},getCredential:async()=>{reads++;return{accessToken:'fixture',uid:'fixture',org:'',machineId:'fixture-machine',fingerprint:'a'.repeat(64)};},fetchImpl:async(url,init)=>{if(url===CATALOG_URL)return Response.json({assistant:[entry]});requests.push({url,bytes:Buffer.byteLength(init.body),body:decodeProbeBody(init.body)});return new Response('',{status:403});}});
 const refresh=()=>p.refreshModels({force:true,allowNetwork:true,signal:new AbortController().signal,publish:async v=>v.update()});await refresh();reads=0;
 return{p,requests,model:()=>p.getModels().find(m=>m.id===id),get reads(){return reads;},async update(patch){entry={...entry,...patch};await refresh();reads=0;}};
}
for(const id of EXPANDED_INPUT_MODEL_IDS)test(`${id}: reviewed images and the Codex-aligned 272K managed window require current catalog, with fixed 400K COSY selector`,async()=>{
 const h=await harness(id),model=h.model();assert.deepEqual(model.input,['text','image']);assert.equal(model.contextWindow,272000);assert.equal(model.maxTokens,0);
 // Upstream 403 is an eager pre-stream failure; the encoded request is captured before openQoderStream rejects.
 await assert.rejects(h.p.api.streamSimple(model,{messages:[{role:'user',content:[image]},{role:'toolResult',content:[image]}]},{}),{code:'http_403'});assert.equal(h.requests.length,1);assert.equal(h.requests[0].url,LEGACY_URL);
 const b=h.requests[0].body;assert.equal(b.parameters.context_length,400000);assert.equal(Object.hasOwn(b.parameters,'max_tokens'),false);
 // The COSY image contract mirrors content into contents; text-only messages (e.g. the split tool result) legitimately carry no contents array.
 for(const m of b.messages.filter(m=>Array.isArray(m.content)))assert.deepEqual(m.contents,m.content);
 await h.update({context_config:undefined,max_input_tokens:128000});assert.equal(h.model().contextWindow,128000);await assert.rejects(h.p.api.streamSimple(model,{messages:[]},{}),/catalog_changed_select_again/);assert.equal(h.reads,0);
 await h.update({is_vl:false});assert.deepEqual(h.model().input,['text']);await assert.rejects(h.p.api.streamSimple(h.model(),{messages:[{role:'user',content:[image]}]},{}),/images_not_validated/);assert.equal(h.reads,0);
});
test('all other supported keys remain text-only and preserve their real catalog context window without a 32K cap',async()=>{
 assert.equal(new Set(SUPPORTED_MODEL_IDS).size,4);
 const windows=[128000,200000,256000,400000,1000000];
 for(const [i,id] of SUPPORTED_MODEL_IDS.filter(id=>!EXPANDED_INPUT_MODEL_IDS.includes(id)).entries()){
  const reported=windows[i%windows.length];
  const h=await harness(id);await h.update({max_input_tokens:reported,context_config:undefined});
  assert.equal(h.model().contextWindow,reported);assert.deepEqual(h.model().input,['text']);
  await assert.rejects(h.p.api.streamSimple(h.model(),{messages:[{role:'user',content:[image]}]},{}),/images_not_validated/);assert.equal(h.reads,0);
 }
});
test('inputCapabilities preserves catalog context windows, derives from selectors when max_input_tokens is absent, and falls back safely',()=>{
 const base={id:'gmodel',enabled:true,reviewed:true,format:'openai',reportedImages:true};
 for(const limit of [128000,200000,256000,400000,1000000]){
  assert.deepEqual(inputCapabilities({...base,reportedContextWindow:limit,reportedContexts:[]}),{images:false,contextWindow:limit,contextLength:limit});
 }
 assert.deepEqual(inputCapabilities({...base,reportedContextWindow:undefined,reportedContexts:[200000,400000]}),{images:false,contextWindow:400000,contextLength:400000});
 assert.deepEqual(inputCapabilities({...base,reportedContextWindow:undefined,reportedContexts:[]}),{images:false,contextWindow:DEFAULT_CONTEXT_WINDOW,contextLength:DEFAULT_CONTEXT_WINDOW});
 assert.deepEqual(inputCapabilities(undefined),{images:false,contextWindow:DEFAULT_CONTEXT_WINDOW,contextLength:DEFAULT_CONTEXT_WINDOW});
 for(const bad of [-1,0,4095,100000001,NaN,'200000',null]){
  assert.deepEqual(inputCapabilities({...base,reportedContextWindow:bad,reportedContexts:[]}),{images:false,contextWindow:DEFAULT_CONTEXT_WINDOW,contextLength:DEFAULT_CONTEXT_WINDOW});
 }
});
test('startup declarations expose reviewed maxima, but unavailable accounts cannot dispatch them',async()=>{
 let reads=0;const p=await createQoderProvider({authMode:'qodercli',getCredential:async()=>{reads++;},piAI:{ ...transcript,createProvider:p=>p,lazyStream:(_m,fn)=>fn()}});
 assert.deepEqual(p.filterModels(p.models),[]);
 for(const id of EXPANDED_INPUT_MODEL_IDS){const declared=p.models.find(m=>m.id===id);assert.equal(declared.contextWindow,272000);assert.deepEqual(declared.input,['text','image']);await assert.rejects(p.api.streamSimple(declared,{messages:[{role:'user',content:[image]}]},{}),/catalog_refresh_required/);}
 const single=p.models.find(m=>m.id==='gmodel_latest');assert.equal(single.contextWindow,128000);assert.deepEqual(single.input,['text']);
 assert.equal(reads,0);
});
test('malformed/absent selector declarations do not enable expanded mode, and disabled/unsupported entries cannot grant extra capacity',()=>{
 for(const c of [undefined,null,[],{'400K':{token_count:'400000'}},{'400K':{token_count:1000000}},{'1M':{token_count:1000000}}]){
  assert.equal(parseCatalog({assistant:[{...raw('kmodel_latest'),context_config:c}]})[0].contextWindow,180000);
 }
 for(const c of [undefined,null,[],{'400K':{token_count:'400000'}},{'400K':{token_count:1000000}}]){
  assert.equal(parseCatalog({assistant:[{...raw('ultimate'),max_input_tokens:undefined,context_config:c}]})[0].contextWindow,DEFAULT_CONTEXT_WINDOW);
 }
 for(const patch of [{enable:false},{format:'unknown'}])assert.equal(parseCatalog({assistant:[{...raw('ultimate'),...patch}]})[0].contextWindow,DEFAULT_CONTEXT_WINDOW);
});
test('invalid images, remote URLs, unknown aliases, higher selectors and role overrides fail before auth',async()=>{
 const h=await harness('ultimate');
 for(const block of [{...image,mimeType:'image/gif'},{...image,data:png+'\n'},{...image,data:'AAAA'},{...image,data:''}])await assert.rejects(h.p.api.streamSimple(h.model(),{messages:[{role:'user',content:[block]}]},{}),/invalid_image/);
 await assert.rejects(h.p.api.streamSimple(h.model(),{messages:[{role:'assistant',content:[image]}]},{}),/images_not_validated/);
 // onPayload runs after the payload is built; openQoderStream re-validates it, so a hook cannot smuggle an oversized window, a remote image URL, an unknown message key or an assistant-role image past the gate.
 for(const onPayload of [b=>{b.context_length=1000000;},b=>{b.messages=[{role:'user',contents:[{type:'image_url',image_url:{url:'https://example.invalid/private'}}]}];},b=>{b.messages=[{role:'user',content:[{type:'image_url',image_url:{url:'https://example.invalid/private'}}]}];},b=>{b.messages=[{role:'assistant',content:[{type:'image_url',image_url:{url:'data:image/png;base64,'+png}}]}];}]){
  await assert.rejects(h.p.api.streamSimple(h.model(),{messages:[]},{onPayload}));
 }
 assert.equal(h.reads,0);assert.equal(h.requests.length,0);
});
test('canonical base64 and reviewed image formats remain required without a 24 MiB image cap',()=>{
 assert.equal(imageByteLength(png,'image/png'),24);
 assert.throws(()=>imageByteLength('AQ==','image/jpeg'),/invalid_image/);
 const large=Buffer.alloc(19*1024*1024);Buffer.from([137,80,78,71,13,10,26,10]).copy(large);
 assert.equal(imageByteLength(large.toString('base64'),'image/png'),large.length);
});
test('an oversized image payload is budgeted, never rejected, and stays bounded',async()=>{
 const h=await harness('ultimate');
 const makePng=size=>{const bytes=Buffer.alloc(size);Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes);return{...image,data:bytes.toString('base64')};};
 const images=[makePng(8*1024*1024+1),makePng(2*1024*1024),...Array(31).fill(image)];
 // No aggregate, count or envelope cap may fail the user's request: it is still dispatched.
 await assert.rejects(h.p.api.streamSimple(h.model(),{messages:[{role:'user',content:images}]},{}),{code:'http_403'});
 assert.equal(h.requests.length,1);
 // What changes is which images reach the service: the newest fit the 8 MiB base64 budget,
 // older ones become the placeholder, so the body stays under the observed 413 boundary.
 assert.ok(h.requests[0].bytes<8*1024*1024);
 assert.match(JSON.stringify(h.requests[0].body),/\(image omitted: Qoder request size limit\)/u);
});
