import test from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdirSync,copyFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {Cloud} from './cloud.mjs';
import {openStats} from './stats.mjs';
import {createRouter} from './router.mjs';
import {dashboard} from './dashboard.mjs';

async function listen(t,server){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  return 'http://127.0.0.1:'+server.address().port+'/v1';
}
async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'cloud-test-'));
  const clientFile=join(dir,'clients'),cloudFile=join(dir,'cloud'),file=join(dir,'routes');
  const stats=openStats(join(dir,'stats'));
  t.after(()=>{stats.close();rmSync(dir,{recursive:true,force:true});});
  const state={cloud:[],local:[],offline:false,status:200};
  const baseUrl=await listen(t,http.createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer private-cloud');
    if(req.url==='/v1/models'){
      state.checks=(state.checks??0)+1;
      if(state.catalogError)return res.writeHead(503).end();
      return res.end(JSON.stringify({data:state.catalog??[{id:'org/chat',context_length:1000}]}));
    }
    assert.equal(req.url,'/v1/chat/completions');
    let raw='';
    for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    state.cloud.push(body);
    if(state.reject?.[body.model])return res.writeHead(state.reject[body.model],{'retry-after':'90'}).end('private-cloud');
    if(state.rejected)return res.writeHead(401).end('private-cloud');
    if(state.hold){state.entered.resolve();await state.hold.promise;}
    const usage=state.missing?undefined:{prompt_tokens:120,completion_tokens:20};
    if(body.stream){
      res.writeHead(200,{'content-type':'text/event-stream'});
      return res.end('data: '+JSON.stringify({id:'chatcmpl-demo',object:'chat.completion.chunk',model:body.model,choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:'stop'}]})+'\n\ndata: '+JSON.stringify({choices:[],usage})+'\n\ndata: [DONE]\n\n');
    }
    res.end(JSON.stringify({model:body.model,usage}));
  }));
  const localUrl=await listen(t,http.createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer private-local');
    if(req.url==='/props')return res.writeHead(404).end();
    if(req.url==='/v1/models')return res.end(JSON.stringify({data:state.offline?[]:[{id:'local'}]}));
    state.local.push(req.url);
    res.writeHead(state.status);
    res.end(JSON.stringify({usage:{prompt_tokens:12,completion_tokens:2}}));
  }));
  const routes=[{id:'lan',baseUrl:localUrl,followLoaded:true,keyEnv:'UP',contextWindow:8192,maxTokens:2048}];
  writeFileSync(file,JSON.stringify(routes));
  const client={name:'pi',hash:createHash('sha256').update('child').digest('hex'),grants:[{id:'lan',url:localUrl}]};
  writeFileSync(clientFile,JSON.stringify([client]));
  const cloud=new Cloud(cloudFile,clientFile,stats.costs,()=>new Map([['lan',routes[0]]]),'master');
  const change=input=>cloud.change({...input,version:cloud.read().version});
  const save=(limits={})=>change({action:'global',enabled:true,daily:null,monthly:null,reference:'test/org/chat',...limits});
  const grant=(name='primary',mode='direct',extra={})=>change({action:'grant',name,mode,models:['test/org/chat'],daily:null,monthly:null,confirm:true,...extra});
  change({action:'provider',kind:'custom',id:'test',baseUrl,token:'private-cloud',enabled:true});
  change({action:'model',id:'test',model:'org/chat',input:1,output:2,quality:90,tools:true,contextWindow:1000,maxTokens:100});
  const policy={members:['lan'],coding:['lan'],fallback:true,concurrency:2,queue:3,waitMs:500};
  const url=await listen(t,createRouter(routes,{ROUTER_API_KEY:'master',UP:'private-local'},file,{policy,clientFile,cloudFile,stats,dashboard}));
  const auth=key=>({authorization:'Bearer '+key});
  const list=async(key='master')=>(await(await fetch(url+'/models',{headers:auth(key)})).json()).data.map(m=>m.id);
  const chat=async(model='test/org/chat',key='master',extra={})=>{
    const r=await fetch(url+'/chat/completions',{method:'POST',headers:auth(key),body:JSON.stringify({model,messages:[],...extra})});
    await r.text();
    return r.status;
  };
  return {dir,state,cloud,cloudFile,clientFile,client,stats,grant,save,change,list,chat,url};
}

