const vmDialog=$('vm-dialog'),vmForm=$('vm-form'),vmTest=$('vm-test');
const vmTasks={coding:'Coding',reasoning:'Reasoning',translation:'Translation',vision:'Vision',simple:'Simple questions',general:'General'};
const vmStrategies={priority:'Priority',task:'Task-aware',fastest:'Fastest',cheapest:'Cheapest',quality:'Best quality',
  'round-robin':'Round robin','least-busy':'Least busy',random:'Random'};
let vmData,vmSource,vmSequence=0,vmPreview=0;
for(const [id,title] of Object.entries(vmStrategies))vmForm.elements.strategy.add(new Option(title,id));
function vmCheck(container,name,title,checked=false){
  const label=node('label',title,'check'),input=node('input');
  input.type='checkbox';
  input.name=name;
  input.value=title;
  input.checked=checked;
  label.append(input);
  container.append(label);
}
for(const field of ['tools','vision','reasoning']){
  const title=field[0].toUpperCase()+field.slice(1);
  vmCheck($('vm-require'),field,title);
  vmCheck($('vm-needs'),field,title);
}
function vmLabel(key){return vmSource.get(key)?.label??key;}
async function refreshVirtual(message=''){
  const seq=++vmSequence;
  $('vm-new').disabled=true;
  $('vm-status').textContent='Checking members…';
  try{
    const reply=await api('virtual');
    if(seq!==vmSequence)return;
    vmData=reply;
    vmSource=new Map(reply.members.map(m=>[m.key,m]));
    $('vm-new').disabled=false;
    $('vm-builtin').hidden=!reply.task;
    $('vm-status').textContent=message||'Choose an alias in Pi with router/<model-id>. Test routing to check eligibility for a key.';
    const list=$('vm-list');
    list.replaceChildren();
    if(!reply.groups.length)list.append(node('p','Create a model to combine local servers and published cloud models.'));
    for(const g of reply.groups){
      const section=node('section',null,'vm-group'),head=node('div',null,'row');
      const status=g.conflict?'Name conflict':g.enabled?'Enabled':'Disabled';
      head.append(node('h3','router/'+g.id),node('span',status,'badge'+(g.conflict?' bad':g.enabled?' good':'')));
      section.append(head);
      if(g.description)section.append(node('p',g.description));
      section.append(node('small',[vmStrategies[g.strategy],g.fallback?'Fallback on':'Fallback off',
        g.paid?'Paid cloud allowed':'No paid cloud',g.keys.join(', ')||'No active keys'].join(' · ')));
      g.members.forEach((key,i)=>{
        const item=node('div',null,'vm-member');
        const roles=Object.entries(g.preferred??{}).filter(([,v])=>v===key).map(([k])=>vmTasks[k]);
        item.append(node('span',i+1+'. '+vmLabel(key)+(roles.length?' · '+roles.join(', '):'')),node('small',vmSource.get(key)?.status??'Unavailable'));
        section.append(item);
      });
      const actions=node('div',null,'actions');
      actions.append(control('Test routing',()=>vmSimulate(g),'primary'),control('Edit',()=>vmEdit(g)),
        control('Duplicate',()=>vmEdit(g,'duplicate')),control('Delete',()=>vmEdit(g,'delete'),'danger'));
      section.append(actions);
      list.append(section);
    }
  }catch(e){$('vm-status').textContent=e.message;}
}
function vmOpen(title,test=false){
  $('vm-title').textContent=title;
  $('vm-error').textContent='';
  vmForm.hidden=test;
  vmTest.hidden=!test;
  vmDialog.showModal();
  vmDialog.scrollTop=0;
}
function vmEdit(g={},action='save'){
  const remove=action==='delete',copy=action==='duplicate',fields=vmForm.elements;
  vmForm.reset();
  $('vm-editor').hidden=remove;
  $('vm-confirm').textContent=remove?'Delete router/'+g.id+' for all keys?':'';
  $('vm-save').textContent=remove?'Confirm deletion':'Save model';
  fields.namedItem('id').readOnly=!!g.id&&!copy;
  fields.namedItem('id').value=copy?g.id.slice(0,58)+'-copy':g.id??'';
  for(const name of ['strategy','description','minContext','maxPrice'])if(g[name]!=null)fields[name].value=g[name];
  for(const name of ['enabled','fallback','paid','autoload','tools','vision','reasoning'])if(g[name]!=null)fields[name].checked=g[name];
  $('vm-keys').replaceChildren();
  for(const user of vmData.users)vmCheck($('vm-keys'),'keys',user,(g.keys??['primary']).includes(user));
  const members=[...(g.members??[])],choice=$('vm-choice');
  const preferences={...g.preferred};
  function renderPreferences(){
    $('vm-preferences').hidden=fields.strategy.value!=='task';
    const panel=$('vm-preference-list');
    panel.replaceChildren();
    for(const [type,title] of Object.entries(vmTasks)){
      const label=node('label',title),select=node('select');
      select.add(new Option('Automatic',''));
      for(const key of members)select.add(new Option(vmLabel(key),key));
      if(!members.includes(preferences[type]))delete preferences[type];
      select.value=preferences[type]??'';
      select.onchange=()=>{preferences[type]=select.value;};
      label.append(select);
      panel.append(label);
    }
  }
  fields.strategy.onchange=renderPreferences;
  function move(from,to){
    if(from<0||to<0||to>=members.length||from>=members.length)return;
    members.splice(to,0,members.splice(from,1)[0]);
    render();
  }
  function render(){
    renderPreferences();
    choice.replaceChildren();
    for(const m of vmData.members)if(!members.includes(m.key))choice.add(new Option(m.label+' · '+m.status,m.key));
    $('vm-add').disabled=!choice.length;
    const list=$('vm-members');
    list.replaceChildren();
    members.forEach((key,i)=>{
      const row=node('div',null,'vm-member');
      row.draggable=true;
      row.ondragstart=e=>e.dataTransfer.setData('application/x-router-index',String(i));
      row.ondragover=e=>e.preventDefault();
      row.ondrop=e=>{
        e.preventDefault();
        const value=e.dataTransfer.getData('application/x-router-index');
        if(value)move(Number(value),i);
      };
      row.append(node('span','☰  '+(i+1)+'. '+vmLabel(key)));
      for(const [text,label,handler,disabled] of [
        ['↑','Move up',()=>move(i,i-1),!i],['↓','Move down',()=>move(i,i+1),i===members.length-1],
        ['×','Remove',()=>{members.splice(i,1);render();},false]]){
        const button=control(text,handler);
        button.setAttribute('aria-label',label+' '+vmLabel(key));
        button.disabled=disabled;
        row.append(button);
      }
      list.append(row);
    });
  }
  $('vm-add').onclick=()=>{if(choice.value)members.push(choice.value);render();};
  render();
  vmForm.onsubmit=async e=>{
    e.preventDefault();
    const data=new FormData(vmForm),v=k=>data.get(k);
    const body={action:remove?'delete':'save',id:v('id'),version:copy?null:g.version??null,
      description:v('description'),strategy:v('strategy'),preferred:preferences,members,keys:data.getAll('keys'),
      minContext:Number(v('minContext')),maxPrice:v('maxPrice')===''?null:Number(v('maxPrice'))};
    for(const name of ['enabled','fallback','paid','autoload','tools','vision','reasoning'])body[name]=data.has(name);
    $('vm-save').disabled=true;
    try{
      await api('virtual',body,v('code').trim());
      vmDialog.close();
      await refreshVirtual(remove?'Model deleted':'Model saved');
    }catch(error){$('vm-error').textContent=error.message;}
    finally{$('vm-save').disabled=false;}
  };
  vmOpen(remove?'Delete virtual model':copy?'Duplicate model':g.id?'Edit virtual model':'Create virtual model');
}
function vmSimulate(g){
  vmTest.reset();
  $('vm-sample-label').hidden=g.strategy!=='task';
  const client=vmTest.elements.client;
  client.replaceChildren(...vmData.users.map(name=>new Option(name,name)));
  client.value=g.keys[0]??'primary';
  const results=$('vm-results');
  vmTest.onsubmit=async e=>{
    e.preventDefault();
    const request=++vmPreview;
    const query=new URLSearchParams(new FormData(vmTest));
    if(!query.get('output'))query.delete('output');
    query.set('simulate',g.id);
    results.replaceChildren(node('p','Checking members…'));
    try{
      const data=await api('virtual/preview?'+query,{sample:$('vm-sample').value});
      if(request!==vmPreview)return;
      results.replaceChildren();
      if(data.task)results.append(node('p',vmTasks[data.task.type]+' · '+data.task.signal,'vm-detected'));
      for(const item of data.results){
        const row=node('div',null,'vm-result');
        row.append(node('b',item.state+' · '+vmLabel(item.key),item.state==='Selected'?'cloud-free':''),node('small',item.reason));
        results.append(row);
      }
      results.append(node('p','Snapshot only. Availability and random choices can change. Cloud rejection retries are '+(data.retryCloud?'on.':'off.')));
    }catch(error){if(request===vmPreview)results.textContent=error.message;}
  };
  vmOpen('Test routing · '+g.id,true);
  vmTest.requestSubmit();
}
$('vm-close').onclick=()=>vmDialog.close();
vmDialog.onclose=()=>{vmPreview++;vmForm.reset();vmTest.reset();};
$('vm-task-test').onclick=()=>vmSimulate({id:'task',strategy:'task',keys:['primary']});
$('vm-new').onclick=()=>vmEdit();
