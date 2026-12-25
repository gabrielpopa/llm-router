import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, validateRoutes } from './router.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:' + server.address().port + '/v1';
}
async function fixture(t) {
  const calls = [];
  const state = {
    entry: {id:'first',architecture:{input_modalities:['text','image']},context_length:8192,max_output_tokens:3000},
    props: {model_alias:'first',chat_template:'{% if enable_thinking %} {{ reasoning_effort }} {{ tools }} {{ tool_calls }}',
      default_generation_settings:{params:{temperature:1,top_p:0.9,n_predict:-1}}}
  };
  const baseUrl = await listen(t,http.createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer private');
    if(req.url==='/v1/models') return res.end(JSON.stringify({data:[state.entry]}));
    if(req.url==='/props') return res.end(JSON.stringify(state.props));
    let raw='';
    for await(const chunk of req) raw+=chunk;
    calls.push(JSON.parse(raw));
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: {"id":"chatcmpl-demo","object":"chat.completion.chunk","model":"first","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  }));
  const routes=validateRoutes([{id:'demo',keyEnv:'KEY',baseUrl,contextWindow:32768,maxTokens:4000,followLoaded:true,
    profiles:{ first:{temperature:0.25,tools:false}, second:{vision:false,reasoning:true,thinkingFormat:'qwen',preserve_thinking:true,maxTokens:999} }}]);
  const url=await listen(t,createRouter(routes,{ROUTER_API_KEY:'client',KEY:'private'}));
  async function list(){
    return (await(await fetch(url+'/models',{headers:{authorization:'Bearer client'}})).json()).data[0];
  }
  return {state,calls,url,list};
}

test('capabilities follow the active model, ignore stale templates and apply exact overrides', async t=>{
  const {state,list}=await fixture(t);
  const a=await list();
  assert.deepEqual(a.capabilities,{vision:true,tools:false,reasoning:true});
  assert.equal(a.max_output_tokens,3000);
  assert.deepEqual(a.sampling_params,{temperature:0.25});
  assert.deepEqual(a.sampling_defaults,{temperature:1,top_p:0.9});
  assert.equal(a.thinking_format,'chat-template');
  state.entry={id:'second',context_length:800,capabilities:{vision:true,tools:true}};
  const b=await list();
  assert.equal(b.max_output_tokens,800);
  assert.equal(b.thinking_format,'qwen');
  assert.deepEqual(b.capabilities,{vision:false,reasoning:true,tools:true});
  assert.deepEqual(b.sampling_params,{});
  state.entry={id:'other'};
  const c=await list();
  assert.deepEqual(c.capabilities,{vision:null,tools:null,reasoning:null});
  assert.equal(c.context_length,32768);
  assert.equal(c.max_output_tokens,4000);
});

test('Pi uses discovered image support, thinking settings, tools and sampling', {skip:!process.env.TEST_PI},async t=>{
  const {calls,url,state}=await fixture(t);
  const cwd=mkdtempSync(join(tmpdir(),'pi-capabilities-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  mkdirSync(join(cwd,'extensions'));
  copyFileSync('router-models.ts',join(cwd,'extensions/router-models.ts'));
  writeFileSync(join(cwd,'models.json'),JSON.stringify({providers:{router:{
    baseUrl:url, apiKey:'client',api:'openai-completions',models:[],compat:{supportsDeveloperRole:false,supportsReasoningEffort:true}
  }}}));
  async function pi(args){
    const run=promisify(execFile)('pi',args,{cwd,timeout:12000,env:{
      PATH:process.env.PATH,HOME:cwd,PI_CODING_AGENT_DIR:cwd,PI_OFFLINE:'1'
    }});
    run.child.stdin.end();
    return (await run).stdout;
  }
  assert.match(await pi(['--list-models','router']),/demo\/first.*yes\s+yes/);
  for(const level of ['high','off']){
    assert.match(await pi(['--provider','router','--model','demo/first','--thinking',level,'--no-session','-p','hello']),/OK/);
    const body=calls.at(-1);
    assert.equal(body.tools,undefined);
    assert.equal(body.temperature,0.25);
    assert.equal(body.chat_template_kwargs?.enable_thinking,level==='high');
    if(level==='high') assert.equal(body.chat_template_kwargs.reasoning_effort,'high');
  }
  state.entry={id:'second',supports_tools:true};
  await pi(['--provider','router','--model','demo/second','--thinking','high','--no-session','-p','hello']);
  const qwen=calls.at(-1);
  assert.ok(qwen.tools?.length);
  assert.equal(qwen.enable_thinking,true);
  assert.equal(qwen.chat_template_kwargs.preserve_thinking,true);
});
