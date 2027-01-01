// 0.82.0 (S49) — the Push Key rail against a fake LND: lock → locked, status, the same-provider claim
// (direct delivery, the sender's hold settled by the recipient's preimage), void (node-key signature),
// the window's end (returned), the cross-provider claim (the recipient's provider mints and delivers)
// and delivery (the holder pays the far invoice, keeps fee − spent), the guards, boot resume.
//   0.83.0: receivability first — /push/receivable, a claim refused before anything is minted or paid
//   (cannot_receive + reason), a delivery-time burn's end_code at /push/claim-status, the holder's codes.
//   0.113.0 (S63, DP's five Push points 2026-10-26): the 144-block margin, the hold fee (a box setting, 0 by default),
//   the sender woken when its push is taken or returned, a claim refused when the sender's channel is gone.
//   0.114.0 (S63, Kimi round 2 F2/F3): a refused settle is settle_pending with the preimage kept and retried, never
//   'taken'; a hold cancelled under it is paid_unsettled; the window and claim-window timers wait while a delivery is in
//   flight; a direct delivery that outran the RPC answers in_flight and is probed, on both sides of a claim.
//   node push.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPushRail, VOID_DOMAIN } = require('./push.js');

let passed = 0, failed = 0;
const ok = (m) => { passed++; console.log('  ✓ ' + m); };
const check = (cond, m) => { if (cond) ok(m); else { failed++; console.log('  ✗ ' + m); } };

// ── a fake clock and timers ──
let clock = 1_790_000_000_000;
const pending = [];
const timers = { set: (fn, ms) => { const t = { fn, at: clock + ms, id: pending.length + 1 }; pending.push(t); return t; }, clear: (t) => { const i = pending.indexOf(t); if (i >= 0) pending.splice(i, 1); } };
async function advance(ms) {
  const until = clock + ms;
  for (;;) {
    const due = pending.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    clock = Math.max(clock, due.at);
    pending.splice(pending.indexOf(due), 1);
    await due.fn();
  }
  clock = until;
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));   // let the async deliveries the ticks started finish
}

// ── a fake LND: invoices by hash, a far invoice table, payments ──
const invoices = {};   // hash → { state, amt_paid_msat, cltv, value_msat }
const farInvoices = {}; // bolt11 → { payment_hash, num_msat, destination, preimage, fee_msat, fail }
const payments = [];
let keyDenies = new Set();   // 0.83.1: RPCs the fake key lacks → LND's permission body
let settleFail = null;       // 0.114.0 (F3): LND's error body for a settle (lndRequest hands it back as data)
const PERM = { code: 2, message: 'permission denied', details: [] };
const LOCAL = '03' + '11'.repeat(32);
const FAR = '02' + '22'.repeat(32);
const lnd = {
  async get(p) {
    if (p.startsWith('/v1/payreq/') && keyDenies.has('DecodePayReq')) return PERM;
    if (p.startsWith('/v1/payments') && keyDenies.has('ListPayments')) return PERM;
    if (p.startsWith('/v1/payreq/lnbc1probe')) return { code: 2, message: 'checksum failed. Expected 3z2fua, got 1probe' };
    if (p.startsWith('/v1/invoice/')) { const h = p.slice('/v1/invoice/'.length); return invoices[h] ? { state: invoices[h].state, amt_paid_msat: invoices[h].amt_paid_msat, payment_request: 'lnbc-hold-' + h.slice(0, 8), expiry: invoices[h].expiry } : { code: 5, message: 'unable to locate invoice' }; }
    if (p.startsWith('/v1/payreq/')) { const b = decodeURIComponent(p.slice('/v1/payreq/'.length)); const f = farInvoices[b]; return f ? { payment_hash: f.payment_hash, num_msat: String(f.num_msat), destination: f.destination } : { code: 2, message: 'checksum failed' }; }
    if (p.startsWith('/v1/payments')) return { payments };
    throw new Error('unexpected GET ' + p);
  },
  async post(p, body) {
    if (p === '/v2/invoices/hodl') { const h = Buffer.from(body.hash, 'base64').toString('hex'); if (invoices[h]) return { code: 6, message: 'invoice with payment hash already exists' }; invoices[h] = { state: 'OPEN', value_msat: body.value_msat, cltv: Number(body.cltv_expiry), hints: (body.route_hints || []).length, expiry: Number(body.expiry) }; return { payment_request: 'lnbc-hold-' + h.slice(0, 8) + (body.route_hints ? '-h' : '') }; }
    if (p === '/v2/invoices/settle' && settleFail) return settleFail;   // 0.114.0 (F3)
    if (p === '/v2/invoices/settle') { const pre = Buffer.from(body.preimage, 'base64').toString('hex'); const h = crypto.createHash('sha256').update(Buffer.from(pre, 'hex')).digest('hex'); if (!invoices[h] || invoices[h].state !== 'ACCEPTED') return { code: 5, message: 'invoice not accepted' }; invoices[h].state = 'SETTLED'; return {}; }
    if (p === '/v2/invoices/cancel') { const h = Buffer.from(body.payment_hash, 'base64').toString('hex'); if (invoices[h]) invoices[h].state = 'CANCELED'; return {}; }
    if (p === '/v1/verifymessage' && keyDenies.has('VerifyMessage')) return PERM;
    if (p === '/v2/router/send' && keyDenies.has('SendPaymentV2')) return { error: { grpc_code: 7, http_code: 403, message: 'permission denied' } };   // a streaming route wraps it
    if (p === '/v1/verifymessage' && body.msg === '' && body.signature === '') return { code: 2, message: 'signature required' };
    if (p === '/v2/router/send' && !body.payment_request) return { error: { grpc_code: 3, message: 'payment request or destination required' } };
    if (p === '/v1/verifymessage') { const s = String(body.signature); return s.startsWith('sig:') ? { valid: true, pubkey: s.slice(4) } : { valid: false, pubkey: '' }; }
    if (p === '/v2/router/send') {
      const f = farInvoices[body.payment_request]; if (!f) return { result: { status: 'FAILED', failure_reason: 'FAILURE_REASON_NO_ROUTE' } };
      if (f.fail) return { result: { status: 'FAILED', failure_reason: f.fail } };
      if (f.hang) return new Promise(() => {});
      if (Number(f.fee_msat) > Number(body.fee_limit_msat)) return { result: { status: 'FAILED', failure_reason: 'FAILURE_REASON_INSUFFICIENT_BALANCE' } };
      payments.push({ payment_hash: f.payment_hash, status: 'SUCCEEDED', payment_preimage: f.preimage, fee_msat: String(f.fee_msat) });
      return { result: { status: 'SUCCEEDED', payment_preimage: f.preimage, fee_msat: String(f.fee_msat) } };
    }
    throw new Error('unexpected POST ' + p);
  },
};
const delivered = [];   // deliverToWallet calls
const walletPreimage = {};   // hash → preimage the wallet would claim with
const pl = [];
const connected = new Set();
let rxAnswer = { ok: true, mode: 'channel', fee_msat: '0', receivable_msat: '50000000', min_msat: '1000' };   // 0.83.0: the fake deliverToWallet law
const rxAsked = [];
let refuseNext = null;   // 0.83.0: make the fake deliverToWallet refuse once (a delivery-time change)
const innerFail = {};   // 0.84.0: hash → { tries, answer } — the fake deliverToWallet's attempt answer for that hash
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-'));
const wakes = [];   // 0.113.0: sendWakePush calls (pubkey, ms, kind)
let senderLock = { ok: true, chan_point: 'ab'.repeat(32) + ':0', active: false, expiration_height: 900_576, height: 900_100 };   // 0.113.0: the sender's lock on its channel, as listchannels would show it
const deps = {
  dataDir: dir, lndGet: lnd.get, lndPost: lnd.post,
  deliverToWallet: async ({ client, hashHex, secretHex, amountMsat }) => {
    if (refuseNext) { const why = refuseNext; refuseNext = null; return { kind: 'refuse', reason: why }; }
    if (innerFail[hashHex]) { innerFail[hashHex].tries++; return innerFail[hashHex].answer; }
    delivered.push({ client, hashHex, secretHex, amountMsat: String(amountMsat) });
    const pre = walletPreimage[hashHex];
    if (!pre) return { kind: 'attempt', attempt: { status: 'FAILED', failure: { code: 'INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS' } } };
    return { kind: 'attempt', attempt: { status: 'SUCCEEDED', preimage: pre }, innerMsat: String(amountMsat), feeMsat: 0n, chan: {} };
  },
  isPeerConnected: async (pk) => connected.has(pk),
  sendWakePush: async (pk, ms, kind) => { wakes.push({ pk, ms, kind }); }, authOk: (req) => req.headers['x-adapter-secret'] === 'tok',
  senderHtlc: async () => senderLock,   // 0.113.0 (5)
  buildPublicHints: async () => [{ hop_hints: [{ node_id: FAR }] }],
  plRecord: (kind, f) => pl.push({ kind, ...f }), leaseTouch: () => {}, touchWalletActive: () => {},
  localPubkey: () => LOCAL, log: () => {}, env: { PUSH_KEY_ENABLED: 'true' } /* 0.163.3: the rail is off unless switched on */, now: () => clock, timers,
  walletReceivable: async (pk, msat) => { rxAsked.push({ pk, msat: String(msat) }); return rxAnswer; },
};
const rail = createPushRail(deps);
const call = async (method, pathname, body, auth = true) => {
  let out = null;
  const res = {}; const req = { headers: auth ? { 'x-adapter-secret': 'tok' } : {}, url: pathname };   // 0.83.0: the query rides req.url, the path is bare (as the adapter hands it)
  await rail.handle(req, res, pathname.split('?')[0], method, '1.2.3.4', async () => body, (r, data, status) => { out = { data, status: status || 200 }; });
  return out;
};
const pair = (seed) => { const pre = crypto.createHash('sha256').update('pre:' + seed).digest('hex'); return { pre, hash: crypto.createHash('sha256').update(Buffer.from(pre, 'hex')).digest('hex') }; };
const SENDER = '02' + 'aa'.repeat(32), RECIP = '02' + 'bb'.repeat(32), SECRET = 'cd'.repeat(32);
const nowS = () => Math.floor(clock / 1000);

