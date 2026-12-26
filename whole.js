'use strict';
// whole.js — 0.157.0 (S78 Wed 2026-12-23 — the operator's words: 12-20 "the node provides a new invoice to the wallet
// to pay … the Node … receives the full amount and turns around and pays the original … PoS in a single amount" and
// "3. Build it. Agreed."; 12-22 "I agree with #3 fee proposal"; 12-23 "go ahead"): A CODE THAT TAKES NO SHARDS — THE
// PROVIDER PAYS IT WHOLE. The design and every ruling: docs/design/payments-in-parts/whole-via-provider-r1.md in the
// wallet repo. In one paragraph: a wallet whose payment must go in shards meets an invoice that takes one payment
// only. It asks this box for a quote. This box reads the invoice (amount A, payment hash H), asks its own LND for a
// route that carries A in ONE piece, and answers with its fee F (that route's fee + this box's own forwarding fee on
// the channel the route leaves by) and a HOLD invoice of its own LND on the SAME payment hash H for A + F. The wallet
// pays the hold invoice in shards. When LND holds all of it (ACCEPTED), this box pays the payee's invoice in one piece,
// inside the route fee it quoted; that payment's preimage is the only thing that can settle the hold invoice. Paid:
// the hold invoice is settled with it and the wallet has its proof. Not paid: the hold invoice is cancelled and the
// wallet's shards go back.
//
// What this module never does: it never cancels the hold invoice while a payment to the payee may still be on its way
// (a payment LND still owns is waited for, never guessed at); it never pays more to the payee, fee included, than LND
// holds for it under H; it never pays in more than one piece; it never pays an invoice whose hash or amount is not the
// record's, read again from LND at the moment of paying; it never pays with less lock time left on the wallet's shards
// than the outgoing payment may use plus the margin; it never lets one wallet read another's record. Off
// (WHOLE_ENABLED unset or false) stops new quotes only — everything open runs to its end.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const isHex = (s, n) => typeof s === 'string' && s.length === n && /^[0-9a-f]+$/i.test(s);
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const OPEN_STATES = ['quoted', 'paying', 'settling'];
const END_STATES = ['done', 'not_paid', 'expired', 'cancelled', 'lost'];
const KEY_RPCS = ['/lnrpc.Lightning/DecodePayReq', '/lnrpc.Lightning/QueryRoutes', '/lnrpc.Lightning/ListPayments', '/routerrpc.Router/SendPaymentV2'];

