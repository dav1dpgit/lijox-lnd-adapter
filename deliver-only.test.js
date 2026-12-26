'use strict';
// deliver-only.test.js — 0.159.0: the ONE delivery (deliverToWallet in lij-adapter.js) with its new option `only`, RUN:
// the function's own text is lifted out of the adapter and run against stand-ins for everything it calls (the channel
// lists, the opening of a channel, LND's send). Without `only` it must behave as before; with it, ONE channel carries
// the payment or the payment is refused. Every key, hash and channel point here is made up.
//   node deliver-only.test.js
const fs = require('fs'); const path = require('path'); const vm = require('vm');
const SRC = fs.readFileSync(process.env.ADAPTER_UNDER_TEST || path.join(__dirname, 'lij-adapter.js'), 'utf8');
let n = 0, bad = 0;
const check = (c, msg, extra) => { n++; if (c) console.log('  ok · ' + msg); else { bad++; console.log('  FAIL · ' + msg + (extra !== undefined ? ' — ' + JSON.stringify(extra, (k, v) => typeof v === 'bigint' ? v.toString() : v) : '')); } };
const a0 = SRC.indexOf('async function deliverToWallet({'); const a1 = SRC.indexOf('// 0.127.0: the delivery in parts (see deliver-parts.js)');
if (a0 < 0 || a1 < a0) { console.log('FAIL · deliver-only.test.js · the delivery function was not found in the adapter'); process.exit(1); }
const FN = SRC.slice(a0, a1);
const W = '02' + '11'.repeat(32), HASH = 'ab'.repeat(32), SECRET = 'cd'.repeat(32);
const CP = (c) => c.repeat(64) + ':0';
const A = CP('a'), B = CP('b'), NEW = CP('e');
const chan = (cp, scid, roomSats) => ({ chan_id: 'id' + scid, scid: String(scid), local_msat: BigInt(roomSats) * 1000n, room_msat: BigInt(roomSats) * 1000n, active: true, channel_point: cp });

function world(o = {}) {
  const w = { list: o.list || [chan(A, 11, 100000), chan(B, 22, 900000)], opens: [], sends: [], parts: [], logs: [], guard: [], opened: o.opened === undefined ? { cp: NEW, held: false } : o.opened, lists: o.lists !== false, reserveOk: true, sized: [] };
  const byRoom = () => w.list.slice().sort((x, y) => (x.room_msat > y.room_msat ? -1 : (x.room_msat < y.room_msat ? 1 : 0)));
  const ctx = {
    console: { log: (s) => w.logs.push(String(s)), warn: (s) => w.logs.push(String(s)), error: (s) => w.logs.push(String(s)) },
    Buffer, BigInt, Date, Promise, Number, String, Math,
    setTimeout: (fn) => { setImmediate(fn); return 0; },
    lnurlpClientChannel: async () => byRoom()[0] || null,
    lnurlpClientChannels: async () => byRoom(),
    deliverOpening: new Map(), DELIVER_OPEN_HOLD_MS: 90000, deliverReservedFundingSats: () => 0,
    deliverParts: { plan: (list, amt) => { const tot = list.reduce((s, c) => s + c.room_msat, 0n); return (o.parts && tot >= amt) ? list.map((c) => ({ chan: c, msat: c.room_msat })) : null; } }, DELIVER_PARTS: {},
    deliverInParts: async (a) => { w.parts.push(a); return { kind: 'attempt', attempt: { status: 'SUCCEEDED', preimage: Buffer.alloc(32, 1) }, parts: true }; },
    lnurlpFeeMsat: () => 5000000n,
    computeChannelSizeSats: (msat) => { w.sized.push(String(msat)); return Math.ceil(Number(msat) / 1000) + 100000; },
    jitGuard: { halted: () => false, walletBlocked: () => false, recordOpen: (...a) => w.guard.push(['open'].concat(a)), fail: (...a) => w.guard.push(['fail'].concat(a)), settle: (...a) => w.guard.push(['settle'].concat(a)) },
    jitPendingOpensToPeer: async () => 0, jitReserveOk: async () => w.reserveOk, leaseRememberWalletPeer: () => {},
    openJitChannel: async (a) => { w.opens.push(a); if (w.lists && w.opened && w.opened.cp) w.list.push(chan(w.opened.cp, 99, a.sizeSats - 20000)); return w.opened || {}; },
    jitHeldFailed: (...a) => w.guard.push(['heldFailed'].concat(a)), jitHeldPaid: (...a) => w.guard.push(['heldPaid'].concat(a)),
    jitRecordOpen: Object.assign(() => {}, { lastStamp: 1 }), jitFunding: { noteLadder: () => {} },
    lndGet: async () => ({ block_height: 930000 }),
    routerClient: {}, CONFIG: { lsps2: { sendtoroute_timeout_ms: 25000 } },
    sendToRouteV2Hard: async (client, hash, route) => { w.sends.push(route); return { status: 'SUCCEEDED', preimage: Buffer.alloc(32, 7) }; },
  };
  vm.createContext(ctx);
  vm.runInContext(FN + '\nthis.__deliver = deliverToWallet;', ctx);
  w.deliver = (a) => ctx.__deliver(Object.assign({ client: W, hashHex: HASH, secretHex: SECRET, tag: 'T' }, a));
  w.via = () => w.sends.map((r) => r.hops[0].chan_id);
  return w;
}

