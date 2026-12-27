import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import extension from './router-models.ts';

test('interactive Pi restores choices, respects explicit and resumed sessions and preserves preferences on fallback',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pi-preference-'));
  const previous=process.env.PI_CODING_AGENT_DIR, args=process.argv;
  t.after(()=>{
    process.argv=args;
    if(previous===undefined)delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR=previous;
    rmSync(dir,{recursive:true,force:true});
  });
  process.env.PI_CODING_AGENT_DIR=dir;
  writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{router:{baseUrl:'https://mock.invalid/v1',apiKey:'dummy'}}}));
  const file=join(dir,'router-last-model.json');
  const saved=()=>JSON.parse(readFileSync(file,'utf8'));
  const models=[{id:'maya/local',loaded:true},{id:'catalog/local',catalog:true,loaded:true},
    {id:'openrouter/qwen/qwen4',cloud:true},{id:'auto',virtual:true}];
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:models}));
  const events={},available=[];
  let active,choices;
  const ctx={mode:'tui',scopedModels:[],ui:{notify(){},select:async(_,ids)=>{choices=ids;return ids.at(-1);}},
    sessionManager:{getEntries:()=>[]},modelRegistry:{getAvailable:()=>available}};
  const pi={on:(name,fn)=>events[name]=fn,
    registerProvider:(provider,data)=>available.push(...data.models.map(m=>({...m,provider}))),
    setModel:async model=>{active=model.id;await events.model_select({source:'set',model},ctx);return true;}};
  await extension(pi);
  async function startup(...flags){
    active=undefined;
    process.argv=['node','pi',...flags];
    await events.session_start({reason:'startup'},ctx);
    return active;
  }
  const qwen='openrouter/qwen/qwen4';
  await pi.setModel({provider:'router',id:qwen});
  assert.deepEqual(saved(),{provider:'router',id:qwen});
  assert.equal(await startup(),qwen);
  for(const flag of ['--model','--model=other','--models','--provider','--resume','-c','--session'])
    assert.equal(await startup(flag),undefined);
  await events.model_select({source:'cycle',model:{provider:'router',id:'auto'}},ctx);
  assert.equal(await startup(),'auto');
  ctx.mode='print';
  await pi.setModel({provider:'router',id:qwen});
  assert.equal(await startup(),undefined);
  assert.equal(saved().id,'auto');
  ctx.mode='tui';
  ctx.scopedModels=[{model:available[0]}];
  assert.equal(await startup(),'maya/local');
  assert.equal(saved().id,'auto');
  assert.equal(choices,undefined);
  ctx.scopedModels=[];
  models.push({id:'ryzen/local',loaded:true});
  available.length=0;
  await extension(pi);
  writeFileSync(file,JSON.stringify({provider:'router',id:'missing'}));
  assert.equal(await startup(),'ryzen/local');
  assert.deepEqual(choices,['maya/local','ryzen/local']);
  assert.equal(saved().id,'ryzen/local');
});
