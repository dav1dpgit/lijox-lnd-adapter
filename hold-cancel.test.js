// hold-cancel.test.js — 0.163.1 (2026-12-31: on a live box a wallet voided its own Push Key locks while its claims of them
// were being paid; the box paid and could collect nothing). THE RULE: a hold is either being paid on or being cancelled,
// never both. Every check below ends on the money: what this box paid out against what it collected.
//   p  Push Key, the sender's side — the void against the claim, in every order, this provider and another
//   c  Push Key, the claim's side — the claim window's end against the delivery
//   r  a stop in the middle of a delivery; LND's payment list long, or not readable
//   a  a Lightning address' hold (the functions lifted from lij-adapter.js) — the hold's end, Payment holding "Off", a stop
// Run: node hold-cancel.test.js
'use strict';
const crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path');
const { createPushRail } = require('./push.js');
const src = fs.readFileSync(__dirname + '/lij-adapter.js', 'utf8');
let passed = 0, failed = 0;
const t = (n, ok, extra) => { if (ok) { passed++; console.log('  ok · ' + n); } else { failed++; console.log('  FAIL · ' + n + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); } };
const sha = (h) => crypto.createHash('sha256').update(Buffer.from(h, 'hex')).digest('hex');
const spin = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const A = '02' + 'aa'.repeat(32), B = '03' + 'bb'.repeat(32), LSP = '03' + '11'.repeat(32), FAR = '02' + '22'.repeat(32);
const AMT = 500000;