test('discovery normalizes prices, parameter labels and provider limits',async t=>{
  const {state,change}=await fixture(t);
  state.catalog=[
    {id:'org/qwen-35b-a3b',name:'Qwen',context_length:131072,top_provider:{max_completion_tokens:8192},
      pricing:{prompt:'0.00000012',completion:'0.0000008'},architecture:{input_modalities:['text','image']},
      supported_parameters:['tools','reasoning']},
    {id:'org/unknown',pricing:{prompt:'-1',completion:''}},
    {id:'org/chat',parameter_count:7500000000,pricing:{prompt:'0',completion:0.000002}}];
  const {models:[first,unknown,known]}=await change({action:'discover',id:'test'});
  assert.deepEqual(first,{id:'org/qwen-35b-a3b',name:'Qwen',context:131072,maxTokens:8192,
    input:0.12,output:0.8,vision:true,tools:true,reasoning:true,size:'35B',inferredSize:true});
  assert.equal(unknown.input,null);
  assert.equal(unknown.output,null);
  assert.equal(unknown.size,null);
  assert.equal(known.size,'7.5B');
  assert.equal(known.inferredSize,false);
  assert.equal(known.input,0);
  assert.equal(known.output,2);
});

test('discovery and explicit permissions avoid exposing credentials or enabling automatic cloud',async t=>{
  const {cloud,cloudFile,change,save,grant,list,chat,state,url}=await fixture(t);
  const id='test/org/chat';
  assert.equal(statSync(cloudFile).mode&0o777,0o600);
  assert.equal((await change({action:'discover',id:'test'})).models[0].id,'org/chat');
  assert.ok(!JSON.stringify(cloud.report()).includes('private-cloud'));
  assert.ok(!(await list()).includes(id));
  grant();
  assert.equal(await chat(),404);
  save();
  assert.ok((await list()).includes(id));
  assert.ok(!(await list()).includes('cloud-only'));
  assert.ok(!(await list('child')).includes(id));
  assert.equal(await chat(id,'child'),404);
  assert.equal(await chat('auto'),200);
  assert.equal(state.cloud.length,0);
  assert.equal(await chat(),200);
  assert.equal(state.cloud[0].model,'org/chat');
  assert.equal(state.cloud[0].max_tokens,100);
  assert.equal(await chat(id,'master',{n:2}),400);
  const headers={'X-Router-Dashboard':'1'};
  const endpoint=new URL('/dashboard/cloud',url);
  assert.equal((await fetch(endpoint,{headers,method:'POST',body:'{}'})).status,403);
  const report=await (await fetch(endpoint,{headers})).json();
  assert.ok(!JSON.stringify(report).includes('private-cloud'));
  assert.equal(report.costs.today,0.00016);
  assert.equal(report.costs.savings,0.000016);
  assert.throws(()=>change({action:'provider',id:'test',kind:'custom',baseUrl:'https://other.invalid/v1'}));
  change({action:'remove',id:'test'});
  assert.equal(await chat(),404);
});

test('free models accept explicit zeros and still track usage after a budget is exhausted',async t=>{
  const {change,save,grant,chat,cloud,state}=await fixture(t);
  const model='google/gemma-4-26b-a4b-it:free',id='test/'+model;
  state.catalog=[{id:'org/chat'},{id:model,pricing:{prompt:'0',completion:'0'}}];
  const config={action:'model',id:'test',model,contextWindow:262144,maxTokens:32768,quality:50,input:0,output:0};
  for(const bad of [null,undefined,'',-1,NaN])assert.throws(()=>change({...config,input:bad}));
  change(config);
  save();
  assert.equal(await chat(id),404);
  grant('primary','direct',{models:['test/org/chat',id]});
  assert.equal(await chat(),200);
  const spent=cloud.report().costs.today;
  assert.ok(spent>0);
  save({daily:0});
  grant('primary','direct',{models:['test/org/chat',id],monthly:0});
  assert.equal(await chat(),402);
  assert.equal(await chat(id),200);
  const costs=cloud.report().costs;
  assert.equal(costs.today,spent);
  const row=costs.models.find(m=>m.model===model);
  assert.equal(row.usd,0);
  assert.equal(row.input,120);
  assert.equal(row.output,20);
});

async function freeFixture(t,retryCloud=false){
  const f=await fixture(t);
  const {state,change,save,grant}=f;
  state.catalog=[{id:'org/chat'},...['small','large'].map(id=>({id,pricing:{prompt:'0',completion:'0'}}))];
  for(const [model,quality] of [['small',50],['large',90]])
    change({action:'model',id:'test',model,quality,input:0,output:0,tools:true,contextWindow:8192,maxTokens:1024});
  save({retryCloud});
  grant('primary','free',{models:['test/org/chat','test/small','test/large']});
  return f;
}

