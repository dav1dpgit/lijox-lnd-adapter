// onion-peers.test.js — 0.149.0: which nodes a wallet is told its provider is connected to, and the bounded connect.
//   node onion-peers.test.js
const { createOnionPeers, takesOnion } = require('./onion-peers.js');
let pass = 0, fail = 0; const t = (n, ok, extra) => { (ok ? pass++ : fail++); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra && !ok ? ' — ' + extra : '')); };
const node = (c) => '02' + c.repeat(32);
const SELF = node('aa'), WALLET = node('b1'), WALLET2 = node('b2'), STRANGER = node('b9');
const BIG = node('c1'), SMALL = node('c2'), NOONION = node('c3'), NOCHAN = node('c4'), FAR = node('d1'), FAR2 = node('d2'), HIDDEN = node('d3'), TORONLY = node('d4'), DEAD = node('d5');
const ON = { 39: { name: 'onion-messages', is_known: true } }, ON38 = { 38: { is_required: true } }, OFF = { 9: {}, 14: {} };

function make(over) {
  const w = Object.assign({
    t: 1000000, lines: [], dialed: [], info: { features: ON },
    peers: [
      { pub_key: WALLET, features: ON }, { pub_key: WALLET2, features: ON },          // wallets: private channels only
      { pub_key: SMALL, features: ON38 }, { pub_key: BIG, features: ON }, { pub_key: NOONION, features: OFF },
      { pub_key: NOCHAN, features: ON },                                              // a public node that connected on its own; no channel
    ],
    channels: [
      { remote_pubkey: WALLET, private: true, capacity: '500000' }, { remote_pubkey: WALLET2, private: true, capacity: '900000' },
      { remote_pubkey: SMALL, private: false, capacity: '1000000' }, { remote_pubkey: BIG, private: false, capacity: '5000000' }, { remote_pubkey: BIG, private: false, capacity: '4000000' },
      { remote_pubkey: NOONION, private: false, capacity: '9000000' },
    ],
    graph: { [FAR]: ['203.0.113.7:9735'], [FAR2]: ['abcdefghijklmnop.onion:9735', '198.51.100.2:9735', '198.51.100.3:9735', '198.51.100.4:9735'], [NOCHAN]: ['192.0.2.9:9735'],
      [TORONLY]: ['abcdefghijklmnop.onion:9735'], [DEAD]: ['192.0.2.66:9735'], [BIG]: ['192.0.2.1:9735'] },
    answers: { [FAR]: ON, [FAR2]: OFF },   // the features a node shows once connected; none = the dial fails
  }, over || {});
  const op = createOnionPeers(Object.assign({
    self: () => SELF, now: () => w.t, log: (l) => w.lines.push(l),
    getInfo: async () => w.info, listPeers: async () => w.peers, listChannels: async () => w.channels,
    nodeAddresses: async (pk) => (pk in w.graph ? w.graph[pk] : null),
    connect: async (pk, host) => { w.dialed.push(pk.slice(0, 6) + '@' + host); if (!(pk in w.answers)) throw new Error('dial tcp: i/o timeout'); w.peers = w.peers.concat([{ pub_key: pk, features: w.answers[pk] }]); return true; },
  }, w.opts || {}));
  return Object.assign(w, { op });
}

