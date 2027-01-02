// 0.152.2 — THE REFUND TIMER AND THE ADAPTER'S OWN PART, and Payment holding "Off" — as written in lij-adapter.js.
// The functions are lifted out of the adapter's own source and run together in one scope, with stand-ins only for
// LND and for the clock (the way of jit-look-at-once.test.js; here the clock is a counted one, so a hold of fifteen
// seconds or a minute is run in full without waiting for it).
//   node refund-timer-open.test.js
//
//   A  the timer against an OPENING (the parking as written, the look at once, the replay, the opening)
//   B  the timer against a DIRECT DELIVERY to a wallet that has a channel
//   C  the last look before the adapter opens and before it pays
//   D  Payment holding "Off": the parking, the flush of an invoice without an amount, the parking after a failed opening
//   E  the source
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'lij-adapter.js'), 'utf8');
let fails = 0;
const ok = (m) => console.log('  ok · ' + m);
const check = (cond, m, extra) => { if (!cond) { fails++; console.log('FAIL · ' + m + (extra ? ' — ' + extra : '')); } else ok(m); };
const lift = (re, name) => { const m = src.match(re); if (!m) { fails++; console.log('FAIL · cannot find ' + name + ' in lij-adapter.js'); return ''; } return m[0]; };

const RULE = lift(/\/\/ ── the arrived-amount rule \(0\.130\.1\)[\s\S]*?\/\/ ── end of the arrived-amount rule/, 'the rule block')
  + '\n' + lift(/\/\/ ── the own-payment end rule \(0\.163\.2[\s\S]*?\/\/ ── end of the own-payment end rule/, 'the own-payment end rule block');   // 0.163.2: the opening and the replay ask the own-payment end rule too
const WRA = lift(/function walletRecentlyActive\(pubkeyHex, withinMs\) \{[\s\S]*?\n\}\n/, 'walletRecentlyActive');
const LOOK = lift(/function jitLookAtOnceWindowMs\(\) \{[\s\S]*?\/\/ ── end of the look at once/, 'the look-at-once block');
const CAP = lift(/function clientHoldCapMs\(pk\) \{[\s\S]*?\n\}\n/, 'clientHoldCapMs');
const HOLD = lift(/function holdEntryAppend\(paymentHashHex, record\) \{[\s\S]*?\n\}\n/, 'holdEntryAppend');
const TIMER = lift(/function scheduleHtlcWatchdog\(paymentHashHex, autoFailHeight, capMs\) \{[\s\S]*?\n\}\n/, 'scheduleHtlcWatchdog');
const CANCEL = lift(/function cancelHtlcWatchdog\(paymentHashHex\) \{[\s\S]*?\n\}\n/, 'cancelHtlcWatchdog');
const REPLAY = lift(/async function processPendingHtlcsForPubkey\(pubkeyHex, opts\) \{[\s\S]*?\n\}\n/, 'processPendingHtlcsForPubkey');
const OPEN = lift(/async function openChannelAndForward\(req, promise, scidHex, paymentHashHex\) \{[\s\S]*?\n\}\n/, 'openChannelAndForward');
const SIB = lift(/function jitFailSiblings\(promise, req, why\) \{[\s\S]*?\n\}\n/, 'jitFailSiblings');
const DELIVER = lift(/async function trampolineForwardHeld\(held, paymentHashHex, invSec\) \{[\s\S]*?\n\}\n/, 'trampolineForwardHeld');
// 0.163.6: the direct delivery is off unless the provider turns it on; what is tested here is what it does when on
const DIRECT_DEF = lift(/\/\/ ── direct delivery \(0\.163\.6\)[\s\S]*?\/\/ ── end of direct delivery/, 'the direct delivery block');   // a file older than 0.163.6 has no such setting: its replay always makes the direct delivery
const DIRECT_ON = DIRECT_DEF ? new Function('process', 'setTimeout', 'console', DIRECT_DEF + '\n; return DIRECT_DELIVERY;')({ env: { LSPS2_DIRECT_DELIVERY: 'true' } }, () => ({ unref() {} }), console) : true;
const PARK = lift(/function jitInflightPark\(o\) \{[\s\S]*?\n\}\n/, 'jitInflightPark');
const FLUSH = lift(/async function flushVariable\(promise, scidHex, paymentHashHex\) \{[\s\S]*?\n\}\n/, 'flushVariable');
const HANDLER = lift(/async function handleInterceptedHtlc\(req\) \{[\s\S]*?\n\}\n/, 'handleInterceptedHtlc');
// the second parking of the handler (the wallet's link is up), as written: from its comment to its own "hold" answer
const GATE_FROM = '    // v0.54.1 (d): the immediate-open path is RETIRED.';
const GATE_TO = '      return null;  // HOLD — the look at once or the reconnect-poll replays it\n    }\n';
const GATE = HANDLER.slice(HANDLER.indexOf(GATE_FROM), HANDLER.indexOf(GATE_TO) + GATE_TO.length);
check(HANDLER.indexOf(GATE_FROM) > 0 && HANDLER.indexOf(GATE_TO) > HANDLER.indexOf(GATE_FROM) && /const _dWish = clientHoldCapMs\(promise\.client_pubkey\);/.test(GATE), 'the second parking of the handler is found in the source, with its own first and last lines');
const CONSTS = lift(/const JIT_NO_HOLD_OPEN_MS = \d+;[^\n]*\nconst JIT_HOLD_OVER_LOOK_MS = \d+;[^\n]*\n/, 'the two numbers of 0.152.2');

const WALLET = '02' + 'aa'.repeat(32);
const H1 = 'e1'.repeat(32);
const sat = (n) => String(BigInt(n) * 1000n);
const ck = (n) => ({ chan_id: '900000', htlc_id: String(n) });
const TIP = 900000;
const drain = async () => { for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)); };
// a call that must have ended by now (the clock has been moved on past it): a call still open is an error, not a wait
const ended = (p) => Promise.race([p, drain().then(() => { throw new Error('a call did not end in the time the test gave it'); })]);
let ranToTheEnd = false;
process.on('exit', () => { if (!ranToTheEnd) { console.log('FAIL · refund-timer-open stopped before its end (a call never ended)'); process.exitCode = 1; } });

