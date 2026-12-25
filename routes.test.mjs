import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import http from 'node:http';

function fixture(t, routes = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'routes-cli-'));
  t.after(() => rmSync(cwd, { recursive:true, force:true }));
  const env = { PATH:process.env.PATH, PI_CODING_AGENT_DIR:cwd };
  const write = (name, value) => writeFileSync(join(cwd, name), value);
  const read = name => readFileSync(join(cwd, name), 'utf8');
  write('.env', 'ROUTER_API_KEY=client\nSHARED=before\n');
  write('routes.json', JSON.stringify(routes));
  write('models.json', JSON.stringify({ providers: {
    other:{models:[{id:'unchanged'}]}, router:{baseUrl:'http://127.0.0.1:8787/v1',models:routes.map(r=>({id:r.id}))}
  }}));
  function run(args, input = '', status = 0) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('routes.mjs', import.meta.url)), ...args],
      {cwd, env, input, encoding:'utf8', timeout:5000});
    assert.equal(result.status, status, result.stderr + result.stdout);
    return result.stdout + result.stderr;
  }
  return {cwd, env, read, run, routes:()=>JSON.parse(read('routes.json')),
    pi:()=>JSON.parse(read('models.json')).providers};
}

test('menu, validation, shared key rotation and confirmed removal', t => {
  const f = fixture(t, ['a','b'].map(id=>({id,baseUrl:'http://localhost:9000/v1',
    keyEnv:'SHARED',model:'one',contextWindow:8192,maxTokens:1024})));
  assert.doesNotMatch(f.run(['list']), /before|client/);
  f.run(['add','a'], '', 1);
  f.run(['edit','a'], '\n\n\n\n100\n200\n', 1);
  assert.equal(f.routes()[0].contextWindow,8192);
  assert.doesNotMatch(f.run([], 'e\na\nnew\n\nprivate#value\nauto\n\n\n'), /private#value/);
  const [first,second] = f.routes();
  assert.equal(first.followLoaded,true);
  const keys = parseEnv(f.read('.env'));
  assert.equal(keys[first.keyEnv],'private#value');
  assert.equal(keys[second.keyEnv],'before');
  assert.deepEqual(f.pi().router.models.map(m=>m.id),['new','b']);
  f.run(['remove','new'],'n\n');
  assert.equal(f.routes().length,2);
  f.run(['remove','new'],'yes\n');
  assert.equal(f.routes().length,1);
  assert.ok(!f.read('.env').includes('private#value'));
  assert.deepEqual(f.pi().other.models,[{id:'unchanged'}]);
});

test('one running router follows add, key rotation and final deletion', async t => {
  const f = fixture(t);
  const upstream = http.createServer((req,res)=>res.end(JSON.stringify({auth:req.headers.authorization})));
  upstream.listen(0,'127.0.0.1');
  await once(upstream,'listening');
  t.after(()=>{upstream.close();upstream.closeAllConnections();});
  const server = spawn(process.execPath,['--env-file=.env',fileURLToPath(new URL('router.mjs',import.meta.url))],
    {cwd:f.cwd,env:{...f.env,ROUTER_PORT:'0'}});
  t.after(()=>server.kill());
  const [line] = await once(server.stdout,'data',{signal:AbortSignal.timeout(5000)});
  const url = 'http://' + line.toString().split(' ')[2] + '/v1/chat/completions';
  const chat = () => fetch(url,{method:'POST',headers:{authorization:'Bearer client'},body:'{"model":"demo"}'});
  f.run(['add','demo'],'127.0.0.1:' + upstream.address().port + '\nsecret1\nfixed\n\n\n');
  assert.equal((await (await chat()).json()).auth,'Bearer secret1');
  assert.equal(f.pi().router.models[0].id,'demo');
  f.run(['edit','demo'],'\n\nsecret2\n\n\n\n');
  assert.equal((await (await chat()).json()).auth,'Bearer secret2');
  assert.ok(!f.read('.env').includes('secret1'));
  f.run(['remove','demo'],'y\n');
  assert.equal((await chat()).status,404);
  assert.deepEqual(f.pi().router.models,[]);
});

test('routes status is read-only and reports missing credentials without exposing secrets', t => {
  const f = fixture(t, [{id:'test',baseUrl:'http://127.0.0.1:8080/v1',
    keyEnv:'MISSING',followLoaded:true,contextWindow:8192,maxTokens:1024}]);
  const before = f.read('.env');
  const json = f.run(['status','--json'],'',1);
  assert.equal(JSON.parse(json)[0].status,'KEY MISSING');
  assert.doesNotMatch(json,/client|before/);
  assert.equal(f.read('.env'),before);
});

test('CLI validates, preserves and resets exact model overrides', t => {
  const f = fixture(t,[{id:'a',baseUrl:'http://localhost:9000/v1',keyEnv:'SHARED',
    followLoaded:true,contextWindow:8192,maxTokens:2048}]);
  const args = ['profile','a','org/model'];
  f.run(args,'yes\nno\nyes\nchat-template\n\n\n\n0.4\n0.9\n');
  f.run(['edit','a'],'\n\n\n\n\n1000\n');
  const before = f.routes();
  assert.deepEqual(before[0].profiles['org/model'],{vision:true,tools:false,reasoning:true,
    thinkingFormat:'chat-template',temperature:0.4,top_p:0.9});
  f.run(args,'\n'.repeat(8)+'3\n',1);
  assert.deepEqual(f.routes(),before);
  f.run(args,'auto\n'.repeat(9));
  assert.deepEqual(f.routes()[0].profiles,{});
});
