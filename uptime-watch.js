'use strict';
// LIJOX Adapter — uptime-watch.js (0.163.0, S78; the wallet repo's docs/design/uptime/providers-check-each-other-r1.md).
// PROVIDERS CHECK EACH OTHER. Every 10 minutes this provider asks every OTHER provider on its registry's list two
// things — does its web address answer GET /health with 200, and does its Lightning address (wss_url) take a
// WebSocket — and keeps, per provider and per UTC day, how often it asked and how often both answered. 30 days.
// The counts are handed out signed with this node's key at GET /v1/uptime-report. A registry collects the reports and
// says of each provider what the OTHER providers saw; nobody's word about themselves is used.
//
// A RUN COUNTS ONLY WHEN THIS BOX REACHED SOMETHING THAT IS CERTAINLY NOT ITSELF in that run: a registry, or another
// provider, that answered from an address which is none of this box's own addresses. Otherwise the whole run is
// dropped — a provider whose own line is down must not mark the others as down. "Its own addresses" matters: a
// registry on this same box, or a second node behind the same router, can go on answering through the router while
// the line to the outside is dead. So the names are resolved, and an answer from one of this box's own numbers is no
// proof of anything.
//
// This file holds the rules and the arithmetic. It makes no request and reads no clock by itself: the list reader,
// the two checks, the name resolver, the signer, the file and the time are handed in (lij-adapter.js hands in the
// real ones; the test hands in its own). The one stored file is DATA_DIR/uptime-watch.json, written once per
// counted run.
const crypto = require('crypto');

const EVERY_S = 600;          // a run every 10 minutes
const DAYS = 30;              // counts are kept this many UTC days
const MAX_PEERS = 40;         // at most this many providers are asked in one run, in key order
const TIMEOUT_MS = 8000;      // each of the two checks has this long
const LIST_KEEP_MS = 24 * 3600 * 1000;   // a list read this long ago is still used when no registry answers
const DAY_MS = 86400000;
const TEXT = 'lijox-uptime:v1';

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const isKey = (k) => typeof k === 'string' && /^[0-9a-f]{66}$/.test(k);

// An address this box will not ask: not https:// / wss://, or a name or number inside a private network. A registry's
// record is somebody else's text; a check must not become a way to make this box call into its own network.
function privateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa')) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const p = h.split('.').map(Number);
    if (p.some((x) => x > 255)) return true;
    if (p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224) return true;
    return false;
  }
  if (h.includes(':')) return true;   // a bare IPv6 number: not asked (a provider's public address is a name)
  if (!h.includes('.')) return true;  // a bare name with no dot is a local one
  return false;
}

// A resolved NUMBER that stands inside a private network or on this machine: the IPv4 ranges above, and for IPv6 this
// machine (::1), nothing (::), link-local (fe80::/10), the local ranges (fc00::/7), and an IPv4 number written the
// IPv6 way (::ffff:a.b.c.d) by its IPv4 rule. Any other IPv6 number is a public one.
function privateIp(ip) {
  const a = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!a) return true;
  if (!a.includes(':')) return privateHost(a);
  const m = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (m) return privateHost(m[1]);
  if (a === '::1' || a === '::') return true;
  const first = parseInt(a.split(':')[0] || '0', 16);
  if ((first & 0xffc0) === 0xfe80) return true;   // link-local
  if ((first & 0xfe00) === 0xfc00) return true;   // local ranges
  return false;
}

// the two addresses of a record that are asked, or null when the record gives no usable https:// and wss:// address
function targets(rec) {
  const ep = String((rec && rec.endpoint) || '').trim(), ws = String((rec && rec.wss_url) || '').trim();
  let a, b;
  try { a = new URL(ep); b = new URL(ws); } catch (_) { return null; }
  if (a.protocol !== 'https:' || b.protocol !== 'wss:') return null;
  if (a.username || a.password || b.username || b.password) return null;
  if (privateHost(a.hostname) || privateHost(b.hostname)) return null;
  return { web: ep.replace(/\/+$/, '') + '/health', ln: ws };
}

