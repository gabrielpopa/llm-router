import {classify,taskRank,taskTypes} from './tasks.mjs';
import {randomUUID} from 'node:crypto';
import {capabilities} from './capabilities.mjs';
import {permits} from './keys.mjs';
import {policies} from './cloud.mjs';
import {virtual} from './routing.mjs';
import {modelKey,estimate} from './performance.mjs';
import {cost,CloudError} from './costs.mjs';

export const strategies=['priority','task','fastest','cheapest','quality','round-robin','least-busy','random'];
const features=['tools','vision','reasoning'];
const check=(ok,message,status=400)=>{if(!ok)throw new CloudError(message,status);};
const matches=(grant,client)=>grant.name===client.name&&grant.hash===(client.hash??'primary');
export const assigned=(group,client)=>group.enabled&&group.keys.some(g=>matches(g,client));

export function virtualStore(db){
  db.exec('CREATE TABLE IF NOT EXISTS virtual_models(id TEXT PRIMARY KEY, config TEXT NOT NULL)');
  const get=db.prepare('SELECT config FROM virtual_models WHERE id=?');
  const turns=new Map();
  function find(id){
    const row=get.get(id);
    return row && JSON.parse(row.config);
  }
  function all(){
    return db.prepare('SELECT config FROM virtual_models ORDER BY id').all().map(row=>JSON.parse(row.config));
  }
  function change(input,users,reserved,inventory){
    const {action,id,version}=input;
    check(typeof id==='string' && /^[a-z][a-z0-9_-]{0,62}$/.test(id),'Use a lowercase model ID starting with a letter.');
    const old=find(id);
    check((old?.version??null)===version,'Model changed. Refresh and retry.',409);
    if(action==='delete'){
      check(old,'Unknown model.');
      db.prepare('DELETE FROM virtual_models WHERE id=?').run(id);
      turns.delete(id);
      return {ok:true};
    }
    check(action==='save','Unknown action.');
    check(!reserved.has(id)&&!virtual(id,true)&&!policies.includes(id)&&!['catalog','pool','task'].includes(id),'Choose an ID distinct from existing routes and built-in models.');
    const {description='',members,strategy,minContext,maxPrice,keys}=input;
    check(typeof description==='string'&&description.length<=240&&strategies.includes(strategy),'Check description and strategy.');
    check(Number.isSafeInteger(minContext)&&minContext>=0&&minContext<=10000000,'Invalid minimum context.');
    check(maxPrice===null||Number.isFinite(maxPrice)&&maxPrice>=0&&maxPrice<=100000,'Invalid token price limit.');
    check(Array.isArray(members)&&members.length>0&&members.length<=64&&new Set(members).size===members.length,'Choose 1–64 distinct members.');
    check(members.every(m=>inventory.has(m)||old?.members.includes(m)),'Unknown member. Refresh the model list.');
    check(Array.isArray(keys)&&keys.length&&keys.every(name=>users.some(u=>u.name===name)),'Select at least one current API key.');
    const group={id,description:description.trim(),members,strategy,minContext,maxPrice,version:randomUUID(),
      keys:users.filter(u=>keys.includes(u.name)).map(u=>({name:u.name,hash:u.hash??'primary'}))};
    if(strategy==='task'){
      group.preferred={};
      for(const type of taskTypes){
        const member=input.preferred?.[type];
        if(!member)continue;
        check(members.includes(member),'Task preferences must refer to group members.');
        group.preferred[type]=member;
      }
    }
    for(const k of ['enabled','fallback','paid','autoload',...features])group[k]=input[k]===true;
    db.prepare('INSERT OR REPLACE INTO virtual_models VALUES(?,?)').run(id,JSON.stringify(group));
    turns.delete(id);
    return {ok:true};
  }
  return {find,all,change,turn(id,advance){
    const n=turns.get(id)??0;
    if(advance)turns.set(id,n+1);
    return n;
  }};
}

export function publicGroup(group,users){
  return {...group,keys:users.filter(u=>group.keys.some(g=>matches(g,u))).map(u=>u.name)};
}

// Follow a route, pin the current model, or select an exact installed variant.
export function localInventory(targets,rows,groups,manager){
  const entries=new Map();
  for(const row of rows){
    const t=targets.get(row.id);
    if(!t||t.external)continue;
    const reason=manager.job(t)?'Model change in progress':row.status!=='ONLINE'?row.status:null;
    const current={...row,context:row.context??t.contextWindow,blocked:reason};
    entries.set('local/'+row.id,current);
    if(t.followLoaded&&row.model&&!reason)entries.set('pin/'+row.id+'/'+row.model,current);
  }
  for(const options of groups.values())for(const {target:t,m,id,reason} of options){
    const current=entries.get('local/'+t.id);
    const active=m.loaded&&current?.model===m.model&&!current.blocked;
    const row=active?current:{id:t.id,model:m.model,...capabilities(t,{id:m.model,context_length:m.context})};
    entries.set('library/'+t.id+'/'+id,{...row,context:row.context??t.contextWindow,entry:active?undefined:m,
      blocked:reason|| (manager.job(t)?'Model change in progress':null)});
  }
  return entries;
}

export function inventoryOptions(local,cfg){
  const result=new Map();
  for(const [key,row] of local){
    const label=key.startsWith('local/')?row.id+' · follow route':key.startsWith('pin/')?row.id+' / '+row.model:
      row.id+' / '+decodeURIComponent(key.split('/').slice(3).join('/'))+' · library';
    result.set(key,{key,label,status:row.blocked||(row.entry?'Load on demand':'Online')});
  }
  for(const p of cfg.providers)for(const m of p.models){
    const label=p.id+'/'+m.model,key='cloud/'+label;
    result.set(key,{key,label,status:!cfg.enabled||!p.enabled?'Disabled':m.health.blocked||(m.health.verifiedFree?'Free':'Cloud')});
  }
  return result;
}