// ── one box: a counted clock, an LND that holds, settles and cancels, gates that keep one call waiting ──
function box(o = {}) {
  const b = { clock: 1_798_770_000_000, q: [], inv: {}, paid: 0, sends: 0, gates: {}, online: true, payments: o.payments || [], listError: null, logs: [], dir: o.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'hc-')) };
  b.timers = { set: (fn, ms) => { const x = { fn, at: b.clock + ms }; b.q.push(x); return x; }, clear: (x) => { const i = b.q.indexOf(x); if (i >= 0) b.q.splice(i, 1); } };
  b.adv = async (ms) => { const u = b.clock + ms; for (;;) { const d = b.q.filter((x) => x.at <= u).sort((x, y) => x.at - y.at)[0]; if (!d) break; b.clock = Math.max(b.clock, d.at); b.q.splice(b.q.indexOf(d), 1); d.fn(); await spin(); } b.clock = u; await spin(); };
  b.hold = (k) => { let open; const p = new Promise((r) => { open = r; }); b.gates[k] = { p, open: () => { delete b.gates[k]; open(); } }; };
  const at = async (k) => { if (b.gates[k]) await b.gates[k].p; };
  b.pre = o.pre || crypto.randomBytes(32).toString('hex'); b.hash = sha(b.pre);
  b.lndGet = async (p) => {
    if (p.startsWith('/v1/payreq/')) { await at('payreq'); return { payment_hash: b.hash, num_msat: String(AMT * 1000), destination: FAR }; }
    if (p.startsWith('/v1/payments')) { if (b.listError) return b.listError; const q = new URL(p, 'http://x').searchParams; const max = Number(q.get('max_payments') || 100), off = Number(q.get('index_offset') || 0); let l = b.payments.map((x, i) => ({ ...x, payment_index: String(i + 1) })).reverse(); if (off > 0) l = l.filter((x) => Number(x.payment_index) < off); l = l.slice(0, max); return { payments: l, first_index_offset: l.length ? l[l.length - 1].payment_index : '0' }; }
    if (p.startsWith('/v1/invoice/')) return b.inv[p.slice(12)] || { code: 5, message: 'not found' };
    throw new Error('unexpected GET ' + p);
  };
  b.lndPost = async (p, x) => {
    if (p === '/v2/invoices/hodl') { b.inv[Buffer.from(x.hash, 'base64').toString('hex')] = { state: 'OPEN' }; return { payment_request: 'lnbc1x' }; }
    if (p === '/v2/invoices/cancel') { await at('cancel'); const i = b.inv[Buffer.from(x.payment_hash, 'base64').toString('hex')]; if (i.state === 'SETTLED') return { code: 2, message: 'invoice already settled' }; i.state = 'CANCELED'; return {}; }
    if (p === '/v2/invoices/settle') { const h = sha(Buffer.from(x.preimage, 'base64').toString('hex')); if (b.inv[h].state === 'CANCELED') return { code: 2, message: 'invoice already canceled' }; if (b.inv[h].state === 'SETTLED') return { code: 2, message: 'invoice already settled' }; b.inv[h].state = 'SETTLED'; return {}; }
    if (p === '/v2/router/send') { if (!x.payment_request) return {}; b.sends++; await at('pay'); b.paid += AMT; return { result: { status: 'SUCCEEDED', payment_preimage: b.pre, fee_msat: '0' } }; }
    if (p === '/v1/verifymessage') return { valid: true, pubkey: String(x.signature).slice(4) };
    throw new Error('unexpected POST ' + p);
  };
  b.deliver = async ({ amountMsat }) => { b.sends++; await at('pay'); if (o.attempt) { const r = o.attempt(b); if (r) return r; } b.paid += Number(amountMsat) / 1000; return { kind: 'attempt', attempt: { status: 'SUCCEEDED', preimage: b.pre }, innerMsat: String(amountMsat), feeMsat: 0n, chan: {} }; };
  b.rail = createPushRail({ dataDir: b.dir, env: { PUSH_KEY_ENABLED: 'true' } /* 0.163.3: the rail is off unless switched on */, now: () => b.clock, timers: b.timers, log: (m) => b.logs.push(m), localPubkey: () => LSP, lndGet: b.lndGet, lndPost: b.lndPost, deliverToWallet: b.deliver,
    walletReceivable: async () => { await at('room'); return { ok: true, mode: 'channel', fee_msat: '0' }; }, senderHtlc: async () => { await at('lock'); return { ok: true }; }, isPeerConnected: async () => { await at('peer'); return b.online; },
    sendWakePush: async () => {}, authOk: () => true, buildPublicHints: async () => [], plRecord() {}, leaseTouch() {}, touchWalletActive() {} });
  b.call = (p, x) => new Promise((res) => b.rail.handle({ headers: {}, url: p }, {}, p, 'POST', 'x', async () => x, (_r, d, s) => res({ s: s || 200, d })));
  b.s = () => Math.floor(b.clock / 1000);
  b.lock = async (win = 3600) => { await b.call('/push/lock', { client_pubkey: A, hash: b.hash, amount_sats: AMT, expiry: b.s() + win }); b.inv[b.hash].state = 'ACCEPTED'; await b.adv(1000); };
  b.claim = (who = B) => b.call('/push/claim', { client_pubkey: who, hash: b.hash, secret: 'cd'.repeat(32) });
  b.far = () => b.call('/push/deliver', { client_pubkey: B, hash: b.hash, bolt11: 'lnbcfar' });
  b.void_ = () => b.call('/push/void', { client_pubkey: A, hash: b.hash, ts: b.s(), signature: 'sig:' + A });
  b.got = () => (b.inv[b.hash].state === 'SETTLED' ? AMT : 0);
  b.even = () => b.paid === b.got();
  b.st = () => ({ paid: b.paid, got: b.got(), out: (b.rail._reg().out[b.hash] || {}).status, in: (b.rail._reg().in[b.hash] || {}).status });
  return b;
}

