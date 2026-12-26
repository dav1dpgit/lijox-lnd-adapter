'use strict';
// whole.test.js — 0.157.0: the provider pays a code whole, end to end against stand-ins — LND's REST (the invoice
// reader, the route finder, the channel's policy, hold invoices, the router's send, the payment list, the invoice
// delete), a clock and timers moved by hand. Every figure, key, hash and invoice text here is made up.
//   node whole.test.js
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const { createWholeRail } = require(process.env.WHOLE_UNDER_TEST || './whole');
let n = 0, bad = 0;
const check = (c, msg, extra) => { n++; if (c) console.log('  ok · ' + msg); else { bad++; console.log('  FAIL · ' + msg + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); } };
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
const SELF = '02' + 'aa'.repeat(32), PAYEE = '03' + 'bb'.repeat(32);
const W1 = '02' + '11'.repeat(32), W2 = '03' + '22'.repeat(32);
const b64 = (hex) => Buffer.from(hex, 'hex').toString('base64');

// ── the stand-ins ──
function makeWorld(env) {
  const w = { t: 1766500000000, wheel: [], seq: 0, logs: [], pl: [], touched: [], proofs: [], proofOk: true };
  w.timers = { set: (fn, ms) => { const id = ++w.seq; w.wheel.push({ id, at: w.t + ms, fn }); return id; }, clear: (id) => { w.wheel = w.wheel.filter((x) => x.id !== id); } };
  w.advance = async (ms) => {   // moves the clock; every timer that comes due is run in its order
    const end = w.t + ms;
    for (;;) { const due = w.wheel.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0]; if (!due) break; w.wheel = w.wheel.filter((x) => x.id !== due.id); w.t = Math.max(w.t, due.at); try { due.fn(); } catch (e) {} await flush(); }
    w.t = end; await flush();
  };
  const L = { tip: 930000, invoices: new Map(), payreqs: new Map(), channels: [{ remote_pubkey: W1 }, { remote_pubkey: W2 }], calls: [], sends: [], payments: [], deleted: [], cancelled: [], settled: [],
    route: () => ({ routes: [{ total_fees_msat: '1500', total_time_lock: 930000 + 200, hops: [{ chan_id: '111' }, { chan_id: '222' }] }] }),
    edge: { node1_pub: SELF, node2_pub: PAYEE, node1_policy: { fee_base_msat: '1000', fee_rate_milli_msat: '500' }, node2_policy: { fee_base_msat: '0', fee_rate_milli_msat: '1' } },
    send: async () => ({ result: { status: 'FAILED', failure_reason: 'FAILURE_REASON_NO_ROUTE' } }),
    perm: {}, settleErr: null, listErr: false, lookupErr: false, mintErr: null };
  w.L = L;
  const denied = (k) => L.perm[k] ? { message: 'permission denied' } : null;
  w.lndGet = async (p) => {
    L.calls.push('GET ' + p);
    if (p.startsWith('/v1/payreq/')) { const d = denied('decode'); if (d) return d; const pr = L.payreqs.get(decodeURIComponent(p.slice('/v1/payreq/'.length))); return pr ? pr() : { message: 'invalid payment request' }; }
    if (p === '/v1/getinfo') return { block_height: L.tip, identity_pubkey: SELF };
    if (p === '/v1/channels') return L.channels === null ? { message: 'unavailable' } : { channels: L.channels };
    if (p.startsWith('/v1/graph/edge/')) return L.edge || { message: 'edge not found' };
    if (p.startsWith('/v1/graph/routes/')) return denied('routes') || { message: 'unable to find a path' };
    if (p.startsWith('/v1/invoice/')) { if (L.lookupErr) return { message: 'unavailable' }; const inv = L.invoices.get(p.slice('/v1/invoice/'.length)); return inv ? Object.assign({}, inv) : { message: 'there are no existing invoices' }; }
    if (p.startsWith('/v1/payments')) { const d = denied('list'); if (d) return d; if (L.listErr) return { message: 'unavailable' }; return { payments: L.payments.slice() }; }
    return {};
  };
  w.lndPost = async (p, body) => {
    L.calls.push('POST ' + p);
    if (p.startsWith('/v1/graph/routes/')) { L.routeBody = body; return L.route(body); }
    if (p === '/v2/invoices/hodl') { if (L.mintErr) return { message: L.mintErr }; const h = Buffer.from(body.hash, 'base64').toString('hex'); if (L.invoices.has(h)) return { message: 'invoice with payment hash already exists' }; L.invoices.set(h, { state: 'OPEN', value_msat: body.value_msat, amt_paid_msat: '0', htlcs: [], _cltv: body.cltv_expiry, _expiry: body.expiry, _private: body.private, _memo: body.memo }); return { payment_request: 'lnbc-hold-' + h.slice(0, 16) }; }
    if (p === '/v2/invoices/settle') { const pre = Buffer.from(body.preimage, 'base64'); const h = sha256Hex(pre); if (L.settleErr) return { message: L.settleErr }; const inv = L.invoices.get(h); if (!inv) return { message: 'invoice not found' }; if (inv.state === 'CANCELED') return { message: 'invoice already canceled' }; inv.state = 'SETTLED'; L.settled.push(h); return {}; }
    if (p === '/v2/invoices/cancel') { const h = Buffer.from(body.payment_hash, 'base64').toString('hex'); const inv = L.invoices.get(h); if (inv && inv.state !== 'SETTLED') inv.state = 'CANCELED'; L.cancelled.push(h); return {}; }
    if (p === '/v2/router/send') { const d = denied('send'); if (d) return d; if (!body.payment_request) return { error: { message: 'payment request or destination required' } }; L.sends.push(Object.assign({ at: w.t }, body)); return L.send(body); }
    return {};
  };
  w.lndDelete = async (p) => { L.calls.push('DELETE ' + p); const h = p.split('invoice_hash=')[1]; const inv = L.invoices.get(h); if (!inv) return { message: 'not found' }; if (inv.state !== 'CANCELED') return { message: 'invoice not canceled' }; L.invoices.delete(h); L.deleted.push(h); return {}; };
  w.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-test-'));
  w.make = () => createWholeRail({ dataDir: w.dir, env: Object.assign({ WHOLE_ENABLED: 'true' }, env || {}), log: (s) => w.logs.push(s), now: () => w.t, timers: w.timers, lndGet: w.lndGet, lndPost: w.lndPost, lndDelete: w.lndDelete,
    proofCheck: (fields, action, pk, rid) => { w.proofs.push({ action, pk, rid }); return w.proofOk ? { ok: true } : { ok: false, code: 'signature required', status: 401 }; },
    plRecord: (k, f) => w.pl.push({ k, f }), leaseTouch: (pk, s) => w.touched.push(pk + ':' + s), localPubkey: () => SELF, advertisedPpm: () => 1000 });
  // a payee's invoice, made up: its text, what LND reads from it, its preimage
  w.invoice = (sats, o = {}) => {
    const pre = crypto.randomBytes(32).toString('hex'), hash = sha256Hex(Buffer.from(pre, 'hex'));
    const text = 'lnbc' + sats + 'n1p' + crypto.randomBytes(80).toString('hex');
    const made = Math.floor(w.t / 1000);
    const pr = { destination: o.destination || PAYEE, payment_hash: hash, num_satoshis: String(sats), num_msat: o.msat !== undefined ? String(o.msat) : String(sats * 1000), timestamp: String(made), expiry: String(o.expiry || 3600), cltv_expiry: String(o.cltv || 80), route_hints: o.hints || [], features: { 9: { name: 'tlv-onion' }, 14: { name: 'payment-addr' } } };
    L.payreqs.set(text, () => Object.assign({}, pr, o.later ? o.later() : {}));
    return { text, hash, pre, pr };
  };
  // the wallet's shards arrive: LND holds the full amount
  w.accept = (hash, o = {}) => {
    const inv = L.invoices.get(hash); inv.state = 'ACCEPTED'; const total = BigInt(o.paid || inv.value_msat); const ends = o.ends || [L.tip + 400, L.tip + 400, L.tip + 403];
    const each = total / BigInt(ends.length);
    inv.htlcs = ends.map((e, i) => ({ state: 'ACCEPTED', expiry_height: e, amt_msat: (i === ends.length - 1 ? total - each * BigInt(ends.length - 1) : each).toString() }));
    inv.htlcs.push({ state: 'CANCELED', expiry_height: L.tip + 5, amt_msat: '999999999999' });   // a shard of an earlier, timed-out set: never counted
    inv.amt_paid_msat = o.amtPaid !== undefined ? o.amtPaid : '0';   // LND's own total is not relied on
  };
  w.paid = (inv, feeMsat) => ({ result: { status: 'SUCCEEDED', payment_preimage: inv.pre, fee_msat: String(feeMsat === undefined ? 1200 : feeMsat), payment_hash: inv.hash } });
  return w;
}
// a request as the adapter's router hands it over
async function call(rail, method, pathname, body, query) {
  let out = null;
  const req = { url: pathname + (query ? '?' + new URLSearchParams(query).toString() : '') };
  const handled = await rail.handle(req, {}, pathname, method, '127.0.0.1', async () => body, (res, data, status) => { out = { status: status || 200, body: data }; });
  return handled ? out : null;
}
const quote = (rail, w, inv, pk = W1, extra = {}) => call(rail, 'POST', '/v1/whole/quote', Object.assign({ client_pubkey: pk, payment_hash: inv.hash, invoice: inv.text, node_pubkey: pk, nonce: 'n', signature: 's' }, extra));

