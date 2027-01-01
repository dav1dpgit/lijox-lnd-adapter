// push-key-off.test.js — 0.163.3 (2026-12-31 — DP 21:55 "for now we disable all pushkeys at the adapter level", 21:59
// "Agreed … Go"). THE RULE: the whole Push Key rail is OFF unless PUSH_KEY_ENABLED=true. Off: a quote, a lock, a
// receivable answer, a claim and a delivery asked by another provider's wallet are each refused where they come in,
// before LND is asked anything and before the registry is written. What is already under way runs to its end.
//   a  off unless the setting says true: the five requests, what LND and the registry saw, the provider's record
//   b  under way when the switch goes off (an update): status, void, the window's end, a delivery in flight, a paid claim
//   c  on: the rail serves as before
//   d  the source: the refusal is the first statement of each of the five branches, and of no other
// Every money check ends on what this box paid out against what it collected.
// Run: node push-key-off.test.js
'use strict';
const crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path');
const { createPushRail } = require('./push.js');
const railSrc = fs.readFileSync(__dirname + '/push.js', 'utf8');
const src = fs.readFileSync(__dirname + '/lij-adapter.js', 'utf8');
let passed = 0, failed = 0;
const t = (n, ok, extra) => { if (ok) { passed++; console.log('  ok · ' + n); } else { failed++; console.log('  FAIL · ' + n + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); } };
const sha = (h) => crypto.createHash('sha256').update(Buffer.from(h, 'hex')).digest('hex');
const spin = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const A = '02' + 'aa'.repeat(32), B = '03' + 'bb'.repeat(32), LSP = '03' + '11'.repeat(32), FAR = '02' + '22'.repeat(32);
const AMT = 500000;
const ON = { PUSH_KEY_ENABLED: 'true' }, OFF = {};

