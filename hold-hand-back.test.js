// A PAYMENT HELD FOR A WALLET THAT IS AWAY, AND ITS END — as written in lij-adapter.js.
// A Lightning payment arrives for a wallet that has a channel here and is away. The adapter holds it. Its end is one
// of two: the wallet is back and the adapter hands the payment back to LND, which passes the payer's own payment on
// over the wallet's channel (RESUME); or the hold ends and the payment goes back to its payer (FAIL). The adapter
// makes no payment of its own on this way (the direct delivery, LSPS2_DIRECT_DELIVERY, is off here).
// The functions are lifted out of the adapter's own source and run together in one scope, with stand-ins only for
// LND and for the clock (the way of refund-timer-open.test.js; the clock is a counted one).
//   node hold-hand-back.test.js
//
//   A  the orders of the hold's end: the wallet back, the hold's end, both close together, two looks at once
//   B  the length of the hold: the wallet's choice inside the blocks the payment has; the hold's end by LND's height
//   C  the source
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'lij-adapter.js'), 'utf8');
let fails = 0;
const ok = (m) => console.log('  ok · ' + m);
const check = (cond, m, extra) => { if (!cond) { fails++; console.log('FAIL · ' + m + (extra ? ' — ' + extra : '')); } else ok(m); };
const lift = (re, name) => { const m = src.match(re); if (!m) { fails++; console.log('FAIL · cannot find ' + name + ' in lij-adapter.js'); return ''; } return m[0]; };

const RULE = lift(/\/\/ ── the arrived-amount rule \(0\.130\.1\)[\s\S]*?\/\/ ── end of the arrived-amount rule/, 'the arrived-amount rule block')
  + '\n' + lift(/\/\/ ── the own-payment end rule \(0\.163\.2[\s\S]*?\/\/ ── end of the own-payment end rule/, 'the own-payment end rule block');
const WRA = lift(/function walletRecentlyActive\(pubkeyHex, withinMs\) \{[\s\S]*?\n\}\n/, 'walletRecentlyActive');
const LOOK = lift(/function jitLookAtOnceWindowMs\(\) \{[\s\S]*?\/\/ ── end of the look at once/, 'the look-at-once block');
const CAP = lift(/function clientHoldCapMs\(pk\) \{[\s\S]*?\n\}\n/, 'clientHoldCapMs');
const HOLD = lift(/function holdEntryAppend\(paymentHashHex, record\) \{[\s\S]*?\n\}\n/, 'holdEntryAppend');
const TIMER = lift(/function scheduleHtlcWatchdog\(paymentHashHex, autoFailHeight, capMs\) \{[\s\S]*?\n\}\n/, 'scheduleHtlcWatchdog');
const CANCEL = lift(/function cancelHtlcWatchdog\(paymentHashHex\) \{[\s\S]*?\n\}\n/, 'cancelHtlcWatchdog');
const REPLAY = lift(/async function processPendingHtlcsForPubkey\(pubkeyHex, opts\) \{[\s\S]*?\n\}\n/, 'processPendingHtlcsForPubkey');
const DELIVER = lift(/async function trampolineForwardHeld\(held, paymentHashHex, invSec\) \{[\s\S]*?\n\}\n/, 'trampolineForwardHeld');
const DIRECT_DEF = lift(/\/\/ ── direct delivery \(0\.163\.6\)[\s\S]*?\/\/ ── end of direct delivery/, 'the direct delivery block');
const DIRECT_OFF = DIRECT_DEF ? new Function('process', 'setTimeout', 'console', DIRECT_DEF + '\n; return DIRECT_DELIVERY;')({ env: {} }, () => ({ unref() {} }), console) : false;
const BLOCKS = lift(/\/\/ ── the held payment's own blocks[\s\S]*?\/\/ ── end of the held payment's own blocks/, 'the block of the held payment\'s own blocks');
const HEIGHT_LINE = lift(/\nlet \w+BlockHeight = 0;[^\n]*/, 'the adapter\'s own line for the height the refund timer reads');
const CONSTS = lift(/const JIT_NO_HOLD_OPEN_MS = \d+;[^\n]*\nconst JIT_HOLD_OVER_LOOK_MS = \d+;[^\n]*\n/, 'the two numbers of the refund timer');
const POLL = lift(/function reconnectPollTick\(\) \{[\s\S]*?\n\}\n/, 'reconnectPollTick');
const HANDLER = lift(/async function handleInterceptedHtlc\(req\) \{[\s\S]*?\n\}\n/, 'handleInterceptedHtlc');
// the hold decision for a wallet with a channel, as written: from its look at the peer list to its own "hold" answer
const FWD_FROM = '          const fwdListed = await isPeerConnected(c.remote_pubkey);';
const FWD_TO = '          return null;  // HOLD -- reconnect-poll RESUMEs it\n';
const FWD = HANDLER.slice(HANDLER.indexOf(FWD_FROM), HANDLER.indexOf(FWD_TO) + FWD_TO.length);
check(HANDLER.indexOf(FWD_FROM) > 0 && HANDLER.indexOf(FWD_TO) > HANDLER.indexOf(FWD_FROM), 'the hold decision for a wallet with a channel is found in the handler, whole');

const WALLET = '02' + 'aa'.repeat(32);
const H1 = 'e1'.repeat(32);
const sat = (n) => String(BigInt(n) * 1000n);
const ck = (n) => ({ chan_id: '900000', htlc_id: String(n) });
const TIP = 900000;
const drain = async () => { for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)); };
let ranToTheEnd = false;
process.on('exit', () => { if (!ranToTheEnd) { console.log('FAIL · hold-hand-back stopped ahead of its end (a call did not end)'); process.exitCode = 1; } });