export function requirements(group,row,body){
  const cap=row.capabilities??{};
  if((row.context??0)<group.minContext)return 'Context below '+group.minContext;
  if((body.max_completion_tokens??body.max_tokens??0)>row.max_output_tokens)return 'Output limit too low';
  const image=Array.isArray(body.messages)&&body.messages.some(m=>Array.isArray(m?.content)&&m.content.some(c=>['image_url','input_image'].includes(c?.type)));
  if((group.vision||image)&&!cap.vision)return 'Vision required';
  if((group.reasoning||body.reasoning_effort&&!['none','off'].includes(body.reasoning_effort))&&!cap.reasoning)return 'Reasoning required';
  if(group.tools&&!cap.tools||body.tools?.length&&cap.tools===false)return 'Tool support required';
}

export function plan(group,env,body={},advance=false){
  const {client,local,targets,access,scheduler,metrics,store,exclude,costs}=env;
  const output=body.max_completion_tokens??body.max_tokens;
  const input=Math.ceil(Buffer.byteLength(JSON.stringify(body))/4);
  const task=group.strategy==='task'?classify(body):null;
  const rejected=[],eligible=[];
  const skip=(key,reason)=>rejected.push({key,reason});
  for(const key of group.members){
    if(!assigned(group,client)){skip(key,group.enabled?'Key not assigned':'Group disabled');continue;}
    let row,target;
    if(key.startsWith('cloud/')){
      target=access.targets.find(t=>t.publicId===key.slice(6));
      if(!access.automatic||!target){skip(key,'Automatic cloud access unavailable');continue;}
      if(target.health.blocked){skip(key,target.health.blocked);continue;}
      if(!group.paid&&!target.health.verifiedFree){skip(key,'Paid cloud disabled');continue;}
      if(group.maxPrice!=null&&Math.max(target.input,target.output)>group.maxPrice){skip(key,'Price limit exceeded');continue;}
      if(!costs.allowed(client.name,target,access.cfg,access.grant,output??target.maxTokens)){skip(key,'Budget exceeded');continue;}
      row={id:target.id,model:target.model,cloud:target,context:target.contextWindow,max_output_tokens:target.maxTokens,
        capabilities:{tools:target.tools,vision:target.vision,reasoning:target.reasoning}};
    }else{
      row=local.get(key);
      target=row&&targets.get(row.id);
      if(!target||!permits(client,target,row.model)){skip(key,'Unavailable or not permitted');continue;}
      if(row.blocked){skip(key,row.blocked);continue;}
      if(row.entry&&!group.autoload){skip(key,'Automatic loading disabled');continue;}
    }
    const reason=requirements(group,row,body);
    if(reason){skip(key,reason);continue;}
    if(exclude.includes(row.id+'/'+row.model)){skip(key,'Excluded by routing preferences');continue;}
    const m=metrics.get(modelKey(row.id,row.model))??{};
    const quality=[m.coding,m.tools,m.reasoning].filter(Number.isFinite);
    const tokens=Math.min(output??512,row.max_output_tokens);
    const predicted=estimate(m,tokens,!!row.entry);
    const score=row.cloud?target.quality:quality.length?100*quality.reduce((a,b)=>a+b)/quality.length:null;
    const load=scheduler.load(target);
    const price=row.cloud?cost(target,input,tokens)/1e9:0;
    if(task){
      const rank=taskRank(task,{preferred:group.preferred?.[task.type]===key,metrics:m,score,predicted,
        capabilities:row.capabilities,load,codingIndex:env.coding.indexOf(row.id)});
      eligible.push({...row,key,rank,task:task.type,reason:task.type+' · '+task.signal+' · '+rank.detail+(row.entry?' · load required':'')});
      continue;
    }
    const values={fastest:predicted,quality:-(score??-1),cheapest:price,'least-busy':load,random:Math.random()};
    const notes={fastest:Number.isFinite(predicted)?Math.round(predicted)+' ms estimated':'No speed data',
      quality:score==null?'Unscored':'Quality '+Math.round(score),cheapest:'Estimated $'+price,
      'least-busy':load+' active or queued',random:'Random draw',priority:'Priority '+(group.members.indexOf(key)+1),'round-robin':'Rotation order'};
    eligible.push({...row,key,sort:values[group.strategy]??0,reason:notes[group.strategy]+(row.entry?' · load required':'')});
  }
  if(task)eligible.sort((a,b)=>Number(b.rank.preferred)-Number(a.rank.preferred) ||
    a.rank.value-b.rank.value || a.rank.load-b.rank.load);
  else eligible.sort((a,b)=>a.sort-b.sort);
  if(group.strategy==='round-robin'&&eligible.length){
    const n=store.turn(group.id,advance)%eligible.length;
    eligible.push(...eligible.splice(0,n));
  }
  const fallback=group.fallback&&env.fallback;
  return {task,eligible,choices:fallback?eligible:eligible.slice(0,1),rejected};
}

export function advertise(group,env){
  const {eligible}=plan(group,env);
  if(!eligible.length)return;
  return {id:group.id,description:group.description,object:'model',created:0,owned_by:'router',virtual:true,custom:true,
    context_length:Math.min(...eligible.map(r=>r.context)),max_output_tokens:Math.min(...eligible.map(r=>r.max_output_tokens)),
    capabilities:Object.fromEntries(features.map(k=>[k,eligible.some(r=>r.capabilities[k]===true)]))};
}
