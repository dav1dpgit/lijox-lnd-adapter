'use strict';
// merge.test.js — 0.159.0: several channels with this provider made into one, end to end against stand-ins — LND's
// REST (the channel list, hold invoices, the payment list, the block height), the ONE delivery (deliverToWallet, here a
// stand-in that records what it was asked), a clock and timers moved by hand. Every figure, key, hash and channel
// point here is made up.
//   node merge.test.js
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const { createMergeRail } = require(process.env.MERGE_UNDER_TEST || './merge');
let n = 0, bad = 0;
const check = (c, msg, extra) => { n++; if (c) console.log('  ok · ' + msg); else { bad++; console.log('  FAIL · ' + msg + (extra !== undefined ? ' — ' + JSON.stringify(extra, (k, v) => typeof v === 'bigint' ? v.toString() : v) : '')); } };
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const flush = async () => { for (let i = 0; i < 14; i++) await new Promise((r) => setImmediate(r)); };
const SELF = '02' + 'aa'.repeat(32);
const W1 = '02' + '11'.repeat(32), W2 = '03' + '22'.repeat(32);
const CP = (c) => c.repeat(64) + ':0';
const A = CP('a'), B = CP('b'), C = CP('c'), N = CP('e');
const b64 = (hex) => Buffer.from(hex, 'hex').toString('base64');

function makeWorld(env) {
  // w.pending — LND's pending channels with the wallet: a number n = this box is opening n; an object = by kind; 'throw' = the list cannot be read
  const w = { t: 1766600000000, wheel: [], seq: 0, logs: [], pl: [], touched: [], proofs: [], proofOk: true, delivers: [], rate: 5, pending: 0, connected: true, canOpen: { ok: true }, inUse: false, blockedCps: [] };
  w.timers = { set: (fn, ms) => { const id = ++w.seq; w.wheel.push({ id, at: w.t + ms, fn }); return id; }, clear: (id) => { w.wheel = w.wheel.filter((x) => x.id !== id); } };
  w.advance = async (ms) => {
    const end = w.t + ms;
    for (;;) { const due = w.wheel.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0]; if (!due) break; w.wheel = w.wheel.filter((x) => x.id !== due.id); w.t = Math.max(w.t, due.at); try { due.fn(); } catch (e) {} await flush(); }
    w.t = end; await flush();
  };
  // LND's channel objects. _room = what this box can pay through it (the adapter's own figure, here given)
  const ch = (cp, id, size, walletSats, roomSats, o = {}) => Object.assign({ remote_pubkey: W1, channel_point: cp, chan_id: String(id), alias_scids: [String(id + 9000)], capacity: String(size), remote_balance: String(walletSats), local_balance: String(size - walletSats), initiator: true, active: true, pending_htlcs: [], _room: BigInt(roomSats) * 1000n }, o);
  w.ch = ch;
  const L = { tip: 930000, invoices: new Map(), channels: [ch(A, 101, 1000000, 300000, 690000), ch(B, 102, 500000, 400000, 95000)], calls: [], payments: [], cancelled: [], settled: [], perm: {}, settleErr: null, listErr: false, lookupErr: false, mintErr: null };
  w.L = L;
  w.lndGet = async (p) => {
    L.calls.push('GET ' + p);
    if (p === '/v1/getinfo') return L.tip ? { block_height: L.tip } : { message: 'unavailable' };
    if (p === '/v1/channels') return L.channels === null ? { message: 'unavailable' } : { channels: L.channels };
    if (p.startsWith('/v1/invoice/')) { if (L.lookupErr) return { message: 'unavailable' }; const inv = L.invoices.get(p.slice('/v1/invoice/'.length)); return inv ? Object.assign({}, inv) : { message: 'there are no existing invoices' }; }
    if (p.startsWith('/v1/payments')) { if (L.perm.list) return { message: 'permission denied' }; if (L.listErr) return { message: 'unavailable' }; return { payments: L.payments.slice() }; }
    return {};
  };
  w.lndPost = async (p, body) => {
    L.calls.push('POST ' + p);
    if (p === '/v2/invoices/hodl') { if (L.mintErr) return { message: L.mintErr }; const h = Buffer.from(body.hash, 'base64').toString('hex'); if (L.invoices.has(h)) return { message: 'invoice with payment hash already exists' }; L.invoices.set(h, { state: 'OPEN', value_msat: body.value_msat, htlcs: [], _cltv: body.cltv_expiry, _expiry: body.expiry, _memo: body.memo, _private: body.private }); return { payment_request: 'lnbc1hold' + h.slice(0, 20) }; }
    if (p === '/v2/invoices/settle') { const pre = Buffer.from(body.preimage, 'base64'); const h = sha256Hex(pre); if (L.settleErr) return { message: L.settleErr }; const inv = L.invoices.get(h); if (!inv) return { message: 'invoice not found' }; if (inv.state === 'CANCELED') return { message: 'invoice already canceled' }; inv.state = 'SETTLED'; L.settled.push(h); return {}; }
    if (p === '/v2/invoices/cancel') { const h = Buffer.from(body.payment_hash, 'base64').toString('hex'); const inv = L.invoices.get(h); if (inv && inv.state !== 'SETTLED') inv.state = 'CANCELED'; L.cancelled.push(h); return {}; }
    return {};
  };
  w.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-test-'));
  w.onDeliver = async () => ({ kind: 'refuse', reason: 'no answer set' });
  w.make = (env2) => createMergeRail({ dataDir: w.dir, env: Object.assign({}, env || {}, env2 || {}), log: (s) => w.logs.push(s), now: () => w.t, timers: w.timers, lndGet: w.lndGet, lndPost: w.lndPost,
    proofCheck: (fields, action, pk, rid) => { w.proofs.push({ action, pk, rid }); return w.proofOk ? { ok: true } : { ok: false, code: 'signature required', status: 401 }; },
    plRecord: (k, f) => w.pl.push({ k, f }), leaseTouch: (pk, s) => w.touched.push(pk + ':' + s), localPubkey: () => SELF,
    deliver: async (a) => { const onDisk = (() => { try { return JSON.parse(fs.readFileSync(path.join(w.dir, 'merge', a.hashHex + '.json'), 'utf8')); } catch (e) { return null; } })(); w.delivers.push(Object.assign({ at: w.t, disk_state: onDisk && onDisk.state, disk_out: onDisk && onDisk.out }, a)); return w.onDeliver(a); },
    roomMsat: (c) => c._room, blocked: (cp) => w.blockedCps.includes(cp),
    openFeeMsat: (amountMsat) => { const f = BigInt(amountMsat) / 100n; return f > 2000000n ? f : 2000000n; },   // made up: 1 %, at least 2,000 sats
    sizeForMsat: (msat) => Math.ceil(Number(msat) / 1000) + 100000, maxChannelSats: () => 2000000,
    canOpen: async (client, size) => { w.canOpenAsked = { client, size }; return w.canOpen; },
    feeRateSatVb: async () => w.rate, pendingWithPeer: async () => { if (w.pending === 'throw') throw new Error('unavailable'); return typeof w.pending === 'number' ? { opening_by_provider: w.pending, opening_by_wallet: 0, closing: 0 } : w.pending; }, peerConnected: async () => w.connected, hashInUse: () => w.inUse });
  w.call = async (rail, method, sub, body, query) => {
    let out = null;
    const req = { url: '/v1/merge/' + sub + (query ? '?' + new URLSearchParams(query).toString() : '') };
    const handled = await rail.handle(req, {}, '/v1/merge/' + sub, method, '127.0.0.1', async () => body, (res, data, status) => { out = { status: status || 200, data }; });
    return handled ? out : null;
  };
  w.secret = () => { const pre = crypto.randomBytes(32).toString('hex'); return { pre, hash: sha256Hex(Buffer.from(pre, 'hex')), secret: crypto.randomBytes(32).toString('hex') }; };
  // the wallet's shards arrive: LND holds the full amount. `via` = the channel ids the shards came through
  w.accept = (hash, o = {}) => {
    const inv = L.invoices.get(hash); inv.state = 'ACCEPTED'; const total = BigInt(o.paid || inv.value_msat); const via = o.via || ['102']; const ends = o.ends || via.map(() => L.tip + 240);
    const each = total / BigInt(via.length);
    inv.htlcs = via.map((id, i) => ({ state: 'ACCEPTED', chan_id: id, expiry_height: ends[i], amt_msat: (i === via.length - 1 ? total - each * BigInt(via.length - 1) : each).toString() }));
  };
  w.rec = (hash) => { try { return JSON.parse(fs.readFileSync(path.join(w.dir, 'merge', hash + '.json'), 'utf8')); } catch (e) { return null; } };
  w.ok = (pre, chan) => ({ kind: 'attempt', attempt: { status: 'SUCCEEDED', preimage: Buffer.from(pre, 'hex') }, innerMsat: '0', feeMsat: 0n, chan: { channel_point: chan } });
  return w;
}
const SEND = { [A]: '299600000', [B]: '399600000' };
async function started(w, rail, o = {}) {
  const s = w.secret();
  const r = await w.call(rail, 'POST', 'start', Object.assign({ client_pubkey: W1, payment_hash: s.hash, payment_secret: s.secret, way: 'existing', stay: A, can_send: SEND, max_fee_msat: '99000000' }, o));
  return { s, r };
}