(async () => {
  t('the feature is read by its bit, 38 or 39', takesOnion(ON) && takesOnion(ON38) && !takesOnion(OFF) && !takesOnion(null) && !takesOnion('39'));

  // ── lijox.onion_peers ──
  let w = make();
  let r = await w.op.peers(WALLET);
  t('the answer says this node passes onion messages', r.status === 200 && r.body.ok === true && r.body.takes === true);
  t('listed: the public channel nodes that take onion messages, the larger first', JSON.stringify(r.body.peers) === JSON.stringify([{ node: BIG, channel: true }, { node: SMALL, channel: true }]), JSON.stringify(r.body.peers));
  t('NO WALLET IS EVER LISTED — not the caller, not another wallet of this provider', !r.body.peers.some((p) => p.node === WALLET || p.node === WALLET2));
  t('a node that does not take onion messages is not listed, whatever its channel', !r.body.peers.some((p) => p.node === NOONION));
  t('a connected node with no public channel here is not listed until a wallet asks for it by key', !r.body.peers.some((p) => p.node === NOCHAN));
  w = make({ info: { features: OFF } });
  r = await w.op.peers(WALLET);
  t('an LND that does not pass onion messages says so (takes false); the list is still given', r.status === 200 && r.body.takes === false && r.body.peers.length === 2);
  w = make(); w.op = createOnionPeers({ self: () => SELF, getInfo: async () => { throw new Error('ECONNREFUSED'); }, listPeers: async () => [], listChannels: async () => [], nodeAddresses: async () => null, connect: async () => true });
  r = await w.op.peers(WALLET);
  t('LND not answering is said as that (502), not as an empty list', r.status === 502 && r.body.ok === false);

  // ── lijox.onion_connect: who may ask, and for what ──
  w = make();
  r = await w.op.connect(STRANGER, { node: FAR });
  t('a caller with no channel here is refused (403) and nothing is dialed', r.status === 403 && w.dialed.length === 0);
  for (const bad of [{}, { node: 'zz' }, { node: FAR.slice(2) }, { node: FAR, host: '1.2.3.4:9735' }, { node: SELF }, { node: WALLET }, null, [FAR]]) {
    r = await w.op.connect(WALLET, bad);
    if (r.status !== 400) { t('a bad request is refused (400): ' + JSON.stringify(bad), false, JSON.stringify(r)); }
  }
  t('a bad request is refused (400) — no key, a wrong key, a host of the caller\'s choosing, this node, the caller itself; nothing is dialed', w.dialed.length === 0);
  r = await w.op.connect(WALLET, { node: HIDDEN });
  t('a node that is not in the public graph is refused (404) and nothing is dialed', r.status === 404 && w.dialed.length === 0);
  r = await w.op.connect(WALLET, { node: WALLET2 });
  t('…so a wallet cannot learn whether another wallet is connected: the answer is the same 404', r.status === 404 && !('connected' in r.body));
  r = await w.op.connect(WALLET, { node: TORONLY });
  t('a node that announces only an onion address is refused (404); nothing is dialed', r.status === 404 && w.dialed.length === 0);

  // ── the connect itself ──
  w = make();
  r = await w.op.connect(WALLET, { node: FAR });
  t('a public node is dialed at its announced address and the answer says it takes onion messages', r.status === 200 && r.body.ok && r.body.connected && r.body.already === false && r.body.takes === true && w.dialed.join() === FAR.slice(0, 6) + '@203.0.113.7:9735', JSON.stringify(r) + w.dialed.join());
  t('the journal names 12 characters of each key, no more', w.lines.length === 1 && w.lines[0].includes(WALLET.slice(0, 12)) && !w.lines[0].includes(WALLET.slice(0, 13)) && w.lines[0].includes(FAR.slice(0, 12)) && !w.lines[0].includes(FAR.slice(0, 13)), w.lines[0]);
  r = await w.op.peers(WALLET);
  t('…and it is listed from then on, after the channel nodes, with channel false', JSON.stringify(r.body.peers) === JSON.stringify([{ node: BIG, channel: true }, { node: SMALL, channel: true }, { node: FAR, channel: false }]), JSON.stringify(r.body.peers));
  r = await w.op.connect(WALLET, { node: FAR });
  t('asked again: already connected, nothing is dialed a second time', r.status === 200 && r.body.already === true && w.dialed.length === 1);
  r = await w.op.connect(WALLET, { node: NOCHAN });
  t('a public node that was connected already is answered "already" and is listed from then on', r.status === 200 && r.body.already === true && w.dialed.length === 1 && (await w.op.peers(WALLET)).body.peers.some((p) => p.node === NOCHAN && p.channel === false));
  r = await w.op.connect(WALLET, { node: FAR2 });
  t('the onion address is skipped; a node that does not take onion messages is connected and said to be so', r.status === 200 && r.body.takes === false && w.dialed[1] === FAR2.slice(0, 6) + '@198.51.100.2:9735' && w.dialed.length === 2, w.dialed.join());
  t('…and it is not listed', !(await w.op.peers(WALLET)).body.peers.some((p) => p.node === FAR2));
  r = await w.op.connect(WALLET, { node: DEAD });
  t('a node that does not answer: 502, said in the journal, not listed', r.status === 502 && r.body.connected === false && w.lines[w.lines.length - 1].includes('not made') && !(await w.op.peers(WALLET)).body.peers.some((p) => p.node === DEAD));
  w = make({ graph: { [FAR]: ['192.0.2.50:9735', '203.0.113.7:9735', '203.0.113.8:9735'] } });
  w.op = createOnionPeers({ self: () => SELF, now: () => w.t, log: (l) => w.lines.push(l), getInfo: async () => w.info, listPeers: async () => w.peers, listChannels: async () => w.channels,
    nodeAddresses: async (pk) => (pk in w.graph ? w.graph[pk] : null),
    connect: async (pk, host) => { w.dialed.push(host); if (host.startsWith('192.0.2.50')) throw new Error('connection refused'); w.peers = w.peers.concat([{ pub_key: pk, features: ON }]); return true; } });
  r = await w.op.connect(WALLET, { node: FAR });
  t('two addresses are tried at most: the second is dialed when the first fails, a third never', r.status === 200 && w.dialed.join() === '192.0.2.50:9735,203.0.113.7:9735');

  // ── the bounds ──
  const many = {}; const answers = {};
  for (let i = 0; i < 60; i++) { const n = '03' + i.toString(16).padStart(2, '0').repeat(32); many[n] = ['198.51.100.' + i + ':9735']; answers[n] = ON; }
  const keys = Object.keys(many);
  w = make({ graph: many, answers });
  let ok = 0, last = null;
  for (let i = 0; i < 8; i++) { last = await w.op.connect(WALLET, { node: keys[i] }); if (last.status === 200) ok++; }
  t('one wallet: 6 connections in ten minutes, the 7th is refused (429) and not dialed', ok === 6 && last.status === 429 && w.dialed.length === 6);
  r = await w.op.connect(WALLET2, { node: keys[10] });
  t('another wallet is not held back by the first one\'s count', r.status === 200);
  w.t += 600001;
  r = await w.op.connect(WALLET, { node: keys[11] });
  t('after ten minutes the wallet may ask again', r.status === 200);
  // the whole box: 30 in ten minutes, over many wallets
  const wallets = []; for (let i = 0; i < 8; i++) wallets.push('02' + ('e' + i).repeat(32));
  w = make({ graph: many, answers });
  w.channels = w.channels.concat(wallets.map((x) => ({ remote_pubkey: x, private: true, capacity: '100000' })));
  ok = 0; let refusedAt = -1;
  for (let i = 0; i < 34; i++) { const rr = await w.op.connect(wallets[i % 8], { node: keys[i] }); if (rr.status === 200) ok++; else if (refusedAt < 0) refusedAt = i; }
  t('the ceiling on connections made for wallets and open at once (24) is reached first: the 25th is refused', ok === 24 && refusedAt === 24, ok + ' ' + refusedAt);
  w = make({ graph: many, answers, opts: { mostOpen: 100 } });
  w.channels = w.channels.concat(wallets.map((x) => ({ remote_pubkey: x, private: true, capacity: '100000' })));
  ok = 0; refusedAt = -1;
  for (let i = 0; i < 34; i++) { const rr = await w.op.connect(wallets[i % 8], { node: keys[i] }); if (rr.status === 200) ok++; else if (refusedAt < 0) refusedAt = i; }
  t('…and with that ceiling out of the way, the box makes 30 in ten minutes and refuses the 31st', ok === 30 && refusedAt === 30, ok + ' ' + refusedAt);
  // a connection the other side ended no longer counts against the ceiling
  w = make({ graph: many, answers, opts: { mostOpen: 2, perWallet: 50 } });
  await w.op.connect(WALLET, { node: keys[0] }); await w.op.connect(WALLET, { node: keys[1] });
  r = await w.op.connect(WALLET, { node: keys[2] });
  const full = r.status === 429;
  w.peers = w.peers.filter((p) => p.pub_key !== keys[0]);
  r = await w.op.connect(WALLET, { node: keys[2] });
  t('the ceiling counts the connections still open: when one has ended, the next is made', full && r.status === 200);
  t('the adapter never asks LND to disconnect anyone (its key has no such right, and none is asked for)', !/disconnect|'DELETE'|lndDelete/i.test(require('fs').readFileSync(require('path').join(__dirname, 'onion-peers.js'), 'utf8').replace(/\/\/.*$/gm, '')));
  const st = w.op.status();
  t('the numbers for the health view', st.connects_asked === 4 && st.connected === 3 && st.refused === 1 && st.made === 3, JSON.stringify(st));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