// the providers of a list that this box asks: every one but itself with two usable addresses, in key order, at most MAX_PEERS
function peers(list, ownKey) {
  const own = String(ownKey || '').toLowerCase(), seen = new Set(), out = [];
  for (const r of (Array.isArray(list) ? list : [])) {
    const k = String((r && r.pubkey) || '').toLowerCase();
    if (!isKey(k) || k === own || seen.has(k)) continue;
    const t = targets(r); if (!t) continue;
    seen.add(k); out.push({ pubkey: k, web: t.web, ln: t.ln });
  }
  out.sort((x, y) => (x.pubkey < y.pubkey ? -1 : 1));
  return out.slice(0, MAX_PEERS);
}

const blank = () => ({ v: 1, p: {}, at_ms: 0 });
function parse(raw) { try { const s = typeof raw === 'string' ? JSON.parse(raw) : raw; return (s && s.v === 1 && s.p && typeof s.p === 'object') ? s : null; } catch (_) { return null; } }

// the kept counts after one counted run: today's counts raised, days older than DAYS dropped, a provider with no day left dropped
function apply(state, results, nowMs) {
  const s = parse(state) || blank();
  const today = day(nowMs), keepFrom = day(nowMs - (DAYS - 1) * DAY_MS);
  for (const r of (results || [])) {
    if (!r || !isKey(r.pubkey)) continue;
    const e = s.p[r.pubkey] || (s.p[r.pubkey] = { d: {}, since_ms: nowMs, last_ms: 0, last_ok_ms: 0 });
    if (!e.d || typeof e.d !== 'object') e.d = {};
    const c = Array.isArray(e.d[today]) ? e.d[today] : (e.d[today] = [0, 0]);
    c[0] = (c[0] | 0) + 1;
    if (r.web === true && r.ln === true) { c[1] = (c[1] | 0) + 1; e.last_ok_ms = nowMs; }
    e.last_ms = nowMs;
  }
  for (const k of Object.keys(s.p)) {
    const e = s.p[k];
    for (const d of Object.keys((e && e.d) || {})) if (d < keepFrom) delete e.d[d];
    if (!e || !e.d || !Object.keys(e.d).length) delete s.p[k];
  }
  s.at_ms = nowMs;
  return s;
}

// what the report says was seen: the kept counts, keys and days in order, numbers only
function seenOf(state, nowMs) {
  const s = parse(state) || blank(), keepFrom = day(nowMs - (DAYS - 1) * DAY_MS), out = {};
  for (const k of Object.keys(s.p).filter(isKey).sort()) {
    const e = s.p[k], d = {};
    for (const dd of Object.keys((e && e.d) || {}).sort()) {
      if (dd < keepFrom || !/^\d{4}-\d{2}-\d{2}$/.test(dd) || !Array.isArray(e.d[dd])) continue;
      const a = Math.max(0, e.d[dd][0] | 0), b = Math.max(0, Math.min(e.d[dd][1] | 0, a));
      if (a > 0) d[dd] = [a, b];
    }
    if (Object.keys(d).length) out[k] = { since_ms: Number(e.since_ms) || 0, last_ms: Number(e.last_ms) || 0, last_ok_ms: Number(e.last_ok_ms) || 0, d };
  }
  return out;
}

// the canonical form of `seen` — the same text on the adapter and on a registry, whatever order the JSON came in
function canon(seen) {
  return Object.keys(seen || {}).sort().map((k) => {
    const e = seen[k] || {};
    return k + '=' + (Number(e.since_ms) || 0) + ',' + (Number(e.last_ms) || 0) + ',' + (Number(e.last_ok_ms) || 0) + '|'
      + Object.keys(e.d || {}).sort().map((dd) => dd + ':' + (e.d[dd][0] | 0) + ':' + (e.d[dd][1] | 0)).join(',');
  }).join(';');
}
// the text this node's key signs
function signedText(reporter, atMs, seen) {
  return TEXT + ':' + String(reporter || '').toLowerCase() + ':' + (Number(atMs) || 0) + ':' + crypto.createHash('sha256').update(canon(seen), 'utf8').digest('hex');
}

