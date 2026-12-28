const $ = id => document.getElementById(id);
const node = (tag,text,cls) => {
  const el=document.createElement(tag);
  if(text!=null) el.textContent=text;
  if(cls) el.className=cls;
  return el;
};
const num = n => n==null ? '—' : n.toLocaleString();
const time = ms => ms==null ? '—' : ms<1000 ? Math.round(ms)+' ms' : (ms/1000).toFixed(2)+' s';
const clock = ms => new Date(ms).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',hour12:false});
const date = ms => new Date(ms).toLocaleDateString([], {month:'short',day:'numeric'});
const short = n=>Intl.NumberFormat(undefined,{notation:'compact',maximumFractionDigits:1}).format(n);
const pick = (parent,btn) => [...parent.children].forEach(b=>b.classList.toggle('on',b===btn));
let range='24h', tab=0, stats, revision, editing, action, formVersion;
$('endpoint').textContent=location.host;
async function api(path,body,code){
  const headers={'X-Router-Dashboard':'1'};
  const opts={headers,signal:AbortSignal.timeout(path==='library'||path==='host'?510000:12000)};
  if(body){
    headers['Content-Type']='application/json';
    if(code!==undefined)headers['X-Edit-Code']=code;
    opts.method='POST';
    opts.body=JSON.stringify(body);
  }
  const r=await fetch('/dashboard/'+path,opts);
  const data=await r.json();
  if(!r.ok) throw Error(data.error?.message || data.error || 'Request failed');
  return data;
}

