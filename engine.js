'use strict';
// Night Watch core: validation, features, rule evaluation, bank pipeline.

const OUT = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const IN = ['SALARY_CREDIT', 'REMITTANCE_IN'];
const DECISIONS = ['APPROVE', 'HOLD', 'DECLINE'];
const REASONS = ['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY', 'SOCIAL_ENGINEERING_SCAM', 'CARD_TESTING', 'DORMANT_REACTIVATION', 'NONE'];
const RANK = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

/* ---------- validation (also strips unlisted fields) ---------- */
const CUSTOMER = {
  id: 'str',
  segment: ['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL'],
  age_band: ['18-25', '26-35', '36-45', '46-59', '60+'],
  account_age_days: 'nat', last_active_days: 'nat', avg_monthly_out: 'nat', home_geo: 'str',
};
const MONEY = { customer: CUSTOMER, account_id: 'str', amount: 'pos' };
const RULESET = {
  version: 'str',
  default: { decision: DECISIONS, reason: REASONS },
  rules: [{ id: 'str', priority: 'int', enabled: 'bool', text: 'str' }],
};
const TYPES = {
  ANALYST_VERDICT: { ref_seq: 'pos', verdict: ['FRAUD', 'LEGIT'] },
  BENEFICIARY_ADD: { customer: CUSTOMER, beneficiary: { account_id: 'str', bank: 'str', name: 'str' } },
  BILL_PAY: { ...MONEY, biller_category: 'str' },
  CARD_TXN: { ...MONEY, card_id: 'str', merchant: { id: 'str', category: 'str', country: 'str' }, entry_mode: ['ONLINE', 'POS'] },
  DEVICE_CHANGE: { customer: CUSTOMER, old_device_id: 'str', new_device_id: 'str' },
  LOGIN: { customer: CUSTOMER, device_id: 'str', geo: 'str', success: 'bool' },
  MFS_CASHOUT: { ...MONEY, agent_id: 'str', geo: 'str', memo: 'optstr' },
  PASSWORD_RESET: { customer: CUSTOMER, device_id: 'str', method: 'str' },
  REMITTANCE_IN: { ...MONEY, source_country: 'str' },
  RULES_UPDATE: { rules: RULESET },
  SALARY_CREDIT: { ...MONEY, source: 'str' },
  SESSION_END: {},
  SESSION_START: {
    config: {
      night_start: 'ts', night_end: 'ts', hold_capacity_per_hour: 'nat', gap_timeout_ms: 'nat',
      accounts: [{ account_id: 'str', customer_id: 'str', balance: 'int' }],
      rules: RULESET,
    },
  },
  SIM_SWAP: { customer: CUSTOMER },
  TRANSFER: {
    ...MONEY, rail: ['NPSB', 'BEFTN', 'RTGS', 'INTERNAL'], device_id: 'str', geo: 'str',
    counterparty: { account_id: 'str', bank: 'str', name: 'str', first_seen: 'nulldate' },
    memo: 'optstr',
  },
};

class Invalid { constructor(code) { this.code = code; } }
const missing = () => { throw new Invalid('MISSING_FIELD'); };
const invalid = () => { throw new Invalid('INVALID_FIELD'); };
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}
function validTs(s) {
  const m = typeof s === 'string' && /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\+06:00$/.exec(s);
  return !!m && validDate(m[1]);
}

function check(value, spec) {
  if (spec === 'nulldate') {
    if (value === undefined) missing();
    if (value !== null && !validDate(value)) invalid();
    return value;
  }
  if (spec === 'optstr') {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') invalid();
    return value;
  }
  if (value === undefined || value === null) missing();
  if (typeof spec === 'string') {
    const ok = spec === 'str' ? typeof value === 'string'
      : spec === 'bool' ? typeof value === 'boolean'
        : spec === 'ts' ? validTs(value)
          : Number.isSafeInteger(value) && (spec === 'int' || (spec === 'nat' ? value >= 0 : value > 0));
    if (!ok) invalid();
    return value;
  }
  if (Array.isArray(spec)) {
    if (typeof spec[0] === 'string') { if (!spec.includes(value)) invalid(); return value; }
    if (!Array.isArray(value)) invalid();
    return value.map((v) => check(v, spec[0]));
  }
  if (!isObj(value)) invalid();
  const out = {};
  for (const k of Object.keys(spec)) out[k] = check(value[k], spec[k]);
  return out;
}

