// 0.153.0 (S78 Mon 2026-12-14 — the wallet repo's docs/design/balance-transfer/balance-transfer-r6.md, F2): RECOVER-CLOSE OF ONE
// CHANNEL. A move of a channel to another provider that stopped after its cooperative close was asked for: the wallet
// asks this box to force-close THAT channel (the wallet's side then arrives at its pinned m/84 address with no delay).
//   node recover-close-one.test.js
// recover-close's block is read from the source and run with stand-ins for LND (as wallet-limits.test.js does). The
// stand-in for LND's verifymessage answers the wallet's key only when the signature is over exactly the words it is
// asked to check — so the two forms' words are told apart as LND would.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const src = fs.readFileSync(path.join(__dirname, 'lij-adapter.js'), 'utf8');
let fails = 0;
const ok = (m) => console.log('  ok · ' + m);
const check = (cond, m, x) => { if (!cond) { fails++; console.log('FAIL · ' + m + (x !== undefined ? ' — ' + JSON.stringify(x).slice(0, 600) : '')); } else ok(m); };
const blockOf = (s) => { const start = s.indexOf('const RECOVER_CLOSE_DOMAIN'); const end = s.indexOf('\n}\n', s.indexOf('async function handleRecoverClose(')) + 3; return s.slice(start, end); };
const PK = '02' + 'aa'.repeat(32), OTHER = '03' + 'bb'.repeat(32), NONCE = 'cd'.repeat(32);
const CP1 = '11'.repeat(32) + ':0', CP2 = '22'.repeat(32) + ':1', CP3 = '33'.repeat(32) + ':0', CP4 = '44'.repeat(32) + ':0';
const sign = (words) => 'sig-over:' + words;   // the stand-in signature names the words it was made over
function load(block, o = {}) {
  const calls = { verify: [], closed: [], consumed: 0 }, answers = [];
  const channels = o.channels || [
    { remote_pubkey: PK, channel_point: CP1, capacity: '100000', remote_balance: '40000', chan_id: '989999999999999', pending_htlcs: [] },
    { remote_pubkey: PK, channel_point: CP2, capacity: '200000', remote_balance: '90000', chan_id: '989999999999998', pending_htlcs: [{ incoming: true }] },
    { remote_pubkey: OTHER, channel_point: CP3, capacity: '300000', remote_balance: '1', chan_id: '989999999999997', pending_htlcs: [] },
  ];
  const mk = new Function('walletCheckIpLimit', 'recoverCloseKeyLimit', 'readBody', 'errResponse', 'jsonResponse', 'lndRequest', 'lndGet', 'registryNonceStore', 'console', 'leaseForceClose',
    block + '\n; return { handleRecoverClose };');
  const api = mk({ hit: () => ({ ok: true }) }, { hit: () => ({ ok: true }) }, async (req) => req.body,
    (res, msg, code) => answers.push({ code: code || 400, body: { error: msg } }),
    (res, body, code) => answers.push({ code: code || 200, body }),
    async (m, p, b) => { const words = Buffer.from(b.msg, 'base64').toString('utf8'); calls.verify.push(words); return { pubkey: b.signature === sign(words) ? PK : OTHER }; },
    async (p) => p === '/v1/channels' ? { channels } : p === '/v1/channels/pending' ? { waiting_close_channels: [{ channel: { remote_node_pub: PK, channel_point: CP4 } }] } : {},
    { consume: () => { calls.consumed++; return { ok: true }; } },
    { log: () => {}, warn: () => {}, error: () => {} },
    async (txid, idx) => { calls.closed.push(txid + ':' + idx); return '{"closing_txid": "' + 'ee'.repeat(32) + '"}'; });
  const ask = async (body) => { await api.handleRecoverClose({ body }, {}, '1.2.3.4'); return answers[answers.length - 1]; };
  return { ask, calls };
}
const ALL = 'lij-recover-close-v1:' + NONCE, ONE = (cp) => 'lij-recover-close-one-v1:' + NONCE + ':' + cp;

