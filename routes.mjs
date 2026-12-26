import { readFileSync, existsSync } from 'node:fs';
import { updateRoute, save } from './route-store.mjs';
import { openStats } from './stats.mjs';
import { unlock } from './dashboard.mjs';
import { parseEnv } from 'node:util';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { checkRoutes, validateRoutes } from './router.mjs';

const read = file => readFileSync(file, 'utf8');
const format = value => JSON.stringify(value, null, 2) + '\n';
const usage = 'Usage: ./routes [list | library ID | stats [1h|24h|7d|30d] [--json] | unlock | status [--json] | profile [id] [model] | add [id] | edit [id] | remove [id]]';
const file = process.env.ROUTES_FILE || 'routes.json';

let muted = false;
const terminal = Boolean(process.stdin.isTTY);
const output = new Writable({
  write(chunk, encoding, done) {
    if (!muted) process.stdout.write(chunk);
    done();
  }
});
const rl = createInterface({ input: process.stdin, output, terminal, historySize: 0 });
rl.on('SIGINT', () => rl.close());
const lines = rl[Symbol.asyncIterator]();
async function ask(label, fallback = '', hide = false) {
  process.stdout.write(label + (fallback ? ' [' + fallback + ']' : '') + ': ');
  muted = hide;
  const { done, value } = await lines.next();
  muted = false;
  if (!terminal || hide) console.log();
  if (done) throw Error('Cancelled');
  return value.trim() || String(fallback);
}

function list(routes) {
  if (!routes.length) return console.log('No routes configured.');
  console.table(routes.map(r => ({
    ID: r.id, Server: r.baseUrl, Model: r.followLoaded ? '(auto)' : r.model,
    Context: r.contextWindow, Output: r.maxTokens
  })));
}

