'use strict';
// 0.152.0 — offer-hold.js: the hold at the payer's provider (BOLT 12 Step 3). What a wallet's three calls do, which
// payments the interceptor's one branch takes and which it leaves alone, how a hold ends.   node offer-hold.test.js
const fs = require('fs'); const os = require('os'); const path = require('path');
const { createOfferHold, DEFAULTS } = require('./offer-hold');
let passed = 0, failed = 0; const check = (ok, m, extra) => { (ok ? passed++ : failed++); console.log((ok ? '  ok · ' : '  FAIL · ') + m + (!ok && extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 300) : '')); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-hold-'));
const W1 = '02' + '11'.repeat(32), W2 = '03' + '22'.repeat(32);
const H = (n) => String(n).repeat(64).slice(0, 64);
const ROUTE = 'ab'.repeat(120);
let clock = 1000000, tip = 930000, isOn = true;
const make = (over, name) => {
  const wrote = [], told = [], said = [];
  const hold = createOfferHold(Object.assign({ on: () => isOn, file: path.join(dir, (name || 'list') + '.json'), now: () => clock, height: async () => tip,
    channelIdsOf: async (wallet) => new Set(wallet === W1 ? ['111', '112'] : wallet === W2 ? ['222'] : []),
    write: (r) => { wrote.push(r); return true; }, tellHelper: async (what, e) => { told.push({ what, hash: e.hash, wallet: e.wallet, routes: e.routes }); return { ok: true, sent: 1 }; },
    log: (l) => said.push(l) }, over || {}));
  return { hold, wrote, told, said };
};
const htlc = (hash, chan, id, over) => Object.assign({ payment_hash: Buffer.from(hash, 'hex'), incoming_circuit_key: { chan_id: String(chan), htlc_id: String(id) }, incoming_amount_msat: '21500', outgoing_amount_msat: '21052',
  incoming_expiry: tip + 700, outgoing_requested_chan_id: '999' }, over || {});
const ask = (hash, over) => Object.assign({ payment_hash: hash, amount_msat: 21000, blocks: 432, waiting_routes: [ROUTE] }, over || {});
const settle = () => new Promise((r) => setImmediate(r));

