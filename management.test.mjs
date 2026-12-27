import {openStats} from './stats.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync,copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync,writeFileSync,readFileSync,rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { ModelManager } from './management.mjs';
import { Scheduler } from './routing.mjs';
import { createRouter } from './router.mjs';
import { dashboard } from './dashboard.mjs';

async function listen(t,server){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  return 'http://127.0.0.1:'+server.address().port;
}
async function fixture(t,type='maya',options={}){
  const dir=mkdtempSync(join(tmpdir(),'library-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'routes.json'), clientFile=join(dir,'client.json');
  const state={index:0,loaded:true,context:8192,busy:false};
  const calls=[];
  const baseUrl=await listen(t,http.createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer private');
    const send=(obj)=>res.end(JSON.stringify(obj));
    const model=state.index?'glm':'deep';
    if(req.method==='POST'){
      let text='';
      for await(const c of req) text+=c;
      const body=JSON.parse(text);
      calls.push({path:req.url,body});
      if(req.url==='/v1/chat/completions' && body.stream){
        res.writeHead(200,{'content-type':'text/event-stream'});
        return res.end('data: {"id":"chatcmpl-demo","object":"chat.completion.chunk","model":"glm","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      }
      if(req.url==='/api/models/switch'){
        if(state.delay)await state.delay();
        state.index=Number(body.file[0]);
        state.loaded=true;
        return send({restarts:true});
      }
      if(req.url==='/api/context') state.context=body.max_context;
      if(['/load','/models/load'].includes(req.url)){
        if(type==='llama' && body.model)state.index=Number(body.model==='glm');
        state.loaded=true;
      }
      if(['/unload','/models/unload'].includes(req.url)) state.loaded=false;
      return send({success:true});
    }
    switch(req.url){
      case '/props':return send(type==='llama'?{role:'router'}:{build_info:type==='maya'?'Strata ds4-0.1':'Strata 0.1.59'});
      case '/health':return send({status:'ok',model,loaded:state.loaded,max_context:state.context});
      case '/metrics':return send({hardware:{ram_used:2**30,ram_total:5*2**30},live:{state:state.busy?'generating':'idle'},requests:[{private:'never-return'}]});
      case '/api/models':return send({loaded:state.loaded,restarts:true,can_unload:true,models:['deep','glm','glm','broken'].map((m,i)=>({
        file:i+'-private.json',quant:'q'+i,model:m,running:i===state.index,ok:i!==3,settings:{context:state.context},
        context_range:{min:1024,max:16384},command:{args:['never-return']}
      }))});
      case '/models':
        if(type==='llama')return send({data:['deep','glm'].map((id,i)=>({id,
          status:{value:state.loaded && i===state.index?'loaded':'unloaded'}}))});
      case '/v1/models':return send({data:[{id:model,status:{value:state.loaded?'loaded':'unloaded'}}]});
      default:res.writeHead(404).end();
    }
  }))+'/v1';
  const route={id:'lan',baseUrl,keyEnv:'UP',followLoaded:true,contextWindow:8192,maxTokens:2048};
  writeFileSync(file,JSON.stringify([route]));
  writeFileSync(clientFile,JSON.stringify([{name:'limited',grants:[{url:baseUrl,id:'lan'}],hash:createHash('sha256').update('extra').digest('hex')}]));
  const scheduler=new Scheduler();
  const management={pollMs:1,deadlineMs:500};
  const manager=new ModelManager(scheduler,management);
  const target={...route,token:'private'};
  const list=()=>manager.list(target);
  async function change(index,action,options={}){
    const {models,stamp}=await list();
    return manager.change(target,{ref:models[index]?.ref,stamp,action,...options},file,readFileSync(file,'utf8'));
  }
  const url=await listen(t,createRouter([route],{ROUTER_API_KEY:'owner',UP:'private'},file,{management,clientFile,dashboard,...options}));
  const auth=key=>({authorization:'Bearer '+key});
  const chat=(key='owner')=>fetch(url+'/v1/chat/completions',{method:'POST',headers:auth(key),
    body:JSON.stringify({model:'lan/@work',max_tokens:800,temperature:0.4})});
  const configure=(values)=>change(0,'automation',{automation:{mode:'replace',idleMinutes:0,
    minRamGiB:0,minVramGiB:0,pinned:[],...values}});
  const request=(model,key='owner')=>fetch(url+'/v1/chat/completions',{method:'POST',
    headers:auth(key),body:JSON.stringify({model,messages:[]})});
  const catalog=async(key='owner')=>(await(await fetch(url+'/v1/models',{headers:auth(key)})).json()).data.filter(m=>m.catalog);
  return {state,calls,target,scheduler,list,change,url,chat,auth,dir,manager,configure,request,catalog,clientFile};
}

test('Maya library sanitizes inventory, guards busy engines and switches exact quantization',async t=>{
  const {list,change,state,calls,scheduler,target,url}=await fixture(t);
  const headers={'x-router-dashboard':'1'};
  const j=await (await fetch(url+'/dashboard/library?id=lan',{headers})).json();
  assert.ok(!JSON.stringify(j).includes('private')&&!JSON.stringify(j).includes('never-return'));
  assert.equal(j.models.length,4);
  assert.notEqual(j.models[1].ref,j.models[2].ref);
  assert.equal((await fetch(url+'/dashboard/library',{method:'POST',headers,body:'{}'})).status,403);
  await assert.rejects(change(3,'load'),/incomplete/);
  await assert.rejects(change(1,'load',{stamp:'old'}),/changed/);
  state.busy=true;
  await assert.rejects(change(1,'load'),/busy/);
  state.busy=false;
  scheduler.slot(target).active=1;
  await assert.rejects(change(1,'load'),/requests/);
  scheduler.slot(target).active=0;
  await assert.rejects(change(0,'context',{context:1}),/Invalid/);
  assert.equal(calls.length,0);
  await change(0,'context',{context:16384});
  assert.equal((await list()).models[0].context,16384);
  await change(2,'load');
  assert.deepEqual(calls.at(-1),{path:'/api/models/switch',body:{file:'2-private.json'}});
  await change(2,'unload');
  assert.equal(state.loaded,false);
  await change(2,'load');
  assert.equal(state.loaded,true);
});
for (const backend of ['strata','llama']) test(backend+' uses native lifecycle calls',async t=>{
  const {change,calls}=await fixture(t,backend);
  await change(0,'unload');await change(0,'load');
  assert.deepEqual(calls.map(c=>c.path),backend==='llama'?['/models/unload','/models/load']:['/unload','/load']);
  assert.deepEqual(calls[0].body,backend==='llama'?{model:'deep'}:{});
});
test('presets require explicit auto-load, protect restricted clients and apply inference settings',async t=>{
  const {change,chat,url,calls,auth}=await fixture(t);
  const options={name:'work',params:{temperature:0.2,top_p:0.8},maxTokens:512};
  await change(1,'save-preset',options);
  const catalog=async key=>(await(await fetch(url+'/v1/models',{headers:auth(key)})).json()).data;
  assert.ok((await catalog('owner')).some(m=>m.id==='lan/@work'));
  assert.ok(!(await catalog('extra')).some(m=>m.id==='lan/@work'));
  assert.equal((await chat()).status,409);
  await change(1,'save-preset',{...options,auto:true});
  assert.equal((await chat('extra')).status,403);
  assert.equal(calls.length,0);
  assert.equal((await chat()).status,200);
  assert.deepEqual(calls.map(c=>c.path),['/api/models/switch','/v1/chat/completions']);
  assert.deepEqual(calls.at(-1).body,{temperature:0.4,top_p:0.8,max_tokens:512,model:'glm'});
  await change(1,'delete-preset',{name:'work'});
  assert.equal((await chat()).status,403);
});

test('Pi selects an on-demand quantization and streams from the loaded model',{skip:!process.env.TEST_PI},async t=>{
  const {dir,change,url,calls,configure}=await fixture(t);
  await change(2,'save-preset',{name:'work',params:{top_p:0.87},maxTokens:1234,auto:true});
  mkdirSync(join(dir,'extensions'));
  copyFileSync('router-models.ts',join(dir,'extensions/router-models.ts'));
  writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{router:{
    baseUrl:url+'/v1',apiKey:'owner',api:'openai-completions',models:[]
  }}}));
  const run=promisify(execFile)('pi',['--no-session','--no-tools','--provider','router','--model','lan/@work','-p','hello'],
    {cwd:dir,timeout:14000,env:{PATH:process.env.PATH,HOME:dir,PI_CODING_AGENT_DIR:dir,PI_OFFLINE:'1'}});
  run.child.stdin.end();
  assert.match((await run).stdout,/OK/);
  assert.deepEqual(calls[0],{path:'/api/models/switch',body:{file:'2-private.json'}});
  assert.equal(calls[1].body.model,'glm');
  assert.equal(calls[1].body.top_p,0.87);
  await configure({});
  const select=promisify(execFile)('pi',['--no-session','--no-tools','--provider','router','--model','catalog/glm/q1','-p','hello'],
    {cwd:dir,timeout:14000,env:{PATH:process.env.PATH,HOME:dir,PI_CODING_AGENT_DIR:dir,PI_OFFLINE:'1'}});
  select.child.stdin.end();
  assert.match((await select).stdout,/OK/);
  assert.equal(calls[2].body.file,'1-private.json');
  assert.equal(calls[3].body.model,'glm');
});

