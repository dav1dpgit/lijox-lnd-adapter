// 0.163.2 — THE ADAPTER'S OWN PAYMENT MUST END BEFORE THE PAYMENT IT IS PAID FROM, AND A HELD PART IS NOT SENT BACK BY
// THE CLOCK WHILE THE BLOCKS CAN BE READ — as written in lij-adapter.js. The functions are lifted out of the adapter's
// own source and run with stand-ins for what they touch (the way of jit-arrived.test.js). Every order of part B ends on
// two figures: what the node paid out, what it collected.
//   node own-payment-end.test.js
//
//   A  the rule: ownPaymentEndsTooLate and its setting
//   B  the held parts (jitInflight): a wallet that answers late, in every order, by the clock and by the blocks
//   C  the replay to a wallet that was away (trampolineForwardHeld): no payment of the adapter's own that ends too late
//   D  the source: where the rule stands in the opening, and that it opens, pays and parks nothing
//   E  (0.163.5) the held parts: the block height comes from LND at every check; the adapter's own payment is looked up
//      by its hash on every page of LND's payment list; one check runs at a time. The stand-in is LND alone
//      (/v1/getinfo gives the height, /v1/payments the list, paged as LND pages it); the clock is counted.
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'lij-adapter.js'), 'utf8');
let fails = 0;
const ok = (m) => console.log('  ok · ' + m);
const check = (cond, m, extra) => { if (!cond) { fails++; console.log('FAIL · ' + m + (extra ? ' — ' + extra : '')); } else ok(m); };
const lift = (re, name) => { const m = src.match(re); if (!m) { fails++; console.log('FAIL · cannot find ' + name + ' in lij-adapter.js'); return ''; } return m[0]; };
const quiet = { log() {}, warn() {}, error() {} };

