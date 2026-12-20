import * as transcript from '../../runtime/pi/node_modules/@earendil-works/pi-ai/dist/utils/transcript.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { MODELS, createQoderProvider } from './provider.mjs';
import { qoderEnabled } from './session-policy.mjs';
import { CHAT_URL, createQoderFetch } from './transport.mjs';

test('bundled provider is enabled by default, supports explicit opt-out, and rejects ambiguous values', () => {
  for (const env of [{}, {ROTOM_QODER:'1'}]) assert.equal(qoderEnabled(env),true);
  assert.equal(qoderEnabled({ROTOM_QODER:'0'}),false);
  for (const value of ['', 'true', 'yes', '2']) assert.throws(() => qoderEnabled({ROTOM_QODER:value}), /invalid_opt_in/);
});
test('declared catalog exposes the four reviewed models with conservative limits', () => {
  assert.deepEqual(MODELS.map(m=>m.id), ['ultimate','gmodel_latest','kmodel_latest','dfmodel']);
  assert.deepEqual(MODELS.map(m=>m.name), ['Qoder Ultimate','Qoder GLM-5.4','Qoder Kimi-K3.1-Pro','Qoder Deepseek-V4.1-Flash-1214']);
  for (const model of MODELS) {
    assert.equal(model.provider,'qoder'); assert.equal(model.reasoning,true);
    assert.equal(model.maxTokens,0);
  }
  assert.deepEqual(MODELS.map(m=>m.input), [['text','image'],['text'],['text','image'],['text','image']]);
});
for (const [name, patch] of [
  ['other tier',{model:'efficient'}], ['different reviewed tier',{model:'dfmodel'}],
  ['image',{messages:[{role:'user',content:[{type:'image_url',image_url:{url:'https://example.invalid/image'}}]}]}],
  ['thinking off',{enable_thinking:false}], ['effort',{reasoning_effort:'high'}],
  ['opaque history',{messages:[{role:'assistant',content:'x',reasoning_item:{secret:'not sent'}}]}],
]) test(`post-hook ${name} rejected before credentials/network`, async () => {
  let reads=0, calls=0;
  const fetch=createQoderFetch({getToken:async()=>{reads++;return 'fixture';},fetchImpl:async()=>{calls++;}});
  await assert.rejects(fetch(CHAT_URL,{method:'POST',body:JSON.stringify({model:'lite',stream:true,messages:[],...patch})}));
  assert.equal(reads,0);assert.equal(calls,0);
});
test('direct transport keeps the selected model and enables default reasoning', async () => {
  let body;
  const fetch=createQoderFetch({modelId:'gmodel_latest',getToken:async()=> 'fixture',fetchImpl:async(_url,init)=>{body=JSON.parse(init.body);return new Response('',{status:403});}});
  await assert.rejects(fetch(CHAT_URL,{method:'POST',body:JSON.stringify({model:'gmodel_latest',stream:true,messages:[]})}),/http_403/);
  assert.equal(body.model,'gmodel_latest');assert.equal(body.enable_thinking,true);assert.equal(Object.hasOwn(body,'reasoning_effort'),false);
});
test('registration performs no credential access, network, or model selection', async () => {
  let reads=0,network=0;
  const provider=await createQoderProvider({piAI:{ ...transcript,createProvider:x=>x},getToken:async()=>{reads++;},fetchImpl:async()=>{network++;}});
  assert.equal(provider.models.length,4);assert.deepEqual(provider.filterModels(provider.models),[]);assert.equal(reads,0);assert.equal(network,0);
});
