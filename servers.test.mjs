import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import http from 'node:http';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Scheduler} from './routing.mjs';
import {ModelManager} from './management.mjs';
import {ServerControl,wakePacket} from './servers.mjs';

function directory(t){
  const dir=mkdtempSync(join(tmpdir(),'llm-host-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
async function fixture(t,maya=false){
  const state={idle:true,active:true},calls=[];
  const data={restarts:true,gpus:[{index:0,name:'GPU0',vram_gb:12},{index:1,name:'GPU1'}],
    models:[{model:'chat',file:'private.json',running:true,ok:true,context_range:{min:512,max:8192},
      settings:{context:4096,gpus:[0,1],parallel:1,cpu_threads:null,env:{SECRET:'private-env'}}}]};
  const server=http.createServer(async(req,res)=>{
    const send=value=>res.end(JSON.stringify(value));
    assert.equal(req.headers.authorization,'Bearer private');
    if(req.url==='/props')return send({build_info:maya?'Strata ds4-1':'llama.cpp'});
    if(req.url==='/health')return send({status:'ok'});
    if(req.url==='/slots')return send([{is_processing:!state.idle}]);
    if(req.url==='/metrics')return send({live:{state:state.idle?'idle':'busy'}});
    if(req.url==='/api/models')return send(data);
    assert.equal(req.url,'/api/models/settings');
    let body='';
    for await(const chunk of req)body+=chunk;
    const input=JSON.parse(body);
    calls.push(input);
    send(input.dry_run?{command:'private-command'}:{restarts:true});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  const baseUrl='http://127.0.0.1:'+server.address().port+'/v1';
  const target={id:'host',baseUrl,token:'private'};
  const targets=new Map([['host',target]]);
  const manager=new ModelManager(new Scheduler());
  const file=join(directory(t),'bindings');
  const bind=(extras={})=>writeFileSync(file,JSON.stringify({host:{baseUrl,ssh:'test-host',mac:'02:00:00:00:00:01',
    broadcast:'192.168.1.255',...extras}}));
  if(!maya)bind();
  const control=new ServerControl(manager,()=>targets,{file,
    sendWake:async b=>calls.push(wakePacket(b.mac)),
    ssh:async(b,request)=>{
      if(request.action==='status')return {state:state.active?'active':'inactive',power:true,stamp:'host-stamp',
        gpus:[{index:0}],settings:{context:8192,parallel:2,cpu_threads:null,gpus:[0],gpu_layers:30,batch:512}};
      calls.push(request);
    }});
  const read=()=>control.read(target);
  const change=(view,action,extra={})=>control.change(target,{id:'host',action,stamp:view.stamp,confirm:'host',...extra});
  return {state,read,change,calls,data,bind,targets,manager,target};
}

test('Maya previews and saves only typed settings, preserving hidden configuration',async t=>{
  const {read,change,calls,data,state}=await fixture(t,true);
  const view=await read();
  assert.equal(view.editor,'Maya');
  assert.ok(!JSON.stringify(view).includes('private'));
  const settings={...view.settings,parallel:2,gpus:[1]};
  for(const patch of [{gpus:[]},{gpus:[9]},{context:10000},{cpu_threads:'$(cmd)'},{env:{}}])
    await assert.rejects(change(view,'preview',{settings:{...settings,...patch}}));
  assert.equal(calls.length,0);
  const {preview}=await change(view,'preview',{settings});
  assert.equal(calls.length,1);
  assert.equal(calls[0].dry_run,true);
  await assert.rejects(change(view,'save',{settings:{...settings,parallel:3},preview}),/Preview/);
  state.idle=false;
  await assert.rejects(change(view,'save',{settings,preview}),/busy/);
  state.idle=true;
  await change(view,'save',{settings,preview});
  assert.deepEqual(calls.at(-1),{file:'private.json',settings:{...settings,env:{SECRET:'private-env'}}});
  data.models[0].settings.cpu_threads=8;
  await assert.rejects(change(view,'save',{settings,preview}),/changed/);
});

test('host actions are bound, confirmed and blocked by activity on any route of the host',async t=>{
  const {state,read,change,calls,bind,targets,manager,target}=await fixture(t);
  const view=await read();
  assert.deepEqual(view.actions,['wake','restart','stop']);
  await assert.rejects(change(view,'poweroff'),/unavailable/);
  await assert.rejects(change(view,'restart',{confirm:''}),/confirm/);
  bind({power:true});
  await assert.rejects(change(view,'restart'),/changed/);
  const current=await read();
  state.idle=false;
  await assert.rejects(change(current,'reboot'),/busy/);
  state.idle=true;
  const other={...target,id:'second',baseUrl:'http://127.0.0.1:2222/v1'};
  targets.set(other.id,other);
  manager.scheduler.slot(other).active=1;
  await assert.rejects(change(current,'stop'),/handling/);
  manager.scheduler.slot(other).active=0;
  assert.equal(calls.length,0);
  for(const action of ['reboot','poweroff','stop','restart'])await change(current,action);
  assert.deepEqual(calls.map(c=>c.action),['reboot','poweroff','stop','restart']);
  await change(current,'wake');
  assert.equal(calls.at(-1).toString('hex'),'ff'.repeat(6)+'020000000001'.repeat(16));
  state.active=false;
  await change(await read(),'start');
  assert.equal(calls.at(-1).action,'start');
  assert.equal(manager.job(target),undefined);
  bind({baseUrl:'http://127.0.0.1:9999/v1'});
  await assert.rejects(read(),/binding/);
});

test('llama.cpp settings require a matching preview and send only supported fields',async t=>{
  const {read,change,calls}=await fixture(t);
  const view=await read();
  const settings={...view.settings,gpu_layers:15,context:16384};
  await assert.rejects(change(view,'save',{settings}),/Preview/);
  const {preview}=await change(view,'preview',{settings});
  await change(view,'save',{settings,preview});
  assert.deepEqual(calls.at(-1),{action:'save',settings,id:'host',stamp:'host-stamp'});
});

test('Linux helper uses fixed service, validated launch flags and opt-in power',t=>{
  const dir=directory(t),root=join(dir,'.config','llm-router');
  mkdirSync(root,{recursive:true});
  const log=join(dir,'calls');
  for(const [name,script] of Object.entries({
    systemctl:'echo "$@" >> "$HOME/calls"; echo active',
    'nvidia-smi':'echo "0, GPU, 2048, 0, 40, 15, 100"',
    llama:'echo "$CUDA_VISIBLE_DEVICES $@" >> "$HOME/calls"'
  }))writeFileSync(join(dir,name),'#!/bin/sh\n'+script+'\n',{mode:0o700});
  const config={unit:'demo.service',command:[join(dir,'llama'),'-m','private-model'],settings:{context:4096,parallel:1}};
  writeFileSync(join(root,'demo.json'),JSON.stringify(config));
  const invoke=(action,body={},args=[])=>spawnSync('python3',['llm-router-host',...args],{env:{...process.env,HOME:dir,PATH:dir+':'+process.env.PATH},
    input:JSON.stringify({id:'demo',action,...body}),encoding:'utf8'});
  const info=JSON.parse(invoke('status').stdout);
  assert.equal(info.state,'active');
  assert.ok(!JSON.stringify(info).includes('private'));
  const settings={...info.settings,gpu_layers:7};
  for(const action of ['poweroff','run','shell'])assert.notEqual(invoke(action,{stamp:info.stamp}).status,0);
  assert.notEqual(invoke('status',{id:'../demo'}).status,0);
  assert.notEqual(invoke('save',{stamp:info.stamp,settings:{...settings,command:['anything']}}).status,0);
  for(const action of ['restart','preview','save'])assert.equal(invoke(action,{stamp:info.stamp,settings}).status,0);
  assert.notEqual(invoke('restart',{stamp:info.stamp}).status,0);
  assert.equal(invoke('',{},['run','demo']).status,0);
  const records=readFileSync(log,'utf8');
  assert.match(records,/--user --no-block restart demo.service/);
  assert.match(records,/0 -m private-model --ctx-size 4096 --parallel 1 --gpu-layers 7/);
  assert.ok(!records.includes('poweroff'));
});