function createWholeRail(deps) {
  const {
    dataDir, env = process.env, log = console.log, now = () => Date.now(), timers = { set: setTimeout, clear: clearTimeout },
    lndGet, lndPost,                 // LND REST — an LND error reply comes back as data (lij-adapter.js lndRequest)
    lndDelete = null,                // DELETE (DeleteCanceledInvoice): a cancelled hold invoice is removed so the same payee's invoice can be quoted again
    proofCheck = null,               // (fields, action, clientPk, recordId) → {ok} | {ok:false, code, status}
    carry = (req, fields) => fields, // the mark of the Lightning connection a request came inside, put on fields read from a query string
    webSeen = () => {},              // (body, clientPk, method) — counted when a request with a form inside the connection came as a web request
    plRecord = () => {}, leaseTouch = () => {}, localPubkey = () => '',
    advertisedPpm = () => 0,         // the fee this provider lists, used only when LND cannot be asked for the channel's own policy
  } = deps;

  // ── settings (r1 §6, position 3) ──
  const S = {
    enabled: String(env.WHOLE_ENABLED || 'false').toLowerCase() === 'true',
    max_sats: Math.max(1, int(env.WHOLE_MAX_SATS, 2000000)),
    max_open: Math.max(1, int(env.WHOLE_MAX_OPEN, 20)),
    max_open_wallet: 3,                                               // of the open ones, at most this many for one wallet
    lock_blocks: Math.max(144, int(env.WHOLE_LOCK_BLOCKS, 400)),      // the lock time this box asks of the wallet's shards (the hold invoice's final CLTV delta)
    margin_blocks: Math.max(40, int(env.WHOLE_MARGIN_BLOCKS, 80)),    // kept between the outgoing payment's last block and the block the wallet's shards end at
    min_left_s: 90,           // an invoice with less life left is not quoted
    quote_life_s: 300,        // the hold invoice's own life, never longer than the payee's invoice less 45 s
    pay_timeout_s: 60,        // LND stops trying new routes after this
    min_left_pay_s: 15,       // at the moment of paying: an invoice with less life left is not paid
    keep_ended_ms: 30 * 24 * 3600 * 1000,
  };
  let keyMissing = null;      // null = not probed yet; [] = the key may do all four calls; else the calls it may not do
  const ready = () => Array.isArray(keyMissing) && keyMissing.length === 0;

  // ── records: DATA_DIR/whole/<H>.json ──
  const DIR = path.join(dataDir, 'whole');
  try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) {}
  const recs = new Map();   // H → record
  const mem = new Map();    // H → { busy, next_at, none } — never written to disk
  const m = (h) => { let x = mem.get(h); if (!x) { x = { busy: false, looking: false, next_at: 0, none: 0 }; mem.set(h, x); } return x; };
  const short = (h) => String(h || '').slice(0, 12);
  const persist = (r) => { try { const tmp = path.join(DIR, r.hash + '.json.tmp'); fs.writeFileSync(tmp, JSON.stringify(r)); fs.renameSync(tmp, path.join(DIR, r.hash + '.json')); } catch (e) { log(`[WHOLE] ${short(r.hash)}: the record could not be written (${e.message})`); } };
  try {
    for (const f of fs.readdirSync(DIR)) {
      if (!/^[0-9a-f]{64}\.json$/.test(f)) continue;
      try { const r = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); if (r && r.hash === f.slice(0, 64) && typeof r.state === 'string') recs.set(r.hash, r); } catch (e) {}
    }
  } catch (e) {}
  const open = () => Array.from(recs.values()).filter((r) => OPEN_STATES.includes(r.state));
  const b64 = (hexs) => Buffer.from(hexs, 'hex').toString('base64');
  const msgOf = (r) => r ? String(r.message || (r.error && r.error.message) || '') : '';   // streaming routes wrap errors as {error:{message}}
  const isPermErr = (r) => /permission denied|macaroon|unauthorized/i.test(msgOf(r));
  const big = (v) => { try { return BigInt(String(v == null ? '0' : v)); } catch (e) { return 0n; } };
  const ceilSatMsat = (msat) => ((msat + 999n) / 1000n) * 1000n;

  // ── LND ──
  async function decode(bolt11) {
    const pr = await lndGet('/v1/payreq/' + encodeURIComponent(bolt11));
    if (!pr || !isHex(String(pr.payment_hash || ''), 64)) throw new Error(msgOf(pr) || 'the invoice could not be read');
    return pr;
  }
  const leftS = (pr) => Number(pr.timestamp || 0) + Number(pr.expiry || 3600) - Math.floor(now() / 1000);
  async function tipHeight() { const g = await lndGet('/v1/getinfo'); const h = Number(g && g.block_height); if (!(h > 0)) throw new Error(msgOf(g) || 'no block height from LND'); return h; }
  async function hasChannel(client) { const c = await lndGet('/v1/channels'); if (!c || !Array.isArray(c.channels)) throw new Error(msgOf(c) || 'the channel list could not be read'); return c.channels.some((x) => String(x.remote_pubkey || '').toLowerCase() === client); }
  // ONE piece: LND's QueryRoutes answers with single routes that each carry the whole amount. The payee's features go
  // with the request as its invoice states them; should LND find no route with them, it is asked once more without
  // (it then takes the payee's features from its own graph, as it does for every route this box builds for a wallet).
  async function routeFor(pr, amountSats) {
    const base = { pub_key: pr.destination, amt: String(amountSats), final_cltv_delta: Number(pr.cltv_expiry) || 40, cltv_limit: S.lock_blocks - S.margin_blocks, use_mission_control: true };
    if (Array.isArray(pr.route_hints) && pr.route_hints.length) base.route_hints = pr.route_hints;
    const feats = pr.features && typeof pr.features === 'object' ? Object.keys(pr.features).map(Number).filter((n) => Number.isInteger(n) && n >= 0) : [];
    const ask = async (body) => {
      const r = await lndPost(`/v1/graph/routes/${pr.destination}/${amountSats}`, body);
      const route = r && Array.isArray(r.routes) ? r.routes[0] : null;
      return (route && Array.isArray(route.hops) && route.hops.length) ? { route } : { none: msgOf(r) || 'no route' };
    };
    if (!feats.length) return ask(base);
    const a = await ask(Object.assign({}, base, { dest_features: feats }));
    if (a.route) return a;
    const b = await ask(base);
    if (b.route) { b.without_features = String(a.none).slice(0, 100); return b; }
    return a;
  }
  // this box's own forwarding fee: its policy on the channel the route leaves by — what it earns on any payment it forwards there
  async function ownFeeMsat(route, amountMsat) {
    const self = String(localPubkey() || '').toLowerCase();
    try {
      const edge = await lndGet('/v1/graph/edge/' + route.hops[0].chan_id);
      const mine = edge && String(edge.node1_pub || '').toLowerCase() === self ? edge.node1_policy : (edge && String(edge.node2_pub || '').toLowerCase() === self ? edge.node2_policy : null);
      if (mine && mine.fee_rate_milli_msat !== undefined) return { msat: big(mine.fee_base_msat) + (amountMsat * big(mine.fee_rate_milli_msat)) / 1000000n, from: 'channel' };
    } catch (e) {}
    return { msat: (amountMsat * BigInt(Math.max(0, int(advertisedPpm(), 0)))) / 1000000n, from: 'listed' };
  }
  async function mintHold({ hashHex, valueMsat, expiryS }) {
    const r = await lndPost('/v2/invoices/hodl', { hash: b64(hashHex), value_msat: String(valueMsat), memo: 'Lightning in a Jar · paid whole', expiry: String(expiryS), cltv_expiry: String(S.lock_blocks), private: true });
    if (!r || !r.payment_request) throw new Error(msgOf(r) || 'the hold invoice could not be made');
    return r.payment_request;
  }
  const lookup = async (hashHex) => { const inv = await lndGet('/v1/invoice/' + hashHex); if (!inv || typeof inv.state !== 'string') throw new Error(msgOf(inv) || 'the invoice could not be looked up'); return inv; };
  // the settle call's answer is READ: an LND error reply comes back as data, never a throw
  async function settleHold(preimageHex) { const r = await lndPost('/v2/invoices/settle', { preimage: b64(preimageHex) }); const t = msgOf(r); if (r && (t || r.code !== undefined) && !/already settled/i.test(t)) throw new Error(t || ('LND code ' + r.code)); }
  async function cancelHold(hashHex) { try { await lndPost('/v2/invoices/cancel', { payment_hash: b64(hashHex) }); } catch (e) {} }
  async function listed(r) {   // the payment LND holds under this hash, or null — never a guess: a list LND could not give throws
    const since = Math.max(0, Math.floor((r.pay_started_at || now()) / 1000) - 300);
    const a = await lndGet('/v1/payments?include_incomplete=true&reversed=true&max_payments=200&creation_date_start=' + since);
    if (!a || !Array.isArray(a.payments)) throw new Error(msgOf(a) || 'the payment list could not be read');
    return a.payments.find((x) => String(x.payment_hash || '').toLowerCase() === r.hash) || null;
  }
  const preOf = (p) => { const s = String(p || ''); if (/^[0-9a-f]{64}$/i.test(s)) return s.toLowerCase(); try { const b = Buffer.from(s, 'base64'); return b.length === 32 ? b.toString('hex') : ''; } catch (e) { return ''; } };
  const opens = (pre, hash) => isHex(pre, 64) && !/^0+$/.test(pre) && sha256Hex(Buffer.from(pre, 'hex')) === hash;

  // ── the ends ──
  function end(r, state, reason) { r.state = state; r.ended_at = now(); r.end_reason = reason; persist(r); mem.delete(r.hash); }
  // Called ONLY when LND has said the payment failed for good, or was never started, or nothing was ever sent.
  async function giveBack(r, state, reason) {
    await cancelHold(r.hash);
    end(r, state, reason);
    log(`[WHOLE] ${short(r.hash)}: ${state === 'not_paid' ? 'NOT PAID' : state} — ${reason}; the hold invoice is cancelled and the wallet's shards go back`);
  }
  async function collect(r, preimageHex, how) {
    if (!opens(preimageHex, r.hash)) { log(`[WHOLE] ${short(r.hash)}: a preimage that does not open the hash (${how}) — not settling`); return false; }
    r.preimage = preimageHex; r.state = 'settling'; r.paid_at = r.paid_at || now(); persist(r);   // the preimage is on disk before the settle is tried
    try { await settleHold(preimageHex); }
    catch (e) {
      // the payee IS paid. A hold invoice LND has cancelled meanwhile cannot be collected any more.
      let st = null; try { st = (await lookup(r.hash)).state; } catch (e2) {}
      if (st === 'CANCELED') { end(r, 'lost', 'the payee was paid, and the hold invoice had been cancelled before it could be settled: ' + String(e.message || e).slice(0, 120)); log(`[WHOLE] ${short(r.hash)}: LOST — the payee was paid ${r.amount_msat} msat and the wallet's shards were no longer held (${r.end_reason}). Read this record.`); return false; }
      if (st !== 'SETTLED') { r.settle_error = String(e.message || e).slice(0, 160); r.settle_tries = (r.settle_tries || 0) + 1; persist(r); log(`[WHOLE] ${short(r.hash)}: the payee is paid, the settle failed (${r.settle_error}) — tried again every 15 s (try ${r.settle_tries})`); return false; }
    }
    const kept = Math.max(0, Number(big(r.fee_msat) - big(r.fee_spent_msat || 0)));
    delete r.settle_error;
    end(r, 'done', 'the payee was paid in one piece; the wallet\'s shards are collected');
    // the PL takes the WHOLE fee as revenue: what the route cost is booked as a cost with every payment this box makes (pl.js, LND's own list)
    try { plRecord('whole_fee', { msat: Number(big(r.fee_msat)), moved_msat: Number(r.amount_msat), route_fee_msat: Number(big(r.fee_spent_msat || 0)), wallet: r.client_pubkey, hash: r.hash }); } catch (e) {}
    log(`[WHOLE] ${short(r.hash)}: PAID WHOLE (${how}) — ${r.amount_msat} msat to ${String(r.payee || '').slice(0, 16)}…, route fee ${r.fee_spent_msat || 0} msat of ${r.route_fee_limit_msat} allowed, this box keeps ${kept} msat; the hold invoice is settled`);
    return true;
  }

  // ── the payment to the payee (r1 §3, steps 6 and 7) ──
  async function pay(r, inv) {
    const x = m(r.hash);
    if (r.state !== 'quoted' || x.busy) return;
    x.busy = true;
    try {
      // the amount LND holds under H, and the block the first of the wallet's shards ends at
      // (counted from the held shards themselves — each one's amount and last block — not from a total LND may or may not fill in while it holds)
      const shards = (Array.isArray(inv.htlcs) ? inv.htlcs : []).filter((h) => h && h.state === 'ACCEPTED' && Number(h.expiry_height) > 0);
      const held = shards.reduce((s, h) => s + big(h.amt_msat), 0n), value = big(inv.value_msat);
      const ends = shards.map((h) => Number(h.expiry_height));
      if (value !== big(r.total_msat) || held < value || !ends.length) { await giveBack(r, 'not_paid', 'what LND holds for this payment is not what was quoted'); return; }
      let pr; try { pr = await decode(r.bolt11); } catch (e) { await giveBack(r, 'not_paid', 'the payee\'s invoice could not be read again'); return; }
      if (String(pr.payment_hash).toLowerCase() !== r.hash || big(pr.num_msat) !== big(r.amount_msat)) { await giveBack(r, 'not_paid', 'the payee\'s invoice is not the one quoted'); return; }
      if (leftS(pr) < S.min_left_pay_s) { await giveBack(r, 'not_paid', 'the payee\'s invoice ran out before the shards arrived'); return; }
      let tip; try { tip = await tipHeight(); } catch (e) { await giveBack(r, 'not_paid', 'this provider could not read the block height'); return; }
      const outLimit = Math.min(...ends) - tip - S.margin_blocks;
      if (outLimit < (Number(pr.cltv_expiry) || 40) + 3) { await giveBack(r, 'not_paid', 'the lock time on the shards is too short to pay the payee safely'); return; }
      const allowed = big(r.route_fee_limit_msat), room = held - big(r.amount_msat);
      const feeLimit = allowed < room ? allowed : room;   // never more, fee included, than LND holds under H
      if (feeLimit < 0n) { await giveBack(r, 'not_paid', 'what LND holds does not cover the amount'); return; }
      const timeoutS = Math.max(5, Math.min(S.pay_timeout_s, leftS(pr) - 5));
      r.state = 'paying'; r.pay_started_at = now(); r.out_cltv_limit = outLimit; r.shards = ends.length; r.shards_end_block = Math.min(...ends); r.pay_fee_limit_msat = feeLimit.toString(); persist(r);   // on disk BEFORE the send: a restart knows a payment may be on its way
      log(`[WHOLE] ${short(r.hash)}: ${ends.length} shard(s) held (${held} msat, ending at block ${r.shards_end_block}) — paying ${r.amount_msat} msat to ${String(r.payee).slice(0, 16)}… in one piece, route fee up to ${feeLimit} msat, lock time up to ${outLimit} blocks`);
      let a, backstop = null, waitedOut = false;
      const sent = Promise.resolve().then(() =>
          lndPost('/v2/router/send', { payment_request: r.bolt11, timeout_seconds: timeoutS, fee_limit_msat: feeLimit.toString(), max_parts: 1, cltv_limit: outLimit, no_inflight_updates: true, allow_self_payment: false }),
      );
      try {
        a = await Promise.race([
          sent,
          new Promise((_, rj) => { backstop = timers.set(() => { waitedOut = true; rj(new Error('no answer from LND in time')); }, (timeoutS + 15) * 1000); }),
        ]);
        if (a && a.result) a = a.result;
      } catch (e) { a = { unknown: String(e.message || e).slice(0, 160) }; }
      finally { try { if (backstop) timers.clear(backstop); } catch (e) {} }
      // LND's own answer may still come after the wait: it is taken when it does (the list is the other way to learn it)
      if (waitedOut) sent.then((late) => lateAnswer(r, late), () => {});
      await outcome(r, a, 'at once');
    } finally { x.busy = false; x.next_at = now() + 5000; }
  }
  async function lateAnswer(r, late) {
    if (late && late.result) late = late.result;
    if (r.state !== 'paying' || !late || (late.status !== 'SUCCEEDED' && late.status !== 'FAILED')) return;
    const x = m(r.hash);
    if (x.busy) { timers.set(() => { lateAnswer(r, late).catch(() => {}); }, 1000); return; }
    x.busy = true;
    try { await outcome(r, late, 'LND\'s late answer'); } finally { x.busy = false; }
  }
  // What became of the payment. Anything short of LND's own "succeeded" or "failed for good" leaves the record paying.
  async function outcome(r, a, how) {
    if (a && a.status === 'SUCCEEDED') {
      const pre = preOf(a.payment_preimage);
      if (opens(pre, r.hash)) { r.fee_spent_msat = String(a.fee_msat || (a.payment_route && a.payment_route.total_fees_msat) || 0); await collect(r, pre, how); return; }
    }
    if (a && a.status === 'FAILED') { await giveBack(r, 'not_paid', 'this provider could not pay the payee in one piece (' + String(a.failure_reason || 'FAILED').replace(/^FAILURE_REASON_/, '').toLowerCase().replace(/_/g, ' ') + ')'); return; }
    r.pay_note = a && a.unknown ? a.unknown : (msgOf(a) ? 'LND: ' + msgOf(a).slice(0, 140) : 'LND still owns the payment'); persist(r);
    if (how === 'at once') log(`[WHOLE] ${short(r.hash)}: no final word on the payment yet (${r.pay_note}) — LND is asked every 5 s; the hold invoice is kept`);
  }
  async function probe(r) {
    const x = m(r.hash);
    if (r.state !== 'paying' || x.busy) return;
    x.busy = true;
    try {
      let p; try { p = await listed(r); } catch (e) { return; }   // LND could not be asked: wait
      if (p) { x.none = 0; if (p.status === 'SUCCEEDED' || p.status === 'FAILED') await outcome(r, p, 'found in LND\'s list'); return; }
      // LND knows no payment under this hash. A send that reached LND is in its list at once; one that never reached it
      // is not coming. Two reads at least 5 s apart, the first not before 90 s after the send, then the shards go back.
      if (now() - r.pay_started_at < 90000) return;
      x.none += 1;
      if (x.none >= 2) await giveBack(r, 'not_paid', 'the payment to the payee was never started (' + (r.pay_note || 'LND has none under this hash') + ')');
    } finally { x.busy = false; x.next_at = now() + 5000; }
  }
  async function settleAgain(r) {
    const x = m(r.hash);
    if (r.state !== 'settling' || x.busy || !r.preimage) return;
    x.busy = true;
    try { await collect(r, r.preimage, 'settled on a later try'); } finally { x.busy = false; x.next_at = now() + 15000; }
  }
  async function watchQuoted(r) {
    const x = m(r.hash);
    if (r.state !== 'quoted' || x.busy) return;
    let inv; try { inv = await lookup(r.hash); } catch (e) { x.next_at = now() + 3000; return; }
    if (r.state !== 'quoted' || x.busy) return;
    if (inv.state === 'ACCEPTED') { await pay(r, inv); return; }
    if (inv.state === 'SETTLED') { end(r, 'done', 'the hold invoice is settled'); return; }   // cannot happen without the preimage; said, never acted on
    if (inv.state === 'CANCELED') { end(r, 'expired', 'the wallet did not pay the hold invoice in time'); log(`[WHOLE] ${short(r.hash)}: the quote ended unpaid`); return; }
    if (now() > r.hold_expires_at + 15000) { x.busy = true; try { await giveBack(r, 'expired', 'the wallet did not pay the hold invoice in time'); } finally { x.busy = false; } return; }
    x.next_at = now() + 1000;
  }

  // ── the loop: once a second while anything is open. Each record's step runs by itself, so a payment that takes a
  // minute never holds up the watch on another record; `looking` keeps one step per record at a time. ──
  let loopTimer = null;
  async function step(r) {
    const x = m(r.hash);
    if (x.looking || x.busy || now() < x.next_at) return;
    x.looking = true;
    try {
      if (r.state === 'quoted') await watchQuoted(r);
      else if (r.state === 'paying') await probe(r);
      else if (r.state === 'settling') await settleAgain(r);
    } catch (e) { log(`[WHOLE] ${short(r.hash)}: ${e.message}`); x.next_at = now() + 5000; }
    finally { x.looking = false; }
  }
  async function tick() {
    await Promise.all(open().map((r) => step(r)));
    prune();
  }
  // an ended record is kept 30 days, then removed with its file — looked at on every tick and at every start; a LOST one is kept
  function prune() {
    const t = now() - S.keep_ended_ms;
    for (const [h, r] of recs) if (END_STATES.includes(r.state) && r.state !== 'lost' && r.ended_at && r.ended_at < t) { recs.delete(h); mem.delete(h); try { fs.unlinkSync(path.join(DIR, h + '.json')); } catch (e) {} }
  }
  function startLoop() { if (loopTimer) return; const loop = () => { loopTimer = null; tick().catch(() => {}); if (open().length) loopTimer = timers.set(loop, 1000); }; loopTimer = timers.set(loop, 1000); }

  // ── boot: the key's four calls tried without moving anything; every open record looked at again ──
  async function probeKey() {
    const self = String(localPubkey() || '');
    const calls = [
      () => lndGet('/v1/payreq/lnbc1probe'),
      () => lndGet(`/v1/graph/routes/${self || '02' + '00'.repeat(32)}/1`),
      () => lndGet('/v1/payments?max_payments=1'),
      () => lndPost('/v2/router/send', { timeout_seconds: 1 }),
    ];
    const missing = [];
    for (let i = 0; i < calls.length; i++) { let a; try { a = await calls[i](); } catch (e) { a = { message: String(e.message || e) }; } if (isPermErr(a)) missing.push(KEY_RPCS[i]); }
    keyMissing = missing;
    return missing;
  }
  async function boot() {
    prune();
    const o = open();
    if (!S.enabled && !o.length) { log('[WHOLE] off — WHOLE_ENABLED is not true (a code that takes no shards is refused as before)'); return; }
    await probeKey();
    if (keyMissing.length) log(`[WHOLE] this box's LND key may not call ${keyMissing.join(', ')} — no new quotes until the key is baked with ${keyMissing.length === 1 ? 'it' : 'them'} (MACAROON.md)`);
    log(`[WHOLE] ${S.enabled ? (ready() ? 'offered' : 'NOT offered (the key)') : 'new quotes OFF (open ones run to their end)'} — up to ${S.max_sats} sats, ${S.max_open} open at once (${S.max_open_wallet} for one wallet), lock ${S.lock_blocks} blocks, margin ${S.margin_blocks}; ${o.length} open${o.length ? ': ' + o.map((r) => short(r.hash) + ' ' + r.state).join(', ') : ''}`);
    if (o.length) startLoop();
  }

  // ── the record as its own wallet (and the Console) may read it ──
  function publicRec(r) {
    return { payment_hash: r.hash, state: r.state, amount_msat: r.amount_msat, fee_msat: r.fee_msat, total_msat: r.total_msat, route_fee_msat: r.route_fee_msat, provider_fee_msat: r.provider_fee_msat,
      quoted_at: r.quoted_at, hold_expires_at: r.hold_expires_at, paid_at: r.paid_at || null, ended_at: r.ended_at || null, end_reason: r.end_reason || null };
  }
  function refusal(amountSats) {
    if (!S.enabled) return { error: 'this provider does not pay a code like this for you', code: 503 };
    if (!ready()) return { error: 'this provider cannot pay a code like this right now', code: 503 };
    if (amountSats > S.max_sats) return { error: `this provider pays a code whole up to ${S.max_sats} sats`, code: 400 };
    return null;
  }

  // ── the routes (each signed by the wallet's node key, or made inside its Lightning connection) ──
  const proofOf = (fields, clientPk, recordId) => (typeof proofCheck === 'function') ? proofCheck(fields, 'whole', clientPk, recordId) : { ok: true };
  async function handle(req, res, pathname, method, ip, readBody, jsonResponse) {
    if (!pathname.startsWith('/v1/whole/')) return false;
    const j = (data, status = 200) => { jsonResponse(res, data, status); return true; };
    const sub = pathname.slice('/v1/whole/'.length).split('?')[0];
    if (method === 'GET' && sub === 'status') {
      const q = new URL(req.url || '', 'http://lsp.local').searchParams;
      const client = String(q.get('client_pubkey') || '').toLowerCase();
      if (!isHex(client, 66)) return j({ ok: false, error: 'client_pubkey required' }, 400);
      const pr = proofOf(carry(req, { node_pubkey: q.get('node_pubkey'), nonce: q.get('nonce'), signature: q.get('signature') }), client, 'status:' + client);
      if (!pr.ok) return j({ ok: false, error: pr.code }, pr.status || 401);
      const mine = Array.from(recs.values()).filter((r) => r.client_pubkey === client).sort((a, b) => b.quoted_at - a.quoted_at).slice(0, 20).map(publicRec);
      return j({ ok: true, payments: mine, settings: capability() });
    }
    if (method !== 'POST' || !['quote', 'cancel'].includes(sub)) return j({ ok: false, error: 'not found' }, 404);
    let body = null; try { body = await readBody(req); } catch (e) { return j({ ok: false, error: 'bad body' }, 400); }
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { return j({ ok: false, error: 'bad json' }, 400); } }
    body = body || {};
    const client = String(body.client_pubkey || '').toLowerCase();
    if (!isHex(client, 66)) return j({ ok: false, error: 'client_pubkey required' }, 400);
    const hash = String(body.payment_hash || '').toLowerCase();
    if (!isHex(hash, 64)) return j({ ok: false, error: 'payment_hash required (32 bytes hex)' }, 400);

    if (sub === 'cancel') {
      try { webSeen(body, client, 'lijox.whole_cancel'); } catch (_) {}
      const pr = proofOf(body, client, 'cancel:' + hash);
      if (!pr.ok) return j({ ok: false, error: pr.code }, pr.status || 401);
      const r = recs.get(hash);
      if (!r || r.client_pubkey !== client) return j({ ok: false, error: 'not found' }, 404);   // never described to another wallet
      const x = m(hash);
      if (r.state !== 'quoted' || x.busy) return j({ ok: false, error: 'this payment is past cancelling (' + r.state + ')', state: r.state }, 409);
      x.busy = true;   // from here the watch cannot start the payment
      try { await giveBack(r, 'cancelled', 'cancelled by the wallet before anything was paid'); } finally { x.busy = false; }
      return j({ ok: true, payment_hash: hash, state: r.state });
    }

    // quote
    try { webSeen(body, client, 'lijox.whole_quote'); } catch (_) {}
    const bolt11 = String(body.invoice || '').trim().toLowerCase().replace(/^lightning:/, '');
    if (!/^lnbc[0-9a-z]{100,4000}$/.test(bolt11)) return j({ ok: false, error: 'invoice required (a Lightning invoice)' }, 400);
    const pr0 = proofOf(body, client, 'quote:' + hash);
    if (!pr0.ok) return j({ ok: false, error: pr0.code }, pr0.status || 401);
    const first = refusal(0); if (first) return j({ ok: false, error: first.error }, first.code);
    const had = recs.get(hash);
    if (had && OPEN_STATES.includes(had.state)) {
      if (had.client_pubkey === client && had.state === 'quoted' && had.bolt11 === bolt11 && now() < had.hold_expires_at - 20000) return j(answer(had));   // asked again: the same quote
      return j({ ok: false, error: 'a payment with this hash is already open here' }, 409);
    }
    const all = open();
    if (all.length >= S.max_open) return j({ ok: false, error: 'this provider has too many of these payments open right now — try again in a while' }, 429);
    if (all.filter((r) => r.client_pubkey === client).length >= S.max_open_wallet) return j({ ok: false, error: 'this wallet has too many of these payments open — let one end first' }, 429);
    let pr; try { pr = await decode(bolt11); } catch (e) { return j({ ok: false, error: 'this provider could not read the invoice' }, 400); }
    if (String(pr.payment_hash).toLowerCase() !== hash) return j({ ok: false, error: 'payment_hash is not the invoice\'s' }, 400);
    if (String(pr.destination || '').toLowerCase() === String(localPubkey() || '').toLowerCase()) return j({ ok: false, error: 'the invoice is this provider\'s own' }, 400);
    const amountMsat = big(pr.num_msat);
    if (amountMsat <= 0n) return j({ ok: false, error: 'an invoice with no amount cannot be paid this way' }, 400);
    const amountSats = Number((amountMsat + 999n) / 1000n);
    const ref = refusal(amountSats); if (ref) return j({ ok: false, error: ref.error }, ref.code);
    const left = leftS(pr);
    if (left < S.min_left_s) return j({ ok: false, error: 'the invoice has too little time left (' + Math.max(0, left) + ' s) — ask the payee for a new one' }, 400);
    try { if (!(await hasChannel(client))) return j({ ok: false, error: 'this provider pays a code whole only for wallets that have a channel with it' }, 403); }
    catch (e) { return j({ ok: false, error: 'this provider cannot pay a code like this right now' }, 503); }
    let rt; try { rt = await routeFor(pr, amountSats); } catch (e) { rt = { none: String(e.message || e) }; }
    if (!rt.route) { log(`[WHOLE] ${short(hash)}: no quote for ${client.slice(0, 16)}… — no route carries ${amountSats} sats in one piece (${String(rt.none).slice(0, 100)})`); return j({ ok: false, error: 'this provider found no route that carries this amount in one piece', code: 'no_route' }, 200); }
    const routeFee = big(rt.route.total_fees_msat);
    if (rt.without_features) log(`[WHOLE] ${short(hash)}: the route was found only without the payee's features as its invoice states them (LND with them: ${rt.without_features})`);
    const own = await ownFeeMsat(rt.route, amountMsat);
    const feeMsat = ceilSatMsat(routeFee + own.msat);          // F, in whole sats
    const totalMsat = amountMsat + feeMsat;
    const expiryS = Math.max(30, Math.min(S.quote_life_s, left - 45));
    let hold;
    try { hold = await mintHold({ hashHex: hash, valueMsat: totalMsat, expiryS }); }
    catch (e) {
      if (!/already exists/i.test(String(e.message))) return j({ ok: false, error: 'this provider could not make its invoice' }, 502);
      // LND holds an invoice under this hash already. A CANCELLED one (an earlier quote that ended unpaid) is removed and
      // the invoice made once more; any other is left alone and the quote refused.
      let st = null; try { st = (await lookup(hash)).state; } catch (e2) {}
      if (st !== 'CANCELED' || typeof lndDelete !== 'function') return j({ ok: false, error: st === 'SETTLED' ? 'this invoice was already paid through this provider' : 'this provider already holds an invoice for this payment' }, 409);
      try { const d = await lndDelete('/v1/invoices?invoice_hash=' + hash); if (isPermErr(d)) throw new Error('the key may not delete a cancelled invoice'); hold = await mintHold({ hashHex: hash, valueMsat: totalMsat, expiryS }); }
      catch (e3) { return j({ ok: false, error: 'this provider already holds an invoice for this payment' }, 409); }
    }
    const r = { hash, client_pubkey: client, bolt11, payee: String(pr.destination || '').toLowerCase(), amount_msat: amountMsat.toString(), route_fee_msat: routeFee.toString(), provider_fee_msat: own.msat.toString(), provider_fee_from: own.from,
      fee_msat: feeMsat.toString(), total_msat: totalMsat.toString(), route_fee_limit_msat: (feeMsat - own.msat).toString(), hold_bolt11: hold, state: 'quoted', quoted_at: now(), hold_expires_at: now() + expiryS * 1000, payee_expires_at: (Number(pr.timestamp || 0) + Number(pr.expiry || 3600)) * 1000 };
    recs.set(hash, r); persist(r); m(hash).next_at = now() + 500; startLoop();
    try { leaseTouch(client, 'whole'); } catch (e) {}
    log(`[WHOLE] ${short(hash)}: quoted for ${client.slice(0, 16)}… — ${amountMsat} msat to ${r.payee.slice(0, 16)}… in one piece, fee ${feeMsat} msat (route ${routeFee}, this box ${own.msat} by its ${own.from === 'channel' ? 'channel policy' : 'listed fee'}), hold invoice ${totalMsat} msat for ${expiryS} s`);
    return j(answer(r));
  }
  function answer(r) {
    return { ok: true, payment_hash: r.hash, amount_msat: r.amount_msat, route_fee_msat: r.route_fee_msat, provider_fee_msat: r.provider_fee_msat, fee_msat: r.fee_msat, total_msat: r.total_msat,
      hold: { bolt11: r.hold_bolt11 }, lock_blocks: S.lock_blocks, valid_for_ms: Math.max(0, r.hold_expires_at - now()), provider: localPubkey() };
  }

  function capability() { return { v: 1, enabled: S.enabled && ready(), max_sats: S.max_sats, lock_blocks: S.lock_blocks }; }
  function summary() {   // the Console's pane — it shows, it does not act
    const all = Array.from(recs.values());
    const row = (r) => Object.assign(publicRec(r), { wallet: r.client_pubkey, payee: r.payee, fee_spent_msat: r.fee_spent_msat || null, shards: r.shards || null, pay_note: r.pay_note || null, settle_error: r.settle_error || null });
    const ended = all.filter((r) => END_STATES.includes(r.state));
    return { enabled: S.enabled, ready: ready(), key_missing: keyMissing || [], settings: S,
      open: all.filter((r) => OPEN_STATES.includes(r.state)).sort((a, b) => a.quoted_at - b.quoted_at).map(row),
      ended: ended.sort((a, b) => (b.ended_at || 0) - (a.ended_at || 0)).slice(0, 30).map(row),
      paid: ended.filter((r) => r.state === 'done').length, not_paid: ended.filter((r) => r.state === 'not_paid').length, lost: ended.filter((r) => r.state === 'lost').length,
      kept_msat: ended.filter((r) => r.state === 'done').reduce((s, r) => s + Math.max(0, Number(big(r.fee_msat) - big(r.fee_spent_msat || 0))), 0) };
  }

  return { handle, boot, tick, step, capability, summary, probeKey, settings: () => S, records: () => recs, _pay: pay, _probe: probe, _collect: collect, _mem: m };
}

module.exports = { createWholeRail, OPEN_STATES, END_STATES };
