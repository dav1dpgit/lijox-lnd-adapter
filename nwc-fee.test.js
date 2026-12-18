// 0.155.0 — THE NWC FEE CAP AT THE PROVIDER and the wallet's room, as written in lij-adapter.js: the whole fee of a
// route (LND's own total from this node onward + this node's own fee for the route's first channel), a named limit
// held against it in POST /v1/route/build, and what a wallet can send over a channel as this node's LND lists it.
// The functions and the handler's lines are lifted out of the source and run as they stand there.
//   node nwc-fee.test.js
'use strict';
const fs = require('fs'); const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'lij-adapter.js'), 'utf8');
let fails = 0, n = 0;
const check = (cond, m) => { n++; if (!cond) { fails++; console.log('FAIL · ' + m); } else console.log('ok · ' + m); };

async function main() {
  // ── the wallet's room ──
  const mr = src.match(/function walletSideRoomMsat\(c\) \{[\s\S]*?\n\}/);
  check(!!mr, 'r0 walletSideRoomMsat is defined');
  const room = new Function(mr[0] + '; return walletSideRoomMsat;')();
  check(room({ remote_balance: '50000', remote_constraints: { chan_reserve_sat: '600' }, commit_fee: '700', fee_per_kw: '2500', initiator: true }) === (50000n - 600n - 1000n) * 1000n, 'r1 a channel this node opened: the wallet\'s side less its reserve less 1,000 sats');
  check(room({ remote_balance: '50000', remote_chan_reserve_sat: '600', commit_fee: '700', fee_per_kw: '2500' }) === (50000n - 600n - 1000n) * 1000n, 'r2 the reserve from the older field; no initiator named reads as this node\'s channel');
  check(room({ remote_balance: '50000', remote_constraints: { chan_reserve_sat: '600' }, commit_fee: '700', fee_per_kw: '2500', initiator: false }) === (50000n - 600n - 2n * (700n + 430n) - 1000n) * 1000n, 'r3 a channel the wallet opened: the commitment\'s fee twice with one more HTLC comes off too');
  check(room({ remote_balance: '900' }) === 0n && room({}) === 0n, 'r4 never below zero');
  check(!/local_balance/.test(mr[0]), 'r5 it reads the wallet\'s side, never this node\'s');
  check(/room \+= walletSideRoomMsat\(c\);/.test(src) && /const data = await lndGet\('\/v1\/channels'\);   \/\/ every open channel, active or not/.test(src) && !/walletRoomMsat[\s\S]{0,700}c\.active/.test(src), 'r6 the room is summed over every open channel of the wallet, active or not');

  // ── the whole fee of a route ──
  const mf = src.match(/async function routeFeeSumMsat\(lndResp\) \{[\s\S]*?\n\}/);
  check(!!mf, 'f0 routeFeeSumMsat is defined');
  let looked = [];
  const mk = (policy) => new Function('lookupChannelPolicy', mf[0] + '; return routeFeeSumMsat;')(async (id) => { looked.push(id); if (policy === 'throw') throw new Error('x'); return policy; });
  const route = (o) => ({ routes: [Object.assign({ total_fees_msat: '2000', total_amt_msat: '1002000', hops: [{ chan_id: '111' }, { chan_id: '222' }] }, o || {})] });
  check(await mk(null)({ routes: [] }) === null && await mk(null)({}) === null && await mk(null)(null) === null && await mk(null)({ routes: [{ hops: [] }] }) === null, 'f1 an answer with no route → null');
  check(await mk(null)(Object.assign(route(), { lsp_first_hop_policy: { fee_base_msat: '1000', fee_proportional_millionths: 500 } })) === 2000 + 1000 + 501 && looked.length === 0, 'f2 LND\'s total + this node\'s own fee (base + parts-per-million of what the first channel forwards), from the policy already on the answer');
  looked = [];
  check(await mk({ fee_base_msat: '0', fee_proportional_millionths: 1000 })(route()) === 2000 + 1002 && looked[0] === '111', 'f3 no policy on the answer → the first channel\'s policy is looked up');
  check(await mk(null)(route()) === 2000 && await mk('throw')(route()) === 2000, 'f4 no policy to be had → LND\'s total alone (the wallet falls back the same way)');
  check(await mk(null)(Object.assign({ routes: [{ total_fees: '3', total_amt: '1003', hops: [{ chan_id: '1' }] }] }, { lsp_first_hop_policy: { fee_base_msat: '0', fee_proportional_millionths: 0 } })) === 3000, 'f5 an answer in sats only is read in millisats');
  check(await mk(null)(Object.assign(route({ total_fees_msat: '0', total_amt_msat: '21000' }), { lsp_first_hop_policy: { fee_base_msat: '0', fee_proportional_millionths: 0 } })) === 0, 'f6 a route with no fee at all is 0');

  // ── POST /v1/route/build: a named limit is held against the whole fee ──
  const a = src.indexOf('      // 0.155.0 (the NWC fee cap, the operator 2026-12-17): A NAMED LIMIT IS HELD AGAINST THE WHOLE FEE.');
  const b = src.indexOf('      // B-2: dialect-correct the answer', a);
  check(a > 0 && b > a, 'h0 the handler\'s block stands before the answer is rewritten and handed out');
  const blockSrc = src.slice(a, b);
  check(src.indexOf('lndResp.lsp_first_hop_policy = policy;') < a && src.indexOf('const lndResp = await routeBuildWithSynthesis(destination, amountSat, lndBody, routeHints);') < a, 'h1 it stands after LND\'s answer and after the first-hop policy is put on it');
  const run = async (feeLimitSat, lndResp) => {
    const out = { answered: null, logs: [] };
    const fn = new Function('feeLimitSat', 'lndResp', 'routeFeeSumMsat', 'jsonResponse', 'res', 'console', 'return (async () => {\n' + blockSrc + '\n return "on"; })();');
    const r = await fn(feeLimitSat, lndResp, mk(null), (res, data, status) => { out.answered = { data, status }; return 'answered'; }, {}, { log: (m) => out.logs.push(m) });
    out.went = r; return out;
  };
  const withPol = (o) => Object.assign(route(o), { lsp_first_hop_policy: { fee_base_msat: '1000', fee_proportional_millionths: 0 } });
  let o = await run(undefined, withPol());
  check(o.went === 'on' && o.answered === null && o.logs.length === 0, 'h2 A REQUEST THAT NAMES NO LIMIT passes the block untouched: nothing compared, nothing said');
  o = await run(3, withPol());
  check(o.went === 'on' && o.answered === null, 'h3 a named limit of 3 sats and a whole fee of exactly 3,000 msat: handed out');
  o = await run(3, withPol({ total_fees_msat: '2001' }));
  check(o.went === 'answered' && o.answered.status === 200 && JSON.stringify(o.answered.data) === JSON.stringify({ ok: false, error: 'fee_over_limit', routes: [], fee_msat: 3001, limit_msat: 3000 }), 'h4 one millisat above: status 200, fee_over_limit, no route, the two numbers');
  o = await run(2, withPol({ total_fees_msat: '2000' }));
  check(o.went === 'answered' && o.answered.data.error === 'fee_over_limit', 'h5 LND\'s part inside the limit and this node\'s own fee taking the sum above it: refused');
  o = await run(3, { routes: [] });
  check(o.went === 'on' && o.answered === null, 'h6 an answer with no route is left to the lines after it (no_route)');
  o = await run(0, withPol({ total_fees_msat: '999999' }));
  check(o.went === 'on', 'h7 a limit of 0 or a limit that is not a whole number is no limit, as LND\'s own line reads it');
  check((await run('3', withPol({ total_fees_msat: '999999' }))).went === 'on' && /if \(Number\.isInteger\(feeLimitSat\) && feeLimitSat > 0\) \{\n      lndBody\.fee_limit = \{ fixed: String\(feeLimitSat\) \};/.test(src), 'h8 the same rule as the line that hands the limit to LND');
  check(!/status(Code)?\s*[:=]\s*4\d\d/.test(blockSrc) && /\}, 200\);/.test(blockSrc), 'h9 the refusal is never a 4xx (the engine counts any status but 200 as a lost try)');

  // ── what nwc-instant.js is handed: reads and the wake, nothing that pays ──
  const c0 = src.indexOf('const nwcInstant = createNwcInstant({'), c1 = src.indexOf('const nwc = createNwc({', c0);
  const wiring = src.slice(c0, c1);
  check(c0 > 0 && c1 > c0, 'w0 the module is made before nwc.js\'s and handed to it');
  check(/instant: nwcInstant,/.test(src.slice(c1, c1 + 200)), 'w1 nwc.js is handed the module');
  for (const bad of ['lndPost(', 'sendpayment', 'sendPayment', '/v1/channels/transactions', '/v2/router', 'openchannel', 'closechannel', 'signmessage', '/v1/transactions', 'sendcoins', 'settle', 'lndDelete(']) check(!wiring.includes(bad), 'w2 what it is handed names no ' + bad);
  check(/decode: \(bolt11\) => lndGet\('\/v1\/payreq\/' \+ encodeURIComponent\(bolt11\)\),/.test(wiring) && /push: \(wallet, extra, ttlS\) => wakePush\(wallet, undefined, 'nwc_zap', extra, ttlS\),/.test(wiring) && /return routeFeeSumMsat\(await routeBuildWithSynthesis\(payee, amount_sat, lndBody, route_hints\)\);/.test(wiring), 'w3 the invoice decode, the wake of kind nwc_zap, the route build\'s own question');
  const regs = src.match(/lijoxRpc\.register\('lijox\.nwc_instant_[a-z]+'[^\n]*/g) || [];
  check(regs.length === 4 && regs.every((l) => !/money/.test(l)) && ['key', 'set', 'list', 'done'].every((k) => regs.some((l) => l.includes("'lijox.nwc_instant_" + k + "'"))), 'w4 the four requests are registered, none with money (none goes through once())');
  check(!/\['lijox\.nwc_instant/.test(src) && !/nwc_instant[^\n]*webForm\.call/.test(src) && !/'\/v1\/nwc\/instant/.test(src) && !/MOVED_WEB[^\n]*nwc_instant/.test(src), 'w5 none of the four has a web form: no row in the table of web routes, no web route, no moved-forms entry');
  check(/nwc_instant: nwcInstant\.summary\(\),/.test(src) && src.split('nwcInstant.summary()').length === 2, 'w6 the counts are read in ONE place — the Console\'s data');
  const h0 = src.indexOf("nwc:             Object.assign({}, nwc.capability, nwc.summary()),");
  check(h0 > 0 && !/nwcInstant/.test(src.slice(h0 - 4000, h0 + 400)), 'w7 /health carries nwc.capability and nwc.summary() as before — nothing of the new counts');
  check(/try \{ nwcInstant\.stop\(\); \} catch \(_\) \{\}/.test(src), 'w8 the keys are set to zero at the adapter\'s stop');

  console.log((fails ? 'nwc-fee: FAIL' : 'nwc-fee: PASS') + ' · ' + n + ' checks' + (fails ? ', ' + fails + ' failed' : ''));
  process.exit(fails ? 1 : 0);
}
main().catch((e) => { console.error('FAIL harness: ' + (e && e.stack || e)); process.exit(1); });
