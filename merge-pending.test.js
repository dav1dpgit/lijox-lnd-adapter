// merge-pending.test.js (0.160.0) — LND's pending channels with a wallet, COUNTED BY KIND (lij-adapter.js
// mergePendingWithPeer). The function's own text is lifted out of lij-adapter.js and run against LND's own answer
// shape — the field names are those of `lncli pendingchannels` / GET /v1/channels/pending. Every id here is made up.
'use strict';
const fs = require('fs'); const path = require('path'); const vm = require('vm');
let n = 0, bad = 0;
const check = (c, m, x) => { n++; if (c) console.log('  ok · ' + m); else { bad++; console.log('  FAIL · ' + m + (x !== undefined ? ' — ' + JSON.stringify(x) : '')); } };
const src = fs.readFileSync(path.join(__dirname, 'lij-adapter.js'), 'utf8');
const a = src.indexOf('async function mergePendingWithPeer(pubkey) {'), z = src.indexOf('\n}\n', a);
check(a > 0 && z > a && src.split('async function mergePendingWithPeer(').length === 2, 'p1 the function is in the adapter once');
const text = src.slice(a, z + 3);
const W = '02' + 'cd'.repeat(32), X = '03' + 'ef'.repeat(32);
const chan = (pub, o = {}) => ({ channel: Object.assign({ remote_node_pub: pub, channel_point: 'aa'.repeat(32) + ':1', capacity: '40000', local_balance: '0', remote_balance: '39600', commitment_type: 'STATIC_REMOTE_KEY', private: true }, o) });
const run = async (answer) => { const ctx = { lndGet: async (p) => { ctx.asked = p; if (answer === 'throw') throw new Error('LND down'); return answer; }, asked: null }; vm.createContext(ctx); vm.runInContext(text + '\nthis.f = mergePendingWithPeer;', ctx); const out = await ctx.f(W); return { out: JSON.parse(JSON.stringify(out)), asked: ctx.asked }; };
const empty = () => ({ total_limbo_balance: '0', pending_open_channels: [], pending_closing_channels: [], pending_force_closing_channels: [], waiting_close_channels: [] });
(async () => {
  let r = await run(empty());
  check(r.asked === '/v1/channels/pending' && JSON.stringify(r.out) === JSON.stringify({ opening_by_provider: 0, opening_by_wallet: 0, closing: 0 }), 'p2 nothing pending: three zeros, read from LND\'s pending list', r);
  // the field case: ONE opening, started by the wallet (LND: INITIATOR_REMOTE), never confirmed
  let v = empty(); v.pending_open_channels = [Object.assign(chan(W, { initiator: 'INITIATOR_REMOTE' }), { commit_fee: '381', funding_expiry_blocks: 115, confirmations_until_active: 1, confirmation_height: 0 })];
  r = await run(v);
  check(JSON.stringify(r.out) === JSON.stringify({ opening_by_provider: 0, opening_by_wallet: 1, closing: 0 }), 'p3 THE FIELD CASE — an opening the wallet started (INITIATOR_REMOTE), unconfirmed: counted as the wallet\'s, not as this box\'s', r.out);
  v = empty(); v.pending_open_channels = [chan(W, { initiator: 'INITIATOR_LOCAL' })];
  check(JSON.stringify((await run(v)).out) === JSON.stringify({ opening_by_provider: 1, opening_by_wallet: 0, closing: 0 }), 'p4 an opening this box started (INITIATOR_LOCAL): this box\'s');
  v = empty(); v.pending_open_channels = [chan(W, {}), chan(W, { initiator: 'INITIATOR_UNKNOWN' }), chan(W, { initiator: 'INITIATOR_BOTH' }), chan(W, { initiator: 'INITIATOR_REMOTE' })];
  check(JSON.stringify((await run(v)).out) === JSON.stringify({ opening_by_provider: 3, opening_by_wallet: 1, closing: 0 }), 'p5 an opening LND lists without saying the other side started it (no field, UNKNOWN, BOTH) counts as this box\'s');
  v = empty(); v.pending_open_channels = [chan(X, { initiator: 'INITIATOR_LOCAL' }), chan(X, { initiator: 'INITIATOR_REMOTE' })]; v.waiting_close_channels = [chan(X)]; v.pending_force_closing_channels = [chan(X)];
  check(JSON.stringify((await run(v)).out) === JSON.stringify({ opening_by_provider: 0, opening_by_wallet: 0, closing: 0 }), 'p6 another wallet\'s pending channels are not counted');
  v = empty(); v.waiting_close_channels = [chan(W), chan(X)]; v.pending_force_closing_channels = [chan(W), chan(W)]; v.pending_closing_channels = [chan(W)];
  check(JSON.stringify((await run(v)).out) === JSON.stringify({ opening_by_provider: 0, opening_by_wallet: 0, closing: 4 }), 'p7 closing = waiting to close + closing by force + the old kind, this wallet\'s only');
  v = empty(); v.pending_open_channels = [chan(W.toUpperCase().replace('CD', 'cd'), { initiator: 'INITIATOR_REMOTE' })];
  check((await run(v)).out.opening_by_wallet === 1, 'p8 the wallet\'s key is compared without regard to case');
  for (const [name, ans] of [['an error answer from LND', { message: 'permission denied' }], ['no answer', null], ['a text', 'nope'], ['a broken call', 'throw']]) {
    let threw = false; try { await run(ans); } catch (e) { threw = true; }
    check(threw, 'p9 ' + name + ': it throws — a list that cannot be read is never read as "nothing pending"');
  }
  // how the module uses it: only this box's opening keeps a merge waiting
  const m = fs.readFileSync(path.join(__dirname, 'merge.js'), 'utf8');
  check(/else if \(!pend\) refusal = 'this provider cannot read its pending channels right now';\n\s+else if \(pend\.opening_by_provider > 0\) refusal = 'this provider is opening a channel to this wallet';/.test(m) && !/pend\.opening_by_wallet > 0|pend\.closing > 0/.test(m), 'p10 merge.js: a list that cannot be read, or a channel this box is opening, keeps a merge waiting — the wallet\'s own opening and the closing count decide nothing');
  check(src.includes("pendingWithPeer: (pk) => mergePendingWithPeer(pk),"), 'p11 the adapter hands the module this count');
  console.log((bad ? 'FAIL' : 'PASS') + ' · merge-pending.test.js · ' + n + ' checks' + (bad ? ', ' + bad + ' FAILED' : ''));
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error('merge-pending.test.js crashed: ' + (e && e.stack || e)); process.exit(1); });