let finished = false; process.on('exit', (c) => { if (!finished && !c) { console.log('FAIL · hold-cancel · the run did not reach its end'); process.exitCode = 1; } });
(async () => {
  // ── p. the void against the claim ──
  for (const where of ['this provider', 'another provider']) {
    const go = (b) => (where === 'this provider' ? b.claim() : b.far());
    { const b = box(); await b.lock(); const r = await go(b); t(`p1 ${where}: a claim alone is paid and collected`, r.s === 200 && b.paid === AMT && b.even() && b.st().out === 'taken', b.st()); const v = await b.void_(); t(`p1b ${where}: … and cannot be voided after`, v.s === 409 && b.inv[b.hash].state === 'SETTLED'); }
    { const b = box(); await b.lock(); b.hold('pay'); const c = go(b); await spin(); const v = await b.void_(); t(`p2 ${where}: a void while the claim is being paid is refused (409), the hold stays`, v.s === 409 && b.inv[b.hash].state === 'ACCEPTED', v); b.gates.pay.open(); await c; await b.adv(5000); t(`p2b ${where}: … paid and collected`, b.paid === AMT && b.even() && b.st().out === 'taken', b.st()); }
    for (const gate of (where === 'this provider' ? ['room', 'lock', 'peer'] : ['lock', 'payreq'])) { const b = box(); await b.lock(); b.hold(gate); const c = go(b); await spin(); const v = await b.void_(); if (b.gates[gate]) b.gates[gate].open(); const r = await c; await b.adv(5000); t(`p3 ${where}: voided while the claim is still at its checks (${gate}) — the void stands, nothing is paid`, v.s === 200 && r.s === 409 && b.paid === 0 && b.sends === 0 && b.even() && b.st().out === 'void', { v, r, st: b.st() }); }
    { const b = box(); await b.lock(); b.hold('cancel'); const v = b.void_(); await spin(); const r = await go(b); b.gates.cancel.open(); const vr = await v; await b.adv(5000); t(`p4 ${where}: a claim while the cancel is on its way to LND is refused, nothing is paid`, r.s === 409 && vr.s === 200 && b.paid === 0 && b.sends === 0 && b.st().out === 'void', { r, vr, st: b.st() }); }
    { const b = box(); await b.lock(); b.hold('cancel'); const v1 = b.void_(); await spin(); const v2 = await b.void_(); b.gates.cancel.open(); await v1; t(`p5 ${where}: two voids at once — one cancel, the second is told to wait`, v2.s === 409 && b.st().out === 'void', v2); }
    { const b = box(); await b.lock(600); b.hold('cancel'); await b.adv(601000); const r = await go(b); if (b.gates.cancel) b.gates.cancel.open(); await b.adv(5000); t(`p6 ${where}: a claim as the window ends — nothing is paid`, r.s === 409 && b.paid === 0 && b.st().out === 'returned', { r, st: b.st() }); }
    { const b = box(); await b.lock(600); await b.adv(598000); b.hold('pay'); const c = go(b); await spin(); await b.adv(70000); t(`p7 ${where}: the window ends while the claim is being paid — the hold stays`, b.inv[b.hash].state === 'ACCEPTED', b.st()); b.gates.pay.open(); await c; await b.adv(5000); t(`p7b ${where}: … paid and collected`, b.paid === AMT && b.even(), b.st()); }
  }
  { const b = box(); await b.lock(); b.hold('pay'); const c = b.claim(A); await spin(); const v = await b.void_(); b.gates.pay.open(); await c; await b.adv(5000); t('p8 the field case: ONE wallet locks, claims its own lock and voids it — refused, and collected', v.s === 409 && b.paid === AMT && b.even(), b.st()); }
  { const b = box({ attempt: () => ({ kind: 'attempt', attempt: { status: 'FAILED', failure: { code: 'TEMPORARY_CHANNEL_FAILURE' } } }) }); await b.lock(); const r = await b.claim(); const v = await b.void_(); t('p9 a claim whose payment FAILED leaves the lock as it was: it can be voided', r.s === 409 && v.s === 200 && b.paid === 0 && b.st().out === 'void' && !b.rail._reg().out[b.hash].deliver_started_at, { r, v }); }

  // ── c. the claim's side ──
  const inClaim = async (b) => { await b.call('/push/claim', { client_pubkey: B, hash: b.hash, secret: 'cd'.repeat(32), amount_sats: AMT, expiry: b.s() + 7200 }); b.inv[b.hash].state = 'ACCEPTED'; };
  { const b = box(); await inClaim(b); await b.adv(5000); t('c1 a claim of a key locked at another provider: delivered and collected', b.paid === AMT && b.even() && b.st().in === 'settled', b.st()); }
  { const b = box(); b.online = false; await inClaim(b); await b.adv(5000); b.hold('cancel'); await b.adv(15 * 60000); b.online = true; await b.adv(9000); t('c2 the claim window over, its cancel on its way to LND, the wallet opens: nothing is delivered', b.paid === 0 && b.sends === 0, b.st()); b.gates.cancel.open(); await b.adv(9000); t('c2b … burned, the other provider has its payment back', b.paid === 0 && b.st().in === 'burned' && b.inv[b.hash].state === 'CANCELED', b.st()); }
  { const b = box(); b.online = false; await inClaim(b); await b.adv(5000); await b.adv(14 * 60000); b.online = true; b.hold('pay'); await b.adv(5000); await b.adv(3 * 60000); t('c3 the window ends while the delivery is under way: the hold stays', b.sends === 1 && b.inv[b.hash].state === 'ACCEPTED', b.st()); b.gates.pay.open(); await b.adv(9000); t('c3b … delivered once and collected', b.paid === AMT && b.even(), b.st()); }
  { const b = box(); b.online = false; await inClaim(b); await b.adv(5000); b.online = true; b.hold('peer'); await b.adv(13000); b.gates.peer.open(); await b.adv(9000); t('c4 several looks waiting on the same answer: ONE send', b.sends === 1 && b.even(), { sends: b.sends, st: b.st() }); }

  // ── r. a stop in the middle; the payment list ──
  { const b = box(); await b.lock(); b.hold('pay'); b.claim(); await spin(); const d = box({ dir: b.dir, pre: b.pre, payments: [{ payment_hash: b.hash, status: 'IN_FLIGHT', creation_date: String(b.s()) }] }); d.inv[b.hash] = { state: 'ACCEPTED' }; d.rail.bootResume(); await spin(); const v = await d.void_(); t('r1 the adapter stopped in the middle of a claim and started again: the void is refused while LND still owns the payment', v.s === 409 && d.inv[b.hash].state === 'ACCEPTED', v); await d.adv(200000); t('r1b … also after minutes', (await d.void_()).s === 409); d.payments[0].status = 'SUCCEEDED'; d.payments[0].payment_preimage = b.pre; await d.adv(9000); t('r1c … and when LND says it was paid, it is collected', d.inv[b.hash].state === 'SETTLED' && d.st().out === 'taken', d.st()); }
  { const b = box(); await b.lock(); b.hold('pay'); b.claim(); await spin(); const d = box({ dir: b.dir, pre: b.pre }); d.inv[b.hash] = { state: 'ACCEPTED' }; d.rail.bootResume(); await d.adv(130000); const v = await d.void_(); t('r2 stopped before LND had the payment: after two minutes of "none" the lock is free again', v.s === 200 && d.st().out === 'void', v); }
  const outran = () => ({ kind: 'attempt', attempt: { status: 'HARD_TIMEOUT' } });
  { const b = box({ attempt: outran }); await b.lock(); await b.claim(); b.payments.push({ payment_hash: b.hash, status: 'IN_FLIGHT', creation_date: String(b.s()) }); for (let i = 0; i < 700; i++) b.payments.push({ payment_hash: crypto.randomBytes(32).toString('hex'), status: 'SUCCEEDED', creation_date: String(b.s()) }); await b.adv(200000); const v = await b.void_(); t('r3 the payment stands behind 700 newer ones in LND\'s list: still found, the void is refused', v.s === 409 && b.inv[b.hash].state === 'ACCEPTED', v); }
  for (const err of [{ code: 2, message: 'permission denied' }, { error: 'x' }, null]) { const b = box({ attempt: outran }); await b.lock(); await b.claim(); b.listError = err || { payments: 'no list' }; await b.adv(600000); const v = await b.void_(); t('r4 the list cannot be read (' + JSON.stringify(b.listError).slice(0, 40) + '): never taken for "there is none" — the void is refused', v.s === 409 && b.inv[b.hash].state === 'ACCEPTED', v); }

  // ── a. a Lightning address' hold: the adapter's own functions ──
  const fn = (name) => { const m = src.match(new RegExp('(?:async )?function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}')); if (!m) throw new Error('not in lij-adapter.js: ' + name); return m[0]; };
  const NAMES = ['lnurlpHoldMs', 'lnurlpArmHoldTimer', 'lnurlpCancelOuter', 'lnurlpDeliver', 'lnurlpProbeInflight', 'lnurlpWatch', 'lnurlpStopWatch', 'lnurlpWatchDelay', 'lnurlpBootResume'];
  const TEXT = NAMES.map(fn).join('\n');
  function address({ dialMs, openAt = 0, payMs = 150, cancelMs = 3, entry: e0, payments = [], attempt, listError }) {
    const T0 = 1_798_770_000_000; const z = { clock: T0, q: [], paid: 0, sends: 0, lines: [], inv: { state: 'OPEN' }, payments, openAt, listError };
    const later = (ms) => new Promise((r) => z.q.push({ at: z.clock + ms, fn: r }));
    z.adv = async (ms) => { const u = z.clock + ms; for (;;) { await spin(12); const d = z.q.filter((x) => x.at <= u).sort((x, y) => x.at - y.at)[0]; if (!d) break; z.clock = Math.max(z.clock, d.at); z.q.splice(z.q.indexOf(d), 1); d.fn(); } z.clock = u; await spin(); };
    z.pre = crypto.randomBytes(32).toString('hex'); z.hash = e0 && e0.hash || sha(z.pre);
    z.entry = Object.assign({ hash: z.hash, secret: 'cd'.repeat(32), status: 'reserved', amount_msat: String(AMT * 1000), reserved_at: T0 }, e0 || {});
    const log = (m) => z.lines.push(m);
    const env = { lnurlpRegistry: { shop: { client_pubkey: A, entries: [z.entry] } }, clientHoldCapMs: () => dialMs, isPeerConnected: async () => { await later(2); return z.clock - T0 >= z.openAt; }, subs: { feeMsat: () => 0n },
      deliverToWallet: async ({ amountMsat }) => { z.sends++; await later(payMs); if (attempt) return attempt(z); z.paid += Number(amountMsat) / 1000; return { kind: 'attempt', attempt: { status: 'SUCCEEDED', preimage: z.pre }, innerMsat: String(amountMsat), feeMsat: 0n, chan: {} }; },
      lndGet: async (p) => { await later(1); if (p.startsWith('/v1/payments')) return z.listError || { payments: z.payments.slice().reverse() }; return { state: z.inv.state, amt_paid_msat: String(AMT * 1000) }; },
      lndPost: async () => { await later(cancelMs); if (z.inv.state !== 'SETTLED') z.inv.state = 'CANCELED'; return {}; },
      lndSettleHoldOrThrow: async () => { await later(1); if (z.inv.state !== 'ACCEPTED') throw new Error('invoice already ' + z.inv.state.toLowerCase()); z.inv.state = 'SETTLED'; },
      lijDelegate: require('./delegate.js'), lnurlpPersist() {}, lnurlpMigrateExpiry() {}, sendWakePush: async () => {}, plRecord() {}, leaseTouch() {}, zapSettled() {}, subsOneUseSettled() {}, console: { log, warn: log, error: log },
      setTimeout: (f, ms) => { const x = { at: z.clock + (ms || 0), fn: f }; z.q.push(x); return x; }, clearTimeout: (x) => { const i = z.q.indexOf(x); if (i >= 0) z.q.splice(i, 1); }, Date: class extends Date { static now() { return z.clock; } } };
    z.api = new Function(...Object.keys(env), 'const lnurlpHoldTimers = new Map(), lnurlpWatchers = new Map(), lnurlpCancelling = new Set(); let lnurlpListPaymentsBlind = false; const LNURLP_HOLD_CLTV_BLOCKS = 144, OFFLINE_MIN_HEADROOM_BLOCKS = 18, JIT_NO_HOLD_OPEN_MS = 15000, LNURLP_PERMANENT_CODES = new Set([\'INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS\']);\n' + TEXT + '\nreturn { lnurlpWatch, lnurlpBootResume, lnurlpCancelOuter, lnurlpDeliver };')(...Object.values(env));
    z.pay = async () => { z.api.lnurlpWatch('shop', z.entry); await z.adv(1000); z.inv.state = 'ACCEPTED'; };
    z.got = () => (z.inv.state === 'SETTLED' ? AMT : 0); z.even = () => z.paid === z.got(); z.st = () => ({ paid: z.paid, got: z.got(), status: z.entry.status, sends: z.sends });
    return z;
  }
  const HOUR = 3600000;
  { const z = address({ dialMs: HOUR }); await z.pay(); await z.adv(60000); t('a1 holding an hour, the wallet open: delivered and collected', z.paid === AMT && z.even() && z.entry.status === 'settled', z.st()); }
  { const z = address({ dialMs: HOUR, openAt: 1e15 }); await z.pay(); await z.adv(HOUR + 60000); t('a2 … the wallet never opens: the payer has the payment back', z.paid === 0 && z.entry.status === 'burned' && z.inv.state === 'CANCELED', z.st()); }
  for (const [cancelMs, payMs] of [[3, 150], [3, 9000], [400, 150], [3, 40000]]) { const z = address({ dialMs: 0, cancelMs, payMs }); await z.pay(); await z.adv(200000); t(`a3 holding OFF, the wallet OPEN (LND's cancel ${cancelMs} ms, the payment ${payMs} ms): served, and collected`, z.paid === AMT && z.even() && z.entry.status === 'settled', z.st()); }
  { const z = address({ dialMs: 0, openAt: 1e15 }); await z.pay(); await z.adv(3000); t('a4 holding OFF, the wallet closed: back at once, nothing paid', z.paid === 0 && z.sends === 0 && z.entry.status === 'burned' && z.inv.state === 'CANCELED', z.st()); }
  { const z = address({ dialMs: 0, attempt: () => ({ kind: 'retry', reason: 'x' }) }); await z.pay(); await z.adv(30000); t('a5 holding OFF, the wallet open but the delivery does not come about: back after 15 s', z.paid === 0 && z.entry.status === 'burned', z.st()); }
  { let bad = 0, n = 0; for (let at = -200; at <= 600; at += 20) for (const cancelMs of [5, 300]) { const z = address({ dialMs: HOUR, openAt: 1000 + HOUR + at, cancelMs }); await z.pay(); await z.adv(HOUR + 300000); n++; if (!z.even()) bad++; } t('a6 the wallet opens around the moment the hold ends (' + n + ' moments): never paid without being collected', bad === 0, bad); }
  { const z = address({ dialMs: HOUR }); await z.pay(); z.entry.status = 'accepted'; z.api.lnurlpCancelOuter('shop', z.entry, 'x'); z.api.lnurlpDeliver('shop', z.entry); await z.adv(5000); t('a7 a delivery asked for while the cancel is on its way: nothing is sent', z.sends === 0 && z.entry.status === 'burned', z.st()); }
  { const z = address({ dialMs: 60000, entry: { status: 'accepted', accepted_at: 1_798_770_000_000, send_started_at: 1_798_770_000_000, _delivering: true } }); z.inv.state = 'ACCEPTED'; z.payments.push({ payment_hash: z.hash, status: 'IN_FLIGHT', creation_date: '1798770000' }); z.api.lnurlpBootResume(); await z.adv(600000); t('a8 the adapter stopped in the middle of a delivery: after the start the hold is kept while LND owns the payment, also past its time', z.inv.state === 'ACCEPTED' && z.sends === 0, z.st()); z.payments[0].status = 'SUCCEEDED'; z.payments[0].payment_preimage = z.pre; await z.adv(70000); t('a8b … and collected when LND says it was paid', z.inv.state === 'SETTLED' && z.entry.status === 'settled', z.st()); }
  { let bad = 0, n = 0; for (let dial = 61000; dial <= 76000; dial += 1000) { const z = address({ dialMs: dial, attempt: () => ({ kind: 'attempt', attempt: { status: 'HARD_TIMEOUT' } }), listError: { code: 7, message: 'permission denied' } }); await z.pay(); await z.adv(900000); n++; if (z.inv.state !== 'ACCEPTED') bad++; } t('a9 the box\'s key may not read the payment list: a hold whose delivery outran its time is never cancelled here, whenever its time ends (' + n + ' lengths)', bad === 0, bad); }

  // ── the source: nobody cancels such a hold around the gate ──
  t('s1 push.js asks LND for a cancel in two places, each behind its gate', (fs.readFileSync(__dirname + '/push.js', 'utf8').match(/invoices\/cancel/g) || []).length === 2);
  finished = true;
  console.log(failed ? `FAIL · hold-cancel · ${passed} passed, ${failed} failed` : `PASS · hold-cancel (${passed})`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