(async () => {
  // ── A: off, and the key ──
  {
    const w = makeWorld({ WHOLE_ENABLED: 'false' }); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000); const q = await quote(rail, w, inv);
    check(q.status === 503 && /does not pay a code like this/.test(q.body.error) && w.L.invoices.size === 0, 'A1 off: a quote is refused 503 in words, and nothing is made at LND', q);
    check(rail.capability().enabled === false && w.logs.some((s) => /\[WHOLE\] off/.test(s)), 'A2 off: the capability says not offered and the boot line says off');
    check((await call(rail, 'GET', '/v1/other', null)) === null, 'A3 a path that is not this module\'s is not handled');
  }
  {
    const w = makeWorld(); w.L.perm.send = true; const rail = w.make(); await rail.boot();
    const q = await quote(rail, w, w.invoice(100000));
    check(q.status === 503 && rail.capability().enabled === false && w.logs.some((s) => /may not call \/routerrpc\.Router\/SendPaymentV2/.test(s)), 'A4 a key that may not send: not offered, the missing call is named in the journal, a quote is refused', q);
    check(w.L.sends.length === 0, 'A5 the key\'s probe sent nothing (an empty send is refused by LND before anything moves)');
  }
  {
    const w = makeWorld(); const rail = w.make();
    const q = await quote(rail, w, w.invoice(100000));
    check(q.status === 503, 'A6 before the boot has tried the key, a quote is refused', q);
  }

  // ── B: the refusals ──
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    let q = await call(rail, 'POST', '/v1/whole/quote', { client_pubkey: W1, payment_hash: inv.hash, invoice: 'not an invoice' });
    check(q.status === 400 && /invoice required/.test(q.body.error), 'B1 a text that is not a Lightning invoice: 400');
    q = await call(rail, 'POST', '/v1/whole/quote', { client_pubkey: 'zz', payment_hash: inv.hash, invoice: inv.text });
    check(q.status === 400, 'B2 no wallet key: 400');
    q = await call(rail, 'POST', '/v1/whole/quote', { client_pubkey: W1, payment_hash: 'ab', invoice: inv.text });
    check(q.status === 400, 'B3 no payment hash: 400');
    w.proofOk = false; q = await quote(rail, w, inv); w.proofOk = true;
    check(q.status === 401 && w.L.invoices.size === 0, 'B4 a request the wallet did not sign: 401, nothing made');
    check(w.proofs[w.proofs.length - 1].action === 'whole' && w.proofs[w.proofs.length - 1].rid === 'quote:' + inv.hash && w.proofs[w.proofs.length - 1].pk === W1, 'B5 the proof is asked for the action "whole" and the record "quote:<hash>" under the wallet\'s key');
    const other = w.invoice(100000);
    q = await quote(rail, w, inv, W1, { payment_hash: other.hash });
    check(q.status === 400 && /not the invoice/.test(q.body.error), 'B6 a payment hash that is not the invoice\'s: 400');
    q = await quote(rail, w, w.invoice(100000, { destination: SELF }));
    check(q.status === 400 && /provider's own/.test(q.body.error), 'B7 this provider\'s own invoice: refused');
    q = await quote(rail, w, w.invoice(0, { msat: 0 }));
    check(q.status === 400 && /no amount/.test(q.body.error), 'B8 an invoice with no amount: refused');
    q = await quote(rail, w, w.invoice(2000001));
    check(q.status === 400 && /up to 2000000 sats/.test(q.body.error), 'B9 over the largest amount (2,000,000 sats unless set): refused');
    q = await quote(rail, w, w.invoice(100000, { expiry: 89 }));
    check(q.status === 400 && /too little time left/.test(q.body.error), 'B10 an invoice with under 90 s left: refused');
    q = await quote(rail, w, w.invoice(100000), '02' + '33'.repeat(32));
    check(q.status === 403 && /have a channel with it/.test(q.body.error), 'B11 a wallet with no channel here: 403');
    w.L.channels = null; q = await quote(rail, w, w.invoice(100000)); w.L.channels = [{ remote_pubkey: W1 }, { remote_pubkey: W2 }];
    check(q.status === 503, 'B12 the channel list could not be read: refused, not guessed');
    w.L.route = () => ({ message: 'unable to find a path to destination' });
    q = await quote(rail, w, w.invoice(100000));
    check(q.status === 200 && q.body.ok === false && q.body.code === 'no_route' && w.L.invoices.size === 0, 'B13 no route carries it in one piece: said as no_route, no hold invoice made', q);
    w.L.route = () => ({ routes: [{ total_fees_msat: '1500', hops: [{ chan_id: '111' }] }] });
    w.L.mintErr = 'unavailable'; q = await quote(rail, w, w.invoice(100000)); w.L.mintErr = null;
    check(q.status === 502 && rail.records().size === 0, 'B14 LND could not make the hold invoice: 502, no record kept');
    w.L.perm.decode = true; q = await quote(rail, w, w.invoice(100000)); w.L.perm.decode = false;
    check(q.status === 400 && /could not read the invoice/.test(q.body.error), 'B15 an invoice LND cannot read: refused');
    check(w.L.sends.length === 0 && w.L.settled.length === 0, 'B16 none of the refusals sent or settled anything');
  }

  // ── C: the quote ──
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const hints = [{ hop_hints: [{ node_id: PAYEE, chan_id: '9', fee_base_msat: 1 }] }];
    const inv = w.invoice(106076, { hints, cltv: 144 });
    const q = await quote(rail, w, inv);
    // route 1,500 msat; this box's policy on the first channel: 1,000 msat + 500 ppm of 106,076,000 = 53,038 → 54,038; together 55,538 → 56 sats
    check(q.status === 200 && q.body.ok === true && q.body.amount_msat === '106076000' && q.body.route_fee_msat === '1500' && q.body.provider_fee_msat === '54038' && q.body.fee_msat === '56000' && q.body.total_msat === '106132000', 'C1 the fee is the route\'s fee plus this box\'s own policy on the channel the route leaves by, in whole sats', q.body);
    const h = w.L.invoices.get(inv.hash);
    check(h && h.value_msat === '106132000' && h._cltv === '400' && h._expiry === '300' && h._private === true, 'C2 the hold invoice: the payee\'s hash, the amount plus the fee, a lock of 400 blocks, a life of 300 s', h);
    check(q.body.hold.bolt11 === 'lnbc-hold-' + inv.hash.slice(0, 16) && q.body.provider === SELF && q.body.lock_blocks === 400 && q.body.payment_hash === inv.hash, 'C3 the answer carries the hold invoice, this provider\'s key and the lock');
    const rb = w.L.routeBody;
    check(rb && rb.pub_key === PAYEE && rb.amt === '106076' && rb.final_cltv_delta === 144 && rb.cltv_limit === 320 && rb.use_mission_control === true && JSON.stringify(rb.route_hints) === JSON.stringify(hints) && JSON.stringify(rb.dest_features) === '[9,14]', 'C4 the route is asked for the whole amount in one call: the payee\'s hints and features, its final delta, a lock time of lock less margin (320)', rb);
    const onDisk = JSON.parse(fs.readFileSync(path.join(w.dir, 'whole', inv.hash + '.json'), 'utf8'));
    check(onDisk.state === 'quoted' && onDisk.client_pubkey === W1 && onDisk.route_fee_limit_msat === '1962' && onDisk.bolt11 === inv.text, 'C5 the record is on disk; the route fee it may spend is the fee less this box\'s own part (1,962 msat)', onDisk.route_fee_limit_msat);
    const q2 = await quote(rail, w, inv);
    check(q2.status === 200 && q2.body.hold.bolt11 === q.body.hold.bolt11 && w.L.calls.filter((c) => c === 'POST /v2/invoices/hodl').length === 1, 'C6 the same wallet asking again gets the same quote; no second hold invoice');
    const q3 = await quote(rail, w, inv, W2);
    check(q3.status === 409, 'C7 another wallet asking for the same payment: 409');
    check(w.touched.includes(W1 + ':whole') && w.logs.some((s) => /quoted for/.test(s)), 'C8 the wallet\'s lease is touched and the journal has the quote');
    const short = w.invoice(100000, { expiry: 200 });
    await quote(rail, w, short);
    check(w.L.invoices.get(short.hash)._expiry === '155', 'C9 the hold invoice ends 45 s before the payee\'s invoice when that is sooner (200 s left → 155 s)');
    w.L.edge = null; const inv2 = w.invoice(50000); const q4 = await quote(rail, w, inv2);
    check(q4.body.provider_fee_msat === '50000' && q4.body.fee_msat === '52000', 'C10 the channel\'s policy cannot be read: the listed fee is used (1,000 ppm of 50,000,000 msat)', q4.body);
    { const seen = []; const keep = w.L.route; w.L.route = (b) => { seen.push(!!b.dest_features); return b.dest_features ? { message: 'unable to find a path to destination' } : keep(b); };
      const q6 = await quote(rail, w, w.invoice(70000), W2); w.L.route = keep;
      check(q6.status === 200 && q6.body.ok && JSON.stringify(seen) === '[true,false]' && w.L.routeBody.cltv_limit === 320 && w.logs.some((x) => /found only without the payee's features/.test(x)), 'C10b LND finds no route with the payee\'s features as stated: asked once more without them (the lock-time limit kept), and the journal says so', seen); }
    const msatInv = w.invoice(1000, { msat: 1000500 });
    w.L.edge = { node1_pub: PAYEE, node2_pub: SELF, node1_policy: { fee_base_msat: '9', fee_rate_milli_msat: '9' }, node2_policy: { fee_base_msat: '0', fee_rate_milli_msat: '0' } };
    const q5 = await quote(rail, w, msatInv, W2);
    check(q5.body.amount_msat === '1000500' && q5.body.fee_msat === '2000' && q5.body.total_msat === '1002500' && w.L.routeBody.amt === '1001', 'C11 an amount with a part of a sat: kept exact; the fee in whole sats; the route asked for the next whole sat; this box\'s side of the channel read when it is node 2', q5.body);
  }

  // ── D: paid ──
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(106076, { cltv: 144 });
    await quote(rail, w, inv);
    await w.advance(3000);
    check(w.L.sends.length === 0 && rail.records().get(inv.hash).state === 'quoted', 'D1 nothing is paid while the hold invoice is not fully held');
    w.L.invoices.get(inv.hash).htlcs = [{ state: 'ACCEPTED', expiry_height: w.L.tip + 400, amt_msat: '50000000' }];
    await w.advance(3000);
    check(w.L.sends.length === 0, 'D2 one shard of three held (LND\'s state still OPEN): nothing is paid');
    w.L.send = async () => w.paid(inv, 1200);
    w.accept(inv.hash);
    await w.advance(1500);
    const s = w.L.sends[0];
    check(rail.records().get(inv.hash).shards === 3, 'D2b the three held shards are counted; a cancelled shard of an earlier set and LND\'s own total are not');
    check(w.L.sends.length === 1 && s.payment_request === inv.text && s.max_parts === 1 && s.fee_limit_msat === '1962' && s.cltv_limit === 320 && s.no_inflight_updates === true && s.allow_self_payment === false && s.timeout_seconds === 60, 'D3 all shards held: ONE send — the payee\'s invoice, one piece, the route fee quoted and no more, a lock time of the shards\' first end less the tip less the margin (400 − 80)', s);
    const r = rail.records().get(inv.hash);
    check(r.state === 'done' && w.L.settled.includes(inv.hash) && w.L.invoices.get(inv.hash).state === 'SETTLED' && r.preimage === inv.pre && r.fee_spent_msat === '1200', 'D4 paid: the hold invoice is settled with the payment\'s preimage; the record is done', r.state);
    check(w.pl.length === 1 && w.pl[0].k === 'whole_fee' && w.pl[0].f.msat === 56000 && w.pl[0].f.route_fee_msat === 1200 && w.pl[0].f.moved_msat === 106076000 && w.pl[0].f.wallet === W1, 'D5 the PL takes the whole fee (56,000 msat) once; what the route cost (1,200) rides beside it and is booked with this box\'s payments', w.pl[0]);
    check(w.L.cancelled.length === 0 && w.logs.some((x) => /PAID WHOLE/.test(x)), 'D6 nothing was cancelled; the journal says PAID WHOLE');
    await w.advance(20000);
    check(w.L.sends.length === 1 && w.L.settled.length === 1, 'D7 a done record is never paid or settled again');
    const st = await call(rail, 'GET', '/v1/whole/status', null, { client_pubkey: W1 });
    check(st.body.ok && st.body.payments.length === 1 && st.body.payments[0].state === 'done' && st.body.payments[0].payment_hash === inv.hash && !('bolt11' in st.body.payments[0]) && !('preimage' in st.body.payments[0]) && !('wallet' in st.body.payments[0]), 'D8 the wallet reads its own record: the state and the figures, no invoice text and no preimage');
    const st2 = await call(rail, 'GET', '/v1/whole/status', null, { client_pubkey: W2 });
    check(st2.body.ok && st2.body.payments.length === 0, 'D9 another wallet reads none of it');
    await w.advance(29 * 24 * 3600 * 1000); await rail.tick();
    const kept29 = rail.records().has(inv.hash);
    await w.advance(2 * 24 * 3600 * 1000); await rail.tick();
    check(kept29 && !rail.records().has(inv.hash) && !fs.existsSync(path.join(w.dir, 'whole', inv.hash + '.json')), 'D10 an ended record is kept 30 days after its end, then removed with its file');
  }

  // ── E: not paid ──
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    await quote(rail, w, inv); w.accept(inv.hash);
    await w.advance(1500);
    const r = rail.records().get(inv.hash);
    check(w.L.sends.length === 1 && r.state === 'not_paid' && /no route/.test(r.end_reason) && w.L.cancelled.includes(inv.hash) && w.L.settled.length === 0 && w.L.invoices.get(inv.hash).state === 'CANCELED', 'E1 LND says the payment failed for good: the hold invoice is cancelled, the shards go back, nothing is settled', r);
    check(w.pl.length === 0, 'E2 no fee is booked for a payment that was not made');
    // the same payee's invoice, asked again after the unpaid try
    w.L.send = async () => w.paid(inv, 0);
    const q2 = await quote(rail, w, inv);
    check(q2.status === 200 && q2.body.ok && w.L.deleted.includes(inv.hash) && w.L.invoices.get(inv.hash).state === 'OPEN', 'E3 asked again: the cancelled hold invoice is removed at LND and a new one made', q2);
    w.accept(inv.hash); await w.advance(1500);
    check(rail.records().get(inv.hash).state === 'done' && w.L.sends.length === 2, 'E4 the second try is paid and settled');
    const q3 = await quote(rail, w, inv);
    check(q3.status === 409 && /already paid through this provider/.test(q3.body.error) && w.L.deleted.length === 1, 'E5 asked a third time: refused — LND\'s invoice under this hash is settled, and is not removed', q3);
  }

  // ── F: no final word — LND still owns the payment ──
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    await quote(rail, w, inv); w.accept(inv.hash);
    let release; w.L.send = () => new Promise((res) => { release = res; });   // LND does not answer
    await w.advance(1500);
    const r = rail.records().get(inv.hash);
    check(r.state === 'paying' && w.L.sends.length === 1 && w.L.cancelled.length === 0, 'F1 the send is out and LND has not answered: the record is paying, the hold invoice is kept');
    const onDisk = JSON.parse(fs.readFileSync(path.join(w.dir, 'whole', inv.hash + '.json'), 'utf8'));
    check(onDisk.state === 'paying' && onDisk.pay_started_at > 0, 'F2 "paying" was on disk before LND answered');
    w.L.payments = [{ payment_hash: inv.hash, status: 'IN_FLIGHT' }];
    await w.advance(80000);   // past the wait for LND's answer (60 + 15 s)
    check(r.state === 'paying' && w.L.cancelled.length === 0 && w.L.sends.length === 1, 'F3 no answer in 75 s and LND lists the payment as on its way: still paying, nothing cancelled, no second send');
    await w.advance(600000);
    check(r.state === 'paying' && w.L.cancelled.length === 0, 'F4 ten minutes on, still on its way: still kept');
    w.L.payments = [{ payment_hash: inv.hash, status: 'SUCCEEDED', payment_preimage: inv.pre, fee_msat: '700' }];
    await w.advance(6000);
    check(r.state === 'done' && w.L.settled.includes(inv.hash) && r.fee_spent_msat === '700', 'F5 LND\'s list says it succeeded: settled with the preimage from the list', r.state);
    release({ result: { status: 'FAILED' } }); await flush();
    check(r.state === 'done' && w.L.cancelled.length === 0, 'F6 a late answer to the first call changes nothing');
  }
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    await quote(rail, w, inv); w.accept(inv.hash);
    let release; w.L.send = () => new Promise((res) => { release = res; });
    w.L.listErr = true;   // and LND's list cannot be read at all
    await w.advance(1500); await w.advance(200000);
    const r = rail.records().get(inv.hash);
    check(r.state === 'paying' && w.L.cancelled.length === 0, 'F6b no answer and no list for 200 s: still paying, nothing cancelled');
    release(w.paid(inv, 900)); await flush(); await w.advance(1200);
    check(r.state === 'done' && w.L.settled.includes(inv.hash) && r.fee_spent_msat === '900' && w.L.sends.length === 1, 'F6c LND\'s own answer comes after the wait: it is taken, and the hold invoice settled', r.state);
  }
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    await quote(rail, w, inv); w.accept(inv.hash);
    let release; w.L.send = () => new Promise((res) => { release = res; });
    w.L.payments = [{ payment_hash: inv.hash, status: 'IN_FLIGHT' }];
    await w.advance(1500); await w.advance(80000);
    release({ result: { status: 'FAILED', failure_reason: 'FAILURE_REASON_NO_ROUTE' } }); await flush(); await w.advance(1200);
    const r = rail.records().get(inv.hash);
    check(r.state === 'not_paid' && w.L.cancelled.includes(inv.hash) && w.L.settled.length === 0, 'F6d a late answer that the payment failed for good: the shards go back');
  }
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    await quote(rail, w, inv); w.accept(inv.hash);
    w.L.send = async () => { throw new Error('socket hang up'); };
    w.L.payments = [{ payment_hash: inv.hash, status: 'IN_FLIGHT' }];
    await w.advance(1500);
    const r = rail.records().get(inv.hash);
    check(r.state === 'paying' && w.L.cancelled.length === 0, 'F7 the call to LND broke off: the record is paying and the hold invoice is kept');
    w.L.payments = [{ payment_hash: inv.hash, status: 'FAILED', failure_reason: 'FAILURE_REASON_TIMEOUT' }];
    await w.advance(6000);
    check(r.state === 'not_paid' && /timeout/.test(r.end_reason) && w.L.cancelled.includes(inv.hash), 'F8 LND\'s list says it failed for good: cancelled, the shards go back', r);
  }
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    await quote(rail, w, inv); w.accept(inv.hash);
    w.L.send = async () => { throw new Error('connect ECONNREFUSED'); };
    w.L.payments = [];
    await w.advance(1500);
    const r = rail.records().get(inv.hash);
    await w.advance(80000);
    check(r.state === 'paying' && w.L.cancelled.length === 0, 'F9 the call never reached LND and LND lists no payment: for the first 90 s nothing is cancelled');
    w.L.listErr = true;
    await w.advance(120000);
    check(r.state === 'paying' && w.L.cancelled.length === 0, 'F10 LND cannot give its list: nothing is cancelled on a list that could not be read');
    w.L.listErr = false;
    await w.advance(5500);
    check(r.state === 'paying', 'F11 the first read that finds none after 90 s does not cancel by itself');
    await w.advance(5500);
    check(r.state === 'not_paid' && /never started/.test(r.end_reason) && w.L.cancelled.includes(inv.hash) && w.L.sends.length === 1, 'F12 a second read that finds none: the payment was never started — cancelled, the shards go back; never a second send', r);
  }
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    await quote(rail, w, inv); w.accept(inv.hash);
    w.L.send = async () => ({ error: { message: 'invoice is already paid' } });
    w.L.payments = [{ payment_hash: inv.hash, status: 'SUCCEEDED', payment_preimage: inv.pre, fee_msat: '0' }];
    await w.advance(1500); await w.advance(6000);
    check(rail.records().get(inv.hash).state === 'done' && w.L.settled.includes(inv.hash), 'F13 LND answers "already paid" and its list has the payment with its preimage: settled');
  }

  // ── G: the settle ──
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    await quote(rail, w, inv); w.accept(inv.hash);
    w.L.send = async () => w.paid(inv); w.L.settleErr = 'unavailable';
    await w.advance(1500);
    const r = rail.records().get(inv.hash);
    const onDisk = JSON.parse(fs.readFileSync(path.join(w.dir, 'whole', inv.hash + '.json'), 'utf8'));
    check(r.state === 'settling' && onDisk.preimage === inv.pre && w.L.cancelled.length === 0 && w.pl.length === 0, 'G1 paid but the settle failed: the record is settling with the preimage on disk; never cancelled; no fee booked yet');
    await w.advance(10000);
    check(r.state === 'settling' && w.L.sends.length === 1, 'G2 the payee is not paid a second time while the settle is retried');
    w.L.settleErr = null;
    await w.advance(16000);
    check(r.state === 'done' && w.L.settled.includes(inv.hash) && w.pl.length === 1, 'G3 the settle is tried again every 15 s until it holds; the fee is booked once');
  }
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    await quote(rail, w, inv); w.accept(inv.hash);
    w.L.send = async () => { w.L.invoices.get(inv.hash).state = 'CANCELED'; return w.paid(inv); };   // LND let the shards go while the payment was out
    await w.advance(1500);
    const r = rail.records().get(inv.hash);
    check(r.state === 'lost' && w.logs.some((x) => /LOST — the payee was paid/.test(x)) && w.pl.length === 0, 'G4 paid, and the hold invoice was cancelled meanwhile: the record says LOST in the journal and keeps the preimage', r.state);
    await w.advance(40 * 24 * 3600 * 1000); await rail.tick();
    check(rail.records().has(inv.hash) && fs.existsSync(path.join(w.dir, 'whole', inv.hash + '.json')), 'G5 a lost record is never removed, 40 days on');
  }
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000); const wrong = crypto.randomBytes(32).toString('hex');
    await quote(rail, w, inv); w.accept(inv.hash);
    w.L.send = async () => ({ result: { status: 'SUCCEEDED', payment_preimage: wrong, fee_msat: '1' } });
    w.L.payments = [{ payment_hash: inv.hash, status: 'IN_FLIGHT' }];
    await w.advance(1500);
    check(rail.records().get(inv.hash).state === 'paying' && w.L.settled.length === 0 && w.L.cancelled.length === 0, 'G6 a preimage that does not open the hash settles nothing and cancels nothing');
    const took = await rail._collect(rail.records().get(inv.hash), wrong, 'test');
    check(took === false && rail.records().get(inv.hash).state === 'paying' && !rail.records().get(inv.hash).preimage && w.L.calls.filter((c) => c === 'POST /v2/invoices/settle').length === 0, 'G7 the settle step itself refuses a preimage that does not open the hash: nothing is asked of LND, nothing is written');
  }

  // ── H: the guards at the moment of paying ──
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    w.L.send = async () => { throw new Error('must not be called'); };
    let inv = w.invoice(100000); await quote(rail, w, inv); w.accept(inv.hash, { paid: '99999999' });
    await w.advance(1500);
    check(rail.records().get(inv.hash).state === 'not_paid' && /not what was quoted/.test(rail.records().get(inv.hash).end_reason) && w.L.sends.length === 0, 'H1 LND holds less than the hold invoice\'s amount: not paid, given back');
    inv = w.invoice(100000, { later: () => ({ num_msat: '90000000' }) }); const q = await quote(rail, w, inv);
    check(q.status === 200 && q.body.amount_msat === '90000000', 'H2 (setup) a quote on what LND read at that moment');
    w.L.payreqs.set(inv.text, () => Object.assign({}, inv.pr, { num_msat: '95000000' }));
    w.accept(inv.hash); await w.advance(1500);
    check(rail.records().get(inv.hash).state === 'not_paid' && /not the one quoted/.test(rail.records().get(inv.hash).end_reason) && w.L.sends.length === 0, 'H3 the invoice read again at the moment of paying has another amount: not paid');
    inv = w.invoice(100000, { cltv: 144 }); await quote(rail, w, inv);
    w.accept(inv.hash, { ends: [w.L.tip + 226, w.L.tip + 400] });   // 226 − 80 = 146 < 144 + 3
    const before = w.L.sends.length;
    await w.advance(1500);
    check(rail.records().get(inv.hash).state === 'not_paid' && /lock time on the shards is too short/.test(rail.records().get(inv.hash).end_reason) && w.L.sends.length === before, 'H4 a shard that ends too soon for the payee\'s own final delta plus the margin: not paid');
    inv = w.invoice(100000, { cltv: 144 }); await quote(rail, w, inv);
    w.L.send = async () => w.paid(inv, 0);
    w.accept(inv.hash, { ends: [w.L.tip + 227, w.L.tip + 400] });
    await w.advance(1500);
    check(rail.records().get(inv.hash).state === 'done' && w.L.sends[w.L.sends.length - 1].cltv_limit === 147, 'H5 one block more is enough; the outgoing lock time is counted from the shard that ends FIRST (227 − 80 = 147)');
  }
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000, { expiry: 200 });
    await quote(rail, w, inv);
    await w.advance(100000);
    w.L.send = async () => w.paid(inv, 0); w.accept(inv.hash); await w.advance(1500);
    check(w.L.sends.length === 1 && w.L.sends[0].timeout_seconds === 60 && rail.records().get(inv.hash).state === 'done', 'H6 100 s left on the payee\'s invoice: paid, LND told to stop trying after 60 s');
    const inv2 = w.invoice(100000, { expiry: 200 });
    await quote(rail, w, inv2);
    await w.advance(150000);
    w.accept(inv2.hash); await w.advance(1200);
    check(w.L.sends.length === 2 && [43, 44, 45].includes(w.L.sends[1].timeout_seconds), 'H7 under a minute left: LND is told to stop 5 s before the payee\'s invoice ends', w.L.sends[1] && w.L.sends[1].timeout_seconds);
    const inv3 = w.invoice(100000, { expiry: 200 });
    await quote(rail, w, inv3);
    w.t += 190000;   // 10 s left on the payee's invoice
    const s0 = w.L.sends.length; w.accept(inv3.hash); await rail.tick(); await flush();
    check(w.L.sends.length === s0 && ['not_paid', 'expired'].includes(rail.records().get(inv3.hash).state), 'H8 under 15 s left on the payee\'s invoice: not paid', rail.records().get(inv3.hash).state);
  }
  {
    // the fee limit never passes what LND holds over the amount, whatever the record says
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    await quote(rail, w, inv);
    const r = rail.records().get(inv.hash);
    r.route_fee_limit_msat = '999999999';   // a record changed on disk
    w.L.send = async () => w.paid(inv, 0); w.accept(inv.hash); await w.advance(1500);
    check(w.L.sends.length === 1 && w.L.sends[0].fee_limit_msat === String(BigInt(r.total_msat) - BigInt(r.amount_msat)), 'H9 a record that allows more route fee than LND holds over the amount: the send is limited to what is held', w.L.sends[0] && w.L.sends[0].fee_limit_msat);
    const inv2 = w.invoice(100000);
    await quote(rail, w, inv2);
    const p1 = rail._pay(rail.records().get(inv2.hash), (w.accept(inv2.hash), Object.assign({}, w.L.invoices.get(inv2.hash)))), p2 = rail._pay(rail.records().get(inv2.hash), Object.assign({}, w.L.invoices.get(inv2.hash)));
    w.L.send = async () => w.paid(inv2, 0);
    await Promise.all([p1, p2]); await flush();
    check(w.L.sends.filter((s) => s.payment_request === inv2.text).length === 1, 'H10 two starts of the same payment at once: one send');
  }

  // ── I: the quote that is never paid, and Cancel ──
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const inv = w.invoice(100000);
    await quote(rail, w, inv);
    await w.advance(310000);
    check(rail.records().get(inv.hash).state === 'quoted', 'I1 the hold invoice\'s life has just ended: the record waits 15 s more');
    await w.advance(8000);
    check(rail.records().get(inv.hash).state === 'expired' && w.L.cancelled.includes(inv.hash) && w.L.sends.length === 0, 'I2 15 s past its end and unpaid: expired, cancelled at LND');
    const inv2 = w.invoice(100000); await quote(rail, w, inv2);
    w.L.invoices.get(inv2.hash).state = 'CANCELED';
    await w.advance(1500);
    check(rail.records().get(inv2.hash).state === 'expired', 'I3 LND shows the hold invoice cancelled: expired');
    const inv3 = w.invoice(100000); await quote(rail, w, inv3);
    let c = await call(rail, 'POST', '/v1/whole/cancel', { client_pubkey: W2, payment_hash: inv3.hash });
    check(c.status === 404 && rail.records().get(inv3.hash).state === 'quoted', 'I4 another wallet cannot cancel it: 404');
    w.proofOk = false; c = await call(rail, 'POST', '/v1/whole/cancel', { client_pubkey: W1, payment_hash: inv3.hash }); w.proofOk = true;
    check(c.status === 401 && w.proofs[w.proofs.length - 1].rid === 'cancel:' + inv3.hash, 'I5 Cancel is signed too (the record "cancel:<hash>")');
    c = await call(rail, 'POST', '/v1/whole/cancel', { client_pubkey: W1, payment_hash: inv3.hash });
    check(c.status === 200 && c.body.state === 'cancelled' && w.L.cancelled.includes(inv3.hash) && rail.records().get(inv3.hash).state === 'cancelled', 'I6 the wallet\'s Cancel before anything is paid: cancelled at LND');
    w.accept(inv3.hash); w.L.invoices.get(inv3.hash).state = 'CANCELED'; await w.advance(3000);
    check(w.L.sends.length === 0, 'I7 a cancelled record is never paid');
    const inv4 = w.invoice(100000); await quote(rail, w, inv4); w.accept(inv4.hash);
    w.L.send = () => new Promise(() => {}); w.L.payments = [{ payment_hash: inv4.hash, status: 'IN_FLIGHT' }];
    await w.advance(1500);
    c = await call(rail, 'POST', '/v1/whole/cancel', { client_pubkey: W1, payment_hash: inv4.hash });
    check(c.status === 409 && c.body.state === 'paying' && !w.L.cancelled.includes(inv4.hash), 'I8 Cancel once the payment to the payee is out: refused 409, the hold invoice is kept');
  }

  // ── J: the limits ──
  {
    const w = makeWorld({ WHOLE_MAX_OPEN: '4' }); const rail = w.make(); await rail.boot();
    const a = []; for (let i = 0; i < 3; i++) { const inv = w.invoice(1000 + i); a.push(inv); const q = await quote(rail, w, inv, W1); if (q.status !== 200) check(false, 'J setup', q); }
    let q = await quote(rail, w, w.invoice(5000), W1);
    check(q.status === 429 && /this wallet has too many/.test(q.body.error), 'J1 a fourth open for one wallet: 429');
    q = await quote(rail, w, w.invoice(5001), W2);
    check(q.status === 200, 'J2 another wallet still gets one');
    q = await quote(rail, w, w.invoice(5002), W2);
    check(q.status === 429 && /too many of these payments open/.test(q.body.error), 'J3 past the box\'s limit (4 here; 20 unless set): 429');
    await call(rail, 'POST', '/v1/whole/cancel', { client_pubkey: W1, payment_hash: a[0].hash });
    q = await quote(rail, w, w.invoice(5003), W2);
    check(q.status === 200, 'J4 an ended one frees its place at once');
    check(rail.settings().max_sats === 2000000 && rail.settings().lock_blocks === 400 && rail.settings().margin_blocks === 80, 'J5 the settings unless set: 2,000,000 sats, a lock of 400 blocks, a margin of 80');
    const w2 = makeWorld({ WHOLE_LOCK_BLOCKS: '10', WHOLE_MARGIN_BLOCKS: '1' }); const r2 = w2.make();
    check(r2.settings().lock_blocks === 144 && r2.settings().margin_blocks === 40, 'J6 a lock under 144 blocks or a margin under 40 cannot be set');
  }

  // ── K: a restart ──
  {
    const w = makeWorld(); let rail = w.make(); await rail.boot();
    const q1 = w.invoice(100000), p1 = w.invoice(100001), s1 = w.invoice(100002);
    await quote(rail, w, q1); await quote(rail, w, p1); await quote(rail, w, s1, W2);
    w.L.send = () => new Promise(() => {}); w.L.payments = [{ payment_hash: p1.hash, status: 'IN_FLIGHT' }];
    w.accept(p1.hash); await w.advance(1500);
    const rs = rail.records().get(s1.hash); w.accept(s1.hash); w.L.settleErr = 'unavailable'; await rail._collect(rs, s1.pre, 'test');
    check(rail.records().get(p1.hash).state === 'paying' && rs.state === 'settling', 'K1 (setup) one quoted, one paying, one settling');
    w.wheel = []; w.logs = []; w.L.sends = [];
    rail = w.make(); await rail.boot();   // the adapter starts again; the records are read from disk
    check(rail.records().size === 3 && w.logs.some((x) => /3 open/.test(x)), 'K2 the three records are read again and named in the boot line');
    w.L.settleErr = null; w.L.payments = [{ payment_hash: p1.hash, status: 'SUCCEEDED', payment_preimage: p1.pre, fee_msat: '5' }];
    w.L.send = async () => w.paid(q1, 0);
    await w.advance(2000);
    check(rail.records().get(p1.hash).state === 'done' && w.L.sends.every((s) => s.payment_request !== p1.text), 'K3 the one that was paying: LND\'s list is asked — paid meanwhile — settled; NEVER sent again');
    check(rail.records().get(s1.hash).state === 'done' && w.L.settled.includes(s1.hash), 'K4 the one that was settling: settled with the preimage from its record');
    w.accept(q1.hash); await w.advance(1500);
    check(rail.records().get(q1.hash).state === 'done' && w.L.sends.filter((s) => s.payment_request === q1.text).length === 1, 'K5 the one that was quoted: watched again, paid when its shards arrive');
  }
  {
    const w = makeWorld(); let rail = w.make(); await rail.boot();
    const p1 = w.invoice(100000);
    await quote(rail, w, p1); w.L.send = () => new Promise(() => {}); w.L.payments = [];
    w.accept(p1.hash); await w.advance(1500);
    w.wheel = []; rail = w.make({}); await rail.boot();
    check(rail.records().get(p1.hash).state === 'paying', 'K6 (setup) restarted while paying; LND lists no payment');
    await w.advance(60000);
    check(rail.records().get(p1.hash).state === 'paying' && !w.L.cancelled.includes(p1.hash), 'K7 after a restart too: nothing is cancelled in the first 90 s after the send');
    await w.advance(45000);
    check(rail.records().get(p1.hash).state === 'not_paid' && w.L.cancelled.includes(p1.hash) && w.L.sends.length === 1, 'K8 LND still lists none after 90 s, read twice: never started — cancelled; not sent again');
    w.t += 31 * 24 * 3600 * 1000; w.wheel = []; rail = w.make({}); await rail.boot();
    check(!rail.records().has(p1.hash) && !fs.existsSync(path.join(w.dir, 'whole', p1.hash + '.json')), 'K8b a record ended more than 30 days ago is removed at the next start');
    const w3 = makeWorld({ WHOLE_ENABLED: 'false' }); fs.cpSync(w.dir, w3.dir, { recursive: true });
    const inv = w3.invoice(1); const j = path.join(w3.dir, 'whole', inv.hash + '.json');
    fs.writeFileSync(j, JSON.stringify({ hash: inv.hash, state: 'quoted', client_pubkey: W1, bolt11: inv.text, amount_msat: '1000', fee_msat: '0', total_msat: '1000', route_fee_limit_msat: '0', quoted_at: w3.t, hold_expires_at: w3.t + 100000 }));
    w3.L.invoices.set(inv.hash, { state: 'OPEN', value_msat: '1000', amt_paid_msat: '0', htlcs: [] });
    const r3 = w3.make(); await r3.boot();
    w3.L.send = async () => w3.paid(inv, 0); w3.accept(inv.hash); await w3.advance(2500);
    check(r3.records().get(inv.hash).state === 'done' && (await quote(r3, w3, w3.invoice(5))).status === 503, 'K9 switched off with one open: the open one runs to its end; new quotes are refused');
  }

  // ── L: one record's long payment does not hold up another's ──
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const slow = w.invoice(100000), fast = w.invoice(200000);
    await quote(rail, w, slow); await quote(rail, w, fast, W2);
    w.L.send = (b) => b.payment_request === slow.text ? new Promise(() => {}) : Promise.resolve(w.paid(fast, 0));
    w.L.payments = [{ payment_hash: slow.hash, status: 'IN_FLIGHT' }];
    w.accept(slow.hash); await w.advance(1500);
    w.accept(fast.hash); await w.advance(1500);
    check(rail.records().get(slow.hash).state === 'paying' && rail.records().get(fast.hash).state === 'done', 'L1 while one payment waits on LND, another wallet\'s is watched, paid and settled');
    const sm = rail.summary();
    check(sm.open.length === 1 && sm.open[0].payment_hash === slow.hash && sm.open[0].wallet === W1 && sm.paid === 1 && sm.ended[0].payment_hash === fast.hash && sm.kept_msat > 0 && !JSON.stringify(sm).includes(fast.pre), 'L2 the Console\'s summary: the open one, the ended one, what was kept — and no preimage in it');
  }

  // ── M: bad requests on the other routes ──
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    let a = await call(rail, 'GET', '/v1/whole/status', null, { client_pubkey: 'x' });
    check(a.status === 400, 'M1 status without a wallet key: 400');
    w.proofOk = false; a = await call(rail, 'GET', '/v1/whole/status', null, { client_pubkey: W1 }); w.proofOk = true;
    check(a.status === 401 && w.proofs[w.proofs.length - 1].rid === 'status:' + W1, 'M2 status is signed (the record "status:<key>")');
    a = await call(rail, 'POST', '/v1/whole/open', { client_pubkey: W1, payment_hash: 'ab'.repeat(32) });
    check(a.status === 404, 'M3 a route this module does not have: 404');
    a = await call(rail, 'POST', '/v1/whole/cancel', { client_pubkey: W1, payment_hash: 'ab'.repeat(32) });
    check(a.status === 404, 'M4 Cancel of a payment that is not there: 404');
    a = await call(rail, 'GET', '/v1/whole/quote', null);
    check(a.status === 404, 'M5 a quote asked with GET: 404');
    const cap = rail.capability();
    check(cap.v === 1 && cap.enabled === true && cap.max_sats === 2000000 && cap.lock_blocks === 400 && Object.keys(cap).length === 4, 'M6 the capability a wallet reads: offered, the largest amount, the lock', cap);
  }

  console.log(bad ? `\nFAIL · whole.test.js · ${bad} of ${n} failed` : `\nPASS · whole.test.js · ${n} checks`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error('whole.test.js crashed:', e); process.exit(1); });
