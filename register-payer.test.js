// register-payer.test.js — 0.156.0 (S78 Mon 2026-12-21; the operator, 12-20: the fiat amount the payor's wallet shows "is
// sent through to the Register to be displayed … with a check at the Register device"; 12-21: "does not change the sats
// that are sent, only their fiat reflection"): THE PAYOR'S OWN FIGURE ON A REGISTER REQUEST.
//   a  the pure rule (register-quote.js payerUnits): the stamp's own currency and whole smallest units, or nothing
//   b  the Register's view (lifted from lij-adapter.js) hands the figure over, and nothing when there is none
//   c  the adapter's three places, read in the source: the answer's flag, the record, the view — and that the figure
//      touches nothing of the invoice
// The request itself, on a booted adapter with a stand-in LND, is in the release's own check (build_01560.py).
// Run: node register-payer.test.js
'use strict';
const fs = require('fs');
const RQ = require('./register-quote');
const src = fs.readFileSync(__dirname + '/lij-adapter.js', 'utf8');
let passed = 0, failed = 0;
const t = (n, ok) => { if (ok) { passed++; console.log('  ok · ' + n); } else { failed++; console.log('  FAIL · ' + n); } };
const P = RQ.payerUnits;

// ── a. the rule ──
t('a1 the stamp\'s own currency and whole units: kept as written', P('USD', '599', 'USD') === '599' && P('JPY', '1280', 'JPY') === '1280' && P('USD', '1', 'USD') === '1');
t('a2 the code\'s letter case does not matter; leading zeros are dropped', P('usd', '599', 'USD') === '599' && P('USD', '599', 'usd') === '599' && P('USD', '000599', 'USD') === '599');
t('a3 another currency than the stamp\'s: left out (the Register cannot show dollars as yen)', P('EUR', '599', 'USD') === null && P('JPY', '599', 'USD') === null);
t('a4 a figure that is not whole smallest units: left out', ['5.99', '5,99', '-599', '+599', '599 ', ' 599', '1e3', '0x10', '\uff15\uff19\uff19', '599USD', 'abc', '', null, undefined].every((u) => P('USD', u, 'USD') === null));
t('a5 zero is no figure', P('USD', '0', 'USD') === null && P('USD', '0000', 'USD') === null);
t('a6 fifteen digits at most', P('USD', '999999999999999', 'USD') === '999999999999999' && P('USD', '1000000000000000', 'USD') === null);
t('a7 a code that is not three letters, or no stamp currency: left out', ['US', 'USDD', 'U$D', 'U D', '', null, undefined, '123'].every((c) => P(c, '599', 'USD') === null) && P('USD', '599', '') === null && P('USD', '599', null) === null && P('USD', '599', undefined) === null);
t('a8 nothing is thrown for values that are not text', (() => { try { return P({}, [], {}) === null && P(['USD'], ['599'], 'USD') === '599' && P(599, 599, 599) === null && P('USD', 599, 'USD') === '599'; } catch (e) { return false; } })());

// ── b. the view ──
const lift = (name) => { const m = src.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}')); return m ? new Function(m[0] + '; return ' + name + ';')() : null; };
const view = lift('lnurlpRegisterView');
const ent = (extra) => ({ hash: 'ab'.repeat(32), status: 'reserved', register: Object.assign({ stamp_id: '00'.repeat(8), code: 'USD', decimals: 2, multiplier: '15151.515', invoice_msat: '90757575', units: '599', at: 1766000000000, exp_s: 1766000600 }, extra || {}) });
t('b1 the view is in the source', !!view);
t('b2 a record with the payor\'s figure: handed over as text, beside the provider\'s own units — both there', (() => { const v = view(ent({ payer_units: '600' })); return v && v.payer_units === '600' && v.units === '599' && v.invoice_msat === '90757575' && v.multiplier === '15151.515' && v.code === 'USD'; })());
t('b3 a record without one (every request before 0.156.0, every other wallet): payer_units is null, the rest as before', (() => { const v = view(ent()); return v && v.payer_units === null && v.units === '599' && Object.keys(v).sort().join(',') === 'at,code,decimals,delivered_msat,expires_s,fee_kept_msat,hash,invoice_msat,multiplier,payer_units,status,units'; })());
t('b4 an entry with no Register record: no view', view({ hash: 'ab'.repeat(32), status: 'reserved' }) === null && view(null) === null);

// ── c. the three places in the adapter ──
const ansAt = src.indexOf("      if (cur) answer.payerUnitsAllowed = true;");
const curAt = src.indexOf("      if (cur) { const s = regQuote.make({ name, code: cur.code, milli: cur.milli, decimals: cur.decimals }); stamp = s.stamp; cur.entry.quote.expires = s.exp_s; answer.currencies = [cur.entry]; }");
const regIf = src.indexOf("    if (isRegister) {\n      const cur = lnurlpRegisterCurrency(rec);");
t('c1 the Register answer says payerUnitsAllowed — inside the Register branch, on the line after the rate is put in, and only where a rate is offered', regIf > 0 && curAt > regIf && ansAt > curAt && ansAt - curAt < 260 && (src.match(/payerUnitsAllowed/g) || []).length === 1);
const blk = src.match(/    if \(quote\) \{\n      entry\.register = \{ stamp_id: quote\.id,[^\n]*\n      \{ const _pu = registerQuote\.payerUnits\(parsed\.searchParams\.get\('payer_code'\), parsed\.searchParams\.get\('payer_units'\), quote\.code\); if \(_pu\) \{ entry\.register\.payer_units = _pu;[^\n]*\n      entry\.pr = hodl\.payment_request;\n      lnurlpPersist\(\);\n    \}/);
t('c2 the figure is kept only under a standing stamp: after the record is made, before the invoice is kept and the file is written', !!blk);
const line = blk ? blk[0].split('\n')[2].split('   // ')[0] : '';
t('c3 the line that keeps it reads the stamp\'s own currency and writes one field of the record — nothing of the amount, the invoice or LND', !!line && !/\bamt\s*=|hodl\.|value_msat|lndPost|lndGet|amount_msat\s*=|entry\.status|invoice_msat\s*=|\.units\s*=/.test(line) && (line.match(/entry\.register\.payer_units = _pu/g) || []).length === 1);
t('c4 the same stamp and amount asked again returns the first invoice before any of this — the first request\'s figure stands', src.indexOf("    if (cbD.same) {") > 0 && src.indexOf("    if (cbD.same) {") < src.indexOf("registerQuote.payerUnits("));
t('c5 the figure is read in one place only, and the plain callback (no stamp) never reaches it', (src.match(/registerQuote\.payerUnits\(/g) || []).length === 1 && (src.match(/payer_units/g) || []).length >= 4);
t('c6 the view hands it over on the two routes the shop\'s own Register reads (the open list, the note)', src.includes(".slice(0, 20).map(lnurlpRegisterView);") && src.includes("register: lnurlpRegisterView(hit),") && src.includes("payer_units: g.payer_units ? String(g.payer_units) : null };"));
t('c7 the record goes when its hash is used again (the figure lives inside it)', src.includes("delete entry.register; delete entry.pr;"));

console.log((failed ? 'FAIL' : 'PASS') + ' · register-payer (a1–a8, b1–b4, c1–c7) · ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
