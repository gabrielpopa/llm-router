import {readFileSync,existsSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createSocket} from 'node:dgram';
import {isIPv4} from 'node:net';
import {ManagementError,call} from './management.mjs';
import {local} from './routing.mjs';

const check=(ok,message,status=409)=>{if(!ok)throw new ManagementError(message,status);};
const stamp=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fields={context:[1,10485760],parallel:[1,128],cpu_threads:[1,1024],reserve_mib:[0,1048576],
  prefill_chunk:[1,1048576],gpu_layers:[0,10000],batch:[1,1048576]};
const pick=(data,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(data,k)).map(k=>[k,data[k]]));
const host=t=>new URL(t.baseUrl).hostname;
const invalid='Check the host binding in .servers.json.';
function binding(target,file){
  const cfg=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{};
  if(!Object.hasOwn(cfg,target.id))return {};
  const b=cfg[target.id];
  check(b?.baseUrl===target.baseUrl,invalid);
  if(b.ssh)check(typeof b.ssh==='string'&&/^[a-zA-Z0-9][\w.-]{0,62}$/.test(b.ssh),invalid);
  if(b.mac)check(/^([\da-f]{2}:){5}[\da-f]{2}$/i.test(b.mac)&&isIPv4(b.broadcast),invalid);
  return b;
}

export function wakePacket(mac){
  return Buffer.from('ff'.repeat(6)+mac.replaceAll(':','').repeat(16),'hex');
}
async function wake(b){
  const sock=createSocket('udp4');
  try{
    await new Promise((resolve,reject)=>{
      sock.once('error',reject);
      sock.bind(0,()=>{
        try{
          sock.setBroadcast(true);
          sock.send(wakePacket(b.mac),9,b.broadcast,error=>error?reject(error):resolve());
        }catch(e){reject(e);}
      });
    });
  }finally{sock.close();}
}

// Only an administrator-supplied SSH alias and a constant helper command enter argv.
function remote(b,request){
  return new Promise((resolve,reject)=>{
    const proc=spawn('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=5',
      '-o','ClearAllForwardings=yes','-o','ForwardAgent=no',b.ssh,'~/.local/bin/llm-router-host'],
    {timeout:30000,stdio:['pipe','pipe','ignore']});
    const fail=()=>reject(new ManagementError('SSH helper unavailable or action failed. Check service state before retrying.',502));
    let out='';
    proc.stdout.on('data',chunk=>{out+=chunk;if(out.length>65536)proc.kill();});
    proc.once('error',fail);
    proc.stdin.on('error',()=>{});
    proc.once('close',code=>{
      if(code!==0)return fail();
      try{
        const result=JSON.parse(out);
        if(result.ok!==true)return fail();
        resolve(result);
      }catch{fail();}
    });
    proc.stdin.end(JSON.stringify(request));
  });
}

function gpuList(data,metrics){
  return (data??[]).filter(g=>Number.isSafeInteger(g?.index)&&g.index>=0).map(g=>{
    const live=metrics?.hardware?.gpus?.find(m=>m.index===g.index)??g;
    return {index:g.index,name:typeof g.name==='string'?g.name:null,vram:Number.isFinite(g.vram_gb)?g.vram_gb:null,
      ...pick(live,['util','temp','power','power_limit'])};
  });
}
function validate(settings,view){
  const current=view.settings;
  check(current&&settings&&Object.keys(settings).length===Object.keys(current).length,'Settings changed. Refresh first.');
  const result={};
  for(const key of Object.keys(current)){
    const value=settings[key];
    if(key==='gpus'){
      check(Array.isArray(value)&&value.length>0&&new Set(value).size===value.length&&
        value.every(id=>view.gpus.some(g=>g.index===id)),'Select available GPUs.',400);
    }else{
      const [min,max]=key==='context'&&view.range?[view.range.min,view.range.max]:fields[key];
      check(value===null&&!['context','parallel'].includes(key) ||
        Number.isSafeInteger(value)&&value>=min&&value<=max,'Invalid '+key+'.',400);
    }
    result[key]=value;
  }
  return result;
}