(async () => {
  // ── fee and blocks ──
  check(rail.feeMsat(20_000_000) === 41_000, 'fee: 1 sat base + 0.2% of 20,000 sats = 41 sats');
  check(rail.feeMsat(1000) === 1000 + 2, 'fee floor: base + ceil(ppm) for a tiny amount');
  check(rail.blocksFor(72 * 3600) === 576, '72 h = 432 blocks + 144 margin = 576 (0.113.0: the margin was 40)');

  // ── 0. the quote ──
  {
    let out = null; const res = {}; const req = { headers: {}, url: '/push/quote?amount_sats=20000' };
    await rail.handle(req, res, '/push/quote', 'GET', '1.2.3.4', async () => ({}), (r, data, status) => { out = { data, status: status || 200 }; });
    check(out.status === 200 && out.data.ok && out.data.fee_msat === '41000' && out.data.total_msat === '20041000' && out.data.cltv_expiry === 576 && out.data.cltv_margin_blocks === 144 && out.data.hold_fee_ppm_per_day === 0 && out.data.hold_fee_msat === '0', 'quote: 20,000 sats → fee 41 sats, total 20,041, cltv 576, the margin and the hold fee (0) named');
  }

  // ── 1. LOCK → locked ──
  const A = pair('A');
  let r = await call('POST', '/push/lock', { client_pubkey: SENDER, hash: A.hash, amount_sats: 20000, expiry: nowS() + 72 * 3600 });
  check(r.status === 200 && r.data.ok && r.data.bolt11 && r.data.total_msat === '20041000' && r.data.cltv_expiry === 576 && r.data.holder === LOCAL, 'lock: a hold invoice for amount + fee, cltv 576, the holder named');
  check(invoices[A.hash] && invoices[A.hash].cltv === 576 && invoices[A.hash].value_msat === '20041000', 'the hold invoice minted on the hash with the right value and timelock');
  await advance(300);
  check(rail._reg().out[A.hash].status === 'minted', 'unpaid: still minted');
  invoices[A.hash].state = 'ACCEPTED'; invoices[A.hash].amt_paid_msat = '20041000';
  await advance(4000);
  check(rail._reg().out[A.hash].status === 'locked', 'the sender paid → LOCKED');
  r = await call('GET', '/push/status/' + A.hash, null, false);
  check(r.status === 200 && r.data.status === 'locked' && r.data.amount_sats === 20000 && r.data.fee_sats === 41 && r.data.holder === LOCAL, 'status (public): locked, 20,000 sats, fee 41');
  r = await call('POST', '/push/lock', { client_pubkey: SENDER, hash: A.hash, amount_sats: 20000, expiry: nowS() + 3600 });
  check(r.status === 409, 'the same hash cannot be locked twice');
  r = await call('POST', '/push/lock', { client_pubkey: SENDER, hash: pair('X').hash, amount_sats: 20000, expiry: nowS() + 72 * 3600 }, false);
  check(r.status === 401, 'lock needs the route token');
  r = await call('POST', '/push/lock', { client_pubkey: SENDER, hash: pair('Y').hash, amount_sats: 20000, expiry: nowS() + 8 * 24 * 3600 });
  check(r.status === 400, 'a window past a week is refused');
  r = await call('POST', '/push/lock', { client_pubkey: SENDER, hash: pair('Z').hash, amount_sats: 10, expiry: nowS() + 3600 });
  check(r.status === 400, 'an amount under the floor is refused');

  // ── 2. same-provider CLAIM → direct delivery → taken ──
  walletPreimage[A.hash] = A.pre; connected.add(RECIP);
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: A.hash, secret: SECRET });
  check(r.status === 200 && r.data.ok && r.data.mode === 'direct' && r.data.status === 'taken', 'claim on the holding provider: delivered directly, TAKEN');
  check(delivered.length === 1 && delivered[0].client === RECIP && delivered[0].hashHex === A.hash && delivered[0].secretHex === SECRET && delivered[0].amountMsat === '20000000', 'one delivery of exactly the amount (the fee stays with the provider)');
  check(invoices[A.hash].state === 'SETTLED', 'the sender\'s hold settled with the recipient\'s preimage');
  await new Promise((r2) => setImmediate(r2));
  check(wakes.length === 1 && wakes[0].pk === SENDER && wakes[0].kind === 'push_taken' && wakes[0].ms === (900_576 - 900_100 - 16) * 600 * 1000, '0.113.0 (1): the SENDER is woken on the take — push_taken, with the time to open: (expiry 900,576 − height 900,100 − LND\'s margin) blocks × 10 min · 0.133.4: with no figure from the adapter the margin is 16 (LND 0.21\'s; it was a fixed 10)');
  check(pl.some((e) => e.kind === 'push_fee' && e.msat === 41000 && e.moved_msat === 20000000), 'PL: the fee kept (41 sats), 20,000 moved');
  r = await call('GET', '/push/status/' + A.hash, null, false);
  check(r.data.status === 'taken' && r.data.taken_at, 'status: taken');
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: A.hash, secret: SECRET });
  check(r.status === 409 && r.data.status === 'taken', 'a second claim of a taken push is refused');

  // ── 3. VOID ──
  const B = pair('B');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: B.hash, amount_sats: 5000, expiry: nowS() + 72 * 3600 });
  invoices[B.hash].state = 'ACCEPTED'; await advance(4000);
  check(rail._reg().out[B.hash].status === 'locked', 'B locked');
  r = await call('POST', '/push/void', { client_pubkey: SENDER, hash: B.hash, ts: nowS(), signature: 'sig:' + RECIP }, false);
  check(r.status === 401, 'void: a signature by another key is refused');
  r = await call('POST', '/push/void', { client_pubkey: SENDER, hash: B.hash, ts: nowS() - 5000, signature: 'sig:' + SENDER }, false);
  check(r.status === 400, 'void: a stale ts is refused');
  r = await call('POST', '/push/void', { client_pubkey: SENDER, hash: B.hash, ts: nowS(), signature: 'sig:' + SENDER }, false);
  check(r.status === 200 && r.data.status === 'void' && invoices[B.hash].state === 'CANCELED', 'void: the sender\'s own signature cancels the hold — VOID');
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: B.hash, secret: SECRET });
  check(r.status === 409 && r.data.status === 'void', 'a voided push cannot be claimed');
  r = await call('POST', '/push/void', { client_pubkey: SENDER, hash: A.hash, ts: nowS(), signature: 'sig:' + SENDER }, false);
  check(r.status === 409, 'a taken push cannot be voided');

  // ── 4. the window's end → returned ──
  const C = pair('C');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: C.hash, amount_sats: 3000, expiry: nowS() + 3600 });
  invoices[C.hash].state = 'ACCEPTED'; await advance(4000);
  check(rail._reg().out[C.hash].status === 'locked', 'C locked');
  await advance(3600 * 1000 + 5000);
  check(rail._reg().out[C.hash].status === 'returned' && invoices[C.hash].state === 'CANCELED', 'the window over: the hold cancelled — RETURNED to the sender');
  await new Promise((r2) => setImmediate(r2));
  check(wakes.length === 2 && wakes[1].pk === SENDER && wakes[1].kind === 'push_returned', '0.113.0 (1): the sender is woken on the return too — the fail-back reaches its wallet only when it is open');
  r = await call('GET', '/push/status/' + C.hash, null, false);
  check(r.data.status === 'returned' && /nobody brought the key/.test(r.data.end_reason), 'status says why');

  // ── 5. an unpaid lock dies ──
  const D = pair('D');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: D.hash, amount_sats: 3000, expiry: nowS() + 3600 });
  await advance(26 * 60 * 1000);
  check(rail._reg().out[D.hash].status === 'unpaid', 'a lock nobody paid within 25 minutes → unpaid');

  // ── 6. cross-provider: this box as the RECIPIENT's provider ──
  const E = pair('E');
  walletPreimage[E.hash] = E.pre;
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: E.hash, secret: SECRET, amount_sats: 7000, expiry: nowS() + 3600, holder_prefix: FAR.slice(0, 16) });
  check(r.status === 200 && r.data.ok && r.data.mode === 'invoice' && /^lnbc-hold-/.test(r.data.bolt11) && r.data.holder_prefix === FAR.slice(0, 16), 'claim from another provider: a hold invoice on the hash for the exact amount');
  check(invoices[E.hash] && invoices[E.hash].value_msat === '7000000' && invoices[E.hash].cltv === 144 && invoices[E.hash].hints === 1, 'the claim invoice: the amount, cltv 144, a public hint');
  const again = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: E.hash, secret: SECRET, amount_sats: 7000, expiry: nowS() + 3600, holder_prefix: FAR.slice(0, 16) });
  check(again.data.bolt11 === r.data.bolt11, 'asked twice: the same invoice');
  invoices[E.hash].state = 'ACCEPTED'; invoices[E.hash].amt_paid_msat = '7000000';
  await advance(4000);
  check(rail._reg().in[E.hash].status === 'settled' && invoices[E.hash].state === 'SETTLED', 'the holder paid → delivered to the wallet → the claim invoice settled with the wallet\'s preimage');
  check(delivered.some((d) => d.hashHex === E.hash && d.amountMsat === '7000000'), 'the delivery carried the exact amount');

  // ── 7. cross-provider: this box as the HOLDER ──
  const F = pair('F');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: F.hash, amount_sats: 9000, expiry: nowS() + 72 * 3600 });
  invoices[F.hash].state = 'ACCEPTED'; await advance(4000);
  farInvoices['lnfar-F'] = { payment_hash: F.hash, num_msat: 9_000_000, destination: FAR, preimage: F.pre, fee_msat: 9000 };
  farInvoices['lnfar-F-wrongamt'] = { payment_hash: F.hash, num_msat: 8_000_000, destination: FAR, preimage: F.pre, fee_msat: 9000 };
  farInvoices['lnfar-other'] = { payment_hash: pair('G').hash, num_msat: 9_000_000, destination: FAR, preimage: pair('G').pre, fee_msat: 1 };
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: F.hash, bolt11: 'lnfar-other' });
  check(r.status === 409 && /not for this Push Key/.test(r.data.reason), 'deliver: an invoice for another hash is refused');
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: F.hash, bolt11: 'lnfar-F-wrongamt' });
  check(r.status === 409 && /asks 8000000/.test(r.data.reason), 'deliver: an invoice for the wrong amount is refused');
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: F.hash, bolt11: 'lnfar-F' });
  check(r.status === 200 && r.data.ok && r.data.status === 'taken' && r.data.fee_spent_msat === 9000, 'deliver: the far invoice paid within the fee, the hold settled — TAKEN');
  check(invoices[F.hash].state === 'SETTLED' && rail._reg().out[F.hash].fee_spent_msat === 9000, 'the sender\'s hold settled with the preimage that came back; fee spent recorded');
  const feeKept = pl.find((e) => e.kind === 'push_fee' && e.hash === F.hash);
  check(feeKept && feeKept.msat === rail.feeMsat(9_000_000) - 9000, 'PL: fee kept = quoted − spent');

  // a delivery that fails leaves the push locked for another try
  const H = pair('H');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: H.hash, amount_sats: 9000, expiry: nowS() + 72 * 3600 });
  invoices[H.hash].state = 'ACCEPTED'; await advance(4000);
  farInvoices['lnfar-H-fail'] = { payment_hash: H.hash, num_msat: 9_000_000, destination: FAR, preimage: H.pre, fee_msat: 1, fail: 'FAILURE_REASON_NO_ROUTE' };
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: H.hash, bolt11: 'lnfar-H-fail' });
  check(r.status === 409 && /delivery failed/.test(r.data.reason) && rail._reg().out[H.hash].status === 'locked', 'a failed delivery: still locked, the recipient may try again');
  farInvoices['lnfar-H-dear'] = { payment_hash: H.hash, num_msat: 9_000_000, destination: FAR, preimage: H.pre, fee_msat: 999_999 };
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: H.hash, bolt11: 'lnfar-H-dear' });
  check(r.status === 409 && rail._reg().out[H.hash].status === 'locked', 'a route dearer than the quoted fee is refused by LND; still locked');
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: H.hash, bolt11: 'lnfar-H-fail' }, false);
  check(r.status === 401, 'deliver needs the route token');

  // ── 7b. 0.83.0: receivability first ──
  r = await call('GET', '/push/receivable?client_pubkey=' + RECIP + '&amount_sats=7000');
  check(r.status === 200 && r.data.ok && r.data.can_receive === true && r.data.mode === 'channel' && r.data.fee_msat === '0' && r.data.amount_msat === '7000000', 'receivable: the wallet can take 7,000 sats in full');
  r = await call('GET', '/push/receivable?client_pubkey=' + RECIP + '&amount_sats=7000', null, false);
  check(r.status === 401, 'receivable needs the route token');
  rxAnswer = { ok: false, reason: 'under_open_fee', fee_msat: '2100000', receivable_msat: '300000', min_msat: '3100000' };
  const J = pair('J');
  const before = rxAsked.length;
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: J.hash, secret: SECRET, amount_sats: 1000, expiry: nowS() + 3600, holder_prefix: FAR.slice(0, 16) });
  check(r.status === 409 && r.data.error === 'cannot_receive' && r.data.reason === 'under_open_fee' && r.data.fee_msat === '2100000' && r.data.receivable_msat === '300000' && r.data.min_msat === '3100000', 'a claim the wallet cannot take: refused with the reason, the fee, the room and the floor');
  check(!invoices[J.hash] && !rail._reg().in[J.hash] && rxAsked.length === before + 1 && rxAsked[before].msat === '1000000', 'NOTHING minted and no record — the holder is never asked to pay');
  r = await call('GET', '/push/receivable?client_pubkey=' + RECIP + '&amount_sats=1000');
  check(r.status === 200 && r.data.can_receive === false && r.data.reason === 'under_open_fee', 'receivable says the same before the tap');
  // the same-provider claim asks first too
  const K = pair('K');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: K.hash, amount_sats: 1000, expiry: nowS() + 72 * 3600 });
  invoices[K.hash].state = 'ACCEPTED'; await advance(4000);
  walletPreimage[K.hash] = K.pre; const dBefore = delivered.length;
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: K.hash, secret: SECRET });
  check(r.status === 409 && r.data.error === 'cannot_receive' && r.data.reason === 'under_open_fee' && delivered.length === dBefore && rail._reg().out[K.hash].status === 'locked', 'direct claim the wallet cannot take: refused before any delivery; the push stays locked for a bigger wallet');
  rxAnswer = { ok: true, mode: 'open', fee_msat: '2100000', receivable_msat: '0', min_msat: '3100000', delivered_msat: '4900000' };
  r = await call('GET', '/push/receivable?client_pubkey=' + RECIP + '&amount_sats=7000');
  check(r.status === 200 && r.data.can_receive === true && r.data.mode === 'open' && r.data.fee_msat === '2100000', 'receivable: no room → a channel opens, the fee named');
  // a delivery-time change of heart: the claim was minted, the holder paid, then deliverToWallet refuses → BURNED with a code
  rxAnswer = { ok: true, mode: 'channel', fee_msat: '0', receivable_msat: '50000000', min_msat: '1000' };
  const L = pair('L'); walletPreimage[L.hash] = L.pre;
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: L.hash, secret: SECRET, amount_sats: 7000, expiry: nowS() + 3600, holder_prefix: FAR.slice(0, 16) });
  check(r.status === 200 && r.data.ok && r.data.rx_mode === 'channel' && r.data.open_fee_msat === '0', 'claim minted; the answer names the mode and the fee');
  refuseNext = 'amount under opening fee';
  invoices[L.hash].state = 'ACCEPTED'; invoices[L.hash].amt_paid_msat = '7000000';
  await advance(4000);
  check(rail._reg().in[L.hash].status === 'burned' && rail._reg().in[L.hash].end_code === 'under_open_fee' && invoices[L.hash].state === 'CANCELED', 'refused at delivery time: BURNED with end_code under_open_fee, the claim invoice cancelled');
  r = await call('GET', '/push/claim-status/' + L.hash + '?client_pubkey=' + RECIP);
  check(r.status === 200 && r.data.ok && r.data.status === 'burned' && r.data.end_code === 'under_open_fee' && /opening fee/.test(r.data.end_reason), 'claim-status: the claimant reads its own provider\'s reason');
  r = await call('GET', '/push/claim-status/' + L.hash + '?client_pubkey=' + SENDER);
  check(r.status === 403, 'claim-status: another wallet is refused');
  r = await call('GET', '/push/claim-status/' + L.hash + '?client_pubkey=' + RECIP, null, false);
  check(r.status === 401, 'claim-status needs the route token');
  // the holder's codes
  const M = pair('M');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: M.hash, amount_sats: 9000, expiry: nowS() + 72 * 3600 });
  invoices[M.hash].state = 'ACCEPTED'; await advance(4000);
  farInvoices['lnfar-M-refused'] = { payment_hash: M.hash, num_msat: 9_000_000, destination: FAR, preimage: M.pre, fee_msat: 1, fail: 'FAILURE_REASON_INCORRECT_PAYMENT_DETAILS' };
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: M.hash, bolt11: 'lnfar-M-refused' });
  check(r.status === 409 && r.data.code === 'recipient_refused' && /INCORRECT_PAYMENT_DETAILS/.test(r.data.reason), 'deliver: the far provider stopped accepting → code recipient_refused beside LND\'s reason');
  r = await call('GET', '/push/status/' + M.hash);
  check(r.status === 200 && r.data.status === 'locked' && r.data.last_deliver_code === 'recipient_refused', 'status: the last delivery code rides for the sender');
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: M.hash, bolt11: 'lnfar-H-fail' });
  check(r.status === 409 && /not for this Push Key/.test(r.data.reason), '(guard still first: another hash\'s invoice refused)');

  // ── 7c. 0.83.1: the holder's key ──
  let miss = await rail.probeKey();
  check(miss.length === 0 && rail.capability.cross_provider === true, 'key probe: a full key → cross_provider true');
  r = await call('GET', '/push/quote?amount_sats=5000');
  check(r.data.cross_provider === true, 'the quote says cross_provider true');
  keyDenies = new Set(['DecodePayReq', 'SendPaymentV2', 'ListPayments', 'VerifyMessage']);
  miss = await rail.probeKey();
  check(miss.length === 4 && rail.capability.cross_provider === false && rail.capability.missing_rpcs.includes('/routerrpc.Router/SendPaymentV2'), 'key probe: the delegate-free key → cross_provider false, the four URIs named — got ' + JSON.stringify(miss));
  r = await call('GET', '/push/quote?amount_sats=5000');
  check(r.data.cross_provider === false, 'the quote says cross_provider false');
  const N = pair('N');
  r = await call('POST', '/push/lock', { client_pubkey: SENDER, hash: N.hash, amount_sats: 9000, expiry: nowS() + 72 * 3600 });
  check(r.status === 200 && r.data.cross_provider === false, 'a lock on such a key still works (same-provider) and says cross_provider false');
  invoices[N.hash].state = 'ACCEPTED'; await advance(4000);
  farInvoices['lnfar-N'] = { payment_hash: N.hash, num_msat: 9_000_000, destination: FAR, preimage: N.pre, fee_msat: 1 };
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: N.hash, bolt11: 'lnfar-N' });
  check(r.status === 409 && r.data.code === 'holder_key' && /DecodePayReq/.test(r.data.reason) && rail._reg().out[N.hash].status === 'locked', 'deliver on such a key: holder_key with the RPC named (was "invoice unreadable"); still locked');
  r = await call('POST', '/push/void', { client_pubkey: SENDER, hash: N.hash, ts: nowS(), signature: 'sig:' + SENDER });
  check(r.status === 503 && r.data.error === 'holder_key' && /VerifyMessage/.test(r.data.reason), 'void on such a key: holder_key with the RPC named');
  keyDenies = new Set(['SendPaymentV2']);
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: N.hash, bolt11: 'lnfar-N' });
  check(r.status === 409 && r.data.code === 'holder_key' && /SendPaymentV2/.test(r.data.reason) && rail._reg().out[N.hash].status === 'locked' && !rail._reg().out[N.hash].deliver_inflight_at, 'a key that reads but cannot pay: holder_key naming SendPaymentV2; not left in flight');
  keyDenies = new Set();
  await rail.probeKey();
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: N.hash, bolt11: 'lnfar-N' });
  check(r.status === 200 && r.data.ok && r.data.status === 'taken' && rail.capability.cross_provider === true, 'after the re-bake: the same push delivers — TAKEN');

  // ── 7d. 0.83.2: a claim invoice lives as long as the key; a retry reuses it; an expired one says so ──
  const Q = pair('Q'); walletPreimage[Q.hash] = Q.pre;
  const qExp = nowS() + 36 * 3600;
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: Q.hash, secret: SECRET, amount_sats: 7000, expiry: qExp, holder_prefix: FAR.slice(0, 16) });
  check(r.status === 200 && r.data.ok && invoices[Q.hash].expiry === 36 * 3600 + 600, 'the claim invoice\'s expiry = the key\'s remaining window + 10 min (was 20 min)');
  await advance(26 * 60 * 1000);
  check(rail._reg().in[Q.hash].status === 'reserved' && rail._reg().in[Q.hash].idle_at && invoices[Q.hash].state === 'OPEN', 'the holder did not pay in 25 min: idle, still reserved, the invoice still OPEN (was burned)');
  const q2 = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: Q.hash, secret: SECRET, amount_sats: 7000, expiry: qExp, holder_prefix: FAR.slice(0, 16) });
  check(q2.status === 200 && q2.data.bolt11 === r.data.bolt11 && !rail._reg().in[Q.hash].idle_at, 'a retry re-arms the claim and reuses the OPEN invoice');
  invoices[Q.hash].state = 'ACCEPTED'; invoices[Q.hash].amt_paid_msat = '7000000'; await advance(4000);
  check(rail._reg().in[Q.hash].status === 'settled' && invoices[Q.hash].state === 'SETTLED', 'then the holder pays → delivered and settled');
  const S = pair('S'); walletPreimage[S.hash] = S.pre;
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: S.hash, secret: SECRET, amount_sats: 7000, expiry: nowS() + 3600, holder_prefix: FAR.slice(0, 16) });
  invoices[S.hash].state = 'CANCELED';   // LND expired it
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: S.hash, secret: SECRET, amount_sats: 7000, expiry: nowS() + 3600, holder_prefix: FAR.slice(0, 16) });
  check(r.status === 409 && r.data.error === 'claim_expired' && /new key/.test(r.data.reason) && rail._reg().in[S.hash].status === 'burned' && rail._reg().in[S.hash].end_code === 'claim_expired', 'an expired claim invoice: claim_expired with the plain reason (was a 500 at mint)');
  const T = pair('T'); invoices[T.hash] = { state: 'CANCELED', expiry: 1200 };   // a hash LND holds from before the record existed
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: T.hash, secret: SECRET, amount_sats: 7000, expiry: nowS() + 3600, holder_prefix: FAR.slice(0, 16) });
  check(r.status === 409 && r.data.error === 'claim_expired', 'a hash LND already holds cancelled, with no record: claim_expired, nothing minted');

  // ── 7e. 0.84.0: our own link refuses the HTLC (no room after all) → three tries, then no_room ──
  const U = pair('U');   // no walletPreimage → the fake deliverToWallet fails; make it a TEMPORARY_CHANNEL_FAILURE from our link
  innerFail[U.hash] = { tries: 0, answer: { kind: 'attempt', attempt: { status: 'FAILED', failure: { code: 'TEMPORARY_CHANNEL_FAILURE', failure_source_index: 0 } } } };
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: U.hash, secret: SECRET, amount_sats: 1000, expiry: nowS() + 3600, holder_prefix: FAR.slice(0, 16) });
  invoices[U.hash].state = 'ACCEPTED'; invoices[U.hash].amt_paid_msat = '1000000';
  await advance(30000);
  check(innerFail[U.hash].tries === 3 && rail._reg().in[U.hash].status === 'burned' && rail._reg().in[U.hash].end_code === 'no_room' && invoices[U.hash].state === 'CANCELED', 'our link refused three times → BURNED no_room, the claim invoice cancelled (the holder\'s payment fails back) — tries ' + innerFail[U.hash].tries);
  r = await call('GET', '/push/claim-status/' + U.hash + '?client_pubkey=' + RECIP);
  check(r.data.end_code === 'no_room' && /refused the HTLC 3 times/.test(r.data.end_reason), 'claim-status carries no_room');

  // ── 7f. 0.85.0: the sealed note — a blob the holder cannot read, handed to whoever holds the key ──
  const V = pair('V');
  const CT = 'AbCd_-' + 'x'.repeat(60), TOK = 'ab'.repeat(16);
  r = await call('POST', '/push/lock', { client_pubkey: SENDER, hash: V.hash, amount_sats: 5000, expiry: nowS() + 72 * 3600, note_ct: CT, note_token: TOK });
  check(r.status === 200 && rail._reg().out[V.hash].note_ct === CT && rail._reg().out[V.hash].note_token === TOK, 'lock with a sealed note: stored as given (ciphertext + token)');
  r = await call('POST', '/push/lock', { client_pubkey: SENDER, hash: pair('V2').hash, amount_sats: 5000, expiry: nowS() + 72 * 3600, note_ct: CT });
  check(r.status === 400 && /go together/.test(r.data.error), 'a ciphertext without its token is refused');
  r = await call('POST', '/push/lock', { client_pubkey: SENDER, hash: pair('V3').hash, amount_sats: 5000, expiry: nowS() + 72 * 3600, note_ct: 'not base64url!', note_token: TOK });
  check(r.status === 400 && /base64url/.test(r.data.error), 'a ciphertext that is not base64url is refused');
  r = await call('GET', '/push/note/' + V.hash + '?token=' + TOK, null, false);
  check(r.status === 200 && r.data.ok && r.data.note_ct === CT, 'GET /push/note with the key\'s token (no route token needed): the blob');
  r = await call('GET', '/push/note/' + V.hash + '?token=' + 'cd'.repeat(16), null, false);
  check(r.status === 403, 'the wrong token: refused');
  r = await call('GET', '/push/note/' + V.hash, null, false);
  check(r.status === 403, 'no token: refused');
  r = await call('GET', '/push/note/' + H.hash + '?token=' + TOK, null, false);
  check(r.status === 404, 'a push without a note: 404');
  r = await call('GET', '/push/status/' + V.hash);
  check(r.data.ok && r.data.note_ct === undefined && r.data.note_token === undefined, 'the public status carries neither the blob nor the token');
  invoices[V.hash].state = 'ACCEPTED'; await advance(4000);
  await call('POST', '/push/void', { client_pubkey: SENDER, hash: V.hash, ts: nowS(), signature: 'sig:' + SENDER });
  check(rail._reg().out[V.hash].status === 'void' && rail._reg().out[V.hash].note_prune_at > clock && rail._reg().out[V.hash].note_ct === CT, 'the push ended: the note stays, with its keep set');
  r = await call('GET', '/push/note/' + V.hash + '?token=' + TOK, null, false);
  check(r.status === 200 && r.data.note_ct === CT, 'still readable after the end (a restored wallet may ask again)');
  check(Math.abs(rail._reg().out[V.hash].note_prune_at - (clock + 7 * 24 * 3600 * 1000)) < 5000, 'the keep is 7 days from the end');
  rail._reg().out[V.hash].note_prune_at = clock - 1; await advance(3600 * 1000 + 1000);   // the hourly sweep passes
  check(rail._reg().out[V.hash].note_ct === undefined && rail._reg().out[V.hash].note_token === undefined, 'past its keep: the hourly sweep pruned it');
  r = await call('GET', '/push/note/' + V.hash + '?token=' + TOK, null, false);
  check(r.status === 404, 'and the read says no note');
  check(rail.capability.sealed_note === true, 'capability: sealed_note');

  // ── 7g. 0.113.0 (5): a claim is refused when the sender's channel no longer carries the lock ──
  const W = pair('W');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: W.hash, amount_sats: 2000, expiry: nowS() + 72 * 3600 });
  invoices[W.hash].state = 'ACCEPTED'; await advance(4000);
  walletPreimage[W.hash] = W.pre;
  const dW = delivered.length, wW = wakes.length;
  senderLock = { ok: false, reason: 'no open channel of the sender\'s carries this lock' };
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: W.hash, secret: SECRET });
  check(r.status === 409 && r.data.error === 'sender_channel_closed' && /closing or closed/.test(r.data.reason) && delivered.length === dW && rail._reg().out[W.hash].status === 'locked' && invoices[W.hash].state === 'ACCEPTED', 'direct claim with the sender\'s channel gone: sender_channel_closed, nothing delivered, the lock untouched');
  farInvoices['lnfar-W'] = { payment_hash: W.hash, num_msat: 2_000_000, destination: FAR, preimage: W.pre, fee_msat: 1 };
  const pW = payments.length;
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: W.hash, bolt11: 'lnfar-W' });
  check(r.status === 409 && r.data.error === 'sender_channel_closed' && payments.length === pW && rail._reg().out[W.hash].status === 'locked', 'cross-provider delivery with the sender\'s channel gone: refused, nothing paid');
  senderLock = { error: 'lnd down' };
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: W.hash, bolt11: 'lnfar-W' });
  check(r.status === 503 && r.data.error === 'sender_channel_unknown' && payments.length === pW, 'the sender\'s channel unreadable: 503, nothing paid (never on a guess)');
  senderLock = { ok: true, chan_point: 'ab'.repeat(32) + ':0', active: false, expiration_height: 900_576, height: 900_100, incoming_delta: 10 };   // 0.133.4: the adapter says the running LND's margin (here LND 0.20's 10)
  r = await call('POST', '/push/deliver', { client_pubkey: RECIP, hash: W.hash, bolt11: 'lnfar-W' });
  check(r.status === 200 && r.data.status === 'taken' && wakes.length === wW + 1 && wakes[wW].kind === 'push_taken', 'the lock back on an open channel (the sender merely offline): delivered, TAKEN, the sender woken');
  check(wakes[wW].ms === (900_576 - 900_100 - 10) * 600 * 1000, '0.133.4: the time to open counts to the margin the adapter gives for the running LND (10 on LND 0.20) — not to a fixed figure');
  // 0.113.0 (3): the hold fee is a box setting inside the lock's fee — per million of the amount per day of the window
  const rail3 = createPushRail(Object.assign({}, deps, { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'push3-')), env: { PUSH_KEY_ENABLED: 'true', PUSH_HOLD_FEE_PPM_PER_DAY: '100' } }));
  check(rail3.holdFeeMsat(20_000_000, 72 * 3600) === 6000, 'hold fee 100 ppm/day: 20,000 sats × 100/1e6 × 3 days = 6 sats');
  check(rail3.feeMsat(20_000_000, 72 * 3600) === 41_000 + 6000, 'the lock\'s fee = base + ppm + the hold fee');
  check(rail3.feeMsat(20_000_000, 600) === 41_000 + 2000, 'a 10-minute window counts as one day');
  check(rail.holdFeeMsat(20_000_000, 72 * 3600) === 0 && rail.settings().hold_fee_ppm_per_day === 0 && rail.settings().cltv_margin_blocks === 144, 'unset: no hold fee; settings name both knobs');
  {
    let out = null; const res = {}; const req = { headers: {}, url: '/push/quote?amount_sats=20000' };
    await rail3.handle(req, res, '/push/quote', 'GET', '1.2.3.4', async () => ({}), (r2, data, status) => { out = { data, status: status || 200 }; });
    check(out.data.fee_msat === '47000' && out.data.hold_fee_msat === '6000' && out.data.hold_fee_ppm_per_day === 100, 'the quote carries the hold fee inside fee_msat and names it');
  }

  // ── 8. boot resume ──
  const I = pair('I');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: I.hash, amount_sats: 4000, expiry: nowS() + 72 * 3600 });
  invoices[I.hash].state = 'ACCEPTED'; await advance(4000);
  const rail2 = createPushRail(deps);
  const n = rail2.bootResume();
  check(n === 4 && rail2._reg().out[I.hash].status === 'locked' && rail2._reg().out[H.hash].status === 'locked' && rail2._reg().out[K.hash].status === 'locked' && rail2._reg().out[M.hash].status === 'locked', 'a fresh process resumes the four open locks, H, I, K and M (settled, void, returned, unpaid, burned, taken ones stay put) — got ' + n);
  const s = rail.summary();
  check(s.locked === 4 && s.taken === 4 && s.returned === 3 && s.claims_open === 0, 'summary: 4 locked (H, I, K, M), 4 taken (A, F, N, W), 3 returned/void (B, C, V), no open claims — got ' + JSON.stringify(s));
  check(rail.capability.holder === true && rail.settings().fee_ppm === 2000, 'capability and settings exposed');


  // ── 9. 0.114.0 (Kimi round 2 F2/F3, DP "Fix this hole"): the settle truth and the in-flight guards ──
  // 9a. F3: the direct delivery succeeds, LND refuses the settle → settle_pending with the preimage kept; the retry lands
  const P = pair('P');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: P.hash, amount_sats: 6000, expiry: nowS() + 72 * 3600 });
  invoices[P.hash].state = 'ACCEPTED'; invoices[P.hash].amt_paid_msat = '6013000'; await advance(4000);
  walletPreimage[P.hash] = P.pre; settleFail = { code: 2, message: 'rpc error: unknown invoice state' };
  const wakesBefore = wakes.length;
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: P.hash, secret: SECRET });
  check(r.status === 200 && r.data.ok && r.data.mode === 'direct' && r.data.status === 'settle_pending' && r.data.delivered_msat === '6000000', 'F3: the recipient is paid, LND refused the settle → ok, mode direct, status settle_pending (the page says Taken)');
  check(rail._reg().out[P.hash].status === 'settle_pending' && rail._reg().out[P.hash].preimage === P.pre && invoices[P.hash].state === 'ACCEPTED' && /unknown invoice state/.test(rail._reg().out[P.hash].settle_error), 'the record is settle_pending with the preimage KEPT and the error named; the hold still ACCEPTED (before 0.114.0: recorded taken)');
  await new Promise((r2) => setImmediate(r2));
  check(wakes.length === wakesBefore, 'the sender is not told "taken" before the settle lands');
  await advance(4000);
  check(rail._reg().out[P.hash].status === 'settle_pending' && rail._reg().out[P.hash].settle_tries >= 2, 'the watcher retries the settle while LND still refuses (tries ' + rail._reg().out[P.hash].settle_tries + ')');
  settleFail = null;
  await advance(16000);
  check(rail._reg().out[P.hash].status === 'taken' && invoices[P.hash].state === 'SETTLED' && !rail._reg().out[P.hash].settle_error, 'LND accepts the retry → TAKEN, the hold SETTLED, the error cleared');
  await new Promise((r2) => setImmediate(r2));
  check(wakes.length === wakesBefore + 1 && wakes[wakes.length - 1].kind === 'push_taken', 'the sender is woken on the real settle');
  check(pl.filter((e) => e.kind === 'push_fee' && e.hash === P.hash).length === 1, 'the fee is recorded once');
  r = await call('GET', '/push/status/' + P.hash, null, false);
  check(r.data.status === 'taken', 'status: taken');

  // 9b. F3: the settle fails and LND cancels the hold meanwhile → paid_unsettled (MANUAL ATTENTION), never 'taken'
  const Q9 = pair('Q9');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: Q9.hash, amount_sats: 6000, expiry: nowS() + 72 * 3600 });
  invoices[Q9.hash].state = 'ACCEPTED'; await advance(4000);
  walletPreimage[Q9.hash] = Q9.pre; settleFail = { code: 2, message: 'invoice already canceled' };
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: Q9.hash, secret: SECRET });
  check(r.data.status === 'settle_pending', 'Q9: the settle refused → settle_pending');
  invoices[Q9.hash].state = 'CANCELED'; await advance(4000);
  check(rail._reg().out[Q9.hash].status === 'paid_unsettled' && /MANUAL ATTENTION/.test(rail._reg().out[Q9.hash].end_reason), 'the hold cancelled under a pending settle → paid_unsettled (MANUAL ATTENTION), not taken');
  settleFail = null;

  // 9c. F2 (the holder): the window ends while a direct delivery is in flight → the hold stays; the probe settles it late
  const S9 = pair('S9');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: S9.hash, amount_sats: 6000, expiry: nowS() + 600 });
  invoices[S9.hash].state = 'ACCEPTED'; await advance(4000);
  innerFail[S9.hash] = { tries: 0, answer: { kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', failure: { code: 'F3_HARD_TIMEOUT' } } } };
  const sPay = { payment_hash: S9.hash, status: 'IN_FLIGHT' }; payments.push(sPay);   // LND owns the attempt
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: S9.hash, secret: SECRET });
  check(r.status === 409 && r.data.error === 'in_flight' && rail._reg().out[S9.hash].deliver_inflight_at && rail._reg().out[S9.hash].status === 'locked', 'F2: a direct delivery that hit the hard timeout answers in_flight; the record carries deliver_inflight_at, still locked');
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: S9.hash, secret: SECRET });
  check(r.status === 409 && r.data.error === 'in_flight' && innerFail[S9.hash].tries === 1, 'a second claim meanwhile: in_flight, NO second send');
  await advance(600 * 1000 + 5000);
  check(rail._reg().out[S9.hash].status === 'locked' && invoices[S9.hash].state === 'ACCEPTED', 'the window over with the delivery in flight: the hold is NOT cancelled (before 0.114.0: returned while the inner could still pay)');
  sPay.status = 'SUCCEEDED'; sPay.payment_preimage = S9.pre; sPay.fee_msat = '0';   // LND finishes it late
  await advance(65 * 1000);
  check(rail._reg().out[S9.hash].status === 'taken' && invoices[S9.hash].state === 'SETTLED', 'the probe finds the late success → TAKEN, the hold settled with the preimage');

  // 9c'. the window ends with the delivery in flight and LND then FAILS it → the next window tick returns the sats
  const S9b = pair('S9b');
  await call('POST', '/push/lock', { client_pubkey: SENDER, hash: S9b.hash, amount_sats: 6000, expiry: nowS() + 600 });
  invoices[S9b.hash].state = 'ACCEPTED'; await advance(4000);
  innerFail[S9b.hash] = { tries: 0, answer: { kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', failure: { code: 'F3_HARD_TIMEOUT' } } } };
  const s2Pay = { payment_hash: S9b.hash, status: 'IN_FLIGHT' }; payments.push(s2Pay);
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: S9b.hash, secret: SECRET });
  await advance(600 * 1000 + 5000);
  check(rail._reg().out[S9b.hash].status === 'locked', 'S9b: held through the window end while in flight');
  s2Pay.status = 'FAILED'; s2Pay.failure_reason = 'FAILURE_REASON_TIMEOUT';
  await advance(65 * 1000);
  check(rail._reg().out[S9b.hash].status === 'returned' && invoices[S9b.hash].state === 'CANCELED', 'LND failed the in-flight delivery → the next window tick RETURNS the sats to the sender');

  // 9d. F2/F3 on the claim side (this box as the recipient's provider): the delivery hits the hard timeout → no failed-try count,
  //     the claim window waits, the late success settles the holder's payment
  const T9 = pair('T9');
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: T9.hash, secret: SECRET, amount_sats: 7000, expiry: nowS() + 3600, holder_prefix: FAR.slice(0, 16) });
  check(r.status === 200 && r.data.mode === 'invoice', 'T9: the claim invoice minted');
  innerFail[T9.hash] = { tries: 0, answer: { kind: 'attempt', attempt: { status: 'HARD_TIMEOUT', failure: { code: 'F3_HARD_TIMEOUT' } } } };
  const tPay = { payment_hash: T9.hash, status: 'IN_FLIGHT' }; payments.push(tPay);
  invoices[T9.hash].state = 'ACCEPTED'; invoices[T9.hash].amt_paid_msat = '7000000';
  await advance(30 * 1000);
  check(rail._reg().in[T9.hash].status === 'accepted' && innerFail[T9.hash].tries === 1 && rail._reg().in[T9.hash].deliver_inflight_at && !rail._reg().in[T9.hash].inner_fails, 'the claim: ONE send, then the hard timeout → deliver_inflight_at, no failed-try counted, no second send over 30 s (tries ' + innerFail[T9.hash].tries + ')');
  await advance(15 * 60 * 1000 + 5000);
  check(rail._reg().in[T9.hash].status === 'accepted' && invoices[T9.hash].state === 'ACCEPTED', 'the claim window over with the delivery in flight: the holder\'s payment is NOT cancelled');
  tPay.status = 'SUCCEEDED'; tPay.payment_preimage = T9.pre; tPay.value_msat = '7000000';
  await advance(65 * 1000);
  check(rail._reg().in[T9.hash].status === 'settled' && invoices[T9.hash].state === 'SETTLED' && innerFail[T9.hash].tries === 1, 'the probe finds the late success → the holder\'s payment SETTLED with the wallet\'s preimage; still one send');
  check(pl.some((e) => e.kind === 'hold_fee' && e.hash === T9.hash && e.moved_msat === 7000000), 'PL: the claim recorded on the real settle');

  // 9e. F3 on the claim side: the inner succeeds, the settle is refused → settle_pending; the retry lands
  const U2 = pair('U2');
  walletPreimage[U2.hash] = U2.pre;
  r = await call('POST', '/push/claim', { client_pubkey: RECIP, hash: U2.hash, secret: SECRET, amount_sats: 7000, expiry: nowS() + 3600, holder_prefix: FAR.slice(0, 16) });
  settleFail = { code: 2, message: 'rpc error: unknown invoice state' };
  invoices[U2.hash].state = 'ACCEPTED'; invoices[U2.hash].amt_paid_msat = '7000000';
  await advance(4000);
  check(rail._reg().in[U2.hash].status === 'settle_pending' && rail._reg().in[U2.hash].preimage === U2.pre && invoices[U2.hash].state === 'ACCEPTED', 'the claim delivered, the settle refused → settle_pending with the preimage kept (before 0.114.0: recorded settled)');
  const sentBefore = delivered.filter((d) => d.hashHex === U2.hash).length;
  settleFail = null;
  await advance(20000);
  check(rail._reg().in[U2.hash].status === 'settled' && invoices[U2.hash].state === 'SETTLED' && delivered.filter((d) => d.hashHex === U2.hash).length === sentBefore, 'the retry settles the holder\'s payment — the inner delivery was NOT repeated');

  // 9f. boot: settle_pending records resume their watchers
  const rail9 = createPushRail(deps);
  const n3 = rail9.bootResume();
  check(n3 >= 4, 'a fresh process resumes the open locks (got ' + n3 + ')');


  // ── 10. 0.116.0 (Kimi round 2 F4/F6, DP "Both. Agreed."): the claimant's proof; a second proven claimant replaces an
  //       unpaid claim; a key whose claim burned after an open waits 24 h; the canceled claim invoice deleted from LND ──
  const logsP = [], deletes = []; let deleteAnswer = {};
  const proofCheck = (fields, action, clientPk, recordId) => (fields && fields.node_pubkey === clientPk && fields.signature === 'proof:' + action + ':' + recordId) ? { ok: true } : { ok: false, code: (fields && fields.signature) ? 'bad_signature' : 'signature required', status: 401 };
  const sha = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
  const proofFor = (action, pk, recordId) => ({ node_pubkey: pk, nonce: 'n'.repeat(64), signature: 'proof:' + action + ':' + recordId });
  const depsP = Object.assign({}, deps, { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'push-p-')), log: (m) => logsP.push(String(m)), proofCheck, lndDelete: async (p) => { deletes.push(p); return deleteAnswer; } });
  const railP = createPushRail(depsP);
  const callP = async (method, pathname, body, auth = true) => {
    let out = null; const res = {}; const req = { headers: auth ? { 'x-adapter-secret': 'tok' } : {}, url: pathname };
    await railP.handle(req, res, pathname.split('?')[0], method, '1.2.3.4', async () => body, (r, data, status) => { out = { data, status: status || 200 }; });
    return out;
  };
  const OTHER = '02' + 'ee'.repeat(32); const OTHER2 = '02' + 'ef'.repeat(32); connected.add(OTHER); connected.add(OTHER2);   // the squatters are connected peers here
  // 10a. the claim needs the claimant's proof — over the hash, the key, the secret's digest and the cross-provider fields
  const X1 = pair('X1'); walletPreimage[X1.hash] = X1.pre;
  const claimRec = (hash, pk, secret, amt, exp, hp) => 'claim:' + hash + ':' + pk + ':' + sha(secret) + ':' + (amt || 0) + ':' + (exp || 0) + ':' + (hp || '');
  const expX = nowS() + 3600;
  r = await callP('POST', '/push/claim', { client_pubkey: RECIP, hash: X1.hash, secret: SECRET, amount_sats: 7000, expiry: expX, holder_prefix: FAR.slice(0, 16) });
  check(r.status === 401 && /signature required/.test(r.data.error), 'F4: a claim without the proof → 401');
  r = await callP('POST', '/push/claim', Object.assign({ client_pubkey: RECIP, hash: X1.hash, secret: SECRET, amount_sats: 7000, expiry: expX, holder_prefix: FAR.slice(0, 16) }, proofFor('push-claim', RECIP, claimRec(X1.hash, RECIP, 'ff'.repeat(32), 7000, expX, FAR.slice(0, 16)))));
  check(r.status === 401 && /bad_signature/.test(r.data.error), 'F4: a proof over another secret → 401 (the record binds the secret\'s digest)');
  r = await callP('POST', '/push/claim', Object.assign({ client_pubkey: RECIP, hash: X1.hash, secret: SECRET, amount_sats: 7000, expiry: expX, holder_prefix: FAR.slice(0, 16) }, proofFor('push-claim', RECIP, claimRec(X1.hash, RECIP, SECRET, 7000, expX, FAR.slice(0, 16)))));
  check(r.status === 200 && r.data.ok && r.data.mode === 'invoice', 'F4: the proven claim mints the claim invoice');
  const bolt11X = r.data.bolt11;
  // the claim-status read: the proof in the query
  r = await callP('GET', '/push/claim-status/' + X1.hash + '?client_pubkey=' + RECIP, null);
  check(r.status === 401, 'F4: claim-status without the proof → 401');
  const csq = proofFor('push-claim-status', RECIP, 'claim-status:' + X1.hash + ':' + RECIP);
  r = await callP('GET', '/push/claim-status/' + X1.hash + '?client_pubkey=' + RECIP + '&node_pubkey=' + csq.node_pubkey + '&nonce=' + csq.nonce + '&signature=' + encodeURIComponent(csq.signature), null);
  check(r.status === 200 && r.data.status === 'reserved', 'F4: claim-status with the proof in the query → the record');
  // 10b. F6: a second PROVEN claimant replaces the unpaid claim — the same invoice, the record now the second one's
  r = await callP('POST', '/push/claim', Object.assign({ client_pubkey: OTHER, hash: X1.hash, secret: 'ab'.repeat(32), amount_sats: 7000, expiry: expX, holder_prefix: FAR.slice(0, 16) }, proofFor('push-claim', OTHER, claimRec(X1.hash, OTHER, 'ab'.repeat(32), 7000, expX, FAR.slice(0, 16)))));
  check(r.status === 200 && r.data.ok && r.data.bolt11 === bolt11X && railP._reg().in[X1.hash].client_pubkey === OTHER && railP._reg().in[X1.hash].secret === 'ab'.repeat(32), 'F6: a second proven claimant replaces the unpaid claim — the same invoice, the record is now its');
  r = await callP('GET', '/push/claim-status/' + X1.hash + '?client_pubkey=' + RECIP + '&node_pubkey=' + csq.node_pubkey + '&nonce=' + csq.nonce + '&signature=' + encodeURIComponent(csq.signature), null);
  check(r.status === 403, 'the first claimant\'s status read is now "not yours"');
  // the holder pays → the record belongs to its claimant until it ends
  invoices[X1.hash].state = 'ACCEPTED'; invoices[X1.hash].amt_paid_msat = '7000000';
  r = await callP('POST', '/push/claim', Object.assign({ client_pubkey: RECIP, hash: X1.hash, secret: SECRET, amount_sats: 7000, expiry: expX, holder_prefix: FAR.slice(0, 16) }, proofFor('push-claim', RECIP, claimRec(X1.hash, RECIP, SECRET, 7000, expX, FAR.slice(0, 16)))));
  check(r.status === 409 && r.data.error === 'claimed', 'once the holder has paid, another claimant is refused (claimed)');
  // 10c. F6: the delivery to the squatter burns (no preimage for its secret) after an open → that key is blocked 24 h for
  //      claims that need an open; the canceled invoice is deleted so the hash can be claimed here again
  rxAnswer = { ok: true, mode: 'open', fee_msat: '2000', receivable_msat: '0', min_msat: '1000' };
  const X2 = pair('X2'); const expX2 = nowS() + 3600;
  r = await callP('POST', '/push/claim', Object.assign({ client_pubkey: OTHER, hash: X2.hash, secret: 'ab'.repeat(32), amount_sats: 7000, expiry: expX2, holder_prefix: FAR.slice(0, 16) }, proofFor('push-claim', OTHER, claimRec(X2.hash, OTHER, 'ab'.repeat(32), 7000, expX2, FAR.slice(0, 16)))));
  check(r.status === 200 && railP._reg().in[X2.hash].rx_mode === 'open', 'a squatter\'s claim that will need a channel open is minted (the open is kept — a new wallet needs it)');
  deletes.length = 0; deleteAnswer = {};
  invoices[X2.hash].state = 'ACCEPTED'; invoices[X2.hash].amt_paid_msat = '7000000';
  await advance(5000);
  check(railP._reg().in[X2.hash].status === 'burned' && railP._reg().in[X2.hash].end_code === 'recipient_refused' && invoices[X2.hash].state === 'CANCELED', 'the delivery burns (the squatter has no preimage) — the holder\'s payment fails back');
  check(deletes.length === 1 && deletes[0] === '/v1/invoices?invoice_hash=' + X2.hash && railP._reg().in[X2.hash].invoice_deleted === true && railP.capability.delete_canceled === true, 'F6: the canceled claim invoice is DELETED from LND (DeleteCanceledInvoice) — the hash can be claimed here again');
  const X3 = pair('X3'); const expX3 = nowS() + 3600;
  r = await callP('POST', '/push/claim', Object.assign({ client_pubkey: OTHER, hash: X3.hash, secret: 'ab'.repeat(32), amount_sats: 7000, expiry: expX3, holder_prefix: FAR.slice(0, 16) }, proofFor('push-claim', OTHER, claimRec(X3.hash, OTHER, 'ab'.repeat(32), 7000, expX3, FAR.slice(0, 16)))));
  check(r.status === 429 && r.data.error === 'claim_open_blocked', 'F6: the same key\'s next claim that needs an open is refused for 24 h (claim_open_blocked)');
  rxAnswer = { ok: true, mode: 'channel', fee_msat: '0', receivable_msat: '50000000', min_msat: '1000' };
  r = await callP('POST', '/push/claim', Object.assign({ client_pubkey: OTHER, hash: X3.hash, secret: 'ab'.repeat(32), amount_sats: 7000, expiry: expX3, holder_prefix: FAR.slice(0, 16) }, proofFor('push-claim', OTHER, claimRec(X3.hash, OTHER, 'ab'.repeat(32), 7000, expX3, FAR.slice(0, 16)))));
  check(r.status === 200, 'a claim that needs no open is not blocked');
  // the real recipient claims the burned-then-deleted hash: LND no longer holds the canceled invoice → a fresh mint
  delete invoices[X2.hash]; walletPreimage[X2.hash] = X2.pre;
  r = await callP('POST', '/push/claim', Object.assign({ client_pubkey: RECIP, hash: X2.hash, secret: SECRET, amount_sats: 7000, expiry: expX2, holder_prefix: FAR.slice(0, 16) }, proofFor('push-claim', RECIP, claimRec(X2.hash, RECIP, SECRET, 7000, expX2, FAR.slice(0, 16)))));
  check(r.status === 200 && r.data.ok && railP._reg().in[X2.hash].client_pubkey === RECIP && railP._reg().in[X2.hash].status === 'reserved', 'the real recipient claims the hash after the squat (a fresh invoice)');
  // a key that cannot delete: the gap logged once, the claim stays claim_expired as before
  deleteAnswer = { code: 2, message: 'permission denied', details: [] }; deletes.length = 0;
  const X4 = pair('X4'); const expX4 = nowS() + 3600;
  rxAnswer = { ok: true, mode: 'open', fee_msat: '2000', receivable_msat: '0', min_msat: '1000' };
  r = await callP('POST', '/push/claim', Object.assign({ client_pubkey: OTHER2, hash: X4.hash, secret: 'ab'.repeat(32), amount_sats: 7000, expiry: expX4, holder_prefix: FAR.slice(0, 16) }, proofFor('push-claim', OTHER2, claimRec(X4.hash, OTHER2, 'ab'.repeat(32), 7000, expX4, FAR.slice(0, 16)))));
  invoices[X4.hash].state = 'ACCEPTED'; invoices[X4.hash].amt_paid_msat = '7000000';
  await advance(5000);
  check(railP._reg().in[X4.hash].status === 'burned' && deletes.length === 1 && railP.capability.delete_canceled === false && logsP.some((m) => /lacks \/lnrpc\.Lightning\/DeleteCanceledInvoice/.test(m)), 'a key without DeleteCanceledInvoice: the gap logged, the burn as before');
  rxAnswer = { ok: true, mode: 'channel', fee_msat: '0', receivable_msat: '50000000', min_msat: '1000' };
  // 10d. the deliver ask carries the claimant's proof over the invoice it hands over
  const X5 = pair('X5');
  await callP('POST', '/push/lock', { client_pubkey: SENDER, hash: X5.hash, amount_sats: 9000, expiry: nowS() + 72 * 3600 });
  invoices[X5.hash].state = 'ACCEPTED'; await advance(4000);
  farInvoices['lnfar-X5'] = { payment_hash: X5.hash, num_msat: 9_000_000, destination: FAR, preimage: X5.pre, fee_msat: 10 };
  r = await callP('POST', '/push/deliver', { client_pubkey: RECIP, hash: X5.hash, bolt11: 'lnfar-X5' });
  check(r.status === 401, 'F4: a delivery ask without the proof → 401');
  r = await callP('POST', '/push/deliver', Object.assign({ client_pubkey: RECIP, hash: X5.hash, bolt11: 'lnfar-X5' }, proofFor('push-deliver', RECIP, 'deliver:' + X5.hash + ':' + RECIP + ':' + sha('lnfar-x5'))));
  check(r.status === 200 && r.data.status === 'taken', 'F4: the proven delivery ask (the record binds the invoice, lowercased) → delivered, TAKEN');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
