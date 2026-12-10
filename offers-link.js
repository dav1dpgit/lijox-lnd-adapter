'use strict';
// 0.150.0 (BOLT 12 Step 2a — the wallet repo's docs/design/bolt12/step2a-r2.md, section 5): THE ADAPTER'S LINK TO
// THE OFFERS HELPER. The helper (the repository lijox-offers) is its own program on this box; it answers a payer's
// request for an invoice for a wallet's offer while that wallet is closed. This file is all the adapter does for it:
//
//   for a WALLET, inside its Lightning connection — each call is passed to the helper's port on this box, always
//   under the CALLER's own node key (a wallet can never name another wallet):
//     put      its offer, the offer's private signing key, and stock entries
//     entries  how many entries are free; or more entries
//     issued   the invoices the helper issued for it since a time
//     drop     its offer is ended
//     invoice  a request for an invoice for an offer held on THIS box (a payer at this same provider)
//
//   for the HELPER, on this box only, behind the shared secret:
//     facts    this box's node key, the block number, and whether a wallet can receive an amount now
//     (the connect to a node is onion-peers.js's bounded connect, called from lij-adapter.js)
//
// OFF unless the operator turns it on (OFFERS_ON=1 in the .env). No hold, wake, release or JIT line is touched by
// it; it moves no money and makes no invoice at LND.
//
// 0.151.0 (BOLT 12 Step 2b — the wallet repo's docs/design/bolt12/step2b-r2.md and -r3.md): A PAYMENT ON A WALLET'S
// CODE MAY OPEN A NEW CHANNEL when the wallet has no room for it.
//   for the HELPER, on this box only, behind the shared secret:
//     jit      a promise of a new channel for ONE payment on ONE of the wallet's entries: the helper hands the entry's
//              payment hash and payment address value and the invoice's amount; the adapter answers a channel number
//              (the helper puts it in the invoice's route) and its opening fee, which comes OUT of the amount.
//   The promise is put among the adapter's own promises in the shape `/lsps2/buy` and `/lsps2/register_secret` give
//   one together, so everything after it — the hold, the wait for all shards, the open, the adapter's own payment,
//   the settle — is the code that serves a single use new-channel invoice, unchanged. What is this file's own:
//     · the amount is split here: size = amount − fee, so that size + fee is the amount exactly;
//     · it is never made at the cost of another promise (no promise of the wallet is dropped for it; a wallet has
//       at most JIT_PER_WALLET of them at once);
//     · one that no payment came for is taken out again a little after its invoice has run out (`jitSweep`).
//   The facts gain `jit` (is this offered here now) and use the adapter's own room function when it is handed in.
//   A wallet's `put` and `entries` pass its user's switch and fee limit on to the helper (`jit_on`, `fee_limit_msat`).
const fs = require('fs'); const http = require('http'); const crypto = require('crypto');

const PER_WALLET = 60;            // a wallet's calls per 10 minutes
const WINDOW_MS = 10 * 60 * 1000;
const RUNNING_FOR_MS = 60 * 1000; // how long one answer of the helper's health call is believed
const FOLLOW_EVERY_MS = 60 * 1000; // 0.150.1: how often the helper is looked at, so that the registry's word follows it
const JIT_PER_WALLET = 5;          // 0.151.0: promises made for payments on its codes that one wallet has at once
const JIT_KEPT_AFTER_MS = 2 * 60 * 1000; // 0.151.0: how long past its invoice's life a promise no payment came for is kept