(async () => {
  // ── a: the wallet's ask ──
  {
    const { hold } = make({}, 'a');
    check(DEFAULTS.maxPerWallet === 5 && DEFAULTS.maxBlocks === 432, 'a0 the settings as they stand unless the provider sets them: 5 for one wallet, 432 blocks');
    let r = hold.hold(W1, ask(H(1)));
    check(r.ok === true && r.state === 'listed' && r.held_now === 1 && r.held_most === 5 && r.blocks === 432, 'a1 a hash is listed for the wallet that asks', r);
    r = hold.hold(W1, ask(H(1)));
    check(r.ok === true && r.held_now === 1, 'a2 the same ask again is the same listing', r);
    check(hold.hold(W2, ask(H(1))).error === 'bad_request', 'a3 a hash another wallet listed is not this wallet\'s to list');
    check(hold.hold(W1, ask('zz')).error === 'bad_request' && hold.hold(W1, ask(H(2), { amount_msat: 0 })).error === 'bad_request' && hold.hold(W1, ask(H(2), { waiting_routes: [] })).error === 'bad_request'
      && hold.hold(W1, ask(H(2), { waiting_routes: ['xyz'] })).error === 'bad_request' && hold.hold('nobody', ask(H(2))).error === 'bad_caller', 'a4 an ask that is not whole is refused');
    check(hold.hold(W1, ask(H(2), { blocks: 433 })).error === 'hold_too_long', 'a5 more blocks than the provider holds for: refused');
    for (const n of [2, 3, 4, 5]) hold.hold(W1, ask(H(n)));
    r = hold.hold(W1, ask(H(6)));
    check(r.ok === false && r.error === 'too_many_held' && /at most 5/.test(r.words), 'a6 the sixth for one wallet is refused, in words', r);
    check(hold.hold(W2, ask(H(7))).ok === true, 'a7 another wallet has its own five');
    const rpc = await hold.rpc.hold(W1, ask(H(6)));
    check(rpc.status === 429 && rpc.body.error === 'too_many_held', 'a8 inside the Lightning connection the refusal has its status and its name', rpc);
    isOn = false;
    const off = await hold.rpc.hold(W1, ask(H(1)));
    check(off.status === 503 && off.body.error === 'hold_not_served', 'a9 turned off: not served', off);
    isOn = true;
  }
  // ── b: the interceptor's branch ──
  {
    const { hold, wrote, told } = make({}, 'b');
    check((await hold.onHtlc(htlc(H(1), 111, 1))) === undefined, 'b1 a hash that is not listed: the branch is not entered');
    hold.hold(W1, ask(H(1)));
    check((await hold.onHtlc(htlc(H(1), 222, 1))) === undefined, 'b2 a listed hash coming in from ANOTHER wallet\'s channel: not entered');
    check((await hold.onHtlc(htlc(H(1), 555, 1))) === undefined, 'b3 a listed hash coming in from a channel of no wallet: not entered');
    check(hold._list()[H(1)].state === 'listed', 'b4 and the listing stands');
    const held = await hold.onHtlc(htlc(H(1), 111, 7));
    await settle();
    const e = hold._list()[H(1)];
    check(held === null && e.state === 'held' && e.held_height === tip && e.expiry === tip + 700 && e.circuits.length === 1 && e.circuits[0].htlc_id === '7', 'b5 from the listing wallet\'s own channel: HELD (no answer to LND)', e);
    check(wrote.length === 0, 'b6 nothing was written to LND');
    check(told.length === 1 && told[0].what === 'held' && told[0].hash === H(1) && told[0].routes[0] === ROUTE && /1 route/.test(e.told), 'b7 the offers helper is told, with the payee\'s routes', { told, t: e.told });
    check((await hold.onHtlc(htlc(H(1), 111, 7))) === null, 'b8 LND offers the same payment again: still held');
    const second = await hold.onHtlc(htlc(H(1), 112, 3));
    check(second && second.action === 'FAIL' && second.failure_code === 15 && hold._list()[H(1)].state === 'held', 'b9 a second payment with the held hash is sent back; the first stays held', second);
    const st = await hold.state(W1, { payment_hash: H(1) });
    check(st.state === 'held' && st.blocks_left === 432, 'b10 the wallet reads: held, 432 blocks left', st);
    tip += 100;
    check((await hold.state(W1, { payment_hash: H(1) })).blocks_left === 332, 'b11 100 blocks on: 332 left');
    check((await hold.state(W2, { payment_hash: H(1) })).state === 'unknown', 'b12 another wallet is told nothing of it');
    tip -= 100;
  }
  // ── c: what is not held ──
  {
    const { hold, told } = make({}, 'c');
    hold.hold(W1, ask(H(1)));
    let r = await hold.onHtlc(htlc(H(1), 111, 1, { outgoing_amount_msat: '20999' }));
    check(r && r.action === 'FAIL' && hold._list()[H(1)].state === 'refused' && /less than the amount/.test(hold._list()[H(1)].why), 'c1 a payment that carries less than it was listed with is sent back', hold._list()[H(1)]);
    check((await hold.state(W1, { payment_hash: H(1) })).state === 'refused' && told.some((t) => t.what === 'ended'), 'c2 the wallet reads refused, with why; the helper is told it ended');
    hold.hold(W1, ask(H(2)));
    r = await hold.onHtlc(htlc(H(2), 111, 2, { incoming_expiry: tip + 160 }));
    check(r && r.action === 'FAIL' && /160 blocks left/.test(hold._list()[H(2)].why), 'c3 a payment that comes with no more blocks than the floor is sent back', hold._list()[H(2)]);
    hold.hold(W1, ask(H(3)));
    const noTip = make({ height: async () => { throw new Error('x'); } }, 'c4');
    noTip.hold.hold(W1, ask(H(3)));
    r = await noTip.hold.onHtlc(htlc(H(3), 111, 3));
    check(r && r.action === 'FAIL' && /block number/.test(noTip.hold._list()[H(3)].why), 'c4 the block number cannot be read: not held blind — sent back');
    isOn = false;
    r = await hold.onHtlc(htlc(H(3), 111, 3));
    check(r && r.action === 'FAIL' && /turned off/.test(hold._list()[H(3)].why), 'c5 turned off after the listing: sent back');
    isOn = true;
    r = await hold.onHtlc(htlc(H(3), 111, 4));
    check(r && r.action === 'FAIL', 'c6 a payment for a hold that has ended is sent back');
    check(hold.hold(W1, ask(H(3))).state === 'listed' && (await hold.onHtlc(htlc(H(3), 111, 5))) === null, 'c7 listed again by its wallet, it is held');
  }
  // ── c2: the payee's side cannot be told ──
  {
    for (const [name, answer, want] of [['async off', async () => ({ ok: false, error: 'async_off', words: 'This provider\'s helper does not send the async messages' }), /does not send the async messages/],
      ['no route', async () => ({ ok: false, error: 'not_sent', words: 'a route that cannot be read' }), /a route that cannot be read/], ['helper down', async () => { throw new Error('ECONNREFUSED'); }, /the offers helper did not answer/]]) {
      const { hold, wrote } = make({ tellHelper: answer }, 'c2' + name.replace(' ', ''));
      hold.hold(W1, ask(H(1)));
      const r = await hold.onHtlc(htlc(H(1), 111, 1)); await settle(); await settle();
      const e = hold._list()[H(1)];
      check(r === null && e.state === 'refused' && /could not be told that a payment is waiting/.test(e.why) && want.test(e.why) && wrote.length === 1 && wrote[0].action === 'FAIL' && wrote[0].failure_code === 15,
        'c8 the payee\'s side could not be told (' + name + '): the payment is sent back at once, with why', { e, wrote });
      check((await hold.state(W1, { payment_hash: H(1) })).state === 'refused', 'c9 … and the wallet reads refused (' + name + ')');
    }
    const slow = make({ tellHelper: () => new Promise((res) => setTimeout(() => res({ ok: false, error: 'not_sent' }), 30)) }, 'c10');
    slow.hold.hold(W1, ask(H(1))); await slow.hold.onHtlc(htlc(H(1), 111, 1));
    slow.hold.cancel(W1, { payment_hash: H(1) });
    await new Promise((r) => setTimeout(r, 60));
    check(slow.hold._list()[H(1)].state === 'cancelled' && slow.wrote.length === 1, 'c10 a cancel that came before the helper\'s "no" stands; the payment is sent back once');
  }
  // ── d: let go ──
  {
    const { hold, wrote } = make({}, 'd');
    hold.hold(W1, ask(H(1))); await hold.onHtlc(htlc(H(1), 111, 9)); await settle();
    clock += 500;
    const g = hold.go(H(1), '"send it now" came back');
    check(g.ok === true && g.state === 'let_go' && wrote.length === 1 && wrote[0].action === 'RESUME' && wrote[0].incoming_circuit_key.htlc_id === '9', 'd1 let go: RESUME is written for the held payment', { g, wrote });
    check(hold.go(H(1)).ok === true && wrote.length === 1, 'd2 told again: nothing more is written');
    check((await hold.onHtlc(htlc(H(1), 111, 10))) === undefined, 'd3 a later payment with that hash is not held (the branch is not entered)');
    check(hold.cancel(W1, { payment_hash: H(1) }).state === 'let_go', 'd4 cancel after it went on: the wallet is told it has gone on');
    check(hold.hold(W1, ask(H(1))).error === 'already_sent_on', 'd5 and it cannot be listed again');
    check(hold.go(H(9)).ok === false, 'd6 "send it now" for a hash that is not listed: no');
    hold.hold(W1, ask(H(2)));
    check(hold.go(H(2)).state === 'listed', 'd7 "send it now" before the payment is here is kept');
    const r = await hold.onHtlc(htlc(H(2), 111, 11));
    check(r && r.action === 'RESUME' && hold._list()[H(2)].state === 'let_go', 'd8 and the payment goes on the moment it comes', r);
  }
  // ── e: cancel, and running out ──
  {
    const { hold, wrote, told } = make({}, 'e');
    hold.hold(W1, ask(H(1)));
    check(hold.cancel(W2, { payment_hash: H(1) }).state === 'not_held' && hold._list()[H(1)].state === 'listed', 'e1 another wallet cannot cancel it');
    check(hold.cancel(W1, { payment_hash: H(1) }).state === 'cancelled' && wrote.length === 0, 'e2 cancelled before a payment came: nothing to send back');
    hold.hold(W1, ask(H(2))); await hold.onHtlc(htlc(H(2), 111, 2)); await settle();
    const c = hold.cancel(W1, { payment_hash: H(2) });
    check(c.state === 'cancelled' && wrote.length === 1 && wrote[0].action === 'FAIL' && wrote[0].failure_code === 15, 'e3 cancelled while held: the payment is sent back', { c, wrote });
    check((await hold.state(W1, { payment_hash: H(2) })).state === 'cancelled' && told.some((t) => t.what === 'ended' && t.hash === H(2)), 'e4 the wallet reads cancelled; the helper is told');
    check(hold.go(H(2)).ok === false, 'e5 "send it now" after a cancel lets nothing go');
    hold.hold(W1, ask(H(3), { blocks: 50 })); await hold.onHtlc(htlc(H(3), 111, 3)); await settle();
    tip += 49; await hold.tick();
    check(hold._list()[H(3)].state === 'held', 'e6 49 of its 50 blocks used: still held');
    tip += 1; await hold.tick();
    check(hold._list()[H(3)].state === 'ran_out' && wrote.length === 2 && wrote[1].action === 'FAIL' && /did not open in 50 blocks/.test(hold._list()[H(3)].why), 'e7 its blocks used up: sent back, "ran out"', hold._list()[H(3)]);
    hold.hold(W1, ask(H(4))); await hold.onHtlc(htlc(H(4), 111, 4, { incoming_expiry: tip + 200 })); await settle();
    tip += 40; await hold.tick();
    check(hold._list()[H(4)].state === 'ran_out' && /only 160 blocks left/.test(hold._list()[H(4)].why), 'e8 the payment\'s own blocks fall to the floor first: sent back', hold._list()[H(4)]);
    hold.hold(W1, ask(H(5)));
    clock += 601; await hold.tick();
    check(hold._list()[H(5)] === undefined, 'e9 a hash no payment came for in 10 minutes is taken off the list');
    clock += 7 * 86400 + 1; await hold.tick();
    check(Object.keys(hold._list()).length === 0, 'e10 ended holds are kept 7 days, then dropped');
    const stuck = make({ height: async () => 0 }, 'e11');
    stuck.hold._list()[H(6)] = { hash: H(6), wallet: W1, amount_msat: 1, blocks: 1, routes: [ROUTE], state: 'held', listed_at: clock, held_at: clock, held_height: 1, expiry: 2, circuits: [{ chan_id: '111', htlc_id: '1' }] };
    await stuck.hold.tick();
    check(stuck.hold._list()[H(6)].state === 'held' && stuck.wrote.length === 0, 'e11 the block number cannot be read at a look: no verdict, nothing written');
  }
  // ── f: the file, the pane ──
  {
    const first = make({}, 'f');
    first.hold.hold(W1, ask(H(1))); await first.hold.onHtlc(htlc(H(1), 111, 5)); await settle();
    first.hold.hold(W1, ask(H(2)));
    const again = make({}, 'f');
    check(again.hold._list()[H(1)].state === 'held' && again.hold._list()[H(2)].state === 'listed', 'f1 a restart keeps the list');
    check((await again.hold.onHtlc(htlc(H(1), 111, 5))) === null, 'f2 the held payment, offered again after the restart, is still held');
    again.hold.go(H(1), 'test');
    check(again.wrote.length === 1 && again.wrote[0].action === 'RESUME', 'f3 and can be let go');
    const p = await again.hold.pane();
    check(p.on === true && p.settings.max_per_wallet === 5 && p.settings.max_blocks === 432 && p.settings.fee === 0 && p.held.length === 0 && p.listed.length === 1 && p.recent.length === 1 && p.recent[0].state === 'let_go', 'f4 the pane: the settings, what is held, what is listed, what ended', p);
    const own = make({ settings: { maxPerWallet: 2, maxBlocks: 144 } }, 'f5');
    own.hold.hold(W1, ask(H(1), { blocks: 144 })); own.hold.hold(W1, ask(H(2), { blocks: 144 }));
    check(own.hold.hold(W1, ask(H(3), { blocks: 144 })).error === 'too_many_held' && own.hold.hold(W2, ask(H(4), { blocks: 145 })).error === 'hold_too_long', 'f5 the provider\'s own settings are the ones used');
    check(fs.statSync(path.join(dir, 'f.json')).mode % 0o1000 === 0o600, 'f6 the list\'s file is the box user\'s alone');
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log('FAIL · the test stopped: ' + (e && e.stack || e)); process.exit(1); });