// returns { event } or { error }
function validate(raw) {
  try {
    const env = check(raw, { session_id: 'str', seq: 'pos', type: 'str', ts: 'ts', received_at: 'ts' });
    if (!Object.prototype.hasOwnProperty.call(TYPES, env.type)) return { error: 'UNKNOWN_TYPE' };
    const body = check(raw, TYPES[env.type]);
    if (env.type === 'SESSION_START' && env.seq !== 1) invalid();
    return { event: { ...env, ...body, t: Date.parse(env.ts) } };
  } catch (e) {
    if (e instanceof Invalid) return { error: e.code };
    throw e;
  }
}

/* ---------- features ---------- */
const acct = (e) => e.account_id;
const cust = (e) => e.customer && e.customer.id;
const card = (e) => e.card_id;
const dev = (e) => e.device_id;
const payee = (e) => e.counterparty && e.counterparty.account_id;
const amount = (e) => e.amount;
const failed = (e) => e.success === false;
const F = {};
const def = (name, kind, types, key, win, extra = {}) => { F['f.' + name] = { kind, types, key, win, ...extra }; };
const T = ['TRANSFER'], C = ['CARD_TXN'], M = ['MFS_CASHOUT'], L = ['LOGIN'];

def('agents_90m', 'distinct', M, acct, 90, { val: (e) => e.agent_id, inc: true });
def('bills_20m', 'count', ['BILL_PAY'], acct, 20);
def('card_30m', 'count', C, card, 30);
def('card_cnt_5m', 'count', C, card, 5);
def('card_count_10m', 'count', C, card, 10);
def('card_max_120m', 'max', C, card, 120, { inc: true });
def('card_max_30m', 'max', C, card, 30);
def('card_txn_15m', 'count', C, card, 15);
def('cash_count_60m', 'count', M, cust, 60);
def('cash_max_45m', 'max', M, acct, 45);
def('cashouts_10m', 'count', M, acct, 10);
def('cp_senders_30m', 'distinct', T, payee, 30, { val: acct, inc: true });
def('cust_amt_60m', 'sum', ['TRANSFER', 'LOGIN'], cust, 60);
def('dev_big_60m', 'count', ['TRANSFER', 'MFS_CASHOUT'], dev, 60, { filter: (e) => e.amount >= 10000 });
def('dev_fail_30m', 'count', L, dev, 30, { filter: failed });
def('dev_people_60m', 'distinct', ['LOGIN', 'TRANSFER'], dev, 60, { val: cust });
def('devices_60m', 'distinct', L, cust, 60, { val: dev });
def('failed_25m', 'count', L, cust, 25, { filter: failed });
for (const n of [20, 30, 45, 60]) def(`failed_logins_${n}m`, 'count', L, cust, n, { filter: failed });
def('last_memo', 'latest', T, acct, null, { val: (e) => e.memo });
def('last_out_memo', 'latest', ['TRANSFER', 'MFS_CASHOUT'], acct, null, { val: (e) => e.memo });
def('last_reset_method', 'latest', ['PASSWORD_RESET'], cust, null, { val: (e) => e.method });
def('mins_since_device_change', 'since', ['DEVICE_CHANGE'], cust, null);
def('mins_since_fail', 'since', L, cust, null, { filter: failed });
def('mins_since_login', 'since', L, cust, null, { filter: (e) => e.success === true });
def('mins_since_out', 'since', OUT, acct, null);
def('mins_since_reset', 'since', ['PASSWORD_RESET'], cust, null);
def('mins_since_sim_swap', 'since', ['SIM_SWAP'], cust, null);
def('new_device', 'latest', ['DEVICE_CHANGE'], cust, null, { val: (e) => e.new_device_id });
def('out_cnt_60m', 'count', OUT, acct, 60);
for (const n of [10, 15, 20, 25, 30]) def(`out_count_${n}m`, 'count', OUT, acct, n);
def('out_new_sum_90m', 'sum', T, acct, 90, { filter: (e) => e.counterparty.first_seen == null });
def('out_sum_30m_inc', 'sum', OUT, acct, 30, { inc: true });
for (const n of [15, 30, 60, 90]) def(`out_sum_${n}m`, 'sum', OUT, acct, n);
def('payers_60m', 'distinct', T, payee, 60, { val: acct });
def('senders_15m', 'distinct', T, payee, 15, { val: acct, inc: true });
def('senders_to_cp_60m', 'distinct', T, payee, 60, { val: acct, inc: true });
def('small_card_10m', 'count', C, card, 10, { filter: (e) => e.amount <= 100 });
def('tr_max_60m', 'max', T, acct, 60);

