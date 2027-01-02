// THE ADAPTER'S ANSWERS ON LND'S INTERCEPTOR STREAM — as written in lnd-grpc.js (subscribeHtlcInterceptor).
// LND offers the adapter each payment part it holds for it; the adapter answers each with RESUME, FAIL or SETTLE.
// The stream code of the adapter is run here against a stand-in of LND's side of the stream. The stand-in follows
// LND's source, v0.21.8-beta:
//   htlcswitch/held_htlc_set.go (resolve)            an answer for a part LND does not hold: "forward does not exist"
//   lnrpc/routerrpc/forward_interceptor.go (run)     that answer ends the stream
//   htlcswitch/interceptable_switch.go (setInterceptor)   with the stream gone, LND keeps the parts it holds when it
//                                                    runs with requireinterceptor, and lets them go when it does not;
//                                                    when a stream opens, LND offers each part it holds, and reads
//                                                    the adapter's answers after that
//   htlcswitch/held_htlc_set.go (expire)             at a part's own block LND sends it back
//   node interceptor-answers.test.js
//
//   A  one stream: LND gets one answer for a part it has offered on it, and none for another part
//   B  the stream ends and a new one opens: an answer given meanwhile waits for LND to offer its part
//   C  the source: one place writes to the stream
//   D  the part's own block (auto_fail_height) against LND's height as the adapter has read it
//   E  one call of the handler for a part at a time
const fs = require('fs'), path = require('path');
const { EventEmitter } = require('events');
const FILE = path.join(__dirname, 'lnd-grpc.js');
const src = fs.readFileSync(FILE, 'utf8');
let fails = 0;
const ok = (m) => console.log('  ok · ' + m);
const check = (cond, m, extra) => { if (!cond) { fails++; console.log('FAIL · ' + m + (extra ? ' — ' + extra : '')); } else ok(m); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ck = (n) => ({ chan_id: '900000', htlc_id: String(n) });
const k = (c) => String(c.chan_id) + ':' + String(c.htlc_id);

// ── the stand-in of LND ──
function makeLnd(o) {
  o = o || {};
  const lnd = { keeps: !!o.requireinterceptor, held: new Map(), did: [], opened: 0, ended: 0, current: null, unread: false };
  lnd.offer = (c, extra) => { const req = Object.assign({ incoming_circuit_key: c }, extra || {}); lnd.held.set(k(c), req); if (lnd.current) lnd.current.emit('data', req); };
  lnd.ownBlock = (c) => { if (lnd.held.delete(k(c))) lnd.did.push('own block ' + k(c)); };
  const streamGone = (call) => { call.alive = false; if (lnd.current === call) lnd.current = null; lnd.ended += 1;
    if (!lnd.keeps) for (const h of [...lnd.held.keys()]) { lnd.held.delete(h); lnd.did.push('let go ' + h); } };
  lnd.client = { htlcInterceptor: () => {
    const call = new EventEmitter(); lnd.opened += 1; lnd.current = call; call.alive = true;
    let begun = false; const early = [];       // LND offers what it holds first and reads the adapter's answers after that
    call.write = (resp) => {
      if (!begun && call.alive) { early.push(resp); return true; }
      if (lnd.unread && call.alive) { lnd.did.push('unread ' + resp.action + ' ' + k(resp.incoming_circuit_key)); return true; }   // the stream is about to end: LND does not read this answer
      if (!call.alive) { lnd.did.push('to an ended stream ' + resp.action + ' ' + k(resp.incoming_circuit_key)); return true; }
      const key = k(resp.incoming_circuit_key);
      if (!lnd.held.has(key)) {
        lnd.did.push('refused ' + resp.action + ' ' + key); streamGone(call);
        setImmediate(() => call.emit('error', Object.assign(new Error('forward does not exist'), { code: 2 })));
        return true;
      }
      lnd.held.delete(key); lnd.did.push(resp.action + ' ' + key);
      return true;
    };
    call.end = () => {}; call.cancel = () => {};
    setImmediate(() => { if (!call.alive) return; call.emit('metadata', {}); for (const req of [...lnd.held.values()]) call.emit('data', req);
      begun = true; for (const r of early.splice(0)) call.write(r); });
    return call;
  } };
  lnd.drop = () => { const c = lnd.current; if (!c) return; lnd.unread = false; streamGone(c); setImmediate(() => c.emit('error', Object.assign(new Error('transport is closing'), { code: 14 }))); };
  return lnd;
}

// ── the adapter's stream code, with the stand-in as its LND ──
const real = { log: console.log, warn: console.warn, error: console.error };
async function world(o, handler) {
  o = o || {};
  const lnd = makeLnd(o), seen = [];
  delete require.cache[require.resolve(FILE)];
  const { subscribeHtlcInterceptor } = require(FILE);
  console.log = console.warn = console.error = () => {};
  const box = { tip: o.tip || 0 };   // LND's height as the adapter has last read it (0: not read)
  const hooks = o.heightBySetTip ? { waitMs: o.waitMs || 300 } : { waitMs: o.waitMs || 300, tip: () => box.tip };   // LND's height: by the hook, or by setTip on the returned object
  if (o.settleWaitMs) hooks.settleWaitMs = o.settleWaitMs;
  const sub = subscribeHtlcInterceptor(lnd.client, (req) => { seen.push(k(req.incoming_circuit_key)); return handler ? handler(req) : null; }, 'Interceptor', hooks);
  await wait(20);
  return { lnd, sub, seen, box, write: (r) => sub.getCounters()._lastWrite(r), count: () => sub.getCounters(),
    done: () => { sub.stop(); console.log = real.log; console.warn = real.warn; console.error = real.error; } };
}
const did = (w) => w.lnd.did.join(' | ') || '(nothing)';

async function partA() {
  // A1 one part, one answer
  let w = await world({});
  w.lnd.offer(ck(1)); await wait(10);
  w.write({ incoming_circuit_key: ck(1), action: 'RESUME' }); await wait(30);
  w.done();
  check(w.lnd.did.length === 1 && w.lnd.did[0] === 'RESUME 900000:1' && w.lnd.ended === 0, 'A1 a part LND has offered, answered once: LND carries the answer out and the stream stays open', did(w));

  // A2 a second answer for the same part, LND holding two other parts
  for (const keeps of [false, true]) {
    w = await world({ requireinterceptor: keeps });
    w.lnd.offer(ck(1)); w.lnd.offer(ck(2)); w.lnd.offer(ck(3)); await wait(10);
    w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 });
    w.write({ incoming_circuit_key: ck(1), action: 'RESUME' });
    await wait(450);
    w.done();
    check(w.lnd.did.length === 1 && w.lnd.did[0] === 'FAIL 900000:1' && w.lnd.ended === 0 && w.lnd.opened === 1 && w.lnd.held.size === 2,
      'A2 FAIL, then RESUME for the same part (LND ' + (keeps ? 'with' : 'without') + ' requireinterceptor): LND gets the first answer alone; the stream stays open and LND holds the two other parts', did(w) + ' · streams ' + w.lnd.opened + ' · held ' + w.lnd.held.size);
  }

  // A3 the same answer twice
  w = await world({});
  w.lnd.offer(ck(1)); w.lnd.offer(ck(2)); await wait(10);
  w.write({ incoming_circuit_key: ck(1), action: 'RESUME' });
  w.write({ incoming_circuit_key: ck(1), action: 'RESUME' });
  await wait(450);
  w.done();
  check(w.lnd.did.length === 1 && w.lnd.ended === 0 && w.lnd.held.size === 1, 'A3 RESUME twice for one part: LND gets one', did(w));

  // A4 a part LND sent back at its own block, answered afterwards
  w = await world({});
  w.lnd.offer(ck(1)); w.lnd.offer(ck(2)); await wait(10);
  w.lnd.ownBlock(ck(1));
  w.write({ incoming_circuit_key: ck(1), action: 'RESUME' });
  w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 });
  await wait(450);
  w.done();
  check(w.lnd.did.filter((x) => /^(RESUME|FAIL|SETTLE|refused)/.test(x)).length === 1 && w.lnd.ended <= 1, 'A4 a part LND sent back at its own block, where the offer stated no block and no height is read: of two answers given for it, one is written and the second is not', did(w));

  // A5 a part LND has not offered
  w = await world({});
  w.lnd.offer(ck(2)); await wait(10);
  w.write({ incoming_circuit_key: ck(9), action: 'FAIL', failure_code: 15 });
  await wait(450);
  const c5 = w.count();
  w.done();
  check(w.lnd.did.length === 0 && w.lnd.ended === 0 && w.lnd.held.size === 1, 'A5 an answer for a part LND has not offered on this stream: not written; the stream stays open', did(w));
  check(c5.answers_dropped === 1, 'A5b … after its wait it is dropped, and the counters say so', JSON.stringify({ dropped: c5.answers_dropped, waiting: c5.answers_waiting }));

  // A6 the handler's own answer and a second answer given elsewhere
  w = await world({}, (req) => ({ incoming_circuit_key: req.incoming_circuit_key, action: 'RESUME' }));
  w.lnd.offer(ck(1)); w.lnd.offer(ck(2)); await wait(20);
  w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 });
  await wait(450);
  const c6 = w.count();
  w.done();
  check(w.lnd.did.length === 2 && w.lnd.did.every((x) => /^RESUME/.test(x)) && w.lnd.ended === 0, 'A6 the handler answers a part at once, and a second answer for it is given elsewhere: LND gets the handler\'s answer alone', did(w));
  check(c6.answers_refused === 1, 'A6b … and the counters say one answer stayed unwritten', JSON.stringify({ refused: c6.answers_refused }));
}

