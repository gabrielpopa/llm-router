import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openStats } from './stats.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
const {chromium}=createRequire(import.meta.url)('playwright');
const cwd=mkdtempSync(join(tmpdir(),'router-browser-'));
const write=(k,v)=>writeFileSync(join(cwd,k),v);
let loaded=true;
const upstream=http.createServer(async(req,res)=>{
  const model='deepseek-v4.1-flash-1214';
  const send=data=>res.end(JSON.stringify(data));
  if(req.url==='/v1/chat/completions'){
    let raw='';
    for await(const chunk of req)raw+=chunk;
    const prompt=JSON.parse(raw).messages[0].content;
    const delta=prompt.startsWith('Call')?{tool_calls:[{function:{name:'report_value',arguments:'{"value":17}'}}]}:
      {content:prompt.startsWith('What')?'35':prompt.startsWith('I have')?'9':'1 2 3'};
    res.writeHead(200,{'content-type':'text/event-stream'});
    return res.end('data: '+JSON.stringify({choices:[{delta}],timings:{predicted_per_second:50,prompt_per_second:140}})+'\n\ndata: [DONE]\n\n');
  }
  if(req.url==='/props')return send({build_info:'Strata ds4-0.1'});
  if(req.url==='/health')return send({status:'ok',model,max_context:262144});
  if(req.url==='/metrics')return send({live:{state:'idle'}});
  if(req.url==='/api/models')return send({loaded,restarts:true,can_unload:true,models:[
    {file:'one.json',model,quant:'Maya-S',running:true,ok:true,settings:{context:262144},context_range:{min:4096,max:1048576}},
    {file:'two.json',model:'glm-5.3-flash',quant:'EXL3-3.05bpw',ok:true,settings:{context:131072}},
    {file:'three.json',model:'deepseek-v4.1-flash',quant:'Maya-S',ok:false,settings:{context:65536}},
    {file:'four.json',model:'glm-5.3-flash',quant:'Maya-S24',ok:true,settings:{context:262144}}
  ]});
  if(req.url==='/models/unload'){loaded=false;return send({success:true});}
  if(req.url==='/models/load'){loaded=true;return send({success:true});}
  if(req.url==='/v1/models'&&req.headers.authorization==='Bearer dummy-cloud')return send({data:[
    ...Array.from({length:300},(_,i)=>({id:'other/model-'+i})),
    {id:'org/qwen-35b',name:'Qwen Flash',pricing:{prompt:'0.00000012',completion:'0.0000008'},
      context_length:131072,top_provider:{max_completion_tokens:8192}},
    {id:model,context_length:262144,pricing:{prompt:'0',completion:'0'}}
  ]});
  if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:'deepseek-v4.1-flash-1214',context_length:262144,capabilities:{vision:true,reasoning:true,tools:true}}]}));
  res.writeHead(404).end();
});
upstream.listen(0,'127.0.0.1');
await once(upstream,'listening');
const baseUrl='http://127.0.0.1:'+upstream.address().port+'/v1';
write('.env','ROUTER_API_KEY=client\nUP=private-test\n');
write('.dashboard-code','demo-code');
write('routing.json',JSON.stringify({members:['maya','ryzen'],coding:['maya'],fallback:true,concurrency:2,queue:2,waitMs:500}));
const route={id:'maya',baseUrl,keyEnv:'UP',followLoaded:true,contextWindow:128000,maxTokens:32000};
write('routes.json',JSON.stringify([route,{...route,id:'ryzen',baseUrl:'http://127.0.0.1:1/v1'}]));
const dbPath=join(cwd,'router.sqlite');
openStats(dbPath).close();
const db=new DatabaseSync(dbPath);
const insert=db.prepare('insert into requests(started,route,model,status,duration,first_ms,input,output,speed) values(?,?,?,?,?,?,?,?,?)');
for(let i=0;i<24;i++)for(let n=0;n<Math.round(7+5*Math.sin(i/2)+i%3);n++){
  insert.run(Date.now()-(i+0.5)*3600000, n%2?'ryzen':'maya',n%2?'qwen3.8-flash-next-iq3_xxs':'deepseek-v4.1-flash-1214',
    i===2&&n===2?502:200,6040,420,150,272,48.4);
}
db.close();
const server=spawn(process.execPath,['--env-file=.env',join(process.cwd(),'router.mjs')],{cwd,env:{PATH:process.env.PATH,HOME:cwd,ROUTER_PORT:'0'}});
let browser;
try{
  const [line]=await once(server.stdout,'data',{signal:AbortSignal.timeout(6000)});
  browser=await chromium.launch({channel:'chrome',headless:true});
  const page=await browser.newPage({viewport:{width:1350,height:940}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',e=>{errors.push(e.message); console.error(e.message);});
  await page.goto('http://'+line.toString().split(' ')[2]);
  await page.waitForSelector('.server');
  await page.waitForSelector('td');
  await page.screenshot({path:'/tmp/router-phase3.png',fullPage:true});
  await page.getByText('7d',{exact:true}).click();
  await page.getByText('Every 6 hours').waitFor();
  const cloud=page.locator('#cloud-dialog');
  const saveCloud=async()=>{
    await cloud.locator('[name=code]').fill('demo-code');
    await page.click('#cloud-submit');
  };
  await page.getByText('Providers',{exact:true}).click();
  await page.getByText('Add provider',{exact:true}).click();
  await cloud.locator('[name=kind]').selectOption('custom');
  await cloud.locator('[name=baseUrl]').fill(baseUrl);
  await cloud.locator('[name=token]').fill('dummy-cloud');
  await cloud.locator('[name=enabled]').check();
  await saveCloud();
  await page.getByText('Discover models',{exact:true}).click();
  await saveCloud();
  const search=cloud.getByRole('searchbox'),choices=cloud.locator('.model-choice');
  await search.waitFor();
  assert.equal(await choices.count(),302);
  await cloud.getByLabel('Sort models').selectOption('input');
  assert.match(await choices.first().innerText(),/Free/);
  assert.match(await choices.nth(1).innerText(),/Qwen Flash/);
  await cloud.getByLabel('Free only').check();
  assert.equal(await choices.count(),1);
  await cloud.getByLabel('Free only').uncheck();
  await search.fill('no-such-model');
  await cloud.getByText(/No matches/).waitFor();
  await search.fill('FLASH qWe 35');
  assert.equal(await choices.count(),1);
  assert.match(await choices.innerText(),/35B params.*131,072 ctx.*8,192 max output/);
  assert.match(await choices.innerText(),/\$0.12 in\s+\$0.80 out/);
  await page.setViewportSize({width:375,height:720});
  assert.ok(await cloud.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await search.press('Enter');
  assert.equal(await cloud.locator('[name=input]').inputValue(),'0.12');
  assert.equal(await cloud.locator('[name=maxTokens]').inputValue(),'8192');
  await cloud.getByText('← Back to results').click();
  assert.equal(await search.inputValue(),'FLASH qWe 35');
  await page.setViewportSize({width:1350,height:940});
  await search.fill('deepseek');
  await choices.click();
  await cloud.locator('[name=model]').waitFor();
  for(const [name,value] of Object.entries({maxTokens:'100',input:'0',output:'0'}))
    await cloud.locator('[name='+name+']').fill(value);
  await saveCloud();
  await page.getByText('custom/deepseek-v4.1-flash-1214',{exact:true}).waitFor();
  await page.getByText(/Verified free/).waitFor();
  await page.getByText('Cloud settings',{exact:true}).click();
  await cloud.locator('[name=retryCloud]').check();
  await cloud.locator('[name=enabled]').check();
  await cloud.locator('[name=monthly]').fill('2');
  await saveCloud();
  await page.locator('#cloud-status').filter({hasText:'Cloud enabled'}).waitFor();
  await page.getByText('Policies',{exact:true}).click();
  await page.locator('#cloud-panel').getByText('Configure',{exact:true}).click();
  await cloud.locator('[name=mode]').selectOption('free-first');
  await cloud.locator('[name=confirm]').check();
  await cloud.locator('[name=models]').check();
  await saveCloud();
  await page.getByText(/primary · Free cloud first/).waitFor();
  await page.getByText('Costs',{exact:true}).click();
  await page.getByText('Recent charges',{exact:true}).waitFor();
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=390));
  await page.setViewportSize({width:1350,height:940});
  await page.getByRole('button',{name:'Virtual Models',exact:true}).click();
  await page.click('#vm-task-test');
  await page.locator('#vm-results').filter({hasText:'General'}).waitFor();
  await page.fill('#vm-sample','Write a Python function for inventory');
  await page.click('#vm-test button');
  await page.locator('#vm-results').filter({hasText:'Coding'}).waitFor();
  await page.locator('#vm-results').filter({hasText:'Selected · maya'}).waitFor();
  await page.click('#vm-close');
  await page.click('#vm-new');
  const vm=page.locator('#vm-dialog');
  await vm.locator('[name=id]').fill('my-coder');
  await vm.locator('[name=description]').fill('Local and cloud tools');
  for(const key of ['local/ryzen','local/maya','cloud/custom/deepseek-v4.1-flash-1214']){
    await page.selectOption('#vm-choice',key);
    await page.click('#vm-add');
  }
  await vm.locator('select[name=strategy]').selectOption('task');
  await vm.getByLabel('Translation',{exact:false}).selectOption('cloud/custom/deepseek-v4.1-flash-1214');
  await vm.getByRole('button',{name:/Move up maya/}).click();
  assert.match(await vm.locator('.vm-member').first().innerText(),/maya/);
  await page.setViewportSize({width:390,height:844});
  assert.ok(await vm.evaluate(el=>el.scrollWidth<=el.clientWidth));
  const vmSave=async(code='demo-code')=>{
    await vm.locator('[name=code]').fill(code);
    await page.click('#vm-save');
  };
  await vmSave('wrong');
  await page.locator('#vm-error').filter({hasText:'edit code'}).waitFor();
  await vmSave();
  await page.getByText('router/my-coder',{exact:true}).waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=390));
  await page.click('#vm-list button:text("Test routing")');
  await page.fill('#vm-sample','Write a Python function');
  await page.click('#vm-test button');
  await page.locator('#vm-results').filter({hasText:'Selected · maya'}).waitFor();
  await page.locator('#vm-results').filter({hasText:'Fallback · custom/'}).waitFor();
  await page.fill('#vm-sample','Translate hello to Italian');
  await page.click('#vm-test button');
  await page.locator('#vm-results').filter({hasText:'Selected · custom/'}).waitFor();
  await page.locator('#vm-results').filter({hasText:'Preferred member'}).waitFor();
  await page.click('#vm-close');
  await page.setViewportSize({width:1350,height:940});
  await page.click('#vm-list button:text("Edit")');
  await vm.locator('select[name=strategy]').selectOption('round-robin');
  await vmSave();
  await page.locator('#vm-list').filter({hasText:'Round robin'}).waitFor();
  await page.click('#vm-list button:text("Duplicate")');
  await vmSave();
  const copy=page.locator('.vm-group').filter({hasText:'my-coder-copy'});
  await copy.getByText('Delete').click();
  await vmSave();
  await copy.waitFor({state:'detached'});
  await page.getByText('Benchmarks',{exact:true}).click();
  await page.getByText(/Schedule off/).waitFor();
  await page.click('#bench-settings');
  const bench=page.locator('#bench-dialog');
  await bench.locator('[name=hours]').fill('2');
  await bench.locator('[name=scheduled]').first().check();
  await bench.locator('[name=code]').fill('demo-code');
  await page.click('#bench-submit');
  await page.getByText(/Next scheduled run/).waitFor();
  await page.click('#bench-run');
  await bench.locator('[name=server]').selectOption('maya');
  await bench.locator('[name=code]').fill('wrong');
  await page.click('#bench-submit');
  await bench.getByText(/fresh edit code/).waitFor();
  await bench.locator('[name=code]').fill('demo-code');
  await page.click('#bench-submit');
  await page.locator('#bench-history').getByText('complete').waitFor({timeout:11000});
  assert.equal(await page.locator('#bench-history').getByText('100%').count(),3);
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=390));
  await page.setViewportSize({width:1350,height:940});
  await page.getByText('Clients',{exact:true}).click();
  await page.getByRole('cell',{name:'primary',exact:true}).waitFor();
  const keys=page.locator('#key-dialog');
  const submit=async(code='demo-code')=>{
    await keys.locator('[name=code]').fill(code);
    await keys.locator('#key-submit').click();
  };
  const secret=async()=>{
    await keys.locator('#key-value').waitFor();
    const value=await keys.locator('#key-value').inputValue();
    assert.match(value,/^lr_/);
    await keys.getByText('Done',{exact:true}).click();
    await page.waitForFunction(()=>!document.getElementById('key-value').value);
    return value;
  };
  const models=token=>page.request.get(new URL('/v1/models',page.url()).href,
    {headers:{Authorization:'Bearer '+token}});
  await page.click('#new-key');
  await keys.locator('[name=client]').fill('pi-mac');
  await keys.locator('select').selectOption('maya');
  await submit('invalid');
  await keys.getByText(/fresh edit code/).waitFor();
  await submit();
  const firstKey=await secret();
  assert.equal((await models(firstKey)).status(),200);
  const list=async()=>await (await page.request.get(new URL('/dashboard/keys',page.url()).href,
    {headers:{'X-Router-Dashboard':'1'}})).json();
  const before=await list();
  assert.ok(!JSON.stringify(before).includes(firstKey));
  assert.deepEqual(Object.keys(before.clients[0]).sort(),['grants','name','rpm']);
  await page.click('#key-list button:text("Configure")');
  await keys.locator('[name=rpm]').fill('25');
  await keys.locator('.grant-row input').fill('deepseek-v4.1-flash-1214');
  await keys.locator('#add-grant').click();
  await keys.locator('select').last().selectOption('ryzen');
  await page.setViewportSize({width:390,height:844});
  assert.ok(await keys.evaluate(e=>e.scrollWidth<=e.clientWidth));
  await submit();
  await page.getByText(/25 req.min/).waitFor();
  const edited=(await list()).clients[0];
  assert.equal(edited.grants.length,2);
  assert.equal(edited.grants[0].model,'deepseek-v4.1-flash-1214');
  const stale=await page.request.post(new URL('/dashboard/keys',page.url()).href,{
    headers:{'X-Router-Dashboard':'1','X-Edit-Code':'demo-code'},
    data:{action:'revoke',name:'pi-mac',version:before.version}});
  assert.equal(stale.status(),400);
  await page.click('#key-list button:text("Rotate")');
  await submit();
  const nextKey=await secret();
  assert.equal((await models(firstKey)).status(),401);
  assert.equal((await models(nextKey)).status(),200);
  await page.click('#key-list button:text("Revoke")');
  await submit();
  await page.getByText(/Key revoked/).waitFor();
  assert.equal((await models(nextKey)).status(),401);
  assert.deepEqual((await list()).clients,[]);
  await page.setViewportSize({width:1350,height:940});
  await page.getByText('Recent requests').click();
  await page.getByText('Started',{exact:true}).waitFor();
  await page.getByText('Test',{exact:true}).first().click();
  await page.locator('#alert').filter({hasText:'ONLINE'}).waitFor();
  await page.getByText('Library',{exact:true}).first().click();
  const lib=page.locator('#library');
  await lib.getByText('Loaded',{exact:true}).waitFor();
  await lib.locator('.automation button').click();
  await lib.locator('[name=mode]').selectOption('replace');
  await lib.locator('[name=idleMinutes]').fill('15');
  await lib.locator('[name=pinned]').first().check();
  await lib.locator('[name=code]').fill('demo-code');
  await lib.getByText('Confirm save automation').click();
  await lib.getByText(/Replace when idle/).waitFor();
  await lib.getByText('catalog/glm-5.3-flash/EXL3-3.05bpw').waitFor();
  await lib.getByText(/Pinned · protected/).waitFor();
  const config=JSON.parse(readFileSync(join(cwd,'routes.json')))[0].automation;
  assert.equal(config.idleMinutes,15);
  assert.equal(config.pinned.length,1);
  await page.screenshot({path:'/tmp/router-library.png'});
  await lib.getByText('New preset',{exact:true}).first().click();
  await lib.locator('[name=preset]').fill('work');
  await lib.locator('[name=temperature]').fill('0.25');
  await lib.locator('[name=code]').fill('demo-code');
  await lib.getByText('Confirm save preset').click();
  await lib.getByText('maya/@work').waitFor();
  await lib.getByText('Remove',{exact:true}).click();
  await lib.locator('[name=code]').fill('demo-code');
  await lib.getByText('Confirm remove preset').click();
  await lib.getByText('Unload',{exact:true}).waitFor();
  await lib.getByText('Unload',{exact:true}).click();
  await lib.locator('[name=code]').fill('demo-code');
  await lib.getByText('Confirm unload').click();
  await lib.getByText('Unloaded',{exact:true}).waitFor();
  assert.equal(loaded,false);
  await lib.getByText('Load',{exact:true}).click();
  await lib.locator('[name=code]').fill('demo-code');
  await lib.getByText('Confirm load').click();
  await lib.getByText('Loaded',{exact:true}).waitFor();
  assert.equal(loaded,true);
  await page.setViewportSize({width:390,height:844});
  assert.ok(await lib.evaluate(e=>e.scrollWidth<=e.clientWidth));
  await page.setViewportSize({width:1350,height:940});
  await page.click('#library-close');
  await page.click('#add');
  for(const [name,value] of Object.entries({id:'extra',baseUrl,token:'secret-extra',code:'demo-code'}))
    await page.fill('input[name="'+name+'"]',value);
  await page.click('#submit');
  await page.getByText('extra',{exact:true}).waitFor();
  const edit=id=>page.locator('.server').filter({hasText:id}).getByText('Edit').click();
  await edit('extra');
  assert.equal(await page.inputValue('[name=token]'),'');
  await page.fill('[name=id]','changed');
  await page.fill('[name=code]','demo-code');
  await page.click('#submit');
  await page.getByText('changed',{exact:true}).waitFor();
  await edit('changed');
  await page.click('#remove');
  await page.fill('[name=code]','demo-code');
  await page.click('#submit');
  await page.getByText('changed',{exact:true}).waitFor({state:'detached'});
  assert.equal(JSON.parse(readFileSync(join(cwd,'routes.json'))).length,2);
  assert.ok(!readFileSync(join(cwd,'.env'),'utf8').includes('secret-extra'));
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=390));
  assert.deepEqual(errors,[]);
  console.log('Chrome passed: virtual groups, simulation, cloud providers, policies, costs, benchmark scheduling and results, client key lifecycle, model library, presets, load/unload, chart, request table, add/edit/remove, mobile width.');
} finally {
  await browser?.close();
  server.kill();
  upstream.close();
  rmSync(cwd,{recursive:true,force:true});
}