// ── the counted clock ──
function clock() {
  let now = 1800000000000, seq = 0; const timers = new Map();
  const c = {
    t0: now,
    at: () => now - c.t0,
    Date: { now: () => now },
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    sleep: (ms) => new Promise((r) => c.setTimeout(r, ms)),
    pendingTimers: () => timers.size,
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await drain();
        let next = null;
        for (const x of timers.values()) if (x.at <= end && (!next || x.at < next.at || (x.at === next.at && x.id < next.id))) next = x;
        if (!next) break;
        timers.delete(next.id); now = next.at; next.fn();
      }
      now = end; await drain();
    },
  };
  c.setImmediate = (fn) => c.setTimeout(fn, 0);
  return c;
}

// ── the world: everything the lifted functions touch ──
function world(o) {
  o = o || {};
  const c = clock();
  const w = { c, logs: [], writes: [], paid: [], reached: [], funding: [], guard: [], pushes: [], attempts: [], timersSet: [],
    openMs: o.openMs == null ? 300 : o.openMs, activeMs: o.activeMs == null ? 200 : o.activeMs, payMs: o.payMs == null ? 500 : o.payMs,
    pay: o.pay || 'SUCCEEDED', openThrows: o.openThrows || null, onOpen: null, peer: o.peer !== false, chans: 0, pend: 0, tip: TIP,
    holdEnabled: o.holdEnabled !== false, ceilingMs: 43200000 };
  w.console = { log: (...a) => w.logs.push(a.join(' ')), warn: (...a) => w.logs.push(a.join(' ')), error: (...a) => w.logs.push(a.join(' ')) };
  w.SM = { emit: () => {} };
  w.prefs = {}; if (typeof o.holdMs === 'number') w.prefs[WALLET] = { hold_ms: o.holdMs };
  w.last = new Map(); if (typeof o.heardAgoMs === 'number') w.last.set(WALLET, c.Date.now() - o.heardAgoMs);
  w.pending = new Map(); w.secrets = new Map(); w.inflight = new Map(); w.watchdogs = new Map(); w.resolved = new Set(); w.inFlightOpens = new Set(); w.buys = new Map(); w.byHash = new Map();
  w.channels = [{ chan_id: String(BigInt('0xaabb')), active: true, alias_scids: [] }];
  w.htlcInterceptor = { getCounters: () => ({ _lastWrite: (r) => w.writes.push({ at: c.at(), action: r.action, ck: r.incoming_circuit_key.chan_id + ':' + r.incoming_circuit_key.htlc_id }) }) };
  const names = ['console', 'SM', 'CONFIG', 'Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'ACTIVE_WINDOW_MS', 'OFFLINE_HOLD_ENABLED', 'OFFLINE_HOLD_CAP_MS', 'OFFLINE_MIN_HEADROOM_BLOCKS', 'clientPrefs',
    'walletLastActiveMs', 'isPeerConnected', 'isWalletOnline', 'pendingHtlcsForOfflineWallets', 'invoiceSecretsByHash', 'jitInflight', 'htlcWatchdogs', 'resolvedHtlcHashes', 'inFlightOpens', 'pendingJitBuys',
    'promiseByPaymentHash', 'htlcInterceptor', 'lndGet', 'channelOpenFeeMsat', 'attemptJournalWrite', 'sendWakePush', 'jitGuard', 'jitChannelsToPeer', 'jitPendingOpensToPeer', 'jitReserveOk',
    'computeChannelSizeSats', 'leaseRememberWalletPeer', 'leaseTouch', 'openJitChannel', 'jitRecordOpen', 'jitFunding', 'findChannelScid', 'sendToRouteV2Hard', 'routerClient', 'jitHeldFailed', 'jitHeldPaid', 'plRecord'];
  const vals = [w.console, w.SM, { lsps2: { reconnect_poll_secs: 5, variable_ceiling_msat: sat(5000000), htlc_safety_blocks: 6, sendtoroute_timeout_ms: 1000 }, channel: { jit_channel_reserve_percent: 0 } },
    c.Date, c.setTimeout, c.clearTimeout, c.setImmediate, 75000, w.holdEnabled, w.ceilingMs, 18, w.prefs,
    w.last, async () => w.peer, () => true, w.pending, w.secrets, w.inflight, w.watchdogs, w.resolved, w.inFlightOpens, w.buys,
    w.byHash, w.htlcInterceptor, async (path) => (path === '/v1/getinfo' ? { block_height: w.tip } : (path === '/v1/channels' ? { channels: w.channels } : null)), () => 2000000n,
    (h, outcome) => w.attempts.push(outcome), async (pk, ms) => { w.pushes.push(ms); },
    { halted: () => false, walletBlocked: () => false, fail: (cp, why) => w.guard.push(['fail', why]), settle: () => w.guard.push(['settle']), recordOpen: () => w.guard.push(['open']) },
    async () => w.chans, async () => w.pend, async () => true, () => 88100, () => {}, () => {},
    async () => { w.reached.push('the opening'); await c.sleep(w.openMs); if (w.onOpen) w.onOpen(); if (w.openThrows) throw new Error(w.openThrows); return { channelPoint: { output_index: 0 }, cp: 'cc'.repeat(32) + ':0', held: true }; },
    Object.assign(() => {}, { lastStamp: 1 }), { noteLadder: () => {} },
    async () => { await c.sleep(w.activeMs); return '17592186044416000016'; },
    async (client, hash, route) => { w.paid.push({ at: c.at(), msat: route.total_amt_msat }); await c.sleep(w.payMs); if (w.pay === 'HARD_TIMEOUT') return { status: 'HARD_TIMEOUT' }; if (w.pay === 'SUCCEEDED') return { status: 'SUCCEEDED', preimage: Buffer.alloc(32, 9) }; return { status: 'FAILED', failure: { code: w.pay } }; },
    {}, (cp, why) => w.funding.push(['given up', why]), () => w.funding.push(['paid']), () => {}];
  const body = 'const DIRECT_DELIVERY = ' + DIRECT_ON + ';\n' + 'let offlineHtlcsFailed = 0, offlineHtlcsSettled = 0, offlineHtlcsHeld = 0, trampolineForwardsAttempted = 0, trampolineForwardsFailed = 0, trampolineForwardsSucceeded = 0, currentBlockHeight = ' + TIP + ', _peersCache = { ts: 1, set: new Set() };\n'
    + 'const JIT_INFLIGHT_HEADROOM_BLOCKS = 3;\n' + CONSTS + '\n' + RULE + '\n' + WRA + '\n' + LOOK + '\n' + CAP + '\n' + HOLD + '\n' + TIMER + '\n' + CANCEL + '\n' + SIB + '\n' + PARK + '\n' + OPEN + '\n' + DELIVER + '\n' + REPLAY + '\n' + FLUSH + '\n'
    + 'async function theSecondParking(req, promise, outgoingScidHex, paymentHashHex) {\n  const FAIL_TEMP = { incoming_circuit_key: req.incoming_circuit_key, action: \'FAIL\', failure_code: 15 };\n' + GATE + '\n}\n'
    + '; return { theSecondParking, processPendingHtlcsForPubkey, openChannelAndForward, trampolineForwardHeld, scheduleHtlcWatchdog, holdEntryAppend, clientHoldCapMs, flushVariable, JIT_NO_HOLD_OPEN_MS, JIT_HOLD_OVER_LOOK_MS };';
  w.api = new Function(...names, body)(...vals);
  return w;
}
const REQ = (n) => ({ incoming_circuit_key: ck(n || 1), incoming_amount_msat: sat(72272), outgoing_amount_msat: sat(72200), outgoing_expiry: '900050', auto_fail_height: '900090', custom_records: {} });
const PROMISE = () => ({ client_pubkey: WALLET, payment_size_msat: sat(50400), fee_msat: sat(21800), mode: 'fixed', payment_secret: Buffer.alloc(32, 3), total_amt_msat: sat(50400) });
const actions = (w) => w.writes.map((x) => x.action + '@' + x.at).join(', ') || '(nothing)';
// a payment arrives for a wallet whose link is up: the handler's second parking, as written
async function arrive(w) {
  const p = PROMISE(); w.buys.set('aa01', p);
  const r = await w.api.theSecondParking(REQ(1), p, 'aa01', H1);
  return { answer: r, promise: p };
}
// a payment parked for a wallet that has a channel and is away (the handler's forward hold, its record and its timer)
function parkForward(w) {
  const rec = { kind: 'forward', incoming_circuit_key: ck(1), client_pubkey: WALLET, outgoing_scid_hex: 'aabb', outgoing_amount_msat: sat(1000), incoming_amount_msat: sat(1001), outgoing_expiry: '900050',
    auto_fail_height: 900205, htlc_received_at: w.c.Date.now(), promise_ref: null, custom_records: {} };   // 0.163.2: what an honest payment has left at its arrival (it stood at 900090: the adapter's own payment, tip + 80, would end 10 blocks below it — the own-payment end rule does not pay that)
  w.api.holdEntryAppend(H1, rec);
  w.api.scheduleHtlcWatchdog(H1, 900205, w.api.clientHoldCapMs(WALLET));
  w.secrets.set(H1, { payment_secret: '11'.repeat(32) });
  return rec;
}

