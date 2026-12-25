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
  const items = clients();
  if (cmd==='list') {
    if (!items.length) return console.log('No extra client keys.\n'+usage);
    return console.table(items.map(({name,grants,rpm})=>({
      Client:name, Routes:grants.map(g=>g.id+(g.model?'/'+g.model:'')).join(', '), RPM:rpm||'unlimited'
    })));
  }
  if (!['add','edit','rotate','revoke'].includes(cmd) || !name || name==='primary' ||
      !/^[\w.-]{1,64}$/.test(name) || extra) throw Error(usage);
  let item = items.find(c=>c.name===name);
  if (cmd==='add') {
    if (item) throw Error('Client exists. Use edit or rotate.');
    item={name,rpm:0};
    items.push(item);
  } else if (!item) throw Error('Unknown client');
  if (cmd==='add' || cmd==='edit') {
    if (!spec) throw Error(usage);
    const routes=validateRoutes(JSON.parse(readFileSync(process.env.ROUTES_FILE || 'routes.json','utf8')));
    item.grants=spec.split(',').map(scope=>{
      const id=scope.split('/')[0], model=scope.slice(id.length+1);
      const route=routes.find(r=>r.id===id);
      if (!route || (scope!==id && !model.trim()) || (model && route.model && model!==route.model))
        throw Error('Invalid route or model: '+scope);
      return {id,url:route.baseUrl,model:model || undefined};
    });
    item.rpm=Number(rpm ?? item.rpm);
    if (!Number.isSafeInteger(item.rpm) || item.rpm<0) throw Error('Invalid request limit');
  } else if (spec) throw Error(usage);
  let key;
  if (cmd==='add'||cmd==='rotate') {
    key='lr_'+randomBytes(32).toString('base64url');
    item.hash=digest(key).toString('hex');
  }
  if (cmd==='revoke') items.splice(items.indexOf(item),1);
  const temp=file+'.'+process.pid;
  writeFileSync(temp, JSON.stringify(items,null,2)+'\n',{mode:0o600,flag:'wx'});
  renameSync(temp,file);
  console.log('Saved client changes for '+name);
  if (key) console.log('Copy this key now. It is shown only once.\n'+key);
}
if (import.meta.main) {
  const lock=file+'.lock';
  let locked=false;
  try {
    if (['add','edit','rotate','revoke'].includes(process.argv[2])) {
      writeFileSync(lock,'',{flag:'wx',mode:0o600});
      locked=true;
    }
    main();
  } catch(e) { console.error(e instanceof SyntaxError?'Invalid configuration':e.message);process.exitCode=1; }
  finally { if (locked) unlinkSync(lock); }
}
