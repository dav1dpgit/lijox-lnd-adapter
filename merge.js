'use strict';
// merge.js — 0.159.0 (S78 Thu 2026-12-24 — the operator's words: 12-20 "a wallet user option to collapse multiple
// channels with a Provider into a single channel"; 12-23 "Why not merge into A?  Saves a new channel step."; 12-24
// "Agreed to build into an existing channel and at the same time build into a new channel now, too. … should
// default to on."): SEVERAL CHANNELS WITH THIS PROVIDER, MADE INTO ONE.
// The design and every ruling: docs/design/channels/merge-channels-r1.md … r4.md in the wallet repo. In one paragraph:
// a wallet with two or more channels here asks for the plan. It makes a payment hash H whose preimage only it holds,
// and asks this box to start. This box makes a HOLD invoice of its own LND on H for M — everything the wallet can
// send out of the channels that are to close. The wallet pays it, one shard out of each of those channels. When LND
// holds all of M, this box pays the wallet M − F on the SAME hash through ONE channel: the channel that stays (way
// "existing"), or a channel it opens for it (way "new"). The wallet can take that payment only by giving the preimage,
// and the preimage is the only thing that can settle the hold invoice. Taken: the hold invoice is settled and the
// wallet closes the other channels in agreement. Not taken: the hold invoice is cancelled and the shards go back.
//
// What this module never does: it never cancels the hold invoice while its own payment to the wallet may still be on
// its way (a payment LND still owns is waited for, never guessed at); it never pays more than LND holds under H, less
// the fee; it never pays through a channel that is to close — the delivery is asked for ONE channel and refuses rather
// than pick another; it never pays when a shard arrived through a channel that is not one of those to close; it never
// pays with less lock time left on the wallet's shards than its own payment uses plus the margin; it never lets one
// wallet read another's record. It closes no channel: the wallet does that. Off (MERGE_ENABLED=false) stops new merges
// only — everything open runs to its end.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const isHex = (s, n) => typeof s === 'string' && s.length === n && /^[0-9a-f]+$/i.test(s);
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const OPEN_STATES = ['quoted', 'paying', 'settling'];
const END_STATES = ['done', 'not_paid', 'expired', 'cancelled', 'lost'];
const KEY_RPCS = ['/lnrpc.Lightning/ListPayments'];
const OUT_DELTA = 80;   // the delivery's own lock: deliverToWallet sends with tip + max(80, the delta asked)