// ── the counted clock ──
function clock() {
  let now = 1800000000000, seq = 0; const timers = new Map();
  const c = {
    t0: now,
    at: () => now - c.t0,
    Date: { now: () => now },
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn }); return { id, unref() { return this; } }; },
    clearTimeout: (h) => { if (h && h.id) timers.delete(h.id); },
    setImmediate: (fn) => setImmediate(fn),
    sleep: (ms) => new Promise((r) => c.setTimeout(r, ms)),
    pendingTimers: () => timers.size,
    advance: async (ms) => {
      const end = now + ms;
      for (;;) {
        await drain();
        let next = null;
        for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next.t.at || (t.at === next.t.at && id < next.id))) next = { id, t };
        if (!next) break;
        timers.delete(next.id); now = Math.max(now, next.t.at); next.t.fn();
      }
      now = end; await drain();
    },
  };
  return c;
}

// ── the world: LND's height, LND's channel list, the stream's answers, the wallet's journal, the wake pushes ──
function world(o) {
  o = o || {};
  const c = clock();
  const w = { c, logs: [], writes: [], paid: [], attempts: [], pushes: [], listAsked: [], listMs: 0, tip: TIP, tipThrows: false, peer: true, ceilingMs: o.ceilingMs == null ? 43200000 : o.ceilingMs };
  w.console = { log: (...a) => w.logs.push(a.join(' ')), warn: (...a) => w.logs.push(a.join(' ')), error: (...a) => w.logs.push(a.join(' ')) };
  w.prefs = {}; if (typeof o.holdMs === 'number') w.prefs[WALLET] = { hold_ms: o.holdMs };
  w.last = new Map(); w.pending = new Map(); w.secrets = new Map(); w.inflight = new Map(); w.watchdogs = new Map(); w.resolved = new Set();
  w.channels = [{ chan_id: String(BigInt('0xaabb')), active: true, alias_scids: [] }];
  w.htlcInterceptor = { getCounters: () => ({ _lastWrite: (r) => w.writes.push({ at: c.at(), action: r.action, ck: r.incoming_circuit_key.chan_id + ':' + r.incoming_circuit_key.htlc_id }) }) };
  const lndGet = async (p) => {
    if (p === '/v1/channels') { w.listAsked.push(c.at()); if (w.listMs) await c.sleep(w.listMs); return { channels: w.channels }; }
    if (p === '/v1/getinfo') { if (w.tipThrows) throw new Error('LND does not answer'); return { block_height: w.tip }; }
    return null;
  };
  const names = ['console', 'SM', 'CONFIG', 'Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'ACTIVE_WINDOW_MS', 'OFFLINE_HOLD_ENABLED', 'OFFLINE_HOLD_CAP_MS', 'OFFLINE_MIN_HEADROOM_BLOCKS', 'clientPrefs',
    'walletLastActiveMs', 'isPeerConnected', 'isWalletOnline', 'pendingHtlcsForOfflineWallets', 'invoiceSecretsByHash', 'jitInflight', 'htlcWatchdogs', 'resolvedHtlcHashes', 'pendingJitBuys', 'inFlightOpens',
    'htlcInterceptor', 'lndGet', 'attemptJournalWrite', 'sendWakePush', 'sendToRouteV2Hard', 'routerClient', 'plRecord', 'leaseTouch'];
  const vals = [w.console, { emit: () => {} }, { lsps2: { reconnect_poll_secs: 5, htlc_safety_blocks: 10, sendtoroute_timeout_ms: 1000 } },
    c.Date, c.setTimeout, c.clearTimeout, c.setImmediate, 75000, true, w.ceilingMs, o.headroom == null ? 18 : o.headroom, w.prefs,
    w.last, async () => w.peer, () => true, w.pending, w.secrets, w.inflight, w.watchdogs, w.resolved, new Map(), new Set(),
    w.htlcInterceptor, lndGet, (h, outcome) => w.attempts.push(outcome), async (pk, ms) => { w.pushes.push(ms); },
    async (client, hash, route) => { w.paid.push({ at: c.at(), msat: route.total_amt_msat }); return { status: 'SUCCEEDED', preimage: Buffer.alloc(32, 9) }; }, {}, () => {}, () => {}];
  const body = 'const DIRECT_DELIVERY = ' + DIRECT_OFF + ';\n'
    + 'let offlineHtlcsFailed = 0, offlineHtlcsSettled = 0, offlineHtlcsHeld = 0, trampolineForwardsAttempted = 0, trampolineForwardsFailed = 0, trampolineForwardsSucceeded = 0, _peersCache = { ts: 1, set: new Set() };\n'
    + HEIGHT_LINE + '\nconst JIT_INFLIGHT_HEADROOM_BLOCKS = 3;\n' + CONSTS + '\n'
    + RULE + '\n' + WRA + '\n' + LOOK + '\n' + CAP + '\n' + HOLD + '\n' + TIMER + '\n' + CANCEL + '\n' + DELIVER + '\n' + REPLAY + '\n' + BLOCKS + '\n'
    + 'async function theHoldDecision(req, c, outgoingScidDecimal) {\n  const RESUME = { incoming_circuit_key: req.incoming_circuit_key, action: \'RESUME\' }; const _dtHash = \'e1e1\';\n  try {\n' + FWD + '\n  } catch (e) { return \'threw: \' + e.message; }\n}\n'
    + '; return { theHoldDecision, processPendingHtlcsForPubkey, scheduleHtlcWatchdog, holdEntryAppend, clientHoldCapMs, heldBlockEnd: (typeof heldBlockEnd === \'function\') ? heldBlockEnd : null, lndTip: () => (typeof lndTipSeen === \'number\' ? lndTipSeen : -1) };';
  w.api = new Function(...names, body)(...vals);
  return w;
}
const actions = (w) => w.writes.map((x) => x.action + ' ' + x.ck.split(':')[1] + '@' + x.at).join(', ') || '(nothing)';
// a payment of one part held for the wallet (the record and its timer, as the hold decision writes them)
function park(w, o) {
  o = o || {};
  const rec = { kind: 'forward', incoming_circuit_key: ck(1), client_pubkey: WALLET, outgoing_scid_hex: 'aabb', outgoing_amount_msat: sat(1000), incoming_amount_msat: sat(1001), outgoing_expiry: String(TIP + 50),
    auto_fail_height: o.autoFail || TIP + 205, htlc_received_at: w.c.Date.now(), promise_ref: null, custom_records: {} };
  w.api.holdEntryAppend(H1, rec);
  w.api.scheduleHtlcWatchdog(H1, rec.auto_fail_height, w.api.clientHoldCapMs(WALLET));
  if (o.parts === 2) w.api.holdEntryAppend(H1, Object.assign({}, rec, { incoming_circuit_key: ck(2) }));
  return w.pending.get(H1);
}
// one look of the poll for the wallet (the wallet has just been heard); the call is handed back unawaited
async function look(w) { w.last.set(WALLET, w.c.Date.now()); const p = w.api.processPendingHtlcsForPubkey(WALLET); await drain(); return { p }; }   // { p }: the call itself, unawaited — it may be waiting for LND
async function looks(w, n) { for (let i = 0; i < n; i++) { const { p } = await look(w); await w.c.advance(5000); await p; } }
const gone = (w) => !w.pending.has(H1) && !w.watchdogs.has(H1) && w.c.pendingTimers() === 0;

