// A CHANNEL FOR A PAYMENT — not offered in this release (lij-adapter.js, CHANNEL_FOR_PAYMENT_OFFERED).
// The on-chain reserve check (jitReserveOk) is asked ahead of every channel the adapter opens for a payment. While a
// channel for a payment is not offered it answers no, ahead of asking LND. A payment that arrives for a purchase is
// sent back at once: nothing is held for it and nothing is added up. The functions are lifted out of the adapter's own
// source; LND and the journal are stand-ins.
//   node channel-offered.test.js
//
//   A  the reserve check        B  a payment for a purchase        C  the source
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'lij-adapter.js'), 'utf8');
let fails = 0;
const ok = (m) => console.log('  ok · ' + m);
const check = (cond, m, extra) => { if (!cond) { fails++; console.log('FAIL · ' + m + (extra ? ' — ' + extra : '')); } else ok(m); };
const lift = (re, name) => { const m = src.match(re); if (!m) { fails++; console.log('FAIL · cannot find ' + name + ' in lij-adapter.js'); return ''; } return m[0]; };
const RESERVE = lift(/\nasync function jitReserveOk\(fundingSats, who\) \{[\s\S]*?\n\}\n/, 'jitReserveOk');
const HANDLER = lift(/\nasync function handleInterceptedHtlc\(req\) \{[\s\S]*?\n\}\n/, 'handleInterceptedHtlc');
const ARRIVED = lift(/\/\/ ── the arrived-amount rule \(0\.130\.1\)[\s\S]*?\/\/ ── end of the arrived-amount rule/, 'the arrived-amount rule block');

// ── A. the reserve check ──
async function partA() {
  const mk = (offered, confirmed, throws) => {
    const w = { asked: 0, logs: [] };
    const con = { log: (...a) => w.logs.push(a.join(' ')), warn: (...a) => w.logs.push(a.join(' ')), error: (...a) => w.logs.push(a.join(' ')) };
    w.fn = new Function('CHANNEL_FOR_PAYMENT_OFFERED', 'console', 'CONFIG', 'lndGet', RESERVE + '\n; return jitReserveOk;')(
      offered, con, { lsps2: { jit_min_onchain_reserve_sats: 100000 } },
      async () => { w.asked += 1; if (throws) throw new Error('LND does not answer'); return { confirmed_balance: String(confirmed) }; });
    return w;
  };
  let w = mk(false, 50000000);
  let r = await w.fn(88100, 'lsps2:test');
  check(r === false && w.asked === 0 && w.logs.some((l) => /opens no channel for a payment/.test(l)), 'A1 not offered, 50,000,000 sats on-chain: the answer is no, LND is not asked, and the journal says this release opens no channel for a payment', r + ' · asked ' + w.asked + ' · ' + w.logs.join(' | ').slice(0, 160));
  w = mk(true, 50000000);
  r = await w.fn(88100, 'lsps2:test');
  check(r === true && w.asked === 1, 'A2 offered (a stand-in value), 50,000,000 sats on-chain, a channel of 88,100: yes, as the check answered ahead of this release', r + ' · asked ' + w.asked);
  w = mk(true, 150000);
  r = await w.fn(88100, 'lsps2:test');
  check(r === false && w.asked === 1, 'A3 offered, 150,000 on-chain, a channel of 88,100, 100,000 kept: no (61,900 would be left)', String(r));
  w = mk(true, 50000000, true);
  r = await w.fn(88100, 'lsps2:test');
  check(r === false, 'A4 offered, LND does not answer: no', String(r));
}

