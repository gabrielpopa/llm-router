// Fixed labels only. No prompt fragments leave the classifier or enter telemetry.
export const taskTypes=['coding','reasoning','translation','vision','simple','general'];

function textOf(content){
  if(typeof content==='string')return content.slice(0,8192);
  let text='';
  if(Array.isArray(content))for(const item of content){
    if(typeof item?.text==='string')text+=' '+item.text.slice(0,8192-text.length);
    if(text.length>=8192)break;
  }
  return text;
}

export function classify(body){
  const messages=Array.isArray(body.messages)?body.messages:[];
  // Every image in the forwarded context needs support, even on follow-up turns.
  if(messages.some(m=>Array.isArray(m?.content)&&m.content.some(part=>['image_url','input_image'].includes(part?.type))))
    return {type:'vision',signal:'Image in conversation'};
  const text=textOf(messages.findLast(m=>m?.role==='user')?.content).trim().toLowerCase();
  if(/\b(translate|translation|retranslate|traduci|tradurre|traduzione|tradu|traduce|traducere|traduceți|traduisez|traduis|traducir)\b|\bhow (do you|would you|to) say\b|\b(render|rewrite) .{1,100} (into|in) (english|italian|romanian|french|german|spanish)\b/u.test(text))
    return {type:'translation',signal:'Translation request'};
  if(/```|\b(debug|refactor|implement|compile|traceback|stack trace|syntaxerror|typeerror|npm|pytest|typescript|javascript|python|sql|regex|html|css|dockerfile|unit tests?|pull request|segfault|codice|codul|programmare)\b|\b(write|fix|review|generate|explain|optimize|create|build|change|update|add|test) .{0,80}\b(code|function|script|class|api|endpoint|tests?|component|bug|program|app|website|router|query|cli)\b|\b(def|function)\s+\w+\s*\(|\bselect\b.{1,120}\bfrom\b/u.test(text))
    return {type:'coding',signal:'Code or programming request'};
  if(/\b(reasoning|prove|proof|derive|solve|step[- ]by[- ]step|calculate|equation|theorem|probability|analy[sz]e|compare|trade[- ]?offs?|deduce|dimostra|risolvi|calcola|analizza|demonstreaz[ăa]|rezolv[ăa]|calculeaz[ăa])\b|\d\s*[-+*/^×÷]\s*\d/u.test(text))
    return {type:'reasoning',signal:'Analysis or calculation'};
  if(body.reasoning_effort && !['none','off'].includes(body.reasoning_effort))
    return {type:'reasoning',signal:'Reasoning requested'};
  if(text && text.length<=160 && (/^(hi|hello|hey|thanks|thank you|ciao|salut|bună|grazie|mulțumesc)(?=$|[\s,.!?])/u.test(text) ||
      /^(what|who|where|when|which|how many|how much|is|are|can|does|quanto|dove|chi|ce|cine|unde|când)\b/u.test(text) ||
      (text.endsWith('?')&&text.length<=90)))
    return {type:'simple',signal:'Greeting or short question'};
  return {type:'general',signal:'No specific task detected'};
}

// Lower values sort first. Preferences are applied only after eligibility checks.
export function taskRank(task,{preferred,metrics,score,predicted,capabilities,load,codingIndex}){
  let value,detail;
  if(task.type==='simple'){
    value=metrics.first_ms??predicted;
    detail=Number.isFinite(value)?Math.round(value)+' ms '+(metrics.first_ms!=null?'first token':'estimated'):'Latency unknown';
  }else if(task.type==='coding'||task.type==='reasoning'){
    const result=metrics[task.type];
    const supported=task.type==='reasoning'?capabilities.reasoning:codingIndex>=0;
    value=Number.isFinite(result)?-100*result:supported?1:2;
    detail=Number.isFinite(result)?Math.round(100*result)+'% '+task.type+' benchmark':
      supported?(task.type==='coding'?'Coding server':'Reasoning capable'):'No task benchmark';
  }else{
    value=score==null?1:-score;
    detail=score==null?'No quality score':'Quality '+Math.round(score);
  }
  return {preferred,value,load,detail:preferred?'Preferred member':detail};
}
