import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';

// Resolve only after forwarding finishes or when it is safe to try another route.
export function forward(target,path,body,res,tracking,retry) {
  return new Promise(resolve=>{
    const url = new URL(target.baseUrl + path.slice(3));
    const transport = url.protocol === 'https:' ? https : http;
    let connected=false, received=false;
    const upstream=transport.request(url,{
      method:'POST',
      headers:{authorization:'Bearer '+target.token,'content-type':'application/json',
        accept:body.stream?'text/event-stream':'application/json'}
    });
    function closed(){upstream.destroy();resolve();}
    function done(outcome){res.off('close',closed);resolve(outcome);}
    res.once('close',closed);
    upstream.on('socket',socket=>{
      if(!socket.connecting) connected=true;
      else socket.once('connect',()=>{connected=true;});
    });
    const timer=setTimeout(()=>upstream.destroy(new Error('Deadline')),300000);
    upstream.once('close',()=>clearTimeout(timer));
    upstream.setTimeout(300000,()=>upstream.destroy(new Error('Deadline')));
    upstream.on('error',error=>{
      if(received) return;
      done({status:error.message==='Deadline'?504:502, notSent:!connected,retry:retry && !connected});
    });
    upstream.on('response',reply=>{
      received=true;
      clearTimeout(timer);
      if(reply.statusCode>=300 && reply.statusCode<400) {
        reply.destroy();
        return done({status:502,message:'Upstream redirect refused'});
      }
      // A provider error may echo a credential or include account information.
      if(target.publicId && reply.statusCode>=400){
        reply.destroy();
        return done({status:reply.statusCode,retryAfter:reply.headers['retry-after'],
          retry:retry && [404,429].includes(reply.statusCode),message:'Cloud provider rejected the request'});
      }
      if(retry && [429,502,503,504].includes(reply.statusCode)) {
        reply.destroy();
        return done({retry:true,status:reply.statusCode});
      }
      tracking?.observe(reply);
      reply.on('aborted',()=>{if(tracking && !res.destroyed) tracking.item.upstreamError=true;});
      res.writeHead(reply.statusCode,{
        'content-type':reply.headers['content-type']||'application/json',
        'cache-control':'no-store','x-accel-buffering':'no'
      });
      pipeline(reply,res).catch(()=>res.destroy()).finally(()=>done());
    });
    upstream.end(JSON.stringify(body));
  });
}
