import {virtualStore} from './virtual.mjs';
import {costStore} from './costs.mjs';
import { performanceStore } from './performance.mjs';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const positive = n => Number.isFinite(n) && n > 0;
const tokens = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const periods = { '1h': [3600000, 60000], '24h': [86400000, 3600000], '7d': [604800000, 21600000], '30d': [2592000000, 86400000] };

export function openStats(file = 'router.sqlite') {
  if (file !== ':memory:') closeSync(openSync(file, 'a', 0o600));
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=1000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS requests (
      started INTEGER, route TEXT, model TEXT, status INTEGER, duration REAL,
      first_ms REAL, input INTEGER, output INTEGER, speed REAL
    );
    CREATE INDEX IF NOT EXISTS request_time ON requests(started);`);
  const columns = db.prepare('PRAGMA table_info(requests)').all();
  for (const [name, type] of [['client','TEXT'], ['requested','TEXT'], ['attempts','INTEGER']]) {
    if (!columns.some(c => c.name===name)) db.exec('ALTER TABLE requests ADD COLUMN '+name+' '+type);
  }
  const learning=performanceStore(db);
  const insert = db.prepare('INSERT INTO requests (started,route,model,status,duration,first_ms,input,output,speed,client,requested,attempts) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  const prune = db.prepare('DELETE FROM requests WHERE started < ?');
  let nextPrune = 0;
  function clean() {
    if (Date.now() >= nextPrune) {
      learning.clean(Date.now()-periods['30d'][0]);
      prune.run(Date.now() - periods['30d'][0]);
      nextPrune = Date.now() + 3600000;
    }
  }
  clean();
  const active = new Set();
  function track(target, res, client='primary', requested=target.id) {
    const start = performance.now();
    const item = { client, requested, attempts:0, route:target.id, model:target.model ?? null, started:Date.now() };
    active.add(item);
    const decoder = new StringDecoder('utf8');
    let first = null, last = null, input = null, output = null, speed = null;
    let streamError = false;
    let buffer = '', stream = false, skip = false, finished = false, terminal = false;
    function parse(text) {
      if (text === '[DONE]') { terminal = true; return; }
      let part;
      try { part = JSON.parse(text); } catch { return; }
      if (!part) return;
      const usage = part.usage ?? part.response?.usage;
      input = tokens(usage?.prompt_tokens ?? usage?.input_tokens) ?? input;
      output = tokens(usage?.completion_tokens ?? usage?.output_tokens) ?? output;
      const timing = part.timings;
      if (positive(timing?.predicted_per_second)) speed = timing.predicted_per_second;
      output ??= tokens(timing?.predicted_n);
      if (!stream) return;
      if (part.error || part.type === 'response.failed') streamError = true;
      const choice = part.choices?.[0], delta = choice?.delta;
      if (choice?.finish_reason || part.type === 'response.completed') terminal = true;
      if (delta?.content || delta?.reasoning_content || delta?.reasoning || delta?.tool_calls?.length ||
          choice?.text || (typeof part.type === 'string' && part.type.endsWith('.delta') && part.delta)) {
        last = performance.now() - start;
        first ??= last;
      }
    }
    function line(s) {
      if (s.startsWith('data:')) parse(s.slice(5).trim());
    }
    function observe(reply) {
      stream = reply.headers['content-type']?.includes('text/event-stream') ?? false;
      reply.on('data', chunk => {
        if (skip) return;
        buffer += decoder.write(chunk);
        if (stream) {
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const s of lines) line(s);
        }
        // Never buffer an unbounded JSON response or malformed event.
        if (buffer.length > 2 ** 20) { buffer = ''; skip = true; }
      });
      reply.on('end', () => {
        if (!skip) {
          buffer += decoder.end();
          if (stream) line(buffer);
          else parse(buffer);
        }
        buffer = '';
      });
    }
    function finish() {
      if (finished) return;
      finished = true;
      active.delete(item);
      let status = res.statusCode;
      if (!res.writableFinished) status = item.upstreamError ? 502 : 499;
      if (stream && (streamError || (!terminal && !skip)) && status < 400) status = 502;
      if (speed == null && output > 1 && first != null && last > first)
        speed = (output - 1) * 1000 / (last - first);
      try {
        clean();
        insert.run(item.started,item.route,item.model,status,performance.now()-start,first,input,output,speed,item.client,item.requested,item.attempts);
      } catch { console.error('Unable to write router statistics'); }
    }
    res.once('finish', finish);
    res.once('close', finish);
    return { item, observe, usage:()=>({input,output}) };
  }
  function report(range = '24h') {
    if (!Object.hasOwn(periods, range)) throw Error('Use 1h, 24h, 7d or 30d');
    clean();
    const [window, step] = periods[range], now = Date.now(), since = now-window;
    const metrics = `count(*) requests, sum(status>=400) errors,
      sum(input) input, sum(output) output, round(avg(duration)) duration,
      round(avg(first_ms) FILTER(WHERE status<400)) first_ms,
      round(avg(speed) FILTER(WHERE status<400),1) speed`;
    const rows = suffix => db.prepare('SELECT '+metrics+' '+suffix).all(since);
    return {
      range, now, step, since,
      active: Array.from(active, ({route, model, started}) => ({route,model,started})),
      clients: rows(", coalesce(client,'primary') client FROM requests WHERE started >= ? GROUP BY coalesce(client,'primary') ORDER BY requests DESC"),
      totals: rows('FROM requests WHERE started >= ?')[0],
      models: rows(', route, model FROM requests WHERE started >= ? GROUP BY route,model ORDER BY requests DESC'),
      history: rows(', (started-'+since+')/'+step+' bucket FROM requests WHERE started >= ? GROUP BY bucket ORDER BY bucket'),
      recent: db.prepare('SELECT * FROM requests WHERE started >= ? ORDER BY started DESC LIMIT 50').all(since)
    };
  }
  return { track, report, learning, virtuals:virtualStore(db), costs:costStore(db), close: () => db.close() };
}
