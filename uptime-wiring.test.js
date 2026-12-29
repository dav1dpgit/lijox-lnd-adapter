'use strict';
// uptime-wiring.test.js (0.163.0): the lines lij-adapter.js adds for "providers check each other", read out of that
// file and RUN — with stand-ins for the network, the name resolver, LND and the settings; the file it writes is real.
// (The rules are uptime-watch.test.js's; the three requests are uptime-net.test.js's. This is the part in between:
// what the adapter hands to the watch.)
const fs = require('fs'), os = require('os'), path = require('path'), vm = require('vm'), crypto = require('crypto');
const { EventEmitter } = require('events');
const U = require('./uptime-watch');
let pass = 0, fail = 0;
const t = (name, ok, extra) => { if (ok) pass++; else { fail++; console.log('FAIL ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); } };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const src = fs.readFileSync(path.join(__dirname, 'lij-adapter.js'), 'utf8');
const from = src.indexOf('// ── 0.163.0: PROVIDERS CHECK EACH OTHER (uptime-watch.js;'), to = src.indexOf('// ── 0.73.0: console notes — per instance');
if (from < 0 || to < 0 || to < from) { console.log('FAIL cannot find the block in lij-adapter.js'); process.exit(1); }
const block = src.slice(from, to);

const PK = (c) => '02' + String(c).repeat(64).slice(0, 64);
const OWN = PK('a'), B = PK('b'), C = PK('c');
const rec = (k, name) => ({ pubkey: k, name, endpoint: 'https://' + name + '.example', wss_url: 'wss://ws-' + name + '.example' });

// one start of the adapter's lines. o: { dir, env, key, nodeKey, lists, web, ln, dns, signFails, public }
function start(o) {
  const w = { logs: [], gets: [], wss: [], lookups: [], signs: [], dir: o.dir };
  const https = { get(url, opts, cb) {
    w.gets.push(url + ' ua=' + ((opts.headers || {})['User-Agent'] || ''));
    const req = new EventEmitter(); req.destroy = () => {};
    setImmediate(() => {
      const res = new EventEmitter(); res.setEncoding = () => {}; res.resume = () => {}; res.destroy = () => {};
      if (/\/lsps$/.test(url)) { const l = (o.lists || {})[url.replace(/\/lsps$/, '')]; if (l === undefined) return req.emit('error', new Error('down')); res.statusCode = 200; cb(res); res.emit('data', JSON.stringify({ lsps: l })); return res.emit('end'); }
      const v = (o.web || {})[url]; if (v === undefined) return req.emit('error', new Error('down')); res.statusCode = v; cb(res);
    });
    return req;
  } };
  class WsClient extends EventEmitter { constructor(url, opts) { super(); w.wss.push(url + ' ua=' + ((opts.headers || {})['User-Agent'] || '') + ' hs=' + opts.handshakeTimeout); setImmediate(() => this.emit((o.ln || {})[url] ? 'open' : 'error', new Error('refused'))); } terminate() {} }
  const dns = { promises: { lookup: async (host, opts) => { w.lookups.push(host + (opts && opts.all ? ' all' : '')); const a = (o.dns || {})[host]; if (!a) { const e = new Error('ENOTFOUND'); e.code = 'ENOTFOUND'; throw e; } return a.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })); } } };
  const sandbox = {
    require: (m) => (m === './uptime-watch' ? U : m === 'dns' ? dns : require(m)),
    DATA_DIR: o.dir, process: { env: o.env || {} }, https, WsClient, uptimeWatchLib: U, Buffer, setTimeout, clearTimeout, setImmediate, Promise, JSON, String, Date, Math, Number, Object, Array, Error,
    LOCAL_PUBKEY: o.key === undefined ? OWN : o.key,
    CONFIG: { node: { pubkey: o.nodeKey || '', host: 'p2p.own.example:9735' }, registries: o.registries || ['https://reg-far.example'],
      public: Object.assign({ https_url: 'https://own.example', wss_url: 'wss://ws-own.example', filter_url: 'https://filters.own.example', routes_extra: [{ https_url: 'https://door2.own.example', wss_url: 'wss://ws-door2.own.example', filter_url: '' }] }, o.public || {}) },
    lndPost: async (p, body) => { w.signs.push([p, Buffer.from(body.msg, 'base64').toString('utf8')]); if (o.signFails) throw new Error('lnd is away'); return { signature: 'signed-by-lnd' }; },
    console: { log: (l) => w.logs.push(String(l)) },
  };
  vm.createContext(sandbox);
  vm.runInContext(block + '\n;globalThis.__x = { uptimeWatch, uptimeRunNow, UPTIME_WATCH_ON, UPTIME_WATCH_PATH };', sandbox);
  w.x = sandbox.__x;
  return w;
}
const DNS = { 'own.example': ['203.0.113.7'], 'ws-own.example': ['203.0.113.7'], 'door2.own.example': ['104.21.9.9'], 'ws-door2.own.example': ['104.21.9.9'], 'p2p.own.example': ['203.0.113.7'], 'reg-far.example': ['198.51.100.9'], 'reg-home.example': ['203.0.113.7'], 'bee.example': ['192.0.2.11'], 'sea.example': ['192.0.2.12'] };
const LISTS = { 'https://reg-far.example': [rec(OWN, 'own'), rec(B, 'bee'), rec(C, 'sea')], 'https://reg-home.example': [rec(OWN, 'own'), rec(B, 'bee'), rec(C, 'sea')] };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-wiring-'));