// ── B. a payment for a purchase ──
async function partB() {
  const SCID = '00000000000000aa', WALLET = '02' + 'aa'.repeat(32), HASH = 'a1'.repeat(32);
  const mk = (offered) => {
    const w = { logs: [], buys: new Map(), pending: new Map(), reached: [] };
    const con = { log: (...a) => w.logs.push(a.join(' ')), warn: (...a) => w.logs.push(a.join(' ')), error: (...a) => w.logs.push(a.join(' ')) };
    w.promise = { client_pubkey: WALLET, payment_size_msat: '50400000', fee_msat: '21800000', mode: 'fixed', reservation_expires_at: Date.now() + 3600000 };
    w.buys.set(SCID, w.promise);
    // past the switch the handler asks for the purchase's mode: a purchase whose look at it is noted shows the handler went on
    Object.defineProperty(w.promise, 'mode', { get() { w.reached.push('past the switch'); throw new Error('stop here'); } });
    w.fn = new Function('CHANNEL_FOR_PAYMENT_OFFERED', 'console', 'SM', 'offerHold', 'jitInflight', 'pendingJitBuys', 'pendingHtlcsForOfflineWallets',
      ARRIVED + '\n' + HANDLER + '\n; return handleInterceptedHtlc;')(offered, con, { emit() {} }, { has: () => false }, new Map(), w.buys, w.pending);
    return w;
  };
  const req = () => ({ incoming_circuit_key: { chan_id: '900000', htlc_id: '1' }, payment_hash: Buffer.from(HASH, 'hex'), outgoing_requested_chan_id: String(BigInt('0x' + SCID)),
    outgoing_amount_msat: '72200000', incoming_amount_msat: '72200000', outgoing_expiry: '900050', auto_fail_height: '900205', custom_records: {} });
  let w = mk(false);
  let r = await w.fn(req());
  check(r && r.action === 'FAIL' && r.failure_code === 15 && w.reached.length === 0 && w.pending.size === 0 && !w.promise._shards && w.logs.some((l) => /opens no channel for a payment/.test(l)),
    'B1 not offered: a payment that arrives for a purchase is sent back at once (FAIL, code 15) — nothing is held, nothing is added up, and the journal says so', JSON.stringify(r) + ' · reached ' + w.reached.join(',') + ' · ' + w.logs.join(' | ').slice(0, 200));
  w = mk(true);
  r = await w.fn(req());
  check(w.reached.length === 1, 'B2 offered (a stand-in value): the same payment goes on into the purchase\'s own handling', JSON.stringify(r) + ' · reached ' + w.reached.join(','));
  // B3 a payment that names no purchase is not touched by the switch
  w = mk(false); w.buys.clear();
  r = await w.fn(Object.assign(req(), { outgoing_requested_chan_id: '0' }));
  check(r && r.action === 'RESUME' && !w.logs.some((l) => /opens no channel for a payment/.test(l)), 'B3 not offered: a payment that names no purchase is answered as ahead of this release (here: RESUME)', JSON.stringify(r));
}

// ── C. the source ──
function partC() {
  check(/\nconst CHANNEL_FOR_PAYMENT_OFFERED = false;/.test(src) && (src.match(/CHANNEL_FOR_PAYMENT_OFFERED\s*=[^=]/g) || []).length === 1, 'C1 the value is false, and it is set in one place');
  check(/\nasync function jitReserveOk\(fundingSats, who\) \{\n  if \(!CHANNEL_FOR_PAYMENT_OFFERED\) \{/.test(src), 'C2 the reserve check asks the value first');
  const opens = [...src.matchAll(/await openJitChannel\(/g)].map((m) => m.index);
  const okEach = opens.length === 2 && opens.every((i) => { const before = src.slice(Math.max(0, i - 2500), i); return /await jitReserveOk\(/.test(before); });
  check(okEach, 'C3 the adapter opens a channel for a payment in two places, and each asks the reserve check just ahead of it', 'places: ' + opens.length);
  check((src.match(/await jitReserveOk\(/g) || []).length === 4, 'C4 the reserve check is asked in four places: the two openings, a merge into a new channel, and the answer to a wallet that asks what it can receive', String((src.match(/await jitReserveOk\(/g) || []).length));
  const door = HANDLER.indexOf('if (!CHANNEL_FOR_PAYMENT_OFFERED) {');
  check(door > 0 && door > HANDLER.indexOf('reservation expired for scid') && door < HANDLER.indexOf("if (promise.mode === 'variable') {"), 'C5 in the handler the value is asked after the purchase is found live and ahead of any handling of its parts');
  check(/row\('Channel for a payment', 'offered', '', CHANNEL_FOR_PAYMENT_OFFERED \? 'yes' : 'no'/.test(src), 'C6 the Console\'s Settings show it');
}

(async () => {
  await partA(); await partB(); partC();
  console.log(fails ? '\nFAIL · channel-offered: ' + fails + ' check(s)' : '\nPASS · channel-offered (A1–A4, B1–B3, C1–C6)');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('FAIL · threw: ' + (e && e.stack || e)); process.exit(1); });
