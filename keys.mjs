import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, renameSync, unlinkSync } from 'node:fs';
import { validateRoutes } from './config.mjs';

const file = '.clients.json';
const digest = value => createHash('sha256').update(value).digest();
export function clients(path = file) {
  return existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : [];
}
export function identify(header, master, path) {
  if (!header?.startsWith('Bearer ')) return;
  const hash = digest(header.slice(7));
  if (timingSafeEqual(hash, digest(master))) return { name:'primary' };
  if (!path) return;
  return clients(path).find(c => timingSafeEqual(hash, Buffer.from(c.hash,'hex')));
}
export function permits(client, route, model) {
  if (client.name === 'primary') return true;
  return client.grants.some(g=>g.id===route.id && g.url===route.baseUrl &&
    (!g.model || model===undefined || g.model===model));
}

const usage = `Usage:
  ./keys list
  ./keys add NAME ROUTES [REQUESTS_PER_MINUTE]
  ./keys edit NAME ROUTES [REQUESTS_PER_MINUTE]
  ./keys rotate NAME
  ./keys revoke NAME
Example: ./keys add laptop ryzen,maya 60
Use ryzen/model-id to restrict a grant to one exact model. 0 means unlimited.`;

function main() {
  const [cmd='list',name,spec,rpm,extra] = process.argv.slice(2);
  if (['--help','help','-h'].includes(cmd)) return console.log(usage);
  if (cmd==='list') {
    const items = clients();
    if (!items.length) return console.log('No extra client keys.\n'+usage);
    return console.table(items.map(({name,grants,rpm})=>({
      Client:name, Routes:grants.map(g=>g.id+(g.model?'/'+g.model:'')).join(', '), RPM:rpm||'unlimited'
    })));
  }
  if (extra || (!['add','edit'].includes(cmd) && spec!==undefined) || rpm==='') throw Error(usage);
  const grants=spec?.split(',').map(scope=>{
    const id=scope.split('/')[0];
    return {id,model:scope.slice(id.length+1) || (scope===id ? undefined : '')};
  });
  const {key}=changeClient(file,process.env.ROUTES_FILE || 'routes.json',
    {action:cmd,name,grants,rpm:rpm===undefined?undefined:Number(rpm)});
  console.log('Saved client changes for '+name);
  if (key) console.log('Copy this key now. It is shown only once.\n'+key);
}

export class ClientError extends Error {}
function snapshot(file,routeFile) {
  const items=clients(file);
  const routes=validateRoutes(JSON.parse(readFileSync(routeFile,'utf8')));
  const version=digest(JSON.stringify([items,routes])).toString('hex');
  return {items,routes,version};
}

export function clientList(file,routeFile) {
  const {items,routes,version}=snapshot(file,routeFile);
  return {version,routes:routes.map(({id,model})=>({id,model})),
    clients:items.map(({name,rpm,grants})=>({name,rpm,
      grants:grants.map(({id,model,url})=>({id,model,
        stale:!routes.some(r=>r.id===id && r.baseUrl===url)}))
    }))
  };
}

export function changeClient(file,routeFile,input,checkVersion=false) {
  const lock=file+'.lock';
  try { writeFileSync(lock,'',{flag:'wx',mode:0o600}); }
  catch(e) {
    if(e.code==='EEXIST') throw new ClientError('Another key change is in progress. Retry shortly.');
    throw e;
  }
  try {
    // CLI revocation and rotation must work even when routes.json needs repair.
    if (!checkVersion && ['revoke','rotate'].includes(input.action))
      return saveClient(file,clients(file),[],input);
    const {items,routes,version}=snapshot(file,routeFile);
    if(checkVersion && input.version!==version)
      throw new ClientError('Keys or routes changed. Close this form and refresh the list.');
    return saveClient(file,items,routes,input);
  } finally { unlinkSync(lock); }
}

function saveClient(file,items,routes,{action:cmd,name,grants,rpm}) {
  if (!['add','edit','rotate','revoke'].includes(cmd)) throw new ClientError('Unknown key action.');
  if (typeof name!=='string' || name==='primary' || !/^[\w.-]{1,64}$/.test(name))
    throw new ClientError('Choose a valid client name. The name primary is reserved.');
  let item = items.find(c=>c.name===name);
  if (cmd==='add') {
    if (item) throw new ClientError('Client exists. Use edit or rotate.');
    item={name,rpm:0};
    items.push(item);
  } else if (!item) throw new ClientError('Unknown client');
  if (cmd==='add' || cmd==='edit') {
    if (!Array.isArray(grants) || !grants.length) throw new ClientError('Select at least one route.');
    item.grants=grants.map(grant=>{
      const {id,model}=grant || {};
      const route=routes.find(r=>r.id===id);
      if (!route || (model!==undefined && (typeof model!=='string' || !model.trim() ||
          (route.model && model!==route.model)))) throw new ClientError('Invalid route or model.');
      return {id,url:route.baseUrl,model};
    });
    for (const grant of item.grants) {
      if (item.grants.some(other=>other!==grant && other.id===grant.id &&
          (!other.model || other.model===grant.model)))
        throw new ClientError('Remove overlapping grants for the same route.');
    }
    if (rpm!==undefined) item.rpm=rpm;
    if (!Number.isSafeInteger(item.rpm) || item.rpm<0) throw new ClientError('Invalid request limit');
  }
  let key;
  if (cmd==='add'||cmd==='rotate') {
    key='lr_'+randomBytes(32).toString('base64url');
    item.hash=digest(key).toString('hex');
  }
  if (cmd==='revoke') items.splice(items.indexOf(item),1);
  const temp=file+'.'+process.pid;
  writeFileSync(temp, JSON.stringify(items,null,2)+'\n',{mode:0o600,flag:'wx'});
  renameSync(temp,file);
  return {ok:true,key};
}

if (import.meta.main) {
  try { main(); }
  catch(e) { console.error(e instanceof SyntaxError?'Invalid configuration':e.message);process.exitCode=1; }
}
