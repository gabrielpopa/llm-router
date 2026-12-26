import { readFileSync, writeFileSync, renameSync, existsSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';


import { validateRoutes } from './config.mjs';

const read = file => readFileSync(file, 'utf8');
const format = value => JSON.stringify(value, null, 2) + '\n';
const piFile = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent'), 'models.json');

// Stage all writes first. Abort if another editor saved while prompting.
export function save(changes) {
  const staged = [], committed = [];
  try {
    for (const [path, before, after] of changes) {
      const temp = path + '.tmp-' + randomUUID();
      writeFileSync(temp, after, { mode: 0o600, flag: 'wx' });
      staged.push({ path, before, temp });
    }
    for (const entry of staged) {
      if (read(entry.path) !== entry.before) throw Error('Configuration changed. Try again.');
      renameSync(entry.temp, entry.path);
      committed.push(entry);
    }
  } catch (error) {
    for (const { path, before, temp } of committed.reverse()) {
      writeFileSync(temp, before, { mode: 0o600, flag: 'wx' });
      renameSync(temp, path);
    }
    throw error;
  } finally {
    for (const { temp } of staged) if (existsSync(temp)) unlinkSync(temp);
  }
}

function piChange(env, old, route) {
  if (!existsSync(piFile)) return;
  const before = read(piFile);
  const config = JSON.parse(before);
  const provider = config.providers?.router;
  const port = process.env.ROUTER_PORT || env.ROUTER_PORT || 8787;
  if (!provider || !['localhost', '127.0.0.1'].some(host =>
    provider.baseUrl === 'http://' + host + ':' + port + '/v1')) return;
  if (existsSync(join(dirname(piFile), 'extensions/router-models.ts'))) return [piFile, before, before];
  if (!Array.isArray(provider.models)) throw Error('Expected router.models in Pi configuration');
  const models = provider.models;
  const index = old ? models.findIndex(m => m.id === old.id) : -1;
  if (route) {
    const { id, contextWindow, maxTokens } = route;
    if (models.some((m, i) => m.id === id && i !== index)) throw Error('ID already exists in Pi');
    const model = { ...(models[index] || { input: ['text'], reasoning: false }), id, contextWindow, maxTokens };
    if (old && old.id !== id) delete model.name;
    if (index < 0) models.push(model);
    else models[index] = model;
  } else if (index >= 0) models.splice(index, 1);
  return [piFile, before, format(config) === format(JSON.parse(before)) ? before : format(config)];
}

export function updateRoute(file, original, oldID, values) {
  const routes = validateRoutes(JSON.parse(original));
  if (read(file) !== original) throw Error('Configuration changed. Try again.');
  const old = oldID ? routes.find(r => r.id === oldID) : undefined;
  if (oldID && !old) throw Error('Unknown route');
  let route, token;
  const envText = read('.env');
  const env = parseEnv(envText);
  let updated = envText;
  const shared = old && routes.some(r => r !== old && r.keyEnv === old.keyEnv);
  if (!values) {
    if (!old) throw Error('Choose a route');
    routes.splice(routes.indexOf(old), 1);
  } else {
    const {id,baseUrl,model,contextWindow,maxTokens} = values;
    token = values.token ?? '';
    if (typeof id !== 'string' || !/^[\w.-]+$/.test(id)) throw Error('Invalid ID');
    if (typeof baseUrl !== 'string' || typeof model !== 'string') throw Error('Invalid route');
    if (typeof token !== 'string' || (!token && old?.baseUrl !== baseUrl) ||
        (token && (!/^[!-~]+$/.test(token) || token === env.ROUTER_API_KEY))) throw Error('Check the upstream key');
    let keyEnv = old?.keyEnv;
    if (!old || (token && shared)) {
      const stem = 'ROUTE_' + id.toUpperCase().replace(/\W/g, '_');
      keyEnv = stem + '_KEY';
      for (let n = 2; keyEnv in env || keyEnv in process.env || routes.some(r => r.keyEnv === keyEnv); n++)
        keyEnv = stem + '_' + n + '_KEY';
    }
    route = { ...old, id, baseUrl, ...(model === 'auto' ? {followLoaded:true} : {model}), keyEnv, contextWindow, maxTokens };
    if (old?.baseUrl!==baseUrl || model!=='auto') delete route.automation;
    if(values.disableAutomation && route.automation)route.automation={...route.automation,mode:'off',idleMinutes:0};
    if (model === 'auto') delete route.model;
    else delete route.followLoaded;
    if (old) routes[routes.indexOf(old)] = route;
    else routes.push(route);
    validateRoutes(routes);
  }
  if (old && !shared && (token || !route) && old.keyEnv in env) {
    if (old.keyEnv === 'ROUTER_API_KEY') throw Error('Cannot modify the router key');
    const pattern = new RegExp('^[ \\t]*(?:export[ \\t]+)?' + old.keyEnv + '[ \\t]*=.*(?:\\r?\\n|$)', 'gm');
    updated = updated.replace(pattern, '');
  }
  if (token) {
    const quote = ["'", '"', '`'].find(q => !token.includes(q));
    if (!quote) throw Error('Unsupported key quoting');
    updated = updated.trimEnd() + '\n' + route.keyEnv + '=' + quote + token + quote + '\n';
    if (parseEnv(updated)[route.keyEnv] !== token) throw Error('Cannot encode key');
  }
  const pi = piChange(env, old, route);
  const changes = [];
  if (updated !== envText) changes.push(['.env', envText, updated]);
  if (pi && pi[1] !== pi[2]) changes.push(pi);
  changes.push([file, original, format(routes)]);
  save(changes);
  return Boolean(pi);
}
