// The Console's card "Unconfirmed on-chain" (console.js uncPane), run as written in the page's script.
// 0.153.0 (S78 Mon 2026-12-14, the operator: "for sweep rows, the 'since' column shows the try count, not a time"):
// a pending sweep's last column is a time — the time LND holds for the transaction that made the coin it sweeps —
// and its count of tries stands with its name. Report only: no button and no form.
//   node console-unconfirmed.test.js
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'console.js'), 'utf8');
const adapter = fs.readFileSync(path.join(__dirname, 'lij-adapter.js'), 'utf8');
let fails = 0; const check = (c, m, x) => { if (!c) { fails++; console.log('FAIL · ' + m + (x !== undefined ? ' — ' + String(x).slice(0, 500) : '')); } else console.log('  ok · ' + m); };
const m = src.match(/function uncPane\(u\)\{[\s\S]*?\n/);
check(!!m, 'uncPane is in the page script');
check((src.match(/setPane\('unc',uncPane\(u\)\);/g) || []).length === 1 && !/setPane\('unc',u\.error/.test(src), 'the draw calls it once, and the pane is written nowhere else');
const body = eval('`' + m[0].replace(/`/g, '\\`').replace(/\$\{/g, '\\${') + '`');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const idc = (full, n) => '<span class="mono cp" data-copy="' + esc(full) + '">' + esc(String(full).slice(0, n || 99)) + '</span>';
const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const ago = (ms) => ms ? 'AGO(' + ms + ')' : '—';
const { uncPane } = new Function('idc', 'ago', 'esc', 'fmt', body + '; return { uncPane };')(idc, ago, esc, fmt);
const rows = (h) => (h.match(/<tr>[\s\S]*?<\/tr>/g) || []).map((r) => (r.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/g) || []).map((c) => c.replace(/<[^>]+>/g, '')));

// nothing; an error
check(/nothing unconfirmed/.test(uncPane({})) && !/<table/.test(uncPane({})), 'nothing unconfirmed: said in words, no table');
check(/GetTransactions: no/.test(uncPane({ error: 'GetTransactions: no' })), 'a read error is shown as it is');
// a transaction and two sweeps
const T = 'ab'.repeat(32), S1 = 'cd'.repeat(32) + ':0', S2 = 'ef'.repeat(32) + ':1';
const h = uncPane({ txs: [{ txid: T, amount: -5000, fee: 212, label: '', time_ms: 1765000000000 }],
  sweeps: [{ outpoint: S1, amount: 60382, kind: 'COMMITMENT_TIME_LOCK', fee_rate: '3', tries: 4, since_ms: 1765000111000 }, { outpoint: S2, amount: 330, kind: 'COMMITMENT_ANCHOR', fee_rate: '1', tries: 1, since_ms: 0 }], published_for_others: 2 });
const r = rows(h);
check(JSON.stringify(r[0]) === JSON.stringify(['what', 'sats', 'fee', 'txid', 'since']), 'the columns are what / sats / fee / txid / since, as before', JSON.stringify(r[0]));
check(r.length === 4 && r[1][0] === 'outgoing' && r[1][4] === 'AGO(1765000000000)', 'a transaction\'s row is as before: its last column is its time', JSON.stringify(r[1]));
check(r[2][0] === 'sweep pending (COMMITMENT_TIME_LOCK) · 4 tries' && r[2][1] === '60,382' && r[2][2] === '3 sat/vB' && r[2][4] === 'AGO(1765000111000)', 'A SWEEP\'S ROW: the last column is a TIME (of the transaction that made the coin); the count of tries stands with its name', JSON.stringify(r[2]));
check(r[3][0] === 'sweep pending (COMMITMENT_ANCHOR) · 1 try' && r[3][4] === '—', 'a sweep whose coin\'s transaction LND\'s list does not hold: a dash, never the count of tries; "1 try"', JSON.stringify(r[3]));
check(!/>\s*\d+ tries<\/td><\/tr>/.test(h) && !/<td>4 tries<\/td>/.test(h), 'no row ends in a count of tries');
check(/2 more published for wallets or closes/.test(h), 'the line under the table is as before');
check(!/<button|<form|<input|fetch\(/.test(m[0]), 'report only: no button, no form, no request');
// the adapter's side: since_ms is LND's own time for the coin's transaction, 0 when its list has no such transaction
check(/const txTimeMs = \{\};/.test(adapter) && /for \(const t of tx\.transactions\) \{ const ms = Number\(t\.time_stamp\) \* 1000; if \(t\.tx_hash && ms > 0\) txTimeMs\[String\(t\.tx_hash\)\.toLowerCase\(\)\] = ms; \}/.test(adapter)
  && /tries: x\.broadcast_attempts \|\| 0, since_ms: txTimeMs\[String\(\(x\.outpoint \|\| \{\}\)\.txid_str \|\| ''\)\.toLowerCase\(\)\] \|\| 0 \}\)\);/.test(adapter),
  'the adapter hands each sweep `since_ms`: LND\'s time for the transaction its outpoint names (every transaction of the list, not only the unconfirmed), 0 when the list has none');
console.log(fails ? '\nconsole-unconfirmed: ' + fails + ' FAIL' : '\nPASS · console-unconfirmed');
process.exit(fails ? 1 : 0);