function createMergeRail(deps) {
  const {
    dataDir, env = process.env, log = console.log, now = () => Date.now(), timers = { set: setTimeout, clear: clearTimeout },
    lndGet, lndPost,                 // LND REST — an LND error reply comes back as data (lij-adapter.js lndRequest)
    proofCheck = null,               // (fields, action, clientPk, recordId) → {ok} | {ok:false, code, status}
    carry = (req, fields) => fields, // the mark of the Lightning connection a request came inside, put on fields read from a query string
    webSeen = () => {},              // (body, clientPk, method) — counted when a request with a form inside the connection came as a web request
    plRecord = () => {}, leaseTouch = () => {}, localPubkey = () => '',
    deliver,                         // deliverToWallet — the ONE delivery every rail shares; always called with `only`
    roomMsat,                        // (LND's channel object) → what this box can pay through it (channelRoomMsat)
    blocked = () => false,           // (channel point) → a channel this box is abandoning
    openFeeMsat = () => 0n,          // (amount msat, wallet) → the ONE channel-opening fee (channelOpenFeeMsat)
    sizeForMsat = (m) => Math.ceil(Number(m) / 1000),   // (msat) → the size a channel needs to carry it (computeChannelSizeSats)
    maxChannelSats = () => 2000000,  // this provider's largest channel
    canOpen = async () => ({ ok: true }),   // (wallet, size sats) → may a channel of this size be opened now
    feeRateSatVb = async () => null, // LND's 6-block estimate
    pendingWithPeer = async () => ({ opening_by_provider: 0, opening_by_wallet: 0, closing: 0 }),   // (wallet) → LND's pending channels with it, counted by kind; throws when LND's list cannot be read
    peerConnected = async () => true,
    hashInUse = () => false,         // a payment hash another rail of this box already holds
  } = deps;

  // ── settings (r3 §2, r4 §1; 12-24: on unless the provider writes false) ──
  const S = {
    enabled: String(env.MERGE_ENABLED === undefined ? 'true' : env.MERGE_ENABLED).trim().toLowerCase() !== 'false',
    new_channel: String(env.MERGE_NEW_CHANNEL === undefined ? 'true' : env.MERGE_NEW_CHANNEL).trim().toLowerCase() !== 'false',
    fee_sats: int(env.MERGE_FEE_SATS, 0),                             // zero unless set; may be negative; the whole fee never goes under zero
    close_vbytes: Math.max(100, int(env.MERGE_CLOSE_VBYTES, 200)),    // the size this box counts for one close in agreement
    least_sats: Math.max(1, int(env.MERGE_LEAST_SATS, 1000)),         // the least a merge delivers
    max_open: Math.max(1, int(env.MERGE_MAX_OPEN, 10)),
    max_open_wallet: 1,                                               // one merge for one wallet at a time
    lock_blocks: Math.max(170, int(env.MERGE_LOCK_BLOCKS, 240)),      // the lock time asked of the wallet's shards (the hold invoice's final CLTV delta)
    margin_blocks: Math.max(40, int(env.MERGE_MARGIN_BLOCKS, 80)),    // kept between the last block of this box's payment and the block the shards end at
    hold_life_s: 180,         // the hold invoice's own life: the time the wallet has to send its shards
    start_window_s: 45,       // while nothing has been sent: how long the payment to the wallet is tried before the shards go back
    keep_ended_ms: 30 * 24 * 3600 * 1000,
  };
  let keyMissing = null;      // null = not probed yet; [] = the key may list payments; else the calls it may not do
  const ready = () => Array.isArray(keyMissing) && keyMissing.length === 0;

  // ── records: DATA_DIR/merge/<H>.json ──
  const DIR = path.join(dataDir, 'merge');
  try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) {}
  const recs = new Map();   // H → record
  const mem = new Map();    // H → { busy, looking, next_at, none } — never written to disk
  const m = (h) => { let x = mem.get(h); if (!x) { x = { busy: false, looking: false, next_at: 0, none: 0 }; mem.set(h, x); } return x; };
  const short = (h) => String(h || '').slice(0, 12);
  const persist = (r) => { try { const tmp = path.join(DIR, r.hash + '.json.tmp'); fs.writeFileSync(tmp, JSON.stringify(r)); fs.renameSync(tmp, path.join(DIR, r.hash + '.json')); } catch (e) { log(`[MERGE] ${short(r.hash)}: the record could not be written (${e.message})`); } };
  try {
    for (const f of fs.readdirSync(DIR)) {
      if (!/^[0-9a-f]{64}\.json$/.test(f)) continue;
      try { const r = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); if (r && r.hash === f.slice(0, 64) && typeof r.state === 'string') recs.set(r.hash, r); } catch (e) {}
    }
  } catch (e) {}
  const open = () => Array.from(recs.values()).filter((r) => OPEN_STATES.includes(r.state));
  const b64 = (hexs) => Buffer.from(hexs, 'hex').toString('base64');
  const msgOf = (r) => r ? String(r.message || (r.error && r.error.message) || '') : '';
  const isPermErr = (r) => /permission denied|macaroon|unauthorized/i.test(msgOf(r));
  const big = (v) => { try { return BigInt(String(v == null ? '0' : v)); } catch (e) { return 0n; } };
  const ceilSatMsat = (msat) => ((msat + 999n) / 1000n) * 1000n;

  // ── LND ──
  async function tipHeight() { const g = await lndGet('/v1/getinfo'); const h = Number(g && g.block_height); if (!(h > 0)) throw new Error(msgOf(g) || 'no block height from LND'); return h; }
  // every channel this box has with the wallet, as LND lists them now
  async function chans(client) {
    const c = await lndGet('/v1/channels');
    if (!c || !Array.isArray(c.channels)) throw new Error(msgOf(c) || 'the channel list could not be read');
    return c.channels.filter((x) => String(x.remote_pubkey || '').toLowerCase() === client).map((x) => ({
      channel_point: String(x.channel_point || ''),
      ids: [String(x.chan_id || '')].concat(Array.isArray(x.alias_scids) ? x.alias_scids.map(String) : []).filter((s) => s && s !== '0'),
      size_sats: Number(x.capacity || 0), wallet_msat: big(x.remote_balance) * 1000n, room_msat: big(roomMsat(x)),
      by_provider: x.initiator !== false, active: !!x.active, in_flight: Array.isArray(x.pending_htlcs) ? x.pending_htlcs.length : 0,
      blocked: !!blocked(String(x.channel_point || '')),
    }));
  }
  async function mintHold({ hashHex, valueMsat }) {
    const r = await lndPost('/v2/invoices/hodl', { hash: b64(hashHex), value_msat: String(valueMsat), memo: 'Lightning in a Jar · merge', expiry: String(S.hold_life_s), cltv_expiry: String(S.lock_blocks), private: true });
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
  const preOf = (p) => { if (Buffer.isBuffer(p)) return p.length === 32 ? p.toString('hex') : ''; const s = String(p || ''); if (/^[0-9a-f]{64}$/i.test(s)) return s.toLowerCase(); try { const b = Buffer.from(s, 'base64'); return b.length === 32 ? b.toString('hex') : ''; } catch (e) { return ''; } };
  const opens = (pre, hash) => isHex(pre, 64) && !/^0+$/.test(pre) && sha256Hex(Buffer.from(pre, 'hex')) === hash;

  // ── the plan (r4 §3, §4): which channel can stay, what moves, what it costs — worked out from LND as it is now ──
  // canSend: { channel point → msat } — the wallet's own figures of what it can send out of each channel.
  function readSend(canSend, list) {
    const out = new Map();
    if (!canSend || typeof canSend !== 'object' || Array.isArray(canSend)) return { error: 'can_send required: what the wallet can send out of each channel' };
    const keys = Object.keys(canSend);
    if (keys.length > 64) return { error: 'can_send names too many channels' };
    for (const k of keys) {
      const c = list.find((x) => x.channel_point === k);
      if (!c) return { error: 'can_send names a channel this provider does not have with this wallet' };
      const v = String(canSend[k]);
      if (!/^[0-9]{1,18}$/.test(v)) return { error: 'can_send: each amount is a whole number of msat' };
      if (big(v) > c.wallet_msat) return { error: 'can_send: more than the wallet has in that channel' };
      out.set(k, big(v));
    }
    return { send: out };
  }
  // LND's pending channels with a wallet, by kind: { opening_by_provider, opening_by_wallet, closing }. null = the
  // list could not be read. 0.160.0: only a channel THIS BOX is opening keeps a merge waiting. An opening the wallet
  // started is the wallet's to judge (it refuses by itself when it holds one) — LND keeps such a record for about two
  // weeks after a wallet gave the opening up. A closing channel is out of Lightning already.
  async function pendingOf(client) {
    let v; try { v = await pendingWithPeer(client); } catch (e) { return null; }
    if (!v || typeof v !== 'object') return null;
    const n = (x) => { const k = Number(x); return k > 0 ? Math.floor(k) : 0; };
    return { opening_by_provider: n(v.opening_by_provider), opening_by_wallet: n(v.opening_by_wallet), closing: n(v.closing) };
  }
  // one journal line for every plan that gives no merge: who asked, the reason, and what LND lists as pending with that wallet
  function planNote(what, client, p) {
    const why = p.refusal ? 'REFUSED — ' + p.refusal : 'no way fits — ' + p.ways.map((w) => (w.way === 'new' ? 'a new channel' : 'into ' + short(w.stay)) + ': ' + (w.why_not || 'fits')).join('; ');
    const pd = p.pending ? `${p.pending.opening_by_provider} this box is opening, ${p.pending.opening_by_wallet} the wallet is opening, ${p.pending.closing} closing` : 'NOT READABLE';
    log(`[MERGE] ${what} for ${String(client).slice(0, 16)}…: ${why} · ${p.list.length} channel(s) listed · pending with this wallet: ${pd}`);
  }
  async function plan(client, canSend) {
    const list = await chans(client);
    const rs = readSend(canSend, list);
    if (rs.error) return { bad: rs.error };
    const send = (c) => rs.send.get(c.channel_point) || 0n;
    let rate = null; try { rate = Number(await feeRateSatVb()); } catch (e) { rate = null; }
    const pend = await pendingOf(client);
    let conn = false; try { conn = !!(await peerConnected(client)); } catch (e) { conn = false; }
    let refusal = null;
    if (list.length < 2) refusal = 'two or more channels with this provider are needed';
    else if (!pend) refusal = 'this provider cannot read its pending channels right now';
    else if (pend.opening_by_provider > 0) refusal = 'this provider is opening a channel to this wallet';
    else if (list.some((c) => c.blocked)) refusal = 'this provider is giving up a channel with this wallet';
    else if (list.some((c) => c.in_flight > 0)) refusal = 'a payment is still on its way';
    else if (!conn || list.some((c) => !c.active)) refusal = 'a channel is not ready';
    else if (!(rate > 0)) refusal = 'this provider cannot read a fee rate right now';
    const closeFeeSats = rate > 0 ? Math.ceil(rate * S.close_vbytes) : 0;
    const mergeMsat = BigInt(S.fee_sats) * 1000n;
    const wayFor = async (stay) => {
      const close = stay ? list.filter((c) => c.channel_point !== stay.channel_point) : list.slice();
      const M = close.reduce((s, c) => s + send(c), 0n);
      const closesMsat = BigInt(close.filter((c) => c.by_provider).length * closeFeeSats) * 1000n;
      let openMsat = 0n;
      if (!stay) { try { openMsat = ceilSatMsat(big(openFeeMsat(M, client))); } catch (e) { openMsat = 0n; } }
      let total = closesMsat + mergeMsat + openMsat;
      if (total < 0n) total = 0n;                       // the whole fee never goes under zero
      const deliverMsat = M - total;
      const w = { way: stay ? 'existing' : 'new', stay: stay ? stay.channel_point : null, close: close.map((c) => c.channel_point), amount_msat: M.toString(),
        fee: { open_msat: openMsat.toString(), closes_msat: closesMsat.toString(), merge_msat: mergeMsat.toString(), total_msat: total.toString() },
        deliver_msat: (deliverMsat > 0n ? deliverMsat : 0n).toString(), size_sats: stay ? stay.size_sats : 0, fits: false, why_not: null };
      if (M <= 0n) { w.why_not = 'nothing to move'; return w; }
      if (deliverMsat < BigInt(S.least_sats) * 1000n) { w.why_not = 'under the least amount'; return w; }
      if (stay) {
        if (stay.room_msat < deliverMsat) { w.why_not = 'no room'; return w; }
        w.fits = true; return w;
      }
      if (!S.new_channel) { w.why_not = 'not offered'; return w; }
      const max = Number(maxChannelSats()) || 0;
      let need = 0; try { need = Number(sizeForMsat(deliverMsat.toString())) || 0; } catch (e) { need = 0; }
      if (!(need > 0) || need > max) { w.why_not = 'too large for one channel here'; w.size_sats = max; return w; }
      w.size_sats = Math.min(Math.max(list.reduce((s, c) => s + c.size_sats, 0), need), max);   // the old sizes added together, at most this provider's largest
      if (!refusal) {
        let can = { ok: false, reason: 'this provider cannot open a channel right now' };
        try { can = await canOpen(client, w.size_sats); } catch (e) {}
        if (!can || !can.ok) { w.why_not = String((can && can.reason) || 'this provider cannot open a channel right now'); return w; }
      }
      w.fits = true; return w;
    };
    const ways = [];
    for (const c of list) ways.push(await wayFor(c));
    ways.push(await wayFor(null));
    // the way this provider takes: of the channels that have room, the largest by size (the same size: more room); a new channel when none has
    const size = (cp) => { const c = list.find((x) => x.channel_point === cp); return c ? c.size_sats : 0; };
    const room = (cp) => { const c = list.find((x) => x.channel_point === cp); return c ? c.room_msat : 0n; };
    const fitting = ways.filter((w) => w.way === 'existing' && w.fits).sort((a, b) => (size(b.stay) - size(a.stay)) || (room(b.stay) > room(a.stay) ? 1 : (room(b.stay) < room(a.stay) ? -1 : 0)));
    const pick = refusal ? null : (fitting[0] || ways.find((w) => w.way === 'new' && w.fits) || null);
    return { list, ways, pick, refusal, pending: pend, close_fee_sats: closeFeeSats, fee_rate_sat_vb: rate > 0 ? rate : null };
  }
  const pubChan = (c) => ({ channel_point: c.channel_point, size_sats: c.size_sats, wallet_msat: c.wallet_msat.toString(), room_msat: c.room_msat.toString(), opened_by: c.by_provider ? 'provider' : 'wallet', active: c.active, in_flight: c.in_flight });

  // ── the ends ──
  function end(r, state, reason) { r.state = state; r.ended_at = now(); r.end_reason = reason; persist(r); mem.delete(r.hash); }
  // Called ONLY when nothing of this box's payment to the wallet can still succeed: LND said it failed for good, or it
  // was never started, or nothing was ever sent.
  async function giveBack(r, state, reason) {
    await cancelHold(r.hash);
    end(r, state, reason);
    log(`[MERGE] ${short(r.hash)}: ${state === 'not_paid' ? 'NOT MERGED' : state} — ${reason}; the hold invoice is cancelled and the wallet's shards go back`);
  }
  async function collect(r, preimageHex, how) {
    if (!opens(preimageHex, r.hash)) { log(`[MERGE] ${short(r.hash)}: a preimage that does not open the hash (${how}) — not settling`); return false; }
    r.preimage = preimageHex; r.state = 'settling'; r.paid_at = r.paid_at || now(); persist(r);   // the preimage is on disk before the settle is tried
    try { await settleHold(preimageHex); }
    catch (e) {
      // the wallet HAS its payment. A hold invoice LND has cancelled meanwhile cannot be collected any more.
      let st = null; try { st = (await lookup(r.hash)).state; } catch (e2) {}
      if (st === 'CANCELED') { end(r, 'lost', 'the wallet was paid, and the hold invoice had been cancelled before it could be settled: ' + String(e.message || e).slice(0, 120)); log(`[MERGE] ${short(r.hash)}: LOST — the wallet was paid ${r.deliver_msat} msat and its shards were no longer held (${r.end_reason}). Read this record.`); return false; }
      if (st !== 'SETTLED') { r.settle_error = String(e.message || e).slice(0, 160); r.settle_tries = (r.settle_tries || 0) + 1; persist(r); log(`[MERGE] ${short(r.hash)}: the wallet is paid, the settle failed (${r.settle_error}) — tried again every 15 s (try ${r.settle_tries})`); return false; }
    }
    delete r.settle_error;
    end(r, 'done', 'the wallet took its payment through the one channel; its shards are collected');
    const openPart = Number(big(r.fee.open_msat)), rest = Math.max(0, Number(big(r.fee_msat)) - openPart);
    try { if (openPart > 0) plRecord('open_fee', { msat: openPart, moved_msat: Number(r.deliver_msat), wallet: r.client_pubkey, hash: r.hash, merge: true }); } catch (e) {}
    try { plRecord('merge_fee', { msat: rest, moved_msat: Number(r.deliver_msat), closes_msat: Number(big(r.fee.closes_msat)), merge_msat: Number(big(r.fee.merge_msat)), wallet: r.client_pubkey, hash: r.hash, way: r.way }); } catch (e) {}
    try { leaseTouch(r.client_pubkey, 'merge'); } catch (e) {}
    log(`[MERGE] ${short(r.hash)}: MERGED (${how}) — ${r.amount_msat} msat out of ${r.close.length} channel(s), ${r.deliver_msat} msat into ${r.way === 'new' ? 'a new channel of ' + r.size_sats + ' sats' : r.stay}, fee ${r.fee_msat} msat; the hold invoice is settled. The wallet closes ${r.close.length} channel(s).`);
    return true;
  }

  // ── the payment to the wallet (r4 §6, steps 8 to 10) ──
  async function pay(r, inv) {
    const x = m(r.hash);
    if (r.state !== 'quoted' || x.busy) return;
    x.busy = true;
    try {
      // what LND holds under H, counted from the held shards themselves, and the block the first of them ends at
      const shards = (Array.isArray(inv.htlcs) ? inv.htlcs : []).filter((h) => h && h.state === 'ACCEPTED' && Number(h.expiry_height) > 0);
      const held = shards.reduce((s, h) => s + big(h.amt_msat), 0n), value = big(inv.value_msat);
      const ends = shards.map((h) => Number(h.expiry_height));
      if (value !== big(r.amount_msat) || held < value || !ends.length) { await giveBack(r, 'not_paid', 'what LND holds for this merge is not what was agreed'); return; }
      // every shard came out of a channel that is to close — never through the channel that stays, never through one not named
      const closing = new Set(); for (const c of r.close) for (const id of c.ids) closing.add(String(id));
      if (shards.some((h) => !closing.has(String(h.chan_id || '')))) { await giveBack(r, 'not_paid', 'a shard arrived through a channel that is not one of those to close'); return; }
      let tip; try { tip = await tipHeight(); } catch (e) { await giveBack(r, 'not_paid', 'this provider could not read the block height'); return; }
      const left = Math.min(...ends) - tip - S.margin_blocks;
      if (left < OUT_DELTA + 3) { await giveBack(r, 'not_paid', 'the lock time on the shards is too short to pay the wallet safely'); return; }
      if (big(r.deliver_msat) + big(r.fee_msat) > held) { await giveBack(r, 'not_paid', 'what LND holds does not cover the payment and the fee'); return; }
      r.state = 'paying'; r.pay_started_at = now(); r.shards = ends.length; r.shards_end_block = Math.min(...ends); r.out = 'none'; r.sends = 0; persist(r);   // on disk BEFORE the send
      log(`[MERGE] ${short(r.hash)}: ${ends.length} shard(s) held (${held} msat, ending at block ${r.shards_end_block}) — paying ${r.deliver_msat} msat to the wallet through ${r.way === 'new' ? 'a new channel of ' + r.size_sats + ' sats' : 'the channel that stays, ' + r.stay}`);
      await send(r);
    } finally { x.busy = false; if (!x.next_at || x.next_at < now() + 3000) x.next_at = now() + 3000; }
  }
  // ONE call of the delivery. `out` on the record says what may be out there: 'none' = nothing was sent, 'maybe' = LND
  // may own a payment under H. It is 'maybe' on disk BEFORE the call, and goes back to 'none' only on the delivery's
  // own word that it sent nothing.
  async function send(r) {
    // way "new", asked again: a channel that is NOT one of those to close may have listed since (the one this merge
    // opened a moment ago) — it is used, never a second one opened beside it; one this box is still opening is waited for
    let only = r.way === 'new' ? { newChannelSats: r.size_sats } : { channelPoint: r.stay };
    if (r.way === 'new' && (r.sends || 0) > 0) {
      let list = null; try { list = await chans(r.client_pubkey); } catch (e) { return; }
      const closing = new Set(r.close.map((c) => c.channel_point));
      const fresh = list.filter((c) => !closing.has(c.channel_point) && !c.blocked && c.room_msat >= big(r.deliver_msat)).sort((a, b) => (a.room_msat > b.room_msat ? -1 : 1))[0];
      if (fresh) only = { channelPoint: fresh.channel_point };
      else { const pend = await pendingOf(r.client_pubkey); if (!pend || pend.opening_by_provider > 0) return; }   // 0.160.0: the one this box is opening (or a list that cannot be read) — never an opening the wallet started
    }
    r.sends = (r.sends || 0) + 1; r.out = 'maybe'; r.last_send_at = now(); persist(r);
    let o;
    try { o = await deliver({ client: r.client_pubkey, hashHex: r.hash, secretHex: r.secret, amountMsat: r.deliver_msat, feeMsat: '0', finalCltvDelta: OUT_DELTA, tag: 'MERGE', jitTag: 'merge', only }); }
    catch (e) { o = { kind: 'unknown', error: String((e && e.message) || e).slice(0, 160) }; }
    await outcome(r, o);
  }
  async function outcome(r, o) {
    const a = o && o.kind === 'attempt' ? o.attempt : null;
    if (a && a.status === 'SUCCEEDED') {
      const pre = preOf(a.preimage);
      if (opens(pre, r.hash)) { if (o.chan && o.chan.channel_point) r.paid_through = o.chan.channel_point; await collect(r, pre, 'at once'); return; }
    }
    if (a && a.status === 'FAILED') {   // LND's own word on the ONE attempt this box made
      r.out = 'none'; persist(r);
      await giveBack(r, 'not_paid', 'the payment to the wallet did not go through (' + String((a.failure && a.failure.code) || 'failed').toLowerCase().replace(/_/g, ' ') + ')');
      return;
    }
    if (o && o.kind === 'refuse') { r.out = 'none'; persist(r); await giveBack(r, 'not_paid', 'this provider could not pay through the one channel (' + String(o.reason || 'refused') + ')'); return; }
    if (o && o.kind === 'retry') {      // the delivery's own word: nothing was sent
      r.out = 'none'; r.pay_note = String(o.reason || 'not yet'); persist(r);
      if (now() - r.pay_started_at > S.start_window_s * 1000) await giveBack(r, 'not_paid', 'the payment to the wallet could not be started (' + r.pay_note + ')');
      return;
    }
    // anything else — a hard timeout, an attempt still in flight, a rejection by LND (its words are not parsed: one of
    // them says LND already owns a payment under this hash), an error out of the call: LND may own a payment under H.
    // The record stays paying; LND's own list decides.
    r.pay_note = a ? ('LND still owns the payment (' + String(a.status || 'no status') + ')') : String((o && (o.error || o.reason)) || 'no word from the delivery'); persist(r);
    log(`[MERGE] ${short(r.hash)}: no final word on the payment to the wallet yet (${r.pay_note}) — LND is asked every 5 s; the hold invoice is kept`);
  }
  async function probe(r) {
    const x = m(r.hash);
    if (r.state !== 'paying' || x.busy) return;
    x.busy = true;
    try {
      if (r.out === 'none') {   // nothing is out: the delivery is asked again inside the window; past it the shards go back
        if (now() - r.pay_started_at > S.start_window_s * 1000) { await giveBack(r, 'not_paid', 'the payment to the wallet could not be started (' + (r.pay_note || 'no channel to pay through in time') + ')'); return; }
        await send(r); return;
      }
      let p; try { p = await listed(r); } catch (e) { return; }   // LND could not be asked: wait
      if (p) {
        x.none = 0;
        if (p.status === 'SUCCEEDED') { const pre = preOf(p.payment_preimage); if (opens(pre, r.hash)) await collect(r, pre, 'found in LND\'s list'); return; }
        if (p.status === 'FAILED') { r.out = 'none'; persist(r); await giveBack(r, 'not_paid', 'the payment to the wallet failed (' + String(p.failure_reason || 'FAILED').replace(/^FAILURE_REASON_/, '').toLowerCase().replace(/_/g, ' ') + ')'); }
        return;
      }
      // LND knows no payment under this hash. A send that reached LND is in its list at once; one that never reached it
      // is not coming. Two reads at least 5 s apart, the first not before 90 s after the last send, then the shards go back.
      if (now() - (r.last_send_at || r.pay_started_at) < 90000) return;
      x.none += 1;
      if (x.none >= 2) await giveBack(r, 'not_paid', 'the payment to the wallet was never started (' + (r.pay_note || 'LND has none under this hash') + ')');
    } finally { x.busy = false; if (now() + 3000 > x.next_at) x.next_at = now() + (r.out === 'none' ? 3000 : 5000); }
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
    if (inv.state === 'CANCELED') { end(r, 'expired', 'the wallet did not send its shards in time'); log(`[MERGE] ${short(r.hash)}: the merge ended before the shards arrived`); return; }
    if (now() > r.hold_expires_at + 15000) { x.busy = true; try { await giveBack(r, 'expired', 'the wallet did not send its shards in time'); } finally { x.busy = false; } return; }
    x.next_at = now() + 1000;
  }

  // ── the loop: once a second while anything is open; one step per record at a time ──
  let loopTimer = null;
  async function step(r) {
    const x = m(r.hash);
    if (x.looking || x.busy || now() < x.next_at) return;
    x.looking = true;
    try {
      if (r.state === 'quoted') await watchQuoted(r);
      else if (r.state === 'paying') await probe(r);
      else if (r.state === 'settling') await settleAgain(r);
    } catch (e) { log(`[MERGE] ${short(r.hash)}: ${e.message}`); x.next_at = now() + 5000; }
    finally { x.looking = false; }
  }
  async function tick() {
    await Promise.all(open().map((r) => step(r)));
    prune();
  }
  function prune() {
    const t = now() - S.keep_ended_ms;
    for (const [h, r] of recs) if (END_STATES.includes(r.state) && r.state !== 'lost' && r.ended_at && r.ended_at < t) { recs.delete(h); mem.delete(h); try { fs.unlinkSync(path.join(DIR, h + '.json')); } catch (e) {} }
  }
  function startLoop() { if (loopTimer) return; const loop = () => { loopTimer = null; tick().catch(() => {}); if (open().length) loopTimer = timers.set(loop, 1000); }; loopTimer = timers.set(loop, 1000); }

  // ── boot: the key's one call tried without moving anything; every open record looked at again ──
  async function probeKey() {
    let a; try { a = await lndGet('/v1/payments?max_payments=1'); } catch (e) { a = { message: String(e.message || e) }; }
    keyMissing = isPermErr(a) ? KEY_RPCS.slice() : [];
    return keyMissing;
  }
  async function boot() {
    prune();
    const o = open();
    if (!S.enabled && !o.length) { log('[MERGE] off — MERGE_ENABLED=false (no channels are merged here)'); return; }
    await probeKey();
    // a record that was paying when this box stopped: LND may own a payment under its hash — it is asked, never sent again blind
    for (const r of o) if (r.state === 'paying' && r.out !== 'none') { r.out = 'maybe'; r.last_send_at = r.last_send_at || r.pay_started_at || now(); }
    if (keyMissing.length) log(`[MERGE] this box's LND key may not call ${keyMissing.join(', ')} — no new merges until the key is baked with it (MACAROON.md)`);
    log(`[MERGE] ${S.enabled ? (ready() ? 'offered' : 'NOT offered (the key)') : 'new merges OFF (open ones run to their end)'} — into a channel the wallet has: yes; into a new channel: ${S.new_channel ? 'yes' : 'no'}; merge fee ${S.fee_sats} sats; a close counted as ${S.close_vbytes} vB; lock ${S.lock_blocks} blocks, margin ${S.margin_blocks}; ${o.length} open${o.length ? ': ' + o.map((r) => short(r.hash) + ' ' + r.state).join(', ') : ''}`);
    if (o.length) startLoop();
  }

  // ── the record as its own wallet (and the Console) may read it ──
  function publicRec(r) {
    return { payment_hash: r.hash, state: r.state, way: r.way, stay: r.stay, close: r.close.map((c) => c.channel_point), size_sats: r.size_sats, amount_msat: r.amount_msat, fee: r.fee, fee_msat: r.fee_msat, deliver_msat: r.deliver_msat,
      quoted_at: r.quoted_at, hold_expires_at: r.hold_expires_at, paid_at: r.paid_at || null, paid_through: r.paid_through || null, ended_at: r.ended_at || null, end_reason: r.end_reason || null };
  }
  function refusal() {
    if (!S.enabled) return { error: 'this provider does not merge channels', code: 503 };
    if (!ready()) return { error: 'this provider cannot merge channels right now', code: 503 };
    return null;
  }
  function planAnswer(p) {
    return { ok: true, v: 1, provider: localPubkey(), channels: p.list.map(pubChan), ways: p.ways, pick: p.pick, refusal: p.refusal, pending: p.pending,
      merge_fee_sats: S.fee_sats, close_fee_sats: p.close_fee_sats, fee_rate_sat_vb: p.fee_rate_sat_vb, least_sats: S.least_sats, lock_blocks: S.lock_blocks, hold_life_s: S.hold_life_s,
      into_existing: true, new_channel: S.new_channel, max_channel_sats: Number(maxChannelSats()) || 0 };
  }

  // ── the routes (each signed by the wallet's node key, or made inside its Lightning connection) ──
  const proofOf = (fields, clientPk, recordId) => (typeof proofCheck === 'function') ? proofCheck(fields, 'merge', clientPk, recordId) : { ok: true };
  async function handle(req, res, pathname, method, ip, readBody, jsonResponse) {
    if (!pathname.startsWith('/v1/merge/')) return false;
    const j = (data, status = 200) => { jsonResponse(res, data, status); return true; };
    const sub = pathname.slice('/v1/merge/'.length).split('?')[0];
    if (method === 'GET' && sub === 'status') {
      const q = new URL(req.url || '', 'http://lsp.local').searchParams;
      const client = String(q.get('client_pubkey') || '').toLowerCase();
      if (!isHex(client, 66)) return j({ ok: false, error: 'client_pubkey required' }, 400);
      const pr = proofOf(carry(req, { node_pubkey: q.get('node_pubkey'), nonce: q.get('nonce'), signature: q.get('signature') }), client, 'status:' + client);
      if (!pr.ok) return j({ ok: false, error: pr.code }, pr.status || 401);
      const mine = Array.from(recs.values()).filter((r) => r.client_pubkey === client).sort((a, b) => b.quoted_at - a.quoted_at).slice(0, 20).map(publicRec);
      return j({ ok: true, merges: mine, settings: capability() });
    }
    if (method !== 'POST' || !['quote', 'start', 'cancel'].includes(sub)) return j({ ok: false, error: 'not found' }, 404);
    let body = null; try { body = await readBody(req); } catch (e) { return j({ ok: false, error: 'bad body' }, 400); }
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { return j({ ok: false, error: 'bad json' }, 400); } }
    body = body || {};
    const client = String(body.client_pubkey || '').toLowerCase();
    if (!isHex(client, 66)) return j({ ok: false, error: 'client_pubkey required' }, 400);

    if (sub === 'quote') {
      try { webSeen(body, client, 'lijox.merge_quote'); } catch (_) {}
      const pr = proofOf(body, client, 'quote:' + client);
      if (!pr.ok) return j({ ok: false, error: pr.code }, pr.status || 401);
      const ref = refusal(); if (ref) return j({ ok: false, error: ref.error }, ref.code);
      let p; try { p = await plan(client, body.can_send); } catch (e) { return j({ ok: false, error: 'this provider cannot merge channels right now' }, 503); }
      if (p.bad) return j({ ok: false, error: p.bad }, 400);
      if (p.refusal || !p.pick) planNote('plan', client, p);
      return j(planAnswer(p));
    }

    const hash = String(body.payment_hash || '').toLowerCase();
    if (!isHex(hash, 64)) return j({ ok: false, error: 'payment_hash required (32 bytes hex)' }, 400);

    if (sub === 'cancel') {
      try { webSeen(body, client, 'lijox.merge_cancel'); } catch (_) {}
      const pr = proofOf(body, client, 'cancel:' + hash);
      if (!pr.ok) return j({ ok: false, error: pr.code }, pr.status || 401);
      const r = recs.get(hash);
      if (!r || r.client_pubkey !== client) return j({ ok: false, error: 'not found' }, 404);   // never described to another wallet
      const x = m(hash);
      if (r.state !== 'quoted' || x.busy) return j({ ok: false, error: 'this merge is past cancelling (' + r.state + ')', state: r.state }, 409);
      x.busy = true;   // from here the watch cannot start the payment
      try { await giveBack(r, 'cancelled', 'cancelled by the wallet before anything was paid'); } finally { x.busy = false; }
      return j({ ok: true, payment_hash: hash, state: r.state });
    }

    // start
    try { webSeen(body, client, 'lijox.merge_start'); } catch (_) {}
    const secret = String(body.payment_secret || '').toLowerCase();
    if (!isHex(secret, 64)) return j({ ok: false, error: 'payment_secret required (32 bytes hex)' }, 400);
    const way = String(body.way || '');
    if (way !== 'existing' && way !== 'new') return j({ ok: false, error: 'way required: existing or new' }, 400);
    const stayCp = way === 'existing' ? String(body.stay || '') : null;
    if (way === 'existing' && !/^[0-9a-f]{64}:[0-9]{1,5}$/.test(stayCp)) return j({ ok: false, error: 'stay required: the channel that stays (its funding point)' }, 400);
    if (!/^[0-9]{1,18}$/.test(String(body.max_fee_msat === undefined ? '' : body.max_fee_msat))) return j({ ok: false, error: 'max_fee_msat required: the most the wallet agreed to' }, 400);
    const pr0 = proofOf(body, client, 'start:' + hash);
    if (!pr0.ok) return j({ ok: false, error: pr0.code }, pr0.status || 401);
    const ref = refusal(); if (ref) return j({ ok: false, error: ref.error }, ref.code);
    const had = recs.get(hash);
    if (had) {
      if (had.client_pubkey === client && had.state === 'quoted' && had.way === way && had.stay === stayCp && had.secret === secret && now() < had.hold_expires_at - 20000) return j(answer(had));   // asked again: the same merge
      return j({ ok: false, error: 'a merge with this hash is already known here' }, 409);
    }
    let inUse = false; try { inUse = !!hashInUse(hash); } catch (e) { inUse = true; }
    if (inUse) return j({ ok: false, error: 'this payment hash is already in use here' }, 409);
    const all = open();
    if (all.length >= S.max_open) return j({ ok: false, error: 'this provider has too many merges open right now — try again in a while' }, 429);
    if (all.filter((r) => r.client_pubkey === client).length >= S.max_open_wallet) return j({ ok: false, error: 'this wallet has a merge open — let it end first' }, 429);
    let p; try { p = await plan(client, body.can_send); } catch (e) { return j({ ok: false, error: 'this provider cannot merge channels right now' }, 503); }
    if (p.bad) return j({ ok: false, error: p.bad }, 400);
    if (p.refusal) { planNote('start', client, p); return j({ ok: false, error: p.refusal, code: 'not_now' }, 409); }
    const w = p.ways.find((x) => x.way === way && x.stay === stayCp);
    if (!w) return j({ ok: false, error: 'the channel named to stay is not one this provider has with this wallet' }, 400);
    if (!w.fits) return j({ ok: false, error: 'this merge is not possible now (' + w.why_not + ')', code: 'not_possible', why_not: w.why_not }, 409);
    if (big(w.fee.total_msat) > big(body.max_fee_msat)) return j({ ok: false, error: 'the fee is now higher than the wallet agreed to', code: 'fee_changed', fee: w.fee }, 409);
    let hold;
    try { hold = await mintHold({ hashHex: hash, valueMsat: w.amount_msat }); }
    catch (e) { return j({ ok: false, error: /already exists/i.test(String(e.message)) ? 'this provider already holds an invoice with this payment hash' : 'this provider could not make its invoice' }, /already exists/i.test(String(e.message)) ? 409 : 502); }
    const r = { hash, secret, client_pubkey: client, way, stay: stayCp, size_sats: w.size_sats,
      close: w.close.map((cp) => { const c = p.list.find((x) => x.channel_point === cp); return { channel_point: cp, ids: c.ids, size_sats: c.size_sats, by_provider: c.by_provider }; }),
      amount_msat: w.amount_msat, fee: w.fee, fee_msat: w.fee.total_msat, deliver_msat: w.deliver_msat, hold_bolt11: hold, state: 'quoted', quoted_at: now(), hold_expires_at: now() + S.hold_life_s * 1000 };
    recs.set(hash, r); persist(r); m(hash).next_at = now() + 500; startLoop();
    log(`[MERGE] ${short(hash)}: started for ${client.slice(0, 16)}… — ${w.amount_msat} msat out of ${w.close.length} channel(s) into ${way === 'new' ? 'a new channel of ' + w.size_sats + ' sats' : stayCp}, fee ${w.fee.total_msat} msat (opening ${w.fee.open_msat}, closes ${w.fee.closes_msat}, merge ${w.fee.merge_msat}), ${w.deliver_msat} msat to the wallet; hold invoice for ${S.hold_life_s} s`);
    return j(answer(r));
  }
  function answer(r) {
    return { ok: true, payment_hash: r.hash, way: r.way, stay: r.stay, close: r.close.map((c) => c.channel_point), size_sats: r.size_sats, amount_msat: r.amount_msat, fee: r.fee, fee_msat: r.fee_msat, deliver_msat: r.deliver_msat,
      hold: { bolt11: r.hold_bolt11 }, lock_blocks: S.lock_blocks, valid_for_ms: Math.max(0, r.hold_expires_at - now()), provider: localPubkey() };
  }

  function capability() { return { v: 1, enabled: S.enabled && ready(), into_existing: true, new_channel: S.new_channel, merge_fee_sats: S.fee_sats, least_sats: S.least_sats, lock_blocks: S.lock_blocks }; }
  function summary() {   // the Console's pane — it shows, it does not act
    const all = Array.from(recs.values());
    const row = (r) => Object.assign(publicRec(r), { wallet: r.client_pubkey, shards: r.shards || null, sends: r.sends || 0, out: r.out || null, pay_note: r.pay_note || null, settle_error: r.settle_error || null });
    const ended = all.filter((r) => END_STATES.includes(r.state));
    return { enabled: S.enabled, ready: ready(), key_missing: keyMissing || [], settings: S,
      open: all.filter((r) => OPEN_STATES.includes(r.state)).sort((a, b) => a.quoted_at - b.quoted_at).map(row),
      ended: ended.sort((a, b) => (b.ended_at || 0) - (a.ended_at || 0)).slice(0, 30).map(row),
      merged: ended.filter((r) => r.state === 'done').length, not_merged: ended.filter((r) => r.state === 'not_paid').length, lost: ended.filter((r) => r.state === 'lost').length,
      fees_msat: ended.filter((r) => r.state === 'done').reduce((s, r) => s + Number(big(r.fee_msat)), 0) };
  }

  return { handle, boot, tick, step, capability, summary, probeKey, plan, settings: () => S, records: () => recs, _pay: pay, _send: send, _probe: probe, _collect: collect, _mem: m };
}

module.exports = { createMergeRail, OPEN_STATES, END_STATES };
