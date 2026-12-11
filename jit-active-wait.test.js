// 0.152.1 — THE NEW CHANNEL MUST BE ABLE TO CARRY A PAYMENT BEFORE THE ADAPTER PAYS OVER IT — as written in
// lij-adapter.js. The functions are lifted out of the adapter's own source and run with stand-ins for what they touch
// (the way of jit-look-at-once.test.js). The only thing they read is LND's channel list; the stand-in is that list.
//   node jit-active-wait.test.js
//
//   A  jitActiveFirst: the wait itself — when it waits, how long, what it answers
//   B  findChannelScid: the number it answers is the number of before, and it answers once the channel is active
//   C  the source: where the wait stands, and that it opens, pays, fails and writes nothing
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'lij-adapter.js'), 'utf8');
let fails = 0;
const ok = (m) => console.log('  ok · ' + m);
const check = (cond, m, extra) => { if (!cond) { fails++; console.log('FAIL · ' + m + (extra ? ' — ' + extra : '')); } else ok(m); };
const lift = (re, name) => { const m = src.match(re); if (!m) { fails++; console.log('FAIL · cannot find ' + name + ' in lij-adapter.js'); return ''; } return m[0]; };

const WAIT = lift(/const JIT_ACTIVE_STEP_MS = 100;[\s\S]*?\/\/ ── end of the wait for an active channel/, 'the wait block');
const FIND = lift(/async function findChannelScid\(peerPubkeyHex, channelPoint\) \{[\s\S]*?\n\}\n/, 'findChannelScid');
const OPEN = lift(/async function openChannelAndForward\(req, promise, scidHex, paymentHashHex\) \{[\s\S]*?\n\}\n/, 'openChannelAndForward');

const TXID = 'ab'.repeat(32);                      // as LND's list shows it
const POINT = TXID + ':0';
const OTHER = 'cd'.repeat(32) + ':0';
const WALLET = '02' + 'aa'.repeat(32);
const ALIAS = '17592186044416000022', REAL = '912345678901234567';
const row = (o) => Object.assign({ channel_point: POINT, remote_pubkey: WALLET, alias_scids: [ALIAS], chan_id: '0' }, o || {});

// a world: LND's list as a script of answers (the last one repeats); each entry is a list of rows, or an Error to throw
function world(script, waitMs) {
  const lines = []; let reads = 0;
  const con = { log: (m) => lines.push(['log', String(m)]), warn: (m) => lines.push(['warn', String(m)]), error: (m) => lines.push(['error', String(m)]) };
  const next = () => { const a = script[Math.min(reads, script.length - 1)]; reads++; if (a instanceof Error) throw a; return a; };
  const CONFIG = { lsps2: { active_wait_ms: waitMs, scid_lookup_attempts: 6, scid_lookup_delay_ms: 5 } };
  const f = new Function('CONFIG', 'console', 'setTimeout', 'lndGetOk', 'Buffer',
    WAIT + '\n' + FIND + '\n; return { jitActiveFirst, jitActiveWaitMs, findChannelScid, JIT_ACTIVE_STEP_MS };')(
    CONFIG, con, setTimeout, async (path) => { if (path !== '/v1/channels') throw new Error('an unexpected read: ' + path); return { channels: next() }; }, Buffer);
  return { f, lines, reads: () => reads, query: async () => next(), CONFIG };
}
const said = (w, kind, part) => w.lines.some((l) => l[0] === kind && l[1].includes(part));