async function partA() {
  check(DIRECT_OFF === false, 'A0 with no setting the direct delivery is off: these orders run the hand-back to LND');
  check(DIRECT_DEF && new Function('process', 'setTimeout', 'console', DIRECT_DEF + '\n; return DIRECT_DELIVERY;')({ env: { LSPS2_DIRECT_DELIVERY: 'true' } }, () => ({ unref() {} }), console) === false, 'A0b with the provider\'s setting at true it is off as well');
  // A1 the wallet is back at 10 s
  let w = world({ holdMs: 60000 }); park(w);
  await w.c.advance(10000); await looks(w, 4); await w.c.advance(120000);
  check(w.writes.length === 1 && w.writes[0].action === 'RESUME' && w.writes[0].at === 15000 && gone(w) && w.attempts.length === 0, 'A1 the wallet is back at 10 s: the second look hands the payment back to LND — RESUME once; the record and its timer are gone; nothing follows', actions(w));

  // A2 the wallet stays away
  w = world({ holdMs: 60000 }); park(w);
  await w.c.advance(65000);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.writes[0].at === 60000 && gone(w) && w.attempts.join() === 'RETRACTED', 'A2 the wallet stays away: at the hold\'s end (60 s) the payment goes back to its payer — FAIL once; the wallet\'s journal gets one line', actions(w) + ' · journal ' + w.attempts.join());
  await w.c.advance(5000); await looks(w, 3);
  check(w.writes.length === 1, 'A3 … the wallet comes back at 70 s: nothing more is written', actions(w));

  // A4 back 2 s ahead of the hold's end
  w = world({ holdMs: 60000 }); park(w);
  await w.c.advance(58000); await looks(w, 2);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.writes[0].at === 60000 && gone(w), 'A4 the wallet is back at 58 s, one look ahead of the hold\'s end: the hold ends at 60 s — FAIL once, and the look after it writes nothing', actions(w));

  // A5 the hold ends while a look waits for LND's channel list
  w = world({ holdMs: 60000 }); park(w)._activeSince = w.c.Date.now();
  await w.c.advance(59000); w.listMs = 3000;
  let p = (await look(w)).p; await w.c.advance(5000); await p; await w.c.advance(120000);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.writes[0].at === 60000 && gone(w), 'A5 the hold ends at 60 s while a look (begun at 59 s) waits 3 s for LND\'s channel list: FAIL once; the look writes nothing when LND\'s list comes', actions(w));

  // A6 two looks at once
  w = world({ holdMs: 600000 }); park(w)._activeSince = w.c.Date.now();
  await w.c.advance(10000); w.listMs = 7000;
  const pA = (await look(w)).p; await w.c.advance(5000); const pB = (await look(w)).p; await w.c.advance(10000); await pA; await pB; await w.c.advance(600000);
  check(w.writes.length === 1 && w.writes[0].action === 'RESUME' && gone(w), 'A6 two looks at once (LND answers its channel list after 7 s, a look starts each 5 s): RESUME once', actions(w));

  // A7 the channel is not active
  w = world({ holdMs: 60000 }); park(w); w.channels[0].active = false;
  await w.c.advance(10000); await looks(w, 12);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.writes[0].at === 60000 && gone(w), 'A7 the wallet is back and its channel stays inactive: FAIL once at the hold\'s end', actions(w));

  // A8 two parts
  w = world({ holdMs: 60000 }); park(w, { parts: 2 });
  await w.c.advance(10000); await looks(w, 4); await w.c.advance(120000);
  check(w.writes.length === 2 && w.writes.every((x) => x.action === 'RESUME') && new Set(w.writes.map((x) => x.ck)).size === 2 && gone(w), 'A8 a payment of two parts, the wallet back at 10 s: each part gets RESUME once', actions(w));
  w = world({ holdMs: 60000 }); park(w, { parts: 2 });
  await w.c.advance(65000); await looks(w, 2);
  check(w.writes.length === 2 && w.writes.every((x) => x.action === 'FAIL' && x.at === 60000) && new Set(w.writes.map((x) => x.ck)).size === 2 && gone(w) && w.attempts.length === 1, 'A9 a payment of two parts, the wallet away: each part gets FAIL once at the hold\'s end; one journal line', actions(w));

  // A10 a look 1 ms ahead of the hold's end
  w = world({ holdMs: 60000 }); park(w)._activeSince = w.c.Date.now();
  await w.c.advance(59999); p = (await look(w)).p; await w.c.advance(2); await p; await w.c.advance(120000);
  check(w.writes.length === 1 && w.writes[0].action === 'RESUME' && w.writes[0].at === 59999 && gone(w) && w.attempts.length === 0, 'A10 a look 1 ms ahead of the hold\'s end: RESUME once; the hold\'s end writes nothing', actions(w));
  return w;
}