function feature(name, ev, history) {
  const d = F[name];
  const k = d.key(ev);
  if (k === undefined || k === null) return null;
  const ok = (h) => d.types.includes(h.type) && (!d.filter || d.filter(h));
  const hits = history.filter((h) => ok(h) && d.key(h) === k && (d.win === null || ev.t - h.t <= d.win * 60000));
  if (d.inc && ok(ev)) hits.push(ev);
  const last = hits[hits.length - 1];
  switch (d.kind) {
    case 'count': return hits.length;
    case 'distinct': return new Set(hits.map(d.val).filter((v) => v != null).map((v) => JSON.stringify(v))).size;
    case 'sum': return hits.reduce((s, h) => s + (amount(h) || 0), 0);
    case 'max': { const a = hits.map(amount).filter((v) => v != null); return a.length ? Math.max(...a) : null; }
    case 'since': return last ? Math.floor((ev.t - last.t) / 60000) : null;
    default: return last ? (d.val(last) ?? null) : null;
  }
}

/* ---------- facts ---------- */
const EVENT_FIELDS = new Set(('type amount account_id customer.id customer.segment customer.age_band customer.account_age_days ' +
  'customer.last_active_days customer.avg_monthly_out customer.home_geo geo device_id rail memo counterparty.account_id ' +
  'counterparty.bank counterparty.name counterparty.first_seen agent_id card_id merchant.id merchant.category merchant.country ' +
  'entry_mode biller_category source source_country success old_device_id new_device_id method beneficiary.account_id ' +
  'beneficiary.bank beneficiary.name ref_seq verdict').split(' '));

const BUILTIN = {
  'account.balance': (ev, s) => s.balances.get(ev.account_id),
  'txn.hour': (ev) => Number(ev.ts.slice(11, 13)),
  'txn.geo_is_home': (ev) => (ev.geo === undefined ? null : ev.geo === ev.customer.home_geo),
  'txn.amount_pct_of_monthly_avg': (ev) => Math.floor((ev.amount * 100) / Math.max(1, ev.customer.avg_monthly_out)),
  'counterparty.is_new': (ev) => (ev.type === 'TRANSFER' ? ev.counterparty.first_seen === null : null),
  'counterparty.first_seen_days': (ev) => {
    if (ev.type !== 'TRANSFER' || ev.counterparty.first_seen === null) return null;
    return Math.round((Date.parse(ev.ts.slice(0, 10)) - Date.parse(ev.counterparty.first_seen)) / 86400000);
  },
  'counterparty.confirmed_fraud': (ev, s) => (ev.type === 'TRANSFER' ? s.fraudPayees.has(ev.counterparty.account_id) : null),
  'counterparty.mins_since_beneficiary_add': (ev, s) => {
    if (ev.type !== 'TRANSFER') return null;
    for (let i = s.history.length - 1; i >= 0; i--) {
      const h = s.history[i];
      if (h.type === 'BENEFICIARY_ADD' && h.customer.id === ev.customer.id && h.beneficiary.account_id === ev.counterparty.account_id) {
        return Math.floor((ev.t - h.t) / 60000);
      }
    }
    return null;
  },
};
const isDerived = (name) => Object.prototype.hasOwnProperty.call(BUILTIN, name) || Object.prototype.hasOwnProperty.call(F, name);
const KNOWN_FACTS = [...[...EVENT_FIELDS].map((f) => 'event.' + f), ...Object.keys(BUILTIN), ...Object.keys(F)];

