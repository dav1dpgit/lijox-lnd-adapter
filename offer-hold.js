'use strict';
// 0.152.0 (BOLT 12 Step 3 — the wallet repository's docs/design/bolt12/step3-r3.md sections 3 and 4, step3-r5.md;
// the operator's words of 2026-12-09 16:22: "offline holds where the capital wasn't tied up beyond the payer's
// node"): THE HOLD AT THE PAYER'S PROVIDER.
//
// A LiJ wallet that pays a payee whose wallet is closed (it got the payee's static invoice) does not send its
// payment into the network to wait there. It asks THIS provider, its own, to hold the payment:
//
//   lijox.offer_hold          the wallet names the payment hash, the payee's amount, the blocks the hold may last and
//                             the payee's routes for the message "a payment is waiting". The hash goes on the list
//                             below for THAT wallet. Nothing is held yet.
//   the interceptor           ONE branch (lij-adapter.js, `offerHold.onHtlc`), entered only for a payment whose hash
//                             is on the list AND that comes in from a channel of the wallet that listed it. It is
//                             held (no answer is written to LND). Every other payment: `undefined` comes back and
//                             the interceptor goes on exactly as before.
//   the offers helper         is told of the held payment; it sends "a payment is waiting" on the payee's routes and
//                             keeps the route the answer comes back by. When "send it now" comes back — or, for a
//                             payee at this same provider, when the payee's channel is active — it calls `go`.
//                             When the helper cannot tell the payee's side, the payment is sent back at once.
//   go                        the held payment is let go: RESUME is written, and LND forwards it as its onion says.
//   lijox.offer_hold_cancel   the wallet user cancelled: the payment is sent back to the wallet (FAIL).
//   the look every 30 s       a hold that has used up its blocks, or whose payment has too few blocks left, is sent
//                             back; a hash that no payment came for in 10 minutes is taken off the list.
//   lijox.offer_hold_state    how it stands, for the wallet that listed it.
//
// THE PROVIDER'S OWN SETTINGS (the .env): OFFER_HOLD=1 turns it on (off unless set — and only for a box whose offers
// helper sends and reads the two async messages); OFFER_HOLD_MAX_PER_WALLET (5) — payments held or listed for ONE
// sending wallet at once; OFFER_HOLD_MAX_BLOCKS (432, about 3 days) — the longest hold; OFFER_HOLD_FLOOR_BLOCKS (160)
// — a payment with no more blocks left than this is sent back.
//
// NO FEE is taken for holding. No invoice is made, no channel is opened, nothing is paid by this file: it answers
// LND's question "forward this now?" for the listed payments with "not yet", then "yes" or "no".
const fs = require('fs');

const DEFAULTS = { maxPerWallet: 5, maxBlocks: 432, floorBlocks: 160, listedSecs: 600, keptSecs: 7 * 86400 };
const ROUTES_MOST = 6; const ROUTE_HEX_MOST = 8192; const RECENT_SHOWN = 30;
const HEX64 = /^[0-9a-f]{64}$/; const KEY = /^0[23][0-9a-f]{64}$/; const HEX = /^[0-9a-f]+$/;
const LIVE = (e) => e.state === 'listed' || e.state === 'held';
const short = (k) => String(k || '?').slice(0, 16) + '…';