async function partB() {
  // B1 LND keeps its parts: answers given while the stream is away are written when LND offers the parts on the new stream
  let w = await world({ requireinterceptor: true });
  w.lnd.offer(ck(1)); w.lnd.offer(ck(2)); w.lnd.offer(ck(3)); await wait(10);
  const seenFirst = w.seen.length;
  w.lnd.drop(); await wait(5);
  w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 });
  w.write({ incoming_circuit_key: ck(2), action: 'RESUME' });
  await wait(1500);
  w.done();
  check(w.lnd.did.length === 2 && w.lnd.did.includes('FAIL 900000:1') && w.lnd.did.includes('RESUME 900000:2') && w.lnd.ended === 1 && w.lnd.opened === 2 && w.lnd.held.size === 1,
    'B1 LND with requireinterceptor: two answers given while the stream is away are each written once on the new stream; the third part stays held', did(w) + ' · streams ' + w.lnd.opened);
  check(w.seen.length === seenFirst + 1 && w.seen[w.seen.length - 1] === '900000:3', 'B2 … the two answered parts do not go to the handler a second time; the third part does', w.seen.join(','));

  // B3 LND lets its parts go: the waiting answers are not written
  w = await world({ requireinterceptor: false });
  w.lnd.offer(ck(1)); w.lnd.offer(ck(2)); await wait(10);
  w.lnd.drop(); await wait(5);
  w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 });
  w.write({ incoming_circuit_key: ck(2), action: 'FAIL', failure_code: 15 });
  await wait(1800);
  const c3 = w.count();
  w.done();
  check(w.lnd.did.every((x) => /^let go/.test(x)) && w.lnd.ended === 1 && w.lnd.opened === 2, 'B3 LND without requireinterceptor: it let both parts go when the stream ended; the new stream gets no answer for them and stays open', did(w) + ' · streams ' + w.lnd.opened + ' · ended ' + w.lnd.ended);
  check(c3.answers_dropped === 2 && c3.answers_waiting === 0, 'B3b … both answers are dropped after their wait, and the counters say so', JSON.stringify({ dropped: c3.answers_dropped, waiting: c3.answers_waiting }));

  // B4 a SETTLE comes after a waiting FAIL: the SETTLE is the one LND gets; a waiting SETTLE stays
  w = await world({ requireinterceptor: true });
  w.lnd.offer(ck(1)); w.lnd.offer(ck(2)); await wait(10);
  w.lnd.drop(); await wait(5);
  w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 });
  w.write({ incoming_circuit_key: ck(1), action: 'SETTLE', preimage: Buffer.alloc(32, 7) });
  w.write({ incoming_circuit_key: ck(2), action: 'SETTLE', preimage: Buffer.alloc(32, 8) });
  w.write({ incoming_circuit_key: ck(2), action: 'FAIL', failure_code: 15 });
  await wait(1500);
  w.done();
  check(w.lnd.did.length === 2 && w.lnd.did.includes('SETTLE 900000:1') && w.lnd.did.includes('SETTLE 900000:2'), 'B4 while the stream is away: FAIL then SETTLE for one part, SETTLE then FAIL for another — LND gets the SETTLE for each', did(w));

  // B5 a handler that answers after its stream has ended
  let release;
  w = await world({ requireinterceptor: true }, (req) => (k(req.incoming_circuit_key) === '900000:1' && !release
    ? new Promise((r) => { release = () => r({ incoming_circuit_key: req.incoming_circuit_key, action: 'SETTLE', preimage: Buffer.alloc(32, 9) }); })
    : null));
  w.lnd.offer(ck(1)); await wait(10);
  w.lnd.drop(); await wait(5);
  release();                                   // the handler's answer comes while no stream is open
  await wait(1500);
  w.done();
  check(w.lnd.did.length === 1 && w.lnd.did[0] === 'SETTLE 900000:1', 'B5 a handler whose answer comes after its stream has ended: the answer is written on the new stream when LND offers the part there', did(w));

  // B6 an answer given on the new stream for a part LND has not offered there
  w = await world({ requireinterceptor: false });
  w.lnd.offer(ck(1)); await wait(10);
  w.lnd.drop(); await wait(1300);             // the new stream is open; LND let the part go and offers nothing
  w.lnd.offer(ck(2)); await wait(10);
  w.write({ incoming_circuit_key: ck(1), action: 'RESUME' });
  await wait(450);
  w.done();
  check(!w.lnd.did.some((x) => /^(refused|RESUME|FAIL|SETTLE)/.test(x)) && w.lnd.ended === 1 && w.lnd.held.size === 1, 'B6 on the new stream, an answer for a part of the stream that ended: not written; the part LND holds now stays held', did(w) + ' · ended ' + w.lnd.ended);

  // B7 a SETTLE written to a stream that ends with that answer unread
  w = await world({ requireinterceptor: true });
  w.lnd.offer(ck(1)); await wait(10);
  const seen7 = w.seen.length;
  w.lnd.unread = true;
  w.write({ incoming_circuit_key: ck(1), action: 'SETTLE', preimage: Buffer.alloc(32, 5) });
  await wait(5); w.lnd.drop();
  await wait(1500);
  w.done();
  check(w.lnd.did.includes('SETTLE 900000:1') && w.lnd.held.size === 0 && w.seen.length === seen7, 'B7 a SETTLE written to a stream that ends with it unread: LND offers the part on the new stream and gets the SETTLE there; the handler is not asked about the part', did(w) + ' · handler saw ' + w.seen.join(','));

  // B8 a FAIL written to a stream that ends with it unread: LND offers the part again and the handler decides
  w = await world({ requireinterceptor: true });
  w.lnd.offer(ck(1)); await wait(10);
  const seen8 = w.seen.length;
  w.lnd.unread = true;
  w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 });
  await wait(5); w.lnd.drop();
  await wait(1500);
  w.done();
  check(w.seen.length === seen8 + 1 && w.lnd.held.size === 1 && !w.lnd.did.some((x) => /^(refused|FAIL 900000)/.test(x)), 'B8 a FAIL written to a stream that ends with it unread: LND offers the part on the new stream, and the part goes to the handler', did(w) + ' · handler saw ' + w.seen.join(','));
}

