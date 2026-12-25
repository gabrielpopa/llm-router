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
  const opts={headers,signal:AbortSignal.timeout(path==='library'?510000:12000)};
  if(body){
    headers['Content-Type']='application/json';
    headers['X-Edit-Code']=code;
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
  head.append(node('h3',route.id),node('span',label,'badge '+(h.status==='ONLINE'?'good':'bad')),library,test,edit);
  const model=node('div',h.model||h.detail||'No model detected','model');
  box.append(head,node('div',route.baseUrl,'address'),model);
  const details=[h.context?num(h.context)+' ctx':null,caps.vision?'Vision':null,caps.reasoning?'Thinking':null,
    caps.tools?'Tools':null,time(h.latencyMs)].filter(Boolean);
  box.append(node('small',details.join(' · ')));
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
function refresh(){refreshStats();health();}
$('refresh').onclick=refresh;
$('measure').onchange=chart;
$('ranges').onclick=e=>{
  if(e.target.tagName!=='BUTTON') return;
  pick($('ranges'),e.target);range=e.target.textContent;refreshStats();
};
const nav=document.querySelector('nav');
[...nav.children].forEach((btn,i)=>btn.onclick=()=>{pick(nav,btn);tab=i;if(stats) renderTable();});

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
    model:data.model.trim(),contextWindow:Number(data.contextWindow),maxTokens:Number(data.maxTokens)};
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
  for(const m of inventory.models){
    const row=node('section',null,'library-row');
    const title=node('div',null,'row');
    title.append(node('h3',m.model),node('span',m.state,'badge '+(m.loaded?'good':m.available?'':'bad')));
    const details=[m.variant,m.context?num(m.context)+' context':null].filter(Boolean).join(' · ');
    row.append(title,node('small',details));
    const actions=node('div',null,'actions');
    if(m.canLoad){
      const label=inventory.backend==='Maya' && !m.selected?'Switch':'Load';
      actions.append(control(label,()=>operation('load',label,m),'primary'));
    }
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
  if(action==='context'){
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
    pendingChange=true;
    lib.querySelectorAll('button,input').forEach(el=>el.disabled=true);
    notice(action.includes('preset')?'Saving…':'Waiting for the server to confirm the change. This can take several minutes.');
    try{
      await api('library',body,data.code.trim());
      pendingChange=false;
      await openLibrary(libraryId,'Change confirmed. Open /model in Pi to refresh.');
      health();
    }catch(error){notice(error.message,true);}
    finally{
      pendingChange=false;
      lib.querySelectorAll('button,input').forEach(el=>el.disabled=false);
    }
  };
}
lib.addEventListener('cancel',e=>{if(pendingChange)e.preventDefault();});
