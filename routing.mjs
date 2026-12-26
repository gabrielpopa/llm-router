import { existsSync, readFileSync } from 'node:fs';

const aliases=['auto','fast','coding','vision','reasoning','large-context','local-only'];
export function policy(file) {
  if (!file || !existsSync(file)) return null;
  const p=JSON.parse(readFileSync(file,'utf8'));
  if (!Array.isArray(p.members) || !Array.isArray(p.coding) ||
      ![...p.members,...p.coding].every(id=>typeof id==='string' && /^[\w.-]+$/.test(id)) ||
      typeof p.fallback!=='boolean' ||
      ![p.concurrency,p.queue,p.waitMs].every(Number.isSafeInteger) ||
      p.concurrency<1 || p.queue<0 || p.waitMs<1 || p.waitMs>300000) throw Error('Invalid routing.json');
  return p;
}

export function local(route) {
  const host=new URL(route.baseUrl).hostname;
  return host==='[::1]' || /^(10|127|192\.168|172\.(1[6-9]|2[0-9]|3[01]))\./.test(host) &&
    /^\d+\.\d+\.\d+\.\d+$/.test(host);
}

export class Scheduler {
  slots=new Map();
  limits=new Map();
  last=new Map();
  sequence=0;
  rate(client) {
    if (!client.rpm) return true;
    const now=Date.now();
    const state=this.limits.get(client.name);
    if (!state || now-state.start>=60000) {
      this.limits.set(client.name,{start:now,count:1});
      return true;
    }
    return ++state.count<=client.rpm;
  }
  slot(route) {
    const key=new URL(route.baseUrl).origin;
    if (!this.slots.has(key)) this.slots.set(key,{active:0,waiting:[],lastUsed:Date.now()});
    return this.slots.get(key);
  }
  load(route) {
    const slot=this.slot(route);
    return slot.active+slot.waiting.length;
  }
  acquire(route,res,p,exclusive=false) {
    const slot=this.slot(route);
    const ready=()=>!slot.exclusive && (exclusive ? slot.active===0 : slot.active<(p?.concurrency??Infinity));
    const drain=()=>{
      while(slot.waiting[0]?.ready())slot.waiting.shift().wake();
    };
    const enter=()=>{
      slot.active++;
      slot.exclusive=exclusive;
      this.last.set(route.id,++this.sequence);
      let released=false;
      return ()=>{
        if(released)return;
        released=true;
        slot.active--;
        slot.lastUsed=Date.now();
        slot.exclusive=false;
        drain();
      };
    };
    if(!slot.waiting.length && ready())return enter();
    if(slot.waiting.length>=(p?.queue??8))return null;
    return new Promise(resolve=>{
      function cleanup(){
        clearTimeout(timer);
        res.off('close',cancel);
      }
      function cancel(){
        cleanup();
        const i=slot.waiting.indexOf(entry);
        if(i>=0)slot.waiting.splice(i,1);
        resolve(null);
        drain();
      }
      const entry={ready,wake(){cleanup();resolve(enter());}};
      const timer=setTimeout(cancel,p?.waitMs??30000);
      slot.waiting.push(entry);
      res.once('close',cancel);
    });
  }
}

export function virtual(id,p) {
  return p && (aliases.includes(id) || id.startsWith('pool/'));
}

function candidates(id,rows,p) {
  return rows.filter(r=>r.status==='ONLINE' && p.members.includes(r.id) &&
    (id!=='coding'||p.coding.includes(r.id)) &&
    (id!=='vision'||r.capabilities.vision) &&
    (id!=='reasoning'||r.capabilities.reasoning) &&
    (!id.startsWith('pool/')||r.model===id.slice(5)));
}

