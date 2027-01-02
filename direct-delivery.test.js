// 0.163.6 — DIRECT DELIVERY IS OFF UNLESS THE PROVIDER TURNS IT ON — as written in lij-adapter.js.
// A payment held for a wallet that was away is delivered, once the wallet is back, in one of two ways: the adapter
// hands it back to LND, which passes the payer's own payment on over the wallet's channel; or the adapter pays the
// wallet directly (the direct delivery). The functions are lifted out of the adapter's own source and run with
// stand-ins for LND and for the wallet (the way of jit-look-at-once.test.js); the clock is counted.
//   node direct-delivery.test.js
//
//   A  the setting LSPS2_DIRECT_DELIVERY: which words turn it on
//   B  off: the replay hands every held payment back to LND, and the adapter's own payment is not made
//   C  the direct delivery's own code, run with its switch set on inside the test; and the provider's setting at true
//   D  the source: the one line that asks the setting, the Console's Settings row, the example file
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'lij-adapter.js'), 'utf8');
let fails = 0;
const ok = (m) => console.log('  ok · ' + m);
const check = (cond, m, extra) => { if (!cond) { fails++; console.log('FAIL · ' + m + (extra ? ' — ' + extra : '')); } else ok(m); };
const lift = (re, name) => { const m = src.match(re); if (!m) { fails++; console.log('FAIL · cannot find ' + name + ' in lij-adapter.js'); return ''; } return m[0]; };