// ── one box (the stand-in of hold-cancel.test.js, with the settings passed in and every LND call written down) ──
function box(env, o = {}) {
  const b = { clock: 1_798_770_000_000, q: [], inv: {}, paid: 0, sends: 0, gates: {}, online: true, payments: o.payments || [], logs: [], asked: [], dir: o.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'pko-')) };
  b.timers = { set: (fn, ms) => { const x = { fn, at: b.clock + ms }; b.q.push(x); return x; }, clear: (x) => { const i = b.q.indexOf(x); if (i >= 0) b.q.splice(i, 1); } };
  b.adv = async (ms) => { const u = b.clock + ms; for (;;) { const d = b.q.filter((x) => x.at <= u).sort((x, y) => x.at - y.at)[0]; if (!d) break; b.clock = Math.max(b.clock, d.at); b.q.splice(b.q.indexOf(d), 1); d.fn(); await spin(); } b.clock = u; await spin(); };
  b.hold = (k) => { let open; const p = new Promise((r) => { open = r; }); b.gates[k] = { p, open: () => { delete b.gates[k]; open(); } }; };
  const at = async (k) => { if (b.gates[k]) await b.gates[k].p; };
  b.pre = o.pre || crypto.randomBytes(32).toString('hex'); b.hash = sha(b.pre);
  b.lndGet = async (p) => {
    b.asked.push('GET ' + p.split('?')[0].replace(/[0-9a-f]{64}.*/, '<hash>'));
    if (p.startsWith('/v1/payreq/')) return { payment_hash: b.hash, num_msat: String(AMT * 1000), destination: FAR };
    if (p.startsWith('/v1/payments')) return { payments: b.payments.map((x, i) => ({ ...x, payment_index: String(i + 1) })).reverse(), first_index_offset: '1', last_index_offset: String(b.payments.length) };
    if (p.startsWith('/v1/invoice/')) return b.inv[p.slice(12)] || { code: 5, message: 'not found' };
    throw new Error('unexpected GET ' + p);
  };
  b.lndPost = async (p, x) => {
    b.asked.push('POST ' + p);
    if (p === '/v2/invoices/hodl') { b.inv[Buffer.from(x.hash, 'base64').toString('hex')] = { state: 'OPEN' }; return { payment_request: 'lnbc1x' }; }
    if (p === '/v2/invoices/cancel') { const i = b.inv[Buffer.from(x.payment_hash, 'base64').toString('hex')]; if (i.state === 'SETTLED') return { code: 2, message: 'invoice already settled' }; i.state = 'CANCELED'; return {}; }
    if (p === '/v2/invoices/settle') { const h = sha(Buffer.from(x.preimage, 'base64').toString('hex')); if (b.inv[h].state === 'CANCELED') return { code: 2, message: 'invoice already canceled' }; b.inv[h].state = 'SETTLED'; return {}; }
    if (p === '/v2/router/send') { if (!x.payment_request) return {}; b.sends++; await at('pay'); b.paid += AMT; return { result: { status: 'SUCCEEDED', payment_preimage: b.pre, fee_msat: '0' } }; }
    if (p === '/v1/verifymessage') return { valid: true, pubkey: String(x.signature).slice(4) };
    throw new Error('unexpected POST ' + p);
  };
  b.deliver = async ({ amountMsat }) => { b.sends++; await at('pay'); b.paid += Number(amountMsat) / 1000; return { kind: 'attempt', attempt: { status: 'SUCCEEDED', preimage: b.pre }, innerMsat: Number(amountMsat), feeMsat: 0 }; };
  b.rail = createPushRail({ dataDir: b.dir, env, now: () => b.clock, timers: b.timers, log: (m) => b.logs.push(m), localPubkey: () => LSP, lndGet: b.lndGet, lndPost: b.lndPost, deliverToWallet: b.deliver,
    walletReceivable: async () => ({ ok: true, mode: 'channel', fee_msat: '0' }), senderHtlc: async () => ({ ok: true }), isPeerConnected: async () => b.online,
    sendWakePush: async () => {}, authOk: () => true, buildPublicHints: async () => [], plRecord() {}, leaseTouch() {}, touchWalletActive() {} });
  const ask = (method) => (p, x) => new Promise((res) => b.rail.handle({ headers: {}, url: p }, {}, p.split('?')[0], method, 'x', async () => x, (_r, d, s) => res({ s: s || 200, d })));
  b.call = ask('POST'); b.get = ask('GET');
  b.s = () => Math.floor(b.clock / 1000);
  b.lockAsk = (win = 3600) => b.call('/push/lock', { client_pubkey: A, hash: b.hash, amount_sats: AMT, expiry: b.s() + win });
  b.lock = async (win = 3600) => { await b.lockAsk(win); b.inv[b.hash].state = 'ACCEPTED'; await b.adv(1000); };
  b.claim = (who = B) => b.call('/push/claim', { client_pubkey: who, hash: b.hash, secret: 'cd'.repeat(32) });
  b.claimFar = () => b.call('/push/claim', { client_pubkey: B, hash: b.hash, secret: 'cd'.repeat(32), amount_sats: AMT, expiry: b.s() + 7200 });
  b.far = () => b.call('/push/deliver', { client_pubkey: B, hash: b.hash, bolt11: 'lnbcfar' });
  b.void_ = () => b.call('/push/void', { client_pubkey: A, hash: b.hash, ts: b.s(), signature: 'sig:' + A });
  b.got = () => ((b.inv[b.hash] || {}).state === 'SETTLED' ? AMT : 0);
  b.even = () => b.paid === b.got();
  b.st = () => ({ paid: b.paid, got: b.got(), sends: b.sends, out: (b.rail._reg().out[b.hash] || {}).status, in: (b.rail._reg().in[b.hash] || {}).status, inv: (b.inv[b.hash] || {}).state });
  b.money = () => b.asked.filter((a) => /hodl|router\/send|settle|cancel|payreq/.test(a));
  return b;
}
const refused = (r) => r.s === 409 && r.d && r.d.ok === false && r.d.error === 'push_key_off';
// the same folder, started again with other settings — an update, or a changed setting and a restart
const again = (b, env, o = {}) => { const d = box(env, Object.assign({ dir: b.dir, pre: b.pre }, o)); d.clock = b.clock; d.inv = b.inv; return d; };