const paths=[
 'M3 6h16m-4-4 4 4-4 4M21 18H5m4-4-4 4 4 4',
 'm12 2 10 5-10 5L2 7zM2 12l10 5 10-5M2 17l10 5 10-5',
 'M2 12h5l4-9 4 18 3-9h4',
 'M12 6v6l4 2M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0',
 'M12 3 2 21h20L12 3zm0 6v5m0 3v.5'
];
function renderMetrics(){
  const m=stats.totals;
  const items=[['Requests',num(m.requests)],['Output tokens',num(m.output)],['Avg. speed',num(m.speed),'tok/s'],
    ['First token',...time(m.first_ms).split(' ')],['Errors',num(m.errors||0),m.requests?(100*m.errors/m.requests).toFixed(1)+'%':'']];
  $('metrics').replaceChildren(...items.map(([name,value,unit],i)=>{
    const box=node('div',null,'metric'), label=node('div'), v=node('strong',value);
    label.innerHTML='<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="'+paths[i]+'"/></svg>';
    label.append(name);
    if(unit && value!=='—') v.append(node('small',' '+unit));
    box.append(label,v);
    return box;
  }));
  $('active').textContent=stats.active.length;
}
function chart(){
  if(!stats) return;
  const key=$('measure').value;
  const size=Math.round((stats.now-stats.since)/stats.step);
  const data=Array(size).fill(['errors','requests'].includes(key)?0:null);
  for(const entry of stats.history) data[Math.min(size-1,entry.bucket)]=entry[key];
  const max=Math.max(4,Math.ceil(Math.max(...data)/4)*4);
  const plot=$('plot');
  plot.replaceChildren();
  for(let i=0;i<5;i++){
    const line=node('div',null,'line');
    line.style.bottom=25*i+'%';
    line.append(node('span',short(max*i/4)));
    plot.append(line);
  }
  const fmt=size===60||range==='24h'?clock:date;
  const stamp=t=>date(t)+' '+clock(t);
  const bars=data.map((n,i)=>{
    const bar=node('div',null,'bar'), fill=node('i');
    fill.style.height=n>0?Math.max(1,100*n/max)+'%':'0';
    bar.append(fill);
    const start=stats.since+i*stats.step;
    bar.title=stamp(start)+' – '+clock(start+stats.step)+' · '+num(n);
    bar.onmouseenter=()=>{$('tooltip').textContent=bar.title;};
    bar.onmouseleave=()=>{$('tooltip').textContent='';};
    return bar;
  });
  plot.append(...bars);
  if(!stats.totals.requests || data.every(n=>n==null)) plot.append(node('div',stats.totals.requests?'No measurements for this metric':'No requests in this period','empty'));
  $('labels').replaceChildren(...[0,1,2,3,4].map(i=>node('span',i===4?'Now':fmt(stats.since+i*size*stats.step/4))));
  $('unit').textContent=({'1h':'Per minute','24h':'Per hour','7d':'Every 6 hours','30d':'Per day'})[range];
}
function renderTable(){
  if(tab>=4)return;
  const table=node('table'), rows=[stats.models,stats.recent,stats.active,stats.clients][tab];
  const titles=[['Model','Requests','Input tokens','Output tokens','Tokens/s','First token','Duration','Errors'],
    ['Model','Client','Requested','Attempts','Started','Status','Input','Output','Tokens/s','First token','Duration'],
    ['Model','Client','Requested','State','Started','Elapsed'],['Client','Requests','Errors','Input','Output','Tokens/s','First token']][tab];
  const header=node('tr');
  header.append(...titles.map(t=>node('th',t)));
  table.append(header);
  for(const r of rows){
    const tr=node('tr'), description=node('td',tab===3?r.client:(r.model || 'No model selected'));
    if(tab!==3) description.append(node('small',r.route));
    const started=date(r.started)+' '+clock(r.started);
    const cells=[[num(r.requests),num(r.input),num(r.output),num(r.speed),time(r.first_ms),time(r.duration),num(r.errors)],
      [r.client||'primary',r.requested||r.route,r.attempts??'—',started,r.status,num(r.input),num(r.output),num(r.speed),time(r.first_ms),time(r.duration)],
      [r.client,r.requested,r.queued?'Queued':r.attempts?'Running':'Selecting',started,time(stats.now-r.started)],
      [num(r.requests),num(r.errors),num(r.input),num(r.output),num(r.speed),time(r.first_ms)]][tab];
    tr.append(description,...cells.map(v=>node('td',v)));
    table.append(tr);
  }
  $('table').replaceChildren(table);
  if(!rows.length) $('table').append(node('div',tab===2?'No requests in flight':'No requests in this period','empty'));
}
function serverCard(route){
  const h=route.health||{}, caps=h.capabilities||{};
  const box=node('div',null,'server'), head=node('div',null,'row');
  const label=h.status==='ONLINE'?'Online':h.status?.toLowerCase()||'Unknown';
  const edit=node('button','Edit');
  edit.onclick=()=>editor(route);
  const test=node('button','Test');
  test.onclick=async()=>{
    test.disabled=true;
    test.textContent='Checking…';
    try {
      const result=await api('servers?id='+encodeURIComponent(route.id));
      if(result.routes.length) box.replaceWith(serverCard(result.routes[0]));
      const check=result.routes[0]?.health;
      $('alert').textContent=route.id+' · '+(check?.status || 'Route removed')+' · '+time(check?.latencyMs);
    } catch { $('alert').textContent='Connection test failed.'; }
    finally {test.disabled=false; test.textContent='Test';}
  };
  const library=node('button','Library');
  library.onclick=()=>openLibrary(route.id);
  head.append(node('h3',route.id),node('span',label,'badge '+(h.status==='ONLINE'?'good':'bad')),control('Manage',()=>openHost(route.id)),library,test,edit);
  const model=node('div',h.model||h.detail||'No model detected','model');
  box.append(head,node('div',route.baseUrl,'address'),model);
  const details=[h.context?num(h.context)+' ctx':null,caps.vision?'Vision':null,caps.reasoning?'Thinking':null,
    caps.tools?'Tools':null,time(h.latencyMs)].filter(Boolean);
  box.append(node('small',details.join(' · ')));
  if(route.automation){
    const {mode,idleMinutes}=route.automation;
    box.append(node('small','Automation · '+({off:'Loading off',empty:'Load when empty',replace:'Replace when idle'})[mode]+
      (idleMinutes?' · Unload after '+idleMinutes+' min':'')));
  }
  if(h.hardware) box.append(node('small',Object.entries(h.hardware).map(([k,v])=>k.toUpperCase()+' '+v+'%').join(' · ')));
  return box;
}
let pendingStats=false, pendingHealth=false;
async function refreshStats(){
  if(pendingStats) return;
  pendingStats=true;
  const previous=range;
  try{
    stats=await api('stats?range='+range);
    renderMetrics();chart();renderTable();
    $('live').textContent='Live';$('live').className='good';
    $('stamp').textContent='Updated '+new Date().toLocaleTimeString();
  }catch{
    $('live').textContent='Disconnected';$('live').className='bad';
  }finally{pendingStats=false;if(previous!==range) refreshStats();}
}
async function health(){
  if(pendingHealth) return;
  pendingHealth=true;
  try{
    const reply=await api('servers');
    revision=reply.revision;
    $('servers').replaceChildren(...reply.routes.map(serverCard));
    $('count').textContent=reply.routes.filter(r=>r.health?.status==='ONLINE').length+' / '+reply.routes.length;
    if(!reply.routes.length) $('servers').append(node('p','Add a route to connect a server.'));
    $('alert').textContent='';
  }catch{$('alert').textContent='Server checks failed. Retrying shortly.';}
  finally{pendingHealth=false;}
}
function refresh(){refreshStats();health();if(tab===3)loadKeys();if(tab===4)refreshBenchmarks();if(tab===8)refreshVirtual();else if(tab>=5)refreshCloud();}
$('refresh').onclick=refresh;
$('measure').onchange=chart;
$('ranges').onclick=e=>{
  if(e.target.tagName!=='BUTTON') return;
  pick($('ranges'),e.target);range=e.target.textContent;refreshStats();
};
const nav=document.querySelector('nav');
[...nav.children].forEach((btn,i)=>btn.onclick=()=>{pick(nav,btn);tab=i;$('key-panel').hidden=i!==3;$('bench-panel').hidden=i!==4;$('table').hidden=i>=4;$('cloud-panel').hidden=i<5||i===8;$('vm-panel').hidden=i!==8;if(i===8)refreshVirtual();else if(i>=5)refreshCloud();
  if(i===4)refreshBenchmarks();if(i===3)loadKeys();if(stats) renderTable();});

