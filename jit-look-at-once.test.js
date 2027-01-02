// 0.147.0 — THE LOOK AT ONCE, and what becomes of a JIT payment when the wallet's link drops — as written in
// lij-adapter.js. The functions are lifted out of the adapter's own source and run with stand-ins for what they touch
// (the way of jit-arrived.test.js).
//   node jit-look-at-once.test.js
//
//   A  walletRecentlyActive: the window, and the shorter window of the look at once
//   B  jitLookAtOnce: the same replay, on a later turn, for the one payment; none when the poll leaves no window
//   C  the replay (processPendingHtlcsForPubkey): at once and by the poll
//   D  the source: which parking asks for the look at once, and who calls the replay
//   E  the opening (openChannelAndForward) when the wallet's link drops — before it, during it, after it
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
const REPLAY = lift(/async function processPendingHtlcsForPubkey\(pubkeyHex, opts\) \{[\s\S]*?\n\}\n/, 'processPendingHtlcsForPubkey');
// 0.163.6: the direct delivery is off unless the provider turns it on; what is tested here is what it does when on
const DIRECT_DEF = lift(/\/\/ ── direct delivery \(0\.163\.6\)[\s\S]*?\/\/ ── end of direct delivery/, 'the direct delivery block');   // a file older than 0.163.6 has no such setting: its replay always makes the direct delivery
const DIRECT_ON = DIRECT_DEF ? new Function('process', 'setTimeout', 'console', DIRECT_DEF + '\n; return DIRECT_DELIVERY;')({ env: { LSPS2_DIRECT_DELIVERY: 'true' } }, () => ({ unref() {} }), console) : true;
const HOLD = lift(/function holdEntryAppend\(paymentHashHex, record\) \{[\s\S]*?\n\}\n/, 'holdEntryAppend');
const OPEN = lift(/async function openChannelAndForward\(req, promise, scidHex, paymentHashHex\) \{[\s\S]*?\n\}\n/, 'openChannelAndForward');
const SIB = lift(/function jitFailSiblings\(promise, req, why\) \{[\s\S]*?\n\}\n/, 'jitFailSiblings');

const WALLET = '02' + 'aa'.repeat(32);
const OTHER = '03' + 'bb'.repeat(32);
const H1 = 'e1'.repeat(32), H2 = 'e2'.repeat(32), H3 = 'e3'.repeat(32);
const sat = (n) => String(BigInt(n) * 1000n);
const ck = (n) => ({ chan_id: '900000', htlc_id: String(n) });
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };

// ── A. the window ──
{
  const last = new Map();
  const mk = (windowMs) => new Function('walletLastActiveMs', 'ACTIVE_WINDOW_MS', WRA + '; return walletRecentlyActive;')(last, windowMs);
  const f = mk(75000);
  last.set(WALLET, Date.now() - 10000);
  check(f(WALLET) === true && f(WALLET, 70000) === true, 'A1 heard 10 s ago: awake for the poll (75 s) and for the look at once (70 s)');
  last.set(WALLET, Date.now() - 72000);
  check(f(WALLET) === true && f(WALLET, 70000) === false, 'A2 heard 72 s ago: awake for the poll, NOT for the look at once');
  last.set(WALLET, Date.now() - 76000);
  check(f(WALLET) === false && f(WALLET, 70000) === false, 'A3 heard 76 s ago: awake for neither');
  check(f(OTHER) === false && f(OTHER, 70000) === false, 'A4 a wallet never heard: awake for neither');
  last.set(WALLET, Date.now() - 74000);
  check(f(WALLET, 999999) === true && f(WALLET, 80000) === true && mk(75000)(WALLET, 74500) === true, 'A5 a window asked longer than 75 s is 75 s — the look at once can never be the wider one');
  last.set(WALLET, Date.now() - 76000);
  check(f(WALLET, 999999) === false, 'A6 … so 76 s is not awake whatever window is asked');
  // the claim the design rests on: whoever passes the look at once passes the poll at any moment of its next interval
  let holds = true;
  for (let age = 0; age <= 70000; age += 500) for (let wait = 0; wait <= 5000; wait += 250) {
    const passAtOnce = age <= 70000, passAtTick = (age + wait) <= 75000;
    if (passAtOnce && !passAtTick) holds = false;
  }
  check(holds, 'A7 every wallet inside the 70-s window at the parking is inside the 75-s window at any moment of the next 5 s');
}