// D  the part's own block: LND sends a held part back at its auto_fail_height; the stream code is told LND's height
async function partD() {
  const AF = { auto_fail_height: 900100 };
  // D1 a FAIL for a part whose own block LND's height has reached
  let w = await world({ tip: 900050 });
  w.lnd.offer(ck(1), AF); w.lnd.offer(ck(2), { auto_fail_height: 900300 }); await wait(10);
  w.box.tip = 900100; w.lnd.ownBlock(ck(1));
  const r1 = w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 });
  await wait(450);
  let c = w.count(); w.done();
  check(r1 === 'past' && !w.lnd.did.some((x) => /^(FAIL|refused)/.test(x)) && w.lnd.ended === 0 && w.lnd.held.size === 1 && c.answers_past_block === 1, 'D1 a FAIL for a part whose own block LND\'s height has reached: not written; the stream stays open, the other part stays held, and the counters say so', did(w) + ' · ' + r1 + ' · ' + c.answers_past_block);
  // D2 a SETTLE for such a part
  w = await world({ tip: 900050 });
  w.lnd.offer(ck(1), AF); await wait(10);
  w.box.tip = 900101; w.lnd.ownBlock(ck(1));
  const r2 = w.write({ incoming_circuit_key: ck(1), action: 'SETTLE', preimage: Buffer.alloc(32, 4) });
  await wait(50);
  c = w.count(); w.done();
  check(r2 === 'past' && !w.lnd.did.some((x) => /^(SETTLE|refused)/.test(x)) && w.lnd.ended === 0 && c.answers_past_block === 1, 'D2 a SETTLE for a part whose own block has passed: not written; the stream stays open', did(w) + ' · ' + r2);
  // D3 one block ahead of the part's own block: written
  w = await world({ tip: 900098 });
  w.lnd.offer(ck(1), AF); await wait(10);
  w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 }); await wait(30);
  w.done();
  check(w.lnd.did.length === 1 && w.lnd.did[0] === 'FAIL 900000:1' && w.lnd.ended === 0, 'D3 LND\'s height two blocks under the part\'s own block: a FAIL is written', did(w));
  // D3b one block under the part's own block: a SETTLE is written, a FAIL or RESUME is not
  w = await world({ tip: 900099 });
  w.lnd.offer(ck(1), AF); w.lnd.offer(ck(2), AF); w.lnd.offer(ck(3), AF); await wait(10);
  const m1 = w.write({ incoming_circuit_key: ck(1), action: 'SETTLE', preimage: Buffer.alloc(32, 7) });
  const m2 = w.write({ incoming_circuit_key: ck(2), action: 'FAIL', failure_code: 15 });
  const m3 = w.write({ incoming_circuit_key: ck(3), action: 'RESUME' });
  await wait(30);
  w.done();
  check(m1 === true && m2 === 'past' && m3 === 'past' && w.lnd.did.length === 1 && w.lnd.did[0] === 'SETTLE 900000:1' && w.lnd.ended === 0, 'D3b one block under the part\'s own block: a SETTLE is written; a FAIL and a RESUME are not (one block is kept for a height read a moment ago)', [m1, m2, m3].join(',') + ' · ' + did(w));
  // D4 a waiting FAIL for a part with a block is kept past the short wait, and written when LND offers the part
  w = await world({ requireinterceptor: true, tip: 900050 });
  w.lnd.offer(ck(1), AF); await wait(10);
  w.lnd.drop(); await wait(5);
  const late = w.lnd.held.get('900000:1'); w.lnd.held.delete('900000:1');      // LND is slow to offer this part on the new stream
  w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 });
  await wait(1300 + 700);                                                       // the new stream is open for more than twice the short wait (300 ms)
  const c4 = w.count();
  w.lnd.offer(ck(1), late); await wait(50);
  w.done();
  check(c4.answers_dropped === 0 && c4.answers_waiting === 1 && w.lnd.did.includes('FAIL 900000:1') && w.lnd.held.size === 0, 'D4 a FAIL that waits for a part with a block ahead: kept past the short wait, and written when LND offers the part', did(w) + ' · dropped ' + c4.answers_dropped + ' waiting ' + c4.answers_waiting);
  // D5 … and dropped when the part's block passes while it waits
  w = await world({ requireinterceptor: true, tip: 900050 });
  w.lnd.offer(ck(1), AF); await wait(10);
  w.lnd.drop(); await wait(5); w.lnd.held.delete('900000:1');
  w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 });
  await wait(1300); w.box.tip = 900100; await wait(450);
  const c5 = w.count(); w.done();
  check(c5.answers_waiting === 0 && c5.answers_dropped === 1 && !w.lnd.did.some((x) => /^FAIL/.test(x)), 'D5 … the part\'s own block passes while the answer waits: the answer is dropped, and the counters say so', did(w) + ' · ' + JSON.stringify({ w: c5.answers_waiting, d: c5.answers_dropped }));
  // D6 a written SETTLE is kept as long as its part's block is ahead, whatever time passes
  w = await world({ requireinterceptor: true, tip: 900050, settleWaitMs: 200 });
  w.lnd.offer(ck(1), AF); await wait(10);
  w.lnd.unread = true;
  w.write({ incoming_circuit_key: ck(1), action: 'SETTLE', preimage: Buffer.alloc(32, 6) });
  await wait(5); w.lnd.drop();
  const part6 = w.lnd.held.get('900000:1'); w.lnd.held.delete('900000:1');
  await wait(1300 + 700);                                                       // more than three times settleWaitMs (200 ms)
  const seen6 = w.seen.length;
  w.lnd.offer(ck(1), part6); await wait(50);
  w.done();
  check(w.lnd.did.includes('SETTLE 900000:1') && w.seen.length === seen6, 'D6 a SETTLE whose part has its block ahead is kept past settleWaitMs: LND offers the part later and gets the SETTLE; the handler is not asked', did(w));
  // D7 2,100 SETTLEs for other parts do not put an earlier SETTLE out
  w = await world({ requireinterceptor: true, tip: 900050 });
  w.lnd.offer(ck(1), AF); await wait(10);
  w.lnd.unread = true;
  w.write({ incoming_circuit_key: ck(1), action: 'SETTLE', preimage: Buffer.alloc(32, 7) });
  await wait(5); w.lnd.unread = false;
  for (let i = 0; i < 2100; i++) { w.lnd.offer(ck(1000 + i), { auto_fail_height: 900200 }); }
  await wait(30);
  for (let i = 0; i < 2100; i++) { w.write({ incoming_circuit_key: ck(1000 + i), action: 'SETTLE', preimage: Buffer.alloc(32, 1) }); }
  await wait(30);
  const seen7 = w.seen.length;
  w.lnd.drop(); await wait(1400);
  w.done();
  check(w.lnd.did.includes('SETTLE 900000:1') && w.seen.length === seen7, 'D7 2,100 SETTLEs for other parts later, the first SETTLE is still kept: LND offers its part on a new stream and gets it', w.lnd.did.filter((x) => /900000:1$/.test(x)).join(' | ') + ' · handler calls after ' + (w.seen.length - seen7));
  // D8 a kept SETTLE goes when its part's own block has passed
  w = await world({ requireinterceptor: true, tip: 900050 });
  w.lnd.offer(ck(1), AF); await wait(10);
  w.lnd.unread = true;
  w.write({ incoming_circuit_key: ck(1), action: 'SETTLE', preimage: Buffer.alloc(32, 8) });
  await wait(5); w.lnd.drop(); const part8 = w.lnd.held.get('900000:1'); w.lnd.held.delete('900000:1');
  await wait(1300); w.box.tip = 900100; await wait(450);
  const seen8 = w.seen.length;
  w.lnd.offer(ck(1), part8); await wait(50);
  w.done();
  check(!w.lnd.did.includes('SETTLE 900000:1') && w.seen.length === seen8 + 1, 'D8 the part\'s own block has passed: its kept SETTLE is gone, and a later offer of the part goes to the handler', did(w));
  // D9 no height read, and a part that states no block: the two waits are the limits
  w = await world({ requireinterceptor: false });
  w.lnd.offer(ck(2)); await wait(10);
  w.write({ incoming_circuit_key: ck(9), action: 'FAIL', failure_code: 15 });
  await wait(450);
  c = w.count(); w.done();
  check(c.answers_dropped === 1 && w.lnd.ended === 0, 'D9 no height read and no block known for the part: a waiting FAIL is dropped after the short wait, as in A5', JSON.stringify({ d: c.answers_dropped }));
}