async function partA() {
  // A1 active at the first look
  let w = world([[row({ active: true })]], 10000);
  let t = Date.now();
  let r = await w.f.jitActiveFirst(POINT, row({ active: true }), w.query, ALIAS);
  check(r === ALIAS && w.reads() === 0 && w.lines.length === 0 && Date.now() - t < 50, 'A1 a channel that is active at the first look: its number at once, the list is not read again, nothing is said');

  // A2 not active, then active at the third look
  w = world([[row({ active: false })], [row({ active: false })], [row({ active: true })]], 10000);
  t = Date.now();
  r = await w.f.jitActiveFirst(POINT, row({ active: false }), w.query, ALIAS);
  const took = Date.now() - t;
  check(r === ALIAS && w.reads() === 3, 'A2 listed and not active, active at the third look: the same number, after three looks', 'reads ' + w.reads());
  check(took >= 3 * w.f.JIT_ACTIVE_STEP_MS - 20 && took < 1500, 'A3 … and it took the three steps (100 ms each), not the whole wait', took + ' ms');
  check(said(w, 'log', 'is active after') && said(w, 'log', '(3 look(s))') && !w.lines.some((l) => l[0] !== 'log'), 'A4 … said once in the journal, as an ordinary line');

  // A5 never active: the wait runs out, the number is answered all the same
  w = world([[row({ active: false })]], 350);
  t = Date.now();
  r = await w.f.jitActiveFirst(POINT, row({ active: false }), w.query, ALIAS);
  check(r === ALIAS && Date.now() - t >= 330 && Date.now() - t < 1200, 'A5 a channel that never becomes active: the wait ends after LSPS2_ACTIVE_WAIT_MS and the SAME number is answered', (Date.now() - t) + ' ms');
  check(said(w, 'warn', 'still not active after 350 ms') && w.reads() >= 3 && w.reads() <= 4, 'A6 … said as a warning, after as many looks as fit into the wait', 'reads ' + w.reads());

  // A7 the channel is gone from the list
  w = world([[row({ channel_point: OTHER, active: true })]], 10000);
  t = Date.now();
  r = await w.f.jitActiveFirst(POINT, row({ active: false }), w.query, ALIAS);
  check(r === ALIAS && w.reads() === 1 && Date.now() - t < 600 && said(w, 'warn', 'no longer in LND\'s list'), 'A7 the channel is no longer in the list: nothing more is waited for, the same number is answered, a warning says so');
  check(!said(w, 'log', 'is active'), 'A8 … and another channel of the wallet being active does not count for it');

  // A9 the list cannot be read twice, then active
  w = world([new Error('LND 503'), new Error('LND 503'), [row({ active: true })]], 10000);
  r = await w.f.jitActiveFirst(POINT, row({ active: false }), w.query, ALIAS);
  check(r === ALIAS && w.reads() === 3 && said(w, 'log', 'is active after'), 'A9 a list that cannot be read is read again at the next step; nothing is thrown');

  // A10 the list can never be read
  w = world([new Error('LND gone')], 300);
  let threw = false; try { r = await w.f.jitActiveFirst(POINT, row({ active: false }), w.query, ALIAS); } catch (e) { threw = true; }
  check(!threw && r === ALIAS && said(w, 'warn', 'still not active'), 'A10 a list that can never be read: the wait runs out and the same number is answered — never an error from here');

  // A11 the setting 0: the adapter as it was
  w = world([[row({ active: true })]], 0);
  t = Date.now();
  r = await w.f.jitActiveFirst(POINT, row({ active: false }), w.query, ALIAS);
  check(r === ALIAS && w.reads() === 0 && w.lines.length === 0 && Date.now() - t < 50, 'A11 LSPS2_ACTIVE_WAIT_MS=0: no wait and no read — the adapter as it was before 0.152.1');

  // A12 what counts as active
  w = world([[row({ active: 'true' })], [row({})], [row({ active: 1 })], [row({ active: true })]], 10000);
  r = await w.f.jitActiveFirst(POINT, row({}), w.query, ALIAS);
  check(r === ALIAS && w.reads() === 4, 'A12 only LND\'s own `active: true` ends the wait — a missing field, the text "true" and the number 1 do not', 'reads ' + w.reads());

  // A13 the setting's bounds
  const ms = (v) => { const x = world([[row()]], v); return x.f.jitActiveWaitMs(); };
  check(ms(10000) === 10000 && ms(0) === 0 && ms(2500) === 2500 && ms(999999) === 30000, 'A13 the wait is the setting, 30 s at the most');
  check(ms(NaN) === 10000 && ms(-5) === 10000 && ms(undefined) === 10000 && ms('abc') === 10000, 'A14 a setting that is no number, or below 0, is 10 s');
}

