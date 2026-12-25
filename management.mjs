import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { local } from './routing.mjs';
import { save } from './route-store.mjs';

export class ManagementError extends Error {
  constructor(message,status=409) {super(message);this.status=status;}
}
function requireState(ok,message,status) {
  if (!ok) throw new ManagementError(message,status);
}
const tag = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const text = value=>typeof value==='string' && value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const positive = n=>Number.isSafeInteger(n) && n>0;

async function call(target,path,body) {
  let response;
  try {
    response=await fetch(new URL(path,target.baseUrl),{
      method:body?'POST':'GET', redirect:'error',
      headers:{authorization:'Bearer '+target.token,'content-type':'application/json'},
      body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(body?180000:3500)
    });
  } catch {
    throw new ManagementError(body?'Server disconnected during the change. Refresh before retrying.':'Cannot reach the model server.',503);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ManagementError('Model server returned HTTP '+response.status+'.',502);
  }
  if(response.status===204) return {};
  const data=await response.json().catch(()=>null);
  requireState(data && data.success!==false && !data.error,'The model server did not confirm the request.',502);
  return data;
}

function modelRow(target,backend,model,config,values) {
  const ref=tag([target.baseUrl,backend,model,config]);
  return {ref,model,...values};
}

async function inventory(target) {
  requireState(target && local(target) && target.followLoaded && new URL(target.baseUrl).pathname==='/v1',
    'Management requires a local, automatic /v1 route.',400);
  const optional=path=>call(target,path).catch(()=>null);
  const [props,health]=await Promise.all([optional('/props'),optional('/health')]);
  const build=String(props?.build_info||'');
  let backend,models;
  const files=new Map();
  if (/^Strata ds4/i.test(build) || typeof health?.unloaded==='boolean' && health?.model_label) {
    backend='Maya';
    const data=await call(target,'/api/models');
    requireState(Array.isArray(data.models),'Maya inventory unavailable.',503);
    requireState(!data.restarting,'Maya is restarting. Refresh shortly.');
    models=data.models.filter(m=>text(m.model)&&text(m.file)).map(m=>{
      const loaded=!!m.running && data.loaded===true && health?.unloaded!==true;
      const port=Number(new URL(target.baseUrl).port || (new URL(target.baseUrl).protocol==='https:'?443:80));
      const available=m.ok===true && (!m.port || Number(m.port)===port);
      const row=modelRow(target,backend,m.model,m.file,{
        variant:text(m.quant)?m.quant:null,context:m.settings?.context??null,
        available,loaded,selected:!!m.running,
        state:loaded?'Loaded':!m.ok?'Incomplete':!available?'Different port':m.running?'Unloaded':'Installed',
        canLoad:available && !loaded && (!!m.running || data.restarts===true),
        canUnload:loaded && data.can_unload===true,
        range:loaded && positive(m.context_range?.min) && positive(m.context_range?.max)
          ?{min:m.context_range.min,max:m.context_range.max}:null
      });
      files.set(row.ref,m.file);
      return row;
    });
  } else if (/^Strata\b/i.test(build) || /^strata/i.test(health?.service||'')) {
    backend='Strata';
    requireState(text(health?.model) && typeof health.loaded==='boolean','Cannot determine Strata load state.',503);
    models=[modelRow(target,backend,health.model,null,{
      context:health.max_context,available:true,selected:true,loaded:health.loaded,
      state:health.loaded?'Loaded':'Unloaded',canLoad:!health.loaded,canUnload:health.loaded
    })];
  } else {
    const data=await call(target,'/models');
    const entries=data.data??data.models;
    const router=props?.role==='router' || (Array.isArray(entries) &&
      entries.some(m=>['loaded','unloaded','sleeping'].includes(m.status?.value) && Array.isArray(m.status?.args)));
    requireState(router && Array.isArray(entries),'No supported management API detected. Inference is unchanged.',400);
    backend='llama.cpp';
    models=entries.filter(m=>text(m.id)).map(m=>{
      const state=m.status?.value;
      const loaded=state==='loaded';
      return modelRow(target,backend,m.id,null,{state:state||'Unknown',context:m.context_length??m.meta?.n_ctx,
        available:['loaded','unloaded','sleeping'].includes(state),loaded,selected:loaded,
        canLoad:['unloaded','sleeping'].includes(state),canUnload:loaded||state==='sleeping'});
    });
  }
  const stamp=tag(models.map(m=>[m.ref,m.state,m.context]));
  return {backend,models,stamp,files};
}