const hostOf = (u) => { try { return new URL(/^[a-z]+:\/\//i.test(String(u)) ? String(u) : 'https://' + String(u)).hostname.toLowerCase(); } catch (_) { return ''; } };

// ONE WATCH. o: { ownKey() → this node's public key, ownHosts() → this box's own public names or addresses,
//   registries() → the registries' addresses in order, getList(registry) → its list (an array) or null,
//   resolve(host) → the numbers a name stands for, checkWeb(url, ms) → bool, checkLn(url, ms) → bool,
//   sign(text) → signature, load() → kept text | null, save(text), now() → ms, log(line), on }
function createWatch(o) {
  const now = o.now || (() => Date.now()), log = o.log || (() => {});
  let state = parse(o.load ? o.load() : null) || blank();
  let report = null, last = { at_ms: 0, counted: false, asked: 0, answered: 0, why: 'not run yet' }, running = false;
  let listKept = null;   // { list, at_ms } — the last list read, used for a day when no registry answers

  const ips = async (host) => { try { const a = await o.resolve(host); return (Array.isArray(a) ? a : []).map(String).filter(Boolean); } catch (_) { return []; } };

  async function one(p) {
    const [w, l] = await Promise.all([
      Promise.resolve().then(() => o.checkWeb(p.web, TIMEOUT_MS)).catch(() => false),
      Promise.resolve().then(() => o.checkLn(p.ln, TIMEOUT_MS)).catch(() => false),
    ]);
    return { pubkey: p.pubkey, web: w === true, ln: l === true, at: p.web };
  }

  async function sign(atMs) {
    const own = String(o.ownKey() || '').toLowerCase();
    if (!isKey(own)) { report = null; return; }
    const seen = seenOf(state, atMs);
    let sig = '';
    try { sig = String(await o.sign(signedText(own, atMs, seen)) || ''); } catch (e) { log('[Uptime] the report could not be signed: ' + String((e && e.message) || e)); }
    report = sig ? { v: 1, reporter: own, at_ms: atMs, every_s: EVERY_S, days: DAYS, seen, signature: sig } : null;
  }

  // one run. Answers what it did: { counted, asked, answered, why }
  async function run() {
    if (o.on === false) return (last = { at_ms: now(), counted: false, asked: 0, answered: 0, why: 'switched off' });
    if (running) return last;
    running = true;
    try {
      const t0 = now(), own = String(o.ownKey() || '').toLowerCase();
      if (!isKey(own)) return (last = { at_ms: t0, counted: false, asked: 0, answered: 0, why: 'this node\'s public key is not known yet' });
      // this box's own names, and the numbers they stand for
      const ownHosts = Array.from(new Set((o.ownHosts ? o.ownHosts() : []).map(hostOf).filter(Boolean))), ownIps = new Set();
      for (const h of ownHosts) for (const ip of await ips(h)) ownIps.add(ip);
      // "elsewhere": a name that is not one of this box's own, is not a name or number inside a private network or on
      // this machine, and stands for none of this box's own numbers and for no private one
      const elsewhere = async (url) => { const h = hostOf(url); if (!h || privateHost(h) || ownHosts.includes(h)) return false; const a = await ips(h); return a.length > 0 && !a.some((ip) => ownIps.has(ip) || privateIp(ip)); };
      // the list: the first registry that answers. And: did a registry ELSEWHERE answer in this run?
      let fresh = null, outside = '';
      for (const reg of (o.registries ? o.registries() : [])) {
        let got = null; try { got = await o.getList(reg); } catch (_) { got = null; }
        if (!Array.isArray(got)) continue;
        if (!fresh) fresh = got;
        if (await elsewhere(reg)) { outside = 'the registry at ' + hostOf(reg); break; }
      }
      if (fresh) listKept = { list: fresh, at_ms: t0 };
      const list = fresh || ((listKept && t0 - listKept.at_ms <= LIST_KEEP_MS) ? listKept.list : null);
      if (!list) return (last = { at_ms: t0, counted: false, asked: 0, answered: 0, why: 'no registry gave its list, and none was read in the last day' });
      const ps = peers(list, own);
      if (!ps.length) { if (!report) await sign(t0); return (last = { at_ms: t0, counted: false, asked: 0, answered: 0, why: 'no other provider with a web address and a Lightning address is listed' }); }
      const results = await Promise.all(ps.map(one));
      const answered = results.filter((r) => r.web && r.ln).length;
      if (!outside) for (const r of results) { if ((r.web || r.ln) && await elsewhere(r.at)) { outside = 'the provider ' + r.pubkey.slice(0, 12) + '\u2026'; break; } }
      // THE RULE: something that is certainly not this box answered in this run — or nothing is counted
      if (!outside) return (last = { at_ms: t0, counted: false, asked: results.length, answered, why: 'nothing answered from an address that is not this box\'s own: this box is taken to be cut off, the run is dropped' });
      const t1 = now();
      state = apply(state, results, t1);
      try { if (o.save) o.save(JSON.stringify(state)); } catch (e) { log('[Uptime] the counts could not be written: ' + String((e && e.message) || e)); }
      await sign(t1);
      return (last = { at_ms: t1, counted: true, asked: results.length, answered, why: '', witness: outside });
    } finally { running = false; }
  }

  // what GET /v1/uptime-report answers
  function answer() {
    const own = String(o.ownKey() || '').toLowerCase();
    if (o.on === false) return { v: 1, reporter: isKey(own) ? own : '', off: true };
    if (report && report.reporter === own) return report;
    return { v: 1, reporter: isKey(own) ? own : '', at_ms: 0, every_s: EVERY_S, days: DAYS, seen: {}, signature: '' };
  }

  return { run, answer, status: () => Object.assign({ on: o.on !== false, peers: Object.keys(state.p).length, signed: !!report }, last), state: () => state };
}

// THE THREE REQUESTS OF A RUN, as lij-adapter.js makes them. o: { https (Node's), WsClient (the ws package's client),
// tls (extra options for both — the test hands in its own certificate authority; the adapter hands in none) }.
const LIST_MAX_BYTES = 2 * 1024 * 1024, LIST_TIMEOUT_MS = 10000, AGENT = 'lijox-uptime-check';
function netChecks(o) {
  const https = o.https, WsClient = o.WsClient, tls = o.tls || {};
  // a registry's list ({ lsps: [...] }) — at most 2 MB, 10 s; anything else is no list
  function getList(reg, ms) {
    return new Promise((resolve) => {
      let done = false; const finish = (v) => { if (!done) { done = true; resolve(v); } };
      try {
        const req = https.get(String(reg).replace(/\/+$/, '') + '/lsps', Object.assign({ timeout: ms || LIST_TIMEOUT_MS, headers: { Accept: 'application/json', 'User-Agent': AGENT } }, tls), (res) => {
          if (res.statusCode !== 200) { res.resume(); return finish(null); }
          let data = '', over = false;
          res.setEncoding('utf8');
          res.on('data', (c) => { data += c; if (data.length > LIST_MAX_BYTES) { over = true; req.destroy(); finish(null); } });
          res.on('end', () => { if (over) return finish(null); let j = null; try { j = JSON.parse(data); } catch (_) {} finish(j && Array.isArray(j.lsps) ? j.lsps : null); });
          res.on('error', () => finish(null));
        });
        req.on('timeout', () => { req.destroy(new Error('no answer in time')); });
        req.on('error', () => finish(null));
      } catch (_) { finish(null); }
    });
  }
  // GET <web address>/health answers 200 — the body is not read, a redirect is not followed
  function checkWeb(url, ms) {
    return new Promise((resolve) => {
      let done = false; const finish = (v) => { if (!done) { done = true; resolve(v); } };
      try {
        const req = https.get(url, Object.assign({ timeout: ms, headers: { 'User-Agent': AGENT } }, tls), (res) => { const ok = res.statusCode === 200; res.destroy(); finish(ok); });
        req.on('timeout', () => { req.destroy(new Error('no answer in time')); });
        req.on('error', () => finish(false));
      } catch (_) { finish(false); }
    });
  }
  // the Lightning address takes a WebSocket — opened and closed, nothing sent
  function checkLn(url, ms) {
    return new Promise((resolve) => {
      let done = false, ws = null, t = null;
      const finish = (v) => { if (done) return; done = true; if (t) clearTimeout(t); try { if (ws) ws.terminate(); } catch (_) {} resolve(v); };
      t = setTimeout(() => finish(false), ms + 500);
      try {
        ws = new WsClient(url, Object.assign({ handshakeTimeout: ms, perMessageDeflate: false, followRedirects: false, headers: { 'User-Agent': AGENT } }, tls));
        ws.on('open', () => finish(true)); ws.on('error', () => finish(false)); ws.on('unexpected-response', () => finish(false)); ws.on('close', () => finish(false));
      } catch (_) { finish(false); }
    });
  }
  return { getList, checkWeb, checkLn };
}

module.exports = { EVERY_S, DAYS, MAX_PEERS, TIMEOUT_MS, LIST_KEEP_MS, TEXT, day, isKey, privateHost, privateIp, targets, peers, parse, apply, seenOf, canon, signedText, hostOf, createWatch, netChecks, LIST_MAX_BYTES };