test('catalog follows explicit load and replacement policies, variants, grants and memory limits',async t=>{
  const {state,calls,configure,request,catalog,clientFile,list}=await fixture(t);
  const id='catalog/glm/q2';
  assert.deepEqual(await catalog(),[]);
  assert.equal((await request(id)).status,404);
  await configure({mode:'empty'});
  const data=await catalog('extra');
  assert.deepEqual(data.map(m=>m.id),['catalog/deep/q0','catalog/glm/q1',id]);
  assert.equal(data[2].context_length,8192);
  assert.equal(data[2].loaded,false);
  assert.equal((await request(id)).status,409);
  await configure({pinned:[(await list()).models[0].ref]});
  assert.equal((await request(id)).status,409);
  await configure({minRamGiB:5});
  assert.equal((await request(id)).status,409);
  await configure({minVramGiB:1});
  assert.equal((await request(id)).status,409);
  await configure({minRamGiB:4});
  state.busy=true;
  assert.equal((await request(id)).status,409);
  state.busy=false;
  const clients=JSON.parse(readFileSync(clientFile));
  clients[0].grants[0].model='deep';
  writeFileSync(clientFile,JSON.stringify(clients));
  assert.deepEqual((await catalog('extra')).map(m=>m.id),['catalog/deep/q0']);
  assert.equal((await request(id,'extra')).status,404);
  assert.equal(calls.length,0);
  assert.equal((await request(id)).status,200);
  assert.equal(state.index,2);
  assert.equal(calls[0].body.file,'2-private.json');
  assert.equal(calls[1].body.model,'glm');
  assert.equal((await catalog()).find(m=>m.id===id).loaded,true);
  await configure({mode:'off'});
  assert.equal((await request(id)).status,404);
  assert.equal((await request('lan/glm')).status,200);
});