function factValue(name, ev, s) {
  if (name.startsWith('event.')) {
    const path = name.slice(6);
    if (!EVENT_FIELDS.has(path)) return null;
    return path.split('.').reduce((o, k) => (isObj(o) ? o[k] : null), ev) ?? null;
  }
  if (Object.prototype.hasOwnProperty.call(BUILTIN, name)) return BUILTIN[name](ev, s) ?? null;
  if (Object.prototype.hasOwnProperty.call(F, name)) return feature(name, ev, s.history);
  return null;
}

/* ---------- conditions ---------- */
const norm = (x) => x.normalize('NFC').toLowerCase();
function evaluate(c, get) {
  if (c.all) return c.all.every((x) => evaluate(x, get));
  if (c.any) return c.any.some((x) => evaluate(x, get));
  if (c.not) return !evaluate(c.not, get);
  const v = get(c.fact);
  const w = c.value;
  if (c.op === 'is_missing') return v === null;
  if (v === null) return false;
  switch (c.op) {
    case 'eq': return typeof v === typeof w && v === w;
    case 'neq': return typeof v === typeof w && v !== w;
    case 'gt': return typeof v === 'number' && typeof w === 'number' && v > w;
    case 'gte': return typeof v === 'number' && typeof w === 'number' && v >= w;
    case 'lt': return typeof v === 'number' && typeof w === 'number' && v < w;
    case 'lte': return typeof v === 'number' && typeof w === 'number' && v <= w;
    case 'in': return Array.isArray(w) && w.includes(v);
    case 'not_in': return Array.isArray(w) && !w.includes(v);
    case 'contains_any': return typeof v === 'string' && Array.isArray(w) && w.some((x) => typeof x === 'string' && norm(v).includes(norm(x)));
    default: return false;
  }
}
function factNames(c, set) {
  if (c.all || c.any) (c.all || c.any).forEach((x) => factNames(x, set));
  else if (c.not) factNames(c.not, set);
  else set.add(c.fact);
  return set;
}

function runRules(ruleset, ev, s) {
  const cache = new Map();
  const get = (name) => { if (!cache.has(name)) cache.set(name, factValue(name, ev, s)); return cache.get(name); };
  const rules = ruleset.rules.filter((r) => r.enabled && r.when)
    .sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const facts = {};
  for (const r of rules) for (const n of factNames(r.when, new Set())) if (isDerived(n)) facts[n] = get(n);
  const matched = [];
  for (const r of rules) {
    if (!evaluate(r.when, get)) continue;
    matched.push(r);
    if (r.stop) break;
  }
  // The statement does not say how several matched rules combine. Assumption:
  // the strictest decision wins; reasons come from the rules with that decision
  // (set REASON_MODE=all to list the reasons of every matched rule instead).
  let decision = ruleset.default.decision;
  let reasons = [ruleset.default.reason];
  if (matched.length) {
    decision = matched.reduce((d, r) => (RANK[r.decision] > RANK[d] ? r.decision : d), 'APPROVE');
    const from = process.env.REASON_MODE === 'all' ? matched : matched.filter((r) => r.decision === decision);
    reasons = [...new Set(from.map((r) => r.reason))];
    if (reasons.length > 1) reasons = reasons.filter((x) => x !== 'NONE');
  }
  return { decision, reasons, matched, facts };
}