test('free aliases require grants, use quality ordering and never send to paid models',async t=>{
  const {state,grant,list,chat}=await freeFixture(t);
  const ids=await list();
  for(const alias of ['free','free-first','local-then-free'])assert.ok(ids.includes(alias));
  assert.equal(await chat('free','child'),404);
  assert.equal(await chat('auto','master',{models:['org/chat'],route:'fallback'}),200);
  assert.equal(state.cloud[0].model,'large');
  assert.equal(state.cloud[0].models,undefined);
  assert.equal(await chat('free-first'),200);
  assert.equal(await chat('local-then-free'),200);
  assert.equal(state.local.length,1);
  state.offline=true;
  assert.equal(await chat('local-then-free'),200);
  assert.equal(await chat('free','master',{max_tokens:1025}),503);
  assert.deepEqual(state.cloud.map(r=>r.model),['large','large','large']);
  grant('primary','direct',{models:['test/large']});
  assert.ok(!(await list()).includes('free'));
  assert.equal(await chat('free'),404);
  grant('primary','local-first');
  assert.ok(!(await list()).includes('free'));
  assert.equal(await chat('free'),503);
});

test('429 cools down one model, respects Retry-After and does not retry explicit requests',async t=>{
  const {state,chat,url}=await freeFixture(t,true);
  state.reject={large:429,small:429};
  assert.equal(await chat('test/large'),429);
  assert.equal(await chat('test/large'),429);
  assert.equal(state.cloud.length,1);
  const report=await (await fetch(new URL('/dashboard/cloud',url),{headers:{'X-Router-Dashboard':'1'}})).json();
  const health=report.providers[0].models.find(m=>m.model==='large').health;
  assert.equal(health.last,429);
  assert.equal(health.until-health.at,90000);
  assert.ok(!JSON.stringify(report).includes('private-cloud'));
  assert.equal(await chat('free-first'),200);
  assert.equal(state.local.length,1);
  assert.equal(await chat('free'),503);
  assert.deepEqual(state.cloud.map(m=>m.model),['large','small']);
});

test('automatic cloud retry is opt-in and does not replay ambiguous failures',async t=>{
  const {state,save,chat}=await freeFixture(t);
  state.reject={large:429,small:503};
  assert.equal(await chat('free-first'),429);
  assert.equal(state.cloud.length,1);
  save({retryCloud:true});
  assert.equal(await chat('free-first'),503);
  assert.equal(state.local.length,0);
  assert.equal(await chat('free-first'),200);
  assert.equal(state.local.length,1);
});

test('safe rejection tries the next free model and settles each attempt',async t=>{
  const {state,chat,cloud}=await freeFixture(t,true);
  state.reject={large:429};
  assert.equal(await chat('free'),200);
  assert.deepEqual(state.cloud.map(m=>m.model),['large','small']);
  assert.deepEqual(cloud.report().costs.recent.map(r=>r.state).sort(),['metered','rejected']);
});

test('catalog refresh applies paid rate changes, blocks unverified free prices and rechecks queued reservations',async t=>{
  const {cloud,state,change}=await freeFixture(t);
  const client={name:'primary'};
  const refresh=()=>change({action:'discover',id:'test'});
  await refresh();
  const initial=cloud.access(client);
  const large=initial.targets.find(m=>m.model==='large');
  assert.ok(large.health.verifiedFree);
  state.catalog=[{id:'org/chat',pricing:{prompt:0.000002,completion:0.000003}},
    {id:'large',pricing:{prompt:'0.000001',completion:'0'}}];
  await refresh();
  const updated=cloud.access(client);
  const paid=updated.targets.find(m=>m.model==='org/chat');
  assert.equal(paid.input,2);
  assert.equal(paid.output,3);
  assert.deepEqual(paid.health.changed,{input:2,output:3});
  assert.throws(()=>cloud.reserve(client,initial,large,{}),/Price increased/);
  assert.ok(updated.targets.find(m=>m.model==='small').health.blocked);
  state.catalog=[{id:'large'}];
  await refresh();
  assert.throws(()=>cloud.reserve(client,initial,large,{}),/unverified/);
  state.catalog=[{id:'large',pricing:{prompt:'0',completion:'0'}}];
  await refresh();
  assert.ok(!cloud.access(client).targets.find(m=>m.model==='large').health.blocked);
  state.catalogError=true;
  await assert.rejects(refresh,/HTTP 503/);
  assert.throws(()=>cloud.reserve(client,initial,large,{}),/unverified/);
});