async function partA() {
  // A1 an honest minute, an opening of one second
  let w = world({ holdMs: 60000, heardAgoMs: 1000 });
  let a = await arrive(w);
  check(a.answer === null && w.pending.has(H1) && w.watchdogs.has(H1), 'A1 a payment that needs a new channel is parked with its refund timer (a hold of one minute)');
  await w.c.advance(5000);
  check(w.writes.length === 1 && w.writes[0].action === 'SETTLE' && w.writes[0].at === 1000 && w.paid.length === 1 && !w.pending.has(H1) && !w.watchdogs.has(H1), 'A2 … the look at once opens, the wallet is paid, the payer\'s payment is settled after 1.0 s, the timer is taken off', actions(w));
  await w.c.advance(120000);
  check(w.writes.length === 1 && w.c.pendingTimers() === 0, 'A3 … and nothing more is written when the minute ends');

  // A4 THE CASE: a hold of one second, an opening and its payment of 2.5 s
  w = world({ holdMs: 1000, heardAgoMs: 1000, openMs: 300, activeMs: 200, payMs: 2000 });
  a = await arrive(w);
  await w.c.advance(1500);
  check(w.writes.length === 0 && w.paid.length === 1 && w.pending.has(H1), 'A4 a hold of ONE SECOND, an opening that takes 2.5 s: when the second ends NOTHING is written to LND — the payer is not refunded', actions(w));
  check((w.pending.get(H1) || {})._delivering === 'an opening' && (w.pending.get(H1) || {})._holdOver > 0 && w.logs.some((l) => /watchdog: the hold of e1e1e1e1e1e1e1e1… has run out while the adapter's own part for it is under way \(an opening\) — that part decides/.test(l)), 'A5 … the record is marked "an opening", the hold\'s end is noted, and the journal says the opening decides');
  await w.c.advance(3000);
  check(w.writes.length === 1 && w.writes[0].action === 'SETTLE' && w.writes[0].at === 2500 && w.paid.length === 1 && w.funding.some((f) => f[0] === 'paid'), 'A6 … the opening ends, the wallet is paid ONCE and the payer\'s payment is SETTLED at 2.5 s: one answer, a SETTLE', actions(w));
  check(!w.pending.has(H1) && !w.watchdogs.has(H1) && w.resolved.has(H1), 'A7 … the record and the timer are gone');
  await w.c.advance(60000);
  check(w.writes.length === 1 && w.c.pendingTimers() === 0, 'A8 … and no timer is left to write anything later');

  // A9 a hold of one millisecond: either order is whole
  w = world({ holdMs: 1, heardAgoMs: 1000 });
  a = await arrive(w);
  await w.c.advance(10000);
  const failed = w.writes.some((x) => x.action === 'FAIL'), settled = w.writes.some((x) => x.action === 'SETTLE');
  check(w.writes.length === 1 && failed !== settled && (failed ? w.paid.length === 0 : w.paid.length === 1), 'A9 a hold of ONE MILLISECOND: one answer only — a refund with nothing paid, or a payment with a SETTLE; never both', actions(w) + ' paid ' + w.paid.length);

  // A10 the wallet is not awake: the timer does its work as before
  w = world({ holdMs: 60000, heardAgoMs: 200000 });
  a = await arrive(w);
  await w.c.advance(59999);
  check(w.writes.length === 0 && w.reached.length === 0, 'A10 a wallet that is not awake: nothing opens, the payment stays parked');
  await w.c.advance(2);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.writes[0].at === 60000 && !w.pending.has(H1) && w.attempts.includes('RETRACTED'), 'A11 … and when the minute ends the payer is refunded, as before', actions(w));
  w.last.set(WALLET, w.c.Date.now()); await ended(w.api.processPendingHtlcsForPubkey(WALLET)); await w.c.advance(10000);
  check(w.reached.length === 0 && w.paid.length === 0 && w.writes.length === 1, 'A12 … the wallet comes back after that: nothing opens and nothing is paid');

  // A13 the hold ends during an opening whose own payment the wallet refuses
  w = world({ holdMs: 1000, heardAgoMs: 1000, payMs: 2000, pay: 'TEMPORARY_CHANNEL_FAILURE' });
  a = await arrive(w);
  await w.c.advance(1500);
  check(w.writes.length === 0, 'A13 the hold ends during an opening whose payment will be refused: nothing is written while it runs');
  await w.c.advance(3000);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.writes[0].at === 2500 && w.funding.some((f) => f[0] === 'given up') && !w.funding.some((f) => f[0] === 'paid') && !w.pending.has(H1), 'A14 … the refusal fails the payer\'s payment back ONCE, and the channel is given up (nothing published)', actions(w));
  await w.c.advance(60000);
  check(w.writes.length === 1 && w.c.pendingTimers() === 0, 'A15 … no second answer follows');

  // A16 the hold ends during an opening that is broken off (the wallet's link drops; LND made no channel)
  w = world({ holdMs: 1000, heardAgoMs: 1000, openMs: 3000, openThrows: 'peer 02aa is not online' });
  a = await arrive(w);
  await w.c.advance(3100);
  check(w.writes.length === 0 && w.pending.has(H1) && !(w.pending.get(H1) || {})._delivering && (w.pending.get(H1) || {})._holdOver > 0 && w.paid.length === 0, 'A16 the hold ends during an opening that is then broken off: parked again, the mark is off, the hold\'s end stays noted');
  w.last.set(WALLET, w.c.Date.now()); await ended(w.api.processPendingHtlcsForPubkey(WALLET)); await drain();
  check(w.reached.length === 1, 'A17 … the poll finds the wallet awake again and starts NOTHING new for that payment (the hold\'s time is over)');
  await w.c.advance(5000);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.writes[0].at <= 6000 && !w.pending.has(H1) && w.paid.length === 0, 'A18 … and the timer\'s next look, 5 s after the hold\'s end at the most, fails the payer\'s payment back', actions(w));

  // A19 the hold ends during an opening whose payment LND still owns after the hard time limit
  w = world({ holdMs: 1000, heardAgoMs: 1000, payMs: 2000, pay: 'HARD_TIMEOUT' });
  a = await arrive(w);
  await w.c.advance(4000);
  check(w.writes.length === 0 && w.inflight.has(H1) && w.pending.has(H1), 'A19 the adapter\'s payment is still LND\'s after the hard time limit: parked for the probe, nothing written');
  await w.c.advance(600000);
  check(w.writes.length === 0 && w.pending.has(H1) && w.logs.some((l) => /is parked with its inner in flight — re-arming 2 min/.test(l)), 'A20 … and ten minutes on the timer has still written nothing: the probe decides (0.114.0, not changed)');

  // A21 a later turn of the replay while an opening runs, the promise gone from the list meanwhile
  w = world({ holdMs: 60000, heardAgoMs: 1000, openMs: 6000, activeMs: 1000, payMs: 1000 });
  a = await arrive(w);
  await w.c.advance(5000);
  w.buys.delete('aa01'); w.last.set(WALLET, w.c.Date.now()); await ended(w.api.processPendingHtlcsForPubkey(WALLET)); await drain();
  check(w.writes.length === 0 && w.pending.has(H1) && w.reached.length === 1, 'A21 a later turn of the replay while the opening runs, the promise gone from the list meanwhile: the marked record is left alone — nothing is written', actions(w));
  await w.c.advance(4000);
  check(w.writes.length === 1 && w.writes[0].action === 'SETTLE' && w.writes[0].at === 8000 && w.paid.length === 1, 'A22 … and the opening ends as it would have: paid and settled at 8 s', actions(w));
}