function storePreset(target,model,input,file,original) {
  const name=input.name;
  requireState(typeof name==='string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(name),'Use a short lowercase preset name.',400);
  const routes=JSON.parse(original);
  const route=routes.find(r=>r.id===target.id);
  const presets=route.presets??={};
  if(input.action==='delete-preset') {
    requireState(Object.hasOwn(presets,name),'Preset no longer exists.');
    delete presets[name];
  } else {
    const params={};
    for (const [field,max] of Object.entries({temperature:2,top_p:1,top_k:1000,min_p:1})) {
      const n=input.params?.[field];
      if(n==null) continue;
      requireState(Number.isFinite(n) && n>=0 && n<=max && (field!=='top_k'||Number.isInteger(n)),'Invalid '+field,400);
      params[field]=n;
    }
    const maxTokens=input.maxTokens;
    requireState(positive(maxTokens) && maxTokens<=Math.min(model.context||target.contextWindow,target.maxTokens),
      'Output tokens must fit the model context and route limit.',400);
    requireState(!input.auto || model.canLoad || model.loaded,'This configuration cannot load automatically.');
    presets[name]={ref:model.ref,model:model.model,variant:model.variant??null,context:model.context||target.contextWindow,
      maxTokens,params,auto:input.auto===true};
  }
  save([[file,original,JSON.stringify(routes,null,2)+'\n']]);
}

export function presetCatalog(target) {
  if(!target.followLoaded || !local(target)) return [];
  return Object.entries(target.presets??{}).map(([name,p])=>({
    id:target.id+'/@'+name, object:'model',created:0,owned_by:'router',preset:true,
    context_length:p.context,max_output_tokens:Math.min(p.maxTokens,target.maxTokens,p.context),
    sampling_params:p.params,upstream_model:p.model,route:target.id,loaded:false
  }));
}

export class ModelManager {
  jobs=new Map();
  constructor(scheduler,{pollMs=2000,deadlineMs=300000}={}) {
    this.scheduler=scheduler;
    this.pollMs=pollMs;
    this.deadlineMs=deadlineMs;
  }
  job(target){return this.jobs.get(new URL(target.baseUrl).origin);}
  async list(target) {
    const {backend,models,stamp}=await inventory(target);
    return {backend,models,stamp,job:this.job(target),presets:target.presets??{},limit:target.maxTokens};
  }
  async change(target,input,file,original,internal=false) {
    const origin=new URL(target.baseUrl).origin;
    requireState(!this.job(target),'Another model operation is in progress.');
    const {action}=input;
    const configOnly=['save-preset','delete-preset'].includes(action);
    if(!configOnly) requireState(this.scheduler.load(target)===(internal?1:0),'Server is handling requests. Try again when idle.');
    this.jobs.set(origin,action);
    try {
      const inv=await inventory(target);
      requireState(internal || inv.stamp===input.stamp,'Inventory changed. Refresh before trying again.');
      const m=inv.models.find(m=>m.ref===input.ref);
      if(action!=='delete-preset') requireState(m && m.available,'Unknown or incomplete model configuration.');
      if(configOnly) return storePreset(target,m,input,file,original);
      const maya=inv.backend==='Maya';
      if(inv.backend!=='llama.cpp') {
        const {live}=await call(target,'/metrics');
        requireState((live?.state==='idle' || (action==='load' && live?.state==='unloaded')) && !live.queued && !live.active && !live.writing,
          'The engine is busy or idle status is unavailable.');
      }
      if(action==='context') {
        const n=input.context;
        requireState(maya && m.range && m.loaded && positive(n) && n>=m.range.min && n<=m.range.max,
          'Invalid or unsupported context size.',400);
        await call(target,'/api/context',{max_context:n});
      } else {
        requireState(action==='load'?m.canLoad:action==='unload'&&m.canUnload,'Action is not available.');
        if(maya && !m.selected) {
          const result=await call(target,'/api/models/switch',{file:inv.files.get(m.ref)});
          requireState(result.restarts!==false,'Maya requires a manual restart to switch.');
        } else {
          const path=(inv.backend==='Strata'?'':'/models')+'/'+action;
          await call(target,path,inv.backend==='llama.cpp'?{model:m.model}:{});
        }
      }
      const until=Date.now()+this.deadlineMs;
      while(Date.now()<until) {
        await sleep(this.pollMs);
        try {
          const current=(await inventory(target)).models.find(row=>row.ref===m.ref);
          if(!current) continue;
          if(action==='unload' && !current.loaded && ['unloaded','sleeping'].includes(current.state.toLowerCase())) return;
          if(action!=='unload' && current.loaded && (action!=='context'||current.context===input.context)) {
            const health=await call(target,'/health');
            if(health.status==='ok' && (!health.model || health.model===m.model) &&
               (action!=='context'||health.max_context===input.context)) return;
          }
        } catch { /* The backend can restart during model changes. */ }
      }
      throw new ManagementError('Change submitted but not verified. Refresh to check the engine.',504);
    } finally { this.jobs.delete(origin); }
  }
  async prepare(target,preset,clientGone) {
    const resolve=async()=> (await inventory(target)).models.find(m=>m.ref===preset.ref && m.model===preset.model);
    let model=await resolve();
    requireState(model?.available,'Preset configuration is no longer available.');
    if (!model.loaded) {
      requireState(preset.auto,'Load the model in the dashboard or enable on-demand loading for this preset.');
      requireState(!clientGone?.(),'Client disconnected.');
      await this.change(target,{action:'load',ref:preset.ref},null,null,true);
      model=await resolve();
    }
    requireState(model?.loaded,'Could not verify the selected model.');
    return model;
  }
}