let finished = false; process.on('exit', (c) => { if (!finished && !c) { console.log('FAIL · push-key-off · the run did not reach its end'); process.exitCode = 1; } });
(async () => {
  // ── a. off unless the setting says true ──
  { const b = box(OFF);
    const q = await b.get('/push/quote?amount_sats=1000'); t('a1 no setting: a quote is refused (push_key_off)', refused(q), q);
    const rx = await b.get('/push/receivable?client_pubkey=' + B + '&amount_sats=1000'); t('a2 … the receivable answer is refused', refused(rx), rx);
    const l = await b.lockAsk(); t('a3 … a lock is refused', refused(l), l);
    const c = await b.claimFar(); t('a4 … a claim of a key locked at another provider is refused', refused(c), c);
    const c2 = await b.claim(); t('a5 … a claim with no amount (a key thought to be locked here) is refused', refused(c2), c2);
    const d = await b.far(); t('a6 … a delivery asked by another provider\'s wallet is refused', refused(d), d);
    t('a7 … LND was asked nothing for any of them', b.asked.length === 0, b.asked);
    t('a8 … the registry holds no record, and nothing was paid', Object.keys(b.rail._reg().out).length === 0 && Object.keys(b.rail._reg().in).length === 0 && b.paid === 0 && b.sends === 0, b.st());
    const cap = b.rail.capability;
    t('a9 the provider\'s record: holder, claim and cross_provider are false', cap.holder === false && cap.claim === false && cap.cross_provider === false, cap);
    t('a10 … the record keeps its fields: the same eight as a rail that is on, no new one', Object.keys(cap).length === 8 && Object.keys(cap).sort().join() === Object.keys(box(ON).rail.capability).sort().join(), Object.keys(cap));
    await b.rail.probeKey(); t('a11 … cross_provider stays false after the key probe found every right', b.rail.capability.cross_provider === false && b.rail.capability.missing_rpcs.length === 0, b.rail.capability);
    t('a12 settings say enabled: false', b.rail.settings().enabled === false, b.rail.settings());
    b.rail.bootResume(); await spin(); t('a13 the start writes one line that says OFF', b.logs.filter((m) => /\[PUSH-KEY\] OFF on this provider/.test(m)).length === 1, b.logs);
  }
  for (const [v, want] of [['true', true], ['TRUE', true], [' true ', true], ['', false], ['false', false], ['1', false], ['on', false], ['yes', false], ['0', false], ['True!', false]]) {
    const b = box({ PUSH_KEY_ENABLED: v }); const q = await b.get('/push/quote?amount_sats=1000');
    t('a14 PUSH_KEY_ENABLED=' + JSON.stringify(v) + ' → ' + (want ? 'on' : 'off'), b.rail.settings().enabled === want && (want ? q.d.ok === true : refused(q)), q);
  }

  // ── b. under way when the switch goes off ──
  { const b = box(ON); await b.lock(); t('b0 (on) a key is locked', b.st().out === 'locked' && b.st().inv === 'ACCEPTED', b.st());
    const d = again(b, OFF); d.rail.bootResume(); await spin();
    const s = await d.get('/push/status/' + b.hash); t('b1 off after a restart: the status of the locked key is still answered', s.s === 200 && s.d.ok === true && s.d.status === 'locked', s);
    const m0 = d.asked.length;
    const c = await d.claim(); t('b2 … a claim of it on this provider is refused; nothing is paid, LND is asked nothing and it stays locked', refused(c) && d.paid === 0 && d.sends === 0 && d.asked.length === m0 && d.st().out === 'locked', d.st());
    const n0 = d.asked.length;   // the start's key probe asked LND two things (a made-up invoice, an empty send); nothing after it may
    const f = await d.far(); t('b3 … a delivery of it asked by another provider\'s wallet is refused; nothing is paid and LND is asked nothing', refused(f) && d.paid === 0 && d.sends === 0 && d.asked.length === n0, { st: d.st(), asked: d.asked.slice(n0) });
    const v = await d.void_(); t('b4 … the sender cancels it: the hold goes back, nothing was paid', v.s === 200 && v.d.status === 'void' && d.inv[b.hash].state === 'CANCELED' && d.paid === 0 && d.even(), { v, st: d.st() });
  }
  { const b = box(ON); await b.lock(3600); const d = again(b, OFF); d.rail.bootResume(); await spin(); await d.adv(3700 * 1000);
    t('b5 off: the window of a locked key ends — the hold goes back to its sender', d.st().out === 'returned' && d.inv[b.hash].state === 'CANCELED' && d.paid === 0 && d.even(), d.st()); }
  { const b = box(ON); await b.lock(); b.hold('pay'); b.claim(); await spin();
    t('b6 (on) a delivery of a claim is under way', b.sends === 1 && b.st().out === 'locked', b.st());
    const d = again(b, OFF, { payments: [{ payment_hash: b.hash, status: 'SUCCEEDED', payment_preimage: b.pre, creation_date: String(b.s()), fee_msat: '0' }] }); d.paid = AMT;   // LND went on and paid while the adapter was down
    d.rail.bootResume(); await d.adv(200000);
    t('b6b off after a restart in the middle of it: LND is asked, the payment it made is collected', d.st().out === 'taken' && d.inv[b.hash].state === 'SETTLED' && d.even(), d.st()); }
  { const b = box(ON); await b.claimFar(); t('b7 (on) a claim of a key locked at another provider: its invoice is made', b.st().in === 'reserved' && b.st().inv === 'OPEN', b.st());
    b.inv[b.hash].state = 'ACCEPTED';   // the other provider paid it
    const d = again(b, OFF); d.rail.bootResume(); await d.adv(9000);
    t('b7b off after a restart: the claim the other provider already paid is delivered and collected', d.paid === AMT && d.even() && d.st().in === 'settled', d.st());
    const cs = await d.get('/push/claim-status/' + b.hash + '?client_pubkey=' + B); t('b7c … and its claim-status is still answered', cs.s !== 409 && !(cs.d && cs.d.error === 'push_key_off'), cs); }
  { const b = box(ON); await b.claimFar(); const d = again(b, OFF); d.rail.bootResume(); await spin(); const c = await d.claimFar();
    t('b8 off: asking again for a claim invoice that nobody has paid is refused', refused(c) && d.paid === 0, { c, st: d.st() }); }

  // ── c. on: as before ──
  { const b = box(ON);
    const q = await b.get('/push/quote?amount_sats=1000'); t('c1 on: a quote is answered', q.s === 200 && q.d.ok === true && q.d.amount_msat === '1000000', q);
    const cap = b.rail.capability; t('c2 … the record says holder and claim', cap.holder === true && cap.claim === true && cap.cross_provider === true && b.rail.settings().enabled === true, cap);
    await b.lock(); t('c3 … a lock is made and held', b.st().out === 'locked', b.st());
    const c = await b.claim(); await b.adv(2000); t('c4 … a claim on this provider is paid and collected', c.d.ok === true && b.paid === AMT && b.even() && b.st().out === 'taken', { c, st: b.st() });
    b.rail.bootResume(); await spin(); t('c5 … the start writes no OFF line', !b.logs.some((m) => /OFF on this provider/.test(m)), b.logs.slice(-3)); }
  { const b = box(ON); await b.lock(); const f = await b.far(); await b.adv(2000); t('c6 on: a delivery through another provider is paid and collected', f.d.ok === true && b.paid === AMT && b.even() && b.st().out === 'taken', { f, st: b.st() }); }

  // ── d. the source ──
  const LINE = "if (!ENABLED) return j(OFF(), 409);";
  const firstOf = (head) => { const i = railSrc.indexOf(head); if (i < 0) return null; return railSrc.slice(i + head.length).trimStart().split('\n')[0].trim(); };
  for (const [n, head] of [['quote', "if (method === 'GET' && pathname === '/push/quote') {"], ['receivable', "if (method === 'GET' && pathname === '/push/receivable') {"], ['lock', "if (pathname === '/push/lock') {"], ['claim', "if (pathname === '/push/claim') {"], ['deliver', "if (pathname === '/push/deliver') {"]])
    t('d1 ' + n + ': the refusal is the first statement of its branch', String(firstOf(head)).startsWith(LINE), firstOf(head));
  for (const [n, head] of [['status', "if (method === 'GET' && pathname.startsWith('/push/status/')) {"], ['note', "if (method === 'GET' && pathname.startsWith('/push/note/')) {"], ['claim-status', "if (method === 'GET' && pathname.startsWith('/push/claim-status/')) {"], ['void', "if (pathname === '/push/void') {"]])
    t('d2 ' + n + ': no refusal — it serves what is under way', firstOf(head) !== null && !String(firstOf(head)).startsWith(LINE), firstOf(head));
  t('d3 the refusal stands in five places and no more', railSrc.split(LINE).length - 1 === 5, railSrc.split(LINE).length - 1);
  t('d4 off unless the setting reads true — nothing else turns it on', railSrc.includes("const ENABLED = String(env.PUSH_KEY_ENABLED || 'false').trim().toLowerCase() === 'true';"));
  t('d5 the watchers and the window\'s end do not read the switch', !/ENABLED/.test(railSrc.slice(railSrc.indexOf('function armExpiry'), railSrc.indexOf('async function handle'))) || /capability\.cross_provider = ENABLED/.test(railSrc));
  { const body = railSrc.slice(railSrc.indexOf('function armExpiry'), railSrc.indexOf('async function handle')).replace(/capability\.cross_provider = ENABLED[^\n]*/g, '');
    t('d5b … between the window\'s end and the requests, only the key probe names it', !/\bENABLED\b/.test(body)); }
  t('d6 the Console\'s Settings name it', src.includes("row('Push Key', 'offered', 'PUSH_KEY_ENABLED', pushRail.settings().enabled ? 'true' : 'false'"));

  finished = true;
  console.log(`\n${failed ? 'FAIL' : 'PASS'} · push-key-off · ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log('FAIL · push-key-off · ' + (e && e.stack || e)); process.exit(1); });
