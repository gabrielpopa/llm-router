const hostDialog=$('host-dialog'),hostContent=$('host-content');
const hostFields={context:'Context tokens',parallel:'Parallel slots',cpu_threads:'CPU threads',
  reserve_mib:'Reserved MiB per GPU',prefill_chunk:'Prompt chunk',gpu_layers:'GPU layers',batch:'Batch size'};
const hostActions={wake:'Wake',start:'Start service',restart:'Restart service',stop:'Stop service',
  reboot:'Reboot computer',poweroff:'Power off computer',preview:'Preview settings',save:'Save settings'};
let hostSeq=0;
async function openHost(id){
  const seq=++hostSeq;
  $('host-title').textContent='Manage · '+id;
  $('host-notice').textContent='Reading server status…';
  $('host-error').textContent='';
  hostContent.replaceChildren();
  if(!hostDialog.open)hostDialog.showModal();
  $('host-refresh').onclick=()=>openHost(id);
  try{
    const view=await api('host?id='+encodeURIComponent(id));
    if(seq!==hostSeq)return;
    $('host-notice').textContent=[view.backend,view.online?'API online':'API offline',
      view.linked?'Service '+(view.service||'unreachable'):'',view.job||view.load+' active or queued'].filter(Boolean).join(' · ');
    renderHost(view);
  }catch(e){if(seq===hostSeq)$('host-error').textContent=e.message;}
}
function renderHost(view){
  const {id,settings,actions}=view;
  const panel=node('div'),form=node('form'),controls=node('div',null,'actions'),review=node('div');
  hostContent.replaceChildren(panel,form,review);
  if(view.model)panel.append(node('h3',view.model));
  if(actions.length){
    for(const action of actions)controls.append(control(hostActions[action],()=>confirm(action),
      ['stop','reboot','poweroff'].includes(action)?'danger':''));
    panel.append(controls);
  }
  if(!view.linked)panel.append(node('p','Service controls require an SSH helper linked in .servers.json. Model loading is available under Library on supported engines.'));
  else if(!view.service)panel.append(node('p','SSH helper unavailable. Check the host, trusted SSH key and helper installation.'));
  if(view.gpus.length){
    form.append(node('h3','GPU allocation'));
    for(const gpu of view.gpus){
      const label=node('label',null,'host-gpu');
      if(settings?.gpus){
        const select=node('input');
        select.type='checkbox';
        select.name='gpus';
        select.value=gpu.index;
        select.checked=settings.gpus.includes(gpu.index);
        label.append(select);
      }
      const details=node('span');
      details.append(node('b','GPU '+gpu.index+' · '+(gpu.name||'Configured index · hardware not reported')),
        node('small',[gpu.vram!=null?Number(gpu.vram.toFixed(1))+' GB':null,
          gpu.util!=null?gpu.util+'% busy':null,gpu.temp!=null?gpu.temp+' °C':null,
          gpu.power!=null?Math.round(gpu.power)+' W':null].filter(Boolean).join(' · ')));
      label.append(details);
      form.append(label);
    }
  }
  if(settings){
    form.append(node('h3',view.editor+' startup settings'));
    const grid=node('div',null,'sampling');
    for(const [key,title] of Object.entries(hostFields)){
      if(!(key in settings))continue;
      const label=node('label',title),el=node('input');
      el.type='number';
      el.min=['gpu_layers','reserve_mib'].includes(key)?0:1;
      if(key==='context'&&view.range){el.min=view.range.min;el.max=view.range.max;}
      el.name=key;
      el.required=['context','parallel'].includes(key);
      el.value=settings[key]??'';
      el.placeholder='Engine default';
      label.append(el);
      grid.append(label);
    }
    form.append(grid,node('p',view.restarts?'Saving will restart this model. Inference will be unavailable while it loads.':'Saved settings apply on the next service start.'));
  }
  if(!actions.length&&!settings){
    panel.append(node('p','No startup or power controls configured for this route.'));
    return;
  }
  const code=node('input'),label=node('label','Edit code');
  code.type='password';
  code.autocomplete='off';
  code.id='host-code';
  code.required=true;
  label.append(code);
  form.append(label,node('small','Run ~/router/routes unlock on the router host.'));
  if(settings)form.append(control('Preview settings',preview,'primary'));
  form.onsubmit=e=>e.preventDefault();
  form.oninput=e=>{if(e.target!==code)review.replaceChildren();$('host-error').textContent='';};
  function values(){
    const data=new FormData(form);
    return Object.fromEntries(Object.keys(settings).map(k=>[k,k==='gpus'?data.getAll(k).map(Number):data.get(k)===''?null:Number(data.get(k))]));
  }
  async function submit(action,extras){
    if(!code.reportValidity())return;
    $('host-error').textContent='';
    $('host-refresh').disabled=true;
    hostContent.inert=true;
    $('host-action').textContent='Waiting for the server…';
    try{
      const answer=await api('host',{id,stamp:view.stamp,version:view.revision,action,...extras},code.value.trim());
      if(action!=='preview'){
        hostContent.replaceChildren(node('p',answer.message,'cloud-free'));
        $('host-notice').textContent='Refresh to check current status.';
        health();
      }
      return answer;
    }catch(error){$('host-error').textContent=error.message;}
    finally{
      $('host-refresh').disabled=false;
      hostContent.inert=false;
      $('host-action').textContent='';
    }
  }
  async function preview(){
    if(!form.reportValidity())return;
    const next=values();
    const changes=Object.keys(next).filter(k=>JSON.stringify(next[k])!==JSON.stringify(settings[k]));
    if(!changes.length){$('host-error').textContent='Change at least one setting first.';return;}
    const reply=await submit('preview',{settings:next});
    if(!reply)return;
    confirm('save',{settings:next,preview:reply.preview});
    const summary=node('div');
    summary.append(node('p',reply.message));
    for(const key of changes)summary.append(node('p',(hostFields[key]||'GPUs')+' · '+(settings[key]??'Default')+' → '+(next[key]??'Default')));
    review.prepend(summary);
  }
  function confirm(action,extras={}){
    review.replaceChildren();
    const label=node('label','Type '+id+' to confirm “'+hostActions[action]+'”'),input=node('input');
    input.autocomplete='off';
    input.id='host-confirm';
    label.append(input);
    if(['reboot','poweroff'].includes(action))review.append(node('p','This affects the entire computer, including other users and services.','cloud-warning'));
    const button=control('Confirm · '+hostActions[action],()=>{
      if(input.value===id)submit(action,{...extras,confirm:input.value});
    },['reboot','poweroff','stop'].includes(action)?'danger':'primary');
    input.oninput=()=>{button.disabled=input.value!==id;};
    button.disabled=true;
    review.append(label,button);
    if(!code.value)code.focus();else input.focus();
  }
}
$('host-close').onclick=()=>{if(!hostContent.inert)hostDialog.close();};
hostDialog.onclose=()=>{hostSeq++;hostContent.replaceChildren();};
hostDialog.oncancel=e=>{if(hostContent.inert)e.preventDefault();};