(async () => {
  const block = blockOf(src);
  check(/const RECOVER_CLOSE_ONE_DOMAIN = 'lij-recover-close-one-v1:';/.test(block) && /one \? RECOVER_CLOSE_ONE_DOMAIN \+ nonce \+ ':' \+ one : RECOVER_CLOSE_DOMAIN \+ nonce/.test(block), 's1 the two forms sign different words; the channel point is inside what the one-channel form signs');
  // o1 — all channels, as before
  { const L = load(block, { channels: [{ remote_pubkey: PK, channel_point: CP1, capacity: '1', remote_balance: '1', pending_htlcs: [] }, { remote_pubkey: PK, channel_point: CP2, capacity: '1', remote_balance: '1', pending_htlcs: [] }, { remote_pubkey: OTHER, channel_point: CP3, pending_htlcs: [] }] });
    const a = await L.ask({ node_pubkey: PK, nonce: NONCE, signature: sign(ALL) });
    check(a.code === 200 && a.body.ok === true && a.body.one === undefined && a.body.closed.length === 2 && JSON.stringify(L.calls.closed) === JSON.stringify([CP1, CP2]), 'o1 without chan_point: every channel of the key is closed, as before; another key\'s channel is not', a.body); }
  // o2 — one channel
  { const L = load(block);
    const a = await L.ask({ node_pubkey: PK, nonce: NONCE, signature: sign(ONE(CP1)), chan_point: CP1 });
    check(a.code === 200 && a.body.ok === true && a.body.one === true && a.body.closed.length === 1 && a.body.closed[0].chan_point === CP1 && a.body.closed[0].wallet_side_sats === 40000 && a.body.closed[0].closing_txid === 'ee'.repeat(32) && JSON.stringify(L.calls.closed) === JSON.stringify([CP1]) && L.calls.consumed === 1,
      'o2 with chan_point: THAT channel alone is force-closed (the key\'s other channel has a payment in flight — it is not looked at and not touched); the answer says `one`', { body: a.body, closed: L.calls.closed });
    check(L.calls.verify.length === 1 && L.calls.verify[0] === ONE(CP1), 'o2 the signature is checked over the one-channel words, with the channel point in them'); }
  // o3 — a payment in flight on that channel
  { const L = load(block);
    const a = await L.ask({ node_pubkey: PK, nonce: NONCE, signature: sign(ONE(CP2)), chan_point: CP2 });
    check(a.code === 409 && a.body.reason === 'payments_in_flight' && a.body.one === true && a.body.in_flight.length === 1 && L.calls.closed.length === 0, 'o3 a payment in flight on the named channel: refused, nothing closed', a.body); }
  // o4 — the words of one form never pass for the other
  { const L = load(block);
    const a = await L.ask({ node_pubkey: PK, nonce: NONCE, signature: sign(ALL), chan_point: CP1 });
    const b = await L.ask({ node_pubkey: PK, nonce: NONCE, signature: sign(ONE(CP1)) });
    check(a.code === 401 && a.body.reason === 'bad_signature' && b.code === 401 && b.body.reason === 'bad_signature' && L.calls.closed.length === 0 && L.calls.consumed === 0, 'o4 a signature over the all-channels words does not close one channel, and one over the one-channel words does not close all: bad_signature, the nonce unspent, nothing closed', [a.body, b.body]); }
  // o5 — a signature over another channel's point
  { const L = load(block);
    const a = await L.ask({ node_pubkey: PK, nonce: NONCE, signature: sign(ONE(CP2)), chan_point: CP1 });
    check(a.code === 401 && L.calls.closed.length === 0, 'o5 a signature made for another channel does not close this one', a.body); }
  // o6 — not an open channel of the key
  { const L = load(block);
    const a = await L.ask({ node_pubkey: PK, nonce: NONCE, signature: sign(ONE(CP4)), chan_point: CP4 });
    const b = await L.ask({ node_pubkey: PK, nonce: NONCE, signature: sign(ONE(CP3)), chan_point: CP3 });
    check(a.code === 200 && a.body.ok === true && a.body.reason === 'not_open' && a.body.one === true && a.body.closed.length === 0 && a.body.pending.length === 1 && a.body.pending[0].state === 'waiting_close_channels'
      && b.body.reason === 'not_open' && b.body.pending.length === 0 && L.calls.closed.length === 0, 'o6 a channel point already closing: nothing closed, the answer says where it stands; ANOTHER KEY\'S channel named by this key: not_open, nothing closed', [a.body, b.body]); }
  // o7 — a channel point that is not one
  { const L = load(block);
    const a = await L.ask({ node_pubkey: PK, nonce: NONCE, signature: sign(ALL), chan_point: 'all' });
    check(a.code === 400 && L.calls.verify.length === 0 && L.calls.closed.length === 0, 'o7 a chan_point that is not <64 hex>:<index> is refused before anything is checked — it is never read as "no channel named"', a.body); }
  // o8 — an adapter before 0.153.0, asked for one channel
  { let old = null; try { old = execFileSync('git', ['show', 'v0.152.2:lij-adapter.js'], { cwd: __dirname, maxBuffer: 64 * 1024 * 1024 }).toString('utf8'); } catch (e) {}
    if (!old) console.log('  (o8 not run: the tag v0.152.2 is not in this checkout)');
    else { const L = load(blockOf(old));
      const a = await L.ask({ node_pubkey: PK, nonce: NONCE, signature: sign(ONE(CP1)), chan_point: CP1 });
      check(a.code === 401 && a.body.reason === 'bad_signature' && L.calls.closed.length === 0, 'o8 AN ADAPTER BEFORE 0.153.0 asked for one channel: it checks the all-channels words, the signature does not match, NOTHING is closed — asking for one can never close all', a.body); } }
  console.log(fails ? '\nrecover-close-one: ' + fails + ' FAIL' : '\nrecover-close-one: PASS');
  process.exit(fails ? 1 : 0);
})();
