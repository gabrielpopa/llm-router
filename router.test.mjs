import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, loadRoutes, piConfig } from './router.mjs';

const env = { ROUTER_API_KEY: 'client', LLAMA_A_KEY: 'first', LLAMA_B_KEY: 'second' };

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:' + server.address().port + '/v1';
}

async function setup(t) {
  const calls = [];
  const routes = loadRoutes('routes.example.json');
  for (const route of routes) {
    route.baseUrl = await listen(t, http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        if (req.headers.authorization !== 'Bearer first') return res.writeHead(503).end();
        return res.end(JSON.stringify({ data: [
          { id: 'other', context_length: 4096 },
          { id: 'coder', context_length: 131072, max_context_length: 262144 }
        ] }));
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      calls.push({ server: route.id, path: req.url, headers: req.headers, body });
      if (body.redirect) return res.writeHead(307, { location: routes[0].baseUrl }).end();
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
          id: 'chatcmpl-test', object: 'chat.completion.chunk', model: body.model,
          choices: [{ index: 0, delta, finish_reason }]
        }) + '\n\n');
        send({ role: 'assistant', content: 'hello-' + body.model }, null);
        send({}, 'stop');
        return res.end('data: [DONE]\n\n');
      }
      res.writeHead(body.status || 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model }));
    }));
  }
  const base = await listen(t, createRouter(routes, env));
  function request(path, body, token = 'client') {
    return fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, cookie: 'private' },
      body: body && JSON.stringify(body)
    });
  }
  return { calls, routes, base, request };
}

test('rejects unauthorized and unknown requests before contacting a server', async t => {
  const { calls, request } = await setup(t);
  assert.equal((await request('/models', null, 'wrong')).status, 401);
  assert.equal((await request('/chat/completions', { model: 'unknown' })).status, 404);
  assert.equal((await request('/responses', {})).status, 400);
  const list = await (await request('/models')).json();
  assert.deepEqual(list.data.map(m => m.id), ['local-code', 'local-chat']);
  assert.deepEqual(list.data.map(m => m.context_length), [131072, 32768]);
  assert.equal(calls.length, 0);
});

test('isolates keys, preserves tool fields, streams and passes status codes', async t => {
  const { calls, request } = await setup(t);
  const body = { model: 'local-code', tools: [{ type: 'function' }], messages: [] };
  assert.deepEqual(await (await request('/chat/completions', body)).json(), { model: 'coder' });
  assert.equal(calls[0].server, 'local-code');
  assert.equal(calls[0].headers.authorization, 'Bearer first');
  assert.equal(calls[0].headers.cookie, undefined);
  assert.deepEqual(calls[0].body, { ...body, model: 'coder' });
  const reply = await request('/chat/completions', { model: 'local-chat', stream: true });
  assert.match(await reply.text(), /hello-assistant.*\[DONE\]/s);
  assert.equal(calls[1].server, 'local-chat');
  assert.equal(calls[1].headers.authorization, 'Bearer second');
  assert.equal((await request('/responses', { ...body, status: 429 })).status, 429);
  assert.equal(calls[2].path, '/v1/responses');
  assert.equal((await request('/embeddings', { ...body, redirect: true })).status, 502);
  assert.equal(calls.length, 4);
});

