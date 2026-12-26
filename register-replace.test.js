// register-replace.test.js — 0.158.0 (S78 Thu 2026-12-24; the operator, on "the provider cancels the first unpaid
// invoice, makes the new one at the same rate, and tells the Register the new amount": "agreed. Go ahead."): A NEW
// AMOUNT UNDER THE SAME REGISTER STAMP TAKES THE PLACE OF THE FIRST UNPAID REQUEST.
//   a  the taking back (lnurlpRegisterReplace, lifted from lij-adapter.js): what it writes, and THE ORDER — the old
//      entry has left 'reserved' before LND is asked anything
//   b  an entry a payment has arrived on, or that has ended, is never taken back
//   c  LND's cancel is asked again when it fails, four times at most, and the failure is said
//   d  THE WATCHER (lnurlpWatch, lifted): a payment that shows on a taken-back entry starts NO delivery — also when
//      the watcher's read of LND was under way while the entry was taken back
//   e  the Register's list of open requests (the route's own filter, read in the source) leaves a taken-back one out
//   f  the invoice request's own lines, read in the source: where the taking back is called, and what did not move
// The rule itself (which request is replaced, and when the stamp is spent) is register-quote.test.js d1 and d1b. The
// request on a booted adapter with a stand-in LND is in the release's own check (build_01580.py).
// Run: node register-replace.test.js
'use strict';
const fs = require('fs');
const src = fs.readFileSync(__dirname + '/lij-adapter.js', 'utf8');
let passed = 0, failed = 0;
const t = (n, ok, extra) => { if (ok) { passed++; console.log('  ok · ' + n); } else { failed++; console.log('  FAIL · ' + n + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); } };
const fnText = (name, asyncToo) => { const m = src.match(new RegExp((asyncToo ? '(?:async )?' : '') + 'function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}')); return m ? m[0] : null; };
const H1 = 'a1'.repeat(32), H2 = 'b2'.repeat(32);
const mkOld = (status) => ({ hash: H1, status: status || 'reserved', pr: 'lnbc1first', amount_msat: '13083000', register: { stamp_id: '00112233aabbccdd', invoice_msat: '13083000', at: 1000, exp_s: 2000 } });
const mkNew = () => ({ hash: H2, status: 'reserved', pr: 'lnbc1second', amount_msat: '21869300', register: { stamp_id: '00112233aabbccdd', invoice_msat: '21869300', at: 4000, exp_s: 2003 } });

// the function, with everything around it stood in
function lift(o) {
  const seq = [], lines = [], timers = [];
  const env = {
    lndPost: (path, body) => { seq.push('lnd'); env.lndCalls.push({ path, body, statusThen: o && o.old ? o.old.status : null }); return (o && o.lnd) ? o.lnd(env.lndCalls.length) : Promise.resolve({}); },
    lndCalls: [],
    lnurlpStopWatch: (h) => { seq.push('stop:' + h.slice(0, 4)); },
    lnurlpPersist: () => { seq.push('persist'); },
    console: { log: (m) => lines.push('log ' + m), error: (m) => lines.push('error ' + m), warn: (m) => lines.push('warn ' + m) },
    setTimeout: (f, ms) => { timers.push({ f, ms }); return { unref() {} }; },
  };
  const text = fnText('lnurlpRegisterReplace');
  const f = new Function('lndPost', 'lnurlpStopWatch', 'lnurlpPersist', 'console', 'setTimeout', text + '; return lnurlpRegisterReplace;')(env.lndPost, env.lnurlpStopWatch, env.lnurlpPersist, env.console, env.setTimeout);
  return { f, seq, lines, timers, env };
}
const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));