async function partB() {
  const cp = { funding_txid_bytes: Buffer.from(TXID, 'hex').reverse(), output_index: 0 };

  // B1 listed with its alias and active at the first read
  let w = world([[row({ channel_point: OTHER, active: true, alias_scids: ['1'] }), row({ active: true })]], 10000);
  let r = await w.f.findChannelScid(WALLET, cp);
  check(r === ALIAS && w.reads() === 1 && w.lines.length === 0, 'B1 the channel is listed with its alias and active at the first read: the alias, one read, nothing said (as before 0.152.1)');

  // B2 listed and not active, then active
  w = world([[row({ active: false })], [row({ active: false })], [row({ active: true })]], 10000);
  let done = false; const p = w.f.findChannelScid(WALLET, cp).then((x) => { done = true; return x; });
  await new Promise((res) => setTimeout(res, 60));
  check(done === false && w.reads() === 1, 'B2 listed with its alias and NOT active (the failed open of 2026-12-10): findChannelScid has NOT answered yet — the payment cannot go');
  r = await p;
  check(r === ALIAS && w.reads() === 3 && said(w, 'log', 'is active after'), 'B3 … it answers the same alias once LND lists the channel active');

  // B4 no alias at first, then alias and not active, then active
  w = world([[row({ alias_scids: [] })], [row({ active: false })], [row({ active: true })]], 10000);
  r = await w.f.findChannelScid(WALLET, cp);
  check(r === ALIAS && said(w, 'log', 'alias ready after 1 retry') && said(w, 'log', 'is active after'), 'B4 the alias comes at the second read and the channel is active at the third: both are waited for, each said');

  // B5 a channel with its own number and no alias
  w = world([[row({ alias_scids: [], chan_id: REAL, active: false })], [row({ alias_scids: [], chan_id: REAL, active: true })]], 10000);
  r = await w.f.findChannelScid(WALLET, cp);
  check(r === REAL && w.reads() === 2, 'B5 a channel listed with its own number and no alias: the same wait, the same number');

  // B6 never active: the alias all the same, after the wait
  w = world([[row({ active: false })]], 300);
  r = await w.f.findChannelScid(WALLET, cp);
  check(r === ALIAS && said(w, 'warn', 'still not active after 300 ms'), 'B6 a channel that never becomes active: the alias is answered after the wait — what follows is LND\'s to refuse, as before');

  // B7 never listed with a number
  w = world([[row({ alias_scids: [], chan_id: '0', active: false })]], 300);
  r = await w.f.findChannelScid(WALLET, cp);
  check(r === null && said(w, 'warn', 'no usable SCID') && !said(w, 'warn', 'not active'), 'B7 a channel never listed with a number: no number, as before — the wait for active is not entered');

  // B8 a list that cannot be read at the first read
  w = world([new Error('LND 500')], 300);
  let threw = ''; try { await w.f.findChannelScid(WALLET, cp); } catch (e) { threw = String(e.message); }
  check(threw === 'LND 500', 'B8 a list that cannot be read while the number is looked for: the error goes to the caller, as before');
}

function partC() {
  check(src.split('jitActiveFirst(').length - 1 === 3, 'C1 jitActiveFirst is written once and called in two places');
  check(FIND.split('return jitActiveFirst(fundingOutpoint, ch, queryChannels, ').length - 1 === 2 && !/return String\(ch\./.test(FIND), 'C2 both answers of findChannelScid that carry a number go through it; none goes around it');
  check(OPEN.split('findChannelScid(').length - 1 === 1 && OPEN.indexOf('findChannelScid(') < OPEN.indexOf('sendToRouteV2Hard('), 'C3 the opening asks for the number once, before its own payment is sent');
  for (const bad of ['lndPost', 'lndDelete', '_lastWrite', 'sendToRoute', "action:", 'jitHeld', 'jitGuard', 'pendingHtlcs', 'writeFile', 'openChannel', 'promise'])
    check(!WAIT.includes(bad), 'C4 the wait names no ' + bad + ' — it opens, pays, fails and writes nothing');
  check(/active_wait_ms:\s+parseInt\(process\.env\.LSPS2_ACTIVE_WAIT_MS\s+\|\| '10000', 10\)/.test(src), 'C5 the setting LSPS2_ACTIVE_WAIT_MS is read once, 10 s unless set');
}

partA().then(partB).then(partC).catch((e) => { fails++; console.log('FAIL · threw: ' + (e && e.stack || e)); }).then(() => {
  console.log(fails ? `\nFAILED: ${fails}` : '\nPASS · jit-active-wait (A1–A14, B1–B8, C1–C5)');
  process.exit(fails ? 1 : 0);
});