test('Pi CLI uses both aliases with one provider', { skip: !process.env.TEST_PI }, async t => {
  const { routes, base, calls } = await setup(t);
  const dir = mkdtempSync(join(tmpdir(), 'pi-router-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'models.json'), JSON.stringify(piConfig(routes, base)));
  for (const route of routes) {
    const run = promisify(execFile)('pi', [
      '--no-session', '--no-extensions', '--no-tools', '--provider', 'router', '--model', route.id, '-p', 'hello'
    ], { cwd: dir, timeout: 15000, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir,
      PI_OFFLINE: '1', ROUTER_API_KEY: env.ROUTER_API_KEY } });
    run.child.stdin.end();
    const { stdout } = await run;
    assert.match(stdout, new RegExp('hello-' + route.model));
    assert.equal(calls.at(-1).server, route.id);
  }
});

test('followLoaded follows a swap without restart and refuses ambiguous or stale choices', async t => {
  let models = [{ id: 'one', context_length: 4096 }];
  const forwarded = [];
  const baseUrl = await listen(t, http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer first') return res.writeHead(401).end();
    if (req.url === "/props") return res.writeHead(404).end();
    if (req.url === '/v1/models') {
      if (!models) return res.writeHead(503).end();
      return res.end(JSON.stringify({ data: models }));
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    forwarded.push(JSON.parse(raw).model);
    res.end('{}');
  }));
  const base = await listen(t, createRouter([{ id: 'ryzen', baseUrl, keyEnv: 'LLAMA_A_KEY',
    followLoaded: true, contextWindow: 8192 }], env));
  const headers = { authorization: 'Bearer client' };
  const list = async () => (await (await fetch(base + '/models', { headers })).json()).data;
  const chat = (model = 'ryzen') => fetch(base + '/chat/completions', {
    method: 'POST', headers, body: JSON.stringify({ model })
  });
  assert.equal((await list())[0].upstream_model, 'one');
  assert.equal((await chat()).status, 200);
  models = [{ id: 'one', status: { value: 'unloaded' } },
    { id: 'org/two', status: { value: 'loaded' }, meta: { n_ctx: 65536 } }];
  assert.equal((await chat()).status, 200);
  const [entry] = await list();
  assert.equal(entry.id, 'ryzen/org/two');
  assert.equal((await chat('ryzen/one')).status, 409);
  assert.equal((await chat(entry.id)).status, 200);
  assert.equal(entry.upstream_model, 'org/two');
  assert.equal(entry.context_length, 65536);
  for (models of [[], null, [{ id: 'one', loaded: false }], [{ id: 'a' }, { id: 'b' }]]) {
    assert.deepEqual(await list(), []);
    assert.equal((await chat()).status, 503);
  }
  models = [{ id: 'three', loaded: true }];
  assert.equal((await chat()).status, 200);
  assert.deepEqual(forwarded, ['one', 'org/two', 'org/two', 'three']);
});

test('health requires auth and distinguishes discovery states without exposing credentials', async t => {
  let checks = 0;
  const baseUrl = await listen(t, http.createServer((req, res) => {
    checks++;
    assert.equal(req.url, '/v1/models');
    switch (req.headers.authorization) {
      case 'Bearer bad-key': return res.writeHead(401).end('bad-key');
      case 'Bearer malformed': return res.end('not json');
      case 'Bearer busy': return res.writeHead(503).end();
      case 'Bearer valid-key': return res.end(JSON.stringify({data:[
        {id:'next', status:{value:'loading'}}
      ]}));
      default: return res.end(JSON.stringify({data:[]}));
    }
  }));
  const keys = { A:'bad-key', B:'valid-key', C:'malformed', D:'busy', E:'empty' };
  const routes = Object.keys(keys).map(keyEnv => ({ id:keyEnv, keyEnv, baseUrl, followLoaded:true }));
  routes.push({ id:'fixed', keyEnv:'B', baseUrl, model:'absent' });
  const base = await listen(t, createRouter(routes, { ...env, ...keys }));
  const url = new URL('/health', base);
  assert.equal((await fetch(url)).status,401);
  assert.equal(checks,0);
  const response = await fetch(url,{headers:{authorization:'Bearer client'}});
  assert.equal(response.status,200);
  const body = await response.text();
  assert.doesNotMatch(body,/bad-key|valid-key|client|Bearer/);
  const report = JSON.parse(body);
  assert.deepEqual(report.routes.map(r=>r.status),
    ['AUTH FAILED','LOADING','INVALID LIST','HTTP 503','NO MODEL','NOT LISTED']);
  assert.equal(report.routes[1].model,'next');
  assert.ok(report.routes.every(r=>r.latencyMs>=0));
  assert.equal(checks,5);
});
