// nwc-instant.js — 0.155.0 (S78 Thu 2026-12-17; the operator's rulings of that day, the last: "Go. Build and get it
// done here."; the wallet repo's docs/design/nwc/nwc-instant-ok-r6.md, section 4). NWC — THE PROVIDER ANSWERS A ZAP AT
// ONCE.
//
// A Nostr app asks a wallet to pay a zap (NIP-47 `pay_invoice`). Until 0.154.0 this provider kept the request as it
// came and woke the phone; the app waited until the wallet user opened LiJ. From 0.155.0 a wallet user may let this
// provider answer the app "paid" at once, for the connections that wallet user chooses. The wallet then sends this
// provider those connections' NWC keys; with a key this provider can READ that app's requests and SIGN a reply. It
// cannot pay: an NWC key moves no money. LiJ pays each answered zap itself, with its own keys, when it is next opened.
//
// THIS PROVIDER STILL NEVER PAYS, NEVER FRONTS AND NEVER RESERVES MONEY. A "paid" it sends is a statement.
//
//   SWITCH     NWC_INSTANT — on unless set to `false`, and only where NWC_ENABLED=true. And THE BOX'S OWN CHECK at
//              start, which no setting skips: this process may leave no crash dump (its core limit is 0), its memory
//              may not go to swap (no swap on the box, or its control group's memory.swap.max is 0), and where the
//              box pipes crash dumps to a program its working memory is left out of them (coredump_filter). A check
//              that fails → not offered, and the start line says which.
//   KEYS       held in THIS PROCESS'S MEMORY ONLY — never in a file, never in a log line, never in an answer. A key
//              arrives only inside the Lightning connection (lijox.nwc_instant_set), encrypted once more (NIP-44 v2)
//              to a key this process made at its start and keeps in memory only, so LND never holds it readable.
//              Dropped — its bytes set to zero — when the wallet says so, when the connection ends, 7 days after the
//              wallet last sent it, and when this process stops. After a restart nothing is held until the wallet
//              connects again. (What cannot be promised is in KNOWN-FINDINGS.md: a running Node.js program cannot wipe
//              every copy its own arithmetic made.)
//   A REQUEST  of a connection whose key is held is decrypted and checked (decide(), the checks in their order). Every
//              check that does not pass ends in TODAY'S PATH — the request is kept as it came and the phone is woken;
//              nothing false is said — or, for the wallet's own limits and its balance, in an honest NIP-47 error.
//   NOTHING    this file decrypts is written anywhere: the invoice, the amount, the payee and the payment hash live in
//              memory until the wallet reports the zap's end. The record on disk (nwc.js) carries a mark with times
//              only.
//   LOG        [NWC] lines: events and counts; keys cut to 8 hex; no amount, no payee, no reason read from a request.
//
// nwc.js never requires this file (nip04.js requires nwc.js for eventId): lij-adapter.js makes it and hands it over.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const schnorr = require('./schnorr.js');
const nip44 = require('./nip44.js');
const { eventId } = require('./nwc.js');
const nip04 = require('./nip04.js');

const KIND_RESPONSE = 23195;
const INSTANT_MIN_LIFE_S = 60;          // an invoice (or a hold) with under 60 s to live goes today's path
const INSTANT_FRESH_S = 7 * 86400;      // what a wallet sent is dropped 7 days after it last sent it
const MAX_HELD_PER_CONN = 20;           // answered zaps of one connection waiting for LiJ (expired ones counted)
const MAX_CONNS = 10;
const REPEAT_MS = 30_000;               // no second answer for the same payee node within 30 s
const REMIND_1_MS = 120_000, REMIND_2_MS = 300_000;
const PUSH_AGAIN_MS = 21_000;           // the wake allows one per wallet per 20 s, whatever its kind
const FEE_CAP_FLOOR_MSAT = 10_000;      // the NWC fee cap: the larger of 10 sats and 1% of the amount
const TS_SKEW_S = 600;
const DONE = ['taken', 'paid', 'not_paid', 'expired', 'abandoned'];

const isHex = (s, n) => typeof s === 'string' && s.length === n && /^[0-9a-f]+$/.test(s);
const short = (k) => String(k || '').slice(0, 8);
const tagValue = (ev, name) => { const t = (ev.tags || []).find((x) => x.length >= 2 && x[0] === name); return t ? t[1] : null; };
const posInt = (v) => Number.isInteger(v) && v > 0;

