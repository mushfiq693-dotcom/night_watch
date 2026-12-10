'use strict';
const http = require('http');
const { validate, apply, newNight, ack, OUT } = require('./engine');
const compiler = require('./compiler');

const reply = (status, body) => ({ status, body });
const error = (status, code) => reply(status, { error: code });
const stable = (x) => (Array.isArray(x) ? `[${x.map(stable).join(',')}]`
  : x && typeof x === 'object' ? `{${Object.keys(x).sort().map((k) => JSON.stringify(k) + ':' + stable(x[k])).join(',')}}`
    : JSON.stringify(x));

function createApp(compile = compiler.compileRuleset) {
  const sessions = new Map();

  async function run(s, entry) {
    const ev = entry.ev;
    if (ev.type === 'SESSION_START' || ev.type === 'RULES_UPDATE') {
      const compiled = await entry.compiled;
      const source = ev.type === 'SESSION_START' ? ev.config.rules : ev.rules;
      if (compiled) s.night.rules = compiled;
      else if (ev.type === 'SESSION_START') s.night.rules = { default: source.default, rules: [] };
      s.retry = !compiled || compiled.failed ? source : null; // try again before the next payment
      s.night.history.push(ev);
      s.night.bySeq.set(ev.seq, ev);
      return compiled ? reply(200, ack()) : error(422, 'COMPILATION_FAILED');
    }
    if (s.retry && OUT.includes(ev.type)) {
      const again = await compile(s.retry, 4000).catch(() => null);
      if (again) { s.night.rules = again; if (!again.failed) s.retry = null; }
    }
    return reply(200, apply(s.night, ev));
  }

  // Processes one night strictly in seq order.
  async function pump(s) {
    if (s.busy) return;
    s.busy = true;
    clearTimeout(s.timer);
    while (s.pending.has(s.next)) {
      const entry = s.pending.get(s.next);
      let result;
      try { result = await run(s, entry); }
      catch (e) { console.error(e); result = error(500, 'INTERNAL'); }
      s.done.set(s.next, { key: entry.key, result });
      s.pending.delete(s.next);
      s.next++;
      entry.resolve(result);
    }
    s.busy = false;
    if (s.pending.size) {
      // A slot is missing: wait gap_timeout_ms from the first event it blocks, then give it up.
      const oldest = Math.min(...[...s.pending.values()].map((p) => p.arrived));
      s.timer = setTimeout(() => {
        s.next = Math.min(...s.pending.keys());
        pump(s);
      }, Math.max(0, oldest + s.gap - Date.now()));
    }
  }

  function decide(text) {
    let raw;
    try { raw = JSON.parse(text); } catch { return error(400, 'MALFORMED_JSON'); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return error(400, 'MALFORMED_JSON');
    const { event: ev, error: code } = validate(raw);
    if (code) return error(400, code);

    let s = sessions.get(ev.session_id);
    if (!s && ev.type !== 'SESSION_START') return error(400, 'UNKNOWN_SESSION');

    const key = stable(raw);
    if (s) {
      const seen = s.done.get(ev.seq) || s.pending.get(ev.seq);
      if (seen) return seen.key === key ? (seen.result || seen.promise) : error(409, 'PAYLOAD_MISMATCH');
      if (ev.seq < s.next) return error(409, 'STALE_SEQ');
      if (ev.account_id !== undefined) {
        const known = s.night.balances;
        if (!known.has(ev.account_id)) return error(400, 'UNKNOWN_ACCOUNT');
        if (ev.rail === 'INTERNAL' && !known.has(ev.counterparty.account_id)) return error(400, 'UNKNOWN_ACCOUNT');
      }
    } else {
      s = { night: newNight(ev.config), gap: ev.config.gap_timeout_ms, next: 1, pending: new Map(), done: new Map(), busy: false, timer: null };
      sessions.set(ev.session_id, s);
    }

    const entry = { ev, key, arrived: Date.now() };
    entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
    // Start compiling on arrival so the 8 s budget is not spent waiting in the queue.
    const rules = ev.type === 'SESSION_START' ? ev.config.rules : ev.type === 'RULES_UPDATE' ? ev.rules : null;
    if (rules) entry.compiled = compile(rules).catch((e) => { console.error('ruleset failed:', e.message); return null; });
    s.pending.set(ev.seq, entry);
    pump(s);
    return entry.promise;
  }

  return { decide };
}

// Open /selftest after deploying: checks that your API key really compiles rules.
const SAMPLE = {
  version: 'selftest', default: { decision: 'APPROVE', reason: 'NONE' },
  rules: [{ id: 'T', priority: 1, enabled: true, text: 'If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.' }],
};
async function selftest() {
  const t = Date.now();
  try {
    const r = (await compiler.compileRuleset(SAMPLE)).rules[0];
    const s = JSON.stringify(r.when);
    const ok = r.decision === 'HOLD' && r.stop === false && s.includes('f.failed_logins_45m') && s.includes('f.mins_since_sim_swap');
    return reply(200, { ok, ms: Date.now() - t, rule: r });
  } catch (e) {
    return reply(500, { ok: false, ms: Date.now() - t, error: e.message, keys: compiler.attempts().map((a) => a.model) });
  }
}

function serve(app, port) {
  return http.createServer((req, res) => {
    const send = ({ status, body }) => {
      const data = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
      res.end(data);
    };
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && (path === '/health' || path === '/')) return send(reply(200, { status: 'ok' }));
    if (req.method === 'GET' && path === '/selftest') return selftest().then(send);
    if (req.method !== 'POST' || path !== '/decide') return send(error(404, 'NOT_FOUND'));
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 2e6) req.destroy(); else chunks.push(c); });
    req.on('end', async () => {
      try { send(await app.decide(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { console.error(e); send(error(500, 'INTERNAL')); }
    });
  }).listen(port);
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  serve(createApp(), port);
  console.log('Night Watch listening on', port, '| models:', compiler.attempts().map((a) => a.model).join(', ') || 'NO API KEY');
  // Keep a free instance awake (Render sets RENDER_EXTERNAL_URL itself).
  const url = process.env.RENDER_EXTERNAL_URL;
  if (url) setInterval(() => fetch(url + '/health').catch(() => {}), 5 * 60 * 1000);
}

module.exports = { createApp, serve };