// ── B. jitLookAtOnce ──
async function partB() {
  const calls = [];
  const mk = (pollSecs, windowMs) => new Function('CONFIG', 'ACTIVE_WINDOW_MS', 'processPendingHtlcsForPubkey', 'console', 'setImmediate',
    LOOK + '\n; return { jitLookAtOnce, jitLookAtOnceWindowMs };')({ lsps2: { reconnect_poll_secs: pollSecs } }, windowMs,
    async (pk, opts) => { calls.push([pk, opts]); }, { error: () => {} }, setImmediate);
  let f = mk(5, 75000);
  check(f.jitLookAtOnceWindowMs() === 70000, 'B1 the window of the look at once is the 75 s less the poll\'s 5 s: 70 s');
  const r = f.jitLookAtOnce(WALLET, H1);
  check(r === true && calls.length === 0, 'B2 the look at once is asked for and has NOT run yet when the parking returns (the handler answers "hold" first)');
  await settle();
  check(calls.length === 1 && calls[0][0] === WALLET && calls[0][1] && calls[0][1].only === H1 && calls[0][1].at_once === true, 'B3 on the next turn the same replay runs, for that payment only, marked "at once"', JSON.stringify(calls));
  calls.length = 0;
  f = mk(80, 75000);
  check(f.jitLookAtOnce(WALLET, H1) === false, 'B4 a poll slower than the window leaves no window: no look at once is asked for');
  await settle();
  check(calls.length === 0, 'B5 … and none runs (the poll alone, as before)');
  f = mk(75, 75000);
  check(f.jitLookAtOnce(WALLET, H1) === false, 'B6 a poll as long as the window: none either');
  await settle();
  // a replay that throws does not take the adapter down
  const errs = [];
  const g = new Function('CONFIG', 'ACTIVE_WINDOW_MS', 'processPendingHtlcsForPubkey', 'console', 'setImmediate', LOOK + '\n; return jitLookAtOnce;')(
    { lsps2: { reconnect_poll_secs: 5 } }, 75000, async () => { throw new Error('boom'); }, { error: (m) => errs.push(m) }, setImmediate);
  g(WALLET, H1); await settle();
  check(errs.length === 1 && /look at once: processPendingHtlcsForPubkey error: boom/.test(errs[0]), 'B7 an error inside the look at once is written to the journal and goes no further');
}

