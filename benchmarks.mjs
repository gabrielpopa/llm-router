import {local} from './routing.mjs';
import {blocked} from './orchestration.mjs';
import {settings} from './config.mjs';
import {validatePerformance} from './performance.mjs';
import {EventEmitter} from 'node:events';

const tests=[
  ['generation','List the integers 1 through 60 in order, separated by spaces.'],
  ['coding','What does this Python expression return? sum(i*i for i in range(6) if i%2) Reply only with the integer.',35],
  ['reasoning','I have 3 boxes with 8 bolts each. I remove 5 bolts and split the rest into 2 equal groups, leaving one bolt unused. How many in each group? Reply only with the integer.',9],
  ['tools','Call report_value exactly once with value 17.']
];
const tool={type:'function',function:{name:'report_value',description:'Report a test number',
  parameters:{type:'object',properties:{value:{type:'integer'}},required:['value']}}};
const positive=n=>Number.isFinite(n)&&n>0;
async function sample(target,model,[kind,prompt,answer],signal){
  const start=performance.now();
  const response=await fetch(target.baseUrl+'/chat/completions',{
    method:'POST',redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(60000)]),
    headers:{authorization:'Bearer '+target.token,'content-type':'application/json'},
    body:JSON.stringify({model,temperature:0,max_tokens:Math.min(target.maxTokens,192),
      messages:[{role:'user',content:prompt}],stream:true,stream_options:{include_usage:true},
      ...(kind==='tools'?{tools:[tool],tool_choice:'auto'}:{})})
  });
  if(!response.ok){
    await response.body?.cancel();
    if(kind==='tools' && [400,422].includes(response.status))return 0;
    throw Error('Benchmark request failed');
  }
  let first,last,count,speed,prefill,text='',name='',args='',buffer='',total=0,done=false,multiple=false;
  const stream=response.headers.get('content-type')?.includes('text/event-stream');
  function parse(raw){
    if(stream && !raw.startsWith('data:'))return;
    raw=(stream?raw.slice(5):raw).trim();
    if(!raw)return;
    if(raw==='[DONE]'){done=true;return;}
    const part=JSON.parse(raw);
    if(part.error)throw Error('Upstream error');
    const choice=part.choices?.[0], delta=choice?.delta??choice?.message;
    if(choice?.finish_reason || !stream)done=true;
    if(stream && (delta?.content || delta?.reasoning_content || delta?.reasoning || delta?.tool_calls?.length)){
      last=performance.now()-start;
      first??=last;
    }
    text+=delta?.content??'';
    for(const call of delta?.tool_calls??[]){
      if(call.index>0 || delta.tool_calls.length>1)multiple=true;
      name+=call.function?.name??'';
      args+=call.function?.arguments??'';
    }
    const timing=part.timings;
    if(positive(timing?.prompt_per_second))prefill=timing.prompt_per_second;
    if(positive(timing?.predicted_per_second))speed=timing.predicted_per_second;
    count=part.usage?.completion_tokens??timing?.predicted_n??count;
  }
  const decoder=new TextDecoder();
  for await(const chunk of response.body){
    if((total+=chunk.length)>1024*1024)throw Error('Oversize response');
    buffer+=decoder.decode(chunk,{stream:true});
    if(stream){
      const lines=buffer.split('\n');
      buffer=lines.pop();
      lines.forEach(parse);
    }
  }
  parse(buffer+decoder.decode());
  if(!done)throw Error('Incomplete response');
  if(kind==='generation'){
    if(!text.trim())throw Error('No generation');
    if(!speed && positive(count) && count>1 && last>first)speed=(count-1)*1000/(last-first);
    return {speed,first_ms:first,prefill};
  }
  if(kind==='tools'){
    try{return Number(!multiple && name===tool.function.name && JSON.parse(args)?.value===17);}catch{return 0;}
  }
  return Number(text.trim()===String(answer));
}