// E  one call of the handler for a part at a time
async function partE() {
  // E1 the handler is still working when the stream ends; LND offers the part on the new stream
  let release;
  let w = await world({ requireinterceptor: true }, (req) => new Promise((r) => { release = () => r({ incoming_circuit_key: req.incoming_circuit_key, action: 'SETTLE', preimage: Buffer.alloc(32, 9) }); }));
  w.lnd.offer(ck(1)); await wait(10);
  w.lnd.drop(); await wait(1300);                       // the new stream is open and LND has offered the part there
  const calls = w.seen.length;
  release(); await wait(50);
  w.done();
  check(calls === 1 && w.lnd.did.length === 1 && w.lnd.did[0] === 'SETTLE 900000:1' && w.lnd.held.size === 0, 'E1 a handler still at work when its stream ends: LND offers the part on the new stream, the handler is NOT called a second time, and its answer is written there when it comes', did(w) + ' · handler calls ' + calls);
  // E2 the first call ended with a hold: a later offer goes to the handler
  w = await world({ requireinterceptor: true }, () => null);
  w.lnd.offer(ck(1)); await wait(10);
  w.lnd.drop(); await wait(1300);
  w.done();
  check(w.seen.length === 2 && w.lnd.held.size === 1, 'E2 a handler that ended with a hold: the part offered on a new stream goes to the handler', 'handler calls ' + w.seen.length);
  // E3 a handler that throws while its part was offered again: one RESUME, and the part is free for the handler after it
  let boom;
  w = await world({ requireinterceptor: true }, () => new Promise((_, rej) => { boom = () => rej(new Error('the handler stopped')); }));
  w.lnd.offer(ck(1)); await wait(10);
  w.lnd.drop(); await wait(1300);
  boom(); await wait(50);
  w.done();
  check(w.seen.length === 1 && w.lnd.did.length === 1 && w.lnd.did[0] === 'RESUME 900000:1', 'E3 a handler that ends with an error after its part was offered again: one RESUME is written on the new stream', did(w) + ' · handler calls ' + w.seen.length);
}