/// The NWC fee cap for a payment of `amountMsat`: the larger of 10 sats and 1% of the amount (LIJOX; the engine's twin
/// is nwc::fee_cap_msat).
function feeCapMsat(amountMsat) { return Math.max(FEE_CAP_FLOOR_MSAT, Math.floor(Number(amountMsat) / 100)); }

/// THE BOX'S OWN CHECK. `read(path)` answers a file's text or throws. → { ok, why }.
function boxCheck(read) {
  let limits;
  try { limits = String(read('/proc/self/limits')); } catch (_) { return { ok: false, why: 'its limits could not be read (/proc/self/limits)' }; }
  const m = /^Max core file size\s+(\S+)\s+(\S+)/m.exec(limits);
  if (!m) return { ok: false, why: 'its crash-dump limit could not be read' };
  if (m[1] !== '0') return { ok: false, why: 'a crash dump of the adapter is allowed (LimitCORE is not 0)' };
  let swaps = null;
  try { swaps = String(read('/proc/swaps')); } catch (_) { swaps = null; }
  const swapOn = swaps === null ? true : swaps.split('\n').slice(1).some((l) => l.trim());
  if (swapOn) {
    let cg;
    try { cg = String(read('/proc/self/cgroup')); } catch (_) { return { ok: false, why: 'swap is on and the adapter\'s control group could not be read' }; }
    const line = cg.split('\n').find((l) => l.startsWith('0::'));
    if (!line) return { ok: false, why: 'swap is on and this box has no unified control groups (MemorySwapMax cannot apply)' };
    let max;
    try { max = String(read(path.posix.join('/sys/fs/cgroup', line.slice(3).trim(), 'memory.swap.max'))).trim(); } catch (_) { return { ok: false, why: 'swap is on and the adapter\'s swap limit could not be read' }; }
    if (max !== '0') return { ok: false, why: 'swap is on and the adapter\'s memory may be written to it (MemorySwapMax is not 0)' };
  }
  let pat = '';
  try { pat = String(read('/proc/sys/kernel/core_pattern')).trim(); } catch (_) { pat = ''; }
  if (pat.startsWith('|')) {
    let f;
    try { f = String(read('/proc/self/coredump_filter')).trim(); } catch (_) { return { ok: false, why: 'crash dumps go to a program and the adapter\'s dump filter could not be read' }; }
    const bits = parseInt(f, 16);
    // bit 0 private anonymous memory, 1 shared anonymous, 5 and 6 huge pages: where a running program's own data lives
    if (!Number.isFinite(bits) || (bits & 0x63) !== 0) return { ok: false, why: 'crash dumps go to a program and the adapter\'s working memory is not left out of them (CoredumpFilter)' };
  }
  return { ok: true, why: '' };
}