async function partB() {
  // B1 a direct delivery well inside the hold
  let w = world({ holdMs: 60000, heardAgoMs: 1000, payMs: 1000 });
  parkForward(w);
  let p = w.api.processPendingHtlcsForPubkey(WALLET);
  await w.c.advance(2000); await ended(p);
  check(w.writes.length === 1 && w.writes[0].action === 'SETTLE' && w.paid.length === 1 && !w.pending.has(H1) && !w.watchdogs.has(H1), 'B1 a parked payment for a wallet with a channel: the adapter pays the wallet and settles the payer\'s payment', actions(w));

  // B2 THE CASE: the hold ends while the adapter's own payment to the wallet is under way
  w = world({ holdMs: 1000, heardAgoMs: 1000, payMs: 2000 });
  parkForward(w);
  await w.c.advance(500);
  p = w.api.processPendingHtlcsForPubkey(WALLET);
  await w.c.advance(1000);
  check(w.writes.length === 0 && w.paid.length === 1 && (w.pending.get(H1) || {})._delivering === 'a direct delivery' && (w.pending.get(H1) || {})._holdOver > 0, 'B2 a hold of one second ends while the adapter\'s own payment is under way: NOTHING is written — the payer is not refunded', actions(w));
  await w.c.advance(2000); await ended(p);
  check(w.writes.length === 1 && w.writes[0].action === 'SETTLE' && w.writes[0].at === 2500 && w.paid.length === 1 && !w.pending.has(H1), 'B3 … the wallet claims, and the payer\'s payment is SETTLED: one answer', actions(w));
  await w.c.advance(60000);
  check(w.writes.length === 1 && w.c.pendingTimers() === 0, 'B4 … nothing follows');

  // B5 the hold ends during a delivery the wallet refuses: no RESUME, the payer is refunded. The record carries an
  // earlier turn's sighting of the channel as active, so the old path would hand the payment back to LND at once.
  w = world({ holdMs: 1000, heardAgoMs: 1000, payMs: 2000, pay: 'TEMPORARY_CHANNEL_FAILURE' });
  parkForward(w)._activeSince = w.c.Date.now() - 10000;
  await w.c.advance(500);
  p = w.api.processPendingHtlcsForPubkey(WALLET);
  await w.c.advance(2100); await ended(p);
  check(w.writes.length === 0 && w.pending.has(H1) && !(w.pending.get(H1) || {})._delivering, 'B5 the hold ends during a delivery the wallet then refuses: the payment is NOT handed back to LND for another try (no RESUME)', actions(w));
  w.last.set(WALLET, w.c.Date.now()); p = w.api.processPendingHtlcsForPubkey(WALLET); await w.c.advance(3000); await ended(p);
  check(w.paid.length === 1 && w.writes.length === 0, 'B6 … the poll starts no second delivery for it and hands nothing back to LND', actions(w) + ' paid ' + w.paid.length);
  await w.c.advance(5000);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.writes[0].at === 6000 && !w.pending.has(H1), 'B7 … and the timer\'s next look, 5 s after the hold\'s end, fails it back to the payer', actions(w));

  // B8 a delivery refused well inside the hold: as before — handed back to LND after its pause
  w = world({ holdMs: 60000, heardAgoMs: 1000, payMs: 500, pay: 'TEMPORARY_CHANNEL_FAILURE' });
  parkForward(w);
  p = w.api.processPendingHtlcsForPubkey(WALLET); await w.c.advance(1000); await ended(p);
  check(w.writes.length === 0 && w.pending.has(H1) && (w.pending.get(H1) || {})._activeSince > 0, 'B8 a delivery refused well inside the hold: the old path goes on (its pause before the payment is handed back to LND)');
  await w.c.advance(4500); w.last.set(WALLET, w.c.Date.now()); p = w.api.processPendingHtlcsForPubkey(WALLET); await w.c.advance(1000); await ended(p);
  check(w.writes.some((x) => x.action === 'RESUME') && !w.pending.has(H1), 'B9 … and it is handed back to LND, as before', actions(w));
  await w.c.advance(120000);
  check(w.writes.filter((x) => x.action !== 'RESUME').length === 0 && w.c.pendingTimers() === 0, 'B10 … with no answer of the adapter\'s own after it');

  // B11 a delivery that takes longer than the poll's interval: the later turns start no second payment
  w = world({ holdMs: 60000, heardAgoMs: 1000, payMs: 12000 });
  parkForward(w);
  p = w.api.processPendingHtlcsForPubkey(WALLET);
  await w.c.advance(5000); w.last.set(WALLET, w.c.Date.now()); const p2 = w.api.processPendingHtlcsForPubkey(WALLET);
  await w.c.advance(5000); w.last.set(WALLET, w.c.Date.now()); const p3 = w.api.processPendingHtlcsForPubkey(WALLET);
  await w.c.advance(1000);
  check(w.paid.length === 1 && w.writes.length === 0 && (w.pending.get(H1) || {})._delivering === 'a direct delivery', 'B11 a delivery of 12 s, the poll turning twice meanwhile: ONE payment to the wallet is under way, and the mark stays on', 'paid ' + w.paid.length);
  await w.c.advance(2000); await ended(p); await ended(p2); await ended(p3);
  check(w.paid.length === 1 && w.writes.length === 1 && w.writes[0].action === 'SETTLE' && w.writes[0].at === 12000 && !w.pending.has(H1), 'B12 … it ends: settled once, at 12 s', actions(w) + ' paid ' + w.paid.length);
}

