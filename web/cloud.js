const cloudDialog=$('cloud-dialog'), cloudForm=$('cloud-form'), cloudFields=$('cloud-fields');
let cloudData,cloudSeq=0;
const usd=n=>n==null?'—':'$'+Number(n).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:8});
const limitLabel=n=>n==null?'Unlimited':usd(n);
const names={openai:'OpenAI',anthropic:'Anthropic',google:'Google Gemini',groq:'Groq',openrouter:'OpenRouter',deepseek:'DeepSeek',custom:'Custom OpenAI-compatible'};
const modes={off:'Local only',direct:'Explicit cloud models only','local-first':'Local first','quality-first':'Quality first',cheapest:'Cheapest','cloud-only':'Cloud only',free:'Free cloud only','free-first':'Free cloud first, then local','local-then-free':'Local first, then free cloud'};
const modelIDs=()=>cloudData.providers.flatMap(p=>p.models.map(m=>p.id+'/'+m.model));

async function refreshCloud(message=''){
  const seq=++cloudSeq;
  const content=$('cloud-content'),controls=$('cloud-controls');
  $('cloud-title').textContent=['Cloud providers','Estimated spend','Cloud access'][tab-5];
  controls.replaceChildren();
  content.replaceChildren();
  $('cloud-status').textContent='Loading…';
  try{
    const reply=await api('cloud');
    if(seq!==cloudSeq || tab<5)return;
    cloudData=reply;
    $('cloud-status').textContent=(message?message+' · ':'')+(reply.enabled?'Cloud enabled':'Cloud disabled')+
      ' · Today '+usd(reply.costs.today)+' / '+limitLabel(reply.daily)+' · Month '+usd(reply.costs.month)+' / '+limitLabel(reply.monthly);
    controls.append(control('Cloud settings',()=>cloudEditor('global')));
    if(tab===5){
      controls.append(control('Add provider',()=>cloudEditor('provider'),'primary'));
      const changes=reply.providers.flatMap(p=>p.models).filter(m=>m.health.changed).length;
      if(changes)content.append(node('p',changes+' model price change'+(changes===1?'':'s')+' to review below.','cloud-warning'));
      if(!reply.providers.length)content.append(node('p','Add a connection, publish selected chat models, then grant access under Policies.'));
      for(const p of reply.providers){
        const section=node('section',null,'cloud-block');
        const actions=node('div',null,'actions');
        actions.append(control('Discover models',()=>cloudEditor('discover',p),'primary'),
          control('Add model',()=>cloudEditor('model',p)),control('Edit provider',()=>cloudEditor('provider',p)),
          control('Remove provider',()=>cloudEditor('remove',p),'danger'));
        const checked=p.checked?'Catalog checked '+new Date(p.checked).toLocaleString():'Catalog not checked';
        section.append(node('h3',p.id+' · '+names[p.kind]+' · '+(p.enabled?'Enabled':'Disabled')),
          node('small',p.baseUrl),node('p',checked+(p.error?' · '+p.error:''),p.error?'cloud-warning':''),actions);
        for(const m of p.models){
          const line=node('div',null,'row cloud-line'),info=node('div');
          const h=m.health,rate=h.effective;
          const state=h.blocked||(h.verifiedFree?'Verified free':p.error?'Catalog unavailable':p.checked?'Listed':'Unchecked');
          info.append(node('h3',p.id+'/'+m.model),node('small',num(m.contextWindow)+' ctx · '+num(m.maxTokens)+' output · '+
            usd(rate.input)+' in / '+usd(rate.output)+' out per 1M tokens'),
            node('p',state+(h.until?' until '+new Date(h.until).toLocaleTimeString():'')+
              (h.last?' · Last request HTTP '+h.last+' at '+new Date(h.at).toLocaleString():''),
              h.blocked?'cloud-warning':h.verifiedFree?'cloud-free':''));
          if(h.changed)info.append(node('p','Price change · Saved '+usd(m.input)+' / '+usd(m.output)+
            ' → Catalog '+usd(h.changed.input)+' / '+usd(h.changed.output)+' per 1M tokens','cloud-warning'));
          const buttons=node('div',null,'actions');
          buttons.append(control('Configure',()=>cloudEditor('model',p,m)),control('Unpublish',()=>cloudEditor('unpublish',p,m)));
          if(h.changed)buttons.append(control('Review prices',()=>cloudEditor('model',p,{...m,...h.changed})));
          line.append(info,buttons);
          section.append(line);
        }
        content.append(section);
      }
    }else if(tab===7){
      content.append(node('p','Every key starts local only. Automatic access also enables explicit cloud requests. Use different keys for apps with different privacy needs.'));
      for(const name of reply.users){
        const grant=reply.grants.find(g=>g.name===name)??{name,mode:'off',models:[]};
        const row=node('div',null,'row cloud-line'),info=node('div');
        const used=reply.costs.clients.find(c=>c.client===name)?.usd??0;
        info.append(node('h3',name+' · '+modes[grant.mode]),node('small',grant.models.join(', ')||'No cloud models'),
          node('p','Daily limit '+limitLabel(grant.daily)+' · Month '+usd(used)+' / '+limitLabel(grant.monthly)));
        row.append(info,control('Configure',()=>cloudEditor('grant',null,grant)));
        content.append(row);
      }
    }else renderCosts(content,reply.costs);
  }catch(e){$('cloud-status').textContent=e.message;}
}
function renderCosts(content,costs){
  content.append(node('p','USD · UTC periods · Configured token rates only. Reserved and unconfirmed requests count toward limits.'));
  if(cloudData.reference)content.append(node('h3','Local savings this month · '+usd(costs.savings)+' vs '+cloudData.reference));
  const graph=node('div',null,'cost-chart');
  const max=Math.max(...costs.days.map(r=>r.usd),0.000001);
  for(let i=29;i>=0;i--){
    const day=new Date(Date.now()-86400000*i).toISOString().slice(0,10);
    const value=costs.days.find(r=>r.day===day)?.usd??0;
    const bar=node('div');
    bar.style.height=Math.max(2,value/max*100)+'%';
    bar.title=day+' · '+usd(value);
    graph.append(bar);
  }
  content.append(node('h3','Daily spend · 30 days'),graph);
  const groups=[['Models',costs.models],['Clients',costs.clients]];
  for(const [name,rows] of groups){
    const id='cost-'+name,el=node('div',null,'bench-scroll');
    el.id=id;
    content.append(node('h3',name+' · this month'),el);
    benchTable(id,[name,'Requests','Input tokens','Output tokens','USD'],
      rows.map(r=>[r.client??r.provider+'/'+r.model,num(r.requests),num(r.input),num(r.output),usd(r.usd)]),'No cloud usage this month.');
  }
  const lines=node('div',null,'bench-scroll');
  lines.id='cost-recent';
  content.append(node('h3','Recent charges'),lines);
  benchTable(lines.id,['Model','Client','When','Input','Output','State','USD'],costs.recent.map(r=>[
    r.provider+'/'+r.model,r.client,date(r.started)+' '+clock(r.started),num(r.input),num(r.output),r.state,usd(r.usd)]),'No cloud requests.');
}
const picker=$('cloud-picker');
function discoverPicker(p,models){
  const search=node('input'),sort=node('select'),count=node('small'),list=node('div',null,'model-results');
  search.type='search';
  search.placeholder='Filter by name or ID, e.g. qwen 35b';
  search.setAttribute('aria-label','Filter models');
  sort.setAttribute('aria-label','Sort models');
  for(const [key,label] of [['name','Name A–Z'],['input','Lowest input price'],['output','Lowest output price'],['context','Largest context']])
    sort.append(new Option(label,key));
  const controls=node('div',null,'model-controls');
  controls.append(search,sort);
  count.setAttribute('role','status');
  const free=node('input'),label=node('label','Free only','check');
  free.type='checkbox';
  label.append(free);
  picker.replaceChildren(controls,label,count,list);
  const published=new Map(p.models.map(m=>[m.model,m]));
  const rows=models.map(m=>{
    const saved=published.get(m.id);
    const button=control('',()=>cloudEditor('model',p,saved??m,show),'model-choice');
    const info=node('span'),rates=node('span',null,'model-rates');
    info.append(node('b',m.name||m.id));
    if(m.name&&m.name!==m.id)info.append(node('small',m.id));
    const details=[m.size&&m.size+' params'+(m.inferredSize?' (from name)':''),
      m.context&&num(m.context)+' ctx',m.maxTokens&&num(m.maxTokens)+' max output',
      m.tools&&'Tools',m.vision&&'Vision',m.reasoning&&'Reasoning'];
    if(m.input===0&&m.output===0)details.unshift(m.extraFees?'Extra fees':'Free');
    if(saved)details.unshift('Published');
    info.append(node('small',details.filter(Boolean).join(' · ')));
    rates.append(node('span',usd(m.input)+' in'),node('span',usd(m.output)+' out'));
    button.append(info,rates);
    return {m,button,text:(m.id+' '+(m.name||'')).toLowerCase()};
  });
  function render(){
    const terms=search.value.toLowerCase().trim().split(/\s+/);
    const matches=rows.filter(row=>(!free.checked||row.m.input===0&&row.m.output===0&&!row.m.extraFees)&&terms.every(term=>row.text.includes(term)));
    const key=sort.value;
    matches.sort(({m:a},{m:b})=>{
      const delta=key==='name'?0:key==='context'?(b.context??0)-(a.context??0):(a[key]??Infinity)-(b[key]??Infinity);
      return delta||(a.name||a.id).localeCompare(b.name||b.id,undefined,{numeric:true});
    });
    count.textContent=matches.length+' of '+rows.length+' models · USD per 1M tokens · — unavailable';
    list.replaceChildren(...matches.map(row=>row.button));
    if(!matches.length)list.append(node('p','No matches. Try a shorter name or clear the search.'));
    list.scrollTop=0;
  }
  function show(){
    cloudForm.hidden=true;
    picker.hidden=false;
    $('cloud-heading').textContent='Discover models · '+p.id;
    cloudDialog.scrollTop=0;
    search.focus();
  }
  search.oninput=sort.onchange=free.onchange=render;
  search.onkeydown=e=>{
    if(e.isComposing)return;
    if(e.key==='ArrowDown'||e.key==='Enter'){
      e.preventDefault();
      const first=list.querySelector('button');
      if(e.key==='Enter')first?.click();else first?.focus();
    }
  };
  list.onkeydown=e=>{
    if(!['ArrowDown','ArrowUp'].includes(e.key))return;
    e.preventDefault();
    if(e.key==='ArrowDown')e.target.nextElementSibling?.focus();
    else (e.target.previousElementSibling??search).focus();
  };
  render();
  show();
}
function cloudEditor(action,p,item={},back){
  picker.hidden=true;
  cloudForm.hidden=false;
  cloudDialog.scrollTop=0;
  const version=cloudData.version;
  cloudForm.reset();
  cloudFields.replaceChildren();
  $('cloud-error').textContent='';
  const heading={global:'Cloud settings',grant:'Access · '+item.name,provider:p?'Edit provider':'Add provider',
    discover:'Discover models',model:'Publish chat model',remove:'Remove provider',unpublish:'Unpublish model'};
  $('cloud-heading').textContent=heading[action];
  $('cloud-submit').textContent={remove:'Confirm removal',unpublish:'Unpublish',discover:'Fetch model list',model:'Save model'}[action]||'Save';
  const note=text=>cloudFields.append(node('p',text));
  function field(label,name,type,value,attrs={},parent=cloudFields){
    const wrap=node('label',label,type==='checkbox'?'check':'');
    const el=node(type==='select'?'select':'input');
    if(type!=='select')el.type=type;
    el.name=name;
    if(type==='select')for(const [v,title] of Object.entries(attrs))el.append(new Option(title,v));
    else Object.assign(el,attrs);
    if(type==='checkbox')el.checked=!!value;
    else el.value=value??'';
    wrap.append(el);
    parent.append(wrap);
    return el;
  }
  const grid=()=>{const el=node('div',null,'sampling');cloudFields.append(el);return el;};
  const budgets=data=>{
    const row=grid();
    for(const k of ['daily','monthly'])field(k==='daily'?'Daily USD':'Monthly USD',k,'number',data[k],{min:0,step:'any'},row);
    note('Blank means unlimited. Zero blocks paid requests. Each request reserves the full input context and requested output before sending.');
  };
  if(action==='global'){
    field('Enable cloud inference','enabled','checkbox',cloudData.enabled);
    field('Retry automatic routes after cloud rejection','retryCloud','checkbox',cloudData.retryCloud);
    note('Try the next eligible model after HTTP 404, HTTP 429 or a connection failure before sending. Explicit choices stay pinned.');
    budgets(cloudData);
    field('Local savings reference','reference','select',cloudData.reference,
      Object.fromEntries([['','None'],...modelIDs().map(id=>[id,id])]));
    note('Client permissions are managed under Policies. Turning off inference keeps saved credentials and grants.');
  }else if(action==='provider'){
    const kind=field('Provider','kind','select',p?.kind??'openai',names);
    const id=field('Provider ID','id','text',p?.id??'openai',{required:true,readOnly:!!p});
    const base=field('API base URL','baseUrl','url',p?.baseUrl??cloudData.endpoints.openai,{required:true});
    kind.disabled=!!p;
    base.readOnly=!!p || kind.value!=='custom';
    kind.onchange=()=>{base.readOnly=kind.value!=='custom';id.value=kind.value;base.value=cloudData.endpoints[kind.value];};
    field('API key','token','password','',{required:!p,autocomplete:'new-password',placeholder:p?'Leave blank to keep current key':''});
    field('Enable this provider','enabled','checkbox',p?.enabled);
    note('Keys stay on the router. Use a trusted network or SSH tunnel because this dashboard uses HTTP.');
  }else if(action==='discover'){
    note('Fetch the model list from '+p.baseUrl+' using its saved credentials. This sends no prompts. Only models you publish appear in Pi.');
  }else if(action==='model'){
    if(back)cloudFields.append(control('← Back to results',back));
    if(item.health?.changed)note('Check the new catalog rates before saving. Saving positive rates authorizes paid routing for keys with access to this model.');
    if(item.model)$('cloud-heading').textContent='Configure published model';
    field('Upstream model ID','model','text',item.model??item.id,{required:true,readOnly:!!item.model});
    const limits=grid(),prices=grid();
    field('Context tokens','contextWindow','number',item.contextWindow??item.context,{min:1,required:true},limits);
    field('Max output tokens','maxTokens','number',item.maxTokens,{min:1,required:true},limits);
    for(const k of ['input','output'])field((k==='input'?'Input':'Output')+' USD / 1M',k,'number',item[k],{min:0,step:'any',required:true},prices);
    note('Free models require both rates set to 0 and verified by the catalog. Paid rates update from the catalog when available.');
    field('Quality preference (0–100)','quality','number',item.quality??50,{min:0,max:100,required:true});
    for(const k of ['tools','vision','reasoning'])field('Supports '+k,k,'checkbox',item[k]);
    note('Verify rates, limits and Chat Completions support with your provider. Quality preference is used by quality-first.');
  }else if(action==='grant'){
    field('Policy for auto','mode','select',item.mode,modes);
    note('Free routes use only verified zero-price cloud models and never fall back to paid models. Choose a published free model below to make these aliases available.');
    note('Permitted cloud models');
    for(const provider of cloudData.providers)for(const model of provider.models){
      const id=provider.id+'/'+model.model;
      const el=field(id+(model.health.verifiedFree?' · Verified free':''),'models','checkbox',item.models.includes(id));
      el.value=id;
    }
    if(!modelIDs().length)note('Publish a provider model first.');
    budgets(item);
    field('Allow automatic cloud routing and cloud aliases','confirm','checkbox',false);
    note('Cloud requests can include conversation history, code and tool output. Explicit-only access does not require automatic routing.');
  }else note('Remove '+p.id+(item.model?'/'+item.model:'')+' and its client permissions? Cost history is retained.');
  cloudForm.onsubmit=async e=>{
    e.preventDefault();
    const data=new FormData(cloudForm),v=k=>data.get(k),number=k=>v(k)===''?null:Number(v(k));
    const body={action,version,id:p?.id};
    if(action==='global'||action==='grant')Object.assign(body,{daily:number('daily'),monthly:number('monthly')});
    if(action==='global')Object.assign(body,{enabled:data.has('enabled'),reference:v('reference'),retryCloud:data.has('retryCloud')});
    if(action==='grant')Object.assign(body,{name:item.name,mode:v('mode'),models:data.getAll('models'),confirm:data.has('confirm')});
    if(action==='provider')Object.assign(body,{id:v('id'),kind:p?.kind??v('kind'),baseUrl:v('baseUrl'),token:v('token').trim(),enabled:data.has('enabled')});
    if(action==='model')Object.assign(body,{model:v('model'),contextWindow:number('contextWindow'),maxTokens:number('maxTokens'),
      quality:number('quality'),input:number('input'),output:number('output'),tools:data.has('tools'),vision:data.has('vision'),reasoning:data.has('reasoning')});
    if(action==='unpublish')body.model=item.model;
    $('cloud-submit').disabled=true;
    try{
      const result=await api('cloud',body,v('code').trim());
      if(action==='discover'){
        if(!result.models.length)throw Error('No models returned.');
        if(cloudDialog.open)discoverPicker(p,result.models);
        refreshCloud('Catalog refreshed');
        return;
      }
      cloudDialog.close();
      await refreshCloud('Changes saved');
    }catch(error){$('cloud-error').textContent=error.message;}
    finally{$('cloud-submit').disabled=false;}
  };
  if(!cloudDialog.open)cloudDialog.showModal();
  if(back)cloudFields.querySelector("button").focus();
}
$('cloud-close').onclick=()=>cloudDialog.close();
cloudDialog.onclose=()=>{picker.replaceChildren();cloudForm.reset();cloudFields.replaceChildren();cloudForm.onsubmit=null;};
setInterval(()=>{if(!document.hidden && (tab===6||tab===5) && !cloudDialog.open)refreshCloud();},15000);