export function catalog(rows,p,targets) {
  if (!p) return [];
  const available=rows.filter(r=>p.members.includes(r.id) && local(targets.get(r.id)));
  const pools=new Set(available.filter(r=>r.status==='ONLINE' &&
    available.some(s=>s.id!==r.id && s.status==='ONLINE' && s.model===r.model)).map(r=>'pool/'+r.model));
  const result=[];
  for (const id of [...aliases,...pools]) {
    if (targets.has(id.split('/')[0])) continue;
    const eligible=candidates(id,available,p);
    if (!eligible.length) continue;
    const contexts=eligible.map(r=>r.context ?? targets.get(r.id).contextWindow);
    const context=id==='large-context'?Math.max(...contexts):Math.min(...contexts);
    const reasoning=eligible.every(r=>r.capabilities.reasoning);
    result.push({ id, object:'model', created:0, owned_by:'router', virtual:true,
      context_length:context, max_output_tokens:Math.min(...eligible.map(r=>r.max_output_tokens)),
      capabilities:{vision:eligible.some(r=>r.capabilities.vision),reasoning,
        tools:eligible.some(r=>r.capabilities.tools!==false)},
      thinking_format:reasoning?'openai':null });
  }
  return result;
}

export function rank(id,rows,p,targets,scheduler,speeds,body) {
  const messages=Array.isArray(body.messages)?body.messages:[];
  const image=messages.some(m=>Array.isArray(m?.content) && m.content.some(c=>['image_url','input_image'].includes(c?.type)));
  const thinking=body.reasoning_effort && !['none','off'].includes(body.reasoning_effort);
  const output=body.max_completion_tokens ?? body.max_tokens ?? 0;
  const result=candidates(id,rows,p).filter(r=>local(targets.get(r.id)) &&
    (!image || r.capabilities.vision) && (!thinking || r.capabilities.reasoning) &&
    (!body.tools?.length || r.capabilities.tools!==false) && output<=r.max_output_tokens);
  const load=r=>scheduler.load(targets.get(r.id));
  const speed=r=>speeds.get(JSON.stringify([r.id,r.model])) ?? 0;
  const size=r=>r.context ?? targets.get(r.id).contextWindow;
  const last=r=>scheduler.last.get(r.id) ?? 0;
  const largest = Math.max(...result.map(size));
  return result.filter(r=>id!=='large-context'||size(r)===largest).sort((a,b)=>{
    const capacity=Number(load(a)>=p.concurrency)-Number(load(b)>=p.concurrency);

    if(capacity) return capacity;
    if(id==='coding') return p.coding.indexOf(a.id)-p.coding.indexOf(b.id);
    if(id==='fast' && speed(a)!==speed(b)) return speed(b)-speed(a);
    if(load(a)!==load(b)) return load(a)-load(b);
    if(a.model===b.model) return last(a)-last(b);
    return speed(b)-speed(a) || a.latencyMs-b.latencyMs;
  });
}

// Virtual clients use the OpenAI reasoning interface. Adapt it per attempt.
export function payload(body,row) {
  const result={...body,model:row.model};
  const effort=body.reasoning_effort;
  if (effort!=null) {
    const enabled=effort!=='none' && effort!=='off';
    if (['chat-template','qwen-chat-template'].includes(row.thinking_format)) {
      delete result.reasoning_effort;
      result.chat_template_kwargs={...body.chat_template_kwargs,enable_thinking:enabled,
        ...(enabled && row.template.reasoning_effort && {reasoning_effort:effort})};
    } else if (row.thinking_format==='qwen') {
      result.enable_thinking=enabled;
      delete result.reasoning_effort;
    } else if (['deepseek','zai'].includes(row.thinking_format)) {
      result.thinking={type:enabled?'enabled':'disabled'};
      if (!enabled || row.thinking_format==='zai') delete result.reasoning_effort;
    }
  }
  if(row.preserve_thinking!==undefined)
    result.chat_template_kwargs={preserve_thinking:row.preserve_thinking,...result.chat_template_kwargs};
  return {...row.sampling_params,...result};
}