// ── F. "does LND still offer this part on the open stream": the question the opening asks ahead of its own payment ──
async function partF() {
  let w = await world({ requireinterceptor: true, tip: 900050 }, () => null);
  const f0 = w.sub.isOffered('900000:1');
  w.lnd.offer(ck(1), { auto_fail_height: 900100 }); w.lnd.offer(ck(2), { auto_fail_height: 900100 }); await wait(10);
  const f1 = w.sub.isOffered('900000:1') && w.sub.isOffered('900000:2');
  w.write({ incoming_circuit_key: ck(2), action: 'FAIL', failure_code: 15 }); await wait(10);
  const f2 = w.sub.isOffered('900000:2');
  const f2b = w.sub.isOffered('900000:1');
  w.lnd.drop(); await wait(5);
  const f3 = w.sub.isOffered('900000:1');
  await wait(1300);
  const f4 = w.sub.isOffered('900000:1');
  w.box.tip = 900100;
  const f5 = w.sub.isOffered('900000:1');
  w.done();
  check(f0 === false && f1 === true && f2 === false && f2b === true, 'F1 a part LND has not offered: no; two parts offered and held: yes; the one that got its answer: no, the other still yes', [f0, f1, f2, f2b].join(','));
  check(f3 === false && f4 === true, 'F2 the stream ends: no part is offered; LND offers the held part on the new stream: yes again', [f3, f4].join(','));
  check(f5 === false, 'F3 LND\'s height reaches the part\'s own block: the part is not offered any more', String(f5));
  // F4 the height given by setTip
  w = await world({ requireinterceptor: true, heightBySetTip: true }, () => null);
  w.lnd.offer(ck(1), { auto_fail_height: 900100 }); await wait(10);
  w.sub.setTip(900099);
  const g1 = w.sub.isOffered('900000:1');
  w.sub.setTip(900100); w.lnd.ownBlock(ck(1));
  const g2 = w.sub.isOffered('900000:1');
  const g3 = w.write({ incoming_circuit_key: ck(1), action: 'FAIL', failure_code: 15 });
  await wait(30);
  w.done();
  check(g1 === true && g2 === false && g3 === 'past' && w.lnd.ended === 0, 'F4 the height given by setTip: one block under the part\'s own block the part is offered; at that block it is not, and a FAIL for it is not written — the stream stays', [g1, g2, g3, w.lnd.ended].join(','));
}

