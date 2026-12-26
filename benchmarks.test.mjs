import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {Benchmarks} from './benchmarks.mjs';
import {openStats} from './stats.mjs';
import {ModelManager} from './management.mjs';
import {Scheduler,rank} from './routing.mjs';
import {modelKey,defaults} from './performance.mjs';

async function fixture(t){
  const stats=openStats(':memory:');
  const scheduler=new Scheduler();
  const manager=new ModelManager(scheduler,{pollMs:2,deadlineMs:500});
  const state={busy:false,requests:[],loaded:true};
  const server=http.createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer private');
    const send=d=>res.end(JSON.stringify(d));
    if(req.url==='/props')return send({build_info:'Strata v1'});
    if(req.url==='/health')return send({model:'demo',status:'ok',loaded:state.loaded});
    if(req.url==='/metrics')return send({live:{state:state.busy?'generating':'idle'},
      hardware:{ram_used:2**30,vram_used_bytes:2*2**30}});
    if(req.url==='/load'){state.loaded=true;return send({success:true});}
    assert.equal(req.url,'/v1/chat/completions');
    let body='';
    for await(const chunk of req)body+=chunk;
    const input=JSON.parse(body);
    state.requests.push(input.model);
    if(state.hold){state.hold.resolve();return;}
    const prompt=input.messages[0].content;
    const delta=input.tools?{tool_calls:[{function:{name:'report_value',arguments:'{"value":17}'}}]}:
      {content:prompt.startsWith('What')?'35':prompt.startsWith('I have')?'9':'private-output'};
    res.writeHead(200,{'content-type':'text/event-stream'});
    const event=JSON.stringify({choices:[{delta}],timings:{predicted_per_second:70,prompt_per_second:145}});
    res.end('data: '+event+'\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();stats.close();});
  const target={id:'a',followLoaded:true,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',
    token:'private',contextWindow:4096,maxTokens:512,automation:{mode:'empty'}};
  const targets=new Map([['a',target]]);
  const bench=new Benchmarks(stats.learning,scheduler,manager,()=>targets);
  return {bench,stats,state,target,scheduler,manager};
}

test('standard prompts produce private, separate measurements and scheduled runs require idle engines',async t=>{
  const {bench,stats,state,target,scheduler}=await fixture(t);
  await bench.tick();
  assert.equal(state.requests.length,0);
  state.busy=true;
  await bench.run(target,null,'manual');
  assert.equal(bench.report().history[0].status,'skipped');
  state.busy=false;
  bench.change({action:'save',config:{...defaults,scheduled:['a'],hours:1}});
  assert.ok(bench.report().next>Date.now());
  const due=bench.store.next;
  bench.store.next=()=>1;
  await bench.tick();
  bench.store.next=due;
  const report=bench.report(),r=report.history[0];
  assert.equal(r.source,'scheduled');
  assert.equal(r.status,'complete');
  assert.deepEqual([r.speed,r.prefill,r.coding,r.reasoning,r.tools,r.ram,r.vram],[70,145,1,1,1,1,2]);
  assert.ok(r.first_ms>=0);
  assert.equal(state.requests.length,4);
  assert.equal(stats.report().totals.requests,0);
  assert.equal(scheduler.load(target),0);
  assert.ok(!JSON.stringify(report).includes('private'));
  assert.throws(()=>bench.change({action:'save',config:{...defaults,hours:-1}}));
});

test('manual load respects automation and a cancelled probe releases the server',async t=>{
  const {target,state,bench,manager,scheduler}=await fixture(t);
  state.loaded=false;
  const {ref}=(await manager.list(target)).models[0];
  await bench.run(target,null,'scheduled');
  assert.equal(state.loaded,false);
  target.automation.mode='off';
  assert.throws(()=>bench.change({action:'run',id:'a',ref}));
  target.automation.mode='empty';
  await bench.run(target,ref,'manual');
  assert.ok(bench.report().history[0].load_ms>0);
  state.hold=Promise.withResolvers();
  const run=bench.run(target,null,'manual');
  await state.hold.promise;
  bench.interrupt();
  await run;
  assert.equal(scheduler.load(target),0);
  assert.equal(bench.report().history[0].status,'interrupted');
});

test('routing considers latency, quality, memory, capacity, exclusions and amortized switch time',()=>{
  const scheduler=new Scheduler();
  const rows=['a','b'].map(id=>({id,model:id,status:'ONLINE',context:8192,max_output_tokens:4096,capabilities:{reasoning:true}}));
  const targets=new Map(rows.map((r,i)=>[r.id,{...r,baseUrl:'http://127.0.0.1:'+(4000+i)+'/v1'}]));
  const p={members:['a','b'],coding:['a','b'],concurrency:1};
  const metrics=new Map([[modelKey('a','a'),{first_ms:20,speed:40,ram:24,coding:0,reasoning:1}],
    [modelKey('b','b'),{first_ms:100,speed:100,ram:8,load_ms:30000,coding:1,reasoning:0}]]);
  const choose=(id,n=1000)=>rank(id,rows,p,targets,scheduler,{max_tokens:n},metrics)[0]?.id;
  assert.equal(choose('fast'),'a');
  assert.equal(choose('efficient'),'b');
  assert.equal(choose('coding'),'b');
  assert.equal(choose('reasoning'),'a');
  p.exclude=['b/b'];
  assert.equal(choose('balanced'),'a');
  scheduler.slot(targets.get('a')).active=1;
  assert.equal(choose('available'),undefined);
  scheduler.slot(targets.get('a')).active=0;
  p.exclude=[];
  rows[1].entry={};
  assert.equal(choose('auto',1000),'a');
  assert.equal(choose('auto',4000),'b');
});