const form=$('form'), f=form.elements;
function editor(route){
  editing=route;
  formVersion=revision;
  action=route?'edit':'add';
  form.reset();
  $('title').textContent=route?'Edit '+route.id:'Add route';
  $('error').textContent='';
  $('warning').hidden=true;
  $('fields').hidden=false;
  for(const field of $('fields').querySelectorAll('input')) field.disabled=false;
  $('remove').hidden=!route;
  $('disable-automation').hidden=!route?.automation;
  $('submit').textContent='Save route';
  f.namedItem('id').value=route?.id||'';
  f.baseUrl.value=route?.baseUrl||'';
  f.token.placeholder=route?'Leave blank to keep current key':'Required';
  f.token.required=!route;
  f.model.value=route?.model||'auto';
  f.contextWindow.value=route?.contextWindow||131072;
  f.maxTokens.value=route?.maxTokens||32000;
  $('dialog').showModal();
}
$('close').onclick=()=>$('dialog').close();
$('dialog').onclose=()=>form.reset();
$('add').onclick=()=>editor(null);
$('remove').onclick=()=>{
  action='remove';
  $('title').textContent='Remove '+editing.id+'?';
  $('fields').hidden=$('remove').hidden=true;
  $('warning').hidden=false;
  for(const field of $('fields').querySelectorAll('input')) field.disabled=true;
  $('submit').textContent='Confirm removal';
  f.code.value=''; f.code.focus();
};
form.onsubmit=async e=>{
  e.preventDefault();
  const data=Object.fromEntries(new FormData(form));
  let baseUrl=(data.baseUrl || '').trim().replace(/\/+$/,'');
  if(!baseUrl.includes('://')) baseUrl='http://'+baseUrl;
  if(!baseUrl.endsWith('/v1')) baseUrl+='/v1';
  const route=action==='remove'?null:{id:data.id.trim(),baseUrl,token:data.token.trim(),
    model:data.model.trim(),disableAutomation:!!data.disableAutomation,contextWindow:Number(data.contextWindow),maxTokens:Number(data.maxTokens)};
  $('submit').disabled=true;
  try{
    await api('routes',{action,id:editing?.id,route,version:formVersion},data.code.trim());
    $('dialog').close();
    await health();
  }catch(err){$('error').textContent=err.message;}
  finally{$('submit').disabled=false;}
};
refresh();
setInterval(()=>{if(!document.hidden)refreshStats();},2000);
setInterval(()=>{if(!document.hidden)health();},15000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh();});