async function partC() {
  // C1 an answer is already written for the hash: nothing opens
  let w = world({ heardAgoMs: 1000 }); w.resolved.add(H1);
  let r = await (async () => { const p = w.api.openChannelAndForward(REQ(1), PROMISE(), 'aa01', H1); await w.c.advance(5000); return ended(p); })();
  check(r && r.action === 'FAIL' && !w.reached.includes('the opening') && w.paid.length === 0 && w.logs.some((l) => /an answer was already written for e1e1e1e1e1e1e1e1… — no channel is opened for it/.test(l)), 'C1 the opening, with an answer already written for the hash: NO channel is opened, nothing is paid');

  // C2 the answer is written while the channel is being opened: the adapter does not pay
  w = world({ heardAgoMs: 1000 }); w.onOpen = () => w.resolved.add(H1);
  r = await (async () => { const p = w.api.openChannelAndForward(REQ(1), PROMISE(), 'aa01', H1); await w.c.advance(5000); return ended(p); })();
  check(r && r.action === 'FAIL' && w.reached.includes('the opening') && w.paid.length === 0, 'C2 the answer is written WHILE the channel is being opened: the adapter\'s own payment is NOT sent');
  check(w.funding.length === 1 && w.funding[0][0] === 'given up' && w.funding[0][1] === 'answered during the opening' && w.guard.some((g) => g[0] === 'fail'), 'C3 … the channel is given up (nothing published) and the guard is told');

  // C4 the same through the replay, the record taken away by another writer meanwhile: no second answer
  w = world({ holdMs: 60000, heardAgoMs: 1000 });
  await arrive(w);
  w.onOpen = () => { w.htlcInterceptor.getCounters()._lastWrite({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 }); w.pending.delete(H1); w.resolved.add(H1); };
  await w.c.advance(5000);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.paid.length === 0 && w.logs.some((l) => /was answered while its opening ran — the opening paid nothing; nothing more is written/.test(l)), 'C4 through the replay, the payment answered by another writer while the opening ran: nothing is paid and NO second answer is written', actions(w));

  // C5, C6 the direct delivery
  w = world({ heardAgoMs: 1000 }); let rec = parkForward(w); w.resolved.add(H1);
  r = await (async () => { const p = w.api.trampolineForwardHeld(rec, H1, { payment_secret: '11'.repeat(32) }); await w.c.advance(3000); return ended(p); })();
  check(r === false && w.paid.length === 0, 'C5 a direct delivery, with an answer already written for the hash: not paid');
  w = world({ heardAgoMs: 1000 }); rec = parkForward(w); w.pending.set(H1, Object.assign({}, rec));
  r = await (async () => { const p = w.api.trampolineForwardHeld(rec, H1, { payment_secret: '11'.repeat(32) }); await w.c.advance(3000); return ended(p); })();
  check(r === false && w.paid.length === 0, 'C6 a direct delivery for a record that is no longer the one parked under the hash: not paid');
  w = world({ heardAgoMs: 1000 }); rec = parkForward(w);
  r = await (async () => { const p = w.api.trampolineForwardHeld(rec, H1, { payment_secret: '11'.repeat(32) }); await w.c.advance(3000); return ended(p); })();
  check(r === true && w.paid.length === 1 && w.writes.length === 1 && w.writes[0].action === 'SETTLE', 'C7 … and with neither, it is paid and settled as before');
}