export class ServerControl {
  constructor(manager,targets,{file='.servers.json',ssh=remote,sendWake=wake}={}){
    Object.assign(this,{manager,targets,file,ssh,sendWake});
  }
  async inspect(target){
    check(target&&local(target)&&!target.external,'Only local routes can be managed.',400);
    const b=binding(target,this.file);
    const optional=path=>call(target,path,undefined,2500).catch(()=>null);
    const [health,props,metrics,helper]=await Promise.all([optional('/health'),optional('/props'),optional('/metrics'),
      b.ssh?this.ssh(b,{id:target.id,action:'status'}).catch(()=>null):null]);
    const maya=/^Strata ds4/i.test(props?.build_info)||!!(health?.model_label&&typeof health.unloaded==='boolean');
    const strata=!maya&&(/^Strata\b/i.test(props?.build_info)||/^strata/i.test(health?.service||''));
    const backend=maya?'Maya':strata?'Strata':props?'llama.cpp':'Unknown';
    const data=maya?await optional('/api/models'):null;
    const model=data?.models?.find(m=>m.running&&m.ok);
    const actions=[];
    if(b.mac)actions.push('wake');
    if(helper){
      if(helper.state==='inactive'||helper.state==='failed')actions.push('start');
      if(helper.state==='active')actions.push('restart','stop');
      if(b.power===true&&helper.power===true)actions.push('reboot','poweroff');
    }
    const view={id:target.id,backend,online:!!(health||props),model:model?.model??health?.model??props?.model_alias,
      actions,service:helper?.state,linked:!!b.ssh,job:this.manager.job(target),load:this.manager.scheduler.load(target),
      gpus:gpuList(data?.gpus??helper?.gpus??metrics?.hardware?.gpus,metrics)};
    if(model?.settings&&!data.restarting&&data.models.filter(m=>m.running).length===1){
      view.settings=pick(model.settings,['context','parallel','cpu_threads','reserve_mib','prefill_chunk']);
      if(Array.isArray(model.settings.gpus)&&view.gpus.length)view.settings.gpus=model.settings.gpus;
      view.range=model.context_range?pick(model.context_range,['min','max']):undefined;
      view.restarts=!!data.restarts;
      view.editor='Maya';
    }else if(helper?.settings&&!maya){
      view.settings=pick(helper.settings,['context','parallel','cpu_threads','gpu_layers','batch']);
      if(view.gpus.length)view.settings.gpus=helper.settings.gpus;
      view.editor='llama.cpp';
    }
    view.stamp=stamp([target.baseUrl,b,model?.file,model?.settings,helper?.stamp,view.service,view.actions,view.gpus.map(g=>g.index)]);
    return {view,model,b,helper};
  }
  async read(target){return (await this.inspect(target)).view;}
  async change(target,input){
    const {action,id}=input;
    const manager=this.manager;
    check(target&&local(target)&&target.id===id,'Unknown local server.',404);
    const sameHost=()=>[...this.targets().values()].filter(t=>host(t)===host(target));
    const routes=sameHost();
    check(routes.every(t=>!manager.job(t)&&!manager.scheduler.load(t)),'Server is handling requests or another change.');
    const origins=new Set(routes.map(t=>new URL(t.baseUrl).origin));
    for(const origin of origins)manager.jobs.set(origin,'Server management');
    try{
      const {view,model,b,helper}=await this.inspect(target);
      check(input.stamp===view.stamp,'Server configuration changed. Refresh before retrying.');
      const configuring=['preview','save'].includes(action);
      check(configuring?view.editor:view.actions.includes(action),'Action unavailable.',400);
      check(action==='preview'||input.confirm===id,'Type the server ID to confirm.',400);
      const current=()=>check(this.targets().get(id)===target&&sameHost().every(t=>origins.has(new URL(t.baseUrl).origin)&&
        !manager.scheduler.load(t))&&stamp(binding(target,this.file))===stamp(b),'Route or activity changed. Retry.');
      current();
      if(action==='wake'){
        await this.sendWake(b);
        return {message:'Wake packet sent. Allow time for boot and check the server again.'};
      }
      const settings=configuring?validate(input.settings,view):undefined;
      if(action==='save')check(input.preview===stamp([view.stamp,settings]),'Preview these exact settings before saving.');
      const maya=view.editor==='Maya' && configuring;
      const payload=maya?{file:model.file,settings:{...model.settings,...settings}}:null;
      if(maya){
        const preview=await call(target,'/api/models/settings',{...payload,dry_run:true});
        check(preview.command||preview.settings,'Server did not confirm the preview.',502);
      }
      if(action==='preview'){
        if(!maya)await this.ssh(b,{id,action,settings,stamp:helper.stamp});
        return {preview:stamp([view.stamp,settings]),message:maya&&view.restarts?'Validated. Saving restarts the running model.':'Validated. Changes take effect on the next service start.'};
      }
      if(action!=='start' && (maya||action!=='save'&&(view.online||helper?.state==='active'))){
        check(await manager.idleForBenchmark(target,view.backend==='Unknown'?'llama.cpp':view.backend),
          'Engine busy or idle status unavailable. Check /slots or /metrics.');
      }
      current();
      if(maya){
        const saved=await call(target,'/api/models/settings',payload);
        return {message:saved.restarts?'Settings saved. Maya is restarting. Check health before sending requests.':'Settings saved for the next start.'};
      }
      await this.ssh(b,{id,action,settings,stamp:helper.stamp});
      return {message:action==='save'?'Settings saved. Restart the service to apply them.':'Host accepted '+action+'. Refresh to check the resulting state.'};
    }finally{for(const origin of origins)manager.jobs.delete(origin);}
  }
}