const lib=$('library'), content=$('library-content');
let libraryId, inventory, pendingChange=false, librarySequence=0;
$('library-close').onclick=()=>lib.close();
$('library-refresh').onclick=()=>openLibrary(libraryId);
function notice(message,bad=false) {
  $('library-notice').textContent=message;
  $('library-notice').className=bad?'problem':'';
}
function control(label,onclick,cls) {
  const b=node('button',label,cls);
  b.type='button';
  b.onclick=onclick;
  return b;
}
async function openLibrary(id,success='') {
  if(pendingChange) return;
  const sequence=++librarySequence;
  libraryId=id;
  $('library-title').textContent=id+' · Model library';
  $('library-info').textContent='Checking the server…';
  $('library-footer').hidden=false;
  content.replaceChildren();
  notice(success);
  if(!lib.open) lib.showModal();
  try{
    const reply=await api('library?id='+encodeURIComponent(id));
    if(sequence!==librarySequence) return;
    inventory=reply;
    renderLibrary();
  } catch(e) {
    if(sequence!==librarySequence) return;
    $('library-info').textContent='Inventory unavailable';
    notice(e.message,true);
  }
}
function renderLibrary(){
  $('library-footer').hidden=false;
  $('library-info').textContent=inventory.backend==='Strata'?
    'Strata exposes one configured model. Change the startup configuration on the server to use a different model.':
    inventory.backend+' · '+inventory.models.length+' configurations';
  content.replaceChildren();
  const cfg=inventory.automation;
  const policy=node('section',null,'automation');
  const bar=node('div',null,'row');
  bar.append(node('h3','Automation'),control('Configure',()=>operation('automation','Save automation')));
  const mode={off:'Automatic loading off',empty:'Load only when empty',replace:'Replace when idle'}[cfg.mode];
  const memory=value=>value==null?'unknown':value.toFixed(1)+' GiB';
  policy.append(bar,node('p',mode+' · '+(cfg.idleMinutes?'Unload after '+cfg.idleMinutes+' min idle':'Idle unload off')),
    node('small','Free RAM '+memory(inventory.free.ram)+' · Free VRAM '+memory(inventory.free.vram)));
  content.append(policy);
  for(const m of inventory.models){
    const row=node('section',null,'library-row');
    const title=node('div',null,'row');
    title.append(node('h3',m.model),node('span',m.state,'badge '+(m.loaded?'good':m.available?'':'bad')));
    const details=[m.variant,m.context?num(m.context)+' context':null].filter(Boolean).join(' · ');
    row.append(title,node('small',details));
    if(cfg.pinned.includes(m.ref))row.append(node('small','Pinned · protected from automatic removal','pin'));
    if(cfg.mode!=='off' && m.available){
      row.append(node('code',m.catalogId));
      if(m.blocked)row.append(node('small',m.blocked));
    }
    const actions=node('div',null,'actions');
    if(m.canLoad){
      const label=inventory.backend==='Maya' && !m.selected?'Switch':'Load';
      actions.append(control(label,()=>operation('load',label,m),'primary'));
    }
    if(m.canLoad && !m.blocked)actions.append(control('Load & benchmark',()=>{
      lib.close();
      nav.children[4].click();
      openBenchmark('run',{id:libraryId,ref:m.ref,model:[m.model,m.variant].filter(Boolean).join(' · ')});
    }));
    if(m.canUnload) actions.append(control('Unload',()=>operation('unload','Unload',m)));
    if(m.range) actions.append(control('Context',()=>operation('context','Change context',m)));
    if(m.available) actions.append(control('New preset',()=>operation('save-preset','Save preset',m)));
    if(actions.children.length) row.append(actions);
    content.append(row);
  }
  const presets=Object.entries(inventory.presets);
  if(presets.length) content.append(node('h3','Saved presets','subhead'));
  for(const [name,p] of presets){
    const m=inventory.models.find(m=>m.ref===p.ref);
    const row=node('section',null,'library-row');
    const buttons=node('div',null,'actions');
    if(m?.available) buttons.append(control('Edit preset',()=>operation('save-preset','Save preset',m,name)));
    buttons.append(control('Remove',()=>operation('delete-preset','Remove preset',m,name)));
    row.append(node('h3',libraryId+'/@'+name),node('small',[p.model,p.variant,
      !m?.available?'Unavailable':p.auto?'On demand':'Loaded only'].filter(Boolean).join(' · ')),buttons);
    content.append(row);
  }
  if(inventory.job) notice('A model operation is in progress. Refresh in a moment.');
}
function operation(action,label,m,name){
  const preset=inventory.presets[name];
  const panel=node('form');
  panel.autocomplete='off';
  $('library-footer').hidden=true;
  notice('');
  panel.append(node('h3',label+' · '+[m?.model||preset?.model,m?.variant||preset?.variant].filter(Boolean).join(' · ')));
  function field(title,key,type,value,attrs={}){
    const label=node('label',title);
    const input=node('input');
    Object.assign(input,{type,name:key,value:value??''},attrs);
    label.append(input);
    panel.append(label);
    return input;
  }
  if(action==='automation'){
    const cfg=inventory.automation;
    panel.firstChild.textContent='Automation · '+libraryId;
    const label=node('label','When a catalog model is requested');
    const select=node('select');
    select.name='mode';
    for(const [key,text] of [['off','Off · keep the current model'],['empty','Load only when empty'],['replace','Allow replacement when idle']])
      select.append(new Option(text,key));
    select.value=cfg.mode;
    label.append(select);
    panel.append(label,node('small','Enabling catalog access lets clients with matching grants request installed models. Replacement can restart the server. These limits also apply to automatic presets.'));
    field('Unload after idle minutes','idleMinutes','number',cfg.idleMinutes,{required:true,min:0,max:525600});
    panel.append(node('small','0 disables idle unloading. This timer operates independently of loading.'));
    const fields=node('div',null,'sampling');
    for(const [key,title] of [['minRamGiB','Min free RAM (GiB)'],['minVramGiB','Min free VRAM (GiB)']]){
      fields.append(field(title,key,'number',cfg[key],{required:true,min:0,step:'any'}).parentElement);
    }
    panel.append(fields,node('small','0 ignores this limit. If a required reading is missing, automatic loading stops.'),
      node('h3','Keep loaded','subhead'),node('small','Pinned models cannot be replaced or unloaded automatically.'));
    for(const model of inventory.models.filter(m=>m.available)){
      const pin=field([model.model,model.variant].filter(Boolean).join(' · '),'pinned','checkbox',model.ref,
        {checked:cfg.pinned.includes(model.ref)});
      pin.parentElement.className='check';
    }
  } else if(action==='context'){
    panel.append(node('p','Maya saves the new context and reloads the active engine. A larger context uses more memory.'));
    field('Context tokens ('+num(m.range.min)+' – '+num(m.range.max)+')','context','number',m.context,{required:true,...m.range});
  } else if(action==='save-preset'){
    panel.append(node('p','Use this preset as a separate model in Pi. Blank sampling fields keep the server defaults.'));
    field('Preset name','preset','text',name,{required:true,readOnly:!!name,placeholder:'coding',pattern:'[a-z0-9][a-z0-9_\\-]{0,47}'});
    const max=Math.min(inventory.limit,m.context||inventory.limit);
    field('Maximum output tokens','maxTokens','number',preset?.maxTokens??max,{required:true,min:1,max});
    const fields=node('div',null,'sampling');
    for (const [k,title,limit] of [['temperature','Temperature',2],['top_p','Top P',1],['top_k','Top K',1000],['min_p','Min P',1]]){
      const el=field(title,k,'number',preset?.params[k],{min:0,max:limit,step:k==='top_k'?1:'any'});
      fields.append(el.parentElement);
    }
    panel.append(fields);
    const check=field('Load on demand','auto','checkbox','yes',{checked:preset?.auto??false});
    check.parentElement.className='check';
    panel.append(node('small','When enabled, a primary-key request can replace the active model on this server. Loading can take several minutes.'));
  } else if(action==='delete-preset'){
    panel.append(node('p','Remove '+libraryId+'/@'+name+' from the router? The server files will stay in place.'));
  } else {
    panel.append(node('p',action==='unload'?
      'This releases memory and interrupts availability for all users. Some backends reload on the next request.':
      'This can replace the running model. All clients on this server may have to wait several minutes.'));
  }
  field('Edit code','code','password','',{required:true,autocomplete:'off'});
  panel.append(node('small','Run ~/router/routes unlock in Terminal.'));
  const actions=node('div',null,'row actions');
  const submit=node('button','Confirm '+label.toLowerCase(),'primary');
  submit.type='submit';
  actions.append(control('Cancel',()=>{notice('');renderLibrary();}),submit);
  panel.append(actions);
  content.replaceChildren(panel);
  panel.onsubmit=async e=>{
    e.preventDefault();
    if(pendingChange) return;
    const data=Object.fromEntries(new FormData(panel));
    if(!name && data.preset && Object.hasOwn(inventory.presets,data.preset)) return notice('That preset exists. Use Edit preset.',true);
    const params={};
    for (const k of ['temperature','top_p','top_k','min_p']) if(data[k]) params[k]=Number(data[k]);
    const body={action,id:libraryId,ref:m?.ref,name:name||data.preset,stamp:inventory.stamp,
      version:inventory.revision,context:Number(data.context),params,auto:data.auto==='yes',maxTokens:Number(data.maxTokens)};
    if(action==='automation')body.automation={mode:data.mode,idleMinutes:Number(data.idleMinutes),
      minRamGiB:Number(data.minRamGiB),minVramGiB:Number(data.minVramGiB),pinned:new FormData(panel).getAll('pinned')};
    pendingChange=true;
    lib.querySelectorAll('button,input,select').forEach(el=>el.disabled=true);
    notice(action.includes('preset')||action==='automation'?'Saving…':'Waiting for the server to confirm the change. This can take several minutes.');
    try{
      await api('library',body,data.code.trim());
      pendingChange=false;
      await openLibrary(libraryId,'Change confirmed. Open /model in Pi to refresh.');
      health();
    }catch(error){notice(error.message,true);}
    finally{
      pendingChange=false;
      lib.querySelectorAll('button,input,select').forEach(el=>el.disabled=false);
    }
  };
}
lib.addEventListener('cancel',e=>{if(pendingChange)e.preventDefault();});

