import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStats } from './stats.mjs';
import { dashboard } from './dashboard.mjs';
import { createRouter } from './router.mjs';

async function start(t,server){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  return 'http://127.0.0.1:'+server.address().port;
}
test('records token accounting, first content, active requests and errors without storing text',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'router-stats-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'history.db'),file=join(dir,'routes.json');
  const stats=openStats(path);
  const event=o=>'data: '+JSON.stringify(o)+'\n\n';
  const lines=event({choices:[{delta:{role:'assistant'}}]})+event({choices:[{delta:{content:'private-output'}}]});
  const end=event({choices:[{delta:{content:'!'}}],usage:{prompt_tokens:12,completion_tokens:5},
    timings:{predicted_per_second:32.7}})+'data: [DONE]\n\n';
  let finish;
  const baseUrl=await start(t,http.createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req) raw+=chunk;
    const body=JSON.parse(raw);
    if(body.fail) return res.writeHead(429).end('private-error');
    if(!body.stream) return res.end(JSON.stringify({usage:{input_tokens:4,output_tokens:6}}));
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write(lines.slice(0,7));res.write(lines.slice(7));
    finish=()=>res.end(end);
  }))+'/v1';
  const routes=[{id:'one',model:'demo',baseUrl,keyEnv:'UP',maxTokens:90,contextWindow:128}];
  writeFileSync(file,JSON.stringify(routes));
  const base=await start(t,createRouter(routes,{UP:'private-key',ROUTER_API_KEY:'client'},file,{stats,dashboard}));
  const request=body=>fetch(base+'/v1/chat/completions',{method:'POST',
    headers:{authorization:'Bearer client'},body:JSON.stringify({model:'one',prompt:'private-input',...body})});
  const response=await request({stream:true});
  assert.equal(stats.report().active.length,1);
  finish();
  assert.equal(await response.text(),lines+end);
  assert.equal((await request({fail:true})).status,429);
  await (await request({})).text();
  const report=stats.report('1h');
  assert.equal(report.active.length,0);
  assert.equal(report.totals.requests,3);
  assert.equal(report.models[0].errors,1);
  assert.equal(report.totals.input,16);
  assert.equal(report.totals.output,11);
  assert.equal(report.totals.speed,32.7);
  assert.ok(report.totals.first_ms!=null);
  assert.equal(report.history[0].requests,3);
  assert.equal((await fetch(base+'/dashboard/stats')).status,403);
  const headers={'x-router-dashboard':'1'};
  assert.equal((await fetch(base+'/dashboard/stats',{headers:{...headers,origin:'https://example.org'}})).status,403);
  assert.equal((await fetch(base+'/dashboard/routes',{headers,method:'POST'})).status,403);
  const web=await(await fetch(base+'/dashboard/stats',{headers})).json();
  assert.equal(web.totals.requests,3);
  assert.ok(!JSON.stringify(web).includes('private-'));
  stats.close();
  assert.ok(!readFileSync(path).includes('private-'));
  const again=openStats(path);
  assert.equal(again.report('30d').totals.requests,3);
  again.close();
});

test('LAN dashboard requires opt-in, same subnet, matching host and dedicated login',async ()=>{
  const lanHost='192.168.1.200';
  const socket={localAddress:lanHost,localPort:8787,remoteAddress:'192.168.1.10'};
  const headers={host:lanHost+':8787','x-router-dashboard':'1'};
  const authorization='Basic '+Buffer.from('router:secret').toString('base64');
  async function check(extra={},peer=socket.remoteAddress,password='secret',allowLan=false,vpnSubnet){
    let status;
    const res={setHeader(){},writeHead(code){status=code},end(){}};
    await dashboard({socket:{...socket,remoteAddress:peer},headers:{...headers,...extra},
      url:'/dashboard/stats',method:'GET'},res,{lanHost,password,allowLan,vpnSubnet,stats:{report:()=>({})}});
    return status;
  }
  const vpn='10.0.0.0/24';
  assert.equal(await check({},undefined,'',true),200);
  assert.equal(await check({},undefined,'',true,vpn),200);
  assert.equal(await check({},'10.0.0.2','',true),403);
  assert.equal(await check({},'10.0.0.2','',true,vpn),200);
  assert.equal(await check({},'10.0.1.2','',true,vpn),403);
  assert.equal(await check({},'10.0.0.2','',false,vpn),403);
  assert.equal(await check({},'10.0.0.2','secret',true,vpn),401);
  assert.equal(await check({origin:'http://other'},'10.0.0.2','',true,vpn),403);
  assert.equal(await check({},'192.168.2.10','',true),403);
  assert.equal(await check({},undefined,'secret',true),401);
  assert.equal(await check(),401);
  assert.equal(await check({authorization:'Bearer key'}),401);
  assert.equal(await check({authorization}),200);
  assert.equal(await check({authorization},undefined,''),403);
  assert.equal(await check({authorization},'192.168.2.10'),403);
  assert.equal(await check({authorization,host:'localhost:8787'}),403);
  assert.equal(await check({authorization,origin:'http://other'}),403);
  assert.equal(await check({authorization,'x-forwarded-for':'127.0.0.1'}),403);
});
