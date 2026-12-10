// onion-peers.js — 0.149.0 (S76 Tue 2026-12-08, BOLT 12 Step 1, the provider's part — the wallet repo's
// docs/design/bolt12/step1-r2.md section 9; the operator's words that day: "1a and 1b together" and "Go.").
//
// WHY. A wallet pays a BOLT 12 offer by first asking it for an invoice. The request and the answer are onion
// messages, and a wallet has one connection: its provider. LND passes an onion message on only to a node it is
// CONNECTED to, and takes one only from a node it has a CHANNEL with (read in Stage 0). So a wallet must know which
// nodes its provider is connected to, and must be able to ask it to connect to an offer's first node.
//
// TWO METHODS, served only inside the Lightning connection (no web route):
//   lijox.onion_peers            → { ok, takes, peers: [{ node, channel }] }
//       takes  — this node itself passes onion messages (LND says so in its own feature list, bit 38/39)
//       peers  — the connected PUBLIC nodes that take onion messages; channel: this node has a channel with it.
//                A wallet of this provider is NEVER listed: only a node with a public channel here, or a node a
//                wallet asked for by key and that is in LND's public graph.
//   lijox.onion_connect {node}   → { ok, connected, already, takes }
//       this node connects to that node, once, at an address from LND's own public graph. Bounded: only for a
//       caller with a channel here; a few per caller and per box in ten minutes; a ceiling on the connections made
//       this way that are open at once. NO MONEY MOVES and no channel is opened.
//
// THE CONNECTIONS MADE ARE NOT CLOSED BY THE ADAPTER: its LND key carries no right to disconnect a peer
// (bake-permissions.json has ConnectPeer and no DisconnectPeer) and no new right is asked for. A connection made
// this way ends when the other node or LND ends it; the ceiling counts those still open.
//
// Everything LND is asked comes in through `o` (lij-adapter.js hands it the REST calls), so the rules are tested with
// no LND (onion-peers.test.js).

'use strict';

const NODE_RE = /^0[23][0-9a-f]{64}$/;
const ONION_BITS = ['38', '39'];   // BOLT 9 option_onion_messages

const takesOnion = (features) => !!features && typeof features === 'object' && ONION_BITS.some((b) => Object.prototype.hasOwnProperty.call(features, b));
const short = (pk) => String(pk || '').slice(0, 12);