const keyDialog=$('key-dialog'), keyForm=$('key-form'), keyFields=keyForm.elements;
const keyLabels={add:'Generate key',edit:'Save changes',rotate:'Rotate key',revoke:'Revoke key'};
let keyData,keySequence=0,keyPending=false;
async function loadKeys(message=''){
  const sequence=++keySequence;
  $('new-key').disabled=true;
  $('key-status').textContent='Loading keys…';
  $('key-list').replaceChildren();
  try{
    const data=await api('keys');
    if(sequence!==keySequence)return;
    keyData=data;
    $('new-key').disabled=!data.routes.length;
    for(const client of data.clients){
      const row=node('div',null,'key-row'), info=node('div'), actions=node('div',null,'actions');
      const scopes=client.grants.map(g=>g.id+(g.model?'/'+g.model:'')+(g.stale?' (route changed)':''));
      info.append(node('h3',client.name),node('small',scopes.join(', ')+' · '+
        (client.rpm?num(client.rpm)+' req/min':'Unlimited')));
      for(const action of ['edit','rotate','revoke']){
        actions.append(control({edit:'Configure',rotate:'Rotate',revoke:'Revoke'}[action],
          ()=>openKey(action,client),action==='revoke'?'danger':''));
      }
      row.append(info,actions);
      $('key-list').append(row);
    }
    $('key-status').textContent=message || (!data.routes.length?'Add a route to generate keys.':
      data.clients.length?'':'No client keys yet.');
  }catch(e){if(sequence===keySequence)$('key-status').textContent=e.message;}
}
function addGrant(routes,grant={}){
  const row=node('div',null,'grant-row'), select=node('select'), model=node('input');
  select.setAttribute('aria-label','Allowed route');
  select.required=true;
  select.append(new Option('Select route',''));
  for(const route of routes)select.append(new Option(route.id,route.id));
  select.value=grant.stale?'':grant.id || '';
  model.value=grant.model || '';
  model.setAttribute('aria-label','Exact model ID');
  function hint(){model.placeholder=routes.find(r=>r.id===select.value)?.model || 'All models';}
  select.onchange=hint;
  hint();
  const remove=control('✕',()=>row.remove());
  remove.setAttribute('aria-label','Remove route access');
  row.append(select,model,remove);
  $('key-grants').append(row);
}
function openKey(action,client){
  const {routes,version}=keyData;
  const settings=action==='add'||action==='edit';
  keyForm.reset();
  keyForm.hidden=false;
  $('key-result').hidden=true;
  $('key-error').textContent='';
  $('key-title').textContent=action==='add'?'Generate client key':
    (action==='edit'?'Configure':action==='rotate'?'Rotate':'Revoke')+' · '+client.name;
  $('key-settings').hidden=!settings;
  keyFields.client.value=client?.name || '';
  keyFields.client.readOnly=action!=='add';
  keyFields.rpm.value=client?.rpm || 0;
  $('key-grants').replaceChildren();
  if(settings)for(const grant of client?.grants || [{}])addGrant(routes,grant);
  $('add-grant').onclick=()=>addGrant(routes);
  $('key-warning').textContent=action==='revoke'?'This immediately blocks new requests with this key.':
    action==='rotate'?'The old key will stop working immediately. Update the client with the new key.':
    client?.grants.some(g=>g.stale)?'A route changed. Select its replacement or remove that grant.':'';
  $('key-command').textContent=['localhost','127.0.0.1','[::1]'].includes(location.hostname)
    ?'~/router/routes unlock':"~/router/routes unlock on the router host";
  $('key-submit').textContent=keyLabels[action];
  $('key-submit').className=action==='revoke'?'danger':'primary';
  keyForm.onsubmit=async e=>{
    e.preventDefault();
    if(keyPending)return;
    const body={action,version,name:keyFields.client.value.trim()};
    if(settings){
      body.rpm=keyFields.rpm.valueAsNumber;
      body.grants=[...$('key-grants').children].map(row=>({
        id:row.querySelector('select').value,model:row.querySelector('input').value.trim()||undefined
      }));
      if(!body.grants.length){$('key-error').textContent='Select at least one route.';return;}
    }
    keyPending=true;
    $('key-submit').disabled=$('key-close').disabled=true;
    try{
      const result=await api('keys',body,keyFields.code.value.trim());
      keyFields.code.value='';
      loadKeys(body.name+' · '+({add:'Key generated',rotate:'Key rotated',edit:'Access updated',revoke:'Key revoked'})[action]);
      if(result.key){
        keyForm.hidden=true;
        $('key-title').textContent='New key · '+body.name;
        $('key-value').value=result.key;
        $('copy-status').textContent='';
        $('key-result').hidden=false;
        $('key-value').select();
      }else keyDialog.close();
    }catch(error){$('key-error').textContent=error.message;}
    finally{keyPending=false;$('key-submit').disabled=$('key-close').disabled=false;}
  };
  keyDialog.showModal();
  (action==='add'?keyFields.client:keyFields.code).focus();
}
$('new-key').onclick=()=>openKey('add');
$('key-close').onclick=$('key-done').onclick=()=>keyDialog.close();
keyDialog.oncancel=e=>{if(keyPending)e.preventDefault();};
keyDialog.onclose=()=>{$('key-value').value='';keyForm.reset();keyForm.onsubmit=null;};
$('copy-key').onclick=async()=>{
  const input=$('key-value');
  input.select();
  try{
    if(navigator.clipboard)await navigator.clipboard.writeText(input.value);
    else if(!document.execCommand('copy'))throw Error();
    $('copy-status').textContent='Key copied.';
  }catch{$('copy-status').textContent='Use your device’s Copy command on the selected key.';}
};
