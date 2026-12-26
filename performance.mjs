export const modelKey=(route,model)=>JSON.stringify([route,model]);
export const defaults={hours:0,scheduled:[],exclude:[],cold:false,
  weights:{speed:35,latency:25,quality:20,reliability:15,memory:5}};

export function validatePerformance(cfg){
  if(!cfg || (cfg.hours && !cfg.scheduled?.length) || !Number.isInteger(cfg.hours) || cfg.hours<0 || cfg.hours>720 ||
     typeof cfg.cold!=='boolean' ||
     ![cfg.scheduled,cfg.exclude].every(a=>Array.isArray(a) && a.every(s=>typeof s==='string' && s.trim())) ||
     !Object.keys(defaults.weights).every(k=>Number.isInteger(cfg.weights?.[k]) && cfg.weights[k]>=0 && cfg.weights[k]<=100) ||
     !Object.keys(defaults.weights).some(k=>cfg.weights[k]>0))
    throw Error('Invalid settings. Use weights from 0 to 100 and at least one positive weight.');
  return {hours:cfg.hours,scheduled:cfg.scheduled,exclude:cfg.exclude,cold:cfg.cold,
    weights:Object.fromEntries(Object.keys(defaults.weights).map(k=>[k,cfg.weights[k]]))};
}

export function performanceStore(db){
  db.exec(`CREATE TABLE IF NOT EXISTS benchmark_runs(
    started INTEGER, route TEXT, model TEXT, variant TEXT, status TEXT,
    speed REAL, first_ms REAL, prefill REAL, load_ms REAL, ram REAL, vram REAL,
    coding INTEGER, reasoning INTEGER, tools INTEGER, source TEXT);
    CREATE INDEX IF NOT EXISTS benchmark_time ON benchmark_runs(started);
    CREATE TABLE IF NOT EXISTS performance_settings(id INTEGER PRIMARY KEY, config TEXT, next INTEGER);
    CREATE TABLE IF NOT EXISTS routing_decisions(started INTEGER, requested TEXT, route TEXT, model TEXT, reason TEXT);`);
  const config=()=>db.prepare('SELECT * FROM performance_settings WHERE id=1').get();
  const settings=()=>JSON.parse(config()?.config??JSON.stringify(defaults));
  const history=()=>db.prepare('SELECT * FROM benchmark_runs WHERE started>=? ORDER BY started DESC,rowid DESC LIMIT 500').all(Date.now()-30*86400000);
  const recent=db.prepare(`SELECT route,model,speed,first_ms,status FROM requests WHERE started>=?
    AND model IS NOT NULL AND coalesce(attempts,1)>0 AND status!=499 ORDER BY started DESC LIMIT 3000`);
  function metrics(){
    const map=new Map();
    function entry(r){
      const k=modelKey(r.route,r.model);
      if(!map.has(k))map.set(k,{route:r.route,model:r.model,samples:0,errors:0});
      return map.get(k);
    }
    // Oldest to newest. Recent requests carry the most weight.
    for(const r of recent.all(Date.now()-86400000).reverse()){
      const m=entry(r);
      m.samples++;
      const failed=r.status>=500 || r.status===429;
      if(failed)m.errors++;
      m.failure=(m.failure??0)*0.75+Number(failed)*0.25;
      if(r.status>=400)continue;
      for(const field of ['speed','first_ms'])if(r[field]>0)m[field]=0.65*(m[field]??r[field])+0.35*r[field];
    }
    const completed=new Map();
    for(const r of history()){
      if(r.status!=='complete' || !r.model)continue;
      const m=entry(r);
      if(!completed.has(m))completed.set(m,[]);
      const runs=completed.get(m);
      if(!runs.length)m.variant=r.variant;
      if(r.variant!==m.variant)continue;
      if(r.load_ms>0 && r.speed>0 && !m.load_ms){
        m.load_ms=r.load_ms;
        m.loadSpeed=r.speed;
        m.loadFirst=r.first_ms;
      }
      m.speed??=r.speed;
      m.first_ms??=r.first_ms;
      m.ram??=r.ram;
      m.vram??=r.vram;
      if(runs.length<5)runs.push(r);
    }
    for(const [m,runs] of completed){
      for(const field of ['coding','reasoning','tools']){
        const values=runs.map(x=>x[field]).filter(Number.isFinite);
        if(values.length)m[field]=values.reduce((a,b)=>a+b,0)/values.length;
      }
    }
    return map;
  }
  return {settings,metrics,history,
    save(data){
      const cfg=validatePerformance(data);
      db.prepare('INSERT OR REPLACE INTO performance_settings VALUES(1,?,?)').run(JSON.stringify(cfg),cfg.hours?Date.now()+cfg.hours*3600000:null);
    },
    next:()=>config()?.next??null,
    advance:hours=>db.prepare('UPDATE performance_settings SET next=? WHERE id=1').run(Date.now()+hours*3600000),
    record(r){
      db.prepare('INSERT INTO benchmark_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
        ...['started','route','model','variant','status','speed','first_ms','prefill','load_ms','ram','vram','coding','reasoning','tools','source'].map(k=>r[k]??null));
    },
    decide(requested,row){
      db.prepare('INSERT INTO routing_decisions VALUES(?,?,?,?,?)').run(Date.now(),requested,row.id,row.model,row.reason);
    },
    decisions:()=>db.prepare('SELECT * FROM routing_decisions ORDER BY rowid DESC LIMIT 20').all(),
    clean(since){
      db.prepare('DELETE FROM benchmark_runs WHERE started<?').run(since);
      db.prepare('DELETE FROM routing_decisions WHERE rowid <= (SELECT max(rowid)-200 FROM routing_decisions) OR started<?').run(since);
    }
  };
}

export function estimate(m,tokens,cold=false){
  if(!(m?.speed>0) || (cold && !(m.load_ms>0)))return Infinity;
  return (cold?m.load_ms:0)+(m.first_ms??0)+1000*tokens/m.speed;
}

export function evaluate(id,row,m={},cfg=defaults,tokens=512){
  if(row.entry && m.loadSpeed)m={...m,speed:m.loadSpeed,first_ms:m.loadFirst};
  const first=m.first_ms, speed=m.speed;
  const memory=[m.ram,m.vram].filter(Number.isFinite);
  const used=memory.length?memory.reduce((a,b)=>a+b,0):null;
  const quality=[m.coding,m.reasoning,m.tools].filter(Number.isFinite);
  const parts={speed:speed?speed/(speed+30):0.25,latency:first!=null?500/(500+first):0.5,
    quality:quality.length?quality.reduce((a,b)=>a+b,0)/quality.length:0.5,
    reliability:1-(m.failure??0),memory:used!=null?8/(8+used):0.5};
  const weights=id==='balanced'?{speed:25,latency:20,quality:25,reliability:15,memory:15}:cfg.weights;
  const score=Object.keys(parts).reduce((sum,k)=>sum+weights[k]*parts[k],0)/Object.values(weights).reduce((a,b)=>a+b,0);
  const predicted=estimate(m,tokens,!!row.entry);
  const note=[speed && Math.round(speed)+' t/s',first!=null && Math.round(first)+' ms first token',
    used!=null && used.toFixed(1)+' GiB used',m.samples && m.errors+'/'+m.samples+' failed',
    Number.isFinite(predicted) && (predicted/1000).toFixed(1)+' s estimated'+(row.entry?' including load':'')].filter(Boolean);
  return {score,first,used,predicted,quality:m[id],note:note.join(' · ')};
}