/* ---------- bank pipeline ---------- */
const ack = () => ({ decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });

function newNight(config) {
  return {
    capacity: config.hold_capacity_per_hour,
    balances: new Map(config.accounts.map((a) => [a.account_id, a.balance])),
    frozen: new Set(), holds: new Map(), holdsPerHour: new Map(), fraudPayees: new Set(),
    history: [], bySeq: new Map(), rules: null,
  };
}

const credit = (s, account, amt) => s.balances.set(account, s.balances.get(account) + amt);

function moneyOut(s, ev) {
  const id = ev.account_id;
  const balance = s.balances.get(id);
  const done = (decision, reasons, matched, actions, why, facts) => ({
    decision, reason_codes: reasons, matched_rules: matched, actions,
    balance_after: s.balances.get(id), ...(facts ? { facts } : {}), explanation: why,
  });
  if (s.frozen.has(id)) return done('DECLINE', ['ACCOUNT_FROZEN'], [], [], 'The account is frozen.');
  if (balance < ev.amount) return done('DECLINE', ['INSUFFICIENT_FUNDS'], [], [], 'Available balance is lower than the amount.');

  const r = runRules(s.rules, ev, s);
  let { decision, reasons } = r;
  const hour = ev.ts.slice(0, 13);
  if (decision === 'HOLD' && (s.holdsPerHour.get(hour) || 0) >= s.capacity) {
    decision = 'APPROVE';
    reasons = ['HOLD_CAPACITY_EXCEEDED'];
  }
  const actions = [];
  if (decision === 'DECLINE' && r.matched.some((m) => m.decision === 'DECLINE' && m.freeze)) {
    actions.push({ type: 'FREEZE', account_id: id });
    s.frozen.add(id);
  }
  const target = ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' ? ev.counterparty.account_id : null;
  if (decision === 'APPROVE') {
    credit(s, id, -ev.amount);
    if (target) credit(s, target, ev.amount);
  } else if (decision === 'HOLD') {
    credit(s, id, -ev.amount);
    s.holds.set(ev.seq, { account: id, amount: ev.amount, target });
    s.holdsPerHour.set(hour, (s.holdsPerHour.get(hour) || 0) + 1);
  }
  const ids = r.matched.map((m) => m.id);
  const why = `${decision}: ${ids.length ? 'matched ' + ids.join(', ') : 'no rule matched, default applied'}` +
    ` (${reasons.join(', ')}). Facts: ${JSON.stringify(r.facts)}`;
  return done(decision, reasons, ids, actions, why, r.facts);
}

// Handles every event type except SESSION_START / RULES_UPDATE (those compile rules first).
function apply(s, ev) {
  let res = ack();
  if (OUT.includes(ev.type)) res = moneyOut(s, ev);
  else if (IN.includes(ev.type)) {
    credit(s, ev.account_id, ev.amount);
    res = {
      decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [],
      balance_after: s.balances.get(ev.account_id), explanation: 'Incoming money is always credited.',
    };
  } else if (ev.type === 'ANALYST_VERDICT') {
    const ref = s.bySeq.get(ev.ref_seq);
    const hold = s.holds.get(ev.ref_seq);
    if (hold) {
      if (ev.verdict === 'FRAUD') credit(s, hold.account, hold.amount);
      else if (hold.target) credit(s, hold.target, hold.amount);
      s.holds.delete(ev.ref_seq);
    }
    if (ref && ref.type === 'TRANSFER' && ev.verdict === 'FRAUD') s.fraudPayees.add(ref.counterparty.account_id);
  }
  s.history.push(ev);
  s.bySeq.set(ev.seq, ev);
  return res;
}

module.exports = { validate, apply, newNight, ack, evaluate, KNOWN_FACTS, DECISIONS, REASONS, IN, OUT };
