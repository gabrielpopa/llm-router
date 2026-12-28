import {CloudError} from './costs.mjs';
import { isIPv4 } from 'node:net';
import { clientList, changeClient, ClientError } from './keys.mjs';
import { readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { ManagementError } from './management.mjs';
import { updateRoute } from './route-store.mjs';

export function unlock() {
  const code = randomBytes(10).toString('hex');
  const temp = '.dashboard-code.' + process.pid;
  writeFileSync(temp,code,{mode:0o600,flag:'wx'});
  renameSync(temp,'.dashboard-code');
  console.log('Dashboard edit code (valid for 10 minutes):', code);
}
function authorized(value) {
  try {
    if (Date.now() - statSync('.dashboard-code').mtimeMs > 600000) return false;
    const saved = readFileSync('.dashboard-code');
    return value?.length === saved.length && timingSafeEqual(Buffer.from(value), saved);
  } catch { return false; }
}

const assets = new Map([['/', ['index.html','text/html']], ['/app.js',['app.js','text/javascript']],['/benchmarks.js',['benchmarks.js','text/javascript']],['/cloud.js',['cloud.js','text/javascript']],['/virtual.js',['virtual.js','text/javascript']],['/servers.js',['servers.js','text/javascript']], ['/style.css',['style.css','text/css']]]);
export async function dashboard(req,res,{stats,file,clientFile,benchmarks,cloud,virtualDashboard,serverControl,health,manager,target,lanHost,vpnSubnet,password,allowLan=false}) {
  const send = (code,body) => {
    res.writeHead(code,{'content-type':'application/json'});
    res.end(JSON.stringify(body));
  };
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
  res.setHeader('X-Content-Type-Options','nosniff');
  const port = req.socket.localPort;
  const host = req.headers.host;
  const {remoteAddress,localAddress} = req.socket;
  const local = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(remoteAddress) &&
    ['localhost','127.0.0.1','[::1]'].some(h=>host===h+':'+port);
  const subnet=ip=>ip.slice(0,ip.lastIndexOf('.')+1)+'0/24';
  const lan = (password || allowLan) && isIPv4(lanHost) && localAddress===lanHost && host===lanHost+':'+port &&
    isIPv4(remoteAddress) && (subnet(remoteAddress)===subnet(lanHost) || subnet(remoteAddress)===vpnSubnet);
  if ((!local && !lan) || req.headers.forwarded || req.headers['x-forwarded-for'] ||
      (req.headers.origin && req.headers.origin !== 'http://'+host))
    return send(403,{error:'Dashboard access denied'});
  if (!local && password) {
    const expected = Buffer.from('Basic '+Buffer.from('router:'+password).toString('base64'));
    const supplied = Buffer.from(req.headers.authorization || '');
    if (expected.length !== supplied.length || !timingSafeEqual(expected,supplied)) {
      res.setHeader('WWW-Authenticate','Basic realm="Router dashboard"');
      return send(401,{error:'Dashboard login required'});
    }
  }
  const url = new URL('http://localhost'+req.url);
  const asset = assets.get(url.pathname);
  if (asset && req.method==='GET') {
    const data=readFileSync(new URL('./web/'+asset[0],import.meta.url));
    res.writeHead(200,{'content-type':asset[1]+'; charset=utf-8'});
    return res.end(data);
  }
  if (req.headers['x-router-dashboard'] !== '1') return send(403,{error:'Dashboard only'});
  if (req.method==='GET' && url.pathname==='/dashboard/stats') {
    return send(200,stats.report(url.searchParams.get('range') || '24h'));
  }
  // The read-only simulator takes sample text in a POST body, never in the URL.
  if(url.pathname==='/dashboard/virtual/preview' && req.method==='POST'){
    if(!url.searchParams.has('simulate'))return send(400,{error:'Choose a model.'});
    req.setEncoding('utf8');
    let raw='';
    for await(const chunk of req){
      raw+=chunk;
      if(raw.length>65536)return send(413,{error:'Sample too large'});
    }
    const {sample}=JSON.parse(raw);
    if(typeof sample!=='string'||sample.length>8192)return send(400,{error:'Use up to 8192 characters.'});
    try{return send(200,await virtualDashboard(null,url.searchParams,sample));}
    catch(e){
      if(e instanceof CloudError)return send(e.status,{error:e.message});
      throw e;
    }
  }
  if(url.pathname==='/dashboard/virtual' && ['GET','POST'].includes(req.method)){
    let input;
    if(req.method==='POST'){
      if(!authorized(req.headers['x-edit-code']))return send(403,{error:'Run ~/router/routes unlock for a fresh edit code.'});
      let raw='';
      for await(const chunk of req){
        raw+=chunk;
        if(raw.length>32768)return send(413,{error:'Form too large'});
      }
      input=JSON.parse(raw);
    }
    try{return send(200,await virtualDashboard(input,url.searchParams));}
    catch(e){
      if(e instanceof CloudError)return send(e.status,{error:e.message});
      throw e;
    }
  }
  const provider=url.pathname==='/dashboard/cloud';
  if(provider && !cloud)return send(503,{error:'Cloud configuration unavailable.'});
  if(provider && req.method==='GET')return send(200,cloud.report());
  const bench=url.pathname==='/dashboard/benchmarks';
  if(bench && !benchmarks)return send(503,{error:'Statistics are disabled'});
  if(bench && req.method==='GET')return send(200,benchmarks.report());
  const keys=url.pathname==='/dashboard/keys';
  if (keys && !clientFile) return send(404,{error:'Key management unavailable'});
  if (keys && req.method==='GET') return send(200,clientList(clientFile,file));
  const original=readFileSync(file,'utf8');
  const revision=String(statSync(file,{bigint:true}).mtimeNs);
  if (req.method==='GET' && url.pathname==='/dashboard/servers') {
    const id = url.searchParams.get('id');
    const rows = await health(id);
    const routes=JSON.parse(original).filter(r=>!id || r.id===id).map(({id,baseUrl,model,contextWindow,maxTokens,automation})=>({
      id,baseUrl,model,contextWindow,maxTokens,automation,health:rows.find(r=>r.id===id)
    }));
    return send(200,{revision,routes});
  }
  if(req.method==='GET' && url.pathname==='/dashboard/host'){
    try{return send(200,{revision,...await serverControl.read(target(url.searchParams.get('id')))});}
    catch(e){if(e instanceof ManagementError)return send(e.status,{error:e.message});throw e;}
  }
  if(req.method==='GET' && url.pathname==='/dashboard/library') {
    const route=target(url.searchParams.get('id'));
    if(!route) return send(404,{error:'Unknown route'});
    try {
      return send(200,{revision,...await manager.list(route)});
    } catch (error) {
      if(error instanceof ManagementError) return send(error.status,{error:error.message});
      throw error;
    }
  }
  if (req.method==='POST' && (provider || bench || keys || ['/dashboard/routes','/dashboard/library','/dashboard/host'].includes(url.pathname))) {
    if (!authorized(req.headers['x-edit-code'])) return send(403,{error:'Run ~/router/routes unlock for a fresh edit code.'});
    let raw='';
    req.setEncoding('utf8');
    for await(const chunk of req) {
      raw+=chunk;
      if(raw.length>16384) return send(413,{error:'Form too large'});
    }
    const input=JSON.parse(raw);
    if(provider){
      try{return send(200,await cloud.change(input));}
      catch(e){
        if(e instanceof CloudError)return send(e.status,{error:e.message});
        throw e;
      }
    }
    if(bench){
      try{benchmarks.change(input);return send(200,{ok:true});}
      catch{return send(400,{error:'Check the settings, idle state and model loading policy.'});}
    }
    if (keys) {
      try { return send(200,changeClient(clientFile,file,input,true)); }
      catch(e) {
        if (e instanceof ClientError) return send(400,{error:e.message});
        throw e;
      }
    }
    const {id,route,version,action}=input;
    if(version!==revision) return send(409,{error:'Routes changed. Refresh and retry.'});
    const current=id && target(id);
    if(current && manager.job(current)) return send(409,{error:'Model change in progress.'});
    if(url.pathname==='/dashboard/host'){
      try{return send(200,await serverControl.change(current,input));}
      catch(e){if(e instanceof ManagementError)return send(e.status,{error:e.message});throw e;}
    }
    if(url.pathname==='/dashboard/library') {
      if (!current) return send(404,{error:'Unknown route'});
      if (readFileSync(file,'utf8')!==original) return send(409,{error:'Routes changed. Refresh and retry.'});
      try {
        await manager.change(current,input,file,original);
        return send(200,{ok:true});
      } catch(error) {
        if(error instanceof ManagementError) return send(error.status,{error:error.message});
        throw error;
      }
    }
    if(!['add','edit','remove'].includes(action) || (action!=='add' && !id) ||
       (action!=='remove' && !route)) return send(400,{error:'Invalid form'});
    if (route && new URL(route.baseUrl).origin === 'http://'+host) return send(400,{error:'Choose an upstream server.'});
    try {
      updateRoute(file, original, action==='add' ? undefined : id, action==='remove' ? null : route);
    } catch (error) {
      return send(400,{error:/^(Invalid or duplicate|Check the upstream|Invalid route |Configuration changed|ID already)/.test(error.message)
        ? error.message : 'Could not save. Check the URL, model, key and token limits.'});
    }
    return send(200,{ok:true});
  }
  send(404,{error:'Not found'});
}