(async () => {
  // w1 — the switch
  const d0 = tmp();
  t('w1 on unless the setting says otherwise', start({ dir: d0 }).x.UPTIME_WATCH_ON === true && start({ dir: d0, env: { UPTIME_WATCH: '1' } }).x.UPTIME_WATCH_ON === true && start({ dir: d0, env: { UPTIME_WATCH: '' } }).x.UPTIME_WATCH_ON === true);
  t('w1 0, off, false, no — in any case, with spaces — switch it off', ['0', 'off', 'OFF', 'false', 'No', ' 0 '].every((v) => start({ dir: d0, env: { UPTIME_WATCH: v } }).x.UPTIME_WATCH_ON === false));
  let w = start({ dir: d0, env: { UPTIME_WATCH: '0' }, lists: LISTS, dns: DNS });
  let r = await w.x.uptimeRunNow();
  t('w1 switched off: nothing is asked, nothing written, and the report says off', r.counted === false && w.gets.length === 0 && w.wss.length === 0 && !fs.existsSync(path.join(d0, 'uptime-watch.json')) && eq(w.x.uptimeWatch.answer(), { v: 1, reporter: OWN, off: true }) && w.logs.join('|') === '[Uptime] not counted: switched off');
  t('w1 the file stands in the data folder', w.x.UPTIME_WATCH_PATH === path.join(d0, 'uptime-watch.json'));

  // w2 — one whole run
  const d1 = tmp();
  w = start({ dir: d1, lists: LISTS, dns: DNS, web: { 'https://bee.example/health': 200, 'https://sea.example/health': 503 }, ln: { 'wss://ws-bee.example': true, 'wss://ws-sea.example': true } });
  r = await w.x.uptimeRunNow();
  t('w2 a run: the registry\'s list is read, the two other providers are each asked both things, as "lijox-uptime-check"', r.counted === true && r.asked === 2 && r.answered === 1
    && eq(w.gets.slice().sort(), ['https://bee.example/health ua=lijox-uptime-check', 'https://reg-far.example/lsps ua=lijox-uptime-check', 'https://sea.example/health ua=lijox-uptime-check'])
    && eq(w.wss.slice().sort(), ['wss://ws-bee.example ua=lijox-uptime-check hs=8000', 'wss://ws-sea.example ua=lijox-uptime-check hs=8000']), [r, w.gets, w.wss]);
  t('w2 this box\'s own names are all resolved — both doors, the filter server, the Lightning host — and every number of a name is asked for', ['own.example all', 'ws-own.example all', 'filters.own.example all', 'p2p.own.example all', 'door2.own.example all', 'ws-door2.own.example all', 'reg-far.example all'].every((x) => w.lookups.includes(x)), w.lookups);
  const kept = JSON.parse(fs.readFileSync(path.join(d1, 'uptime-watch.json'), 'utf8'));
  const today = new Date().toISOString().slice(0, 10);
  t('w2 the counts are in the file, and no half-written file is left', eq(kept.p[B].d[today], [1, 1]) && eq(kept.p[C].d[today], [1, 0]) && !fs.existsSync(path.join(d1, 'uptime-watch.json.tmp')));
  const a = w.x.uptimeWatch.answer();
  t('w2 LND is asked once, for signmessage, over the report\'s own text; the report carries LND\'s signature', w.signs.length === 1 && w.signs[0][0] === '/v1/signmessage' && w.signs[0][1] === U.signedText(OWN, a.at_ms, a.seen) && a.signature === 'signed-by-lnd' && a.reporter === OWN && eq(Object.keys(a.seen), [B, C]));
  t('w2 the journal line', w.logs.length === 1 && w.logs[0] === '[Uptime] asked 2, answered 1 — the registry at reg-far.example answered from elsewhere', w.logs);

  // w3 — the registry is this box's own; a provider behind the same number answers: dropped
  const d2 = tmp();
  w = start({ dir: d2, registries: ['https://reg-home.example'], lists: LISTS, dns: Object.assign({}, DNS, { 'bee.example': ['203.0.113.7'] }), web: { 'https://bee.example/health': 200 }, ln: { 'wss://ws-bee.example': true } });
  r = await w.x.uptimeRunNow();
  t('w3 only this box\'s own numbers answered: the run is dropped, nothing is written or signed, and the line says why', r.counted === false && !fs.existsSync(path.join(d2, 'uptime-watch.json')) && w.signs.length === 0 && /^\[Uptime\] not counted \(asked 2, answered 1\): nothing answered from an address that is not this box's own/.test(w.logs[0]), [r, w.logs]);
  w = start({ dir: d2, registries: ['https://door2.own.example'], lists: { 'https://door2.own.example': LISTS['https://reg-far.example'] }, dns: Object.assign({}, DNS, { 'bee.example': ['104.21.9.9'], 'sea.example': ['104.21.9.9'] }), web: { 'https://bee.example/health': 200, 'https://sea.example/health': 200 }, ln: { 'wss://ws-bee.example': true, 'wss://ws-sea.example': true } });
  r = await w.x.uptimeRunNow();
  t('w3 the second door\'s number counts as this box\'s own too', r.counted === false && r.answered === 2);

  // w4 — a second start reads what was kept
  w = start({ dir: d1, lists: LISTS, dns: DNS, web: { 'https://bee.example/health': 200, 'https://sea.example/health': 200 }, ln: { 'wss://ws-bee.example': true, 'wss://ws-sea.example': true } });
  t('w4 a new start reads the file', eq(w.x.uptimeWatch.state().p[B].d[today], [1, 1]));
  r = await w.x.uptimeRunNow();
  t('w4 and adds to it', eq(JSON.parse(fs.readFileSync(path.join(d1, 'uptime-watch.json'), 'utf8')).p[C].d[today], [2, 1]) && r.answered === 2);

  // w5 — LND cannot sign
  const d3 = tmp();
  w = start({ dir: d3, lists: LISTS, dns: DNS, web: {}, ln: {}, signFails: true });
  r = await w.x.uptimeRunNow();
  t('w5 LND cannot sign: the counts are written, the report stays unsigned, both lines are in the journal', r.counted === true && fs.existsSync(path.join(d3, 'uptime-watch.json')) && w.x.uptimeWatch.answer().signature === '' && w.logs.some((l) => /^\[Uptime\] the report could not be signed: lnd is away/.test(l)) && w.logs.some((l) => /^\[Uptime\] asked 2, answered 0/.test(l)), w.logs);

  // w6 — which key
  const d4 = tmp();
  w = start({ dir: d4, key: '', nodeKey: OWN, lists: LISTS, dns: DNS, web: {}, ln: {} });
  t('w6 before LND has said its key, the key of the settings is used', (await w.x.uptimeRunNow()).counted === true && w.x.uptimeWatch.answer().reporter === OWN);
  w = start({ dir: tmp(), key: '', nodeKey: '', lists: LISTS, dns: DNS });
  r = await w.x.uptimeRunNow();
  t('w6 with no key at all nothing runs', r.counted === false && w.gets.length === 0 && /public key is not known/.test(w.logs[0]));

  // w7 — the block itself
  t('w7 the lines call LND for signmessage and for nothing else, and write one file', (block.match(/lndPost\(/g) || []).length === 1 && block.includes("lndPost('/v1/signmessage'") && !/lndGet|lndDelete|sendpayment|addinvoice|openchannel|closechannel/i.test(block) && (block.match(/writeFileSync/g) || []).length === 1 && (block.match(/renameSync/g) || []).length === 1);

  for (const d of [d0, d1, d2, d3, d4]) fs.rmSync(d, { recursive: true, force: true });
  console.log(fail ? `\n${pass} passed, ${fail} failed` : `PASS · uptime-wiring (w1–w7, ${pass})`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL the test stopped: ' + (e && e.stack || e)); process.exit(1); });