(async () => {
  t('the function is in the adapter', !!fnText('lnurlpRegisterReplace'));

  // ── a. the taking back ──
  {
    const old = mkOld(), neu = mkNew(); const L = lift({ old });
    const before = Date.now(); const r = L.f('shop', old, neu);
    t('a1 an unpaid first request: taken back (true)', r === true);
    t('a2 it is written off as replaced — status burned, the reason in words, the hash that took its place, the time', old.status === 'burned' && old.burn_reason === 'replaced: a new amount under the same Register stamp' && old.replaced_by === H2 && old.replaced_at >= before, old);
    t('a3 the new record names the one it took the place of', neu.register.replaces === H1 && neu.status === 'reserved');
    t('a4 THE ORDER: its watch is stopped and the record saved BEFORE LND is asked — and when LND is asked the old entry has already left "reserved"', JSON.stringify(L.seq) === JSON.stringify(['stop:a1a1', 'persist', 'lnd']) && L.env.lndCalls[0].statusThen === 'burned', [L.seq, L.env.lndCalls[0]]);
    t('a5 LND is asked to cancel THAT invoice, by its hash', L.env.lndCalls.length === 1 && L.env.lndCalls[0].path === '/v2/invoices/cancel' && Buffer.from(L.env.lndCalls[0].body.payment_hash, 'base64').toString('hex') === H1);
    await settle();
    t('a6 the cancel is said in the journal', L.lines.some((l) => /^log \[LNURLP\] shop: the replaced Register invoice is cancelled at LND hash=a1a1a1a1a1a1a1a1…$/.test(l)), L.lines);
    t('a7 its money fields are not touched (the amount, the invoice, its Register record)', old.amount_msat === '13083000' && old.pr === 'lnbc1first' && old.register.invoice_msat === '13083000' && neu.amount_msat === '21869300' && neu.register.invoice_msat === '21869300');
  }

  // ── b. never an entry a payment has arrived on, or an ended one ──
  for (const st of ['accepted', 'settle_pending', 'settled', 'paid_unsettled', 'chit', 'burned', 'expired', 'free']) {
    const old = mkOld(st), neu = mkNew(); const snap = JSON.stringify(old); const L = lift({ old });
    const r = L.f('shop', old, neu);
    t('b · "' + st + '": NOT taken back — nothing written, its watch left alone, LND not asked', r === false && JSON.stringify(old) === snap && L.seq.length === 0 && neu.register.replaces === undefined, [r, L.seq]);
  }
  { const neu = mkNew(); const L = lift({}); t('b9 no first request, no new one, or one and the same: nothing', L.f('shop', null, neu) === false && L.f('shop', mkOld(), null) === false && L.f('shop', neu, neu) === false && L.seq.length === 0); }

  // ── c. LND's cancel fails ──
  {
    const old = mkOld(), neu = mkNew(); const L = lift({ old, lnd: (n) => (n < 4 ? Promise.reject(new Error('LND 503')) : Promise.resolve({})) });
    L.f('shop', old, neu); await settle();
    t('c1 a failed cancel is asked again after 3 s', L.timers.length === 1 && L.timers[0].ms === 3000 && L.env.lndCalls.length === 1, L.timers.map((x) => x.ms));
    L.timers[0].f(); await settle(); L.timers[1].f(); await settle(); L.timers[2].f(); await settle();
    t('c2 then after 6 s and 9 s — the fourth ask goes through; no more is asked', L.timers.map((x) => x.ms).join() === '3000,6000,9000' && L.env.lndCalls.length === 4 && L.lines.some((l) => /cancelled at LND/.test(l)) && !L.lines.some((l) => /^error /.test(l)), [L.timers.map((x) => x.ms), L.lines]);
    t('c3 the old entry stayed written off throughout — nothing is delivered on it meanwhile', old.status === 'burned' && L.env.lndCalls.every((c) => c.statusThen === 'burned'));
  }
  {
    const old = mkOld(), neu = mkNew(); const L = lift({ old, lnd: () => Promise.reject(new Error('LND down')) });
    L.f('shop', old, neu); await settle(); for (let i = 0; i < 3; i++) { L.timers[i].f(); await settle(); }
    t('c4 four asks that all fail: said as an error with the whole hash, and not asked a fifth time', L.env.lndCalls.length === 4 && L.timers.length === 3 && L.lines.filter((l) => /^error \[LNURLP\] shop: the replaced Register invoice could NOT be cancelled at LND after 4 tries \(LND down\) hash=a1a1/.test(l) && l.includes(H1)).length === 1, L.lines);
    t('c5 and the request it gave way to is untouched', neu.status === 'reserved' && neu.register.replaces === H1);
  }

  // ── d. the watcher ──
  {
    const wText = fnText('lnurlpWatch'), dText = fnText('lnurlpWatchDelay'), sText = fnText('lnurlpStopWatch');
    t('d0 the watcher, its pace and its stop are in the adapter', !!wText && !!dText && !!sText);
    const mk = (o) => {
      const calls = { deliver: 0, wake: 0, arm: 0, cancelOuter: 0, persist: 0 }; const timers = []; let gate = null;
      const env = {
        lnurlpWatchers: new Map(), lnurlpHoldTimers: new Map(), lnurlpRegistry: { shop: { client_pubkey: '02' + 'cd'.repeat(32) } },
        lndGet: () => new Promise((res) => { gate = () => res({ state: o.state, amt_paid_msat: '13083000' }); if (!o.held) gate(); }),
        lnurlpPersist: () => { calls.persist++; }, lnurlpHoldMs: () => 60000, sendWakePush: () => { calls.wake++; return Promise.resolve(); },
        lnurlpArmHoldTimer: () => { calls.arm++; }, lnurlpDeliver: () => { calls.deliver++; return Promise.resolve(); }, lnurlpCancelOuter: () => { calls.cancelOuter++; return Promise.resolve(); },
        zapSettled: () => {}, subsOneUseSettled: () => {}, lndPost: () => Promise.resolve({}),
        console: { log() {}, error() {}, warn() {} }, setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout: () => {},
      };
      const names = Object.keys(env);
      const made = new Function(...names, dText + '\n' + sText + '\n' + wText + '; return { lnurlpWatch, lnurlpStopWatch };')(...names.map((k) => env[k]));
      return { calls, timers, env, made, open: () => gate && gate() };
    };
    { // the control: an unpaid request a payment arrives on IS delivered (so the checks below can fail)
      const e = mkOld(); const W = mk({ state: 'ACCEPTED' }); W.made.lnurlpWatch('shop', e); W.timers[0].f(); await settle();
      t('d1 the control — a payment shows on an unpaid request: it becomes "accepted" and its delivery starts', e.status === 'accepted' && W.calls.deliver === 1 && W.calls.arm === 1, [e.status, W.calls]);
    }
    { // taken back before the watcher looks
      const e = mkOld(), neu = mkNew(); const W = mk({ state: 'ACCEPTED' }); W.made.lnurlpWatch('shop', e);
      const L = lift({ old: e }); L.f('shop', e, neu);
      W.timers[0].f(); await settle();
      t('d2 A PAYMENT SHOWS ON A TAKEN-BACK REQUEST: NO delivery starts, nobody is woken, no hold timer — it stays written off', e.status === 'burned' && W.calls.deliver === 0 && W.calls.wake === 0 && W.calls.arm === 0, [e.status, W.calls]);
    }
    { // the watcher's read of LND is under way when the entry is taken back
      const e = mkOld(), neu = mkNew(); const W = mk({ state: 'ACCEPTED', held: true }); W.made.lnurlpWatch('shop', e);
      W.timers[0].f(); await settle();                       // the read of LND has gone out and is not back
      const L = lift({ old: e }); const r = L.f('shop', e, neu);   // … the new amount's invoice is made now
      W.open(); await settle();                              // LND's answer comes back: a payment is on the invoice
      t('d3 THE READ OF LND WAS UNDER WAY WHEN THE REQUEST WAS TAKEN BACK, and it comes back "a payment is here": still NO delivery', r === true && e.status === 'burned' && W.calls.deliver === 0 && W.calls.arm === 0, [e.status, W.calls]);
    }
    { // the other way round: the payment was seen first — then the request is not taken back, and its delivery goes on
      const e = mkOld(), neu = mkNew(); const W = mk({ state: 'ACCEPTED' }); W.made.lnurlpWatch('shop', e); W.timers[0].f(); await settle();
      const L = lift({ old: e }); const r = L.f('shop', e, neu);
      t('d4 the payment was seen FIRST: the request is not taken back (false), LND is not asked to cancel, and its delivery had started', r === false && e.status === 'accepted' && L.env.lndCalls.length === 0 && W.calls.deliver === 1, [r, e.status, L.seq]);
    }
    { // LND says the taken-back invoice is cancelled: the watcher keeps the reason that was written
      const e = mkOld(), neu = mkNew(); const W = mk({ state: 'CANCELED' }); W.made.lnurlpWatch('shop', e); const L = lift({ old: e }); L.f('shop', e, neu);
      W.timers[0].f(); await settle();
      t('d5 LND then shows it cancelled: the entry keeps "replaced" as its reason (not "canceled/expired")', e.status === 'burned' && /^replaced: /.test(e.burn_reason), e);
    }
    t('d6 in the watcher\'s source a delivery starts in two places only, each under the entry\'s own status ("reserved" → "accepted", or already "accepted")', (wText.match(/lnurlpDeliver\(name, entry\)/g) || []).length === 2 && wText.includes("if (state === 'ACCEPTED' && entry.status === 'reserved') {") && wText.includes("} else if (state === 'ACCEPTED' && entry.status === 'accepted') {"));
  }

  // ── e. the Register's list ──
  {
    const i = src.indexOf("path === '/lnurl/register/open'"); const seg = src.slice(i, i + 3000);
    // the filter's own text: from "(e) => " to the bracket that closes ".filter("
    let body = null; { const k = seg.indexOf('.filter((e) => '); if (k >= 0) { let j = k + '.filter('.length, depth = 1; for (; j < seg.length && depth > 0; j++) { if (seg[j] === '(') depth++; else if (seg[j] === ')') depth--; } body = seg.slice(k + '.filter((e) => '.length, j - 1); } }
    t('e0 the route\'s own filter is found, and reads the three statuses it read before', !!body && body === "e && e.register && ((e.status === 'reserved' && Number(e.register.exp_s || 0) > nowS1) || e.status === 'accepted' || e.status === 'settle_pending')", body);
    if (body) {
      const keep = new Function('e', 'nowS1', 'return !!(' + body + ');');
      const run = (e) => { try { return keep(e, 1900); } catch (err) { return 'threw ' + err.message; } };
      const old = mkOld(), neu = mkNew();
      const before = [run(old), run(neu)];
      lift({ old }).f('shop', old, neu);
      t('e1 before: both an unpaid first request and the new one would be listed; after the taking back the Register is told of the NEW one only', before.join() === 'true,true' && run(old) === false && run(neu) === true, [before, run(old), run(neu)]);
    }
  }

  // ── f. the invoice request's own lines ──
  {
    const i0 = src.indexOf("const cbD = regQuote.decide({ stampText: isRegisterCb ? cbM[2] : null, name, amountRaw: parsed.searchParams.get('amount'), entries: rec.entries || [], nowS: lnurlpNowS(),");
    const i1 = src.indexOf("return jsonResponse(res, { pr: hodl.payment_request, routes: [] });", i0);
    const cb = src.slice(i0, i1);
    t('f0 the invoice request is found', i0 > 0 && i1 > i0);
    const iMint = cb.indexOf("hodl = await lndPost('/v2/invoices/hodl', mintBody);"), iRec = cb.indexOf("entry.pr = hodl.payment_request;\n      lnurlpPersist();"), iRep = cb.indexOf('if (lnurlpRegisterReplace(name, cbD.replace, entry))'), iWatch = cb.indexOf('lnurlpWatch(name, entry);');
    t('f1 the taking back is called ONCE, after the new invoice is made and its record saved, and before the new one is watched', (cb.match(/lnurlpRegisterReplace\(/g) || []).length === 1 && iMint > 0 && iRec > iMint && iRep > iRec && iWatch > iRep, [iMint, iRec, iRep, iWatch]);
    t('f2 only on a request at an agreed rate, and only when the rule named a request to replace — and the lines of the record before it are as they were', cb.includes("    if (quote && cbD.replace) {\n      if (lnurlpRegisterReplace(name, cbD.replace, entry))") && cb.includes("      entry.pr = hodl.payment_request;\n      lnurlpPersist();\n    }\n    // 0.158.0:"));
    t('f3 a failed mint returns before it (the payor is never left with neither)', cb.indexOf("return jsonResponse(res, { status: 'ERROR', reason: 'could not mint invoice' }, 500);") < iRep && cb.indexOf("return jsonResponse(res, { status: 'ERROR', reason: 'could not mint invoice' }, 500);") > iMint);
    t('f4 the same stamp and amount again still gets the same invoice, before anything else', cb.indexOf("if (cbD.same) {") < cb.indexOf("const amt = cbD.amt; const quote = cbD.quote; const stampWhy = cbD.why;") && cb.includes("return jsonResponse(res, { pr: cbD.same.pr, routes: [] });"));
    t('f5 the refusals before a hash is used are where they were: the range, the room, the pool, the mint limit', ["reason: 'amount out of range'", "refused before minting", "reason: 'no capacity \u2014 receiver must refresh their pay code'", "reason: 'too many requests \u2014 try again in a minute'"].every((x) => cb.includes(x) && cb.indexOf(x) < iMint));
    t('f6 the new invoice is made as every Register invoice is: the same body, ten minutes', cb.includes("expiry: quote ? String(registerQuote.STAMPED_INVOICE_LIFE_S) : '1200',") && cb.includes("value_msat: amt.toString(),") && cb.includes("cltv_expiry: '144',"));
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
