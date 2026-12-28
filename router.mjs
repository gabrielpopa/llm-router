import {ServerControl} from './servers.mjs';
import {assigned,advertise,localInventory,inventoryOptions,publicGroup,plan,requirements} from './virtual.mjs';
import {Cloud,cloudModels,cloudChoices,policies} from './cloud.mjs';
import {CloudError} from './costs.mjs';
import {Benchmarks} from './benchmarks.mjs';
import {defaults,modelKey} from './performance.mjs';
import { discover, catalogEntries, order } from './orchestration.mjs';
import { capabilities, serverProps } from './capabilities.mjs';
import { settings, validateRoutes } from './config.mjs';
export { validateRoutes };
import http from 'node:http';
import { identify, permits, clients } from './keys.mjs';
import { Scheduler, policy, rank, virtual, catalog, local, payload } from './routing.mjs';
import { ModelManager, ManagementError, presetCatalog } from './management.mjs';
import { forward } from './forward.mjs';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { parseEnv } from 'node:util';


const paths = new Set(['/v1/chat/completions', '/v1/responses', '/v1/completions', '/v1/embeddings']);

export function loadRoutes(file) {
  return validateRoutes(JSON.parse(readFileSync(file, 'utf8')));
}

export function piConfig(routes, baseUrl) {
  return { providers: { router: {
    baseUrl, api: 'openai-completions', apiKey: '$ROUTER_API_KEY',
    models: routes.map(({ id, contextWindow, maxTokens }) => ({ id, contextWindow, maxTokens }))
  } } };
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function fail(res, status, message) {
  if (res.headersSent) return res.destroy();
  json(res, status, { error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error' } });
}

function secret(env, name) {
  const value = env[name];
  if (!value || !/^[!-~]+$/.test(value)) throw Error('Missing or invalid ' + name);
  return value;
}

async function probe({ baseUrl, token }) {
  const started = performance.now();
  const result = (status, models = null) => ({
    status, models, latencyMs: Math.round(performance.now() - started)
  });
  if (!token || !/^[!-~]+$/.test(token)) return result('KEY MISSING');
  try {
    const response = await fetch(baseUrl + '/models', {
      headers: { authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(2000)
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status)) return result('AUTH FAILED');
      return result('HTTP ' + response.status);
    }
    const body = await response.json();
    if (!Array.isArray(body?.data)) return result('INVALID LIST');
    return result('ONLINE', body.data);
  } catch (error) {
    if (error.name === 'TimeoutError') return result('TIMEOUT');
    if (error instanceof SyntaxError) return result('INVALID LIST');
    const code = error.cause?.code;
    return { ...result('OFFLINE'), detail: /^[A-Z0-9_]+$/.test(code ?? '') ? code : 'Connection failed' };
  }
}

function loadedModel(models) {
  if (!models) return { error: 'Cannot read upstream model list' };
  const candidates = models.filter(m => typeof m?.id === 'string' && m.id.trim() &&
    !/[\x00-\x1f\x7f]/.test(m.id) &&
    [undefined, null, 'chat', 'completion', 'text-generation'].includes(m.task));
  const marked = candidates.some(m => typeof m.loaded === 'boolean' || m.status?.value != null);
  const active = marked ? candidates.filter(m => m.loaded === true ||
    (m.loaded == null && m.status?.value === 'loaded')) : candidates;
  if (!active.length) {
    const loading = candidates.find(m => m.status?.value === 'loading');
    if (loading) return { error: 'Model loading', status: 'LOADING', pending: loading.id };
    return { error: 'No chat model loaded', status: 'NO MODEL' };
  }
  if (active.length > 1) return { status: 'MULTIPLE', error: 'Multiple models loaded. Configure fixed model routes.' };
  return { model: active[0] };
}

// Share one probe per endpoint and credential. Never include tokens in reports.
async function inspect(targets, details = false) {
  const pending = new Map();
  return Promise.all(Array.from(targets.values(), async target => {
    const { baseUrl, keyEnv, id, model, followLoaded } = target;
    if(target.external)return {id,model,status:'USE PROVIDERS',context:null};
    const source = JSON.stringify([baseUrl, keyEnv]);
    if (!pending.has(source)) pending.set(source, probe(target));
    const { models, status, latencyMs, detail } = await pending.get(source);
    const row = { id, status, model: model ?? null, context: null, latencyMs, detail };
    if (!models) return row;
    let entry;
    if (followLoaded) {
      const current = loadedModel(models);
      if (current.error) return { ...row, status: current.status, model: current.pending ?? null };
      entry = current.model;
    } else {
      entry = models.find(m => m?.id === model);
      if (!entry) return { ...row, status: 'NOT LISTED' };
      if (entry.status?.value === 'loading') row.status = 'LOADING';
      else if (entry.loaded === false || entry.status?.value === 'unloaded') row.status = 'UNLOADED';
    }
    const props = details ? await serverProps(target, entry.id) : {};
    return { ...row, model: entry.id, ...capabilities(target, entry, props) };
  }));
}

export function checkRoutes(routes, env) {
  return inspect(routes.map(route => {
    const token = env[route.keyEnv];
    return { ...route, token: token === env.ROUTER_API_KEY ? undefined : token };
  }), true);
}

async function listModels(targets,client,p,manager) {
  const inventory=discover(manager,targets,client);
  const entries = [];
  const rows=(await inspect(targets,true)).filter(row=>permits(client,targets.get(row.id),row.model));
  for (const row of rows) {
    const target = targets.get(row.id);
    if (target.followLoaded && row.status !== 'ONLINE') continue;
    const { context, ...metadata } = row.capabilities ? row : capabilities(target);
    const { id, model, status, latencyMs, detail, ...features } = metadata;
    entries.push({ id: target.followLoaded ? row.id + '/' + row.model : row.id,
      object: 'model', created: 0, owned_by: 'router', context_length: context ?? target.contextWindow,
      ...features,
      ...(target.followLoaded && { route: row.id, upstream_model: row.model, loaded:true }) });
  }
  if (client.name==='primary') for (const target of targets.values()) {
    for (const entry of presetCatalog(target)) {
      const row=rows.find(r=>r.id===target.id && r.model===entry.upstream_model);
      if (row?.capabilities) Object.assign(entry,{context_length:row.context??entry.context_length,
        max_output_tokens:Math.min(entry.max_output_tokens,row.max_output_tokens),
        capabilities:row.capabilities,thinking_format:row.thinking_format,
        template:row.template,preserve_thinking:row.preserve_thinking});
      entries.push(entry);
    }
  }
  const groups=await inventory;
  return {data:entries.concat(catalog(rows,p,targets),catalogEntries(groups)),rows,groups};
}

function buildTargets(routes, env, key, managed=false) {
  return new Map(routes.map(route => {
    if(managed && !local(route) && new URL(route.baseUrl).hostname!=='localhost')
      return [route.id,{...route,external:true}];
    const token = secret(env, route.keyEnv);
    if (token === key) throw Error('Use separate router and upstream keys');
    return [route.id, { ...route, token }];
  }));
}

export function createRouter(routes, env, file, options = {}) {
  const key = secret(env, 'ROUTER_API_KEY');
  const scheduler = new Scheduler();
  const manager = new ModelManager(scheduler,options.management);
  let targets = buildTargets(routes, env, key,options.cloudFile);
  const revision = () => {
    const stat = statSync(file, { bigint: true });
    return stat.ino + ':' + stat.mtimeNs;
  };
  let version = file && revision();
  // The CLI replaces the route file last, even for a key-only change.
  function refresh() {
    const next = revision();
    if (version === next) return;
    const local = existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')) : {};
    targets = buildTargets(loadRoutes(file), { ...env, ...local }, key,options.cloudFile);
    version = next;
  }

  const cloud=options.cloudFile && options.stats?.costs && new Cloud(options.cloudFile,options.clientFile,options.stats.costs,()=>{
    if(file)refresh();
    return targets;
  },key);
  const learning=options.stats?.learning;
  const benchmarks=learning && new Benchmarks(learning,scheduler,manager,()=>{
    if(file)refresh();
    return targets;
  });
  const serverControl=new ServerControl(manager,()=>{if(file)refresh();return targets;},options.serverControl);
  const store=options.stats?.virtuals;
  // The built-in task alias can only follow permitted local routing members.
  function taskGroup(client,p){
    if(!store||!p||targets.has('task')||store.find('task'))return;
    const members=[...new Set(p.members)].filter(id=>targets.has(id)&&local(targets.get(id))).map(id=>'local/'+id);
    if(!members.length)return;
    return {id:'task',strategy:'task',builtin:true,enabled:true,fallback:true,members,
      description:'Task-aware local routing',keys:[{name:client.name,hash:client.hash??'primary'}]};
  }
  function environment(client,access,local,p){
    return {client,access,local,targets,scheduler,store,costs:options.stats.costs,
      metrics:learning.metrics(),coding:p?.coding??[],exclude:learning.settings().exclude,fallback:p?.fallback!==false};
  }
  async function snapshot(routes,client){
    const [rows,groups]=await Promise.all([inspect(routes,true),discover(manager,routes,client)]);
    return localInventory(routes,rows,groups,manager);
  }
  async function virtualDashboard(input,query,sample){
    if(!store)throw new CloudError('Virtual models require storage.',503);
    if(file)refresh();
    const admin={name:'primary'};
    const local=await snapshot(new Map([...targets].filter(([,t])=>!t.external)),admin);
    const users=[admin,...(options.clientFile?clients(options.clientFile):[])];
    const cfg=cloud?.read()??{providers:[]};
    const providers=cfg.providers.map(p=>cloud.describe(p));
    const reserved=new Set([...targets.keys(),...providers.map(p=>p.id)]);
    const inventory=inventoryOptions(local,{...cfg,providers});
    if(input)return store.change(input,users,reserved,inventory);
    const p=options.policy??policy(options.policyFile);
    if(query.has('simulate')){
      const client=users.find(u=>u.name===query.get('client'));
      const id=query.get('simulate');
      const group=store.find(id)??(client&&id==='task'&&taskGroup(client,p));
      if(!group||!client)throw new CloudError('Unknown model or client.',404);
      if(reserved.has(group.id))throw new CloudError('Name conflicts with a route or provider.');
      const access=cloud?.access(client)??{targets:[]};
      const env=environment(client,access,local,p);
      const body={model:group.id,messages:[]};
      if(sample)body.messages.push({role:'user',content:sample});
      if(query.has('tools'))body.tools=[{}];
      if(query.has('vision'))body.messages=[{content:[{type:'image_url'}]}];
      if(query.has('reasoning'))body.reasoning_effort='medium';
      if(query.has('output')){
        const n=Number(query.get('output'));
        if(!Number.isSafeInteger(n)||n<1)throw new CloudError('Enter a positive output limit.');
        body.max_tokens=n;
      }
      const {task,choices,eligible,rejected}=plan(group,env,body);
      return {task,results:eligible.map(({key,reason},i)=>({key,reason,state:!i?'Selected':i<choices.length?'Fallback':'Fallback disabled'}))
        .concat(rejected.map(r=>({...r,state:'Skipped'}))),retryCloud:!!cfg.retryCloud};
    }
    return {task:!reserved.has('task')&&!!taskGroup(admin,p),users:users.map(u=>u.name),members:[...inventory.values()],
      groups:store.all().map(g=>({...publicGroup(g,users),conflict:reserved.has(g.id)}))};
  }
  const server = http.createServer(async (req, res) => {
    const resource = req.url.split('?')[0];
    if (options.dashboard && (['/', '/app.js', '/benchmarks.js', '/cloud.js', '/virtual.js', '/servers.js', '/style.css'].includes(resource) || resource.startsWith('/dashboard/'))) {
      try {
        return await options.dashboard(req,res,{
          lanHost:env.ROUTER_LAN_HOST, password:env.ROUTER_DASHBOARD_PASSWORD,
          vpnSubnet:env.ROUTER_DASHBOARD_VPN_SUBNET,
          allowLan:env.ROUTER_DASHBOARD_ALLOW_LAN==='1',
          file,benchmarks,cloud,virtualDashboard,serverControl,clientFile:options.clientFile,stats:options.stats,manager,target:id=>{
          if(file) refresh();
          return targets.get(id);
        },health:id=>{
          refresh();
          return inspect(id ? [...targets.values()].filter(r=>r.id===id) : targets,true);
        }});
      } catch {
        return fail(res,400,'Unable to process dashboard request');
      }
    }
    let client,p,preferences=defaults;
    try {
      client=identify(req.headers.authorization,key,options.clientFile);
      if (!client) return fail(res,401,'Invalid router API key');
      p=options.policy ?? policy(options.policyFile);
      if(p && learning){
        preferences=learning.settings();
        p={...p,exclude:preferences.exclude};
      }
    } catch { return fail(res,503,'Check routing and client configuration'); }
    if (file) {
      try { refresh(); }
      catch { return fail(res, 503, 'Check routes.json and .env'); }
    }
    const allowed=new Map([...targets].filter(([,target])=>!target.external && permits(client,target)));
    let access={targets:[],automatic:false};
    if(cloud)try{access=cloud.access(client);}catch{ /* Local inference remains available. */ }
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && path === '/health') {
      if (client.name!=='primary') return fail(res,403,'Primary key required');
      return json(res, 200, { service: 'llm-router', uptime: Math.floor(process.uptime()), routes: await inspect(targets) });
    }
    if (req.method === 'GET' && path === '/v1/models') {
      const localList=listModels(allowed,client,p,manager);
      if(access.targets.length){
        try{await cloud.refresh();access=cloud.access(client);}
        catch{access={targets:[],automatic:false};}
      }
      const {data,rows,groups}=await localList;
      const extras=cloudModels(access,data).filter(m=>!targets.has(m.id));
      if(access.automatic){
        const alias=extras.find(m=>m.id===access.grant.mode);
        const index=data.findIndex(m=>m.id==='auto'&&m.virtual);
        if(alias && !targets.has('auto')){
          const auto={...alias,id:'auto'};
          if(index>=0)data[index]=auto;else data.push(auto);
        }else if(!alias && index>=0 && ['free','cloud-only'].includes(access.grant.mode)){
          data.splice(index,1);
        }
      }
      const custom=store?.all().filter(g=>assigned(g,client)&&!targets.has(g.id)&&!access.cfg?.providers.some(p=>p.id===g.id));
      const builtin=taskGroup(client,p);
      if(builtin&&!access.cfg?.providers.some(provider=>provider.id==='task'))custom.push(builtin);
      if(custom?.length){
        const env=environment(client,access,localInventory(allowed,rows,groups,manager),p);
        extras.push(...custom.map(g=>advertise(g,env)).filter(Boolean));
      }
      return json(res,200,{object:'list',data:data.concat(extras)});
    }
    if (req.method !== 'POST' || !paths.has(path)) return fail(res, 404, 'Unknown endpoint');

    let body;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) {
          res.setHeader('connection', 'close');
          return fail(res, 413, 'Request exceeds 16 MiB');
        }
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      return fail(res, 400, 'Invalid JSON');
    }
    if (typeof body?.model !== 'string') return fail(res, 400, 'Missing model');
    const alias=body.model.split('/',1)[0];
    const direct=targets.get(alias);
    const custom=!direct && (store?.find(body.model)??(body.model==='task'?taskGroup(client,p):undefined));
    if(custom && (!assigned(custom,client)||access.cfg?.providers.some(p=>p.id===custom.id)))return fail(res,404,'Unknown model');
    const installed=alias==='catalog' && !direct && body.model.startsWith('catalog/');
    if(installed && path!=='/v1/chat/completions')return fail(res,400,'Catalog models require Chat Completions');
    if(access.targets.some(t=>t.publicId===body.model) ||
        (access.automatic && !direct && (body.model==='auto'||policies.includes(body.model)||custom?.members.some(k=>k.startsWith('cloud/'))))){
      try{await cloud.refresh();access=cloud.access(client);}
      catch{return fail(res,503,'Cloud configuration unavailable');}
    }
    const explicit=access.targets.find(t=>t.publicId===body.model);
    const mode=!direct && access.automatic && (body.model==='auto'?access.grant.mode:policies.includes(body.model)&&body.model);
    const smart=!direct && (custom || mode || virtual(body.model,p));
    if(explicit && path!=='/v1/chat/completions')return fail(res,400,'Cloud providers require Chat Completions');
    if (!explicit && !installed && !smart && (!direct || (!direct.followLoaded && body.model!==alias))) return fail(res,404,'Unknown model');
    if (smart && path!=='/v1/chat/completions') return fail(res,400,'Virtual models require Chat Completions');
    if(direct?.external)return fail(res,403,'Migrate external routes to Providers to enable spending controls.');
    if (direct && !allowed.has(alias)) return fail(res,403,'Route not allowed');
    const presetName=direct && body.model.startsWith(alias+'/@') ? body.model.slice(alias.length+2) : null;
    const preset=presetName && Object.hasOwn(direct?.presets??{},presetName) ? direct.presets[presetName] : null;
    if (presetName!==null && (!preset || client.name!=='primary' || path!=='/v1/chat/completions'))
      return fail(res,403,'Preset unavailable to this client or endpoint');
    if (!scheduler.rate(client)) return fail(res,429,'Client request limit reached');
    if (res.destroyed) return;
    benchmarks?.interrupt();
    const tracking=options.stats?.track(direct || {id:alias},res,client.name,preset||installed?body.model:alias);
    let choices;
    if(custom){
      try{
        const ids=new Set(custom.members.filter(k=>!k.startsWith('cloud/')).map(k=>k.split('/')[1]));
        const local=await snapshot(new Map([...allowed].filter(([id])=>ids.has(id))),client);
        choices=plan(custom,environment(client,access,local,p),body,true).choices;
        if(!choices.length)return fail(res,503,'No eligible virtual model member');
      }catch{return fail(res,503,'Virtual model configuration unavailable');}
    }else if(explicit){
      choices=[{id:explicit.id,model:explicit.model,cloud:explicit}];
    }else if(installed){
      const groups=await discover(manager,allowed,client,body.model);
      const matches=groups.get(body.model);
      if(!matches)return fail(res,404,'Model unavailable. Check your grants and refresh the catalog.');
      choices=order(matches,scheduler).map(({target,m})=>({id:target.id,model:m.model,entry:m}));
      if(!choices.length)return fail(res,409,matches[0].reason);
    } else if (smart) {
      const members=[...allowed.values()].filter(r=>mode!=='cloud-only' && mode!=='free' && p?.members.includes(r.id) && local(r) && !manager.job(r));
      const rows=(await inspect(members,true)).filter(r=>permits(client,allowed.get(r.id),r.model));
      let metrics=new Map();
      try{metrics=learning?.metrics()??metrics;}catch{ /* History is optional. */ }
      if(preferences.cold && body.model==='auto' && mode!=='cloud-only' && mode!=='free'){
        const groups=await discover(manager,new Map(members.map(t=>[t.id,t])),client);
        for(const options of groups.values())for(const {target,m,busy,reason} of options){
          if(m.loaded || busy || reason || scheduler.load(target))continue;
          const history=metrics.get(modelKey(target.id,m.model));
          if(body.tools?.length && target.profiles?.[m.model]?.tools!==true)continue;
          if(!history?.load_ms || history.variant!==(m.variant??null))continue;
          rows.push({id:target.id,model:m.model,entry:m,status:'ONLINE',
            ...capabilities(target,{id:m.model,context_length:m.context})});
        }
      }
      choices=p?rank(mode?'auto':body.model,rows,p,allowed,scheduler,body,metrics,preferences):[];
      if(mode)choices=cloudChoices(access,mode,body,choices,preferences.exclude);
      if (!choices.length) return fail(res,503,'No permitted online model matches this request');
      if(p && !p.fallback)choices=choices.slice(0,1);
    } else choices=[{id:alias,model:direct.model}];

    for (const [index,row] of choices.entries()) {
      if (res.destroyed) return;
      const target=row.cloud || allowed.get(row.id);
      const retry=index+1<choices.length;
      const slot=scheduler.slot(target);
      if(manager.job(target) && !slot.exclusive) {
        if(retry) continue;
        return fail(res,503,'Model change in progress');
      }
      if(smart && body.model==='available' && (slot.active || slot.waiting.length))continue;
      const exclusive=!!(row.entry || preset);
      const waiting=slot.exclusive || slot.waiting.length || (exclusive && slot.active) ||
        (p && slot.active>=p.concurrency);
      if (tracking) Object.assign(tracking.item,{route:row.id,model:row.model??null,queued:Boolean(waiting)});
      const release=await scheduler.acquire(target,res,p,exclusive);
      if (!release) {
        if (res.destroyed) return;
        if (retry) continue;
        return fail(res,429,'Server queue full or wait expired');
      }
      try {
        if (res.destroyed) return;
        if(custom){
          if(file)refresh();
          const current=identify(req.headers.authorization,key,options.clientFile);
          if(!current||!assigned(custom,current)||(!custom.builtin&&store.find(custom.id)?.version!==custom.version))
            return fail(res,403,'Virtual model or key changed');
          if(!row.cloud && (target!==targets.get(row.id)||!permits(current,target,row.model)))
            return fail(res,403,'Member access changed');
          if(learning.settings().exclude.includes(row.id+'/'+row.model)){
            if(retry)continue;
            return fail(res,409,'Routing preference changed');
          }
        }
        if(custom?.strategy==='task')res.setHeader('x-router-task',row.task);
        if (tracking) tracking.item.queued=false;
        if(row.cloud){
          const current=identify(req.headers.authorization,key,options.clientFile);
          if(!current || current.name!==client.name)return fail(res,401,'Client key revoked');
          const {payload:request,settle}=cloud.reserve(current,access,target,body);
          if(tracking){tracking.item.model=row.model;tracking.item.requested=body.model;tracking.item.attempts++;}
          if(smart && learning){
            try{learning.decide(body.model,row);}catch{}
          }
          res.setHeader('x-router-route',target.id);
          // Keep the reservation if the stream ends without billable usage.
          let rejected=false,outcome;
          try{
            outcome=await forward(target,path,request,res,tracking,retry && access.cfg.retryCloud);
            if(outcome || res.writableFinished)cloud.observe(target,outcome?.status??res.statusCode,outcome?.retryAfter);
            rejected=outcome?.notSent || [400,401,403,404,422,429].includes(outcome?.status??res.statusCode);
          }finally{settle(res.writableFinished?tracking?.usage():null,rejected);}
          // Only explicit rejection or a connection failure before dispatch is safe to retry.
          if(outcome?.retry && !res.destroyed){res.removeHeader('x-router-route');continue;}
          if(outcome && !res.destroyed)return fail(res,outcome.status,'Cloud provider returned HTTP '+outcome.status);
          return;
        }
        if (waiting || index>0) {
          try {
            if (file) refresh();
            const current=targets.get(target.id);
            if (!current || current.baseUrl!==target.baseUrl || current.model!==target.model || current.token!==target.token)
              return fail(res,409,'Route changed. Please retry.');
            client=identify(req.headers.authorization,key,options.clientFile);
            if (!client) return fail(res,401,'Client key revoked');
          } catch { return fail(res,503,'Configuration unavailable'); }
        }
        const currentRequest=()=>{
          if(res.destroyed)return false;
          if(file)refresh();
          const current=identify(req.headers.authorization,key,options.clientFile);
          return targets.get(target.id)===target && current && permits(current,target,row.model) &&
            (!custom || (assigned(custom,current)&&store.find(custom.id)?.version===custom.version));
        };
        if(smart && !custom && row.entry && (!learning.settings().cold || learning.settings().exclude.includes(row.id+'/'+row.model))){
          if(retry)continue;
          return fail(res,409,'Routing preference changed. Please retry.');
        }
        if(row.entry){
          if(!currentRequest())return fail(res,409,'Route or permissions changed. Refresh and retry.');
          const active=await manager.activate(target,row.entry,currentRequest);
          if(res.destroyed)return;
          if(!currentRequest())return fail(res,409,'Route or permissions changed. Refresh and retry.');
          const props=await serverProps(target,row.model);
          Object.assign(row,capabilities(target,{id:row.model,context_length:active.context},props));
          if(!currentRequest())return fail(res,409,'Route or permissions changed. Refresh and retry.');
          if(custom && requirements(custom,{...row,context:row.context??target.contextWindow},body)){
            if(retry)continue;
            return fail(res,409,'Loaded model no longer meets group requirements');
          }
        } else if (preset) {
          if (file) refresh();
          if (targets.get(target.id)!==target) return fail(res,409,'Preset changed. Refresh and retry.');
          const model=await manager.prepare(target,preset,()=>!currentRequest());
          if(res.destroyed) return;
          if(!currentRequest())return fail(res,409,'Preset changed. Refresh and retry.');
          row.model=model.model;
          body={...preset.params,...body};
          const limit=Math.min(preset.maxTokens,target.maxTokens,model.context||target.contextWindow);
          if(body.max_completion_tokens!=null) body.max_completion_tokens=Math.min(body.max_completion_tokens,limit);
          if(body.max_tokens!=null || body.max_completion_tokens==null) body.max_tokens=Math.min(body.max_tokens??limit,limit);
        } else if (target.followLoaded && (!smart || waiting || index>0)) {
          const {model,error}=loadedModel((await probe(target)).models);
          if(error || (smart && model.id!==row.model)) {
            if(retry) continue;
            return fail(res,503,error || 'Loaded model changed while queued');
          }
          if(!smart && body.model!==alias && body.model!==alias+'/'+model.id)
            return fail(res,409,'Loaded model changed. Refresh /v1/models and select the new model.');
          row.model=model.id;
        }
        if (!permits(client,target,row.model)) return fail(res,403,'Model not allowed');
        if (tracking) {
          tracking.item.model=row.model;
          tracking.item.attempts++;
        }
        if(smart && learning){
          try{learning.decide(body.model,row);}catch{ /* Do not block inference on telemetry. */ }
        }
        res.setHeader('x-router-route',target.id);
        const outcome=await forward(target,path,smart||installed?payload(body,row):{...body,model:row.model},res,tracking,retry);
        if (!outcome || res.destroyed) return;
        if (outcome.retry) { res.removeHeader('x-router-route'); continue; }
        return fail(res,outcome.status,outcome.message || 'Upstream unavailable');
      } catch (error) {
        if (!res.destroyed && error instanceof CloudError)return fail(res,error.status,error.message);
        if(custom && retry && error instanceof ManagementError && !res.headersSent)continue;
        if (!res.destroyed && error instanceof ManagementError) return fail(res,error.status,error.message);
        if (!res.destroyed) return fail(res,502,'Unable to forward request');
      } finally { release(); }
    }
    if(!res.destroyed)fail(res,503,'No server immediately available');
  });

  if(cloud){
    const refreshCatalog=()=>cloud.refresh().catch(()=>console.warn('Cloud catalog unavailable'));
    server.once('listening',()=>{
      refreshCatalog();
      const timer=setInterval(refreshCatalog,60000);
      timer.unref();
      server.once('close',()=>clearInterval(timer));
    });
  }
  if(benchmarks){
    const timer=setInterval(()=>benchmarks.tick().catch(()=>console.warn('Benchmark schedule unavailable')),60000);
    timer.unref();
    server.once('close',()=>{clearInterval(timer);benchmarks.interrupt();});
  }

  // The idle policy also works when the router runs without --monitor.
  let checking=false;
  async function checkIdle(){
    if(checking || !server.listening)return;
    checking=true;
    try{
      if(file)refresh();
      await Promise.all([...targets.values()].filter(t=>settings(t).idleMinutes).map(async target=>{
        try{
          await manager.idle(target,()=>{
            if(file)refresh();
            return server.listening && targets.get(target.id)===target;
          });
        }catch(e){console.warn('Idle check skipped',target.id,e instanceof ManagementError?e.message:'Unavailable');}
      }));
    }catch{console.warn('Idle check skipped. Check routes.json.');}
    finally{checking=false;}
  }
  server.once('listening',()=>{
    for(const target of targets.values())scheduler.slot(target);
    const interval=setInterval(checkIdle,60000);
    interval.unref();
    server.once('close',()=>clearInterval(interval));
  });

  server.monitor = () => {
    let previous = new Map();
    const poll = async () => {
      try {
        if (file) refresh();
        const current = new Map();
        for (const { id, status, model, context, detail } of await inspect(targets)) {
          current.set(id, JSON.stringify({ status, model, context, detail }));
        }
        for (const id of new Set([...previous.keys(), ...current.keys()])) {
          if (id !== '!' && current.get(id) !== previous.get(id)) {
            console.log(new Date().toISOString(), id, current.get(id) ?? 'REMOVED');
          }
        }
        previous = current;
      } catch {
        if (!previous.has('!')) console.error(new Date().toISOString(), 'Check routes.json and .env');
        previous = new Map([['!', 'INVALID']]);
      }
    };
    void poll();
    const timer = setInterval(poll, 60000);
    timer.unref();
    server.once('close', () => clearInterval(timer));
  };
  return server;
}