function createNwcInstant(deps) {
  const d = deps || {};
  const env = d.env || process.env;
  const log = d.log || (() => {});
  const now = d.now || (() => Date.now());
  const readFile = d.readFile || ((p) => fs.readFileSync(p, 'utf8'));
  const decode = d.decode;                    // async (bolt11) → LND's decoded invoice
  const walletRoomMsat = d.walletRoomMsat;    // async (wallet) → msat the wallet can send over its open channels with this node; throws when the list cannot be read
  const routeFeeMsat = d.routeFeeMsat;        // async ({ payee, amount_sat, route_hints, fee_limit_sat }) → the whole fee in msat, this node's own first hop counted; null: no route
  const localPubkey = d.localPubkey || (() => '');
  const push = d.push || (async () => ({ sent: false, why: 'no push' }));   // (wallet, extra, ttlS) → { sent, why }
  const hasPush = d.hasPush || (() => false);
  const ttlCeilingS = Math.max(60, Number(d.ttlCeilingS) || 3600);
  const setTimer = d.setTimer || ((fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; });
  const clearTimer = d.clearTimer || ((t) => clearTimeout(t));
  const nowS = () => Math.floor(now() / 1000);

  const NWC_ON = String(env.NWC_ENABLED || 'false') === 'true';
  const SWITCH_ON = String(env.NWC_INSTANT === undefined ? 'true' : env.NWC_INSTANT) !== 'false';
  const box = (NWC_ON && SWITCH_ON) ? boxCheck(readFile) : { ok: false, why: '' };
  const OFFERED = NWC_ON && SWITCH_ON && box.ok;
  const WHY_NOT = OFFERED ? '' : (!NWC_ON ? 'NWC is off (NWC_ENABLED is not true)' : (!SWITCH_ON ? 'NWC_INSTANT=false' : 'this box could write the adapter\'s memory to disk: ' + box.why));
  const WHY_CODE = OFFERED ? '' : (!NWC_ON ? 'nwc_off' : (!SWITCH_ON ? 'switch' : 'box'));

  // ── the memory key (A2): made now, kept here, never written ──
  let memSk = null, memPk = '';
  const since = nowS();
  if (OFFERED) {
    for (;;) { memSk = crypto.randomBytes(32); try { memPk = schnorr.pubkey(memSk).toString('hex'); break; } catch (_) { memSk.fill(0); } }
  }

  // ── what is held, in memory only ──
  const held = new Map();     // wallet → { conns: Map(service_pk → Buffer(32)), limits: { per_payment_sats, per_day_sats, paid_24h_msat }, paid_extra_msat, at, ts }
  const meta = new Map();     // request id → { wallet, service_pk, payment_hash, payee, amount_msat, until, taken, expired }
  const recent = new Map();   // wallet → Map(payee → ms of the last answer)
  const cycles = new Map();   // wallet → { t0, timers: [] }
  const chains = new Map();   // wallet → the promise its last decision hangs on (one decision at a time for a wallet)
  const counts = { answered: 0, again: 0, taken: 0, paid: 0, not_paid: 0, expired: 0, abandoned: 0, refused: 0, not_answered: 0, wallet_answered: 0, pushes: 0 };
  const passed = {};          // reason → n (memory; the Console shows the total only)
  let store = null;           // nwc.js's hands: { marked(), take(id), connOf(pk) }

  const OFF = { status: 404, body: { ok: false, error: 'nwc_instant_off', why: WHY_CODE } };
  const bad = (error, status) => ({ status: status || 400, body: { ok: false, error } });

  function zero(w) { if (!w) return; for (const b of w.conns.values()) { try { b.fill(0); } catch (_) {} } w.conns.clear(); }
  function dropWallet(wallet, why) {
    const w = held.get(wallet); if (!w) return;
    const n = w.conns.size;
    zero(w); held.delete(wallet);
    log(`[NWC] answers at once: ${n} key(s) of ${short(wallet)} dropped (${why})`);
  }
  const fresh = (w) => !!w && (nowS() - w.at) <= INSTANT_FRESH_S;

  // ── the three requests of a wallet, inside the Lightning connection only (lij-adapter.js registers them) ──
  function rpcKey() {
    if (!OFFERED) return OFF;
    return { status: 200, body: { ok: true, key: memPk, since } };
  }

  /// lijox.nwc_instant_set { v: 1, to, from, box } — box: NIP-44 v2 of
  /// { on, conns: [{ service_pk, sk }], limits: { per_payment_sats, per_day_sats, paid_24h_msat }, ts }
  /// It REPLACES what is held for the calling wallet. No word of what it carries goes into an answer or an error.
  function rpcSet(wallet, params) {
    if (!OFFERED) return OFF;
    wallet = String(wallet || '').toLowerCase();
    const p = params || {};
    if (!isHex(wallet, 66)) return bad('bad_caller');
    if (p.v !== 1 || !isHex(p.to, 64) || !isHex(p.from, 64) || typeof p.box !== 'string' || p.box.length > 20000) return bad('bad_request');
    if (p.to !== memPk) return { status: 409, body: { ok: false, error: 'stale_key', key: memPk } };
    let inner = null;
    try { const conv = nip44.conversationKey(memSk, p.from); inner = JSON.parse(nip44.decrypt(conv, p.box)); conv.fill(0); } catch (_) { inner = null; }
    if (!inner || typeof inner !== 'object' || typeof inner.on !== 'boolean' || !Array.isArray(inner.conns)) return bad('bad_box');
    const ts = Number(inner.ts);
    if (!Number.isInteger(ts) || Math.abs(nowS() - ts) > TS_SKEW_S) return bad('ts_out_of_window');
    const cur = held.get(wallet);
    if (cur && ts < cur.ts) return bad('stale', 409);
    if (!inner.on || inner.conns.length === 0) {
      dropWallet(wallet, 'its wallet said so');
      return { status: 200, body: { ok: true, held: 0, push: !!hasPush(wallet) } };
    }
    if (inner.conns.length > MAX_CONNS) return bad('too_many');
    const L = inner.limits || {};
    if (!posInt(L.per_payment_sats) || !posInt(L.per_day_sats) || !Number.isInteger(L.paid_24h_msat) || L.paid_24h_msat < 0) return bad('bad_limits');
    const next = new Map();
    const fail = (r) => { for (const b of next.values()) b.fill(0); return r; };
    for (const c of inner.conns) {
      if (!c || !isHex(c.service_pk, 64) || !isHex(c.sk, 64)) return fail(bad('bad_conn'));
      const reg = store ? store.connOf(c.service_pk) : null;
      if (!reg || reg.wallet !== wallet) return fail(bad('not_yours', 403));
      const skb = Buffer.from(c.sk, 'hex');
      let pk = ''; try { pk = schnorr.pubkey(skb).toString('hex'); } catch (_) { pk = ''; }
      if (pk !== c.service_pk) { skb.fill(0); return fail(bad('bad_key')); }
      if (next.has(c.service_pk)) { skb.fill(0); return fail(bad('bad_conn')); }
      next.set(c.service_pk, skb);
    }
    if (cur) zero(cur);
    held.set(wallet, { conns: next, limits: { per_payment_sats: L.per_payment_sats, per_day_sats: L.per_day_sats, paid_24h_msat: L.paid_24h_msat }, paid_extra_msat: 0, at: nowS(), ts });
    log(`[NWC] answers at once: ${next.size} key(s) held for ${short(wallet)}`);
    return { status: 200, body: { ok: true, held: next.size, push: !!hasPush(wallet) } };
  }

  const stateOf = (r, t) => (r.instant.state === 'expired' || r.instant.until <= t) ? 'expired' : 'waiting';
  function markedOf(wallet) { return store ? store.marked().filter((r) => r.wallet === wallet) : []; }
  function waitingOf(wallet) { const t = nowS(); return markedOf(wallet).filter((r) => stateOf(r, t) === 'waiting'); }

  /// lijox.nwc_instant_list → ids and times only — no amount, no payee, no invoice
  function rpcList(wallet) {
    if (!OFFERED) return OFF;
    wallet = String(wallet || '').toLowerCase();
    const t = nowS();
    const zaps = markedOf(wallet).map((r) => ({ id: r.event.id, service_pk: r.service_pk, at: r.instant.at, until: r.instant.until, state: stateOf(r, t) }));
    return { status: 200, body: { ok: true, held: zaps.filter((z) => z.state === 'waiting').length, zaps } };
  }

  /// lijox.nwc_instant_done { id, outcome } — taken: LiJ has stored the zap, this provider lets go of it;
  /// paid | not_paid | expired | abandoned: how it ended (a count, and what was set aside for it is released)
  function rpcDone(wallet, params) {
    if (!OFFERED) return OFF;
    wallet = String(wallet || '').toLowerCase();
    const p = params || {};
    const id = String(p.id || '').toLowerCase(), outcome = String(p.outcome || '');
    if (!isHex(id, 64) || !DONE.includes(outcome)) return bad('bad_request');
    const rec = store ? store.marked().find((r) => r.event.id === id) : null;
    const m = meta.get(id);
    if (rec && rec.wallet !== wallet) return bad('not_yours', 403);
    if (m && m.wallet !== wallet) return bad('not_yours', 403);
    if (!rec && !m) return { status: 200, body: { ok: true, gone: true } };
    if (rec) { store.take(id); counts.taken++; if (m) m.taken = true; }
    if (outcome !== 'taken') {
      if (outcome === 'expired') { if (!(m && m.expired)) counts.expired++; } else counts[outcome]++;
      const w = held.get(wallet);
      if (outcome === 'paid' && m && w) w.paid_extra_msat += m.amount_msat;
      meta.delete(id);
    }
    if (!waitingOf(wallet).length) endCycle(wallet);
    return { status: 200, body: { ok: true } };
  }

  // ── a request (nwc.js asks) ──
  /// Is this connection's key held now — sent by its wallet within the last 7 days?
  function holds(servicePk) {
    if (!OFFERED || !store) return false;
    const c = store.connOf(servicePk); if (!c) return false;
    const w = held.get(c.wallet);
    return fresh(w) && w.conns.has(servicePk);
  }

  function reply(skb, e, nip04Shape, contentJson) {
    let content, tags = [['p', e.pubkey], ['e', e.id]];
    if (nip04Shape) { const x = nip44.sharedX(skb, e.pubkey); content = nip04.encrypt(x, contentJson); x.fill(0); }
    else { const conv = nip44.conversationKey(skb, e.pubkey); content = nip44.encrypt(conv, contentJson); conv.fill(0); tags.push(['encryption', 'nip44_v2']); }
    const ev = { pubkey: schnorr.pubkey(skb).toString('hex'), created_at: nowS(), kind: KIND_RESPONSE, tags, content };
    ev.id = eventId(ev);
    ev.sig = schnorr.sign(skb, ev.id, crypto.randomBytes(32)).toString('hex');
    return ev;
  }
  const okJson = () => JSON.stringify({ result_type: 'pay_invoice', error: null, result: { preimage: '' } });
  const errJson = (code, message) => JSON.stringify({ result_type: 'pay_invoice', error: { code, message }, result: null });

  function pendingMsat(wallet) { const t = nowS(); let n = 0; for (const m of meta.values()) if (m.wallet === wallet && !m.expired && m.until > t) n += m.amount_msat; return n; }
  const pass = (why) => { counts.not_answered++; passed[why] = (passed[why] || 0) + 1; return { kind: 'pass' }; };

  /// THE CHECKS, in their order (round 6, section 3). → { kind: 'pass' } today's path · { kind: 'error', reply } an
  /// honest NIP-47 error at once · { kind: 'again', reply } the same invoice asked again: a new "paid" for this request,
  /// nothing more kept · { kind: 'answer', reply, mark, meta } "paid", to be kept by nwc.js with the mark.
  async function decideOne(e, c) {
    const p = tagValue(e, 'p') || '';
    const w = held.get(c.wallet);
    if (!OFFERED || !fresh(w) || !w.conns.has(p)) return pass('not_held');                                     // 1
    if (!hasPush(c.wallet)) return pass('no_push');                                                              // 1b
    const skb = w.conns.get(p);
    const nip04Shape = String(e.content || '').includes('?iv=');
    const encTag = tagValue(e, 'encryption');
    if (encTag && !((encTag === 'nip44_v2' && !nip04Shape) || (encTag === 'nip04' && nip04Shape))) return pass('encryption_tag');
    let body = null;                                                                                             // 2
    try {
      let plain;
      if (nip04Shape) { const x = nip44.sharedX(skb, e.pubkey); plain = nip04.decrypt(x, e.content); x.fill(0); }
      else { const conv = nip44.conversationKey(skb, e.pubkey); plain = nip44.decrypt(conv, e.content); conv.fill(0); }
      body = JSON.parse(plain);
    } catch (_) { return pass('unreadable'); }
    if (!body || body.method !== 'pay_invoice') return pass('method');                                           // 3
    const invoice = String((body.params && body.params.invoice) || '').trim();
    if (!invoice || (invoice !== invoice.toLowerCase() && invoice !== invoice.toUpperCase())) return pass('invoice');
    let dec = null;                                                                                              // 4
    try { dec = await decode(invoice.toLowerCase()); } catch (_) { return pass('decode'); }
    const payee = String((dec && dec.destination) || '').toLowerCase();
    const hash = String((dec && dec.payment_hash) || '').toLowerCase();
    const amountMsat = Number((dec && dec.num_msat) || 0) || Number((dec && dec.num_satoshis) || 0) * 1000;
    const stamp = Number(dec && dec.timestamp), life = Number((dec && dec.expiry) || 3600);
    if (!isHex(payee, 66) || !isHex(hash, 64) || !Number.isSafeInteger(amountMsat) || amountMsat <= 0 || !Number.isInteger(stamp) || !(life > 0)) return pass('invoice');
    const t = nowS();
    let until = Math.min(stamp + life, e.created_at + ttlCeilingS);
    const expTag = Number(tagValue(e, 'expiration'));
    if (Number.isInteger(expTag) && expTag > 0) until = Math.min(until, expTag);
    if (stamp + life - t < INSTANT_MIN_LIFE_S || until - t < INSTANT_MIN_LIFE_S) return pass('short_life');     // 5
    // the wallet or the connection may have changed while LND was asked
    const w2 = held.get(c.wallet);
    if (w2 !== w || !w.conns.has(p)) return pass('not_held');
    for (const m of meta.values()) {                                                                             // 6
      if (m.payment_hash !== hash || m.wallet !== c.wallet) continue;
      if (m.service_pk === p && !m.taken && !m.expired && m.until > t) { counts.again++; return { kind: 'again', reply: reply(skb, e, nip04Shape, okJson()) }; }
      return pass('same_invoice');
    }
    const rc = recent.get(c.wallet);                                                                             // 7
    if (rc && rc.has(payee) && now() - rc.get(payee) < REPEAT_MS) return pass('repeat');
    if (store.marked().filter((r) => r.service_pk === p).length >= MAX_HELD_PER_CONN) return pass('held_full'); // 8
    const sats = Math.ceil(amountMsat / 1000);
    const refuse = (code, message) => { counts.refused++; return { kind: 'error', reply: reply(skb, e, nip04Shape, errJson(code, message)) }; };
    if (sats > w.limits.per_payment_sats) return refuse('QUOTA_EXCEEDED', `${sats} sats is over this wallet's NWC limit of ${w.limits.per_payment_sats} sats per payment`);   // 9
    const pending = pendingMsat(c.wallet);
    const today = Math.ceil((w.limits.paid_24h_msat + w.paid_extra_msat + pending) / 1000);
    if (today + sats > w.limits.per_day_sats) return refuse('QUOTA_EXCEEDED', `${sats} sats would take today's NWC total past ${w.limits.per_day_sats} sats`);              // 10
    const cap = feeCapMsat(amountMsat);
    let room = 0;                                                                                                // 11
    try { room = Number(await walletRoomMsat(c.wallet)); } catch (_) { return pass('channels'); }
    if (!Number.isFinite(room)) return pass('channels');
    if (room - pending < amountMsat + cap) return refuse('INSUFFICIENT_BALANCE', `this wallet's Lightning balance is too low for ${sats} sats`);                            // 12
    if (payee !== String(localPubkey() || '').toLowerCase()) {                                                   // 13
      let fee = null;
      try { fee = await routeFeeMsat({ payee, amount_sat: Math.max(1, Math.floor(amountMsat / 1000)), route_hints: Array.isArray(dec.route_hints) ? dec.route_hints : [], fee_limit_sat: Math.ceil(cap / 1000) }); } catch (_) { return pass('route'); }
      if (fee === null || !Number.isFinite(Number(fee)) || Number(fee) > cap) return pass('route');
    }
    if (held.get(c.wallet) !== w || !w.conns.has(p)) return pass('not_held');
    const ev = reply(skb, e, nip04Shape, okJson());
    return { kind: 'answer', reply: ev, mark: { reply_id: ev.id, at: nowS(), until }, meta: { wallet: c.wallet, service_pk: p, payment_hash: hash, payee, amount_msat: amountMsat, until, taken: false, expired: false } };
  }
  /// One decision at a time for a wallet: the sums a check reads are the sums the check before it left.
  function decide(e, c) {
    const wallet = c.wallet;
    const prev = chains.get(wallet) || Promise.resolve();
    const run = prev.then(() => decideOne(e, c)).catch(() => pass('error'));
    const tail = run.then(() => { if (chains.get(wallet) === tail) chains.delete(wallet); });
    chains.set(wallet, tail);
    return run;
  }
  /// nwc.js has kept the request with its mark and the reply: the zap is answered.
  function answered(requestId, m) {
    meta.set(requestId, m);
    let rc = recent.get(m.wallet); if (!rc) { rc = new Map(); recent.set(m.wallet, rc); }
    rc.set(m.payee, now());
    counts.answered++;
    startCycle(m.wallet);
  }
  /// The wallet's own reply came for a request this provider had answered (LiJ took today's path after all).
  function onWalletReply(requestId) { if (meta.delete(requestId)) counts.wallet_answered++; }

  // ── the notifications: one cycle per wallet (A11) ──
  function ttlOf(wallet) { const t = nowS(); const u = waitingOf(wallet).map((r) => r.instant.until); return Math.max(60, (u.length ? Math.min(...u) : t + 60) - t); }
  function sendPush(wallet, r, again) {
    if (!waitingOf(wallet).length) return;
    Promise.resolve(push(wallet, { r }, ttlOf(wallet))).then((res) => {
      if (res === true || (res && res.sent === true)) { counts.pushes++; return; }
      if (again) { const c = cycles.get(wallet); if (c) c.timers.push(setTimer(() => sendPush(wallet, r, false), PUSH_AGAIN_MS)); }
    }).catch(() => {});
  }
  function endCycle(wallet) { const c = cycles.get(wallet); if (!c) return; for (const t of c.timers) { try { clearTimer(t); } catch (_) {} } cycles.delete(wallet); }
  function startCycle(wallet, t0) {
    if (cycles.has(wallet)) return;
    const c = { t0: t0 || now(), timers: [] };
    cycles.set(wallet, c);
    const at = (ms, fn) => { const left = c.t0 + ms - now(); if (left > 0) c.timers.push(setTimer(fn, left)); return left > 0; };
    if (!t0) sendPush(wallet, 0, true);
    at(REMIND_1_MS, () => { if (!waitingOf(wallet).length) { endCycle(wallet); return; } sendPush(wallet, 1, false); });
    const last = at(REMIND_2_MS, () => { if (waitingOf(wallet).length) sendPush(wallet, 2, false); cycles.delete(wallet); });
    if (!last) cycles.delete(wallet);
  }

  /// nwc.js hands over its store, once. Zaps answered before a restart are reminded of again from their own times.
  function bind(s) {
    store = s;
    if (!OFFERED) return;
    const t = nowS(); const first = new Map();
    for (const r of store.marked()) { if (stateOf(r, t) !== 'waiting') continue; const a = first.get(r.wallet); if (a === undefined || r.instant.at < a) first.set(r.wallet, r.instant.at); }
    for (const [wallet, at] of first) startCycle(wallet, at * 1000);
  }
  /// A connection ends (unregistered, expired): its key goes, and its answered zaps go with nwc.js's records.
  function dropConn(servicePk) {
    if (store) counts.abandoned += store.marked().filter((r) => r.service_pk === servicePk).length;
    for (const [id, m] of meta) if (m.service_pk === servicePk) meta.delete(id);
    for (const [wallet, w] of held) {
      const b = w.conns.get(servicePk); if (!b) continue;
      b.fill(0); w.conns.delete(servicePk);
      log(`[NWC] answers at once: the key of ${short(servicePk)} dropped (its connection ended)`);
      if (!w.conns.size) held.delete(wallet);
    }
  }
  /// With nwc.js's own sweep: keys past their 7 days go; what an expired or never-reported zap set aside is released.
  function sweepTick() {
    const t = nowS();
    for (const [wallet, w] of held) if (!fresh(w)) dropWallet(wallet, '7 days without a new message from its wallet');
    for (const [id, m] of meta) {
      if (!m.expired && m.until <= t) { m.expired = true; if (!m.taken) counts.expired++; }
      if (m.until + 3600 <= t) meta.delete(id);
    }
    for (const [wallet, rc] of recent) { for (const [payee, ms] of rc) if (now() - ms > REPEAT_MS) rc.delete(payee); if (!rc.size) recent.delete(wallet); }
    for (const wallet of Array.from(cycles.keys())) if (!waitingOf(wallet).length) endCycle(wallet);
  }
  function stop() {
    for (const w of held.values()) zero(w);
    held.clear(); meta.clear(); recent.clear();
    for (const wallet of Array.from(cycles.keys())) endCycle(wallet);
    if (memSk) { memSk.fill(0); }
  }

  const startLine = () => 'answers at once: ' + (OFFERED ? 'on' : 'off (' + WHY_NOT + ')');
  /// For the Console alone — numbers and the reason; never on /health.
  function summary() {
    let conns = 0; for (const w of held.values()) conns += w.conns.size;
    const t = nowS(); let waiting = 0;
    if (store) for (const r of store.marked()) if (stateOf(r, t) === 'waiting') waiting++;
    return Object.assign({ offered: OFFERED, why_not: WHY_NOT, since, wallets_held: held.size, connections_held: conns, waiting }, counts);
  }

  return {
    offered: () => OFFERED, whyNot: () => WHY_NOT, startLine, summary,
    rpc: { key: rpcKey, set: rpcSet, list: rpcList, done: rpcDone },
    holds, decide, answered, onWalletReply, bind, dropConn, sweepTick, stop,
    _held: held, _meta: meta, _passed: passed, _cycles: cycles, _memPk: () => memPk,
  };
}

module.exports = { createNwcInstant, boxCheck, feeCapMsat, INSTANT_MIN_LIFE_S, INSTANT_FRESH_S, MAX_HELD_PER_CONN, REPEAT_MS, REMIND_1_MS, REMIND_2_MS, PUSH_AGAIN_MS };