async function partB() {
  const REQ = (left) => ({ incoming_circuit_key: ck(1), payment_hash: Buffer.from(H1, 'hex'), incoming_amount_msat: sat(1001), outgoing_amount_msat: sat(1000), outgoing_expiry: String(TIP + 10), auto_fail_height: String(TIP + left), custom_records: {} });
  const C = { remote_pubkey: WALLET, active: false };
  // B1 a payment with 19 blocks at LND, the wallet's hold 12 h, the provider's ceiling 12 h
  let w = world({ holdMs: 43200000 }); w.peer = false;
  let r = await w.api.theHoldDecision(REQ(19), C, String(BigInt('0xaabb')));
  const set1 = [...w.logs].reverse().find((l) => /watchdog scheduled/.test(l)) || '';
  check(r === null && w.pending.has(H1) && w.pushes.length === 1 && w.pushes[0] === 600000, 'B1 a payment that has 19 blocks at LND, a wallet whose hold is 12 h: the hold is 10 minutes (one block over the 18 kept back), and the wake states 10 minutes', 'answer ' + JSON.stringify(r) + ' · wake ' + w.pushes.join() + ' · ' + set1);
  await w.c.advance(600000 + 10);
  check(w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.writes[0].at === 600000, 'B2 … and the hold ends at 10 minutes: FAIL once', actions(w));
  // B3 the blocks allow the wallet's whole choice
  w = world({ holdMs: 43200000 }); w.peer = false;
  r = await w.api.theHoldDecision(REQ(200), C, String(BigInt('0xaabb')));
  check(r === null && w.pushes[0] === 43200000, 'B3 a payment that has 200 blocks at LND, a wallet whose hold is 12 h: the hold is 12 h', 'wake ' + w.pushes.join());
  // B4 a payment with 18 blocks: not held
  w = world({ holdMs: 43200000 }); w.peer = false;
  r = await w.api.theHoldDecision(REQ(18), C, String(BigInt('0xaabb')));
  check(r && r.action === 'RESUME' && !w.pending.has(H1) && w.c.pendingTimers() === 0, 'B4 a payment that has 18 blocks at LND: not held — it is handed to LND at once', JSON.stringify(r));

  // B5 the hold's end by LND's height
  const end = w.api.heldBlockEnd;
  check(typeof end === 'function', 'B5 the adapter has a look at LND\'s height for the payments it holds (heldBlockEnd)');
  if (typeof end !== 'function') return;
  w = world({ holdMs: 43200000 }); park(w, { autoFail: TIP + 30 });
  await w.c.advance(60000);
  w.tip = TIP + 11; let n = await w.api.heldBlockEnd(); await w.c.advance(10);
  check(n === 0 && w.writes.length === 0 && w.pending.has(H1), 'B6 a held payment whose own block at LND is 19 blocks ahead: the look leaves it held', actions(w));
  w.tip = TIP + 12; n = await w.api.heldBlockEnd(); await w.c.advance(10);
  check(n === 1 && w.writes.length === 1 && w.writes[0].action === 'FAIL' && gone(w) && w.attempts.join() === 'RETRACTED', 'B7 … 18 blocks ahead: the hold ends — FAIL once, one journal line, the record and its timer gone', actions(w) + ' · journal ' + w.attempts.join());
  n = await w.api.heldBlockEnd(); await w.c.advance(43200000);
  check(n === 0 && w.writes.length === 1, 'B8 … a second look and the 12 hours after it write nothing more', actions(w));

  // B9 LND's height is not to be had
  w = world({ holdMs: 43200000 }); park(w, { autoFail: TIP + 30 }); w.tip = TIP + 25; w.tipThrows = true;
  n = await w.api.heldBlockEnd(); await w.c.advance(10);
  check(n === 0 && w.writes.length === 0 && w.pending.has(H1) && w.watchdogs.has(H1), 'B9 LND gives no height: the look decides nothing; the payment stays held and its timer stands', actions(w));
  w.tipThrows = false; w.tip = 0;
  n = await w.api.heldBlockEnd(); await w.c.advance(10);
  check(n === 0 && w.writes.length === 0 && w.pending.has(H1), 'B10 LND gives the height 0: the look decides nothing', actions(w));

  // B11 the setting of the blocks kept back, at 0
  w = world({ holdMs: 43200000, headroom: 0 }); park(w, { autoFail: TIP + 30 });
  w.tip = TIP + 26; n = await w.api.heldBlockEnd(); await w.c.advance(10);
  check(n === 0 && w.writes.length === 0, 'B11 with LSPS2_OFFLINE_MIN_HEADROOM_BLOCKS at 0, 4 blocks ahead of LND\'s own block: held', actions(w));
  w.tip = TIP + 27; n = await w.api.heldBlockEnd(); await w.c.advance(10);
  check(n === 1 && w.writes.length === 1 && w.writes[0].action === 'FAIL', 'B12 … 3 blocks ahead: the hold ends — the look keeps 3 blocks whatever the setting says', actions(w));

  // B13 the look and a hand-back in one turn of the poll
  w = world({ holdMs: 43200000 }); park(w, { autoFail: TIP + 30 })._activeSince = w.c.Date.now();
  await w.c.advance(10000); w.tip = TIP + 12; w.listMs = 50;
  const pl = (await look(w)).p; const pe = w.api.heldBlockEnd(); await w.c.advance(5000); await pl; await pe; await w.c.advance(43200000);
  check(w.writes.length === 1 && gone(w), 'B13 the look at LND\'s height and a hand-back in one turn of the poll: one answer in all', actions(w));

  // B14 records the look leaves alone
  w = world({ holdMs: 43200000 }); const h14 = park(w, { autoFail: TIP + 30 }); h14._delivering = 'a direct delivery'; w.tip = TIP + 29;
  n = await w.api.heldBlockEnd(); await w.c.advance(10);
  check(n === 0 && w.writes.length === 0 && w.pending.has(H1), 'B14 a held payment whose own delivery is under way: the look leaves it to that delivery', actions(w));
  // B15 a payment parked for a channel opening
  const H2 = 'e2'.repeat(32);
  const parkJit = (w, o) => { w.api.holdEntryAppend(H2, Object.assign({ kind: 'jit', incoming_circuit_key: ck(7), client_pubkey: WALLET, outgoing_scid_hex: 'aa01', outgoing_amount_msat: sat(1000), incoming_amount_msat: sat(1001), outgoing_expiry: String(TIP + 50), auto_fail_height: TIP + 30, htlc_received_at: w.c.Date.now(), promise_ref: 'aa01', custom_records: {} }, o || {})); w.api.scheduleHtlcWatchdog(H2, TIP + 30, 43200000); return w.pending.get(H2); };
  w = world({ holdMs: 43200000 }); parkJit(w); w.tip = TIP + 11;
  n = await w.api.heldBlockEnd(); await w.c.advance(10);
  check(n === 0 && w.writes.length === 0 && w.pending.has(H2), 'B15 a payment parked for a channel opening, 19 blocks ahead of its own block at LND: the look leaves it parked', actions(w));
  w.tip = TIP + 12; n = await w.api.heldBlockEnd(); await w.c.advance(10);
  check(n === 1 && w.writes.length === 1 && w.writes[0].action === 'FAIL' && w.writes[0].ck === '900000:7' && !w.pending.has(H2) && !w.watchdogs.has(H2), 'B16 … 18 blocks ahead, and no opening under way for it: the hold ends — FAIL once, the record and its timer gone', actions(w));
  w = world({ holdMs: 43200000 }); parkJit(w)._delivering = 'an opening'; w.tip = TIP + 29;
  n = await w.api.heldBlockEnd(); await w.c.advance(10);
  check(n === 0 && w.writes.length === 0 && w.pending.has(H2), 'B17 a parked payment whose opening is under way: the look leaves it to that opening', actions(w));
  // B18 LND's height as the adapter has last read it
  w = world({ holdMs: 43200000 }); park(w, { autoFail: TIP + 200 });
  check(w.api.lndTip() === 0, 'B18 with no read yet the adapter\'s figure for LND\'s height reads 0', String(w.api.lndTip()));
  w.tip = TIP + 5; await w.api.heldBlockEnd();
  check(w.api.lndTip() === TIP + 5, 'B19 the look keeps the height it read', String(w.api.lndTip()));
  w.tipThrows = true; await w.api.heldBlockEnd();
  check(w.api.lndTip() === TIP + 5, 'B20 a read that does not answer leaves the last height in place', String(w.api.lndTip()));
  w.tipThrows = false; w.tip = TIP + 2; await w.api.heldBlockEnd();
  check(w.api.lndTip() === TIP + 5, 'B21 a read that gives a lower height leaves the higher in place', String(w.api.lndTip()));
}

