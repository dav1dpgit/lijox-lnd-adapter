'use strict';
// 0.150.0 (0.151.0: section f) — offers-link.js against a stand-in helper on this machine: what a wallet's calls become, what the helper
// is told, and what happens when it is off, not set up, or not answering.   node offers-link.test.js
const fs = require('fs'); const os = require('os'); const path = require('path'); const http = require('http');
const { createOffersLink, PER_WALLET } = require('./offers-link');
let passed = 0, failed = 0; const check = (ok, m, extra) => { (ok ? passed++ : failed++); console.log((ok ? '  ok · ' : '  FAIL · ') + m + (!ok && extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 300) : '')); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offers-link-')); const secretFile = path.join(dir, 'secret');
const SECRET = 'ab'.repeat(32); fs.writeFileSync(secretFile, SECRET + '\n');
const W1 = '02' + '11'.repeat(32), W2 = '03' + '22'.repeat(32), SELF = '02' + 'aa'.repeat(32);
const seen = []; let healthOk = true;
const helper = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
    const u = new URL(req.url, 'http://x'); seen.push({ m: req.method, p: u.pathname, q: Object.fromEntries(u.searchParams), body: b ? JSON.parse(b) : null, secret: req.headers['x-offers-secret'] });
    const out = u.pathname === '/health' ? { ok: healthOk } : u.pathname === '/offer/invoice' ? { ok: true, invoice: 'beef' } : { ok: true, free: 7 };
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
  });
});
const channels = [
  { remote_pubkey: W1, local_balance: '50000', local_constraints: { chan_reserve_sat: '1000' } },
  { remote_pubkey: W1, local_balance: '90000', local_chan_reserve_sat: '2000' },
  { remote_pubkey: W2, local_balance: '5000000', local_constraints: { chan_reserve_sat: '0' } },
];
let clock = 1000000;
const make = (over) => createOffersLink(Object.assign({ on: true, helperUrl: 'http://127.0.0.1:' + helper.address().port, secretFile, self: () => SELF.toUpperCase(), now: () => clock,
  getInfo: async () => ({ block_height: 930000 }), listChannels: async () => channels }, over || {}));