async function partD() {
  // D1 Off and awake
  let w = world({ holdMs: 0, heardAgoMs: 1000 });
  let a = await arrive(w);
  check(a.answer === null && w.pending.has(H1) && w.api.JIT_NO_HOLD_OPEN_MS === 15000, 'D1 Payment holding OFF, the wallet OPEN (heard a second ago): the payment is PARKED for its opening — before 0.152.2 it was failed back at once');
  check(w.logs.some((l) => /fires in ~0 min/.test(l)) && w.pushes.length === 1 && w.pushes[0] === 15000 && w.logs.some((l) => /Payment holding is Off for this wallet and it is awake: parked for its opening only/.test(l)), 'D2 … with a timer of 15 s, and the journal says why');
  await w.c.advance(5000);
  check(w.writes.length === 1 && w.writes[0].action === 'SETTLE' && w.paid.length === 1 && !w.pending.has(H1), 'D3 … the channel is opened, the wallet is paid, the payer\'s payment is settled', actions(w));

  // D4 Off and connected, but not heard within the window
  w = world({ holdMs: 0, heardAgoMs: 100000 });
  a = await arrive(w);
  await w.c.advance(30000);
  check(a.answer && a.answer.action === 'FAIL' && a.answer.failure_code === 15 && !w.pending.has(H1) && w.reached.length === 0 && w.c.pendingTimers() === 0, 'D4 Payment holding OFF, the link up but the wallet NOT heard within the window: failed back at once, nothing parked, nothing opened — as before');
  w = world({ holdMs: 0 });
  a = await arrive(w);
  check(a.answer && a.answer.action === 'FAIL' && !w.pending.has(H1), 'D5 … the same for a wallet never heard');

  // D6 Off, awake, an opening longer than the 15 s
  w = world({ holdMs: 0, heardAgoMs: 1000, openMs: 20000, activeMs: 5000, payMs: 15000 });
  a = await arrive(w);
  await w.c.advance(39999);
  check(w.writes.length === 0 && w.pending.has(H1), 'D6 Payment holding OFF, awake, an opening of 40 s: the 15 s end during it and nothing is written');
  await w.c.advance(10);
  check(w.writes.length === 1 && w.writes[0].action === 'SETTLE' && w.writes[0].at === 40000 && w.paid.length === 1, 'D7 … the opening decides: paid and settled at 40 s', actions(w));

  // D8 Off, awake at the parking, the link gone when the look at once runs
  w = world({ holdMs: 0, heardAgoMs: 1000 });
  { const p = PROMISE(); w.buys.set('aa01', p); const g = w.api.theSecondParking(REQ(1), p, 'aa01', H1); await drain(); w.peer = false; a = { answer: await g }; }
  await w.c.advance(14999);
  check(a.answer === null && w.reached.length === 0 && w.writes.length === 0 && w.pending.has(H1), 'D8 Payment holding OFF, awake at the parking, the link gone when the look at once runs: nothing opens');
  await w.c.advance(2);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.writes[0].at === 15000 && !w.pending.has(H1) && w.paid.length === 0, 'D9 … and after 15 s the payer is refunded: nothing is held past that for a wallet set to Off', actions(w));

  // D10 a wallet that never stated a choice: the three minutes, as before
  w = world({ heardAgoMs: 1000 });
  a = await arrive(w);
  check(a.answer === null && w.pushes[0] === 180000 && w.logs.some((l) => /replay opens on proven wallet activity/.test(l)), 'D10 a wallet that stated no choice: parked for the three minutes, as before');
  await w.c.advance(5000);
  check(w.writes.length === 1 && w.writes[0].action === 'SETTLE', 'D11 … and opened for at once, as before');

  // D12 the provider's own switch is as it was
  w = world({ holdMs: 60000, heardAgoMs: 1000, holdEnabled: false });
  a = await arrive(w);
  check(a.answer && a.answer.action === 'FAIL' && !w.pending.has(H1), 'D12 the provider\'s own switch off (LSPS2_OFFLINE_HOLD_ENABLED=false): failed back at once, as before 0.152.2 (not changed)');

  // D13 an invoice without an amount, the wallet away
  const varPromise = () => { const m = new Map(); m.set('900000:1', { incoming_circuit_key: ck(1), msat: 500000000n, in_msat: 500000000n }); m.set('900000:2', { incoming_circuit_key: ck(2), msat: 500000000n, in_msat: 500000000n });
    return { mode: 'variable', client_pubkey: WALLET, _shards: m, _shard_sum_msat: 1000000000n, _var_min_expiry: 900050, _var_min_autofail: 900090 }; };
  w = world({ holdMs: 0, peer: false });
  await ended(w.api.flushVariable(varPromise(), 'aabb', H1)); await w.c.advance(1000);
  check(w.writes.length === 2 && w.writes.every((x) => x.action === 'FAIL') && !w.pending.has(H1) && w.c.pendingTimers() === 0 && w.logs.some((l) => /receiver offline and hold unavailable \(enabled=true, wallet dial=0s/.test(l)), 'D13 an invoice without an amount, the wallet away, Payment holding OFF: every part is failed back at once — before 0.152.2 it was held for this provider\'s own limit', actions(w));
  w = world({ holdMs: 60000, peer: false });
  await ended(w.api.flushVariable(varPromise(), 'aabb', H1)); await w.c.advance(1000);
  check(w.writes.length === 0 && w.pending.has(H1) && ((w.pending.get(H1) || {}).entries || []).length === 2 && w.pushes[0] === 60000, 'D14 … with a hold of one minute it is parked for the minute, as before');

  // D15 the parking after a failed opening, a wallet set to Off, no record yet (the path of an invoice without an amount)
  w = world({ holdMs: 0, heardAgoMs: 1000, openThrows: 'peer 02aa is not online' });
  let r = await (async () => { const p = w.api.openChannelAndForward(REQ(1), PROMISE(), 'aa01', H1); await w.c.advance(1000); return ended(p); })();
  check(r === null && w.pending.has(H1) && w.pushes[0] === 15000, 'D15 an opening broken off for a wallet set to OFF: parked for 15 s for one more try — before 0.152.2 for this provider\'s own limit (12 h in this rig)', 'pushes ' + JSON.stringify(w.pushes));
  await w.c.advance(15000);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && !w.pending.has(H1), 'D16 … and failed back when the 15 s end');
  w = world({ holdMs: 60000, heardAgoMs: 1000, openThrows: 'peer 02aa is not online' });
  r = await (async () => { const p = w.api.openChannelAndForward(REQ(1), PROMISE(), 'aa01', H1); await w.c.advance(1000); return ended(p); })();
  check(r === null && w.pushes[0] === 60000, 'D17 … with a hold of one minute: the minute, as before');
}