(async () => {
  // ── a. settings: on unless false (the operator, 12-24: "should default to on") ──
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const S = rail.settings();
    check(S.enabled === true && S.new_channel === true, 'a1 nothing set: merges are offered, into a channel the wallet has and into a new one');
    check(S.fee_sats === 0 && S.close_vbytes === 200 && S.least_sats === 1000 && S.lock_blocks === 240 && S.margin_blocks === 80 && S.max_open_wallet === 1, 'a2 the merge fee is zero unless set; a close counts 200 vB; lock 240, margin 80; one merge for one wallet at a time', S);
    const c = rail.capability();
    check(c.v === 1 && c.enabled === true && c.into_existing === true && c.new_channel === true && c.merge_fee_sats === 0, 'a3 the capability says both ways and the fee', c);
    check(w.logs.some((l) => /^\[MERGE\] offered — into a channel the wallet has: yes; into a new channel: yes; merge fee 0 sats/.test(l)), 'a4 the boot line says what is offered', w.logs);
    const off = makeWorld().make({ MERGE_ENABLED: 'false' }); await off.boot();
    check(off.settings().enabled === false && off.capability().enabled === false, 'a5 MERGE_ENABLED=false turns it off');
    const w2 = makeWorld(); const r2 = w2.make({ MERGE_ENABLED: 'FALSE ', MERGE_NEW_CHANNEL: 'false', MERGE_FEE_SATS: '-5000', MERGE_LOCK_BLOCKS: '10', MERGE_MARGIN_BLOCKS: '1', MERGE_CLOSE_VBYTES: '5' });
    check(r2.settings().enabled === false && r2.settings().new_channel === false && r2.settings().fee_sats === -5000 && r2.settings().lock_blocks === 170 && r2.settings().margin_blocks === 40 && r2.settings().close_vbytes === 100, 'a6 a negative merge fee is taken; the lock is never under 170, the margin never under 40, a close never under 100 vB', r2.settings());
    const w3 = makeWorld(); w3.L.perm.list = true; const r3 = w3.make(); await r3.boot();
    check(r3.capability().enabled === false && w3.logs.some((l) => /may not call \/lnrpc\.Lightning\/ListPayments/.test(l)), 'a7 a key that may not list payments: not offered, and the journal names the call');
    const q3 = await w3.call(r3, 'POST', 'quote', { client_pubkey: W1, can_send: SEND });
    check(q3.status === 503, 'a8 … and a quote is refused', q3);
  }

  // ── b. the plan ──
  {
    const w = makeWorld({ MERGE_FEE_SATS: '250' }); const rail = w.make(); await rail.boot();
    const q = await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: SEND });
    const d = q.data, wa = d.ways.find((x) => x.stay === A), wb = d.ways.find((x) => x.stay === B), wn = d.ways.find((x) => x.way === 'new');
    check(q.status === 200 && d.ok && d.channels.length === 2 && d.ways.length === 3 && d.refusal === null, 'b1 a wallet with two channels gets three ways: A stays, B stays, a new channel', d);
    check(wa.fits && wa.amount_msat === '399600000' && wa.fee.closes_msat === '1000000' && wa.fee.merge_msat === '250000' && wa.fee.open_msat === '0' && wa.fee.total_msat === '1250000' && wa.deliver_msat === '398350000' && JSON.stringify(wa.close) === JSON.stringify([B]), 'b2 A stays: everything the wallet can send out of B moves; the fee is B\'s close (5 sat/vB × 200 vB) plus the merge fee; no opening fee', wa);
    check(!wb.fits && wb.why_not === 'no room' && wb.amount_msat === '299600000', 'b3 B stays: A\'s 299,600 sats do not fit B\'s room of 95,000 — "no room"', wb);
    check(wn.fits && wn.amount_msat === '699200000' && wn.fee.open_msat === '6992000' && wn.fee.closes_msat === '2000000' && wn.fee.total_msat === '9242000' && wn.deliver_msat === '689958000' && wn.size_sats === 1500000 && wn.close.length === 2, 'b4 a new channel: both channels close, the opening fee at the listed price is its own part, the size is the old sizes added together', wn);
    check(d.pick && d.pick.way === 'existing' && d.pick.stay === A, 'b5 the pick: a channel the wallet has, where one has room', d.pick);
    check(d.merge_fee_sats === 250 && d.close_fee_sats === 1000 && d.into_existing === true && d.new_channel === true && d.lock_blocks === 240 && d.channels[0].opened_by === 'provider', 'b6 the quote carries the merge fee, one close\'s figure, both ways, the lock');
    check(w.proofs.length === 1 && w.proofs[0].action === 'merge' && w.proofs[0].rid === 'quote:' + W1 && fs.readdirSync(path.join(w.dir, 'merge')).length === 0 && !w.L.calls.includes('POST /v2/invoices/hodl'), 'b7 a quote is signed as "merge", records nothing and makes no invoice');
    // both fit → the larger stays; the same size → more room
    w.L.channels = [w.ch(A, 101, 1000000, 300000, 690000), w.ch(B, 102, 500000, 100000, 395000)];
    let p = (await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: { [A]: '299600000', [B]: '99600000' } })).data;
    check(p.ways.filter((x) => x.way === 'existing' && x.fits).length === 2 && p.pick.stay === A, 'b8 both have room: the larger channel stays', p.pick);
    w.L.channels = [w.ch(A, 101, 500000, 100000, 390000), w.ch(B, 102, 500000, 100000, 395000)];
    p = (await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: { [A]: '99600000', [B]: '99600000' } })).data;
    check(p.pick.stay === B, 'b9 the same size: the one with more room stays', p.pick);
    // none has room → a new channel; not offered → nothing
    w.L.channels = [w.ch(A, 101, 1000000, 900000, 95000), w.ch(B, 102, 500000, 400000, 95000)];
    const full = { [A]: '899000000', [B]: '399600000' };
    p = (await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: full })).data;
    check(p.ways.filter((x) => x.way === 'existing').every((x) => !x.fits && x.why_not === 'no room') && p.pick && p.pick.way === 'new' && p.pick.size_sats === 1500000 && w.canOpenAsked.size === 1500000, 'b10 no channel has room: the pick is a new channel, and the box was asked whether it may open that size', p.pick);
    w.canOpen = { ok: false, reason: 'this provider cannot fund a channel of this size right now' };
    p = (await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: full })).data;
    check(p.pick === null && p.ways.find((x) => x.way === 'new').why_not === 'this provider cannot fund a channel of this size right now', 'b11 … and when the box may not open it, there is no pick and the reason is said', p.ways.find((x) => x.way === 'new'));
    w.canOpen = { ok: true };
    const railNo = makeWorld({ MERGE_NEW_CHANNEL: 'false' }); railNo.L.channels = w.L.channels; const rn = railNo.make(); await rn.boot();
    p = (await railNo.call(rn, 'POST', 'quote', { client_pubkey: W1, can_send: full })).data;
    check(p.pick === null && p.ways.find((x) => x.way === 'new').why_not === 'not offered' && p.new_channel === false, 'b12 MERGE_NEW_CHANNEL=false: the new channel is "not offered"');
    // too large for one channel
    w.L.channels = [w.ch(A, 101, 1500000, 1400000, 95000), w.ch(B, 102, 1000000, 900000, 95000)];
    p = (await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: { [A]: '1399000000', [B]: '899000000' } })).data;
    check(p.pick === null && p.ways.find((x) => x.way === 'new').why_not === 'too large for one channel here', 'b13 a balance that does not fit this provider\'s largest channel: refused, and said');
    // a channel the wallet opened: its close is not in the fee
    w.L.channels = [w.ch(A, 101, 1000000, 300000, 690000), w.ch(B, 102, 500000, 400000, 95000, { initiator: false })];
    p = (await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: SEND })).data;
    check(p.ways.find((x) => x.stay === A).fee.closes_msat === '0' && p.ways.find((x) => x.stay === A).fee.total_msat === '250000' && p.channels[1].opened_by === 'wallet', 'b14 a closed channel the WALLET opened: its close fee is the wallet\'s and is not in this box\'s fee');
    // nothing to move; under the least
    p = (await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: { [A]: '299600000' } })).data;
    check(p.ways.find((x) => x.stay === A).why_not === 'nothing to move', 'b15 nothing to send out of the other channel: "nothing to move"');
    p = (await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: { [A]: '299600000', [B]: '1200000' } })).data;
    check(p.ways.find((x) => x.stay === A).why_not === 'under the least amount', 'b16 what would arrive is under the least amount');
    // refusals
    const base = () => [w.ch(A, 101, 1000000, 300000, 690000), w.ch(B, 102, 500000, 400000, 95000)];
    const why = async () => (await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: SEND })).data;
    w.L.channels = [base()[0]]; p = await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: { [A]: '1' } });
    check(p.data.refusal === 'two or more channels with this provider are needed' && p.data.pick === null, 'b17 one channel: nothing to merge');
    // 0.160.0: ONLY A CHANNEL THIS BOX IS OPENING keeps a merge waiting — each reason in its own words, and one journal line for every plan that gives no merge
    w.L.channels = base(); w.pending = 1; w.logs.length = 0; let q18 = await why();
    check(q18.refusal === 'this provider is opening a channel to this wallet' && q18.pick === null && JSON.stringify(q18.pending) === JSON.stringify({ opening_by_provider: 1, opening_by_wallet: 0, closing: 0 }), 'b18 a channel THIS BOX is opening to the wallet: not now, in its own words; the answer says what is pending', q18);
    check(w.logs.length === 1 && w.logs[0] === '[MERGE] plan for ' + W1.slice(0, 16) + '…: REFUSED — this provider is opening a channel to this wallet · 2 channel(s) listed · pending with this wallet: 1 this box is opening, 0 the wallet is opening, 0 closing', 'b18a the journal: one line — who asked, the reason, the channels listed, what LND lists as pending by kind', w.logs);
    w.pending = { opening_by_provider: 0, opening_by_wallet: 1, closing: 0 }; w.logs.length = 0; q18 = await why();
    check(q18.refusal === null && q18.pick && q18.pick.way === 'existing' && q18.pending.opening_by_wallet === 1 && w.logs.length === 0, 'b18b an opening the WALLET started (LND keeps such a record about two weeks after the wallet gave it up): NO refusal — the plan is given, the answer says so, and a plan that is given writes no line', [q18.refusal, q18.pending, w.logs]);
    w.pending = { opening_by_provider: 0, opening_by_wallet: 2, closing: 3 }; q18 = await why();
    check(q18.refusal === null && !!q18.pick && q18.pending.closing === 3, 'b18c channels that are closing (waiting, by force, or the old kind): no refusal', [q18.refusal, q18.pending]);
    w.pending = { opening_by_provider: 2, opening_by_wallet: 1, closing: 1 }; check((await why()).refusal === 'this provider is opening a channel to this wallet', 'b18d one this box is opening among others: not now');
    w.pending = 'throw'; w.logs.length = 0; q18 = await why();
    check(q18.refusal === 'this provider cannot read its pending channels right now' && q18.pending === null && /REFUSED — this provider cannot read its pending channels right now · 2 channel\(s\) listed · pending with this wallet: NOT READABLE$/.test(w.logs[0] || ''), 'b19 the pending list cannot be read: not now, in its own words (never assumed empty); the journal says NOT READABLE', [q18.refusal, w.logs]);
    w.pending = 'three'; check((await why()).refusal === 'this provider cannot read its pending channels right now', 'b19a a count that is no count by kind is taken as not readable'); w.pending = 0;
    w.blockedCps = [B]; check((await why()).refusal === 'this provider is giving up a channel with this wallet', 'b20 a channel this box is abandoning: not now, in its own words'); w.blockedCps = [];
    check(!/opening or closing/.test(fs.readFileSync(path.join(__dirname, 'merge.js'), 'utf8')), 'b20a the one sentence that stood for three reasons ("… is opening or closing") is gone from the module');
    w.L.channels = base(); w.L.channels[1].pending_htlcs = [{}]; check((await why()).refusal === 'a payment is still on its way', 'b21 a payment in flight on any of them: not now');
    w.L.channels = base(); w.L.channels[0].active = false; check((await why()).refusal === 'a channel is not ready', 'b22 a channel that is not active: not now');
    w.L.channels = base(); w.connected = false; check((await why()).refusal === 'a channel is not ready', 'b23 the wallet is not connected: not now'); w.connected = true;
    w.rate = null; check((await why()).refusal === 'this provider cannot read a fee rate right now', 'b24 no fee rate from LND: not now (a close is never quoted at a guess)'); w.rate = 5;
    // can_send is the wallet's own, and is checked
    const badSend = async (cs) => (await w.call(rail, 'POST', 'quote', { client_pubkey: W1, can_send: cs }));
    check((await badSend({ [C]: '1' })).status === 400 && (await badSend({ [B]: '400000001' })).status === 400 && (await badSend({ [B]: '1.5' })).status === 400 && (await badSend([1])).status === 400 && (await badSend(undefined)).status === 400, 'b25 can_send: a channel that is not this wallet\'s, more than the wallet has, not a whole number, not a map — each refused');
    w.L.channels = null; check((await badSend(SEND)).status === 503, 'b26 the channel list cannot be read: refused, nothing guessed'); w.L.channels = base();
    w.proofOk = false; check((await badSend(SEND)).status === 401, 'b27 no proof: refused'); w.proofOk = true;
    // a negative fee never takes the whole fee under zero
    const wNeg = makeWorld({ MERGE_FEE_SATS: '-5000' }); const rNeg = wNeg.make(); await rNeg.boot();
    p = (await wNeg.call(rNeg, 'POST', 'quote', { client_pubkey: W1, can_send: SEND })).data;
    check(p.ways.find((x) => x.stay === A).fee.total_msat === '0' && p.ways.find((x) => x.stay === A).deliver_msat === '399600000' && p.ways.find((x) => x.stay === A).fee.merge_msat === '-5000000', 'b28 a negative merge fee: the whole fee stops at zero, and the wallet gets all it sent');
    // another wallet has no channels here
    p = (await w.call(rail, 'POST', 'quote', { client_pubkey: W2, can_send: {} })).data;
    check(p.channels.length === 0 && p.refusal === 'two or more channels with this provider are needed', 'b29 a wallet sees only its own channels');
  }

  // ── c. the start ──
  {
    const w = makeWorld({ MERGE_FEE_SATS: '250' }); const rail = w.make(); await rail.boot();
    const s0 = w.secret(); const body = { client_pubkey: W1, payment_hash: s0.hash, payment_secret: s0.secret, way: 'existing', stay: A, can_send: SEND, max_fee_msat: '1250000' };
    const bad = async (o) => (await w.call(rail, 'POST', 'start', Object.assign({}, body, o))).status;
    check((await bad({ payment_hash: 'zz' })) === 400 && (await bad({ payment_secret: '' })) === 400 && (await bad({ way: 'both' })) === 400 && (await bad({ stay: 'x' })) === 400 && (await bad({ max_fee_msat: undefined })) === 400 && (await bad({ client_pubkey: 'x' })) === 400, 'c1 a start without its hash, secret, way, channel to stay, fee ceiling or key is refused');
    let r = await w.call(rail, 'POST', 'start', Object.assign({}, body, { max_fee_msat: '1249999' }));
    check(r.status === 409 && r.data.code === 'fee_changed' && r.data.fee.total_msat === '1250000' && w.L.invoices.size === 0, 'c2 the fee is above what the wallet agreed to: refused with the new figures, no invoice made', r);
    r = await w.call(rail, 'POST', 'start', Object.assign({}, body, { stay: B }));
    check(r.status === 409 && r.data.code === 'not_possible' && r.data.why_not === 'no room' && w.L.invoices.size === 0, 'c3 the channel named to stay has no room: refused', r);
    r = await w.call(rail, 'POST', 'start', Object.assign({}, body, { stay: C }));
    check(r.status === 400 && w.L.invoices.size === 0, 'c4 the channel named to stay is not one of this wallet\'s: refused', r);
    w.pending = 1; w.logs.length = 0; r = await w.call(rail, 'POST', 'start', body); check(r.status === 409 && r.data.code === 'not_now' && r.data.error === 'this provider is opening a channel to this wallet' && /^\[MERGE\] start for .*REFUSED — this provider is opening a channel to this wallet/.test(w.logs[0] || ''), 'c5 a channel this box is opening at that moment: the start is refused in the same words, and the journal has its line', [r.data, w.logs]); w.pending = 0;
    w.pending = { opening_by_provider: 0, opening_by_wallet: 1, closing: 1 }; r = await w.call(rail, 'POST', 'start', Object.assign({}, body, { max_fee_msat: '0' })); check(r.status === 409 && r.data.code === 'fee_changed' && w.L.invoices.size === 0, 'c5a an opening the wallet started, and a closing channel, at that moment: the start is NOT refused for them (it goes on to its next check — here the fee, asked with a limit of 0 so that nothing is started)', r.data); w.pending = 0;
    w.inUse = true; r = await w.call(rail, 'POST', 'start', body); check(r.status === 409 && /already in use/.test(r.data.error), 'c6 a hash another rail of this box holds: refused'); w.inUse = false;
    w.proofOk = false; check((await bad({})) === 401, 'c7 no proof: refused'); w.proofOk = true;
    r = await w.call(rail, 'POST', 'start', body);
    const inv = w.L.invoices.get(s0.hash), rec = w.rec(s0.hash);
    check(r.status === 200 && r.data.ok && r.data.hold.bolt11 && r.data.amount_msat === '399600000' && r.data.deliver_msat === '398350000' && r.data.fee_msat === '1250000' && r.data.way === 'existing' && r.data.stay === A && JSON.stringify(r.data.close) === JSON.stringify([B]) && r.data.lock_blocks === 240 && r.data.provider === SELF, 'c8 the start answers with the hold invoice, what moves, the fee, what arrives', r.data);
    check(inv && inv.value_msat === '399600000' && inv._cltv === '240' && inv._expiry === '180' && inv._private === true, 'c9 the hold invoice is on the wallet\'s hash, for what moves, with the lock asked and three minutes of life', inv);
    check(rec && rec.state === 'quoted' && rec.secret === s0.secret && rec.client_pubkey === W1 && rec.close.length === 1 && rec.close[0].channel_point === B && rec.close[0].ids.includes('102') && rec.close[0].ids.includes('9102'), 'c10 the record is on disk: the channels to close with every id LND knows them by', rec);
    check(w.proofs[w.proofs.length - 1].rid === 'start:' + s0.hash, 'c11 the start is signed for its hash');
    const again = await w.call(rail, 'POST', 'start', body);
    check(again.status === 200 && again.data.hold.bolt11 === r.data.hold.bolt11 && w.L.invoices.size === 1, 'c12 asked again: the same answer, no second invoice');
    const other = await w.call(rail, 'POST', 'start', Object.assign({}, body, { payment_secret: 'cd'.repeat(32) }));
    check(other.status === 409, 'c13 the same hash with another secret: refused');
    const s1 = w.secret(); const second = await w.call(rail, 'POST', 'start', Object.assign({}, body, { payment_hash: s1.hash, payment_secret: s1.secret }));
    check(second.status === 429, 'c14 one merge for one wallet at a time', second);
    const st = await w.call(rail, 'GET', 'status', null, { client_pubkey: W1 });
    check(st.status === 200 && st.data.merges.length === 1 && st.data.merges[0].payment_hash === s0.hash && st.data.merges[0].secret === undefined && st.data.settings.enabled === true, 'c15 the wallet reads its own merge; the secret is not in what it reads', st.data);
    const st2 = await w.call(rail, 'GET', 'status', null, { client_pubkey: W2 });
    check(st2.data.merges.length === 0, 'c16 another wallet reads none of it');
    const cx = await w.call(rail, 'POST', 'cancel', { client_pubkey: W2, payment_hash: s0.hash });
    check(cx.status === 404 && w.L.cancelled.length === 0, 'c17 another wallet cannot cancel it — and is not told it exists');
    const c = await w.call(rail, 'POST', 'cancel', { client_pubkey: W1, payment_hash: s0.hash });
    check(c.status === 200 && c.data.state === 'cancelled' && w.L.cancelled.includes(s0.hash) && w.rec(s0.hash).state === 'cancelled', 'c18 its own wallet cancels it before anything is paid: the hold invoice is cancelled');
    w.L.mintErr = 'unavailable'; const s2 = w.secret(); r = await w.call(rail, 'POST', 'start', Object.assign({}, body, { payment_hash: s2.hash, payment_secret: s2.secret }));
    check(r.status === 502 && !w.rec(s2.hash), 'c19 LND cannot make the invoice: refused, nothing recorded'); w.L.mintErr = null;
    const offW = makeWorld({ MERGE_ENABLED: 'false' }); const offR = offW.make(); await offR.boot();
    check((await started(offW, offR)).r.status === 503, 'c20 off: a start is refused');
  }

  // ── d. the move, into a channel the wallet has ──
  {
    const w = makeWorld({ MERGE_FEE_SATS: '250' }); const rail = w.make(); await rail.boot();
    const { s, r } = await started(w, rail);
    check(r.status === 200, 'd0 started');
    await w.advance(2000);
    check(w.delivers.length === 0 && w.rec(s.hash).state === 'quoted', 'd1 nothing is paid while the shards have not arrived');
    w.onDeliver = async () => w.ok(s.pre, A);
    w.accept(s.hash, { via: ['102'] });
    await w.advance(1500);
    const d = w.delivers[0], rec = w.rec(s.hash);
    check(w.delivers.length === 1 && d.client === W1 && d.hashHex === s.hash && d.secretHex === s.secret && d.amountMsat === '398350000' && d.feeMsat === '0' && d.finalCltvDelta === 80 && d.tag === 'MERGE', 'd2 with all shards held, ONE delivery: the wallet\'s own hash and secret, what moves less the fee, no fee taken inside the delivery', d);
    check(d.only && d.only.channelPoint === A && d.only.newChannelSats === undefined, 'd3 the delivery is asked for the channel that stays and no other', d.only);
    check(d.disk_state === 'paying' && d.disk_out === 'maybe', 'd4 "paying — a payment may be out" is on disk BEFORE the delivery is called');
    check(rec.state === 'done' && rec.preimage === s.pre && rec.paid_through === A && w.L.settled.includes(s.hash) && !w.L.cancelled.includes(s.hash), 'd5 the wallet took it: the hold invoice is settled with the preimage the take gave; never cancelled', rec);
    check(w.pl.length === 1 && w.pl[0].k === 'merge_fee' && w.pl[0].f.msat === 1250000 && w.pl[0].f.moved_msat === 398350000 && w.pl[0].f.way === 'existing' && w.touched.includes(W1 + ':merge'), 'd6 the fee is in the PL as its own kind; no opening fee is booked', w.pl);
    check(w.logs.some((l) => /MERGED \(at once\)/.test(l) && /The wallet closes 1 channel/.test(l)) && !w.L.calls.some((c) => /close/i.test(c)), 'd7 the journal says it; this box closes no channel');
  }
  // what stops it before anything is paid
  const stops = async (label, prep, expect) => {
    const w = makeWorld({ MERGE_FEE_SATS: '250' }); const rail = w.make(); await rail.boot();
    const { s } = await started(w, rail);
    w.onDeliver = async () => w.ok(s.pre, A);
    await prep(w, s);
    await w.advance(1500);
    const rec = w.rec(s.hash);
    check(rec.state === 'not_paid' && w.delivers.length === 0 && w.L.cancelled.includes(s.hash) && !w.L.settled.includes(s.hash) && expect.test(rec.end_reason), label, rec.end_reason);
  };
  await stops('d8 a shard that came through the channel that STAYS: nothing is paid, the shards go back', async (w, s) => w.accept(s.hash, { via: ['102', '101'] }), /not one of those to close/);
  await stops('d9 a shard through a channel this box does not know: nothing is paid', async (w, s) => w.accept(s.hash, { via: ['777'] }), /not one of those to close/);
  await stops('d10 the shards\' lock is too short for this box\'s payment plus the margin: nothing is paid', async (w, s) => w.accept(s.hash, { via: ['102'], ends: [w.L.tip + 162] }), /lock time/);
  await stops('d11 LND holds another amount than agreed: nothing is paid', async (w, s) => { w.accept(s.hash, { via: ['102'] }); w.L.invoices.get(s.hash).value_msat = '399600001'; }, /not what was agreed/);
  await stops('d12 the block height cannot be read: nothing is paid', async (w, s) => { w.accept(s.hash, { via: ['102'] }); w.L.tip = 0; }, /block height/);
  {
    // the alias id is taken too; a lock of exactly margin + 83 passes
    const w = makeWorld({ MERGE_FEE_SATS: '250' }); const rail = w.make(); await rail.boot();
    const { s } = await started(w, rail);
    w.onDeliver = async () => w.ok(s.pre, A);
    w.accept(s.hash, { via: ['9102'], ends: [w.L.tip + 163] });
    await w.advance(1500);
    check(w.rec(s.hash).state === 'done', 'd13 a shard LND names by the channel\'s other id is the same channel; a lock of exactly the payment\'s 80 + 3 + the margin is enough');
  }
  // the delivery's answers
  const after = async (answer, more) => {
    const w = makeWorld({ MERGE_FEE_SATS: '250' }); const rail = w.make(); await rail.boot();
    const { s } = await started(w, rail);
    w.onDeliver = async () => (typeof answer === 'function' ? answer(w, s) : answer);
    w.accept(s.hash, { via: ['102'] });
    await w.advance(1500);
    if (more) await more(w, s, rail);
    return { w, s, rail, rec: w.rec(s.hash) };
  };
  {
    let x = await after({ kind: 'refuse', reason: 'the channel named for this payment lacks the room' });
    check(x.rec.state === 'not_paid' && /lacks the room/.test(x.rec.end_reason) && x.w.L.cancelled.includes(x.s.hash) && x.w.delivers.length === 1, 'd14 the delivery refuses (the one channel lacks the room): the shards go back; no other channel is tried', x.rec.end_reason);
    x = await after({ kind: 'attempt', attempt: { status: 'FAILED', failure: { code: 'TEMPORARY_CHANNEL_FAILURE' } } });
    check(x.rec.state === 'not_paid' && /temporary channel failure/.test(x.rec.end_reason) && x.w.L.cancelled.includes(x.s.hash), 'd15 LND says the one attempt failed: the shards go back', x.rec.end_reason);
    x = await after({ kind: 'rejected', error: 'unable to route' }, async (w) => { await w.advance(60000); });
    check(x.rec.state === 'paying' && x.rec.out === 'maybe' && !x.w.L.cancelled.includes(x.s.hash) && x.w.delivers.length === 1, 'd16 LND rejected the send: its words are not parsed — LND\'s list decides; a minute on, nothing is cancelled and nothing sent again');
    await x.w.advance(60000);
    check(x.w.rec(x.s.hash).state === 'not_paid' && x.w.L.cancelled.includes(x.s.hash), 'd16b … LND lists no payment under the hash 90 s after the send, twice: the shards go back');
    // retry: nothing was sent — asked again, inside the window
    let calls = 0;
    x = await after((w, s) => (++calls < 3 ? { kind: 'retry', reason: 'no live tip' } : w.ok(s.pre, A)), async (w) => { await w.advance(8000); });
    check(x.rec.state === 'done' && x.w.delivers.length === 3 && !x.w.L.cancelled.includes(x.s.hash) && x.w.delivers[1].disk_out === 'maybe', 'd17 "retry" (nothing was sent): the delivery is asked again and the merge completes', { n: x.w.delivers.length, st: x.rec.state });
    x = await after({ kind: 'retry', reason: 'no live tip' }, async (w) => { await w.advance(30000); });
    check(x.rec.state === 'paying' && x.rec.out === 'none' && !x.w.L.cancelled.includes(x.s.hash), 'd18 … still inside its 45 s it is not given up');
    x = await after({ kind: 'retry', reason: 'no live tip' }, async (w) => { await w.advance(60000); });
    check(x.rec.state === 'not_paid' && /could not be started \(no live tip\)/.test(x.rec.end_reason) && x.w.L.cancelled.includes(x.s.hash), 'd19 … past 45 s with nothing sent: the shards go back', x.rec.end_reason);
    // LND may own a payment: never cancelled on a guess
    x = await after({ kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', failure: { code: 'F3_HARD_TIMEOUT' }, preimage: Buffer.alloc(0) } }, async (w) => { await w.advance(600000); });
    check(x.rec.state === 'not_paid' && /never started/.test(x.rec.end_reason), 'd20 a hard timeout and LND lists NO payment under the hash: after 90 s and two reads the shards go back');
    x = await after({ kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', preimage: Buffer.alloc(0) } }, async (w) => { await w.advance(80000); });
    check(x.rec.state === 'paying' && x.rec.out === 'maybe' && !x.w.L.cancelled.includes(x.s.hash) && x.w.delivers.length === 1, 'd21 … before those 90 s: the hold invoice is kept and nothing is sent again');
    x = await after({ kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', preimage: Buffer.alloc(0) } }, async (w, s) => { w.L.payments = [{ payment_hash: s.hash, status: 'IN_FLIGHT' }]; await w.advance(600000); });
    check(x.rec.state === 'paying' && !x.w.L.cancelled.includes(x.s.hash) && x.w.delivers.length === 1, 'd22 LND lists the payment IN FLIGHT: waited for, ten minutes and longer — never cancelled, never sent again');
    x = await after({ kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', preimage: Buffer.alloc(0) } }, async (w, s) => { w.L.payments = [{ payment_hash: s.hash, status: 'SUCCEEDED', payment_preimage: s.pre }]; await w.advance(12000); });
    check(x.rec.state === 'done' && x.w.L.settled.includes(x.s.hash) && x.w.logs.some((l) => /MERGED \(found in LND's list\)/.test(l)), 'd23 LND lists it SUCCEEDED: the hold invoice is settled with the preimage from LND\'s list');
    x = await after({ kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', preimage: Buffer.alloc(0) } }, async (w, s) => { w.L.payments = [{ payment_hash: s.hash, status: 'FAILED', failure_reason: 'FAILURE_REASON_ERROR' }]; await w.advance(12000); });
    check(x.rec.state === 'not_paid' && x.w.L.cancelled.includes(x.s.hash), 'd24 LND lists it FAILED: the shards go back');
    x = await after({ kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', preimage: Buffer.alloc(0) } }, async (w) => { w.L.listErr = true; await w.advance(900000); });
    check(x.rec.state === 'paying' && !x.w.L.cancelled.includes(x.s.hash), 'd25 LND\'s list cannot be read: waited — a list that could not be given is never read as "no payment"');
    x = await after({ kind: 'rejected', error: 'payment is in flight' }, async (w) => { await w.advance(30000); });
    check(x.rec.state === 'paying' && x.rec.out === 'maybe' && !x.w.L.cancelled.includes(x.s.hash) && x.w.delivers.length === 1, 'd26 LND says a payment is already in flight: kept, not sent again');
    x = await after(() => { throw new Error('socket hang up'); }, async (w) => { await w.advance(30000); });
    check(x.rec.state === 'paying' && x.rec.out === 'maybe' && !x.w.L.cancelled.includes(x.s.hash) && x.w.delivers.length === 1, 'd27 the delivery call broke with no answer: a payment may be out — kept, not sent again');
    x = await after((w, s) => w.ok('ab'.repeat(32), A), async (w) => { await w.advance(30000); });
    check(x.rec.state === 'paying' && !x.w.L.settled.includes(x.s.hash) && !x.w.L.cancelled.includes(x.s.hash), 'd28 a preimage that does not open the hash settles nothing');
    { const rr = x.rail.records().get(x.s.hash); const got = await x.rail._collect(rr, 'ab'.repeat(32), 'asked directly');
      check(got === false && rr.state === 'paying' && !rr.preimage && !x.w.L.calls.includes('POST /v2/invoices/settle'), 'd28b the collecting itself refuses a preimage that does not open the hash — LND is not even asked'); }
    // the settle
    x = await after((w, s) => { w.L.settleErr = 'unavailable'; return w.ok(s.pre, A); });
    check(x.rec.state === 'settling' && x.rec.preimage === x.s.pre && x.rec.settle_tries === 1 && !x.w.L.cancelled.includes(x.s.hash), 'd29 the wallet is paid and the settle fails: the preimage is on disk, the record is "settling"', x.rec);
    x.w.L.settleErr = null; await x.w.advance(16000);
    check(x.w.rec(x.s.hash).state === 'done' && x.w.L.settled.includes(x.s.hash) && x.w.delivers.length === 1, 'd30 … the settle alone is tried again (every 15 s) — the payment to the wallet is never sent twice');
    x = await after((w, s) => { w.L.settleErr = 'invoice already canceled'; w.L.invoices.get(s.hash).state = 'CANCELED'; return w.ok(s.pre, A); });
    check(x.rec.state === 'lost' && x.w.logs.some((l) => /LOST — the wallet was paid/.test(l)), 'd31 paid, and the hold invoice was gone: LOST, said loudly, the record kept');
    // cancel once paying is refused
    x = await after({ kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', preimage: Buffer.alloc(0) } });
    const c = await x.w.call(x.rail, 'POST', 'cancel', { client_pubkey: W1, payment_hash: x.s.hash });
    check(c.status === 409 && !x.w.L.cancelled.includes(x.s.hash), 'd32 the wallet cannot cancel once the payment to it may be out', c);
  }
  // nobody pays
  {
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const { s } = await started(w, rail);
    await w.advance(200000);
    check(w.rec(s.hash).state === 'expired' && w.L.cancelled.includes(s.hash) && w.delivers.length === 0, 'd33 the shards never come: the merge ends after its three minutes, the hold invoice is cancelled');
    const next = await started(w, rail);
    check(next.r.status === 200, 'd34 … and the wallet can start another');
  }

  // ── e. the move, into a new channel ──
  {
    const w = makeWorld({ MERGE_FEE_SATS: '250' }); const rail = w.make(); await rail.boot();
    w.L.channels = [w.ch(A, 101, 1000000, 900000, 95000), w.ch(B, 102, 500000, 400000, 95000)];
    const full = { [A]: '899000000', [B]: '399600000' };
    const { s, r } = await started(w, rail, { way: 'new', stay: undefined, can_send: full });
    check(r.status === 200 && r.data.way === 'new' && r.data.stay === null && r.data.size_sats === 1500000 && r.data.close.length === 2 && r.data.fee.open_msat === '12986000' && r.data.fee_msat === '15236000' && r.data.deliver_msat === '1283364000', 'e1 a start into a new channel: both channels close, the opening fee is its own part of the fee', r.data);
    w.onDeliver = async () => w.ok(s.pre, N);
    w.accept(s.hash, { via: ['101', '102'] });
    await w.advance(1500);
    const d = w.delivers[0], rec = w.rec(s.hash);
    check(w.delivers.length === 1 && d.only && d.only.newChannelSats === 1500000 && d.only.channelPoint === undefined && d.amountMsat === '1283364000' && d.feeMsat === '0', 'e2 the delivery is asked for a NEW channel of the agreed size and no other; the opening fee is in the merge\'s fee, never taken twice', d.only);
    check(rec.state === 'done' && rec.paid_through === N, 'e3 the wallet took it through the new channel');
    check(w.pl.length === 2 && w.pl[0].k === 'open_fee' && w.pl[0].f.msat === 12986000 && w.pl[1].k === 'merge_fee' && w.pl[1].f.msat === 2250000, 'e4 the PL: the opening fee among the opening fees, the rest as the merge fee', w.pl);
  }
  {
    // asked again after "retry": a channel that listed meanwhile is used; one still opening is waited for; else a new one
    const mk = async () => { const w = makeWorld({ MERGE_FEE_SATS: '250' }); const rail = w.make(); await rail.boot(); w.L.channels = [w.ch(A, 101, 1000000, 900000, 95000), w.ch(B, 102, 500000, 400000, 95000)]; const st = await started(w, rail, { way: 'new', stay: undefined, can_send: { [A]: '899000000', [B]: '399600000' } }); return { w, rail, s: st.s }; };
    let { w, s } = await mk(); let calls = 0;
    w.onDeliver = async () => { calls++; if (calls === 1) { w.L.channels.push(w.ch(N, 103, 1500000, 0, 1480000)); return { kind: 'retry', reason: 'opened channel never listed' }; } return w.ok(s.pre, N); };
    w.accept(s.hash, { via: ['101', '102'] }); await w.advance(6000);
    check(w.delivers.length === 2 && w.delivers[1].only.channelPoint === N && w.delivers[1].only.newChannelSats === undefined && w.rec(s.hash).state === 'done', 'e5 the channel this merge opened has listed by the second ask: it is used — no second channel is opened beside it', w.delivers.map((x) => x.only));
    ({ w, s } = await mk()); calls = 0;
    w.onDeliver = async () => { calls++; w.pending = 1; return { kind: 'retry', reason: 'open failed: DEADLINE_EXCEEDED' }; };
    w.accept(s.hash, { via: ['101', '102'] }); await w.advance(20000);
    check(w.delivers.length === 1 && w.rec(s.hash).state === 'paying', 'e6 a channel is still opening at LND: waited for — the delivery is not asked to open another');
    await w.advance(40000);
    check(w.rec(s.hash).state === 'not_paid' && w.L.cancelled.includes(s.hash) && w.delivers.length === 1, 'e7 … and past 45 s with nothing sent, the shards go back');
    ({ w, s } = await mk()); calls = 0;
    w.onDeliver = async () => { calls++; w.pending = { opening_by_provider: 0, opening_by_wallet: 1, closing: 1 }; return calls === 1 ? { kind: 'retry', reason: 'open failed: no peer' } : w.ok(s.pre, N); };
    w.accept(s.hash, { via: ['101', '102'] }); await w.advance(6000);
    check(w.delivers.length === 2 && w.delivers[1].only.newChannelSats === 1500000 && w.rec(s.hash).state === 'done', 'e7a an opening the WALLET started (or a closing channel) is not waited for: a new channel is asked for again', w.delivers.map((x) => x.only));
    ({ w, s } = await mk()); calls = 0;
    w.onDeliver = async () => { calls++; return calls === 1 ? { kind: 'retry', reason: 'open failed: no peer' } : w.ok(s.pre, N); };
    w.accept(s.hash, { via: ['101', '102'] }); await w.advance(6000);
    check(w.delivers.length === 2 && w.delivers[1].only.newChannelSats === 1500000 && w.rec(s.hash).state === 'done', 'e8 nothing listed and nothing opening: a new channel is asked for again');
    ({ w, s } = await mk()); calls = 0;
    w.onDeliver = async () => { calls++; if (calls === 1) { w.L.channels[1]._room = 2000000000n; return { kind: 'retry', reason: 'no live tip' }; } return w.ok(s.pre, N); };
    w.accept(s.hash, { via: ['101', '102'] }); await w.advance(6000);
    check(w.delivers.length === 2 && w.delivers[1].only.channelPoint === undefined && w.delivers[1].only.newChannelSats === 1500000, 'e9 a channel that is to CLOSE is never the one paid through, however much room it shows');
  }

  // ── f. a restart in the middle ──
  {
    const w = makeWorld({ MERGE_FEE_SATS: '250' }); const rail = w.make(); await rail.boot();
    const { s } = await started(w, rail);
    w.onDeliver = async () => ({ kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', preimage: Buffer.alloc(0) } });
    w.accept(s.hash, { via: ['102'] }); await w.advance(1500);
    check(w.rec(s.hash).state === 'paying' && w.rec(s.hash).out === 'maybe', 'f1 a merge is paying, a payment may be out');
    // the box stops; a new one starts on the same folder
    w.wheel = []; const n0 = w.delivers.length;
    w.L.payments = [{ payment_hash: s.hash, status: 'SUCCEEDED', payment_preimage: s.pre }];
    const rail2 = w.make(); await rail2.boot(); await w.advance(8000);
    check(w.rec(s.hash).state === 'done' && w.delivers.length === n0 && w.L.settled.includes(s.hash), 'f2 after a restart LND is ASKED what became of it — nothing is sent again blind — and the merge completes');
    check(w.logs.some((l) => /1 open: [0-9a-f]{12} paying/.test(l)), 'f3 the boot line names the open merge');
  }
  {
    const w = makeWorld({ MERGE_FEE_SATS: '250' }); const rail = w.make(); await rail.boot();
    const { s } = await started(w, rail);
    w.onDeliver = async () => ({ kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', preimage: Buffer.alloc(0) } });
    w.accept(s.hash, { via: ['102'] }); await w.advance(1500);
    w.wheel = [];
    const rail2 = w.make({ MERGE_ENABLED: 'false' }); await rail2.boot();
    w.L.payments = [{ payment_hash: s.hash, status: 'SUCCEEDED', payment_preimage: s.pre }];
    await w.advance(8000);
    check(w.rec(s.hash).state === 'done' && rail2.capability().enabled === false, 'f4 turned off with a merge open: the open one runs to its end');
    check((await started(w, rail2)).r.status === 503, 'f5 … and no new one starts');
  }
  {
    // an ended record leaves after 30 days; a LOST one stays
    const w = makeWorld(); const rail = w.make(); await rail.boot();
    const { s } = await started(w, rail);
    await w.call(rail, 'POST', 'cancel', { client_pubkey: W1, payment_hash: s.hash });
    w.t += 31 * 24 * 3600 * 1000; await rail.tick();
    check(!w.rec(s.hash) && !rail.records().has(s.hash), 'f6 an ended merge\'s record is removed after 30 days');
    const sum = rail.summary();
    check(sum.enabled === true && Array.isArray(sum.open) && Array.isArray(sum.ended) && sum.merged === 0 && sum.settings.fee_sats === 0, 'f7 the Console\'s pane has its figures', sum);
  }

  // ── g. the source: what this module may and may not call ──
  {
    const src = fs.readFileSync(path.join(__dirname, 'merge.js'), 'utf8');
    const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    const posts = (code.match(/lndPost\('[^']+'/g) || []).sort();
    check(JSON.stringify(Array.from(new Set(posts))) === JSON.stringify(["lndPost('/v2/invoices/cancel'", "lndPost('/v2/invoices/hodl'", "lndPost('/v2/invoices/settle'"]), 'g1 this module asks LND to make, settle and cancel its hold invoice — and nothing else that changes anything', posts);
    check(!/closechannel|\/v1\/channels\/[^p]|openchannel|sendpayment|router\/send|sendcoins|\/v1\/transactions/i.test(code), 'g2 it closes no channel, opens none itself, sends no payment and no coins of its own');
    check((code.match(/await deliver\(/g) || []).length === 1 && /await deliver\(\{ client: r\.client_pubkey, hashHex: r\.hash, secretHex: r\.secret, amountMsat: r\.deliver_msat, feeMsat: '0', finalCltvDelta: OUT_DELTA, tag: 'MERGE', jitTag: 'merge', only \}\)/.test(code), 'g3 ONE place pays the wallet, always through the one delivery, always with `only`');
    check((code.match(/cancelHold\(/g) || []).length === 2 && /async function giveBack\(r, state, reason\) \{\n    await cancelHold\(r\.hash\);/.test(code), 'g4 ONE place gives the shards back (giveBack) — the hold invoice is cancelled nowhere else');
    const gb = code.slice(code.indexOf('async function outcome('), code.indexOf('async function settleAgain('));
    const allowed = [
      "r.out = 'none'; persist(r);\n      await giveBack(r, 'not_paid', 'the payment to the wallet did not go through (",
      "{ r.out = 'none'; persist(r); await giveBack(r, 'not_paid', 'this provider could not pay through the one channel (",
      "if (now() - r.pay_started_at > S.start_window_s * 1000) await giveBack(r, 'not_paid', 'the payment to the wallet could not be started (' + r.pay_note + ')');",
      "if (now() - r.pay_started_at > S.start_window_s * 1000) { await giveBack(r, 'not_paid', 'the payment to the wallet could not be started (",
      "{ r.out = 'none'; persist(r); await giveBack(r, 'not_paid', 'the payment to the wallet failed (",
      "if (x.none >= 2) await giveBack(r, 'not_paid', 'the payment to the wallet was never started (",
    ];
    check((gb.match(/giveBack\(/g) || []).length === 6 && allowed.every((a) => gb.split(a).length === 2), 'g5 once paying, the shards go back in six places only: LND\'s own FAILED on the one attempt, the delivery\'s own refusal, past the start window with nothing out (twice), LND\'s list saying FAILED, LND twice listing no payment', (gb.match(/giveBack\(/g) || []).length);
    check(/r\.sends = \(r\.sends \|\| 0\) \+ 1; r\.out = 'maybe'; r\.last_send_at = now\(\); persist\(r\);\n    let o;\n    try \{ o = await deliver\(/.test(code), 'g6 "a payment may be out" is written to disk before the delivery is called');
    check(/r\.preimage = preimageHex; r\.state = 'settling'; r\.paid_at = r\.paid_at \|\| now\(\); persist\(r\);/.test(code) && code.indexOf("r.preimage = preimageHex; r.state = 'settling'") < code.indexOf('try { await settleHold(preimageHex); }'), 'g7 the preimage is on disk before the settle is tried');
    check(/enabled: String\(env\.MERGE_ENABLED === undefined \? 'true' : env\.MERGE_ENABLED\)\.trim\(\)\.toLowerCase\(\) !== 'false'/.test(code), 'g8 on unless the provider writes false');
  }

  console.log((bad ? 'FAIL' : 'PASS') + ' · merge.test.js · ' + n + ' checks' + (bad ? ', ' + bad + ' FAILED' : ''));
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error('merge.test.js crashed: ' + (e && e.stack || e)); process.exit(1); });