(async () => {
  await new Promise((r) => helper.listen(0, '127.0.0.1', r));
  let link = make();

  console.log('a · a wallet\'s calls are passed on under ITS OWN key');
  let r = await link.put(W1.toUpperCase(), { wallet: W2, offer: 'lno1x', secret: 'cd'.repeat(32), entries: [{ hash: 'h' }] });
  let s = seen[seen.length - 1];
  check(r.ok === true && s.m === 'POST' && s.p === '/offer/put' && s.body.wallet === W1 && s.body.offer === 'lno1x' && s.body.entries.length === 1 && s.secret === SECRET, 'a1 put: the wallet is the CALLER, whatever the params say; the secret is shown to the helper', s);
  await link.entries(W1, {}); s = seen[seen.length - 1];
  check(s.m === 'GET' && s.p === '/offer/free' && s.q.wallet === W1, 'a2 entries with nothing handed: how many are free', s);
  await link.entries(W1, { entries: [{ hash: 'h2' }] }); s = seen[seen.length - 1];
  check(s.m === 'POST' && s.p === '/offer/entries' && s.body.wallet === W1 && s.body.entries.length === 1, 'a3 entries with entries: more stock', s);
  await link.issued(W1, { since: 77 }); s = seen[seen.length - 1];
  check(s.p === '/offer/issued' && s.q.wallet === W1 && s.q.since === '77', 'a4 issued since a time', s);
  await link.drop(W1, { wallet: W2 }); s = seen[seen.length - 1];
  check(s.p === '/offer/drop' && s.body.wallet === W1, 'a5 drop: its own offer only', s);
  r = await link.invoice(W2, { request: 'abcd' }); s = seen[seen.length - 1];
  check(r.invoice === 'beef' && s.p === '/offer/invoice' && s.body.request === 'abcd' && s.body.wallet === undefined, 'a6 invoice: the request is passed on; the payer is not named to the helper', s);
  const n = seen.length;
  check((await link.invoice(W2, { request: 'not hex' })).error === 'bad_request' && (await link.put('abc', {})).error === 'bad_caller' && seen.length === n, 'a7 a request that is not hex, a caller that is not a node key: refused here, the helper is not asked');

  console.log('b · the facts for the helper');
  let f = await link.facts(W1, 88000000);
  check(f.self === SELF && f.height === 930000 && f.room === true, 'b1 88,000 sats fit the wallet\'s larger channel (90,000 less its reserve of 2,000)', f);
  check((await link.facts(W1, 88001000)).room === false && (await link.facts(W1, 0)).room === false, 'b2 one sat more does not; the two channels are not added together; an amount of 0 has no room');
  check((await link.facts('03' + '99'.repeat(32), 1000)).room === false, 'b3 a wallet with no channel here has no room');
  let threw = ''; try { await link.facts('zz', 1); } catch (e) { threw = e.message; }
  check(threw === 'bad facts request', 'b4 a wallet that is not a node key');
  check(link.secretOk(SECRET) === true && link.secretOk('ab'.repeat(31) + 'ac') === false && link.secretOk('') === false && link.secretOk(undefined) === false, 'b5 the secret: right, wrong, empty, missing');

  console.log('c · bounds; off; not set up; not answering');
  link = make(); let last;
  for (let i = 0; i < PER_WALLET + 1; i++) last = await link.entries(W1, {});
  check(last.error === 'too_many' && (await link.entries(W2, {})).ok === true, 'c1 a wallet\'s calls stop at ' + PER_WALLET + ' in ten minutes; another wallet is not held up', last);
  clock += 10 * 60 * 1000 + 1;
  check((await link.entries(W1, {})).ok === true, 'c2 ten minutes on, it is served again');
  const off = make({ on: false }); const m = seen.length;
  check((await off.put(W1, {})).error === 'offers_off' && (await off.running()) === false && seen.length === m && off.on() === false, 'c3 off: every wallet call is refused in words and the helper is not asked');
  check((await make({ secretFile: path.join(dir, 'none') }).entries(W1, {})).error === 'offers_helper_down', 'c4 no secret file: the helper is not set up');
  check((await make({ helperUrl: 'http://127.0.0.1:1' }).entries(W1, {})).error === 'offers_helper_down', 'c5 nothing on the helper\'s port: not answering');
  link = make();
  check((await link.running()) === true, 'c6 the helper answers its health call: running');
  healthOk = false; check((await link.running()) === true, 'c7 one answer is believed for a minute');
  clock += 61000; check((await link.running()) === false && link.status().helper_seen === false, 'c8 after the minute it is asked again: not running');
  check(JSON.stringify(link.status()).indexOf(SECRET) < 0 && typeof link.status().put === 'number', 'c9 the status is numbers; it does not carry the secret');

  console.log('d · as methods inside the Lightning connection (that layer reads status and body)');
  link = make(); clock += 20 * 60 * 1000;
  r = await link.rpc.put(W1, { offer: 'lno1x', secret: 'cd'.repeat(32), entries: [] });
  check(r.status === 200 && r.body && r.body.ok === true && seen[seen.length - 1].body.wallet === W1, 'd1 an answer of the helper comes back as status 200 with the answer as the body', r);
  r = await link.rpc.invoice(W1, { request: 'not hex' });
  check(r.status === 400 && r.body.error === 'bad_request', 'd2 a refusal here is status 400 with its code', r);
  r = await make({ on: false }).rpc.entries(W1, {});
  const r2 = await make({ helperUrl: 'http://127.0.0.1:1' }).rpc.issued(W1, {});
  check(r.status === 503 && r.body.error === 'offers_off' && r2.status === 503 && r2.body.error === 'offers_helper_down' && (await link.rpc.drop(W1)).status === 200, 'd3 off, or the helper not answering: status 503 with words', [r, r2]);
  for (let i = 0; i < PER_WALLET + 1; i++) last = await link.rpc.entries(W2, {});
  check(last.status === 429 && last.body.error === 'too_many', 'd4 past the bound: status 429', last);

  console.log('e · 0.150.1: a stock made again, an issued invoice by its hash, and the registry\'s word following the helper');
  clock += 11 * 60 * 1000;   // a new ten minutes for the bound
  link = make();
  await link.entries(W1, { entries: [{ hash: 'h' }], replace: true }); s = seen[seen.length - 1];
  check(s.p === '/offer/entries' && s.body.replace === true && s.body.wallet === W1, 'e1 entries with replace: passed on as replace true', s);
  await link.entries(W1, { entries: [{ hash: 'h' }], replace: 'yes' }); s = seen[seen.length - 1];
  check(s.body.replace === false, 'e2 anything but true is passed on as false', s.body);
  await link.issued(W1, { hash: 'cd'.repeat(32), since: 5 }); s = seen[seen.length - 1];
  check(s.p === '/offer/issued' && s.q.hash === 'cd'.repeat(32) && s.q.since === undefined && s.q.wallet === W1, 'e3 issued by a payment hash: the hash is passed on, under the caller\'s key', s.q);
  await link.issued(W1, { hash: 'not a hash', since: 5 }); s = seen[seen.length - 1];
  check(s.q.hash === undefined && s.q.since === '5', 'e4 a hash that is not 64 hex letters is not passed on (the since form is used)', s.q);
  {
    let tick = null, registered = 0; const timer = (fn) => { tick = fn; return { unref() {} }; };
    const L = make(); const reg = async () => { registered++; L.said(await L.running()); };
    check(make({ on: false }).follow(reg, 1, timer) === null && tick === null, 'e5 off: nothing follows the helper');
    L.follow(reg, 1, timer);
    healthOk = true; await tick();
    check(registered === 0, 'e6 before the first registration a registry took, the follower registers nothing', registered);
    healthOk = false; L.said(await (async () => { clock += 61000; return L.running(); })());   // the adapter's own registration: the helper is not answering
    healthOk = true; await tick();
    check(registered === 1, 'e7 the helper came up after the adapter registered: the next look registers again', registered);
    await tick(); await tick();
    check(registered === 1, 'e8 while nothing changes, nothing is registered again', registered);
    healthOk = false; await tick();
    check(registered === 2, 'e9 the helper stopped: the next look registers again (the word goes out of the registry)', registered);
    healthOk = true;
  }

  console.log('f · 0.151.0: a payment on a wallet\'s code may open a new channel');
  {
    // the adapter's own parts, as stand-ins: a promise map, the opening fee (1% of the amount, at least 1,000 sats),
    // the limits, "is this promise in use", the channel number maker
    const promises = new Map(); let halted = false, blocked = null, scidN = 0; const busy = new Set(); const dropped = []; const lines = [];
    const parts = {
      on: () => !halted, blocked: (w) => w === blocked,
      fee: (amount) => BigInt(Math.max(1000000, Math.ceil(amount / 100))),
      limits: () => ({ min_msat: 1000000, max_msat: 1000000000, min_shard_msat: 1000, total_cap: 2000, quote_ms: 600000, reservation_ms: 86400000 }),
      promises: () => promises, busy: (scid) => busy.has(scid), drop: (scid, p) => { promises.delete(scid); dropped.push(scid); },
      newScid: () => (++scidN).toString(16).padStart(16, '0'), scarcity: () => 100,
    };
    let room = 60000000n;
    const L = make({ jit: parts, roomMsat: async (w) => (w === W1 ? room : 0n), log: (m) => lines.push(m) });
    const H1 = 'c1'.repeat(32), H2 = 'c2'.repeat(32), V1 = 'd1'.repeat(32);
    const ask = (over) => Object.assign({ wallet: W1, payment_hash: H1, payment_secret: V1, amount_msat: 50000000, fee_limit_msat: 10000000, good_for_secs: 600 }, over || {});

    let f = await L.facts(W1, 60000000);
    check(f.room === true && f.jit === true && (await L.facts(W1, 60000001)).room === false, 'f1 the facts: the room is the adapter\'s own figure when it is handed in (60,000 sats fit, one msat more does not), and jit says it is offered', f);
    check((await L.facts(W2, 1000)).room === false && (await make({ jit: parts }).facts(W1, 88000000)).room === true && (await make().facts(W1, 1000)).jit === false, 'f2 a wallet with no channel has no room; without the room function the 0.150.x figure stands; without the adapter\'s parts jit is false');

    await L.put(W1, { offer: 'lno1x', secret: 'cd'.repeat(32), entries: [], jit_on: true, fee_limit_msat: 10000000 }); s = seen[seen.length - 1];
    check(s.p === '/offer/put' && s.body.jit_on === true && s.body.fee_limit_msat === 10000000, 'f3 put passes the wallet user\'s switch and fee limit on', s.body);
    await L.entries(W1, { entries: [], jit_on: false, fee_limit_msat: 2500000 }); s = seen[seen.length - 1];
    check(s.p === '/offer/entries' && s.body.jit_on === false && s.body.fee_limit_msat === 2500000 && s.body.entries.length === 0, 'f4 entries passes them on, also with no entry handed', s.body);
    await L.entries(W1, { entries: [], jit_on: 'yes', fee_limit_msat: -5 }); s = seen[seen.length - 1];
    check(!('jit_on' in s.body) && !('fee_limit_msat' in s.body), 'f5 a switch that is not true or false and a limit that is not a whole number from 0 are not passed on', s.body);

    r = await L.jit(ask());
    const p1 = promises.get(r.scid);
    check(r.ok === true && /^[0-9a-f]{16}$/.test(r.scid) && r.scid_dec === BigInt('0x' + r.scid).toString() && r.fee_msat === 1000000 && r.size_msat === 49000000 && r.height === 930000 && r.min_shard_msat === 1000, 'f6 a promise: the fee (1,000 sats) comes OUT of the amount — size 49,000, fee 1,000', r);
    check(p1 && p1.mode === 'fixed' && p1.payment_size_msat + p1.fee_msat === 50000000 && p1.client_pubkey === W1 && Buffer.isBuffer(p1.payment_secret) && p1.payment_secret.toString('hex') === V1 && p1.total_amt_msat === 49000000 && p1.prefund_msat === 0 && p1.offers_code === true
      && p1.promise_expires_at === clock + 600000 && p1.quote_expires_at === clock + 600000 && p1.reservation_expires_at === clock + 86400000 && p1.created_at === clock && p1.scarcity_mult_pct === 100 && p1.offers_until === clock + 600000 + 120000,
      'f7 the promise in the adapter\'s map: the fields /lsps2/buy gives one, the payment address value and the total /lsps2/register_secret adds; size + fee is the amount exactly', p1 && Object.assign({}, p1, { payment_secret: '…' }));
    check(Object.keys(p1).sort().join() === ['client_ip', 'client_pubkey', 'created_at', 'fee_msat', 'mode', 'offers_code', 'offers_until', 'payment_secret', 'payment_size_msat', 'prefund_msat', 'promise_expires_at', 'quote_expires_at', 'reservation_expires_at', 'scarcity_mult_pct', 'total_amt_msat'].join(), 'f8 no other field is on it', Object.keys(p1));
    check(lines.length === 1 && /^\[OFFERS\] a new-channel promise for a payment on a code: wallet 0211111111111111… amount=50000000msat = size 49000000 \+ fee 1000000 /.test(lines[0]) && lines[0].indexOf(V1) < 0, 'f9 one line for the journal: the wallet shortened, the amounts — not the payment address value', lines);
    const again = await L.jit(ask());
    check(again.ok === true && again.scid === r.scid && promises.size === 1, 'f10 the same ask again: the same promise, no second one', again);
    check((await L.jit(ask({ amount_msat: 50000001 }))).error === 'hash_in_use' && (await L.jit(ask({ wallet: W2 }))).error === 'hash_in_use' && promises.size === 1, 'f11 the same hash for another amount or another wallet: refused');

    let n0 = promises.size;
    check((await L.jit(ask({ payment_hash: H2, fee_limit_msat: 999999 }))).error === 'fee_above_limit' && (await L.jit(ask({ payment_hash: H2, fee_limit_msat: 999999 }))).fee_msat === 1000000 && promises.size === n0, 'f12 a fee above the wallet user\'s limit: refused with the fee, and NO promise is made');
    check((await L.jit(ask({ payment_hash: H2, amount_msat: 1999999 }))).error === 'too_small' && (await L.jit(ask({ payment_hash: H2, amount_msat: 2000000 }))).ok === true, 'f13 the amount less the fee under the smallest new-channel payment: refused; at it: a promise');
    check((await L.jit(ask({ payment_hash: 'c3'.repeat(32), amount_msat: 1020000000, fee_limit_msat: 20000000 }))).error === 'too_large', 'f14 the amount less the fee above the largest: refused');
    for (const bad of [{ wallet: 'zz' }, { payment_hash: 'xyz' }, { payment_secret: '' }, { amount_msat: 0 }, { amount_msat: '50000000' }, { amount_msat: 1.5 }, { fee_limit_msat: -1 }, { fee_limit_msat: undefined }, { good_for_secs: 59 }, { good_for_secs: 86401 }]) {
      const x = await L.jit(ask(Object.assign({ payment_hash: 'c4'.repeat(32) }, bad)));
      if (x.error !== 'bad_request') check(false, 'f15 a bad ask is refused: ' + JSON.stringify(bad), x);
    }
    check(promises.size === 2, 'f15 ten asks that are not what they should be: each refused, nothing made', promises.size);
    halted = true; check((await L.jit(ask({ payment_hash: 'c5'.repeat(32) }))).error === 'jit_off' && (await L.facts(W1, 1000)).jit === false && L.status().jit_offered === false, 'f16 new channels halted: refused, and the facts and the health numbers say it is not offered'); halted = false;
    blocked = W1; check((await L.jit(ask({ payment_hash: 'c5'.repeat(32) }))).error === 'jit_off', 'f17 a wallet the adapter has blocked from new channels: refused'); blocked = null;
    check((await make({ on: false, jit: parts }).jit(ask({ payment_hash: 'c5'.repeat(32) }))).error === 'jit_off' && (await make().jit(ask({ payment_hash: 'c5'.repeat(32) }))).error === 'jit_off', 'f18 the offers link off, or no parts handed in: refused');

    // a wallet's own promises are never dropped for a code's: at most 5 of a wallet's are for codes
    promises.set('feedfeedfeedfeed', { client_pubkey: W1, payment_size_msat: 5000000, fee_msat: 100000 });   // the wallet user's own single use invoice
    for (let i = 0; i < 3; i++) await L.jit(ask({ payment_hash: 'e' + i + 'e0'.repeat(31) }));
    const full = await L.jit(ask({ payment_hash: 'f0'.repeat(32) }));
    check(full.error === 'busy' && promises.has('feedfeedfeedfeed') && [...promises.values()].filter((p) => p.offers_code === true && p.client_pubkey === W1).length === 5 && dropped.length === 0, 'f19 a sixth promise for the same wallet\'s codes: refused — no promise is dropped to make room, the wallet\'s own stands', { full, n: promises.size });
    check((await L.jit(ask({ wallet: W2, payment_hash: 'f1'.repeat(32) }))).ok === true, 'f20 another wallet is not held up by it');

    // the sweep: an unused promise goes a little after its invoice has run out; one in use stays; one gone by the adapter's hand is forgotten
    const before = promises.size; busy.add(r.scid);
    clock += 600000 + 120000; check(L.jitSweep() === 0 && promises.size === before, 'f21 at the last moment of an invoice\'s life plus two minutes: nothing is taken out');
    clock += 1; const swept = L.jitSweep();
    check(swept === 5 && promises.has(r.scid) && promises.has('feedfeedfeedfeed') && promises.size === 2 && dropped.indexOf(r.scid) < 0, 'f22 a moment later: the five unused ones are taken out — not the one that holds a payment, not the wallet\'s own', { swept, left: [...promises.keys()] });
    promises.delete(r.scid);   // the adapter settled it and took it out itself
    check(L.jitSweep() === 0 && L.status().jit_open === 0 && (await L.jit(ask())).ok === true, 'f23 a promise the adapter took out itself is forgotten here; its hash can be promised again', L.status());
    check(L.status().jit === 7 && L.status().jit_refused >= 10 && L.status().jit_swept === 5, 'f24 the health numbers count promises, refusals and those taken out', L.status());
  }

  // ── 0.152.0 (BOLT 12 Step 3, the receiving side) ──
  console.log('g · the static invoice, the fact `active`, the wake push');
  {
    let L = make();
    const SI = 'ab'.repeat(400), PK = '02' + '5a'.repeat(32);
    let rr = await L.static(W1.toUpperCase(), { wallet: W2, static_invoice: SI.toUpperCase(), path_keys: [PK.toUpperCase()] }); let ss = seen[seen.length - 1];
    check(rr.ok === true && ss.m === 'POST' && ss.p === '/offer/static' && ss.body.wallet === W1 && ss.body.static_invoice === SI && ss.body.path_keys.length === 1 && ss.body.path_keys[0] === PK, 'g1 a wallet\'s static invoice is passed on under ITS OWN key, in lower case', ss);
    const n1 = seen.length;
    check((await L.static(W1, { static_invoice: 'not hex', path_keys: [PK] })).error === 'bad_request' && (await L.static(W1, { static_invoice: SI, path_keys: [] })).error === 'bad_request' && (await L.static(W1, { static_invoice: SI, path_keys: [PK, PK, PK, PK, PK, PK, PK] })).error === 'bad_request' && (await L.static(W1, { static_invoice: 'ab'.repeat(5200), path_keys: [PK] })).error === 'bad_request' && seen.length === n1,
      'g2 not hex, no path key, more than six, more than 5 KiB: refused here, the helper is not asked');
    const viaRpc = await L.rpc.static(W1, { static_invoice: SI, path_keys: [PK] });
    check(viaRpc.status === 200 && viaRpc.body.ok === true && L.status().static >= 1, 'g3 inside the Lightning connection: the answer in the shape the connection hands back', viaRpc);
    // the fact `active`
    let act = true;
    L = make({ roomMsat: async () => 5000000n, channelActive: async (w) => { return w === W1 ? act : false; } });
    let ff = await L.facts(W1, 1000);
    check(ff.active === true && ff.room === true, 'g4 the facts state `active` where the adapter hands its reader in', ff);
    act = false; ff = await L.facts(W1, 1000);
    check(ff.active === false && (await L.facts(W2, 1000)).active === false, 'g5 a closed wallet: active false');
    check((await make({ roomMsat: async () => 5000000n }).facts(W1, 1000)).active === undefined && (await make().facts(W1, 1000)).active === undefined, 'g6 with no reader handed in the fact is not stated (the helper then hands out no static invoice)');
    // the wake
    const woke = [];
    L = make({ wake: async (w) => { woke.push(w); return w === W1 ? true : undefined; } });
    check(JSON.stringify(await L.wake({ wallet: W1.toUpperCase() })) === '{"ok":true,"sent":true}' && woke[0] === W1, 'g7 the wake push is asked for the wallet named; sent');
    check(JSON.stringify(await L.wake({ wallet: W2 })) === '{"ok":true,"sent":false}', 'g8 a push the adapter did not send (the wallet is live, or has no push): said so');
    check((await L.wake({ wallet: 'zz' })).error === 'bad_request' && (await make().wake({ wallet: W1 })).error === 'no_push' && woke.length === 2, 'g9 not a node key: refused; no push function handed in: said so');
    check((await make({ wake: async () => { throw new Error('x'); } }).wake({ wallet: W1 })).sent === false, 'g10 a push that fails is an answer, not an error');
    check(L.status().wake === 3 && L.status().wake_sent === 1, 'g11 the health numbers count the asks and the pushes sent', L.status());
  }

  helper.close(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log('FAIL · the test stopped: ' + (e && e.stack || e)); process.exit(1); });