test('local-first fallback is opt-in and does not change local-only, manual routes or other clients',async t=>{
  const {state,grant,save,chat,list,clientFile,client}=await fixture(t);
  save();
  assert.throws(()=>grant('pi','local-first',{confirm:false}));
  grant('pi','local-first');
  assert.ok((await list('child')).includes('cloud-only'));
  assert.equal(await chat('auto','child'),200);
  assert.equal(state.cloud.length,0);
  state.status=503;
  assert.equal(await chat('auto','child'),200);
  assert.equal(await chat('local-only','child'),503);
  assert.equal(await chat('lan/local','child'),503);
  assert.equal(await chat('auto'),503);
  state.offline=true;
  assert.equal(await chat('auto','child'),200);
  assert.equal(state.cloud.length,2);
  assert.ok((await list('child')).includes('auto'));
  client.hash=createHash('sha256').update('rotated').digest('hex');
  writeFileSync(clientFile,JSON.stringify([client]));
  assert.equal(await chat('test/org/chat','rotated'),404);
});

test('concurrent reservations enforce global and client limits and retain missing usage',async t=>{
  const {state,grant,save,chat,cloud}=await fixture(t);
  grant();grant('pi','direct',{monthly:0.0012});
  save({daily:0.0012});
  state.hold=Promise.withResolvers();state.entered=Promise.withResolvers();
  const first=chat('test/org/chat','child',{stream:true});
  await state.entered.promise;
  assert.equal(await chat(),402);
  state.hold.resolve();
  assert.equal(await first,200);
  assert.equal(state.cloud[0].stream_options.include_usage,true);
  assert.equal(cloud.report().costs.month,0.00016);
  save();
  assert.equal(await chat('test/org/chat','child'),402);
  state.missing=true;
  assert.equal(await chat(),200);
  const costs=cloud.report().costs;
  assert.equal(costs.recent[0].state,'unconfirmed');
  assert.equal(costs.month,0.00136);
  assert.equal(state.cloud.length,2);
});

test('cloud-only bypasses local inference, cheapest picks local and quality honors preference',async t=>{
  const {state,save,grant,chat}=await fixture(t);
  save();grant('primary','cloud-only');
  assert.equal(await chat('auto'),200);
  assert.equal(state.local.length,0);
  assert.equal(await chat('cheapest'),200);
  assert.equal(state.local.length,1);
  assert.equal(await chat('quality-first'),200);
  assert.equal(state.cloud.length,2);
});

test('Pi discovers and streams a published cloud model through one provider',{skip:!process.env.TEST_PI},async t=>{
  const {dir,save,grant,url,state,cloud}=await fixture(t);
  save();grant();
  mkdirSync(join(dir,'extensions'));
  copyFileSync('router-models.ts',join(dir,'extensions/router-models.ts'));
  writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{router:{
    baseUrl:url,apiKey:'master',api:'openai-completions',models:[]
  }}}));
  const run=promisify(execFile)('pi',['--no-session','--no-tools','--provider','router','--model','test/org/chat','-p','hello'],
    {cwd:dir,timeout:14000,env:{PATH:process.env.PATH,HOME:dir,PI_CODING_AGENT_DIR:dir,PI_OFFLINE:'1'}});
  run.child.stdin.end();
  assert.match((await run).stdout,/ok/);
  assert.equal(state.cloud.length,1);
  assert.equal(cloud.report().costs.month,0.00016);
});

test('legacy external aliases cannot bypass cloud permissions',async t=>{
  const stats=openStats(':memory:');
  t.after(()=>stats.close());
  const route={id:'legacy',baseUrl:'https://example.invalid/v1',keyEnv:'SECRET',model:'test'};
  const url=await listen(t,createRouter([route],{ROUTER_API_KEY:'owner'},null,{stats,cloudFile:'.no-cloud-test'}));
  const headers={authorization:'Bearer owner'};
  assert.deepEqual((await (await fetch(url+'/models',{headers})).json()).data,[]);
  assert.equal((await fetch(url+'/chat/completions',{headers,method:'POST',body:'{"model":"legacy"}'})).status,403);
});

test('upstream key errors are redacted and rejected requests release their reservations',async t=>{
  const {state,save,grant,url,cloud}=await fixture(t);
  save();grant();state.rejected=true;
  const r=await fetch(url+'/chat/completions',{method:'POST',headers:{authorization:'Bearer master'},
    body:JSON.stringify({model:'test/org/chat',messages:[]})});
  assert.equal(r.status,401);
  assert.ok(!(await r.text()).includes('private-cloud'));
  assert.equal(cloud.report().costs.month,0);
  assert.equal(cloud.report().costs.recent[0].state,'rejected');
});

