// The Console's card "Held for a closed payee" (console.js offerHoldPane), run as written in the page's script.
// 0.152.0 (BOLT 12 Step 3 — the operator's words of 2026-12-09: "All of these items should be a part of a Console
// pane"): the provider's settings, what is held now, how the last holds ended, the offers helper's own numbers.
// Report only: no button and no form.   node console-offer-hold.test.js
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'console.js'), 'utf8');
let fails = 0; const check = (c, m, x) => { if (!c) { fails++; console.log('FAIL · ' + m + (x !== undefined ? ' — ' + String(x).slice(0, 400) : '')); } else console.log('  ok · ' + m); };
const m = src.match(/function offerHoldPane\(oh\)\{[\s\S]*?\n/); check(!!m, 'offerHoldPane is in the page script');
const body = eval('`' + m[0].replace(/`/g, '\\`').replace(/\$\{/g, '\\${') + '`');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const kv = (rows) => '<div class="kv">' + rows.map((r) => '<div>' + esc(r[0]) + '</div><div>' + (r[2] ? r[1] : esc(r[1])) + '</div>').join('') + '</div>';
const idc = (full, n) => '<span class="mono cp" data-copy="' + esc(full) + '">' + esc(String(full).slice(0, n || 99)) + '</span>';
const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const offerHoldPane = new Function('kv', 'idc', 'ago', 'esc', 'fmt', body + '; return offerHoldPane;')(kv, idc, () => '2 min ago', esc, fmt);
const W = '02' + '11'.repeat(32), H = 'ab'.repeat(32);
const base = { on: true, height: 930100, settings: { max_per_wallet: 5, max_blocks: 432, floor_blocks: 160, fee: 0 }, held: [], listed: [], recent: [],
  counts: { asked: 3, listed: 2, refused: 1, held: 2, let_go: 1, cancelled: 0, ran_out: 0, sent_back: 0, unused: 0 }, helper: { on: true, statics: 2, waiting: 1, holds: 1 } };

check(/no report/.test(offerHoldPane(null)), 'no report: the card says so');
let h = offerHoldPane(base);
check(/<div>holding<\/div><div><span class="ok">on<\/span><\/div>/.test(h), 'on is said');
check(/at most 5 for one sending wallet · held for at most 432 blocks \(about 3 days\) · sent back at 160 blocks left · no fee/.test(h), 'the provider\'s settings in one line, with "no fee"', h);
check(/<div>held now<\/div><div>0<\/div>/.test(h) && !/<table/.test(h), 'nothing held: the count 0, no table');
check(/asked 3 · listed 2 · held 2 · let go 1 · cancelled 0 · ran out 0 · sent back on arrival 0 · asks refused 1/.test(h), 'the counts since this start');
check(/async payments on<\/span> · static invoices held 2 · “a payment is waiting” kept for wallets here 1 · routes kept for “send it now” 1/.test(h), 'the offers helper\'s own numbers', h);
check(/OFFER_HOLD=1 in the \.env turns it on/.test(offerHoldPane(Object.assign({}, base, { on: false }))), 'off: how it is turned on');
check(/no numbers from the helper yet/.test(offerHoldPane(Object.assign({}, base, { helper: null }))) && /async payments off \(OFFERS_ASYNC=1 turns them on\)/.test(offerHoldPane(Object.assign({}, base, { helper: { on: false } }))), 'the helper silent, or with async payments off: said');
h = offerHoldPane(Object.assign({}, base, { listed: [{ hash: H, wallet: W }],
  held: [{ hash: H, wallet: W, amount_msat: 21000999, state: 'held', blocks: 432, held_at: 1000, blocks_used: 100, blocks_left_on_payment: 598, told: 'sent on 1 route(s)' }],
  recent: [{ hash: H, wallet: W, amount_msat: 5000000, state: 'ran_out', why: 'the payee\'s wallet did not open in 432 blocks', ended_at: 900 }, { hash: H, wallet: W, amount_msat: 1000, state: 'let_go', why: '', ended_at: 800 }] }));
check(/<div>held now<\/div><div>1 · 1 listed, the payment not here yet<\/div>/.test(h), 'held and listed are counted apart');
check(/<td class="n">21,000<\/td><td>2 min ago<\/td><td class="n">100<\/td><td class="n">432<\/td><td class="n">598<\/td><td>sent on 1 route\(s\)<\/td>/.test(h), 'a held payment: sats, since, blocks used of its blocks, blocks left on the payment, what the payee\'s side was told', h);
check(/ran out — sent back<\/td><td>the payee&#39;s wallet did not open in 432 blocks<\/td>/.test(h) && /let go to the payee<\/td><td><span class="dim">—<\/span><\/td>/.test(h), 'how the last holds ended, in words');
check((h.match(/data-copy="/g) || []).length === 6, 'every key and hash on the card copies whole on a tap');
check(!/<button|<form|<input|onclick/.test(h), 'report only: no button, no form');
console.log(fails ? fails + ' FAILED' : 'all passed');
process.exit(fails ? 1 : 0);