test('exclusive catalog requests serialize competing switches and reuse the loaded variant',async t=>{
  const {calls,configure,request}=await fixture(t);
  await configure({});
  const a='catalog/glm/q1',b='catalog/glm/q2';
  const results=await Promise.all([request(a),request(a),request(b)]);
  assert.deepEqual(results.map(r=>r.status),[200,200,200]);
  assert.equal(calls.filter(c=>c.path==='/v1/chat/completions').length,3);
  assert.equal(calls[0].path,'/api/models/switch');
  assert.equal(calls[1].path,'/v1/chat/completions');
  const switches=calls.filter(c=>c.path==='/api/models/switch').length;
  assert.ok(switches>=2 && switches<=3);
});

test('idle timer respects pinned, busy and queued models and an empty server can reload',async t=>{
  const {manager,state,target,scheduler,calls,list,configure,request}=await fixture(t,'strata');
  const slot=scheduler.slot(target);
  const model=(await list()).models[0];
  target.automation={idleMinutes:1,pinned:[model.ref]};
  const tick=()=>manager.idle(target);
  slot.lastUsed=0;
  await tick();
  target.automation.pinned=[];
  slot.active=1;
  await tick();
  slot.active=0;
  state.busy=true;
  await tick();
  state.busy=false;
  await tick();
  assert.equal(calls.length,0);
  slot.lastUsed=0;
  await tick();
  assert.equal(state.loaded,false);
  await configure({mode:'empty'});
  assert.equal((await request('catalog/deep','extra')).status,200);
  assert.deepEqual(calls.map(c=>c.path),['/unload','/load','/v1/chat/completions']);
});

test('an explicit server policy also restricts previously authorized automatic presets',async t=>{
  const {change,configure,chat,calls}=await fixture(t);
  await change(1,'save-preset',{name:'work',params:{},maxTokens:512,auto:true});
  await configure({mode:'off'});
  assert.equal((await chat()).status,409);
  await configure({mode:'empty'});
  assert.equal((await chat()).status,409);
  assert.equal(calls.length,0);
  await configure({mode:'replace'});
  assert.equal((await chat()).status,200);
});

test('llama.cpp releases the prior model only in replace mode',async t=>{
  const {calls,configure,request}=await fixture(t,'llama');
  await configure({mode:'empty'});
  assert.equal((await request('catalog/glm')).status,409);
  assert.equal(calls.length,0);
  await configure({});
  assert.equal((await request('catalog/glm')).status,200);
  assert.deepEqual(calls.map(c=>[c.path,c.body.model]),[
    ['/models/unload','deep'],['/models/load','glm'],['/v1/chat/completions','glm']
  ]);
});

