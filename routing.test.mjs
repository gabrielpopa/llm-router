import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import http from 'node:http';
import {createRouter} from './router.mjs';
import {local} from './routing.mjs';
import {openStats} from './stats.mjs';

async function listen(t,server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  return 'http://127.0.0.1:'+server.address().port+'/v1';
}
async function fixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),'phase4-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const policy={members:['a','b'],coding:['a','b'],fallback:true,concurrency:1,queue:1,waitMs:450};
  const calls=[], routes=[], states={};
  for (const id of policy.members) {
    const state=states[id]={model:id+'-model',status:200,checks:0,vision:id==='b'};
    const baseUrl=await listen(t,http.createServer(async(req,res)=>{
      if (req.headers.authorization!=='Bearer key-'+id) return res.writeHead(401).end();
      if(req.url==='/props') return res.writeHead(404).end();
      if(req.url==='/v1/models'){
        state.checks++;
        if (state.offline) return res.writeHead(503).end();
        return res.end(JSON.stringify({data:[{id:state.model,context_length:id==='b'?65536:8192,
          capabilities:{vision:state.vision,reasoning:true,tools:true}}]}));
      }
      let raw='';
      for await(const c of req) raw+=c;
      calls.push({id,body:JSON.parse(raw)});
      if (state.hold) await state.hold;
      if(state.truncate){
        res.writeHead(200,{'content-type':'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        return setTimeout(()=>res.destroy(),10);
      }
      res.writeHead(state.status,{'content-type':'application/json'});
      res.end(JSON.stringify({model:state.model,usage:{completion_tokens:10},timings:{predicted_per_second:id==='a'?10:50}}));
    }));
    routes.push({id,baseUrl,followLoaded:true,keyEnv:id,contextWindow:8192,maxTokens:2048});
  }
  writeFileSync(join(cwd,'routes.json'),JSON.stringify(routes));
  const clientFile=join(cwd,'.clients.json');
  const keys=(...args)=>execFileSync(process.execPath,[fileURLToPath(new URL('./keys.mjs',import.meta.url)),...args],
    {cwd,encoding:'utf8'}).trim().split('\n').at(-1);
  const stats=openStats(':memory:');
  t.after(()=>stats.close());
  const server=createRouter(routes,{ROUTER_API_KEY:'owner',a:'key-a',b:'key-b'},undefined,{policy,clientFile,stats});
  const base=await listen(t,server);
  const chat=(model,key='owner',extra={},signal)=>fetch(base+'/chat/completions',{method:'POST',
    headers:{authorization:'Bearer '+key},body:JSON.stringify({model,...extra}),signal});
  const list=async(key='owner')=>(await(await fetch(base+'/models',{headers:{authorization:'Bearer '+key}})).json()).data;
  return {states,policy,chat,list,calls,keys,clientFile,stats};
}

test('discovery and routing respect measured speed, capability, availability and context',async t=>{
  const {chat,list,states,calls}=await fixture(t);
  const rows=await list();
  assert.deepEqual(rows.slice(2).map(r=>r.id),['auto','fast','coding','vision','reasoning','large-context','local-only','balanced','efficient','available']);
  assert.equal(rows.find(r=>r.id==='auto').context_length,8192);
  assert.equal(rows.find(r=>r.id==='large-context').context_length,65536);
  for(const name of ['a','b','fast','auto','coding','large-context','vision','reasoning','local-only'])
    assert.equal((await chat(name)).status,200);
  assert.deepEqual(calls.map(c=>c.id),['a','b','b','b','a','b','b','b','b']);
  await chat('coding','owner',{messages:[{content:[{type:'image_url'}]}]});
  assert.equal(calls.at(-1).id,'b');
  states.b.offline=true;
  assert.ok(!(await list()).some(r=>r.id==='vision'));
  assert.equal((await chat('vision')).status,503);
  assert.equal((await chat('fast')).headers.get('x-router-route'),'a');
  assert.equal(local({baseUrl:'https://api.openai.com/v1'}),false);
  assert.equal(local({baseUrl:'https://192.168.1.1.example.org/v1'}),false);
});

test('direct calls stay pinned and fallback is limited to transient pre-stream failures',async t=>{
  const {chat,policy,states,calls,stats}=await fixture(t);
  states.a.status=503;
  assert.equal((await chat('a')).status,503);
  assert.equal(calls.length,1);
  assert.equal((await chat('coding')).headers.get('x-router-route'),'b');
  assert.equal(calls.at(-1).body.model,'b-model');
  assert.equal(stats.report().recent.find(r=>r.requested==='coding').attempts,2);
  policy.fallback=false;
  assert.equal((await chat('coding')).status,503);
  policy.fallback=true;
  states.a.status=400;
  assert.equal((await chat('coding')).status,400);
  states.a.truncate=true;
  const response=await chat('coding','owner',{stream:true});
  await assert.rejects(response.text());
  for(let n=0;n<100 && stats.report().active.length;n++) await delay(5);
  assert.equal(stats.report().active.length,0);
  assert.equal(calls.filter(c=>c.id==='b').length,1);
});

test('grants, quota, rotation, exact models and revocation also cover virtual routes',async t=>{
  const {chat,list,keys,clientFile,states,calls,stats}=await fixture(t);
  const key=keys('add','editor','a/a-model','1');
  assert.ok(key.startsWith('lr_'));
  assert.ok(!readFileSync(clientFile,'utf8').includes(key));
  const models=await list(key);
  assert.ok(!models.some(m=>m.id.startsWith('b/')||m.id==='vision'));
  assert.equal(states.b.checks,0);
  assert.equal((await chat('b',key)).status,403);
  states.a.status=503;
  assert.equal((await chat('auto',key)).status,503);
  assert.equal(calls.length,1);
  assert.equal((await chat('auto',key)).status,429);
  keys('edit','editor','a/a-model','0');
  states.a.model='swapped';
  assert.deepEqual(await list(key),[]);
  assert.equal((await chat('a',key)).status,403);
  keys('edit','editor','b');
  const rotated=keys('rotate','editor');
  assert.equal((await chat('auto',key)).status,401);
  assert.equal((await chat('auto',rotated)).headers.get('x-router-route'),'b');
  keys('revoke','editor');
  assert.equal((await chat('auto',rotated)).status,401);
  assert.equal(stats.report().clients[0].client,'editor');
});

test('same-model pool alternates on ties and queues reject overflow and expire',async t=>{
  const {states,list,chat,calls}=await fixture(t);
  states.a.model=states.b.model='org/model';
  assert.ok((await list()).some(m=>m.id==='pool/org/model'));
  await chat('pool/org/model');
  await chat('pool/org/model');
  assert.deepEqual(calls.map(c=>c.id),['a','b']);
  let unblock;
  states.a.hold=new Promise(resolve=>{unblock=resolve;});
  const running=chat('a');
  for(let n=0;n<100 && calls.length<3;n++) await delay(5);
  assert.equal((await chat('auto')).headers.get('x-router-route'),'b');
  const waiting=chat('a');
  await delay(25);
  assert.match((await(await chat('a')).json()).error.message,/queue/);
  assert.equal((await waiting).status,429);
  const queued=chat('a');
  await delay(25);
  unblock();
  assert.equal((await running).status,200);
  assert.equal((await queued).status,200);
});

test('aborted and revoked queued requests never reach the upstream',async t=>{
  const {states,chat,keys,calls}=await fixture(t);
  const key=keys('add','temp','a');
  let unblock;
  states.a.hold=new Promise(resolve=>{unblock=resolve;});
  const active=chat('a');
  for(let n=0;n<100 && !calls.length;n++) await delay(5);
  const abort=new AbortController();
  const waiting=chat('a',key,{},abort.signal);
  await delay(20);
  abort.abort();
  await assert.rejects(waiting);
  await delay(20);
  const queued=chat('a',key);
  await delay(20);
  keys('revoke','temp');
  unblock();
  await active;
  assert.equal((await queued).status,401);
  assert.equal(calls.length,1);
});

test('benchmark preferences apply to virtual discovery and decisions while direct routes stay available',async t=>{
  const {chat,list,stats,calls}=await fixture(t);
  const store=stats.learning;
  store.save({...store.settings(),exclude:['b/b-model']});
  assert.ok(!(await list()).some(m=>m.id==='vision'));
  for(const name of ['available','efficient','balanced','auto']){
    assert.equal((await chat(name)).status,200);
    assert.equal(calls.at(-1).id,'a');
    assert.equal(store.decisions()[0].requested,name);
  }
  assert.equal((await chat('b')).status,200);
  assert.equal(calls.at(-1).id,'b');
  assert.equal(store.decisions().length,4);
  assert.equal(stats.report().totals.requests,5);
});