function createOffersLink(o) {
  const on = o.on === true;
  const now = o.now || (() => Date.now());
  const calls = new Map();          // wallet → [times]
  const count = { put: 0, entries: 0, issued: 0, drop: 0, invoice: 0, facts: 0, refused: 0, helper_down: 0, jit: 0, jit_refused: 0, jit_swept: 0, static: 0, wake: 0, wake_sent: 0 };
  const J = (o.jit && typeof o.jit === 'object') ? o.jit : null;   // 0.151.0: the adapter's own parts a promise is made from (null: not offered)
  const jitByHash = new Map();      // 0.151.0: payment hash → { scid, promise } of the promises made here
  const say = typeof o.log === 'function' ? o.log : () => {};
  const jitOn = () => { try { return on && !!J && J.on() === true; } catch (e) { return false; } };
  let health = { at: 0, ok: false };
  let saidLast = null;   // 0.150.1: what the last registration a registry took said of the helper (true / false); null before the first

  const secret = () => { try { const s = fs.readFileSync(o.secretFile, 'utf8').trim(); return /^[0-9a-f]{64}$/.test(s) ? s : null; } catch (e) { return null; } };
  const secretOk = (shown) => {
    const s = secret(); if (!s || typeof shown !== 'string') return false;
    const a = Buffer.from(shown), b = Buffer.from(s);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  // one call to the helper's port on this box
  const helper = (method, path, body) => new Promise((resolve) => {
    const s = secret(); if (!s) return resolve({ ok: false, error: 'offers_helper_down', words: 'This provider\'s offers helper is not set up' });
    let u; try { u = new URL(path, o.helperUrl); } catch (e) { return resolve({ ok: false, error: 'offers_helper_down', words: 'This provider\'s offers helper is not set up' }); }
    const data = body ? JSON.stringify(body) : null;
    const down = () => { count.helper_down++; resolve({ ok: false, error: 'offers_helper_down', words: 'This provider\'s offers helper is not answering' }); };
    const req = http.request(u, { method, timeout: 8000, headers: Object.assign({ 'x-offers-secret': s }, data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; if (b.length > 1048576) req.destroy(); });
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) {} if (!j || typeof j !== 'object') return down(); resolve(j); });
    });
    req.on('timeout', () => req.destroy()); req.on('error', down);
    if (data) req.write(data); req.end();
  });

  const allowed = (wallet) => {
    const t = now(); const list = (calls.get(wallet) || []).filter((x) => t - x < WINDOW_MS);
    if (list.length >= PER_WALLET) { calls.set(wallet, list); count.refused++; return false; }
    list.push(t); calls.set(wallet, list); return true;
  };
  const KEY = /^0[23][0-9a-f]{64}$/; const HEX64 = /^[0-9a-f]{64}$/;
  // 0.151.0: the wallet user's switch and fee limit, passed on as they are when they are what they should be
  const settingsOf = (p) => { const out = {}; if (p && typeof p.jit_on === 'boolean') out.jit_on = p.jit_on; if (p && Number.isSafeInteger(p.fee_limit_msat) && p.fee_limit_msat >= 0) out.fee_limit_msat = p.fee_limit_msat; return out; };
  const forWallet = async (name, caller, fn) => {
    const wallet = String(caller || '').toLowerCase();
    if (!on) return { ok: false, error: 'offers_off', words: 'This provider does not serve offers' };
    if (!KEY.test(wallet)) return { ok: false, error: 'bad_caller' };
    if (!allowed(wallet)) return { ok: false, error: 'too_many', words: 'Too many requests; try again in a few minutes' };
    count[name]++;
    return fn(wallet);
  };

  // the shape a method inside the Lightning connection hands back (lijox-rpc.js reads `status` and `body`)
  const STATUS = { too_many: 429, offers_off: 503, offers_helper_down: 503 };
  const asRpc = async (answer) => { const b = await answer; return { status: (b && b.ok === false) ? (STATUS[b.error] || 400) : 200, body: b }; };

  const api = {
    on: () => on,
    secretOk,
    put: (caller, p) => forWallet('put', caller, (wallet) => helper('POST', '/offer/put', Object.assign({ wallet, offer: String((p && p.offer) || ''), secret: String((p && p.secret) || ''), entries: Array.isArray(p && p.entries) ? p.entries : [] }, settingsOf(p)))),
    entries: (caller, p) => forWallet('entries', caller, (wallet) => Array.isArray(p && p.entries) ? helper('POST', '/offer/entries', Object.assign({ wallet, entries: p.entries, replace: p.replace === true }, settingsOf(p))) : helper('GET', '/offer/free?wallet=' + wallet)),
    issued: (caller, p) => forWallet('issued', caller, (wallet) => helper('GET', '/offer/issued?wallet=' + wallet + (/^[0-9a-f]{64}$/.test(String((p && p.hash) || '')) ? '&hash=' + p.hash : '&since=' + (Number.isSafeInteger(p && p.since) && p.since > 0 ? p.since : 0)))),
    drop: (caller) => forWallet('drop', caller, (wallet) => helper('POST', '/offer/drop', { wallet })),
    // 0.152.0 (BOLT 12 Step 3, the receiving side — the wallet repository's docs/design/bolt12/step3-r3.md section 2,
    // step3-r5.md): a wallet's STATIC INVOICE and the path keys its routes for "a payment is waiting" arrive with at
    // this node, passed on to the helper under the caller's own key. The helper checks both (lijox-offers 0.4.0).
    static: (caller, p) => forWallet('static', caller, (wallet) => (/^[0-9a-f]{2,10240}$/.test(String((p && p.static_invoice) || '').toLowerCase()) && Array.isArray(p.path_keys) && p.path_keys.length >= 1 && p.path_keys.length <= 6)
      ? helper('POST', '/offer/static', { wallet, static_invoice: String(p.static_invoice).toLowerCase(), path_keys: p.path_keys.map((k) => String(k || '').toLowerCase()) })
      : { ok: false, error: 'bad_request' }),
    invoice: (caller, p) => forWallet('invoice', caller, () => /^[0-9a-f]{2,8192}$/.test(String((p && p.request) || '')) ? helper('POST', '/offer/invoice', { request: p.request }) : { ok: false, error: 'bad_request' }),

    // for the helper: can this wallet receive this amount now? The most this box can send over ONE of its channels
    // with that wallet (its own balance there less its reserve). A closed wallet's channel counts: the hold is for that.
    facts: async (walletKey, amountMsat) => {
      count.facts++;
      const wallet = String(walletKey || '').toLowerCase(); const amount = Number(amountMsat);
      if (!KEY.test(wallet) || !Number.isFinite(amount) || amount < 0) throw new Error('bad facts request');
      // 0.151.0: THE ROOM IS THE ADAPTER'S OWN FIGURE where it is handed in (`roomMsat`: the most LND will send over
      // one channel with this wallet — its balance less the reserve, less the commitment fee with one more HTLC and
      // LND's buffer, less a margin; the function every other rail reads). 0.150.x read balance less reserve here:
      // an amount within about a thousand sats of that got an invoice LND then could not pay on. With a new channel
      // to fall back on, the line between "has room" and "has not" has to be the true one.
      // 0.152.0: `active` — is a channel of this wallet with this box ACTIVE now (LND's own word: the wallet is
      // connected and the channel is ready to carry a payment). The helper hands a closed wallet's static invoice
      // to a payer, and sends "send it now" when this turns true. Stated only where the adapter hands the reader in.
      if (typeof o.roomMsat === 'function') {
        const [info, most, active] = await Promise.all([o.getInfo(), o.roomMsat(wallet), typeof o.channelActive === 'function' ? o.channelActive(wallet) : undefined]);
        return Object.assign({ self: String(o.self() || '').toLowerCase(), height: Number(info && info.block_height) || 0, room: amount > 0 && BigInt(most || 0) >= BigInt(Math.floor(amount)), jit: jitOn() }, typeof active === 'boolean' ? { active } : {});
      }
      const [info, channels] = await Promise.all([o.getInfo(), o.listChannels()]);
      let most = 0;
      for (const c of channels || []) {
        if (String(c.remote_pubkey || '').toLowerCase() !== wallet) continue;
        const reserve = Number((c.local_constraints && c.local_constraints.chan_reserve_sat) || c.local_chan_reserve_sat || 0);
        most = Math.max(most, (Number(c.local_balance) || 0) - reserve);
      }
      return { self: String(o.self() || '').toLowerCase(), height: Number(info && info.block_height) || 0, room: amount > 0 && most * 1000 >= amount, jit: jitOn() };
    },

    // 0.152.0 — for the helper: THE PUSH "A payment is waiting. Open LiJ to receive it." to a wallet for which "a
    // payment is waiting" arrived while its channel was not active (step3-r2.md D24). The adapter's own wake push,
    // kind `offer_waiting`; its own rules stand (none to a wallet that is live, its own spacing).
    wake: async (b) => {
      count.wake++;
      const wallet = String((b && b.wallet) || '').toLowerCase();
      if (!KEY.test(wallet)) return { ok: false, error: 'bad_request' };
      if (typeof o.wake !== 'function') return { ok: false, error: 'no_push' };
      let sent = false; try { sent = (await o.wake(wallet)) === true; } catch (e) { sent = false; }
      if (sent) count.wake_sent++;
      return { ok: true, sent };
    },

    // 0.151.0 — for the helper: A PROMISE OF A NEW CHANNEL FOR ONE PAYMENT ON A WALLET'S CODE.
    //   { wallet, payment_hash, payment_secret, amount_msat, fee_limit_msat, good_for_secs }
    //   → { ok: true, scid (16 hex), scid_dec, fee_msat, size_msat, min_shard_msat, height, until }
    //   → { ok: false, error: 'jit_off' | 'bad_request' | 'fee_above_limit' | 'too_small' | 'too_large' | 'busy' | 'hash_in_use', … }
    // `amount_msat` is the invoice's amount: what the payer will send. The fee is the adapter's one opening fee for
    // this wallet now; it comes out of the amount (size = amount − fee). A fee above the wallet user's limit makes
    // NO promise. `good_for_secs` is the invoice's life: an unused promise is taken out again a little after it.
    jit: async (b) => {
      const no = (error, extra) => { count.jit_refused++; return Object.assign({ ok: false, error }, extra || {}); };
      if (!jitOn()) return no('jit_off');
      const wallet = String((b && b.wallet) || '').toLowerCase(), hash = String((b && b.payment_hash) || '').toLowerCase(), value = String((b && b.payment_secret) || '').toLowerCase();
      const amount = b && b.amount_msat, limit = b && b.fee_limit_msat, goodFor = b && b.good_for_secs;
      if (!KEY.test(wallet) || !HEX64.test(hash) || !HEX64.test(value) || !Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(goodFor) || goodFor < 60 || goodFor > 86400) return no('bad_request');
      if (J.blocked(wallet)) return no('jit_off');
      const promises = J.promises(); const L = J.limits(); const t = now();
      const answer = async (scid, p) => { const info = await o.getInfo(); return { ok: true, scid, scid_dec: BigInt('0x' + scid).toString(), fee_msat: Number(p.fee_msat), size_msat: Number(p.payment_size_msat), min_shard_msat: Number(L.min_shard_msat) || 1, height: Number(info && info.block_height) || 0, until: p.offers_until }; };
      // the same ask again (the helper's call was cut off and it asked once more): the promise it has
      const had = jitByHash.get(hash);
      if (had && promises.get(had.scid) === had.promise) {
        const p = had.promise;
        if (p.client_pubkey === wallet && Buffer.isBuffer(p.payment_secret) && p.payment_secret.toString('hex') === value && Number(p.payment_size_msat) + Number(p.fee_msat) === amount) return answer(had.scid, p);
        return no('hash_in_use');
      }
      const fee = Number(J.fee(amount, wallet));
      if (!Number.isSafeInteger(fee) || fee < 0) return no('jit_off');
      if (fee > limit) return no('fee_above_limit', { fee_msat: fee });
      const size = amount - fee;
      if (size < Number(L.min_msat)) return no('too_small', { fee_msat: fee, smallest_size_msat: Number(L.min_msat) });
      if (size > Number(L.max_msat)) return no('too_large', { fee_msat: fee, largest_size_msat: Number(L.max_msat) });
      // room among the promises — never at the cost of another one
      if (Number.isInteger(L.total_cap) && L.total_cap > 0 && promises.size >= L.total_cap) return no('busy');
      let mine = 0; for (const p of promises.values()) if (p && p.offers_code === true && p.client_pubkey === wallet) mine++;
      if (mine >= JIT_PER_WALLET) return no('busy');
      let scid = ''; for (let i = 0; i < 8 && (!scid || promises.has(scid)); i++) scid = String(J.newScid());
      if (!/^[0-9a-f]{16}$/.test(scid) || promises.has(scid)) return no('busy');
      // THE PROMISE — the fields `/lsps2/buy` gives one, the two `/lsps2/register_secret` adds, and this file's two marks
      const promise = {
        mode:                    'fixed',
        payment_size_msat:       size,
        fee_msat:                fee,
        prefund_msat:            0,                 // the payer of a code pays the invoice's amount and nothing on top
        client_pubkey:           wallet,
        scarcity_mult_pct:       J.scarcity(),
        promise_expires_at:      t + Number(L.quote_ms),
        quote_expires_at:        t + Number(L.quote_ms),
        reservation_expires_at:  t + Number(L.reservation_ms),
        created_at:              t,
        client_ip:               'offers-helper',
        payment_secret:          Buffer.from(value, 'hex'),
        total_amt_msat:          size,
        offers_code:             true,              // made for a payment on a wallet's code
        offers_until:            t + goodFor * 1000 + JIT_KEPT_AFTER_MS,
      };
      promises.set(scid, promise); jitByHash.set(hash, { scid, promise }); count.jit++;
      say(`[OFFERS] a new-channel promise for a payment on a code: wallet ${wallet.slice(0, 16)}… amount=${amount}msat = size ${size} + fee ${fee} (the fee comes out of the payment) scid=${scid} hash=${hash.slice(0, 16)}…`);
      return answer(scid, promise);
    },
    // 0.151.0: promises made here that no payment came for are taken out a little after their invoice has run out —
    // never one that holds a shard, an open or a held payment (the adapter's own `busy`). Those that are gone by the
    // adapter's own hand (settled, failed out, past their reservation) are forgotten here.
    jitSweep: () => {
      if (!J) return 0;
      const promises = J.promises(); const t = now(); let swept = 0;
      for (const [hash, h] of jitByHash) {
        if (promises.get(h.scid) !== h.promise) { jitByHash.delete(hash); continue; }
        if (t > h.promise.offers_until && !J.busy(h.scid, h.promise)) { J.drop(h.scid, h.promise); jitByHash.delete(hash); swept++; count.jit_swept++; }
      }
      if (swept) say(`[OFFERS] ${swept} new-channel promise(s) for a code taken out: no payment came before their invoice ran out`);
      return swept;
    },

    // is the helper answering? (for the registry word; one answer is believed for a minute)
    running: async () => {
      if (!on) return false;
      if (now() - health.at < RUNNING_FOR_MS) return health.ok;
      const j = await helper('GET', '/health'); health = { at: now(), ok: !!(j && j.ok === true), async: (j && j.ok === true && j.async && typeof j.async === 'object') ? j.async : null };
      return health.ok;
    },
    // 0.152.0: what the helper's last health answer said of async payments (its own numbers — is it on, static
    // invoices held, "a payment is waiting" messages kept, routes kept for "send it now"); null: it said nothing
    helperAsync: () => health.async || null,
    status: () => Object.assign({ on, helper_seen: health.ok, jit_offered: jitOn(), jit_open: jitByHash.size }, count),   // 0.151.0: jit_offered — a payment on a code may open a new channel here now

    // 0.150.1: THE REGISTRY'S WORD FOLLOWS THE HELPER. 0.150.0 looked at the helper only when the adapter registered
    // (every 6 hours): a helper started after the adapter was not named for up to 6 hours, and one that had stopped
    // stayed named as long (seen on LiJ-Node-2, 2026-12-09: registered 42 s before its helper started). `said` notes
    // what a registration that a registry took said of the helper; `follow` looks at the helper once a minute — a
    // fresh look, not the believed answer — and calls `register` when the answer is no longer what was said.
    // 0.152.0 (BOLT 12 Step 3, the hold at the payer's provider — offer-hold.js): the helper is told of a payment
    // that is HELD here for a wallet ('held': it sends "a payment is waiting" on the payee's routes and keeps the
    // route "send it now" comes back by) and of a hold that has ENDED ('ended': it drops what it kept). The hold
    // itself does not depend on the answer.
    tellHold: (what, e) => on ? helper('POST', what === 'held' ? '/hold/waiting' : '/hold/ended', { wallet: e.wallet, payment_hash: e.hash, routes: what === 'held' ? (e.routes || []) : undefined })
      : Promise.resolve({ ok: false, error: 'offers_off' }),
    said: (v) => { saidLast = !!v; },
    follow: (register, everyMs, timer) => {
      if (!on) return null;
      const t = (timer || setInterval)(async () => {
        try { health.at = 0; const is = await api.running(); if (saidLast !== null && is !== saidLast) await register(); } catch (e) { /* the next look tries again */ }
      }, everyMs || FOLLOW_EVERY_MS);
      if (t && typeof t.unref === 'function') t.unref();
      return t;
    },
  };
  // the five wallet calls as methods inside the Lightning connection: the same answers, in that layer's shape
  api.rpc = {
    put: (caller, p) => asRpc(api.put(caller, p)),
    entries: (caller, p) => asRpc(api.entries(caller, p)),
    issued: (caller, p) => asRpc(api.issued(caller, p)),
    drop: (caller) => asRpc(api.drop(caller)),
    invoice: (caller, p) => asRpc(api.invoice(caller, p)),
    static: (caller, p) => asRpc(api.static(caller, p)),   // 0.152.0
  };
  return api;
}

module.exports = { createOffersLink, PER_WALLET, JIT_PER_WALLET, JIT_KEPT_AFTER_MS };