const RULE = lift(/\/\/ ── the own-payment end rule \(0\.163\.2[\s\S]*?\/\/ ── end of the own-payment end rule/, 'the rule block');
const rule = (env) => new Function('process', RULE + '\n; return { ownPaymentEndsTooLate, OWN_PAYMENT_MIN_GAP_BLOCKS };')({ env: env || {} });

// ── A. the rule ──
{
  const r = rule();
  check(r.OWN_PAYMENT_MIN_GAP_BLOCKS === 34, 'A1 with no setting the least distance is 34 blocks');
  check(r.ownPaymentEndsTooLate(900100, 900134) === false && r.ownPaymentEndsTooLate('900100', '900134') === false, 'A2 34 blocks apart: in time (numbers or their text)');
  check(r.ownPaymentEndsTooLate(900100, 900133) === true, 'A3 33 blocks apart: too late');
  check(r.ownPaymentEndsTooLate(900100, 900100) === true && r.ownPaymentEndsTooLate(900100, 900090) === true, 'A4 the own payment ending at, or above, the block where the held part goes back: too late');
  check(r.ownPaymentEndsTooLate(900100, 900161) === false && r.ownPaymentEndsTooLate(900100, 900225) === false, 'A5 what an honest payment leaves (61 on an invoice\'s route, 125 on an offer\'s): in time');
  check(r.ownPaymentEndsTooLate(0, 900161) === false && r.ownPaymentEndsTooLate(900100, 0) === false && r.ownPaymentEndsTooLate(undefined, undefined) === false && r.ownPaymentEndsTooLate('x', 'y') === false, 'A6 a height that cannot be read decides nothing');
  const s = rule({ LSPS2_OWN_PAYMENT_MIN_GAP_BLOCKS: '50' });
  check(s.OWN_PAYMENT_MIN_GAP_BLOCKS === 50 && s.ownPaymentEndsTooLate(900100, 900149) === true && s.ownPaymentEndsTooLate(900100, 900150) === false, 'A7 the operator\'s setting is the distance');
  check(rule({ LSPS2_OWN_PAYMENT_MIN_GAP_BLOCKS: 'abc' }).OWN_PAYMENT_MIN_GAP_BLOCKS === 34 && rule({ LSPS2_OWN_PAYMENT_MIN_GAP_BLOCKS: '-5' }).OWN_PAYMENT_MIN_GAP_BLOCKS === 34, 'A8 a setting that is no number, or below zero: 34');
  const z = rule({ LSPS2_OWN_PAYMENT_MIN_GAP_BLOCKS: '0' });
  check(z.OWN_PAYMENT_MIN_GAP_BLOCKS === 0 && z.ownPaymentEndsTooLate(900100, 900100) === false && z.ownPaymentEndsTooLate(900100, 900099) === true, 'A9 the setting 0 still refuses an own payment that ends above the block where the held part goes back');
}

// ── B. the held parts ──
const HELD = (() => { const a = src.indexOf('const jitInflight = new Map();'), b = src.indexOf('setInterval(() => { jitInflightTick()'); if (a < 0 || b < a) { fails++; console.log('FAIL · cannot find the held-parts block'); return ''; } return src.slice(a, b); })();
const X = 500000, HASH = 'ab'.repeat(32), PRE = 'cd'.repeat(32);
const PARTS = [{ chan_id: '1', htlc_id: '7' }, { chan_id: '2', htlc_id: '9' }];
function heldWorld() {
  const W = { now: 1800000000000, tip: 982000, payments: [], writes: [], asked: [], listAnswer: null, listThrows: null, infoFails: false, silentOn: null, waiting: [] };
  // THE STAND-IN LND. /v1/getinfo: the height (none when W.tip is zero; an error when W.infoFails). /v1/payments: the list,
  // oldest first in W.payments, paged backwards by index as LND v0.21.8 pages it (reversed, max_payments, index_offset).
  // W.silentOn = '/v1/payments': a request to that path gets no answer until W.answerAll() — the answer is then what
  // LND holds at that moment. W.listThrows: the connection fails with that text. W.listAnswer: that body, as data.
  W.answerAll = () => { const w = W.waiting; W.waiting = []; for (const f of w) f(); };
  W.lnd = (p) => {
    W.asked.push(p);
    if (W.silentOn && p.startsWith(W.silentOn)) return new Promise((res, rej) => W.waiting.push(() => W.answer(p).then(res, rej)));
    return W.answer(p);
  };
  W.answer = async (p) => {
    if (p.startsWith('/v1/getinfo')) { if (W.infoFails) throw new Error('LND REST answer cut off (aborted)'); return W.tip > 0 ? { block_height: W.tip } : {}; }
    if (!p.startsWith('/v1/payments?')) throw new Error('the stand-in LND has no answer for ' + p);
    if (W.listThrows) throw new Error(W.listThrows);
    if (W.listAnswer) return W.listAnswer;
    const q = new URL('http://x' + p).searchParams; const max = Number(q.get('max_payments') || 100), off = Number(q.get('index_offset') || 0);
    let all = W.payments.map((x, i) => Object.assign({ payment_index: String(i + 1) }, x));
    if (off > 0) all = all.filter((x) => Number(x.payment_index) < off);
    all = all.slice(-max);
    return { payments: all, first_index_offset: all.length ? all[0].payment_index : '0', last_index_offset: all.length ? all[all.length - 1].payment_index : '0' };
  };
  W.api = new Function('W', 'Date', 'console', 'Buffer', 'REAL_LOOKUP', `
    const htlcInterceptor = { getCounters: () => ({ _lastWrite: (r) => W.writes.push(r) }) };
    const pendingHtlcsForOfflineWallets = new Map(), promiseByPaymentHash = new Map(), pendingJitBuys = new Map(), resolvedHtlcHashes = new Set();
    const SM = { emit() {} }, jitGuard = { settle() {}, fail() {} };
    const jitHeldPaid = () => {}, jitHeldFailed = () => {}, plRecord = () => {}, leaseTouch = () => {}, cancelHtlcWatchdog = () => {}, attemptJournalWrite = () => {};
    let trampolineForwardsSucceeded = 0, trampolineForwardsFailed = 0, offlineHtlcsSettled = 0, offlineHtlcsFailed = 0;
    const lndGet = async (p) => W.lnd(String(p));
    const lijDelegate = { _test: { lookupPaymentByHash: REAL_LOOKUP } };
    ${HELD}
    return { park: (o) => jitInflightPark(o), tick: () => jitInflightTick(), map: jitInflight };
  `)(W, { now: () => W.now }, quiet, Buffer, require('./delegate.js')._test.lookupPaymentByHash);
  return W;
}
// one order: the part's auto_fail_height and the own payment's end, both as blocks above the tip at the start; then steps
async function order({ autoFailIn, ownEndsIn, tipKnown, steps }) {
  const W = heldWorld(); const t0 = W.tip; if (tipKnown === false) W.tip = 0;
  W.api.park({ hash: HASH, circuits: PARTS, forwardAmountMsat: X * 1000, autoFailHeight: autoFailIn === null ? 0 : t0 + autoFailIn, why: 'hard timeout' });
  W.payments = [{ payment_hash: HASH, status: 'IN_FLIGHT' }];
  let blocks = 0, wallet = 'silent';
  for (const s of steps) {
    W.now += (s.min || 0) * 60000; blocks += (s.blocks || 0); if (tipKnown !== false) W.tip = t0 + blocks;
    if (s.wallet === 'takes') { if (blocks >= ownEndsIn) { wallet = 'too late'; W.payments = [{ payment_hash: HASH, status: 'FAILED', failure_reason: 'FAILURE_REASON_TIMEOUT' }]; } else { wallet = 'took it'; W.payments = [{ payment_hash: HASH, status: 'SUCCEEDED', payment_preimage: PRE }]; } }
    if (s.wallet === 'refuses') { wallet = 'refused'; W.payments = [{ payment_hash: HASH, status: 'FAILED', failure_reason: 'FAILURE_REASON_INCORRECT_PAYMENT_DETAILS' }]; }
    await W.api.tick();
  }
  const settled = W.writes.filter((w) => w.action === 'SETTLE').length, back = W.writes.filter((w) => w.action === 'FAIL').length;
  return { paid: wallet === 'took it' ? X : 0, collected: settled === PARTS.length ? X : 0, settled, back, held: W.api.map.size > 0 };
}
const fig = (r) => `paid out ${r.paid}, collected ${r.collected}, ${r.settled} settled, ${r.back} sent back${r.held ? ', still held' : ''}`;
async function partB() {
  let r = await order({ autoFailIn: 100, ownEndsIn: 39, steps: [{ min: 2, wallet: 'takes' }] });
  check(r.paid === X && r.collected === X && r.back === 0, 'B1 the wallet takes the payment after 2 minutes: paid out and collected', fig(r));
  r = await order({ autoFailIn: 100, ownEndsIn: 39, steps: [{ min: 2, wallet: 'refuses' }] });
  check(r.paid === 0 && r.collected === 0 && r.back === 2 && !r.held, 'B2 the wallet refuses after 2 minutes: nothing paid, both parts sent back', fig(r));
  r = await order({ autoFailIn: 100, ownEndsIn: 39, steps: [{ min: 359, blocks: 35 }] });
  check(r.held && r.back === 0 && r.settled === 0, 'B3 silent for 5 h 59 min: the parts are still held', fig(r));
  r = await order({ autoFailIn: 100, ownEndsIn: 39, steps: [{ min: 361, blocks: 36 }] });
  check(r.held && r.back === 0 && r.settled === 0, 'B4 silent for 6 h 1 min WITH THE BLOCKS KNOWN: the parts are still held (until 0.163.2 they were sent back here)', fig(r));
  r = await order({ autoFailIn: 100, ownEndsIn: 39, steps: [{ min: 361, blocks: 36 }, { min: 1, wallet: 'takes' }] });
  check(r.paid === X && r.collected === X && r.back === 0, 'B5 … and a wallet that takes the payment after those six hours: paid out AND collected', fig(r));
  r = await order({ autoFailIn: 100, ownEndsIn: 39, steps: [{ min: 300, blocks: 30 }, { min: 100, blocks: 10, wallet: 'takes' }] });
  check(r.paid === 0 && r.collected === 0 && r.back === 2, 'B6 a wallet that tries after its own block limit has passed: too late for it — nothing paid, the parts sent back', fig(r));
  r = await order({ autoFailIn: 100, ownEndsIn: 39, steps: [{ min: 960, blocks: 96 }] });
  check(r.held && r.back === 0, 'B7 the blocks decide: 4 blocks below the part\'s auto_fail_height the parts are still held', fig(r));
  r = await order({ autoFailIn: 100, ownEndsIn: 39, steps: [{ min: 970, blocks: 97 }] });
  check(!r.held && r.back === 2 && r.paid === 0, 'B8 … and 3 blocks below it they are sent back (LND would do so itself 3 blocks on)', fig(r));
  r = await order({ autoFailIn: 100, ownEndsIn: 39, tipKnown: false, steps: [{ min: 359 }] });
  check(r.held && r.back === 0, 'B9 LND gives no block height: held for 5 h 59 min', fig(r));
  r = await order({ autoFailIn: 100, ownEndsIn: 39, tipKnown: false, steps: [{ min: 361 }] });
  check(r.held && r.back === 0, 'B10 … and STILL HELD after six hours: the part states its block limit, so the clock does not send it back (LND does so itself at that block)', fig(r));
  r = await order({ autoFailIn: 100, ownEndsIn: 39, tipKnown: false, steps: [{ min: 361 }, { min: 1, wallet: 'takes' }] });
  check(r.paid === X && r.collected === X && r.back === 0, 'B10b … and a wallet that takes the payment then: paid out AND collected', fig(r));
  r = await order({ autoFailIn: null, ownEndsIn: 39, steps: [{ min: 361, blocks: 36 }] });
  check(!r.held && r.back === 2, 'B11 a record that states no auto_fail_height: the six hours apply to it too', fig(r));
}

// ── E. the held parts: the height from LND at every check, the payment by its hash, one check at a time ──
const settles = (W) => W.writes.filter((w) => w.action === 'SETTLE').length, backs = (W) => W.writes.filter((w) => w.action === 'FAIL').length;
const asks = (W, path) => W.asked.filter((p) => p.startsWith(path)).length;
function heldOne(autoFailIn) {
  const W = heldWorld();
  W.api.park({ hash: HASH, circuits: PARTS, forwardAmountMsat: X * 1000, autoFailHeight: W.tip + (autoFailIn || 100), why: 'hard timeout' });
  W.payments = [{ payment_hash: HASH, status: 'IN_FLIGHT' }];
  return W;
}
const TOOK = () => [{ payment_hash: HASH, status: 'SUCCEEDED', payment_preimage: PRE }];
async function partE() {
  // E1–E2: what LND is asked at a check
  {
    const W = heldOne();
    await W.api.tick(); await W.api.tick();
    check(asks(W, '/v1/getinfo') === 2, 'E1 two checks with a part held: LND is asked for the block height at each', JSON.stringify(W.asked.map((p) => p.slice(0, 14))));
    const q = W.asked.find((p) => p.startsWith('/v1/payments?')) || '';
    check(/reversed=true/.test(q) && /index_offset=/.test(q) && !/creation_date_start=/.test(q), 'E2 the payment list is asked for backwards, by page, with no date limit', q);
  }
  // E3: 700 payments made after the held one; the wallet has taken it
  {
    const W = heldOne(); const t = Math.floor(W.now / 1000);
    W.payments = [{ payment_hash: HASH, status: 'SUCCEEDED', payment_preimage: PRE, creation_date: String(t) }];
    for (let i = 0; i < 700; i++) W.payments.push({ payment_hash: (i + 1).toString(16).padStart(64, '0'), status: 'SUCCEEDED', creation_date: String(t + 1 + i) });
    await W.api.tick();
    check(settles(W) === PARTS.length && backs(W) === 0 && W.api.map.size === 0, 'E3 700 newer payments on LND\'s list: the payment the wallet took is found — both parts collected', settles(W) + ' settled, ' + backs(W) + ' sent back');
    check(asks(W, '/v1/payments?') >= 2, 'E3b … on a later page of the list');
  }
  // E4: the payment began two hours earlier than the record (LND called it in flight), 700 payments ago
  {
    const W = heldWorld(); const t = Math.floor(W.now / 1000);
    W.payments = [{ payment_hash: HASH, status: 'SUCCEEDED', payment_preimage: PRE, creation_date: String(t - 7200) }];
    for (let i = 0; i < 700; i++) W.payments.push({ payment_hash: (i + 1).toString(16).padStart(64, '0'), status: 'SUCCEEDED', creation_date: String(t - 7100 + i * 10) });
    W.api.park({ hash: HASH, circuits: PARTS, forwardAmountMsat: X * 1000, autoFailHeight: W.tip + 100, why: 'rejected as in flight: payment is in transition' });
    await W.api.tick();
    check(settles(W) === PARTS.length && backs(W) === 0 && W.api.map.size === 0, 'E4 a payment that began two hours before the record was made, 700 payments ago: found — both parts collected', settles(W) + ' settled, ' + backs(W) + ' sent back');
  }
  // E5–E6: the list cannot be read (an LND error answer, as data): nothing is decided; the blocks still decide
  {
    const W = heldOne(); const t0 = W.tip;
    W.listAnswer = { code: 2, message: 'the RPC server is in the process of starting up, but not yet ready to accept calls', details: [] };
    W.now += 361 * 60000; W.tip = t0 + 36; await W.api.tick();
    check(W.api.map.size === 1 && W.writes.length === 0, 'E5 LND answers the list with an error, six hours on: nothing decided, the parts still held');
    W.tip = t0 + 97; await W.api.tick();
    check(W.api.map.size === 0 && backs(W) === 2, 'E6 … and 3 blocks below the part\'s auto_fail_height they are sent back');
  }
  // E7–E8: the height cannot be read at one check, six hours on
  {
    const W = heldOne(); const t0 = W.tip;
    W.now += 361 * 60000; W.tip = t0 + 36; W.infoFails = true; await W.api.tick();
    check(W.api.map.size === 1 && W.writes.length === 0, 'E7 the height cannot be read at one check, six hours on: the parts are still held');
    W.infoFails = false; W.payments = TOOK(); await W.api.tick();
    check(settles(W) === 2 && backs(W) === 0, 'E8 … and the wallet that takes the payment then is paid AND collected from');
  }
  // E9: two checks begun at the same moment
  {
    const W = heldOne();
    const a = W.api.tick(), b = W.api.tick(); await a; await b;
    check(asks(W, '/v1/getinfo') === 1, 'E9 two checks begun at the same moment: one runs (LND is asked for the height once)', String(asks(W, '/v1/getinfo')));
    await W.api.tick();
    check(asks(W, '/v1/getinfo') === 2, 'E9b … and the check after it runs');
  }
  // E10–E12: LND leaves the list request of one check unanswered; the wallet has taken the payment
  {
    const W = heldOne(); W.payments = TOOK(); W.silentOn = '/v1/payments';
    const first = W.api.tick(); await new Promise((r) => setImmediate(r));
    check(asks(W, '/v1/payments?') === 1 && W.writes.length === 0, 'E10 a check whose list request LND leaves unanswered: nothing decided yet');
    W.silentOn = null; W.now += 119000; await W.api.tick();
    check(asks(W, '/v1/getinfo') === 1 && W.writes.length === 0, 'E10b 1 min 59 s on: no second check has begun');
    W.now += 2000; await W.api.tick();
    check(settles(W) === 2 && backs(W) === 0 && W.api.map.size === 0, 'E11 2 min 1 s on: the next check runs — the wallet took the payment, both parts collected', settles(W) + ' settled');
    W.answerAll(); await first;
    check(settles(W) === 2 && backs(W) === 0, 'E12 … and when LND answers the first check at last, nothing is written a second time', settles(W) + ' settled, ' + backs(W) + ' sent back');
  }
  // E13: a connection error whose text holds the figures 403 (an LND REST port 8403) does not switch the look-up off
  {
    const W = heldOne(); W.listThrows = 'connect ECONNREFUSED 127.0.0.1:8403';
    await W.api.tick();
    W.listThrows = null; W.payments = TOOK(); await W.api.tick();
    check(settles(W) === 2 && backs(W) === 0, 'E13 a connection error with the figures 403 in its text: the next check still looks the payment up — both parts collected', settles(W) + ' settled');
  }
  // E14: LND says the list is not in the macaroon: the look-up is off from then on, and the blocks still decide
  {
    const W = heldOne(); const t0 = W.tip;
    W.listAnswer = { code: 7, message: 'permission denied', details: [] };
    await W.api.tick(); const listAsks = asks(W, '/v1/payments?');
    W.tip = t0 + 50; await W.api.tick();
    check(asks(W, '/v1/payments?') === listAsks && W.api.map.size === 1, 'E14 LND answers "permission denied" for the list: the list is not asked for again, the parts stay held');
    W.tip = t0 + 97; await W.api.tick();
    check(backs(W) === 2 && W.api.map.size === 0, 'E14b … and 3 blocks below the part\'s auto_fail_height they are sent back');
  }
  // E15: LND does not list the payment (it has not taken the send yet); later it lists it, taken by the wallet
  {
    const W = heldOne(); W.payments = [];
    await W.api.tick(); W.now += 361 * 60000; W.tip += 36; await W.api.tick();
    check(W.api.map.size === 1 && W.writes.length === 0, 'E15 LND lists no payment with this hash, six hours on: nothing decided, the parts still held');
    W.payments = TOOK(); await W.api.tick();
    check(settles(W) === 2 && backs(W) === 0, 'E15b … and when LND lists it, taken by the wallet: both parts collected');
  }
}

// ── C. the replay to a wallet that was away ──
const TFH = lift(/async function trampolineForwardHeld\(held, paymentHashHex, invSec\) \{[\s\S]*?\n\}\n/, 'trampolineForwardHeld');
const ARR = lift(/\/\/ ── the arrived-amount rule \(0\.130\.1\)[\s\S]*?\/\/ ── end of the arrived-amount rule/, 'the arrived-amount rule block');
function replayWorld(o) {
  const w = { sends: [], parked: [], logs: [], pending: new Map() };
  const con = { log: (...a) => w.logs.push(a.join(' ')), warn: (...a) => w.logs.push(a.join(' ')), error: (...a) => w.logs.push(a.join(' ')) };
  w.fn = new Function('process', 'console', 'SM', 'CONFIG', 'lndGet', 'sendToRouteV2Hard', 'routerClient', 'jitInflightPark', 'resolvedHtlcHashes', 'pendingHtlcsForOfflineWallets', 'LOCAL_PUBKEY', 'Buffer',
    'let trampolineForwardsAttempted = 0, trampolineForwardsSucceeded = 0, trampolineForwardsFailed = 0, offlineHtlcsSettled = 0, offlineHtlcsFailed = 0;\n' + RULE + '\n' + ARR + '\n' + TFH + '\n; return trampolineForwardHeld;')(
    { env: {} }, con, { emit() {} }, { lsps2: { sendtoroute_timeout_ms: 1000 } }, async () => ({ block_height: o.tip }),
    async (client, hash, route) => { w.sends.push(route); return o.send === 'HARD_TIMEOUT' ? { status: 'HARD_TIMEOUT' } : { status: 'SUCCEEDED', preimage: Buffer.alloc(32, 9) }; },
    {}, (x) => w.parked.push(x), new Set(), w.pending, '02' + 'aa'.repeat(32), Buffer);
  return w;
}
const HELDREC = (autoFail) => ({ outgoing_scid_hex: '0f', incoming_circuit_key: { chan_id: '1', htlc_id: '7' }, client_pubkey: '03' + 'bb'.repeat(32), incoming_amount_msat: '500500000', outgoing_amount_msat: '500000000', outgoing_expiry: '900300', auto_fail_height: autoFail, entries: [{ incoming_circuit_key: { chan_id: '1', htlc_id: '7' } }] });
const INVSEC = { payment_secret: '11'.repeat(32) };
const run = async (w, held) => { w.pending.set(HASH, held); try { return await w.fn(held, HASH, INVSEC); } catch (e) { return 'threw: ' + e.message; } };
async function partC() {
  if (!TFH) return;
  // the adapter's own payment here ends at tip + 80
  let w = replayWorld({ tip: 900000 }); let held = HELDREC(900113); let r;
  r = await run(w, held);
  check(r === false && w.sends.length === 0 && w.parked.length === 0, 'C1 the held part goes back at block 900113, the own payment would end at 900080 (33 apart): NOT paid by the adapter — nothing sent, nothing parked', String(r));
  check(held._ownEndLate > 0 && w.logs.some((l) => /0\.163\.2/.test(l) && /900113/.test(l) && /900080/.test(l)), 'C2 … the journal names both blocks, and the record is marked');
  const n = w.logs.length; r = await run(w, held);
  check(r === false && w.sends.length === 0 && w.logs.length === n, 'C3 … asked again on the next look: the same answer, no second journal line');
  w = replayWorld({ tip: 900000 }); held = HELDREC(900060);
  r = await run(w, held);
  check(r === false && w.sends.length === 0, 'C4 the held part goes back BELOW the block where the own payment would end (900060 against 900080): not paid by the adapter', String(r));
  w = replayWorld({ tip: 900000 }); held = HELDREC(900114);
  r = await run(w, held);
  check(w.sends.length === 1 && Number(w.sends[0].total_time_lock) === 900080 && !held._ownEndLate, 'C5 34 blocks apart (900114 against 900080): the adapter pays, and its payment ends at tip + 80', String(r) + ' sends ' + w.sends.length);
  w = replayWorld({ tip: 900000 }); held = HELDREC(900205);
  r = await run(w, held);
  check(w.sends.length === 1, 'C6 what an honest payment leaves at its arrival (205 blocks to its auto_fail_height): the adapter pays', String(r));
  w = replayWorld({ tip: 900000 }); held = HELDREC(0);
  r = await run(w, held);
  check(w.sends.length === 1, 'C7 a record that states no auto_fail_height: the rule decides nothing, the checks of before stand', String(r));
  check(/const expiry = tip \+ 80;\n\s*if \(ownPaymentEndsTooLate\(expiry, held\.auto_fail_height\)\) \{[^\n]*\n[^\n]*\n\s*return false;\n\s*\}/.test(TFH) && TFH.indexOf('ownPaymentEndsTooLate(') < TFH.indexOf('sendToRouteV2Hard('), 'C8 the source: the rule stands right after the block limit is set and before the payment is sent; its answer is "not paid" (false)');
}

// ── D. the source: the opening ──
function partD() {
  const OPEN = lift(/async function openChannelAndForward\(req, promise, scidHex, paymentHashHex\) \{[\s\S]*?\n\}\n/, 'openChannelAndForward');
  if (!OPEN) return;
  const at = OPEN.indexOf('if (ownPaymentEndsTooLate(req.outgoing_expiry, req.auto_fail_height)) {');
  check(at > 0, 'D1 the opening asks the rule with the block limit the payment asks for the wallet and the part\'s auto_fail_height');
  const body = OPEN.slice(at, OPEN.indexOf('\n  }\n', at));
  check(/jitFailSiblings\(promise, req, 'own payment would end too late'\);\s*\n\s*return FAIL_TEMP;/.test(body), 'D2 its answer: every part failed back (the siblings too)');
  check(!/openJitChannel|sendToRouteV2Hard|jitInflightPark|holdEntryAppend|scheduleHtlcWatchdog/.test(body), 'D3 the rule\'s answer opens nothing, pays nothing, parks nothing, arms no timer');
  const first = (name) => { const i = OPEN.indexOf(name); return i < 0 ? Infinity : i; };
  check(at < first('openJitChannel(') && at < first('sendToRouteV2Hard(') && at < first('jitReserveOk(') && at < first('isPeerConnected('), 'D4 it stands before the link check, the reserve check, the opening and the payment');
  check(/total_time_lock: parseInt\(req\.outgoing_expiry, 10\),/.test(OPEN) && /expiry: parseInt\(req\.outgoing_expiry, 10\),/.test(OPEN), 'D5 the payment the opening sends still ends at the block limit the rule was asked with (req.outgoing_expiry)');
  const TICK = lift(/async function jitInflightTick\(\) \{[\s\S]*?\n\}\n/, 'jitInflightTick');
  check(/const outOfTime = !\(rec\.auto_fail_height > 0\) && Date\.now\(\) - rec\.at > JIT_INFLIGHT_MAX_MS;/.test(TICK), 'D6 the six hours are asked only of a part that states no auto_fail_height');
  check(/row\('Guardrails', 'own payment ends before', 'LSPS2_OWN_PAYMENT_MIN_GAP_BLOCKS', OWN_PAYMENT_MIN_GAP_BLOCKS, 'blocks',/.test(src), 'D7 the Console\'s Settings show the distance');
  const uses = (src.match(/ownPaymentEndsTooLate\(/g) || []).length;
  check(uses === 3, 'D8 the rule is named three times in the source: its definition, the opening, the replay (' + uses + ')');
}

partB().then(partE).then(partC).then(partD).catch((e) => { fails++; console.log('FAIL · threw: ' + (e && e.stack || e)); }).then(() => {
  console.log(fails ? `\nFAILED: ${fails}` : '\nPASS · own-payment-end (A1–A9, B1–B11, C1–C8, D1–D8, E1–E15)');
  process.exit(fails ? 1 : 0);
});