function createOfferHold(o) {
  const on = () => { try { return o.on() === true; } catch (e) { return false; } };
  const now = o.now || (() => Math.floor(Date.now() / 1000));
  const S = Object.assign({}, DEFAULTS);
  for (const k of Object.keys(DEFAULTS)) { const v = o.settings && o.settings[k]; if (Number.isSafeInteger(v) && v > 0) S[k] = v; }
  const say = typeof o.log === 'function' ? o.log : () => {};
  const emit = typeof o.emit === 'function' ? o.emit : () => {};
  const count = { asked: 0, listed: 0, refused: 0, held: 0, let_go: 0, cancelled: 0, ran_out: 0, sent_back: 0, unused: 0 };

  // the list: payment hash → entry. Kept in a file, so a restart of the adapter keeps it (LND offers a held payment
  // to the interceptor again when the adapter is back).
  let list = {};
  try { const j = JSON.parse(fs.readFileSync(o.file, 'utf8')); if (j && j.version === 1 && j.list && typeof j.list === 'object') list = j.list; } catch (e) { list = {}; }
  const save = () => {
    if (!o.file) return;
    try { const tmp = o.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ version: 1, list }), { mode: 0o600 }); fs.renameSync(tmp, o.file); }
    catch (e) { say('[OFFER-HOLD] the list could NOT be written: ' + e.message); }
  };
  const write = (resp) => { try { return o.write(resp); } catch (e) { say('[OFFER-HOLD] an answer to LND could NOT be written: ' + e.message); return false; } };
  const height = async () => { try { const h = Number(await o.height()); return Number.isSafeInteger(h) && h > 0 ? h : 0; } catch (e) { return 0; } };
  const tell = (what, entry) => { try { const p = o.tellHelper && o.tellHelper(what, entry); if (p && typeof p.then === 'function') return p.catch(() => null); } catch (e) { /* the hold does not depend on it */ } return Promise.resolve(null); };
  const end = (e, state, why) => {
    e.state = state; e.why = why || ''; e.ended_at = now();
    if (state === 'cancelled') count.cancelled++; else if (state === 'ran_out') count.ran_out++; else if (state === 'refused') count.sent_back++;
    save();
    try { emit('offer_hold_' + state, { hash: e.hash, wallet: e.wallet, why: e.why }); } catch (x) { /* a report only */ }
  };
  const failAll = (e) => { for (const ck of (e.circuits || [])) write({ incoming_circuit_key: ck, action: 'FAIL', failure_code: 15 }); };
  const liveOf = (wallet) => Object.values(list).filter((e) => e.wallet === wallet && LIVE(e)).length;

  // ── the wallet's three calls (inside its Lightning connection; `wallet` is the caller's own node key) ──
  const hold = (wallet, p) => {
    count.asked++;
    const no = (error, words) => { count.refused++; return { ok: false, error, words }; };
    wallet = String(wallet || '').toLowerCase();
    if (!KEY.test(wallet)) return no('bad_caller');
    if (!on()) return no('hold_not_served', 'This provider does not hold payments for a closed wallet');
    const hash = String((p && p.payment_hash) || '').toLowerCase();
    const amount = Number(p && p.amount_msat); const blocks = Number(p && p.blocks);
    const routes = Array.isArray(p && p.waiting_routes) ? p.waiting_routes.map((r) => String(r || '').toLowerCase()) : [];
    if (!HEX64.test(hash) || !Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(blocks) || blocks < 1) return no('bad_request');
    if (blocks > S.maxBlocks) return no('hold_too_long', 'This provider holds a payment for at most ' + S.maxBlocks + ' blocks');
    if (routes.length < 1 || routes.length > ROUTES_MOST || routes.some((r) => !HEX.test(r) || r.length % 2 || r.length > ROUTE_HEX_MOST)) return no('bad_request');
    const have = list[hash];
    if (have && have.wallet !== wallet) return no('bad_request');   // the hash is another wallet's: nothing is said of it
    if (have && have.state === 'let_go') return no('already_sent_on', 'This payment has already gone on to the payee');
    if (have && LIVE(have)) { have.routes = routes; save(); return { ok: true, state: have.state, held_now: liveOf(wallet), held_most: S.maxPerWallet, blocks: have.blocks }; }   // asked again: the same listing
    if (liveOf(wallet) >= S.maxPerWallet) return no('too_many_held', 'This provider holds at most ' + S.maxPerWallet + ' waiting payments for one wallet at once');
    list[hash] = { hash, wallet, amount_msat: amount, blocks, routes, state: 'listed', listed_at: now(), circuits: [] };
    count.listed++; save();
    say(`[OFFER-HOLD] listed · wallet ${short(wallet)} · hash ${hash.slice(0, 16)}… · ${amount} msat to the payee · up to ${blocks} blocks · ${liveOf(wallet)} of ${S.maxPerWallet} for this wallet`);
    return { ok: true, state: 'listed', held_now: liveOf(wallet), held_most: S.maxPerWallet, blocks };
  };
  const mine = (wallet, p) => { const e = list[String((p && p.payment_hash) || '').toLowerCase()]; return (e && e.wallet === String(wallet || '').toLowerCase()) ? e : null; };
  const cancel = (wallet, p) => {
    const e = mine(wallet, p);
    if (!e) return { ok: true, state: 'not_held' };
    if (e.state === 'let_go') return { ok: true, state: 'let_go' };   // it has gone on to the payee: it cannot be called back
    if (!LIVE(e)) return { ok: true, state: e.state };
    const was = e.state;
    if (was === 'held') failAll(e);
    end(e, 'cancelled', 'the wallet user cancelled it');
    say(`[OFFER-HOLD] cancelled by its wallet · ${short(e.wallet)} · hash ${e.hash.slice(0, 16)}… · ${was === 'held' ? 'the payment is sent back' : 'no payment had come for it'}`);
    tell('ended', e);
    return { ok: true, state: 'cancelled' };
  };
  const state = async (wallet, p) => {
    const e = mine(wallet, p);
    if (!e) return { ok: true, state: 'unknown' };
    const out = { ok: true, state: e.state, blocks: e.blocks, listed_at: e.listed_at };
    if (e.why) out.why = e.why;
    if (e.held_at) out.held_at = e.held_at;
    if (e.ended_at) out.ended_at = e.ended_at;
    if (e.state === 'held') { const h = await height(); if (h) out.blocks_left = Math.max(0, e.blocks - (h - e.held_height)); }
    return out;
  };

  // ── the interceptor's one branch ──
  // undefined: not this file's payment — the interceptor goes on as before. null: HELD (no answer to LND).
  // An object: the answer to write (FAIL, or RESUME for one already told to go).
  const onHtlc = async (req) => {
    const hash = (req && req.payment_hash && req.payment_hash.toString) ? req.payment_hash.toString('hex').toLowerCase() : '';
    const e = hash ? list[hash] : null;
    if (!e) return undefined;
    const ck = req.incoming_circuit_key || {};
    let ids = null; try { ids = await o.channelIdsOf(e.wallet); } catch (x) { ids = null; }
    if (!ids || !ids.has(String(ck.chan_id || ''))) return undefined;   // not from the listing wallet's own channel
    if (e.state === 'let_go') return undefined;                          // it has gone on already: a later payment is not held
    const FAIL = { incoming_circuit_key: ck, action: 'FAIL', failure_code: 15 };
    const same = (c) => String(c.chan_id || '0') === String(ck.chan_id || '0') && String(c.htlc_id || '0') === String(ck.htlc_id || '0');
    if (!LIVE(e)) { say(`[OFFER-HOLD] a payment came for a hold that has ended (${e.state}) · hash ${hash.slice(0, 16)}… — sent back`); return FAIL; }
    if (e.state === 'held') {
      if ((e.circuits || []).some(same)) return null;   // LND offers the held payment again (its stream came back): still held
      say(`[OFFER-HOLD] a second payment with a held hash ${hash.slice(0, 16)}… — sent back (one payment is held for one listing)`);
      return FAIL;
    }
    const refuse = (why) => { end(e, 'refused', why); say(`[OFFER-HOLD] NOT held · wallet ${short(e.wallet)} · hash ${hash.slice(0, 16)}… · ${why} — sent back`); tell('ended', e); return FAIL; };
    if (!on()) return refuse('holding is turned off at this provider');
    const h = await height(); const expiry = Number(req.incoming_expiry) || 0;
    if (!h || !expiry) return refuse('the block number could not be read');
    let out = 0n; try { out = BigInt(req.outgoing_amount_msat || '0'); } catch (x) { out = 0n; }
    if (out < BigInt(e.amount_msat)) return refuse('the payment carries less than the amount it was listed with');
    if (expiry - h <= S.floorBlocks) return refuse('the payment came with only ' + (expiry - h) + ' blocks left');
    e.state = 'held'; e.held_at = now(); e.held_height = h; e.expiry = expiry;
    e.circuits = [{ chan_id: String(ck.chan_id || '0'), htlc_id: String(ck.htlc_id || '0') }];
    e.in_msat = String(req.incoming_amount_msat || '0'); e.out_msat = String(req.outgoing_amount_msat || '0'); e.out_scid = String(req.outgoing_requested_chan_id || '0');
    count.held++; save();
    try { emit('offer_hold_held', { hash, wallet: e.wallet }); } catch (x) { /* a report only */ }
    if (e.go) {   // "send it now" was here before the payment: it goes on at once
      e.state = 'let_go'; e.ended_at = now(); count.let_go++; save();
      say(`[OFFER-HOLD] held and let go at once · hash ${hash.slice(0, 16)}… (the payee's side had already said "send it now")`);
      return { incoming_circuit_key: ck, action: 'RESUME' };
    }
    say(`[OFFER-HOLD] HELD · wallet ${short(e.wallet)} · hash ${hash.slice(0, 16)}… · ${e.out_msat} msat to send on · ${expiry - h} blocks left on it · held for up to ${e.blocks} blocks`);
    // THE PAYEE'S SIDE HAS TO LEARN OF IT. The helper sends "a payment is waiting" (or notes it for a payee at this
    // provider). When it cannot — the helper is down, its async messages are off, no route could be sent on — a
    // held payment would wait its whole 3 days for nothing: it is sent back at once and the wallet is told why.
    tell('held', e).then((r) => {
      if (r && r.ok === true) { e.told = r.local === true ? 'the payee is at this provider' : 'sent on ' + (Number(r.sent) || 0) + ' route(s)'; save(); return; }
      if (e.state !== 'held') return;   // it ended meanwhile (a cancel)
      const why = 'the payee\'s side could not be told that a payment is waiting (' + String((r && (r.words || r.error)) || 'the offers helper did not answer').slice(0, 160) + ')';
      failAll(e); end(e, 'refused', why);
      say(`[OFFER-HOLD] NOT held on · wallet ${short(e.wallet)} · hash ${hash.slice(0, 16)}… · ${why} — sent back`);
    });
    return null;
  };

  // "send it now": from the offers helper (the payee's side answered, or the payee's channel here is active)
  const go = (hashIn, how) => {
    const e = list[String(hashIn || '').toLowerCase()];
    if (!e) return { ok: false, error: 'not_held' };
    if (e.state === 'listed') { e.go = true; save(); return { ok: true, state: 'listed' }; }
    if (e.state !== 'held') return { ok: e.state === 'let_go', state: e.state };
    for (const ck of e.circuits) write({ incoming_circuit_key: ck, action: 'RESUME' });
    e.state = 'let_go'; e.ended_at = now(); e.why = String(how || ''); count.let_go++; save();
    try { emit('offer_hold_let_go', { hash: e.hash, wallet: e.wallet }); } catch (x) { /* a report only */ }
    say(`[OFFER-HOLD] LET GO · wallet ${short(e.wallet)} · hash ${e.hash.slice(0, 16)}… · after ${Math.max(0, e.ended_at - e.held_at)} s${how ? ' · ' + how : ''}`);
    return { ok: true, state: 'let_go' };
  };

  // the look, every 30 s
  const tick = async () => {
    const t = now(); let changed = false; let h = null;
    for (const hash of Object.keys(list)) {
      const e = list[hash];
      if (e.state === 'listed' && t - e.listed_at > S.listedSecs) { delete list[hash]; count.unused++; changed = true; continue; }
      if (!LIVE(e) && t - (e.ended_at || e.listed_at) > S.keptSecs) { delete list[hash]; changed = true; continue; }
      if (e.state !== 'held') continue;
      if (h === null) h = await height();
      if (!h) continue;   // the block number cannot be read now: no verdict at this look
      const used = h - e.held_height; const left = e.expiry - h;
      if (used >= e.blocks || left <= S.floorBlocks) {
        failAll(e);
        end(e, 'ran_out', used >= e.blocks ? 'the payee\'s wallet did not open in ' + e.blocks + ' blocks' : 'the payment had only ' + left + ' blocks left');
        say(`[OFFER-HOLD] RAN OUT · wallet ${short(e.wallet)} · hash ${hash.slice(0, 16)}… · ${e.why} — sent back`);
        tell('ended', e);
      }
    }
    if (changed) save();
  };

  // for the Console (information only) and the health numbers
  const pane = async () => {
    const h = await height(); const all = Object.values(list);
    const row = (e) => ({ hash: e.hash, wallet: e.wallet, amount_msat: e.amount_msat, state: e.state, blocks: e.blocks, listed_at: e.listed_at, held_at: e.held_at || 0, ended_at: e.ended_at || 0,
      blocks_used: (e.state === 'held' && h) ? Math.max(0, h - e.held_height) : null, blocks_left_on_payment: (e.state === 'held' && h) ? e.expiry - h : null, told: e.told || '', why: e.why || '' });
    return { on: on(), height: h, settings: { max_per_wallet: S.maxPerWallet, max_blocks: S.maxBlocks, floor_blocks: S.floorBlocks, fee: 0 },
      held: all.filter((e) => e.state === 'held').sort((a, b) => a.held_at - b.held_at).map(row),
      listed: all.filter((e) => e.state === 'listed').map(row),
      recent: all.filter((e) => !LIVE(e)).sort((a, b) => (b.ended_at || 0) - (a.ended_at || 0)).slice(0, RECENT_SHOWN).map(row),
      counts: Object.assign({}, count) };
  };
  const status = () => Object.assign({ on: on(), held: Object.values(list).filter((e) => e.state === 'held').length, listed: Object.values(list).filter((e) => e.state === 'listed').length }, count);
  // the shape a method inside the Lightning connection hands back (lijox-rpc.js reads `status` and `body`)
  const STATUS = { hold_not_served: 503, too_many_held: 429 };
  const asRpc = async (answer) => { const b = await answer; return { status: (b && b.ok === false) ? (STATUS[b.error] || 400) : 200, body: b }; };
  const api = { on, hold, cancel, state, onHtlc, go, tick, pane, status, settings: () => Object.assign({}, S), _list: () => list,
    has: (hash) => typeof hash === 'string' && hash !== '' && Object.prototype.hasOwnProperty.call(list, hash.toLowerCase()) };   // one look into the list — the interceptor asks this for every payment
  api.rpc = { hold: (caller, p) => asRpc(hold(caller, p)), cancel: (caller, p) => asRpc(cancel(caller, p)), state: (caller, p) => asRpc(state(caller, p)) };
  return api;
}

module.exports = { createOfferHold, DEFAULTS };