(async () => {
  // ── without `only`: as before ──
  {
    let w = world(); let o = await w.deliver({ amountMsat: '500000000' });
    check(o.kind === 'attempt' && w.via().join() === '22' && w.opens.length === 0 && o.innerMsat === '500000000', 'a1 no `only`: the channel with the most room carries it, nothing is opened', w.via());
    w = world(); o = await w.deliver({ amountMsat: '950000000' });
    check(o.kind === 'attempt' && w.opens.length === 1 && w.opens[0].sizeSats === 1050000 && w.sized.join() === '950000000' && w.via().join() === '99' && o.feeMsat === 5000000n && o.innerMsat === '945000000', 'a2 no `only`, no channel has the room: a channel is opened at the size the sizing law gives, the opening fee comes off, and the new channel carries it', { opens: w.opens, via: w.via() });
    w = world({ parts: true }); o = await w.deliver({ amountMsat: '950000000' });
    check(o.parts === true && w.parts.length === 1 && w.opens.length === 0 && w.sends.length === 0, 'a3 no `only`, the channels together have the room: in parts, nothing opened');
  }
  // ── only: { channelPoint } ──
  {
    let w = world(); let o = await w.deliver({ amountMsat: '90000000', feeMsat: '0', only: { channelPoint: A } });
    check(o.kind === 'attempt' && w.via().join() === '11' && w.opens.length === 0 && w.parts.length === 0 && o.innerMsat === '90000000' && o.chan.channel_point === A, 'b1 the named channel carries it — though another channel has nine times the room', w.via());
    w = world({ parts: true }); o = await w.deliver({ amountMsat: '500000000', feeMsat: '0', only: { channelPoint: A } });
    check(o.kind === 'refuse' && /lacks the room/.test(o.reason) && w.sends.length === 0 && w.opens.length === 0 && w.parts.length === 0, 'b2 the named channel lacks the room: REFUSED — not the other channel, not parts, no channel opened', o);
    w = world(); o = await w.deliver({ amountMsat: '1000', feeMsat: '0', only: { channelPoint: NEW } });
    check(o.kind === 'refuse' && /not listed/.test(o.reason) && w.sends.length === 0 && w.opens.length === 0, 'b3 the named channel is not listed: REFUSED', o);
    w = world(); o = await w.deliver({ amountMsat: '100000000', feeMsat: '0', only: { channelPoint: A } });
    check(o.kind === 'attempt' && w.via().join() === '11', 'b4 exactly the room is enough');
    w = world(); o = await w.deliver({ amountMsat: '100000001', feeMsat: '0', only: { channelPoint: A } });
    check(o.kind === 'refuse', 'b5 one msat over the room is refused');
  }
  // ── only: { newChannelSats } ──
  {
    let w = world(); let o = await w.deliver({ amountMsat: '300000000', feeMsat: '0', only: { newChannelSats: 1500000 } });
    check(o.kind === 'attempt' && w.opens.length === 1 && w.opens[0].sizeSats === 1500000 && w.sized.length === 0 && w.via().join() === '99' && o.feeMsat === 0n && o.innerMsat === '300000000' && o.chan.channel_point === NEW, 'c1 a new channel of the size named is opened — though an old channel has the room — and it alone carries the payment; no fee comes off inside the delivery', { opens: w.opens, via: w.via() });
    w = world({ lists: false }); o = await w.deliver({ amountMsat: '300000000', feeMsat: '0', only: { newChannelSats: 1500000 } });
    check(o.kind === 'retry' && /never listed/.test(o.reason) && w.sends.length === 0, 'c2 the opened channel does not list: retry — the payment is NOT put into an old channel that has the room', o);
    w = world({ opened: { held: false } }); o = await w.deliver({ amountMsat: '300000000', feeMsat: '0', only: { newChannelSats: 1500000 } });
    check(o.kind === 'retry' && w.sends.length === 0, 'c3 the open gave no funding point: retry — never "any channel with room"', o);
    w = world(); w.reserveOk = false; o = await w.deliver({ amountMsat: '300000000', feeMsat: '0', only: { newChannelSats: 1500000 } });
    check(o.kind === 'refuse' && /reserve/.test(o.reason) && w.opens.length === 0 && w.sends.length === 0, 'c4 the on-chain reserve says no: refused, as for every open', o);
    w = world(); o = await w.deliver({ amountMsat: '300000000', feeMsat: '0', only: { newChannelSats: 0 } });
    check(o.kind === 'refuse' && w.sends.length === 0 && w.opens.length === 0, 'c5 `only` with neither a channel nor a size: refused', o);
    w = world(); o = await w.deliver({ amountMsat: '300000000', feeMsat: '0', only: {} });
    check(o.kind === 'refuse' && w.sends.length === 0 && w.opens.length === 0, 'c6 an empty `only`: refused');
    w = world(); o = await w.deliver({ amountMsat: '300000000', feeMsat: '0', only: { newChannelSats: 1500000.5 } });
    check(o.kind === 'refuse' && w.opens.length === 0, 'c7 a size that is not a whole number: refused');
  }
  // ── the text: what changed against the release before, and nothing else ──
  {
    check(/^async function deliverToWallet\(\{ client, hashHex, secretHex, amountMsat, feeMsat: fixedFeeMsat, finalCltvDelta, tag, jitTag, only \}\) \{/.test(FN), 'd1 `only` is the last name the function takes');
    const CODE = FN.split('\n').filter((l) => !l.trim().startsWith('//')).map((l) => l.split('   // ')[0]).join('\n');
    check((CODE.match(/\bonly\b/g) || []).length === 10 && CODE.split("if (only) {").length === 2, 'd2 in the code (comments apart) `only` is read in one block, in the size of the open, and in the guard after the open — nowhere else', (CODE.match(/\bonly\b/g) || []).length);
    check(FN.includes("    const sizeSats = (only && only.newChannelSats) || computeChannelSizeSats(String(amt));") && FN.includes("    if (only && chan && chan.channel_point !== openedCp) chan = null;"), 'd3 the size of the open and the guard after the open');
    check(FN.indexOf('if (only) {') < FN.indexOf('if (chan && deliverOpening.has(client)) deliverOpening.delete(client);') && FN.indexOf('if (only) {') < FN.indexOf('deliverParts.plan('), 'd4 the block stands before the parts and before the open');
    const callers = SRC.split('\n').filter((l) => /deliverToWallet\(\{/.test(l) && !/^async function/.test(l));
    check(callers.length === 1 && !/only/.test(callers[0]), 'd5 the one caller in the adapter itself (an address payment) does not set `only`', callers.length);
    check(/deliver: \(a\) => deliverToWallet\(a\),/.test(SRC) && fs.readFileSync(path.join(__dirname, 'merge.js'), 'utf8').includes("only })"), 'd6 the merge is the caller that sets it');
  }
  console.log((bad ? 'FAIL' : 'PASS') + ' · deliver-only.test.js · ' + n + ' checks' + (bad ? ', ' + bad + ' FAILED' : ''));
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error('deliver-only.test.js crashed: ' + (e && e.stack || e)); process.exit(1); });