export class Benchmarks {
  constructor(store,scheduler,manager,targets){
    Object.assign(this,{store,scheduler,manager,targets});
  }
  eligible(){
    return [...this.targets().values()].filter(t=>t.followLoaded && local(t) && new URL(t.baseUrl).pathname==='/v1');
  }
  report(){
    return {config:this.store.settings(),next:this.store.next(),routes:this.eligible().map(t=>t.id),
      running:this.current?.info,history:this.store.history(),metrics:[...this.store.metrics().values()],
      decisions:this.store.decisions()};
  }
  change(input){
    if(input.action==='save'){
      const cfg=validatePerformance(input.config);
      if(cfg.scheduled.some(id=>!this.eligible().some(t=>t.id===id)))throw Error('Unknown server');
      this.store.save(cfg);
    }else if(input.action==='stop')this.interrupt();
    else if(input.action==='run'){
      const target=this.eligible().find(t=>t.id===input.id);
      if(!target || this.current || this.scheduler.load(target) || this.manager.job(target))throw Error('Server unavailable or busy');
      if(input.ref && (typeof input.ref!=='string' || settings(target).mode==='off'))throw Error('Automatic loading is off');
      void this.run(target,input.ref,'manual');
    }else throw Error('Invalid operation');
  }
  interrupt(){
    if(this.current){this.current.controller.abort();this.cancelSchedule=true;}
  }
  async tick(){
    if(this.current || !this.store.next() || Date.now()<this.store.next())return;
    const cfg=this.store.settings();
    if(!cfg.hours)return;
    this.cancelSchedule=false;
    this.store.advance(cfg.hours);
    for(const target of this.eligible()){
      if(this.cancelSchedule || !this.store.settings().hours)break;
      if(cfg.scheduled.includes(target.id))await this.run(target,null,'scheduled');
    }
  }
  async run(target,ref,source){
    if(this.current)return;
    const controller=new AbortController();
    const row={route:target.id,started:Date.now(),source,status:'skipped'};
    const info={route:target.id,step:'Checking idle state'};
    this.current={controller,info};
    const valid=()=>!controller.signal.aborted && this.targets().get(target.id)===target;
    let release,previous;
    const slot=this.scheduler.slot(target);
    try{
      if(this.scheduler.load(target) || this.manager.job(target))return;
      const inv=await this.manager.discover(target);
      const loaded=inv.models.filter(m=>m.loaded);
      const m=ref?inv.models.find(m=>m.ref===ref):loaded.length===1?loaded[0]:null;
      if(!m?.available || inv.uncertain || inv.busy || !valid())return;
      row.model=m.model;
      row.variant=m.variant;
      if(!m.loaded && (source!=='manual' || !ref || blocked(target,inv,m)))return;
      if(!await this.manager.idleForBenchmark(target,inv.backend) || !valid() ||
         this.scheduler.load(target) || this.manager.job(target))return;
      previous=slot.lastUsed;
      release=this.scheduler.acquire(target,new EventEmitter(),null,true);
      row.status='failed';
      if(!m.loaded){
        info.step='Loading';
        const start=performance.now();
        await this.manager.activate(target,m,valid);
        row.load_ms=performance.now()-start;
      }
      for(const test of tests){
        if(!valid())break;
        const live=await this.manager.discover(target);
        if(live.uncertain || !live.models.some(other=>other.ref===m.ref && other.loaded) || live.busy ||
          !await this.manager.idleForBenchmark(target,live.backend) || !valid()){
          row.status='skipped';break;
        }
        info.step=test[0];
        row.ram=live.used.ram;
        row.vram=live.used.vram;
        const result=await sample(target,m.model,test,controller.signal);
        if(test[0]==='generation')Object.assign(row,result);
        else row[test[0]]=result;
        if(test[0]==='tools')row.status='complete';
      }
    }catch{row.status='failed';}
    finally{
      if(controller.signal.aborted)row.status='interrupted';
      if(release){release();if(!row.load_ms)slot.lastUsed=previous;}
      this.current=null;
      try{this.store.record(row);}catch{console.error('Unable to record benchmark');}
    }
    return row.status;
  }
}