async function main() {
  let [command, selected, extra] = process.argv.slice(2);
  if (['--help','-h','help'].includes(command)) return console.log(usage);
  if (command === 'library') {
    if(!selected) throw Error(usage);
    const port=process.env.ROUTER_PORT || parseEnv(read('.env')).ROUTER_PORT || 8787;
    const r=await fetch('http://127.0.0.1:'+port+'/dashboard/library?id='+encodeURIComponent(selected),
      {headers:{'X-Router-Dashboard':'1'},redirect:'error',signal:AbortSignal.timeout(12000)});
    const j=await r.json();
    if(!r.ok) throw Error(j.error?.message||j.error);
    console.log(j.backend, selected);
    if(j.automation)console.log('Automatic loading:',j.automation.mode,'· Idle unload:',
      j.automation.idleMinutes?j.automation.idleMinutes+' min':'off');
    console.table(j.models.map(m=>({Model:m.model,Variant:m.variant||'—',Status:m.state,Context:m.context||'—'})));
    for(const [name,p] of Object.entries(j.presets)) console.log(selected+'/@'+name,p.model,p.auto?'on demand':'loaded only');
    return;
  }
  if (command === 'unlock') return unlock();
  if (command === 'stats') {
    const stats = openStats();
    try {
      const report = stats.report(selected === '--json' ? undefined : selected);
      if ([selected, extra].includes('--json')) console.log(format(report).trimEnd());
      else {
        console.log('Last ' + report.range + '   Requests ' + report.totals.requests +
          '   Errors ' + (report.totals.errors ?? 0));
        if (report.clients.length) console.table(report.clients.map(row=>({
          Client:row.client,Requests:row.requests,Errors:row.errors,Input:row.input ?? '—',Output:row.output ?? '—'
        })));
        if (report.models.length) console.table(report.models.map(row => ({
          Server:row.route, Model:row.model ?? '—', Requests:row.requests, Errors:row.errors,
          Input:row.input ?? '—', Output:row.output ?? '—', 'Tokens/s':row.speed ?? '—',
          'First (ms)':row.first_ms ?? '—', 'Total (ms)':row.duration
        })));
      }
    } finally { stats.close(); }
    return;
  }
  if ((extra && command !== 'profile') || (command && !['list','status','profile','add','edit','remove'].includes(command))) throw Error(usage);
  const original = read(file);
  const routes = validateRoutes(JSON.parse(original));
  if (!command || command === 'list') list(routes);
  if (!command) {
    const answer = (await ask('Status, profile, add, edit, remove or quit (s/p/a/e/r/q)', 'q')).toLowerCase();
    command = ({ s:'status', p:'profile', a:'add', e:'edit', r:'remove', q:'quit' })[answer] || answer;
  }
  if (command === 'status') {
    if (selected && selected !== '--json') throw Error(usage);
    rl.close();
    const env = { ...(existsSync('.env') ? parseEnv(read('.env')) : {}), ...process.env };
    const rows = await checkRoutes(routes, env);
    const flag = value => value == null ? '?' : value ? 'yes' : 'no';
    if (selected === '--json') console.log(format(rows).trimEnd());
    else if (!rows.length) console.log('No routes configured.');
    else console.table(rows.map(row => ({
      Server: row.id, Status: row.detail ? row.status + ' ' + row.detail : row.status, Model: row.model ?? '—',
      Context: row.context ?? '—', Output: row.max_output_tokens ?? '—',
      Vision: flag(row.capabilities?.vision), Thinking: flag(row.capabilities?.reasoning),
      Tools: flag(row.capabilities?.tools), Latency: row.latencyMs + ' ms'
    })));
    // A timed-out fetch can leave a connecting socket alive past the CLI deadline.
    const code = rows.some(row => row.status !== 'ONLINE') ? 1 : 0;
    process.stdout.write('', () => process.exit(code));
    return;
  }
  if (['quit','list'].includes(command)) return;
  if (command === 'profile') {
    selected ||= await ask('Route ID (' + routes.map(r => r.id).join(', ') + ')');
    const target = routes.find(r => r.id === selected);
    if (!target) throw Error('Unknown route');
    const live = extra || target.model || (await checkRoutes([target], { ...parseEnv(read('.env')), ...process.env }))[0].model;
    const model = extra || await ask('Upstream model ID', live ?? '');
    if (!model) throw Error('Model ID required');
    const profiles = target.profiles ??= {};
    const previous = Object.hasOwn(profiles, model) ? profiles[model] : {};
    const profile = {};
    console.log('Editing ' + selected + '/' + model + '. Enter auto to clear an override.');
    for (const [key,label] of Object.entries({
      vision:'Vision', tools:'Tool calls', reasoning:'Reasoning',
      thinkingFormat:'Thinking format (chat-template, qwen, qwen-chat-template, deepseek, zai, openai)',
      preserve_thinking:'Preserve thinking', contextWindow:'Context tokens', maxTokens:'Max output tokens',
      temperature:'Temperature (0–2)', top_p:'Top P (0–1)'
    })) {
      const toggle = ['vision','tools','reasoning','preserve_thinking'].includes(key);
      const fallback = previous[key] === undefined ? 'auto' : String(previous[key]);
      const value = (await ask(label + (toggle ? ' (yes/no/auto)' : ''), fallback)).toLowerCase();
      if (value === 'auto') continue;
      if (toggle) {
        if (!['true','false','yes','no','y','n'].includes(value)) throw Error('Expected yes, no or auto');
        profile[key] = ['true','y','yes'].includes(value);
      } else profile[key] = key === 'thinkingFormat' ? value : Number(value);
    }
    target.profiles = { ...profiles, [model]: profile };
    if (!Object.keys(profile).length) delete target.profiles[model];
    validateRoutes(routes);
    save([[file, original, format(routes)]]);
    return console.log('Saved. Open /model to refresh Pi.');
  }
  if (!['add','edit','remove'].includes(command)) throw Error(usage);
  let old, values;
  if (command !== 'add') {
    selected ||= await ask('Route ID (' + routes.map(r => r.id).join(', ') + ')');
    old = routes.find(r => r.id === selected);
    if (!old) throw Error('Unknown route. Run ./routes list');
  }
  if (command === 'remove') {
    if (!/^y(es)?$/i.test(await ask('Remove ' + old.id + ' (' + old.baseUrl + ')? y/N'))) return console.log('Cancelled.');

  } else {
    const id = old ? await ask('Route ID', old.id) : selected || await ask('Route ID');
    if (!/^[\w.-]+$/.test(id) || routes.some(r => r !== old && r.id === id)) throw Error('Invalid or duplicate ID');
    let baseUrl = await ask('Server URL or host:port', old?.baseUrl);
    if (!baseUrl) throw Error('Enter a server address');
    if (!baseUrl.includes('://')) baseUrl = 'http://' + baseUrl;
    baseUrl = baseUrl.replace(/\/+$/, '');
    if (!baseUrl.endsWith('/v1')) baseUrl += '/v1';
    const keep = old && old.baseUrl === baseUrl;
    const token = await ask(keep ? 'API key (hidden, Enter keeps current)' : 'API key (hidden)', '', true);
    if (!token && !keep) throw Error('Enter an API key for this server');

    const model = await ask('Model ID or auto to follow the loaded model', old?.model || 'auto');
    const contextWindow = Number(await ask('Context tokens', old?.contextWindow || 131072));
    const maxTokens = Number(await ask('Max output tokens', Math.min(old?.maxTokens || 32000, contextWindow)));
    values = {id,baseUrl,model,contextWindow,maxTokens,token};
  }
  const pi = updateRoute(file, original, old?.id, values);
  console.log(values ? 'Saved ' + values.id + '.' : 'Removed ' + old.id + '.',
    pi ? 'Pi synced. Open /model to refresh.' : 'No matching local Pi provider. Pi unchanged.');
}

try { await main(); }
catch (error) {
  console.error(error instanceof SyntaxError ? 'Invalid JSON configuration' : error.message);
  process.exitCode = 1;
} finally { rl.close(); }
