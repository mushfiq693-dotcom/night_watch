'use strict';
// node test.js [path/to/Night_Watch_Night_0.json]
// Uses hand-compiled Night 0 rules, so it needs no API key.
const assert = require('assert');
const fs = require('fs');
const { createApp } = require('./server');

const leaf = (fact, op, value) => ({ fact, op, value });
const ATO2 = {
  when: { all: [leaf('f.mins_since_sim_swap', 'lte', 60), leaf('counterparty.is_new', 'eq', true),
    { any: [leaf('event.amount', 'gte', 50000), leaf('f.out_count_10m', 'gte', 1)] }] },
  decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true, stop: true,
};
const ATO3 = {
  when: { all: [leaf('f.failed_logins_45m', 'gte', 2), leaf('f.mins_since_sim_swap', 'lte', 60)] },
  decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false, stop: false,
};
const compile = async (rs) => ({
  default: rs.default,
  rules: rs.rules.map((r) => ({ ...r, ...(r.id === 'R-ATO-02' ? ATO2 : ATO3) })),
});

const customer = { id: 'C-1', segment: 'SALARIED', age_band: '26-35', account_age_days: 100, last_active_days: 1, avg_monthly_out: 1000, home_geo: 'Rajshahi' };
const ts = (m) => `2026-12-10T22:${String(m).padStart(2, '0')}:00+06:00`;
const event = (seq, type, extra = {}) => ({ session_id: 'X', seq, type, ts: ts(seq), received_at: ts(seq), ...extra });
const start = event(1, 'SESSION_START', {
  config: { night_start: ts(0), night_end: ts(59), hold_capacity_per_hour: 5, gap_timeout_ms: 200,
    accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 1000 }], rules: { version: 'v', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] } },
});
const bill = (seq, amount) => event(seq, 'BILL_PAY', { customer, account_id: 'A-1', amount, biller_category: 'GAS' });

(async () => {
  const file = process.argv[2];
  if (file) {
    const app = createApp(compile);
    const night = JSON.parse(fs.readFileSync(file, 'utf8'));
    let waiting = [];
    let passed = 0;
    const verify = async (d, p) => {
      const got = await p;
      const body = { ...got.body };
      const want = { ...d.body };
      delete body.explanation; delete want.explanation;
      assert.deepStrictEqual({ status: got.status, body }, { status: d.status, body: want }, 'seq ' + d.event.seq);
      passed++;
    };
    for (const d of night.deliveries) {
      const p = app.decide(JSON.stringify(d.event));
      if (d.wave === 'seq') { await Promise.all(waiting); waiting = []; await verify(d, p); }
      else waiting.push(verify(d, p));
    }
    await Promise.all(waiting);
    console.log(`Night 0: ${passed}/${night.deliveries.length} responses match`);
  }

  const app = createApp(compile);
  const send = async (e) => app.decide(typeof e === 'string' ? e : JSON.stringify(e));
  assert.strictEqual((await send('{bad')).body.error, 'MALFORMED_JSON');
  assert.strictEqual((await send(bill(2, 10))).body.error, 'UNKNOWN_SESSION');
  assert.strictEqual((await send(start)).status, 200);
  assert.strictEqual((await send(bill(2, 0))).body.error, 'INVALID_FIELD');
  assert.strictEqual((await send(bill(2, 100))).body.balance_after, 900);
  assert.strictEqual((await send(bill(2, 100))).body.balance_after, 900);
  assert.strictEqual((await send(bill(2, 101))).body.error, 'PAYLOAD_MISMATCH');
  assert.strictEqual((await send(bill(4, 100))).body.balance_after, 800); // seq 3 never comes
  assert.strictEqual((await send(bill(3, 100))).body.error, 'STALE_SEQ');
  assert.deepStrictEqual((await send(bill(5, 5000))).body.reason_codes, ['INSUFFICIENT_FUNDS']);
  const [b, a] = await Promise.all([send(bill(7, 100)), send(bill(6, 100))]);
  assert.deepStrictEqual([a.body.balance_after, b.body.balance_after], [700, 600]);
  console.log('Engine checks passed');
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