if (import.meta.main) {
  const file = process.env.ROUTES_FILE || 'routes.json';
  const routes = loadRoutes(file);
  const host = process.env.ROUTER_HOST || '127.0.0.1';
  const port = Number(process.env.ROUTER_PORT || 8787);
  if (process.argv[2] === 'pi') {
    console.log(JSON.stringify(piConfig(routes, process.argv[3] || 'http://127.0.0.1:' + port + '/v1'), null, 2));
  } else {
    const { openStats } = await import('./stats.mjs');
    const { dashboard } = await import('./dashboard.mjs');
    const server = createRouter(routes, process.env, file, { stats:openStats(), dashboard, cloudFile:'.cloud.json', policyFile:'routing.json', clientFile:'.clients.json' });
    server.listen(port, host, () => {
      const lanHost = process.env.ROUTER_LAN_HOST;
      if (lanHost && lanHost !== host) {
        // Share routing state and preserve the peer address for dashboard access checks.
        const lan = http.createServer((req, res) => server.emit('request', req, res));
        lan.listen(server.address().port, lanHost, () => {
          console.log('Listening on ' + lanHost + ':' + lan.address().port);
        });
        server.once('close', () => lan.close());
      }
      if (process.argv[2] === '--monitor') server.monitor();
      console.log('Listening on ' + host + ':' + server.address().port + ' for ' + routes.map(r => r.id).join(', '));
    });
  }
}