test('catalog checks are shared and cooldowns expire without an inference probe',async t=>{
  const {cloud,state}=await freeFixture(t);
  await cloud.refresh();
  const checks=state.checks;
  await Promise.all([cloud.refresh(),cloud.refresh()]);
  assert.equal(state.checks,checks);
  const target=cloud.access({name:'primary'}).targets.find(m=>m.model==='large');
  cloud.observe(target,429,'90');
  assert.equal(cloud.access({name:'primary'}).targets.find(m=>m.model==='large').health.blocked,'Cooling down');
  const now=Date.now();
  t.mock.method(Date,'now',()=>now+91000);
  assert.ok(!cloud.access({name:'primary'}).targets.find(m=>m.model==='large').health.blocked);
  t.mock.method(Date,'now',()=>now+16*60000);
  await Promise.all([cloud.refresh(),cloud.refresh()]);
  assert.equal(state.checks,checks+1);
  assert.equal(state.cloud.length,0);
});

test('free OpenRouter requests enforce zero price caps and exclude extra fees',async t=>{
  const {cloud,state,change}=await freeFixture(t);
  state.catalog[1].pricing.request='0.001';
  await change({action:'discover',id:'test'});
  const client={name:'primary'};
  const access=cloud.access(client);
  const target=access.targets.find(m=>m.model==='large');
  assert.ok(access.targets.find(m=>m.model==='small').health.blocked);
  const openrouter={...target,kind:'openrouter'};
  const {payload,settle}=cloud.reserve(client,access,openrouter,{provider:{max_price:{prompt:42}}});
  assert.deepEqual(payload.provider.max_price,{prompt:0,completion:0,request:0,image:0});
  settle(null,true);
  assert.throws(()=>cloud.reserve(client,access,openrouter,{plugins:[{id:'web'}]}),/add-ons/);
});

test('custom groups enforce automatic access, paid opt-in, both price caps and budgets',async t=>{
  const {grant,save,stats,chat,list,state}=await freeFixture(t);
  const store=stats.virtuals;
  const members=['cloud/test/org/chat','cloud/test/large','local/lan'];
  function group(options={}){
    store.change({action:'save',version:store.find('combo')?.version??null,id:'combo',strategy:'priority',
      minContext:0,maxPrice:null,enabled:true,keys:['primary'],members,...options},[{name:'primary'}],new Set(),new Set(members));
  }
  group();
  assert.ok((await list()).includes('combo'));
  assert.equal(await chat('combo'),200);
  assert.equal(state.cloud.at(-1).model,'large');
  group({paid:true,maxPrice:1});
  await chat('combo');
  assert.equal(state.cloud.at(-1).model,'large');
  group({paid:true,maxPrice:2});
  await chat('combo');
  assert.equal(state.cloud.at(-1).model,'org/chat');
  group({paid:true,strategy:'cheapest'});
  await chat('combo');
  assert.equal(state.cloud.at(-1).model,'large');
  group({paid:true});
  save({daily:0});
  await chat('combo');
  assert.equal(state.cloud.at(-1).model,'large');
  grant('primary','direct',{models:['test/org/chat','test/large']});
  await chat('combo');
  assert.equal(state.local.length,1);
});

test('task stays local even with cloud-first access and task preferences cannot bypass paid limits',async t=>{
  const {stats,state,chat,grant}=await freeFixture(t);
  grant('primary','cloud-only',{models:['test/org/chat','test/large']});
  const members=['local/lan','cloud/test/org/chat','cloud/test/large'];
  const store=stats.virtuals;
  function save(paid,maxPrice){
    store.change({action:'save',version:store.find('helper')?.version??null,id:'helper',strategy:'task',
      preferred:{coding:'cloud/test/org/chat',translation:'cloud/test/large'},minContext:0,maxPrice,enabled:true,
      keys:['primary'],members,paid},[{name:'primary'}],new Set(),new Set(members));
  }
  const ask=(model,content)=>chat(model,'master',{messages:[{role:'user',content}]});
  assert.equal(await ask('task','Write a function'),200);
  assert.equal(state.cloud.length,0);
  save(false,null);
  assert.equal(await ask('helper','Write a function'),200);
  assert.equal(state.cloud.length,0);
  assert.equal(await ask('helper','Translate into French'),200);
  assert.equal(state.cloud.at(-1).model,'large');
  save(true,1);
  assert.equal(await ask('helper','Write a function'),200);
  assert.equal(state.cloud.length,1);
  save(true,2);
  assert.equal(await ask('helper','Write a function'),200);
  assert.equal(state.cloud.at(-1).model,'org/chat');
});
