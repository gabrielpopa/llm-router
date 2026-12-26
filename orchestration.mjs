import { permits } from './keys.mjs';
import { capabilities } from './capabilities.mjs';
import { settings } from './config.mjs';

export function resources(hw){
  function free(used,total){
    return Number.isFinite(used) && Number.isFinite(total) && total>0 && used>=0 && total>=used
      ? (total-used)/2**30 : null;
  }
  return {
    ram:free(hw?.ram_used_bytes??hw?.ram_used,hw?.ram_total_bytes??hw?.ram_total),
    vram:free(hw?.vram_used_bytes??hw?.gpu_mem_used,hw?.vram_total_bytes??hw?.gpu_mem_total)
  };
}
export function blocked(target,inv,model){
  if(model.loaded)return;
  const cfg=settings(target);
  if(cfg.mode==='off')return 'Automatic loading is off.';
  if(inv.uncertain)return 'Cannot verify the active configuration.';
  if(!model.canLoad)return 'Model cannot be loaded.';
  const active=inv.models.filter(m=>m.loaded || m.state==='sleeping');
  if(inv.backend==='llama.cpp' && active.length>1)return 'Multiple models active. Select one manually.';
  if(active.some(m=>m.ref!==model.ref && cfg.pinned.includes(m.ref)))return 'Current model is pinned.';
  if(active.some(m=>m.ref!==model.ref) && cfg.mode!=='replace')return 'Replacement is disabled.';
  if(inv.models.some(m=>['loading','unloading'].includes(m.state)))return 'Model change in progress.';
  for(const [key,min] of [['ram',cfg.minRamGiB],['vram',cfg.minVramGiB]]){
    if(min>0 && !(inv.free?.[key]>=min))return 'Insufficient or unknown free '+key.toUpperCase()+'.';
  }
}

// A variant is part of the public ID so selecting one quantization never starts another.
export function catalogId(m){
  return 'catalog/'+encodeURIComponent(m.model.toWellFormed())+(m.variant?'/'+encodeURIComponent(m.variant.toWellFormed()):'');
}
export async function discover(manager,targets,client,requested){
  const groups=new Map();
  if(targets.has('catalog'))return groups;
  const entries=await Promise.all([...targets.values()].map(async target=>{
    if(!target.followLoaded || settings(target).mode==='off')return [];
    let inv;
    try{inv=await manager.discover(target);}catch{return [];}
    const result=[];
    const ids=new Map();
    for(const m of inv.models)if(m.available){
      const id=catalogId(m);
      ids.set(id,(ids.get(id)??0)+1);
    }
    for(const m of inv.models){
      if(!m.available || !permits(client,target,m.model))continue;
      const id=catalogId(m);
      if(requested && requested!==id)continue;
      if(ids.get(id)!==1)continue;
      result.push({id,target,m,reason:blocked(target,inv,m),busy:inv.busy,free:inv.free});
    }
    return result;
  }));
  for(const entry of entries.flat()){
    if(!groups.has(entry.id))groups.set(entry.id,[]);
    groups.get(entry.id).push(entry);
  }
  return groups;
}
export function catalogEntries(groups){
  return Array.from(groups,([id,options])=>{
    const {m}=options[0];
    const features=options.map(({m,target})=>capabilities(target,{id:m.model,context_length:m.context}));
    return {id,object:'model',created:0,owned_by:'router',catalog:true,upstream_model:m.model,
      loaded:options.some(o=>o.m.loaded),variant:m.variant,available:options.some(o=>!o.reason),
      context_length:Math.min(...options.map(({target},i)=>features[i].context??target.contextWindow)),
      max_output_tokens:Math.min(...features.map(f=>f.max_output_tokens)),
      capabilities:{vision:features.every(f=>f.capabilities.vision),tools:features.every(f=>f.capabilities.tools!==false),
        reasoning:features.every(f=>f.capabilities.reasoning)},
      thinking_format:features.length===1?features[0].thinking_format:'openai'};
  });
}
export function order(options,scheduler){
  const load=o=>scheduler.load(o.target);
  const memory=o=>(o.free?.ram??0)+(o.free?.vram??0);
  return options.filter(o=>!o.reason).sort((a,b)=>Number(b.m.loaded)-Number(a.m.loaded) ||
    Number(!!a.busy)-Number(!!b.busy) || load(a)-load(b) || memory(b)-memory(a));
}