function partC() {
  check(/const _holdMs = scheduleHtlcWatchdog\(pHash, fwdAutoFail, fwdHoldCap\);/.test(FWD), 'C1 the hold decision hands its own figure (the wallet\'s choice inside the payment\'s blocks) to the timer');
  const fwdPath = REPLAY.slice(REPLAY.indexOf("const chans = await lndGet('/v1/channels')"), REPLAY.indexOf("console.log(`[B-1] channel back -- RESUME"));
  check(/if \(pendingHtlcsForOfflineWallets\.get\(paymentHashHex\) !== held\) continue;/.test(fwdPath), 'C2 after LND\'s channel list the look asks whether the record is still this one, and writes RESUME only then');
  check(/heldBlockEnd\(\)\.catch\(/.test(POLL), 'C3 each turn of the poll starts the look at LND\'s height');
  check(/scheduleHtlcWatchdog\(paymentHashHex, held\.auto_fail_height, 1\)/.test(BLOCKS) && !/_lastWrite/.test(BLOCKS) && !/attemptJournalWrite/.test(BLOCKS), 'C4 the look ends a hold through the refund timer: one place sends a held payment back and writes the journal line');
  check(/if \(htlcInterceptor && typeof htlcInterceptor\.setTip === 'function'\) htlcInterceptor\.setTip\(lndTipSeen\);/.test((src.match(/async function lndTipRead\(\) \{[\s\S]*?\n\}\n/) || [''])[0]), 'C6 the stream code is given LND\'s height each time the adapter reads it');
  check(/if \(Date\.now\(\) - lndTipSeenAt >= 4000\) lndTipRead\(\)\.catch\(/.test(POLL) && POLL.indexOf('lndTipRead()') < POLL.indexOf('if (pendingHtlcsForOfflineWallets.size === 0) return;'), 'C7 each turn of the poll reads LND\'s height when the last read is 15 s old, held payments or none');
  check(/const HELD_END_FLOOR_BLOCKS = 3;/.test(BLOCKS) && /Math\.max\(HELD_END_FLOOR_BLOCKS, OFFLINE_MIN_HEADROOM_BLOCKS\)/.test(BLOCKS), 'C5 the blocks the look keeps: the setting, and 3 at the least');
}

(async () => {
  await partA(); await partB(); partC();
  ranToTheEnd = true;
  console.log(fails ? '\nFAIL · hold-hand-back: ' + fails + ' check(s)' : '\nPASS · hold-hand-back (A0–A10, B1–B21, C1–C7)');
  process.exit(fails ? 1 : 0);
})().catch((e) => { ranToTheEnd = true; console.log('FAIL · threw: ' + (e && e.stack || e)); process.exit(1); });
