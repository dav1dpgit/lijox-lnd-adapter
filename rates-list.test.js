// 0.147.2 — THE CURRENCIES A PROVIDER QUOTES, as written in lij-adapter.js. The list is lifted from the adapter's own
// source; the fetch (ratesFetchUpstream, unchanged) is lifted too and run against a stand-in price source, to see that
// every code asked for comes back in the map a wallet reads at GET /rates.
//   node rates-list.test.js
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'lij-adapter.js'), 'utf8');
let fails = 0;
const check = (c, m, extra) => { if (!c) { fails++; console.log('FAIL · ' + m + (extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 400) : '')); } else console.log('  ok · ' + m); };
const blk = src.match(/\/\/ ── the rates list \(0\.147\.2\)\n([\s\S]*?)\/\/ ── end of the rates list\n(const RATES_UPSTREAM = [\s\S]*?;\n)/);
check(!!blk, 'A0 the list and the address are in lij-adapter.js between their marks');
const mk = (env) => new Function('process', blk[1] + blk[2] + 'return { codes: RATES_CODES, url: RATES_UPSTREAM };')({ env: env || {} });
const { codes, url } = mk();
const list = codes.split(',');
const OLD = 'usd,eur,gbp,jpy,cad,aud,chf,cny,inr,brl,mxn,krw,sek,nok,dkk,pln,czk,zar,try,nzd,sgd,hkd'.split(',');
check(list.slice(0, 22).join(',') === OLD.join(','), 'A1 the 22 currencies quoted before are all still asked for, first and in their order (no wallet loses the currency it shows)');
check(list.includes('thb'), 'A2 THB is asked for');
check(list.length === 45 && new Set(list).size === 45, 'A3 45 codes, none twice', list.length);
check(list.every((c) => /^[a-z]{3}$/.test(c)), 'A4 every code is three small letters (the form the price source takes)');
check(list.slice(22).join(',') === 'aed,ars,bdt,bhd,bmd,clp,gel,huf,idr,ils,kwd,lkr,mmk,myr,ngn,php,pkr,rub,sar,thb,twd,uah,vnd', 'A5 the 23 added, by name', list.slice(22));
check(!['vef', 'xdr', 'xag', 'xau', 'btc', 'eth', 'sats', 'bits', 'ltc', 'bch', 'bnb', 'eos', 'xrp', 'xlm', 'link', 'dot', 'yfi', 'sol'].some((c) => list.includes(c)), 'A6 left out: the retired VEF, the three that are no country\'s money, the coins and the bitcoin units');
check(url === 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=' + codes && url.length < 400, 'A7 the address asked is the same source and route as before, with the list', url.length);
check(mk({ RATES_UPSTREAM: 'https://rates.example/own?x=usd' }).url === 'https://rates.example/own?x=usd', 'A8 a provider that sets RATES_UPSTREAM keeps its own address and list');
check((src.match(/vs_currencies=/g) || []).length === 1, 'A9 the list is written in one place');

// ── the fetch, as written, against a stand-in price source that answers what it was asked ──
const FETCH = (src.match(/function ratesFetchUpstream\(\) \{[\s\S]*?\n\}\n/) || [''])[0];
check(!!FETCH, 'B0 ratesFetchUpstream is in lij-adapter.js');
(async () => {
  const http = require('http');
  let asked = '';
  const srv = http.createServer((rq, rs) => { asked = rq.url; const q = new URL(rq.url, 'http://x').searchParams.get('vs_currencies') || ''; const b = {}; q.split(',').forEach((c, i) => { if (c) b[c] = 1000 + i; }); b.last_updated_at = 'not a number'; rs.setHeader('content-type', 'application/json'); rs.end(JSON.stringify({ bitcoin: b })); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  // the adapter asks over https; the stand-in is plain http on this machine — `require('https')` is handed http's request
  const run = new Function('require', 'RATES_UPSTREAM', 'let ratesCache = null; let ratesFetching = null;\n' + FETCH + '\nreturn ratesFetchUpstream().then(() => ratesCache);');
  const cache = await run((m) => (m === 'https' ? http : require(m)), 'http://127.0.0.1:' + port + '/api/v3/simple/price?ids=bitcoin&vs_currencies=' + codes);
  srv.close();
  check(asked === '/api/v3/simple/price?ids=bitcoin&vs_currencies=' + codes, 'B1 the price source is asked for the whole list in one request');
  const got = cache && cache.rates ? Object.keys(cache.rates) : [];
  check(got.length === 45 && list.every((c) => typeof cache.rates[c.toUpperCase()] === 'number'), 'B2 every code asked for is in the map a wallet reads, in capitals, as a number', got.length);
  check(cache.rates.THB === 1000 + list.indexOf('thb') && cache.rates.USD === 1000, 'B3 THB and USD carry the figures the source gave for them');
  check(!('LAST_UPDATED_AT' in cache.rates), 'B4 a field that is not a number is not taken for a rate');
  console.log(fails ? 'FAIL · rates-list · ' + fails + ' failed' : 'PASS · rates-list (A0–A9, B0–B4)');
  process.exit(fails ? 1 : 0);
})();