test('requests wait through a restart, reuse one switch and recheck client revocation',async t=>{
  const {state,calls,configure,request,clientFile}=await fixture(t);
  await configure({});
  const start=Promise.withResolvers(),finish=Promise.withResolvers();
  state.delay=()=>{start.resolve();return finish.promise;};
  const first=request('catalog/glm/q1');
  await start.promise;
  const again=request('catalog/glm/q1');
  const revoked=request('catalog/glm/q2','extra');
  await new Promise(resolve=>setTimeout(resolve,60));
  writeFileSync(clientFile,'[]');
  finish.resolve();
  assert.equal((await first).status,200);
  assert.equal((await again).status,200);
  assert.equal((await revoked).status,401);
  assert.deepEqual(calls.map(c=>c.path),['/api/models/switch','/v1/chat/completions','/v1/chat/completions']);
});

test('auto requires opt-in and a measured benefit before switching the exact variant',async t=>{
  const stats=openStats(':memory:');
  t.after(()=>stats.close());
  const policy={members:['lan'],coding:['lan'],concurrency:1,queue:2,waitMs:500,fallback:true};
  const {request,calls,configure}=await fixture(t,'maya',{stats,policy});
  const store=stats.learning;
  const row={started:Date.now(),route:'lan',status:'complete',source:'manual'};
  store.record({...row,model:'deep',variant:'q0',speed:10});
  store.record({...row,model:'glm',variant:'q2',load_ms:1000,speed:80});
  await configure({});
  assert.equal((await request('auto')).status,200);
  assert.equal(calls[0].body.model,'deep');
  store.save({...store.settings(),cold:true});
  await configure({mode:'empty'});
  assert.equal((await request('auto')).status,200);
  assert.equal(calls[1].body.model,'deep');
  await configure({});
  assert.equal((await request('auto')).status,200);
  assert.deepEqual(calls[2],{path:'/api/models/switch',body:{file:'2-private.json'}});
  assert.equal(calls[3].body.model,'glm');
  assert.match(store.decisions()[0].reason,/including load/);
});

test('custom library member honors automation and simulation never switches models',async t=>{
  const stats=openStats(':memory:');
  t.after(()=>stats.close());
  const {url,configure,calls,request,state}=await fixture(t,'maya',{stats});
  await configure({mode:'replace'});
  const key='library/lan/catalog/glm/q2';
  const save=autoload=>stats.virtuals.change({action:'save',id:'switcher',enabled:true,members:[key],
    strategy:'priority',minContext:0,maxPrice:null,keys:['primary'],autoload,version:stats.virtuals.find('switcher')?.version??null},
    [{name:'primary'}],new Set(),new Set([key]));
  save(false);
  assert.equal((await request('switcher')).status,503);
  save(true);
  const preview=await (await fetch(url+'/dashboard/virtual?simulate=switcher&client=primary',
    {headers:{'X-Router-Dashboard':'1'}})).json();
  assert.equal(preview.results[0].state,'Selected');
  assert.match(preview.results[0].reason,/load required/);
  assert.equal(calls.length,0);
  assert.equal((await request('switcher')).status,200);
  assert.equal(state.index,2);
  assert.equal(calls.at(-1).body.model,'glm');
});

test('Pi selects a custom alias through the router and streams the concrete model', {skip:!process.env.TEST_PI},async t=>{
  const stats=openStats(':memory:');
  t.after(()=>stats.close());
  const {dir,url,calls}=await fixture(t,'maya',{stats});
  stats.virtuals.change({action:'save',id:'my-coder',enabled:true,members:['local/lan'],
    strategy:'priority',minContext:0,maxPrice:null,keys:['primary'],version:null},
    [{name:'primary'}],new Set(),new Set(['local/lan']));
  mkdirSync(join(dir,'extensions'));
  copyFileSync('router-models.ts',join(dir,'extensions/router-models.ts'));
  writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{router:{
    baseUrl:url+'/v1',apiKey:'owner',api:'openai-completions',models:[]
  }}}));
  const run=promisify(execFile)('pi',['--no-session','--no-tools','--provider','router','--model','my-coder','-p','hello'],
    {cwd:dir,timeout:14000,env:{PATH:process.env.PATH,HOME:dir,PI_CODING_AGENT_DIR:dir,PI_OFFLINE:'1'}});
  run.child.stdin.end();
  assert.match((await run).stdout,/OK/);
  assert.equal(calls.length,1);
  assert.equal(calls[0].body.model,'deep');
});