function partE() {
  const cb = TIMER.slice(TIMER.indexOf('const handle = setTimeout(() => {'));
  const iInflight = cb.indexOf('if (jitInflight.has(paymentHashHex)) {'), iMark = cb.indexOf('if (held && held._delivering) {'), iGone = cb.indexOf('if (!held) {'), iFail = cb.indexOf("action: 'FAIL',");
  check(iInflight > 0 && iMark > iInflight && iGone > iMark && iFail > iGone, 'E1 the timer looks at the mark after the probe\'s own check and before every line that fails a payment back');
  check((src.match(/held\._delivering = '/g) || []).length === 2 && (src.match(/held\._delivering = null;/g) || []).length === 3, 'E2 the mark is put on in two places (an opening, a direct delivery) and taken off in three (the opening\'s answer, its error, the delivery\'s end)');
  check(/inFlightOpens\.add\(held\.promise_ref\);[^\n]*\n\s*held\._delivering = 'an opening';/.test(REPLAY) && /held\._delivering = 'a direct delivery';[^\n]*\n\s*try \{\n\s*const done = await trampolineForwardHeld\(held, paymentHashHex, invSec\);/.test(REPLAY), 'E3 … each put on in the same turn as the start of the part it stands for, with no wait between');
  const iLook1 = OPEN.indexOf('if (resolvedHtlcHashes.has(paymentHashHex)) {   // 0.152.2 (R3): an answer has already been written'), iOpen = OPEN.indexOf('await openJitChannel('),
    iLook2 = OPEN.indexOf('if (resolvedHtlcHashes.has(paymentHashHex)) {   // 0.152.2 (R3): answered while the channel was being opened'), iPay = OPEN.indexOf('await sendToRouteV2Hard(');
  check(iLook1 > 0 && iOpen > iLook1 && iLook2 > iOpen && iPay > iLook2 && (OPEN.match(/await sendToRouteV2Hard\(/g) || []).length === 1, 'E4 the opening looks once before it opens and once more before its one payment');
  const iLook3 = DELIVER.indexOf('if (resolvedHtlcHashes.has(paymentHashHex) || pendingHtlcsForOfflineWallets.get(paymentHashHex) !== held) {'), iPay3 = DELIVER.indexOf('await sendToRouteV2Hard(');
  check(iLook3 > 0 && iPay3 > iLook3 && (DELIVER.match(/await sendToRouteV2Hard\(/g) || []).length === 1, 'E5 the direct delivery looks before its one payment');
  check(/const JIT_NO_HOLD_OPEN_MS = 15000;/.test(src) && /const JIT_HOLD_OVER_LOOK_MS = 5000;/.test(src), 'E6 the two numbers: 15 s for a wallet set to Off, a look every 5 s once a hold has ended');
  check(/if \(held\._delivering\) continue;[^\n]*\n\s*if \(held\._holdOver\) continue;/.test(REPLAY) && REPLAY.indexOf('if (held._delivering) continue;') < REPLAY.indexOf("if (held.kind === 'forward') {"), 'E7 the replay passes over a marked payment, and over one whose hold has ended, before it looks at anything else of it');
  check(/if \(entry\._delivering \|\| entry\._inflight_at \|\| entry\._outran\) \{   \/\/ 0\.114\.0 \(F2, this rail's twin\): never cancel while the delivery is in flight/.test(src), 'E8 the Lightning address rail\'s own guard (0.114.0) stands (0.163.1 added one more reason to wait, and took none away)');
  check(/if \(!OFFLINE_HOLD_ENABLED \|\| _dCap <= 0 \|\| _dTip <= 0 \|\| _dAutoFail <= 0 \|\| _dMargin < OFFLINE_MIN_HEADROOM_BLOCKS\) \{/.test(GATE) && /const _dCap = _dWish > 0 \? _dWish : \(_dOffAwake \? JIT_NO_HOLD_OPEN_MS : 0\);/.test(GATE), 'E9 the second parking\'s gate reads as before; only the length it is handed has changed');
  check(/if \(jitHoldCap <= 0\) \{\n\s*console\.log\(`\[LSPS2\] wallet \$\{promise\.client_pubkey\.slice\(0,16\)\}… offline — client prefers NO HOLD — FAIL fast/.test(HANDLER), 'E10 the first parking (the link down) fails a wallet set to Off back at once, as it did');
}

(async () => {
  await partA();
  await partB();
  await partC();
  await partD();
  partE();
  ranToTheEnd = true;
  console.log(fails ? `FAIL · refund-timer-open: ${fails} failed` : 'PASS · refund-timer-open (A1–A22, B1–B12, C1–C7, D1–D17, E1–E10)');
  process.exit(fails ? 1 : 0);
})().catch((e) => { ranToTheEnd = true; console.log('FAIL · threw: ' + (e && e.stack || e)); process.exit(1); });
