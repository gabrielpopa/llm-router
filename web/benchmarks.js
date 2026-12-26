let benchData,benchSequence=0;
const benchDialog=$('bench-dialog'),benchForm=$('bench-form');
function benchTable(id,headers,rows,empty){
  const table=node('table'),title=node('tr');
  for(const name of headers)title.append(node('th',name));
  table.append(title);
  for(const row of rows){
    const tr=node('tr');
    for(const value of row){
      const td=node('td');
      td.append(value??'—');
      tr.append(td);
    }
    table.append(tr);
  }
  $(id).replaceChildren(rows.length?table:node('p',empty));
}
function trend(points){
  if(points.length<2)return '—';
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg'),line=document.createElementNS(ns,'polyline');
  svg.setAttribute('viewBox','0 0 96 24');
  svg.setAttribute('width','96');
  svg.setAttribute('height','24');
  const max=Math.max(...points);
  line.setAttribute('points',points.map((y,i)=>[i*94/(points.length-1)+1,23-21*y/max].join(',')).join(' '));
  line.setAttribute('fill','none');
  line.setAttribute('stroke','currentColor');
  line.setAttribute('stroke-width','2');
  svg.append(line);
  return svg;
}
async function refreshBenchmarks(){
  const sequence=++benchSequence;
  try{
    const reply=await api('benchmarks');
    if(sequence!==benchSequence)return;
    benchData=reply;
    const {running,next,metrics,history,decisions}=reply;
    $('bench-run').textContent=running?'Stop benchmark':'Run benchmark';
    $('bench-state').textContent=running?running.route+' · '+running.step:
      (next?'Next scheduled run '+new Date(next).toLocaleString():'Schedule off')+
      ' · Last 24 hours of traffic and 30 days of benchmarks. Trend shows generation speed.';
    const number=x=>x==null?'—':num(Math.round(x*10)/10);
    const pct=x=>x==null?'—':Math.round(x*100)+'%';
    const when=x=>date(x)+' '+clock(x);
    const title=r=>{
      const div=node('div',r.model??'No model');
      div.append(node('small',[r.route,r.variant].filter(Boolean).join(' · ')));
      return div;
    };
    benchTable('bench-comparison',['Model','Tokens/s','Speed trend','First token','Errors','Coding','Reasoning','Tools','RAM GiB','VRAM GiB'],
      metrics.map(r=>[title(r),number(r.speed),trend(history.filter(h=>h.status==='complete' && h.route===r.route && h.model===r.model && h.speed>0)
        .slice(0,20).reverse().map(h=>h.speed)),time(r.first_ms),r.samples?pct(r.errors/r.samples):'—',
        pct(r.coding),pct(r.reasoning),pct(r.tools),number(r.ram),number(r.vram)]),
      'Send a request or benchmark a loaded model to compare performance.');
    benchTable('bench-decisions',['Selected model','When','Decision factors'],
      decisions.map(r=>[title(r),when(r.started),r.reason]),'Select a virtual model in Pi to see its routing decision.');
    benchTable('bench-history',['Model','When','Run','Status','Tokens/s','Prompt t/s','First token','Load time','Coding','Reasoning','Tools'],
      history.map(r=>[title(r),when(r.started),r.source,r.status,number(r.speed),number(r.prefill),time(r.first_ms),
        time(r.load_ms),pct(r.coding),pct(r.reasoning),pct(r.tools)]),'No benchmarks run yet.');
  }catch(e){$('bench-state').textContent=e.message;}
}
function openBenchmark(action,selection){
  if(!benchData && !selection)return;
  const panel=$('bench-fields');
  panel.replaceChildren();
  benchForm.reset();
  $('bench-error').textContent='';
  $('bench-title').textContent={save:'Benchmark settings',run:'Run benchmark',stop:'Stop benchmark'}[action];
  $('bench-submit').textContent={save:'Save settings',run:'Start benchmark',stop:'Stop benchmark'}[action];
  function field(text,name,type,value,parent=panel){
    const label=node('label',text,type==='checkbox'?'check':'');
    const input=node('input');
    Object.assign(input,{type,name,value});
    label.append(input);
    parent.append(label);
    return input;
  }
  if(action==='save'){
    const {config,routes}=benchData;
    const hours=field('Run every (hours)','hours','number',config.hours);
    Object.assign(hours,{min:0,max:720,required:true});
    panel.append(node('small','0 disables scheduling. Only idle, loaded models are tested.'));
    for(const id of routes)field(id,'scheduled','checkbox',id).checked=config.scheduled.includes(id);
    panel.append(node('h3','Auto routing weights','subhead'));
    const grid=node('div',null,'sampling');
    panel.append(grid);
    for(const [k,v] of Object.entries(config.weights)){
      const el=field(k[0].toUpperCase()+k.slice(1),k,'number',v,grid);
      Object.assign(el,{min:0,max:100,required:true});
    }
    field('Exclude from virtual routing','exclude','text',config.exclude.join(', ')).placeholder='route/model, route/other-model';
    panel.append(node('small','Comma-separated route/model IDs. Direct requests still work.'));
    field('Let auto switch models when faster','cold','checkbox','yes').checked=config.cold;
    panel.append(node('small','Requires a timed load benchmark and permission in Library → Automation. Can restart a server.'));
  }else if(action==='run'){
    if(selection)panel.append(node('p','Load '+selection.model+' on '+selection.id+' before testing. This may replace the active model and will leave the new model loaded.'));
    else{
      const select=node('select'),label=node('label','Server');
      select.name='server';
      select.required=true;
      for(const id of benchData.routes)select.append(new Option(id,id));
      label.append(select);
      panel.append(label,node('small','Test the currently loaded model only. No replacement.'));
    }
    panel.append(node('p','Four short prompts test generation, code, reasoning and tool calling. No tools run. Incoming inference interrupts the test.'));
  }else panel.append(node('p','Stop the current test? A model change already submitted to the server may finish.'));
  benchForm.onsubmit=async e=>{
    e.preventDefault();
    const data=new FormData(benchForm);
    const body={action};
    if(action==='run')Object.assign(body,selection?{id:selection.id,ref:selection.ref}:{id:data.get('server')});
    if(action==='save'){
      body.config={hours:Number(data.get('hours')),scheduled:data.getAll('scheduled'),cold:data.has('cold'),
        exclude:data.get('exclude').split(',').map(s=>s.trim()).filter(Boolean),
        weights:Object.fromEntries(Object.keys(benchData.config.weights).map(k=>[k,Number(data.get(k))]))};
      if(body.config.hours && !body.config.scheduled.length){
        $('bench-error').textContent='Select at least one server.';return;
      }
    }
    $('bench-submit').disabled=true;
    try{
      await api('benchmarks',body,data.get('code').trim());
      benchDialog.close();
      await refreshBenchmarks();
    }catch(error){$('bench-error').textContent=error.message;}
    finally{$('bench-submit').disabled=false;}
  };
  benchDialog.showModal();
}
$('bench-close').onclick=()=>benchDialog.close();
benchDialog.onclose=()=>benchForm.reset();
$('bench-settings').onclick=()=>openBenchmark('save');
$('bench-run').onclick=()=>openBenchmark(benchData?.running?'stop':'run');
setInterval(()=>{if(!document.hidden && tab===4 && !benchDialog.open)refreshBenchmarks();},4000);
