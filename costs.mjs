// Store integer nanodollars. Provider prices are USD per million tokens.
export const cost=(model,input,output)=>Math.ceil(1000*(model.input*input+model.output*output));
export class CloudError extends Error {
  constructor(message,status=400){super(message);this.status=status;}
}
export function costStore(db){
  db.exec(`CREATE TABLE IF NOT EXISTS cloud_spend(
    id INTEGER PRIMARY KEY, started INTEGER, client TEXT, provider TEXT, model TEXT,
    amount INTEGER, input INTEGER, output INTEGER, state TEXT);
    CREATE INDEX IF NOT EXISTS cloud_time ON cloud_spend(started);`);
  const spent=db.prepare('SELECT coalesce(sum(amount),0) total FROM cloud_spend WHERE started>=? AND (? IS NULL OR client=?)');
  const boundaries=now=>{
    const d=new Date(now);
    d.setUTCHours(0,0,0,0);
    const day=d.getTime();
    d.setUTCDate(1);
    return {day,month:d.getTime()};
  };
  function withinBudget(client,cfg,grant,amount,day,month){
    if(!amount)return true;
    for(const [name,limits] of [[null,cfg],[client,grant]]){
      for(const [start,limit] of [[day,limits.daily],[month,limits.monthly]]){
        if(limit!=null && spent.get(start,name,name).total+amount>Math.round(limit*1e9))return false;
      }
    }
    return true;
  }
  function allowed(client,target,cfg,grant,output){
    const {day,month}=boundaries(Date.now());
    return withinBudget(client,cfg,grant,cost(target,target.contextWindow,output),day,month);
  }
  function reserve(client,target,cfg,grant,output){
    const now=Date.now(),{day,month}=boundaries(now);
    const amount=cost(target,target.contextWindow,output);
    db.exec('BEGIN IMMEDIATE');
    let id;
    try{
      if(!withinBudget(client,cfg,grant,amount,day,month))
        throw new CloudError('Cloud budget cannot cover the maximum cost of this request.',402);
      id=db.prepare("INSERT INTO cloud_spend(started,client,provider,model,amount,state) VALUES(?,?,?,?,?,'reserved')")
        .run(now,client,target.id,target.model,amount).lastInsertRowid;
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    return (usage,rejected=false)=>{
      let charge=amount,state='unconfirmed',input=null,out=null;
      if(usage && [usage.input,usage.output].every(n=>Number.isSafeInteger(n)&&n>=0) &&
          usage.input+usage.output>0){
        input=usage.input;out=usage.output;
        charge=cost(target,input,out);
        state='metered';
      }else if(rejected){charge=0;state='rejected';}
      db.prepare("UPDATE cloud_spend SET amount=?,input=?,output=?,state=? WHERE id=? AND state='reserved'")
        .run(charge,input,out,state,id);
    };
  }
  function report(reference,localIds){
    const {day,month}=boundaries(Date.now());
    const total=since=>spent.get(since,null,null).total/1e9;
    const since=day-29*86400000;
    const group="sum(amount)/1e9 usd,sum(input) input,sum(output) output,count(*) requests";
    const by=key=>db.prepare('SELECT '+key+', '+group+' FROM cloud_spend WHERE started>=? GROUP BY '+key+' ORDER BY usd DESC').all(month);
    const days=db.prepare("SELECT date(started/1000,'unixepoch') day, "+group+" FROM cloud_spend WHERE started>=? GROUP BY day ORDER BY day").all(since);
    const recent=db.prepare('SELECT started,client,provider,model,amount/1e9 usd,input,output,state FROM cloud_spend ORDER BY id DESC LIMIT 50').all();
    let savings=null;
    if(reference){
      const rows=db.prepare('SELECT route,sum(input) input,sum(output) output FROM requests WHERE started>=? AND status<400 AND input IS NOT NULL AND output IS NOT NULL GROUP BY route').all(month);
      savings=rows.filter(r=>localIds.has(r.route)).reduce((n,r)=>n+cost(reference,r.input,r.output)/1e9,0);
    }
    return {today:total(day),month:total(month),days,recent,savings,models:by('provider,model'),clients:by('client')};
  }
  return {reserve,report,allowed};
}
