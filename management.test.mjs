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
async function fixture(t,type='maya'){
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
        state.index=Number(body.file[0]);
        state.loaded=true;
        return send({restarts:true});
      }
      if(req.url==='/api/context') state.context=body.max_context;
      if(['/load','/models/load'].includes(req.url)) state.loaded=true;
      if(['/unload','/models/unload'].includes(req.url)) state.loaded=false;
      return send({success:true});
    }
    switch(req.url){
      case '/props':return send(type==='llama'?{role:'router'}:{build_info:type==='maya'?'Strata ds4-0.1':'Strata 0.1.59'});
      case '/health':return send({status:'ok',model,loaded:state.loaded,max_context:state.context});
      case '/metrics':return send({live:{state:state.busy?'generating':'idle'},requests:[{private:'never-return'}]});
      case '/api/models':return send({loaded:state.loaded,restarts:true,can_unload:true,models:['deep','glm','glm','broken'].map((m,i)=>({
        file:i+'-private.json',quant:'q'+i,model:m,running:i===state.index,ok:i!==3,settings:{context:state.context},
        context_range:{min:1024,max:16384},command:{args:['never-return']}
      }))});
      case '/models':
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
  const url=await listen(t,createRouter([route],{ROUTER_API_KEY:'owner',UP:'private'},file,{management,clientFile,dashboard}));
  const auth=key=>({authorization:'Bearer '+key});
  const chat=(key='owner')=>fetch(url+'/v1/chat/completions',{method:'POST',headers:auth(key),
    body:JSON.stringify({model:'lan/@work',max_tokens:800,temperature:0.4})});
  return {state,calls,target,scheduler,list,change,url,chat,auth,dir};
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
  const {dir,change,url,calls}=await fixture(t);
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
});