function createOnionPeers(o) {
  const now = o.now || (() => Date.now());
  const log = o.log || (() => {});
  const PER_WALLET = Number(o.perWallet) > 0 ? Number(o.perWallet) : 6;        // connects one caller may ask for…
  const PER_BOX = Number(o.perBox) > 0 ? Number(o.perBox) : 30;                // …and all callers together…
  const WINDOW_MS = Number(o.windowMs) > 0 ? Number(o.windowMs) : 600000;      // …in ten minutes
  const MOST_OPEN = Number(o.mostOpen) > 0 ? Number(o.mostOpen) : 24;          // connections made this way, open at once
  const KNOWN_MS = Number(o.knownMs) > 0 ? Number(o.knownMs) : 6 * 3600 * 1000; // how long a node asked for by key stays listable
  const LIST_MOST = 40;

  const asked = [];             // { at, caller } — the connects asked for, for the two limits
  const known = new Map();      // node → { at, made } — a public node a wallet asked for by key; made: this adapter connected to it
  const counts = { peers_asked: 0, connects_asked: 0, connected: 0, already: 0, refused: 0, failed: 0 };

  const prune = () => {
    const t = now();
    while (asked.length && t - asked[0].at > WINDOW_MS) asked.shift();
    for (const [k, v] of known) if (t - v.at > KNOWN_MS) known.delete(k);
  };

  async function takes() {
    const info = await o.getInfo();
    return takesOnion(info && info.features);
  }

  // The connected public nodes that take onion messages. Never the caller, never this node, never a wallet.
  async function listFor(caller) {
    const [peers, channels] = await Promise.all([o.listPeers(), o.listChannels()]);
    const self = String(o.self() || '').toLowerCase();
    const pub = new Map();   // node → public capacity with us (sats)
    const any = new Set();   // node → has any channel with us
    for (const c of channels || []) {
      const n = String(c.remote_pubkey || '').toLowerCase();
      if (!NODE_RE.test(n)) continue;
      any.add(n);
      if (c.private !== true) pub.set(n, (pub.get(n) || 0) + (Number(c.capacity) || 0));
    }
    prune();
    const out = [];
    for (const p of peers || []) {
      const n = String(p.pub_key || '').toLowerCase();
      if (!NODE_RE.test(n) || n === self || n === String(caller || '').toLowerCase()) continue;
      if (!takesOnion(p.features)) continue;
      if (!pub.has(n) && !known.has(n)) continue;          // not known to be a public node: not listed (it may be a wallet)
      out.push({ node: n, channel: any.has(n), cap: pub.get(n) || 0 });
    }
    out.sort((a, b) => (Number(b.channel) - Number(a.channel)) || (b.cap - a.cap) || (a.node < b.node ? -1 : 1));
    return out.slice(0, LIST_MOST).map((e) => ({ node: e.node, channel: e.channel }));
  }

  async function peers(caller) {
    counts.peers_asked++;
    try {
      const [t, list] = await Promise.all([takes(), listFor(caller)]);
      return { status: 200, body: { ok: true, takes: t, peers: list } };
    } catch (e) {
      return { status: 502, body: { ok: false, error: 'LND did not answer: ' + String(e && e.message || e).slice(0, 160) } };
    }
  }

  async function connect(caller, params) {
    counts.connects_asked++;
    const refuse = (status, error) => { counts.refused++; return { status, body: { ok: false, error } }; };
    caller = String(caller || '').toLowerCase();
    const p = (params && typeof params === 'object' && !Array.isArray(params)) ? params : {};
    if (Object.keys(p).some((k) => k !== 'node')) return refuse(400, 'bad request');
    const node = String(p.node || '').toLowerCase();
    if (!NODE_RE.test(node)) return refuse(400, 'node must be a node key (66 hex characters)');
    const self = String(o.self() || '').toLowerCase();
    if (node === self || node === caller) return refuse(400, 'that node needs no connection');
    let channels, peersNow;
    try { [channels, peersNow] = await Promise.all([o.listChannels(), o.listPeers()]); }
    catch (e) { counts.failed++; return { status: 502, body: { ok: false, error: 'LND did not answer' } }; }
    if (!(channels || []).some((c) => String(c.remote_pubkey || '').toLowerCase() === caller)) return refuse(403, 'only for a wallet with a channel here');
    prune();
    if (asked.filter((a) => a.caller === caller).length >= PER_WALLET) return refuse(429, 'too many connections asked for in ten minutes');
    if (asked.length >= PER_BOX) return refuse(429, 'this provider has made too many connections for wallets in ten minutes');
    asked.push({ at: now(), caller });

    const found = (list) => (list || []).find((x) => String(x.pub_key || '').toLowerCase() === node);
    // the node must be in LND's public graph: a wallet cannot make this box name, or dial, a node nobody announced
    let addrs;
    try { addrs = await o.nodeAddresses(node); }
    catch (e) { counts.failed++; return { status: 502, body: { ok: false, error: 'LND did not answer' } }; }
    if (addrs === null || addrs === undefined) return refuse(404, 'that node is not in this provider\'s public graph');

    const was = found(peersNow);
    if (was) {
      counts.already++;
      const k = known.get(node);
      known.set(node, { at: now(), made: !!(k && k.made) });
      return { status: 200, body: { ok: true, connected: true, already: true, takes: takesOnion(was.features) } };
    }
    const open = Array.from(known.entries()).filter(([k, v]) => v.made && (peersNow || []).some((x) => String(x.pub_key || '').toLowerCase() === k)).length;
    if (open >= MOST_OPEN) return refuse(429, 'this provider holds as many connections made for wallets as it allows');
    const hosts = (addrs || []).map((a) => String(a || '')).filter((a) => a && !/\.onion(:\d+)?$/i.test(a)).slice(0, 2);
    if (!hosts.length) return refuse(404, 'that node announces no address this provider can dial');
    let lastError = '';
    for (const host of hosts) {
      try { await o.connect(node, host); lastError = ''; break; }
      catch (e) { lastError = String(e && e.message || e).slice(0, 160); }
    }
    let after = null;
    try { after = found(await o.listPeers()); } catch (_) {}
    if (!after) {
      counts.failed++;
      log('[ONION] ' + short(caller) + '… asked for a connection to ' + short(node) + '… — not made' + (lastError ? ' (' + lastError + ')' : ''));
      return { status: 502, body: { ok: false, connected: false, error: 'the connection could not be made' } };
    }
    counts.connected++;
    known.set(node, { at: now(), made: true });
    log('[ONION] ' + short(caller) + '… asked for a connection to ' + short(node) + '… — connected' + (takesOnion(after.features) ? '' : ' (that node does not take onion messages)'));
    return { status: 200, body: { ok: true, connected: true, already: false, takes: takesOnion(after.features) } };
  }

  // for the Console's health view and the journal: numbers only
  const status = () => { prune(); return Object.assign({ known: known.size, made: Array.from(known.values()).filter((v) => v.made).length, asked_in_window: asked.length }, counts); };

  return { takes, peers, connect, status, _known: known };
}

module.exports = { createOnionPeers, takesOnion, NODE_RE };
