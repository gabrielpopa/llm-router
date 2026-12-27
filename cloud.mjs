import {existsSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {clients} from './keys.mjs';
import {CloudError,cost} from './costs.mjs';
import {local} from './routing.mjs';

export const endpoints={
  openai:'https://api.openai.com/v1',
  anthropic:'https://api.anthropic.com/v1',
  google:'https://generativelanguage.googleapis.com/v1beta/openai',
  openrouter:'https://openrouter.ai/api/v1',
  deepseek:'https://api.deepseek.com',
  groq:'https://api.groq.com/openai/v1',
  custom:''
};
export const freeModes=['free','free-first','local-then-free'];
const zero=m=>m.input===0&&m.output===0;
const catalogInterval=15*60_000;
function cooldown(value){
  const seconds=Number(value);
  const ms=Number.isFinite(seconds)?seconds*1000:Date.parse(value)-Date.now();
  return Math.min(86400000,ms>0?ms:60000);
}

// Health is scoped to the endpoint and credentials. Only published models reach clients.
class Catalog {
  constructor(p){
    this.provider=p;
    this.events=new Map();
  }
  async refresh(force=false){
    if(this.pending)return this.pending;
    if(!force && Date.now()<this.next)return;
    this.pending=discover(this.provider).then(result=>{
      this.models=new Map(result.models.map(m=>[m.id,m]));
      this.checked=Date.now();
      this.next=this.checked+catalogInterval;
      this.error=null;
      return result;
    }).catch(error=>{
      this.error=error.message;
      this.next=Date.now()+60000;
      throw error;
    }).finally(()=>{this.pending=null;});
    return this.pending;
  }
  observe(model,status,retryAfter){
    const now=Date.now();
    const wait=status===429?cooldown(retryAfter):status===404?catalogInterval:status>=500?30000:0;
    const until=Math.max(this.events.get(model)?.until??0,now+wait);
    this.events.set(model,{status,at:now,until});
  }
  inspect(model){
    const current=this.models?.get(model.model);
    const fresh=!current?.extraFees && this.checked && Date.now()-this.checked<catalogInterval+60000 && !this.error;
    const rates=current?.input!=null && current?.output!=null?{input:current.input,output:current.output}:null;
    const changed=rates && (model.input!==rates.input||model.output!==rates.output);
    const free=zero(model);
    const event=this.events.get(model.model);
    const until=event?.until>Date.now()?event.until:null;
    let blocked;
    if(current?.extraFees && free)blocked='Additional provider fees';
    else if(free && !(fresh && rates && zero(rates)))
      blocked=rates&&!zero(rates)?'Price increased. Approve paid rates to resume.':'Free pricing unverified';
    else if(this.models && !current)blocked='Missing from catalog';
    else if(until)blocked='Cooling down';
    // Never lower a paid reservation to zero without explicit confirmation.
    const effective=!free && rates && !zero(rates)?rates:{input:model.input,output:model.output};
    return {blocked,until,last:event?.status,at:event?.at,
      changed:changed?rates:null,verifiedFree:!!(free&&fresh&&rates&&zero(rates)),effective};
  }
}

export const policies=['local-first','quality-first','cheapest','cloud-only',...freeModes];
const reserved=['task','auto','available','fast','coding','vision','reasoning','balanced','efficient','large-context','local-only','pool','catalog',...policies];
const check=(ok,message,status)=>{if(!ok)throw new CloudError(message,status);};
const amount=n=>Number.isFinite(n)&&n>=0&&n<=100000;
const positive=n=>Number.isSafeInteger(n)&&n>0&&n<=10000000;
function limits(input){
  const {daily,monthly}=input;
  check([daily,monthly].every(v=>v===null||amount(v)),'Use a positive budget, zero to block, or blank for unlimited.');
  return {daily,monthly};
}
function modelConfig(m){
  const {model,contextWindow,maxTokens,input,output,quality}=m;
  check(typeof model==='string' && /^[A-Za-z0-9._:/@+-]{1,250}$/.test(model) &&
    positive(contextWindow)&&positive(maxTokens)&&maxTokens<=contextWindow &&
    amount(input)&&amount(output) && Number.isFinite(quality)&&quality>=0&&quality<=100,
    'Check the model ID, token limits, prices and quality score.');
  return {model,contextWindow,maxTokens,input,output,quality,vision:m.vision===true,tools:m.tools===true,reasoning:m.reasoning===true};
}
function newProvider(input,old){
  const {id,kind}=input;
  check(typeof id==='string' && /^[a-z][a-z0-9_-]{0,47}$/.test(id) && !reserved.includes(id),'Choose a unique lowercase provider ID.');
  check(Object.hasOwn(endpoints,kind),'Unknown provider type.');
  let url;
  try{url=new URL(kind==='custom'?input.baseUrl:endpoints[kind]);}catch{throw new CloudError('Enter an HTTPS API base URL.');}
  check((url.protocol==='https:' || (url.protocol==='http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname))) &&
    !url.username&&!url.password&&!url.search&&!url.hash,'Use HTTPS without embedded credentials or query parameters.');
  const baseUrl=url.href.replace(/\/+$/,'');
  check(!old || (baseUrl===old.baseUrl && kind===old.kind),'Create a new provider to change its endpoint.');
  const token=input.token||old?.token;
  check(typeof token==='string' && /^[!-~]{1,2048}$/.test(token),'Enter a valid provider API key.');
  return {id,kind,baseUrl,token,enabled:input.enabled===true,models:old?.models??[]};
}
function tokenRate(value){
  if(typeof value==='string' && /^\d*\.?\d+(e[+-]?\d+)?$/i.test(value.trim()))value=Number(value);
  return amount(value)&&amount(value*1e6)?Number((value*1e6).toPrecision(12)):null;
}
function discoveredModel(m,id){
  const name=[m.display_name,m.name].find(v=>typeof v==='string'&&v.trim())?.trim()||id;
  const count=m.parameter_count??m.parameters_count??m.details?.parameter_size;
  const size=typeof count==='string'&&/^\d+(?:\.\d+)?[MBT]$/i.test(count)?count.toUpperCase():
    Number.isSafeInteger(Number(count))&&Number(count)>0?Number(count).toLocaleString('en-US',{notation:'compact',maximumFractionDigits:2}):null;
  const hint=(id+' '+name).match(/(?:^|[^a-z0-9])((?:\d+x)?\d+(?:\.\d+)?[mbt])(?=$|[^a-z0-9])/i);
  const supported=Array.isArray(m.supported_parameters)?m.supported_parameters:[];
  return {id,name,size:size??hint?.[1].toUpperCase()??null,inferredSize:!size&&!!hint,
    context:[m.context_length,m.context_window,m.max_input_tokens,m.top_provider?.context_length].find(positive),
    maxTokens:[m.max_output_tokens,m.top_provider?.max_completion_tokens,m.max_completion_tokens].find(positive),
    ...(['request','image','internal_reasoning'].some(key=>m.pricing?.[key]!=null && Number(m.pricing[key])!==0)?{extraFees:true}:{}),
    input:tokenRate(m.pricing?.prompt),output:tokenRate(m.pricing?.completion),
    vision:m.capabilities?.vision===true||m.architecture?.input_modalities?.includes?.('image')===true,
    tools:m.capabilities?.tools===true||supported.includes('tools'),
    reasoning:m.capabilities?.reasoning===true||supported.includes('reasoning')};
}
async function discover(provider){
  const headers=provider.kind==='anthropic'?{'x-api-key':provider.token,'anthropic-version':'2023-06-01'}:
    {authorization:'Bearer '+provider.token};
  const models=[];
  try{
    const signal=AbortSignal.timeout(9000);
    let next='';
    for(let page=0;page<10;page++){
      const r=await fetch(provider.baseUrl+'/models'+next,{headers,redirect:'error',signal});
      if(!r.ok){await r.body?.cancel();throw new CloudError('Discovery returned HTTP '+r.status+'.',502);}
      const json=await r.json();
      check(Array.isArray(json.data),'Provider does not support discovery. Enter a model manually.',502);
      for(const m of json.data){
        if(typeof m?.id!=='string')continue;
        const id=provider.kind==='google'?m.id.replace(/^models\//,''):m.id;
        models.push(discoveredModel(m,id));
      }
      if(provider.kind!=='anthropic'||!json.has_more||!json.last_id)break;
      next='?after_id='+encodeURIComponent(json.last_id);
    }
  }catch(e){if(e instanceof CloudError)throw e;throw new CloudError('Provider discovery failed. Check connectivity and credentials.',502);}
  return {models};
}

export class Cloud {
  constructor(file,clientFile,costs,targets,master){
    Object.assign(this,{file,clientFile,costs,targets,master});
  }
  catalogs=new Map();
  catalog(p){
    const old=this.catalogs.get(p.id);
    if(old && old.provider.token===p.token && old.provider.baseUrl===p.baseUrl && old.provider.kind===p.kind)return old;
    const entry=new Catalog(p);
    this.catalogs.set(p.id,entry);
    return entry;
  }
  async refresh(){
    const cfg=this.read();
    if(!cfg.enabled)return;
    await Promise.allSettled(cfg.providers.filter(p=>p.enabled&&p.models.length).map(p=>this.catalog(p).refresh()));
  }
  observe(target,status,retryAfter){
    const entry=this.catalogs.get(target.id);
    if(entry?.provider.token===target.token && entry.provider.baseUrl===target.baseUrl)
      entry.observe(target.model,status,retryAfter);
  }
  describe(provider){
    const {token,...p}=provider;
    const catalog=this.catalog(provider);
    return {...p,checked:catalog.checked,error:catalog.error,
      models:p.models.map(m=>({...m,health:catalog.inspect(m)}))};
  }
  read(){
    if(!existsSync(this.file))return {version:'0',enabled:false,providers:[],grants:[],daily:null,monthly:null,reference:''};
    return JSON.parse(readFileSync(this.file,'utf8'));
  }
  users(){
    return [{name:'primary',hash:'primary'},...(this.clientFile?clients(this.clientFile):[])];
  }
  report(){
    const cfg=this.read(),users=this.users();
    const routes=this.targets();
    const providers=cfg.providers.map(p=>this.describe(p));
    const reference=providers.flatMap(p=>p.models.filter(m=>p.id+'/'+m.model===cfg.reference))[0]?.health.effective;
    const localIds=new Set([...routes.values()].filter(local).map(t=>t.id));
    return {...cfg,endpoints,users:users.map(u=>u.name),
      grants:cfg.grants.filter(g=>users.some(u=>u.name===g.name && u.hash===g.hash)).map(({hash,...g})=>g),
      providers,
      costs:this.costs.report(reference,localIds)};
  }
  change(input){
    const cfg=this.read();
    check(input.version===cfg.version,'Configuration changed. Refresh first.',409);
    const p=cfg.providers.find(p=>p.id===input.id);
    switch(input.action){
      case 'provider':{
        check(!this.targets().has(input.id),'This ID belongs to an existing route.');
        const value=newProvider(input,p);
        check(value.token!==this.master,'Use a separate provider key.');
        if(p)Object.assign(p,value);else cfg.providers.push(value);
        break;
      }
      case 'discover':
        check(p,'Choose a provider.');
        return this.catalog(p).refresh(true);
      case 'remove':
        check(p,'Unknown provider.');
        this.catalogs.delete(p.id);
        cfg.providers=cfg.providers.filter(v=>v!==p);
        for(const g of cfg.grants)g.models=g.models.filter(id=>!id.startsWith(p.id+'/'));
        if(cfg.reference.startsWith(p.id+'/'))cfg.reference='';
        break;
      case 'model':{
        check(p,'Unknown provider.');
        const m=modelConfig(input);
        p.models=p.models.filter(v=>v.model!==m.model).concat(m);
        break;
      }
      case 'unpublish':{
        check(p,'Unknown provider.');
        p.models=p.models.filter(m=>m.model!==input.model);
        for(const g of cfg.grants)g.models=g.models.filter(id=>id!==p.id+'/'+input.model);
        if(cfg.reference===p.id+'/'+input.model)cfg.reference='';
        break;
      }
      case 'global':
        check(typeof input.reference==='string' && (!input.reference || cfg.providers.some(p=>p.models.some(m=>p.id+'/'+m.model===input.reference))),'Invalid reference model.');
        Object.assign(cfg,limits(input),{retryCloud:input.retryCloud===true,enabled:input.enabled===true,reference:input.reference});
        break;
      case 'grant':{
        const user=this.users().find(u=>u.name===input.name);
        check(user,'Unknown client.');
        check(['off','direct',...policies].includes(input.mode),'Invalid policy.');
        const models=input.models;
        check(Array.isArray(models)&&models.every(id=>cfg.providers.some(p=>p.models.some(m=>p.id+'/'+m.model===id))),'Unknown model.');
        cfg.grants=cfg.grants.filter(g=>g.name!==user.name);
        if(input.mode!=='off'){
          check(models.length,'Select at least one cloud model.');
          check(input.mode==='direct'||input.confirm===true,'Confirm automatic cloud routing.');
          cfg.grants.push({name:user.name,hash:user.hash,models,mode:input.mode,...limits(input)});
        }
        break;
      }
      default:throw new CloudError('Unknown cloud action.');
    }
    cfg.version=randomUUID();
    const temp=this.file+'.tmp-'+cfg.version;
    writeFileSync(temp,JSON.stringify(cfg,null,2)+'\n',{mode:0o600,flag:'wx'});
    renameSync(temp,this.file);
    if(cfg.enabled && ['global','provider','model'].includes(input.action))this.refresh().catch(()=>{});
    return {ok:true};
  }
  access(client){
    const cfg=this.read();
    const grant=cfg.enabled && cfg.grants.find(g=>g.name===client.name && g.hash===(client.hash??'primary'));
    const targets=[];
    if(grant)for(const p of cfg.providers){
      if(!p.enabled || this.targets().has(p.id))continue;
      for(const m of p.models){
        const publicId=p.id+'/'+m.model;
        if(!grant.models.includes(publicId))continue;
        const health=this.catalog(p).inspect(m);
        targets.push({...m,...health.effective,health,publicId,id:p.id,kind:p.kind,token:p.token,baseUrl:p.baseUrl});
      }
    }
    return {cfg,grant,targets,automatic:targets.length>0 && grant.mode!=='direct'};
  }
  reserve(client,previous,target,body){
    const {cfg,grant,targets}=this.access(client);
    const latest=targets.find(t=>t.publicId===target.publicId);
    check(cfg.version===previous.cfg.version && latest,'Cloud access changed. Refresh and retry.',403);
    check(!latest.health.blocked,latest.health.blocked,latest.health.until?429:503);
    check(latest.input===target.input&&latest.output===target.output,'Cloud rates changed. Retry with current prices.',409);
    check(body.n==null || body.n===1,'Only a single cloud completion is supported.');
    const output=body.max_completion_tokens??body.max_tokens??target.maxTokens;
    check(positive(output)&&output<=target.maxTokens,'Requested output exceeds the cloud model limit.');
    const payload={...body,model:target.model};
    if(!target.reasoning || ['none','off'].includes(payload.reasoning_effort))delete payload.reasoning_effort;
    // A client cannot supply an alternate upstream model or fallback list.
    delete payload.models;
    delete payload.route;
    if(target.kind==='openrouter' && zero(target)){
      payload.provider={...body.provider,max_price:{prompt:0,completion:0,request:0,image:0}};
      check(!body.plugins?.length && !body.web_search_options && !body.preset,'Paid add-ons are unavailable on free models.');
    }
    // Local inference extensions are not part of cloud Chat Completions.
    for(const field of ['chat_template_kwargs','enable_thinking','top_k','min_p'])delete payload[field];
    delete payload.max_tokens;
    delete payload.max_completion_tokens;
    payload[target.kind==='openai'?'max_completion_tokens':'max_tokens']=output;
    if(body.stream)payload.stream_options={include_usage:true};else delete payload.stream_options;
    return {payload,settle:this.costs.reserve(client.name,target,cfg,grant,output)};
  }
}

export function cloudModels(access,localModels){
  const result=access.targets.map(t=>({id:t.publicId,object:'model',owned_by:t.id,created:0,cloud:true,available:!t.health.blocked,free:t.health.verifiedFree,
    context_length:t.contextWindow,max_output_tokens:t.maxTokens,pricing:{input:t.input,output:t.output},
    capabilities:{tools:t.tools,vision:t.vision,reasoning:t.reasoning}}));
  if(access.automatic){
    const direct=[...result];
    for(const id of policies){
      const free=freeModes.includes(id);
      const pool=direct.filter(m=>m.available && (!free||m.free));
      if(free && !direct.some(m=>m.free))continue;
      const eligible=id==='cloud-only'||id==='free'?pool:pool.concat(localModels.filter(m=>m.id==='auto'));
      if(!eligible.length)continue;
      result.push({id,object:'model',owned_by:'router',created:0,virtual:true,cloud:true,free,
        context_length:Math.min(...eligible.map(m=>m.context_length)),max_output_tokens:Math.min(...eligible.map(m=>m.max_output_tokens)),
        capabilities:{tools:eligible.some(m=>m.capabilities?.tools),vision:eligible.some(m=>m.capabilities?.vision),
          reasoning:eligible.every(m=>m.capabilities?.reasoning)}});
    }
  }
  return result;
}

export function cloudChoices(access,mode,body,locals,exclude=[]){
  const output=body.max_completion_tokens??body.max_tokens??512;
  const input=Math.ceil(Buffer.byteLength(JSON.stringify(body))/4);
  const image=Array.isArray(body.messages)&&body.messages.some(m=>Array.isArray(m?.content)&&m.content.some(c=>c?.type==='image_url'));
  const options=access.targets.filter(t=>!t.health.blocked && (!freeModes.includes(mode)||t.health.verifiedFree) && !exclude.includes(t.publicId) && (!body.tools?.length||t.tools) && (!image||t.vision) &&
    (!body.reasoning_effort||['off','none'].includes(body.reasoning_effort)||t.reasoning) &&
    (body.max_completion_tokens??body.max_tokens??0)<=t.maxTokens).map(t=>({cloud:t,id:t.id,model:t.model,
      estimate:cost(t,input,Math.min(output,t.maxTokens)),reason:mode+' · cloud'}));
  options.sort((a,b)=>a.estimate-b.estimate);
  if(freeModes.includes(mode)){
    options.sort((a,b)=>b.cloud.quality-a.cloud.quality || b.cloud.contextWindow-a.cloud.contextWindow);
    if(mode==='free')return options;
    return mode==='free-first'?options.concat(locals):locals.concat(options);
  }
  if(mode==='cloud-only')return options;
  const combined=locals.concat(options);
  if(mode==='quality-first'){
    const quality=r=>r.cloud?r.cloud.quality:100*(r.rating?.score??0);
    combined.sort((a,b)=>quality(b)-quality(a));
  }
  return combined;
}