const DEF = lift(/\/\/ ── direct delivery \(0\.163\.6\)[\s\S]*?\/\/ ── end of direct delivery/, 'the direct delivery block');
const RULE = lift(/\/\/ ── the arrived-amount rule \(0\.130\.1\)[\s\S]*?\/\/ ── end of the arrived-amount rule/, 'the arrived-amount rule block')
  + '\n' + lift(/\/\/ ── the own-payment end rule \(0\.163\.2[\s\S]*?\/\/ ── end of the own-payment end rule/, 'the own-payment end rule block');
const WRA = lift(/function walletRecentlyActive\(pubkeyHex, withinMs\) \{[\s\S]*?\n\}\n/, 'walletRecentlyActive');
const LOOK = lift(/function jitLookAtOnceWindowMs\(\) \{[\s\S]*?\/\/ ── end of the look at once/, 'the look-at-once block');
const REPLAY = lift(/async function processPendingHtlcsForPubkey\(pubkeyHex, opts\) \{[\s\S]*?\n\}\n/, 'processPendingHtlcsForPubkey');

// the setting as the provider writes it → the adapter's own value, and the line it writes to the journal
function setting(env) {
  const said = [];
  if (!DEF) return { on: undefined, said };
  const on = new Function('process', 'setTimeout', 'console', DEF + '\n; return DIRECT_DELIVERY;')(
    { env: env || {} }, (fn) => { fn(); return { unref() {} }; }, { log: (...a) => said.push(a.join(' ')) });
  return { on, said };
}

// ── A. the setting ──
{
  check(setting({}).on === false, 'A1 with no setting: off');
  check(setting({ LSPS2_DIRECT_DELIVERY: 'true' }).on === false, 'A2 "true": the setting is read and not followed — off');
  check(setting({ LSPS2_DIRECT_DELIVERY: ' TRUE ' }).on === false, 'A3 " TRUE " (spaces, capitals): read and not followed — off');
  check(['false', '1', 'yes', 'on', '', 'truee'].every((v) => setting({ LSPS2_DIRECT_DELIVERY: v }).on === false), 'A4 "false", "1", "yes", "on", an empty word, "truee": off');
  const off = setting({}).said.join('\n'), on = setting({ LSPS2_DIRECT_DELIVERY: 'true' }).said.join('\n');
  check(/direct delivery OFF on this provider \(LSPS2_DIRECT_DELIVERY is not true\)/.test(off), 'A5 off: the journal says so, and names the setting', off);
  check(/LSPS2_DIRECT_DELIVERY=true is set and NOT FOLLOWED/.test(on) && /handed back to LND/.test(on) && !/direct delivery ON/.test(on), 'A6 "true": the journal says the setting is set and not followed, and what is done with a held payment', on);
  check(/\nconst DIRECT_DELIVERY_OFFERED = false;/.test('\n' + DEF), 'A7 the source: this release does not offer the direct delivery (DIRECT_DELIVERY_OFFERED is false)');
}

// ── B, C. the replay ──
const WALLET = '02' + 'aa'.repeat(32);
const H1 = 'e1'.repeat(32), H2 = 'e2'.repeat(32);
const SCID = 'bb01';
function world(env, switchOn) {   // switchOn: the replay is run with its switch set on inside this test
  const w = { now: 1800000000000, logs: [], writes: [], cancelled: [], direct: [], channelActive: true, directAnswers: true };
  w.console = { log: (...a) => w.logs.push(a.join(' ')), warn: (...a) => w.logs.push(a.join(' ')), error: (...a) => w.logs.push(a.join(' ')) };
  w.last = new Map([[WALLET, w.now]]);
  w.pending = new Map(); w.secrets = new Map(); w.inflight = new Map();
  // THE STAND-IN LND: the channel list (the wallet's channel, active or not) and the interceptor's write
  w.lndGet = async (p) => (p === '/v1/channels' ? { channels: [{ chan_id: String(BigInt('0x' + SCID)), active: w.channelActive, alias_scids: [] }] } : null);
  w.htlcInterceptor = { getCounters: () => ({ _lastWrite: (r) => w.writes.push(r) }) };
  // the adapter's own direct delivery is not run here: the stand-in counts the calls and answers as told
  w.trampoline = async (held, hash) => { w.direct.push(hash); return w.directAnswers; };
  const on = switchOn ? true : setting(env).on;
  w.replay = new Function('console', 'SM', 'CONFIG', 'Date', 'ACTIVE_WINDOW_MS', 'walletLastActiveMs', 'isPeerConnected', 'isWalletOnline', 'pendingHtlcsForOfflineWallets', 'invoiceSecretsByHash', 'jitInflight',
    'trampolineForwardHeld', 'cancelHtlcWatchdog', 'lndGet', 'htlcInterceptor', 'pendingJitBuys', 'resolvedHtlcHashes', 'inFlightOpens', 'channelOpenFeeMsat', 'openChannelAndForward', 'DIRECT_DELIVERY',
    'let offlineHtlcsFailed = 0, offlineHtlcsSettled = 0;\n' + RULE + '\n' + WRA + '\n' + LOOK.replace(/function jitLookAtOnce\(pubkeyHex, paymentHashHex\) \{[\s\S]*$/, '') + '\n' + REPLAY + '\n; return processPendingHtlcsForPubkey;')(
    w.console, { emit() {} }, { lsps2: { reconnect_poll_secs: 5, variable_ceiling_msat: '5000000000' } }, { now: () => w.now }, 75000, w.last, async () => true, () => true, w.pending, w.secrets, w.inflight,
    w.trampoline, (h) => w.cancelled.push(h), w.lndGet, w.htlcInterceptor, new Map(), new Set(), new Set(), () => 2000000n,
    async () => { throw new Error('the stand-in opens no channel'); }, on);
  w.turn = async (ms) => { w.now += ms || 0; w.last.set(WALLET, w.now); await w.replay(WALLET); };
  return w;
}
const key = (n) => ({ chan_id: '77', htlc_id: String(n) });
function heldOne(w, hash, parts) {
  const rec = { kind: 'forward', client_pubkey: WALLET, outgoing_scid_hex: SCID, incoming_circuit_key: key(1), incoming_amount_msat: '501000', outgoing_amount_msat: '500000', auto_fail_height: 990000 };
  if (parts > 1) rec.entries = Array.from({ length: parts }, (_, i) => ({ incoming_circuit_key: key(i + 1) }));
  w.pending.set(hash, rec); w.secrets.set(hash, { payment_secret: '11'.repeat(32), total_msat: '500000', at: w.now });
  return rec;
}
const resumes = (w) => w.writes.filter((x) => x.action === 'RESUME');

async function partB() {
  // one part, its secret registered, the wallet back, the channel active
  let w = world({}); heldOne(w, H1, 1);
  await w.turn();
  check(w.direct.length === 0 && w.writes.length === 0 && w.pending.has(H1), 'B1 off, the wallet is back: no direct delivery is made; nothing is written at the first sight of the active channel');
  await w.turn(5000);
  check(w.direct.length === 0 && resumes(w).length === 1 && JSON.stringify(resumes(w)[0].incoming_circuit_key) === JSON.stringify(key(1)) && w.writes.length === 1,
    'B2 … 5 s on: the payer\'s payment is handed back to LND (one RESUME for its part), and no direct delivery was made', JSON.stringify(w.writes));
  check(!w.pending.has(H1) && w.cancelled.includes(H1), 'B3 … the held record is gone and its refund timer is cancelled');
  // the channel is not active yet
  w = world({}); heldOne(w, H1, 1); w.channelActive = false;
  await w.turn(); await w.turn(5000); await w.turn(5000);
  check(w.direct.length === 0 && w.writes.length === 0 && w.pending.has(H1), 'B4 off, the wallet\'s channel not active yet: nothing is written, the payment stays held');
  w.channelActive = true; await w.turn(5000); await w.turn(5000);
  check(resumes(w).length === 1 && !w.pending.has(H1), 'B4b … and once it is active the payment is handed back to LND');
  // two parts: handed back to LND with the setting off and with it on
  w = world({}); heldOne(w, H2, 2); await w.turn(); await w.turn(5000);
  check(w.direct.length === 0 && resumes(w).length === 2, 'B5 off, a payment in two parts: both parts are handed back to LND');
  // the hold's time is over: nothing new is started
  w = world({}); heldOne(w, H1, 1)._holdOver = true; await w.turn(); await w.turn(5000);
  check(w.direct.length === 0 && w.writes.length === 0 && w.pending.has(H1), 'B6 off, the hold\'s time is over: the replay starts nothing (the refund timer answers it)');
}
async function partC() {
  let w = world({}, true); heldOne(w, H1, 1);
  await w.turn();
  check(w.direct.length === 1 && w.direct[0] === H1 && w.writes.length === 0 && !w.pending.has(H1) && w.cancelled.includes(H1), 'C1 the switch set on inside this test: the direct delivery is made once; when it pays, the record is gone and nothing is handed back to LND', JSON.stringify({ direct: w.direct, writes: w.writes }));
  w = world({}, true); heldOne(w, H2, 2); await w.turn(); await w.turn(5000);
  check(w.direct.length === 0 && resumes(w).length === 2, 'C2 the switch set on inside this test, a payment in two parts: no direct delivery; both parts are handed back to LND');
  w = world({ LSPS2_DIRECT_DELIVERY: 'true' }); heldOne(w, H1, 1); await w.turn(); await w.turn(5000);
  check(w.direct.length === 0 && resumes(w).length === 1 && !w.pending.has(H1), 'C3 the provider\'s setting reads true: the replay hands the payment back to LND, and the direct delivery is not made');
}
function partD() {
  check((REPLAY.match(/DIRECT_DELIVERY/g) || []).length === 1 && /if \(DIRECT_DELIVERY && invSec && \(!held\.entries \|\| held\.entries\.length === 1\)\) \{/.test(REPLAY), 'D1 the replay asks the setting in one place: before the direct delivery');
  check((src.match(/trampolineForwardHeld\(/g) || []).length === 2, 'D2 the direct delivery is called from that one place (its definition and one call)');
  check(/row\('Offline hold', 'direct delivery', 'LSPS2_DIRECT_DELIVERY', DIRECT_DELIVERY \? 'true' : 'false', '',/.test(src), 'D3 the Console\'s Settings show the setting');
  const ex = fs.readFileSync(path.join(__dirname, 'config.env.example'), 'utf8');
  check(/^#LSPS2_DIRECT_DELIVERY=false\b/m.test(ex), 'D4 config.env.example names the setting, off');
}

partB().then(partC).then(partD).catch((e) => { fails++; console.log('FAIL · threw: ' + (e && e.stack || e)); }).then(() => {
  console.log(fails ? `\nFAILED: ${fails}` : '\nPASS · direct-delivery (A1–A7, B1–B6, C1–C3, D1–D4)');
  process.exit(fails ? 1 : 0);
});