// ── G. a kept answer and a late offer; the height does not go down ──
async function partG() {
  // G1 a SETTLE waits for its part; the part's own block comes; LND's offer of the part arrives after it
  let w = await world({ requireinterceptor: true, tip: 900050, waitMs: 5000 }, () => null);   // the sweep's next turn is 5 s away
  w.lnd.offer(ck(1), { auto_fail_height: 900100 }); await wait(10);
  w.lnd.drop(); await wait(5);
  const q = w.write({ incoming_circuit_key: ck(1), action: 'SETTLE', preimage: Buffer.alloc(32, 7) });   // no stream: it waits
  w.box.tip = 900100;                                   // the part's own block, ahead of the sweep's next turn
  await wait(1300);                                     // the new stream: LND offers the part
  const handlerCalls = w.seen.length;
  w.done();
  check(q === 'queued' && !w.lnd.did.some((x) => /^SETTLE/.test(x)) && w.lnd.ended <= 1, 'G1 a SETTLE that waits for a part whose own block has come is not written when LND offers that part', q + ' · ' + did(w) + ' · streams ended ' + w.lnd.ended + ' · handler calls ' + handlerCalls);
  // G2 a lower height after a higher one
  w = await world({ requireinterceptor: true, heightBySetTip: true }, () => null);
  w.lnd.offer(ck(1), { auto_fail_height: 900100 }); await wait(10);
  w.sub.setTip(900100); w.sub.setTip(900090);
  const g = w.sub.isOffered('900000:1');
  w.done();
  check(g === false, 'G2 the height given by setTip does not go down: a lower height after a higher one leaves the higher in place', String(g));
}

function partC() {
  const body = (src.match(/function subscribeHtlcInterceptor\([\s\S]*?\n\}\n/) || [''])[0];
  const writes = (body.split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n').match(/\.write\(/g) || []).length;   // lines of code; comment lines are left out
  check(writes === 1, 'C1 subscribeHtlcInterceptor has one line that writes to the stream', 'lines that write: ' + writes);
  check(/counters\._lastWrite = /.test(body) && /waitMs/.test(body), 'C2 the answers given elsewhere in the adapter (_lastWrite) go through that one line; the wait is a number of the caller', '');
}

(async () => {
  await partA(); await partB(); await partD(); await partE(); await partF(); await partG(); partC();
  console.log(fails ? '\nFAIL · interceptor-answers: ' + fails + ' check(s)' : '\nPASS · interceptor-answers (A1–A6, B1–B8, C1–C2, D1–D9, E1–E3, F1–F4, G1–G2)');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.log = real.log; console.log('FAIL · threw: ' + (e && e.stack || e)); process.exit(1); });