// ── C. the replay ──
function replayWorld(o) {
  const w = { logs: [], emits: [], opened: [], writes: [], cancelled: [], lastHeardAgo: o.heardAgoMs, peer: o.peer !== false };
  w.console = { log: (...a) => w.logs.push(a.join(' ')), warn: (...a) => w.logs.push(a.join(' ')), error: (...a) => w.logs.push(a.join(' ')) };
  w.SM = { emit: (n, p) => w.emits.push([n, p]) };
  w.last = new Map(); if (Number.isFinite(o.heardAgoMs)) w.last.set(WALLET, Date.now() - o.heardAgoMs);
  w.pending = new Map(); w.inFlightOpens = new Set(); w.pendingJitBuys = new Map(); w.resolved = new Set();
  w.htlcInterceptor = { getCounters: () => ({ _lastWrite: (r) => w.writes.push(r) }) };
  w.openGate = null;   // a promise the stand-in opening waits on, when set
  w.replay = new Function('console', 'SM', 'CONFIG', 'ACTIVE_WINDOW_MS', 'walletLastActiveMs', 'isPeerConnected', 'isWalletOnline', 'pendingHtlcsForOfflineWallets', 'invoiceSecretsByHash', 'jitInflight',
    'trampolineForwardHeld', 'cancelHtlcWatchdog', 'lndGet', 'htlcInterceptor', 'pendingJitBuys', 'resolvedHtlcHashes', 'inFlightOpens', 'channelOpenFeeMsat', 'openChannelAndForward',
    'const DIRECT_DELIVERY = ' + DIRECT_ON + ';\nlet offlineHtlcsFailed = 0, offlineHtlcsSettled = 0;\n' + RULE + '\n' + WRA + '\n' + LOOK.replace(/function jitLookAtOnce\(pubkeyHex, paymentHashHex\) \{[\s\S]*$/, '') + '\n' + REPLAY + '\n; return processPendingHtlcsForPubkey;')(
    w.console, w.SM, { lsps2: { reconnect_poll_secs: 5, variable_ceiling_msat: sat(5000000) } }, 75000, w.last, async () => w.peer, () => true, w.pending, new Map(), new Map(),
    async () => false, (h) => w.cancelled.push(h), async () => ({ channels: [{ chan_id: String(BigInt('0xbb01')), active: true, alias_scids: [] }] }), w.htlcInterceptor, w.pendingJitBuys, w.resolved, w.inFlightOpens, () => 2000000n,
    async (req, promise, ref, hash) => { w.opened.push(hash); if (w.openGate) await w.openGate; return { incoming_circuit_key: req.incoming_circuit_key, action: 'SETTLE', preimage: Buffer.alloc(32, 7) }; });
  return w;
}
const parkJit = (w, hash, scid, client, n) => {
  w.pendingJitBuys.set(scid, { client_pubkey: client || WALLET, payment_size_msat: sat(50400), fee_msat: sat(21800), mode: 'fixed' });
  w.pending.set(hash, { client_pubkey: client || WALLET, promise_ref: scid, auto_fail_height: 900090, custom_records: {},
    entries: [{ incoming_circuit_key: ck(n || 1), outgoing_amount_msat: sat(72200), incoming_amount_msat: sat(72272), outgoing_expiry: '900050', outgoing_scid_hex: scid }] });
};
async function partC() {
  // C1 at once, the link up, heard 10 s ago
  let w = replayWorld({ heardAgoMs: 10000 }); parkJit(w, H1, 'aa01');
  await w.replay(WALLET, { only: H1, at_once: true }); await settle();
  check(w.opened.length === 1 && w.opened[0] === H1, 'C1 at once, link up, heard 10 s ago: the channel is opened for the parked payment');
  check(w.logs.some((l) => /awake — processing held HTLC e1e1e1e1e1e1e1e1… at once \(1 shard\(s\)\)/.test(l)) && !w.logs.some((l) => /back online/.test(l)), 'C2 … and the journal says "awake … at once", not "back online"');
  check(w.writes.length === 1 && w.writes[0].action === 'SETTLE' && !w.pending.has(H1) && w.cancelled[0] === H1 && !w.inFlightOpens.has('aa01'), 'C3 … the answer is written to LND, the parked record and its refund timer are cleared, the guard released');

  // C4 at once, heard 72 s ago: stays parked; the poll then opens it
  w = replayWorld({ heardAgoMs: 72000 }); parkJit(w, H1, 'aa01');
  await w.replay(WALLET, { only: H1, at_once: true }); await settle();
  check(w.opened.length === 0 && w.pending.has(H1) && w.writes.length === 0, 'C4 at once, heard 72 s ago: nothing is opened, the payment stays parked');
  check(w.logs.some((l) => /look at once: wallet 02aaaaaaaaaaaaaa… not heard within 70s — the payment stays parked for the poll/.test(l)), 'C5 … the journal says why');
  await w.replay(WALLET); await settle();
  check(w.opened.length === 1 && w.logs.some((l) => /back online — processing held HTLC e1e1e1e1e1e1e1e1… \(1 shard\(s\)\)/.test(l)), 'C6 … and the poll\'s replay (heard within 75 s) opens it, with the poll\'s own words');

  // C7 at once, heard 76 s ago: neither opens
  w = replayWorld({ heardAgoMs: 76000 }); parkJit(w, H1, 'aa01');
  await w.replay(WALLET, { only: H1, at_once: true }); await w.replay(WALLET); await settle();
  check(w.opened.length === 0 && w.pending.has(H1), 'C7 heard 76 s ago: neither the look at once nor the poll opens — the payment waits for the wallet, as before');

  // C8 at once, the link down
  w = replayWorld({ heardAgoMs: 1000, peer: false }); parkJit(w, H1, 'aa01');
  await w.replay(WALLET, { only: H1, at_once: true }); await settle();
  check(w.opened.length === 0 && w.pending.has(H1) && w.writes.length === 0, 'C8 at once, the wallet not a connected peer: nothing is opened, the payment stays parked');

  // C9 only the payment named
  w = replayWorld({ heardAgoMs: 1000 }); parkJit(w, H1, 'aa01', WALLET, 1); parkJit(w, H2, 'aa02', WALLET, 2); parkJit(w, H3, 'aa03', OTHER, 3);
  w.pending.set('f0'.repeat(32), { kind: 'forward', client_pubkey: WALLET, outgoing_scid_hex: 'bb01', entries: [{ incoming_circuit_key: ck(9) }] });
  await w.replay(WALLET, { only: H1, at_once: true }); await settle();
  check(w.opened.length === 1 && w.opened[0] === H1 && w.pending.has(H2) && w.pending.has(H3), 'C9 the look at once opens for the payment named and for no other parked payment of the wallet (nor another wallet\'s)');
  check(w.pending.get('f0'.repeat(32))._activeSince === undefined && w.writes.length === 1, 'C10 … a payment parked for a channel that is coming back is not touched (its own 4-second rule has not begun)');
  // … and the same hash parked as a forward kind is not opened at once
  w = replayWorld({ heardAgoMs: 1000 });
  w.pending.set(H1, { kind: 'forward', client_pubkey: WALLET, outgoing_scid_hex: 'bb01', entries: [{ incoming_circuit_key: ck(9) }] });
  await w.replay(WALLET, { only: H1, at_once: true }); await settle();
  check(w.opened.length === 0 && w.writes.length === 0 && w.pending.get(H1)._activeSince === undefined, 'C11 the look at once never handles a payment parked for a channel coming back, even when it is the one named');
  await w.replay(WALLET); await settle();
  check(typeof w.pending.get(H1)._activeSince === 'number' && w.writes.length === 0, 'C11b … the poll does, as before: its first sighting of the live channel starts that payment\'s own 4-second rule');

  // C12 the look at once and the poll together: one opening
  w = replayWorld({ heardAgoMs: 1000 }); parkJit(w, H1, 'aa01');
  let release; w.openGate = new Promise((r) => { release = r; });
  const a = w.replay(WALLET, { only: H1, at_once: true });
  const b = w.replay(WALLET);
  await a; await b; await settle();
  check(w.opened.length === 1, 'C12 the look at once and a tick of the poll in the same moment: ONE opening (the guard is taken before the opening begins)');
  await w.replay(WALLET); await settle();
  check(w.opened.length === 1, 'C13 … and a later tick while that opening still runs opens nothing more');
  release(); await settle();
  check(w.writes.length === 1 && !w.pending.has(H1), 'C14 … the one opening ends and is written once');

  // C15 the poll as before: every parked JIT payment of the wallet
  w = replayWorld({ heardAgoMs: 1000 }); parkJit(w, H1, 'aa01', WALLET, 1); parkJit(w, H2, 'aa02', WALLET, 2); parkJit(w, H3, 'aa03', OTHER, 3);
  await w.replay(WALLET); await settle();
  check(w.opened.length === 2 && w.opened.includes(H1) && w.opened.includes(H2) && w.pending.has(H3), 'C15 the poll\'s replay is unchanged: it opens for every parked JIT payment of that wallet, and for no other wallet\'s');

  // C16 a promise that is gone: failed back, at once as by the poll
  w = replayWorld({ heardAgoMs: 1000 }); parkJit(w, H1, 'aa01'); w.pendingJitBuys.delete('aa01');
  await w.replay(WALLET, { only: H1, at_once: true }); await settle();
  check(w.opened.length === 0 && w.writes.length === 1 && w.writes[0].action === 'FAIL' && !w.pending.has(H1), 'C16 a parked payment whose promise is gone is failed back by the look at once exactly as by the poll');
}

// ── D. the source ──
function partD() {
  const handler = lift(/async function handleInterceptedHtlc\(req\) \{[\s\S]*?\n\}\n/, 'handleInterceptedHtlc');
  const second = handler.slice(handler.indexOf('// v0.54.1 (d): the immediate-open path is RETIRED.'));
  const iPark = second.indexOf('const _dFirst = holdEntryAppend('), iTimer = second.indexOf('scheduleHtlcWatchdog(paymentHashHex, _dAutoFail, _dCap)'), iPush = second.indexOf('sendWakePush(promise.client_pubkey, _holdMs)'),
    iLook = second.indexOf('jitLookAtOnce(promise.client_pubkey, paymentHashHex);'), iRet = second.indexOf('return null;  // HOLD — the look at once or the reconnect-poll replays it');
  check(iPark > 0 && iTimer > iPark && iPush > iTimer && iLook > iPush && iRet > iLook, 'D1 the second parking (the link up): the payment is parked, the refund timer armed, the wake push asked — THEN the look at once is asked for, then "hold" is answered');
  check((src.match(/\bjitLookAtOnce\(/g) || []).length === 2, 'D2 jitLookAtOnce is called in ONE place (and defined once)');
  const first = handler.slice(handler.indexOf('if (!walletOnline) {'), handler.indexOf('// v0.54.1 (d): the immediate-open path is RETIRED.'));
  check(first.length > 500 && /offline — HOLDING/.test(first) && !/jitLookAtOnce/.test(first), 'D3 the first parking (the link down) asks for no look at once');
  check(!/jitLookAtOnce/.test(OPEN), 'D4 the parking after a failed opening (B-13) asks for none');
  const flush = lift(/async function flushVariable\(promise, scidHex, paymentHashHex\) \{[\s\S]*?\n\}\n/, 'flushVariable');
  check(!/jitLookAtOnce/.test(flush), 'D5 the path of a payment without an amount asks for none');
  const callers = (src.match(/processPendingHtlcsForPubkey\(/g) || []).length;
  check(callers === 3, 'D6 the replay is named three times in the source: its definition, the poll, the look at once (' + callers + ')');
  const tickFn = lift(/function reconnectPollTick\(\) \{[\s\S]*?\n\}\n/, 'reconnectPollTick');
  check(/processPendingHtlcsForPubkey\(pubkey\)\.catch/.test(tickFn), 'D7 the poll calls the replay with no options: its window is the 75 s, it names no payment');
  check(/const ACTIVE_WINDOW_MS = Math\.max\(5000, parseInt\(process\.env\.LSPS2_ACTIVE_WINDOW_MS \|\| '75000', 10\) \|\| 75000\);/.test(src) && /reconnect_poll_secs:\s+parseInt\(process\.env\.LSPS2_RECONNECT_POLL_SECS\s+\|\| '5',\s+10\)/.test(src), 'D8 the two settings stand as they were: 75 s and 5 s');
  check(/if \(inFlightOpens\.has\(held\.promise_ref\)\) continue;\s*\n\s*inFlightOpens\.add\(held\.promise_ref\);/.test(REPLAY), 'D9 the guard against two openings is read and set with nothing between');
}

// ── E. the opening when the wallet's link drops ──
function openWorld(o) {
  const w = { logs: [], emits: [], writes: [], reached: [], guard: [], held: [], parked: [], pushes: [], timers: [], peerAnswers: (o.peer || [true]).slice(), chans: (o.chans || [0, 0]).slice(), pend: o.pend || 0 };
  w.console = { log: (...a) => w.logs.push(a.join(' ')), warn: (...a) => w.logs.push(a.join(' ')), error: (...a) => w.logs.push(a.join(' ')) };
  w.SM = { emit: (n, p) => w.emits.push([n, p]) };
  w.htlcInterceptor = { getCounters: () => ({ _lastWrite: (r) => w.writes.push(r) }) };
  w.pending = new Map(); w.pendingJitBuys = new Map(); w.resolved = new Set(); w.byHash = new Map();
  w.fn = new Function('console', 'SM', 'CONFIG', 'OFFLINE_HOLD_ENABLED', 'OFFLINE_MIN_HEADROOM_BLOCKS', 'OFFLINE_HOLD_CAP_MS', 'jitGuard', 'isPeerConnected', 'htlcInterceptor', 'promiseByPaymentHash', 'resolvedHtlcHashes',
    'pendingHtlcsForOfflineWallets', 'pendingJitBuys', 'jitChannelsToPeer', 'jitPendingOpensToPeer', 'jitReserveOk', 'computeChannelSizeSats', 'leaseRememberWalletPeer', 'leaseTouch', 'openJitChannel', 'jitRecordOpen', 'jitFunding',
    'lndGet', 'scheduleHtlcWatchdog', 'sendWakePush', 'clientHoldCapMs', 'findChannelScid', 'sendToRouteV2Hard', 'routerClient', 'jitInflightPark', 'jitHeldFailed', 'jitHeldPaid', 'plRecord',
    'let trampolineForwardsAttempted = 0, trampolineForwardsFailed = 0, trampolineForwardsSucceeded = 0, offlineHtlcsHeld = 0, _peersCache = { ts: 1, set: new Set() };\n' + RULE + '\n' + SIB + '\n' + HOLD + '\n' + OPEN + '\n; return openChannelAndForward;')(
    w.console, w.SM, { lsps2: { sendtoroute_timeout_ms: 1000, htlc_safety_blocks: 6 }, channel: { jit_channel_reserve_percent: 0 } }, o.hold !== false, 18, 180000,
    { halted: () => false, walletBlocked: () => false, fail: (cp, why) => w.guard.push(['fail', cp, why]), settle: (cp) => w.guard.push(['settle', cp]), recordOpen: (cp) => w.guard.push(['open', cp]) },
    async () => { const a = w.peerAnswers.length > 1 ? w.peerAnswers.shift() : w.peerAnswers[0]; w.reached.push('link check: ' + a); return a; },
    w.htlcInterceptor, w.byHash, w.resolved, w.pending, w.pendingJitBuys,
    async () => (w.chans.length > 1 ? w.chans.shift() : w.chans[0]), async () => w.pend, async () => true, () => 88100, () => {}, () => {},
    async () => { w.reached.push('the opening'); const step = (o.open || ['ok']); const s = step.length > 1 ? step.shift() : step[0]; if (s !== 'ok') throw new Error(s); return { channelPoint: { output_index: 0 }, cp: 'cc'.repeat(32) + ':0', held: true }; },
    Object.assign(() => {}, { lastStamp: 1 }), { noteLadder: () => {} },
    async () => ({ block_height: o.tip || 900000 }), (h) => { w.timers.push(h); return 60000; }, async (pk) => { w.pushes.push(pk); }, () => 60000,
    async () => '17592186044416000016',
    async () => { w.reached.push('the payment to the wallet'); const s = o.send || 'SUCCEEDED'; if (s === 'throw-offline') throw new Error('unable to find a path: peer is not online'); if (s === 'HARD_TIMEOUT') return { status: 'HARD_TIMEOUT' }; if (s === 'SUCCEEDED') return { status: 'SUCCEEDED', preimage: Buffer.alloc(32, 9) }; return { status: 'FAILED', failure: { code: s } }; },
    {}, (x) => w.parked.push(x), (cp, why) => w.held.push(['abandon', cp, why]), (cp) => w.held.push(['paid', cp]), () => {});
  return w;
}
const REQ = () => ({ incoming_circuit_key: ck(1), incoming_amount_msat: sat(72272), outgoing_amount_msat: sat(72200), outgoing_expiry: '900050', auto_fail_height: '900090' });
const PROMISE = () => ({ client_pubkey: WALLET, payment_size_msat: sat(50400), fee_msat: sat(21800), payment_secret: Buffer.alloc(32, 3), total_amt_msat: sat(50400) });
async function partE() {
  // E1 the whole opening, nothing drops
  let w = openWorld({}); let p = PROMISE();
  let r = await w.fn(REQ(), p, 'aa01', H1);
  check(r && r.action === 'SETTLE' && w.guard.some((g) => g[0] === 'settle') && w.held.some((h) => h[0] === 'paid'), 'E1 nothing drops: the channel is opened, the wallet is paid, the payer\'s payment is settled');

  // E2 the link is already gone when the opening function starts
  w = openWorld({ peer: [false] }); p = PROMISE();
  r = await w.fn(REQ(), p, 'aa01', H1);
  check(r && r.action === 'FAIL' && r.failure_code === 15 && !w.reached.includes('the opening') && w.pending.size === 0, 'E2 the link gone at the opening function\'s own check: the payment is FAILED BACK to the payer at once — nothing is opened and it is NOT parked', JSON.stringify(r));
  check(w.logs.some((l) => /not a live LND peer at open time — FAIL fast/.test(l)) && w.guard.length === 0, 'E3 … the journal says so; the guard counts nothing');

  // E4 the link drops DURING the opening: enough blocks left, LND made no channel
  w = openWorld({ open: ['peer 02aa is not online'], tip: 900000 }); p = PROMISE();
  r = await w.fn(REQ(), p, 'aa01', H1);
  check(r === null && w.pending.has(H1) && w.pending.get(H1).entries.length === 1 && w.pending.get(H1).promise_ref === 'aa01', 'E4 the link drops during the opening (90 blocks left, no channel made): the answer is HOLD and the payment is PARKED AGAIN under its hash');
  check(w.timers.length === 1 && w.pushes.length === 1 && w.guard.length === 0 && w.held.length === 0, 'E5 … its refund timer is armed and a wake push asked; the guard counts nothing, nothing is published');
  check(p._openCount === 0 && w.logs.some((l) => /\[A3\] attempt released/.test(l)), 'E6 … the one-opening-per-promise count is given back (LND made no channel)');
  // the wallet is back: the replay calls the opening again for the same promise
  const w2 = openWorld({}); w2.pending = w.pending;   // a fresh stand-in LND that opens; the same promise object
  r = await w2.fn(REQ(), p, 'aa01', H1);
  check(r && r.action === 'SETTLE' && p._openCount === 1, 'E7 … and when the wallet is back the opening runs again for the same promise and pays the wallet (one more attempt is allowed)');

  // E8 the link drops during the opening but LND shows a channel pending to the wallet
  w = openWorld({ open: ['rpc error: code = DeadlineExceeded desc = 4 DEADLINE_EXCEEDED after 25s'], pend: 1 }); p = PROMISE();
  r = await w.fn(REQ(), p, 'aa01', H1);
  check(r === null && w.pending.has(H1) && p._openCount === 1 && w.logs.some((l) => /\[A3\] attempt KEPT/.test(l)), 'E8 the opening fails and LND shows a channel pending to the wallet: parked again, but the count is KEPT');
  const w3 = openWorld({}); r = await w3.fn(REQ(), p, 'aa01', H1);
  check(r && r.action === 'FAIL' && !w3.reached.includes('the opening') && w3.logs.some((l) => /A3: open attempt #2 for one promise — REFUSED/.test(l)), 'E9 … so the next opening for that promise is REFUSED and the payment is failed back to the payer');

  // E10 the link drops during the opening, too few blocks left
  w = openWorld({ open: ['peer 02aa is not online'], tip: 900085 }); p = PROMISE();
  r = await w.fn(REQ(), p, 'aa01', H1);
  check(r && r.action === 'FAIL' && w.pending.size === 0 && w.logs.some((l) => /disconnect mid-open but hold gates failed/.test(l)), 'E10 the link drops during the opening with 5 blocks left (18 are asked): NOT parked — failed back to the payer');

  // E11 the hold feature off
  w = openWorld({ open: ['peer 02aa is not online'], hold: false }); p = PROMISE();
  r = await w.fn(REQ(), p, 'aa01', H1);
  check(r && r.action === 'FAIL' && w.pending.size === 0, 'E11 … and with the provider\'s hold switched off: failed back to the payer');

  // E12 the channel is open; the payment to the wallet fails (the wallet gone before it claimed)
  w = openWorld({ send: 'TEMPORARY_CHANNEL_FAILURE' }); p = PROMISE();
  r = await w.fn(REQ(), p, 'aa01', H1);
  check(r && r.action === 'FAIL' && w.pending.size === 0, 'E12 the channel is open and the payment to the wallet fails: the payer\'s payment is FAILED BACK — it is not parked again');
  check(w.guard.some((g) => g[0] === 'fail') && w.held.some((h) => h[0] === 'abandon'), 'E13 … the guard counts a failed opening for the wallet, and the held funding is abandoned (nothing published)');
  w = openWorld({ send: 'throw-offline' }); p = PROMISE();
  r = await w.fn(REQ(), p, 'aa01', H1);
  check(r && r.action === 'FAIL' && w.guard.some((g) => g[0] === 'fail') && w.held.some((h) => h[0] === 'abandon'), 'E14 … the same when LND refuses the payment outright because the wallet is offline');

  // E15 the channel is open; LND still owns the payment to the wallet after its time limit
  w = openWorld({ send: 'HARD_TIMEOUT' }); p = PROMISE();
  r = await w.fn(REQ(), p, 'aa01', H1);
  check(r === null && w.parked.length === 1 && !w.guard.some((g) => g[0] === 'fail') && w.held.length === 0, 'E15 the channel is open and LND still owns the payment to the wallet after its time limit: the payer\'s payment is HELD and LND is asked what became of it (no failure counted yet)');
}

partB().then(partC).then(() => { partD(); return partE(); }).catch((e) => { fails++; console.log('FAIL · threw: ' + (e && e.stack || e)); }).then(() => {
  console.log(fails ? `\nFAILED: ${fails}` : '\nPASS · jit-look-at-once (A1–A7, B1–B7, C1–C16 and C11b, D1–D9, E1–E15)');
  process.exit(fails ? 1 : 0);
});
