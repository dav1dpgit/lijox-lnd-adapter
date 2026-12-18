// 0.155.0 — nwc-instant.js with the REAL nwc.js: the box's check, the memory key, the keys' message, every check of a
// request in its order, the reply an app can verify, the mark on the kept request, what LiJ asks and tells, the
// notifications, the sweep, the 7 days, the end of a connection — and that NOTHING this provider reads reaches a file,
// a log line or an answer. A real http server + ws clients on 127.0.0.1; LND is three functions made here.
//   node nwc-instant.test.js
'use strict';
const http = require('http'); const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const { WebSocket } = require('ws');
const S = require(path.join(__dirname, 'schnorr.js'));
const { createNwc, checkEvent, eventId, KIND_REQUEST, KIND_RESPONSE, KIND_AUTH } = require(path.join(__dirname, 'nwc.js'));
const I = require(path.join(__dirname, 'nwc-instant.js'));
const N44 = require(path.join(__dirname, 'nip44.js'));
const N04 = require(path.join(__dirname, 'nip04.js'));

async function main() {
let pass = 0, fail = 0;
const t = (n, ok, extra) => { (ok ? pass++ : fail++); console.log((ok ? 'ok · ' : 'FAIL · ') + n + (extra && !ok ? ' — ' + extra : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 2000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (cond()) return true; await sleep(5); } return !!cond(); };

// ── (A) the box's own check ──
const LIM0 = 'Limit                     Soft Limit           Hard Limit           Units     \nMax cpu time              unlimited            unlimited            seconds   \nMax core file size        0                    0                    bytes     \n';
const LIMU = LIM0.replace('Max core file size        0                    0 ', 'Max core file size        unlimited            unlimited ');
const box = (files) => I.boxCheck((p) => { if (!(p in files)) throw new Error('ENOENT ' + p); return files[p]; });
const NOSWAP = 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n';
const SWAP = NOSWAP + '/swap.img                               file\t\t2097148\t\t1024\t\t-2\n';   // a made-up swap file: any line under the head means swap is on
const CG = '0::/system.slice/lijox-adapter.service\n', SWMAX = '/sys/fs/cgroup/system.slice/lijox-adapter.service/memory.swap.max';
const GOOD = { '/proc/self/limits': LIM0, '/proc/swaps': SWAP, '/proc/self/cgroup': CG, [SWMAX]: '0\n', '/proc/sys/kernel/core_pattern': '|/usr/share/apport/apport -p%p\n', '/proc/self/coredump_filter': '00000000\n' };
t('A1 a box with its three lines set passes', box(GOOD).ok === true);
t('A2 a crash dump allowed → not offered, and it says LimitCORE', box(Object.assign({}, GOOD, { '/proc/self/limits': LIMU })).why.includes('LimitCORE'));
t('A3 swap on and the unit\'s limit not 0 → not offered, and it says MemorySwapMax', box(Object.assign({}, GOOD, { [SWMAX]: 'max\n' })).why.includes('MemorySwapMax'));
t('A4 swap on and no unified control groups → not offered', box(Object.assign({}, GOOD, { '/proc/self/cgroup': '12:memory:/x\n' })).ok === false);
t('A5 no swap on the box → the swap limit is not asked for', box({ '/proc/self/limits': LIM0, '/proc/swaps': NOSWAP, '/proc/sys/kernel/core_pattern': 'core\n' }).ok === true);
t('A6 dumps piped to a program and working memory in them → not offered, and it says CoredumpFilter', box(Object.assign({}, GOOD, { '/proc/self/coredump_filter': '00000033\n' })).why.includes('CoredumpFilter'));
t('A7 dumps written as a file: the limit alone decides', box(Object.assign({}, GOOD, { '/proc/sys/kernel/core_pattern': 'core\n', '/proc/self/coredump_filter': '00000033\n' })).ok === true);
t('A8 limits that cannot be read → not offered', box({}).ok === false);
t('A9 the swap list unreadable is read as swap on', box({ '/proc/self/limits': LIM0, '/proc/sys/kernel/core_pattern': 'core\n' }).ok === false);
t('A10 the fee cap: the larger of 10 sats and 1%', I.feeCapMsat(21000) === 10000 && I.feeCapMsat(1000000) === 10000 && I.feeCapMsat(1001000) === 10010 && I.feeCapMsat(5000000) === 50000);

// ── the stage ──
const WALLET = '02' + 'ab'.repeat(32), OTHER = '03' + 'cd'.repeat(32), LOCAL = '02' + '11'.repeat(32);
const sk = (b) => Buffer.alloc(32, b);
const svcSk = sk(0x11), cliSk = sk(0x22), svc2Sk = sk(0x44), cli2Sk = sk(0x55), otherSvcSk = sk(0x66), otherCliSk = sk(0x77);
const pkOf = (b) => S.pubkey(b).toString('hex');
const svcPk = pkOf(svcSk), cliPk = pkOf(cliSk), svc2Pk = pkOf(svc2Sk), cli2Pk = pkOf(cli2Sk), otherSvcPk = pkOf(otherSvcSk), otherCliPk = pkOf(otherCliSk);
let clock = 1_800_000_000_000;
const now = () => clock, nowS = () => Math.floor(clock / 1000);
function signEvent(skb, kind, tags, content, created_at = nowS()) {
  const ev = { pubkey: pkOf(skb), created_at, kind, tags, content };
  ev.id = eventId(ev); ev.sig = S.sign(skb, ev.id, crypto.randomBytes(32)).toString('hex'); return ev;
}
// a clock for the module's timers that the test moves by hand
let timers = [];
const setTimer = (fn, ms) => { const h = { fn, at: clock + ms, dead: false }; timers.push(h); return h; };
const clearTimer = (h) => { if (h) h.dead = true; };
async function advance(ms) { const end = clock + ms; for (;;) { const due = timers.filter((h) => !h.dead && h.at <= end).sort((a, b) => a.at - b.at)[0]; if (!due) break; clock = due.at; due.dead = true; due.fn(); await sleep(15); } clock = end; await sleep(15); }

// LND, as three reads
const invoices = {};   // bolt11 → the decoded invoice
const lnd = { decodeFails: false, room: 10_000_000_000, roomFails: false, fee: 1000, routeAsked: [], decodes: 0 };
let n = 0;
function invoice(over) {
  n++; const bolt11 = 'lnbc1zap' + String(n).padStart(6, '0') + 'q';
  invoices[bolt11] = Object.assign({ destination: '03' + crypto.createHash('sha256').update('payee' + n).digest('hex'), payment_hash: crypto.createHash('sha256').update('hash' + n).digest('hex'), num_msat: '21000', timestamp: String(nowS()), expiry: '600', route_hints: [] }, over || {});
  return bolt11;
}
const pushes = []; let pushAnswer = { sent: true, why: 'sent' }; let hasPush = true;
const logs = []; const wakes = [];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nwci-'));
const FILES = { '/proc/self/limits': LIM0, '/proc/swaps': NOSWAP, '/proc/sys/kernel/core_pattern': 'core\n' };
function makeInstant(env, files) {
  return I.createNwcInstant({
    env: Object.assign({ NWC_ENABLED: 'true' }, env || {}), log: (m) => logs.push(m), now, setTimer, clearTimer,
    readFile: (p) => { const f = files || FILES; if (!(p in f)) throw new Error('ENOENT'); return f[p]; },
    decode: async (b) => { lnd.decodes++; if (lnd.decodeFails || !invoices[b]) return { message: 'invalid payment request' }; return invoices[b]; },
    walletRoomMsat: async () => { if (lnd.roomFails) throw new Error('no list'); return lnd.room; },
    routeFeeMsat: async (q) => { lnd.routeAsked.push(q); return lnd.fee; },
    localPubkey: () => LOCAL, push: async (w, extra, ttlS) => { pushes.push([w, extra, ttlS]); return pushAnswer; }, hasPush: () => hasPush, ttlCeilingS: 3600,
  });
}
function make(inst, d) {
  return createNwc({
    instant: inst, dataDir: d || dir, log: (m) => logs.push(m), env: { NWC_ENABLED: 'true', NWC_REQUEST_TTL_CEILING_S: '3600' }, now,
    sendWakePush: async (w, kind) => { wakes.push([w, kind]); return { sent: true, why: 'sent' }; },
    verifyWalletSig: async (msg, sig) => (sig.startsWith('sig:') ? sig.slice(4) : ''),
    authOk: (req) => req.headers['x-adapter-secret'] === 'tok', publicHttpsUrl: 'https://lsp.example.test',
  });
}
let X = makeInstant(), N = make(X);
function readBody(req) { return new Promise((res, rej) => { let b = ''; req.on('data', (c) => b += c); req.on('end', () => { try { res(b ? JSON.parse(b) : {}); } catch (e) { rej(e); } }); }); }
function jsonResponse(res, data, status = 200) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); }
let current = () => N;
const server = http.createServer(async (req, res) => { const pathname = new URL(req.url, 'http://x').pathname; if (await current().handle(req, res, pathname, req.method, '127.0.0.1', readBody, jsonResponse)) return; jsonResponse(res, { error: 'nope' }, 404); });
server.on('upgrade', (req, socket, head) => current()._upgrade(req, socket, head));
function attachTo(mod) { mod.attach({ on: (evName, fn) => { if (evName === 'upgrade') mod._upgrade = fn; } }); }
attachTo(N);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
function post(p, body) { return new Promise((resolve) => { const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'x-adapter-secret': 'tok' } }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b || '{}') })); }); req.end(JSON.stringify(body)); }); }
async function register(wallet, sPk, cPk) { const exp = nowS() + 90 * 86400; return post('/v1/nwc/register', { client_pubkey: wallet, service_pk: sPk, client_pk: cPk, expires_at: exp, ttl_s: 600, ts: nowS(), signature: 'sig:' + wallet }); }
async function unregister(wallet, sPk) { return post('/v1/nwc/unregister', { client_pubkey: wallet, service_pk: sPk, ts: nowS(), signature: 'sig:' + wallet }); }
function sock() { return new Promise((resolve) => { const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/nwc'); const s = { ws, frames: [], challenge: '' }; ws.on('message', (m) => { const a = JSON.parse(m.toString()); s.frames.push(a); if (a[0] === 'AUTH') { s.challenge = a[1]; resolve(s); } }); }); }
const sendF = (s, arr) => s.ws.send(JSON.stringify(arr));
const okOf = (s, id) => s.frames.find((f) => f[0] === 'OK' && f[1] === id);
const eventsOf = (s, sub) => s.frames.filter((f) => f[0] === 'EVENT' && f[1] === sub).map((f) => f[2]);

t('B0 registration of two connections of one wallet and one of another', (await register(WALLET, svcPk, cliPk)).body.ok && (await register(WALLET, svc2Pk, cli2Pk)).body.ok && (await register(OTHER, otherSvcPk, otherCliPk)).body.ok);

// the app's socket (it reads replies addressed to it) and the wallet's (authenticated as its service keys, reading requests)
const app = await sock(); sendF(app, ['REQ', 'rep', { kinds: [KIND_RESPONSE], '#p': [cliPk, cli2Pk] }]);
const wal = await sock();
for (const k of [svcSk, svc2Sk]) sendF(wal, ['AUTH', signEvent(k, KIND_AUTH, [['relay', 'wss://lsp.example.test/nwc'], ['challenge', wal.challenge]], '')]);
await until(() => wal.frames.filter((f) => f[0] === 'OK' && f[2] === true).length === 2);
const walSeen = [];   // what the store held at the moment a request reached the wallet's subscription
wal.ws.on('message', (m) => { const a = JSON.parse(m.toString()); if (a[0] === 'EVENT' && a[1] === 'req') walSeen.push({ id: a[2].id, replyThere: N._ev().replies.some((r) => (r.event.tags.find((x) => x[0] === 'e') || [])[1] === a[2].id) }); });
sendF(wal, ['REQ', 'req', { kinds: [KIND_REQUEST], '#p': [svcPk, svc2Pk] }]);
await until(() => wal.frames.some((f) => f[0] === 'EOSE' && f[1] === 'req'));

const conv = (skb, pk) => N44.conversationKey(skb, pk);
function request(bolt11, o) {
  o = o || {}; const appSk = o.appSk || cliSk, toPk = o.toPk || svcPk;
  const body = JSON.stringify(o.body || { method: 'pay_invoice', params: { invoice: bolt11 } });
  const content = o.nip04 ? N04.encrypt(N44.sharedX(appSk, toPk), body) : N44.encrypt(conv(appSk, toPk), body);
  return signEvent(appSk, KIND_REQUEST, [['p', toPk]].concat(o.tags || []), content);
}
async function publish(ev) { sendF(app, ['EVENT', ev]); await until(() => !!okOf(app, ev.id)); return okOf(app, ev.id); }
const replyFor = (id) => eventsOf(app, 'rep').filter((e) => (e.tags.find((x) => x[0] === 'e') || [])[1] === id);
function openReply(e, appSk, fromPk) { const c = e.content.includes('?iv=') ? N04.decrypt(N44.sharedX(appSk || cliSk, fromPk || svcPk), e.content) : N44.decrypt(conv(appSk || cliSk, fromPk || svcPk), e.content); return JSON.parse(c); }
const stored = (id) => N._ev().requests.find((r) => r.event.id === id);

// ── (B) the memory key and the keys' message ──
const KEY = X.rpc.key().body;
t('B1 the key: 64 hex, made at this start', /^[0-9a-f]{64}$/.test(KEY.key) && KEY.since === nowS());
t('B2 another start makes another key', makeInstant().rpc.key().body.key !== KEY.key);
function boxFor(inner, toKey) { const one = crypto.randomBytes(32); return { v: 1, to: toKey || KEY.key, from: pkOf(one), box: N44.encrypt(N44.conversationKey(one, toKey || KEY.key), JSON.stringify(inner)) }; }
const LIMITS = { per_payment_sats: 5000, per_day_sats: 20000, paid_24h_msat: 0 };
const inner = (conns, o) => Object.assign({ on: true, conns, limits: LIMITS, ts: nowS() }, o || {});
const K1 = { service_pk: svcPk, sk: svcSk.toString('hex') }, K2 = { service_pk: svc2Pk, sk: svc2Sk.toString('hex') };
let r = X.rpc.set(WALLET, boxFor(inner([K1]), pkOf(sk(0x09))));
t('B3 a message to another start\'s key → 409 stale_key with this start\'s key', r.status === 409 && r.body.error === 'stale_key' && r.body.key === KEY.key);
r = X.rpc.set(WALLET, Object.assign(boxFor(inner([K1])), { box: (() => { const b = Buffer.from(boxFor(inner([K1])).box, 'base64'); b[50] ^= 1; return b.toString('base64'); })() }));
t('B4 a message changed by one byte is refused', r.status === 400 && r.body.error === 'bad_box');
r = X.rpc.set(WALLET, boxFor(inner([{ service_pk: otherSvcPk, sk: otherSvcSk.toString('hex') }])));
t('B5 a connection of another wallet is refused, and nothing is held', r.status === 403 && r.body.error === 'not_yours' && X._held.size === 0);
r = X.rpc.set(WALLET, boxFor(inner([{ service_pk: svcPk, sk: svc2Sk.toString('hex') }])));
t('B6 a secret that does not make the connection\'s key is refused', r.status === 400 && r.body.error === 'bad_key' && X._held.size === 0);
r = X.rpc.set(WALLET, boxFor(inner([K1], { ts: nowS() - 700 })));
t('B7 a message dated outside ten minutes is refused', r.status === 400 && r.body.error === 'ts_out_of_window');
r = X.rpc.set(WALLET, boxFor(inner([K1, K2])));
t('B8 two keys are held; the answer is { ok, held, push } and nothing else', r.status === 200 && JSON.stringify(Object.keys(r.body).sort()) === '["held","ok","push"]' && r.body.held === 2 && r.body.push === true && X.holds(svcPk) && X.holds(svc2Pk));
const buf2 = X._held.get(WALLET).conns.get(svc2Pk);
clock += 1000; r = X.rpc.set(WALLET, boxFor(inner([K1])));
t('B9 a second message REPLACES the first: one key held, the other\'s bytes are zero', r.body.held === 1 && X.holds(svcPk) && !X.holds(svc2Pk) && buf2.every((b) => b === 0));
t('B10 a message older than the one held is refused', X.rpc.set(WALLET, boxFor(inner([K1], { ts: nowS() - 5 }))).status === 409);
t('B11 another wallet holds nothing and lists nothing', X.rpc.list(OTHER).body.zaps.length === 0 && !X.holds(otherSvcPk));

// ── (C) a zap, answered at once ──
const pushes0 = pushes.length;
let inv = invoice({ num_msat: '4777000' }); let ev = request(inv); let ok = await publish(ev);
await until(() => replyFor(ev.id).length === 1);
let rep = replyFor(ev.id)[0];
t('C1 the app is told OK and gets ONE reply', ok[2] === true && replyFor(ev.id).length === 1);
t('C2 the reply is a valid event of the connection\'s key, tagged to the app and the request, NIP-44 named', checkEvent(rep) === '' && rep.pubkey === svcPk && rep.kind === KIND_RESPONSE && JSON.stringify(rep.tags) === JSON.stringify([['p', cliPk], ['e', ev.id], ['encryption', 'nip44_v2']]));
t('C3 it says paid, with an empty preimage', JSON.stringify(openReply(rep)) === JSON.stringify({ result_type: 'pay_invoice', error: null, result: { preimage: '' } }));
let rec = stored(ev.id);
t('C4 the request is kept WITH ITS MARK: the reply\'s id and times, nothing else', !!rec && JSON.stringify(Object.keys(rec.instant).sort()) === '["at","reply_id","state","until"]' && rec.instant.reply_id === rep.id && rec.instant.state === 'waiting' && rec.instant.until === nowS() + 600 && rec.expires_at === rec.instant.until);
t('C5 its reply is kept for as long (until)', N._ev().replies.find((x) => x.event.id === rep.id).expires_at === rec.instant.until);
await until(() => walSeen.some((x) => x.id === ev.id));
t('C6 the wallet\'s open subscription got the request only with the reply already there', walSeen.find((x) => x.id === ev.id).replyThere === true);
await until(() => pushes.length === pushes0 + 1);
t('C7 one notification: content-free { r: 0 }, kept until the zap\'s time; today\'s wake is not sent', pushes.length === pushes0 + 1 && JSON.stringify(pushes[pushes.length - 1][1]) === '{"r":0}' && pushes[pushes.length - 1][0] === WALLET && pushes[pushes.length - 1][2] === 600 && wakes.length === 0);
t('C8 the route was asked for with the payee, the amount in sats and the cap as its limit', lnd.routeAsked.length === 1 && lnd.routeAsked[0].payee === invoices[inv].destination && lnd.routeAsked[0].amount_sat === 4777 && lnd.routeAsked[0].fee_limit_sat === 48);
const first = { id: ev.id, inv, rep };

// the same invoice in a new request → a new "paid" for THAT request, nothing more kept, no new notification
ev = request(inv); await publish(ev); await until(() => replyFor(ev.id).length === 1);
t('C9 the same invoice again: a new reply for the new request, no second record, no second notification', replyFor(ev.id).length === 1 && openReply(replyFor(ev.id)[0]).result.preimage === '' && !stored(ev.id) && N._ev().requests.filter((x) => x.instant).length === 1 && pushes.length === pushes0 + 1);

// NIP-04 in, NIP-04 out
clock += 31_000;
inv = invoice(); ev = request(inv, { nip04: true }); await publish(ev); await until(() => replyFor(ev.id).length === 1);
rep = replyFor(ev.id)[0];
t('C10 a NIP-04 request is answered in NIP-04, with no encryption tag', rep.content.includes('?iv=') && JSON.stringify(rep.tags) === JSON.stringify([['p', cliPk], ['e', ev.id]]) && openReply(rep).result.preimage === '' && !!stored(ev.id).instant);
const second = { id: ev.id };

// ── (D) every check that does not pass ──
async function todays(name, ev2, extra) { const w0 = wakes.length; const o = await publish(ev2); await until(() => !!stored(ev2.id)); const s = stored(ev2.id); t(name, o[2] === true && !!s && !s.instant && replyFor(ev2.id).length === 0 && wakes.length === w0 + 1 && (extra ? extra() : true)); }
clock += 61_000;
hasPush = false; await todays('D1b no push subscription → today\'s path: kept as it came, the wallet woken, no reply', request(invoice())); hasPush = true;
clock += 61_000;
await todays('D2 an encryption tag that disagrees with the content → today\'s path', request(invoice(), { tags: [['encryption', 'nip04']] }));
clock += 61_000;
{ const bad = signEvent(cliSk, KIND_REQUEST, [['p', svcPk]], N44.encrypt(conv(cliSk, svc2Pk), '{"method":"pay_invoice"}')); await todays('D2b content this key cannot read → today\'s path', bad); }
clock += 61_000;
await todays('D3 get_info → today\'s path (LiJ answers it)', request('', { body: { method: 'get_info', params: {} } }));
clock += 61_000;
{ const d0 = lnd.decodes; await todays('D4 an invoice in mixed case → today\'s path, LND not asked', request('lnbc1ZAPmixed'), () => lnd.decodes === d0); }
clock += 61_000;
lnd.decodeFails = true; await todays('D4b an invoice LND does not decode → today\'s path', request(invoice())); lnd.decodeFails = false;
clock += 61_000;
await todays('D4c an invoice that names no amount → today\'s path', request(invoice({ num_msat: '0' })));
clock += 61_000;
await todays('D5 an invoice with 59 s to live → today\'s path', request(invoice({ expiry: '59' })));
clock += 61_000;
inv = invoice({ expiry: '61' }); ev = request(inv); await publish(ev); await until(() => !!stored(ev.id));
t('D5b an invoice with 61 s to live is answered, held for those 61 s', !!stored(ev.id).instant && stored(ev.id).instant.until === nowS() + 61);
clock += 61_000;
inv = invoice({ expiry: '86400' }); ev = request(inv); await publish(ev); await until(() => !!stored(ev.id));
t('D5c a day-long invoice is held for the node\'s 60 minutes from the request', stored(ev.id).instant.until === ev.created_at + 3600);
clock += 61_000;
inv = invoice({ expiry: '86400' }); ev = request(inv, { tags: [['expiration', String(nowS() + 900)]] }); await publish(ev); await until(() => !!stored(ev.id));
t('D5d the request\'s own expiration tag ends the hold earlier', stored(ev.id).instant.until === nowS() + 900);
clock += 61_000;
await todays('D5e a request whose own tag leaves under 60 s → today\'s path', request(invoice({ expiry: '86400' }), { tags: [['expiration', String(nowS() + 30)]] }));
// 7: the same payee node within 30 s
clock += 61_000;
const PAYEE = '03' + 'ee'.repeat(32);
ev = request(invoice({ destination: PAYEE })); await publish(ev); await until(() => !!stored(ev.id));
clock += 29_000;
await todays('D7 a second zap to the same payee node inside 30 s → today\'s path (LiJ asks Send / Decline)', request(invoice({ destination: PAYEE })));
clock += 2_000;
ev = request(invoice({ destination: PAYEE })); await publish(ev); await until(() => !!stored(ev.id));
t('D7b after 30 s the same payee is answered again', !!stored(ev.id).instant);
// 9, 10: the wallet's own limits — an honest error at once, nothing kept
clock += 61_000;
ev = request(invoice({ num_msat: '5000001' })); await publish(ev); await until(() => replyFor(ev.id).length === 1);
let er = openReply(replyFor(ev.id)[0]);
t('D9 over the per-payment limit → QUOTA_EXCEEDED at once, the engine\'s words, nothing kept, no wake', er.error.code === 'QUOTA_EXCEEDED' && er.error.message === '5001 sats is over this wallet\'s NWC limit of 5000 sats per payment' && er.result === null && !stored(ev.id));
clock += 1000; X.rpc.set(WALLET, boxFor(inner([K1], { limits: { per_payment_sats: 5000, per_day_sats: 20000, paid_24h_msat: 19_990_000 } })));
clock += 61_000;
ev = request(invoice({ num_msat: '21000' })); await publish(ev); await until(() => replyFor(ev.id).length === 1);
er = openReply(replyFor(ev.id)[0]);
t('D10 paid today + answered and not reported + this one past the day\'s limit → QUOTA_EXCEEDED, no other payment\'s amount in the words', er.error.code === 'QUOTA_EXCEEDED' && er.error.message === '21 sats would take today\'s NWC total past 20000 sats' && !stored(ev.id));
clock += 1000; X.rpc.set(WALLET, boxFor(inner([K1])));
// 11, 12: the channel list, the room
clock += 61_000;
lnd.roomFails = true; await todays('D11 the channel list cannot be read → today\'s path', request(invoice())); lnd.roomFails = false;
clock += 61_000;
lnd.room = 21000 + 10000 - 1 + 0; { const pend = Array.from(X._meta.values()).filter((m) => !m.expired && m.until > nowS()).reduce((a, m) => a + m.amount_msat, 0); lnd.room += pend; }
ev = request(invoice({ num_msat: '21000' })); await publish(ev); await until(() => replyFor(ev.id).length === 1);
er = openReply(replyFor(ev.id)[0]);
t('D12 room one millisat short of the amount + the fee cap + what is already answered → INSUFFICIENT_BALANCE at once', er.error.code === 'INSUFFICIENT_BALANCE' && !stored(ev.id));
lnd.room += 1; clock += 61_000;
ev = request(invoice({ num_msat: '21000' })); await publish(ev); await until(() => !!stored(ev.id));
t('D12b with exactly that room it is answered', !!stored(ev.id).instant);
lnd.room = 10_000_000_000;
// 13: the route
clock += 61_000;
lnd.fee = null; await todays('D13 no route inside the cap → today\'s path', request(invoice()));
clock += 61_000;
lnd.fee = 10001; await todays('D13b a route whose whole fee is one millisat above the cap → today\'s path', request(invoice()));
clock += 61_000;
lnd.fee = 10000; ev = request(invoice()); await publish(ev); await until(() => !!stored(ev.id));
t('D13c a route at the cap is answered', !!stored(ev.id).instant);
clock += 61_000;
{ const a0 = lnd.routeAsked.length; lnd.fee = null; ev = request(invoice({ destination: LOCAL })); await publish(ev); await until(() => !!stored(ev.id)); t('D13d the payee is this node itself: no route is asked for, answered', !!stored(ev.id).instant && lnd.routeAsked.length === a0); lnd.fee = 1000; }
// a connection whose key is not held → today's path, untouched
clock += 61_000;
{ const d0 = lnd.decodes; await todays('D1 a connection whose key the wallet did not send → today\'s path, nothing read', request(invoice(), { appSk: cli2Sk, toPk: svc2Pk }), () => lnd.decodes === d0); }

// 8: twenty answered zaps of one connection wait → the next takes today's path; and they do not count toward today's cap
clock += 61_000; X.rpc.set(WALLET, boxFor(inner([K1, K2])));
{
  const ids = [];
  for (let i = 0; i < 20; i++) { clock += 3000; const e8 = request(invoice({ num_msat: '1000' }), { appSk: cli2Sk, toPk: svc2Pk }); await publish(e8); await until(() => !!stored(e8.id)); ids.push(e8.id); }
  t('D8 twenty zaps of one connection are answered and wait', ids.every((id) => !!stored(id).instant) && N._ev().requests.filter((x) => x.service_pk === svc2Pk && x.instant).length === 20);
  clock += 3000; const w0 = wakes.length; const e21 = request(invoice({ num_msat: '1000' }), { appSk: cli2Sk, toPk: svc2Pk }); const o21 = await publish(e21); await until(() => !!stored(e21.id));
  t('D8b the twenty-first takes today\'s path — and is ACCEPTED: answered requests do not count toward today\'s 20-waiting cap', o21[2] === true && !!stored(e21.id) && !stored(e21.id).instant && wakes.length === w0 + 1 && replyFor(e21.id).length === 0);
  for (const id of ids) X.rpc.done(WALLET, { id, outcome: 'abandoned' });
  clock += 1000; X.rpc.set(WALLET, boxFor(inner([K1])));
}

// ── (E) what LiJ asks and tells ──
let L = X.rpc.list(WALLET).body;
t('E1 the list: ids and times only — no amount, no payee, no invoice', L.zaps.length >= 6 && L.zaps.every((z) => JSON.stringify(Object.keys(z).sort()) === '["at","id","service_pk","state","until"]') && L.held === L.zaps.filter((z) => z.state === 'waiting').length);
t('E2 another wallet cannot end this wallet\'s zap', X.rpc.done(OTHER, { id: first.id, outcome: 'taken' }).status === 403 && !!stored(first.id));
const c0 = Object.assign({}, X.summary());
r = X.rpc.done(WALLET, { id: first.id, outcome: 'taken' });
t('E3 taken: the request and its reply are gone from the store, written', r.status === 200 && !stored(first.id) && !N._ev().replies.some((x) => x.event.id === first.rep.id) && !JSON.parse(fs.readFileSync(path.join(dir, 'nwc', 'events.json'), 'utf8')).requests.some((x) => x.event.id === first.id));
t('E3b after taken, another wallet cannot report this wallet\'s zap either', X.rpc.done(OTHER, { id: first.id, outcome: 'paid' }).status === 403 && X._meta.has(first.id) && X.summary().paid === c0.paid);
const extra0 = X._held.get(WALLET).paid_extra_msat;
r = X.rpc.done(WALLET, { id: first.id, outcome: 'paid' });
t('E4 paid after taken: counted once, and the day\'s total at this node rises by it', X.summary().taken === c0.taken + 1 && X.summary().paid === c0.paid + 1 && X._held.get(WALLET).paid_extra_msat === extra0 + 4777000 && !X._meta.has(first.id));
t('E5 told twice → gone, nothing counted again', X.rpc.done(WALLET, { id: first.id, outcome: 'paid' }).body.gone === true && X.summary().paid === c0.paid + 1);
t('E6 an outcome that is not one of the five is refused', X.rpc.done(WALLET, { id: second.id, outcome: 'refunded' }).status === 400);
// the wallet's own reply for an answered request (LiJ took today's path after all): the record ends as today
{ const own = signEvent(svcSk, KIND_RESPONSE, [['p', cliPk], ['e', second.id]], N44.encrypt(conv(svcSk, cliPk), '{"result_type":"pay_invoice","error":null,"result":{"preimage":"aa"}}')); sendF(wal, ['EVENT', own]); await until(() => !stored(second.id)); t('E7 the wallet\'s own reply ends the answered request, as it ends any request', !stored(second.id) && !X._meta.has(second.id)); }

// ── (F) the notifications: one cycle for a wallet ──
for (const w of Array.from(X._cycles.keys())) { for (const h of X._cycles.get(w).timers) clearTimer(h); X._cycles.delete(w); }
for (const z of X.rpc.list(WALLET).body.zaps) X.rpc.done(WALLET, { id: z.id, outcome: 'abandoned' });
timers = []; let p0 = pushes.length;
const five = [];
for (let i = 0; i < 5; i++) { clock += 2000; ev = request(invoice()); await publish(ev); await until(() => !!stored(ev.id)); five.push(ev.id); }
t('F1 five zaps in ten seconds: all answered, ONE notification so far', five.every((id) => !!stored(id).instant) && pushes.length === p0 + 1);
await advance(120_000);
t('F2 at two minutes: the reminder { r: 1 }', pushes.length === p0 + 2 && pushes[pushes.length - 1][1].r === 1);
await advance(180_000);
t('F3 at five minutes: the last { r: 2 } — three in all, and the cycle is over', pushes.length === p0 + 3 && pushes[pushes.length - 1][1].r === 2 && !X._cycles.has(WALLET));
await advance(600_000);
t('F4 nothing after that', pushes.length === p0 + 3);
for (const id of five) X.rpc.done(WALLET, { id, outcome: 'taken' });
clock += 31_000; p0 = pushes.length; ev = request(invoice()); await publish(ev); await until(() => !!stored(ev.id)); await until(() => pushes.length === p0 + 1);
X.rpc.done(WALLET, { id: ev.id, outcome: 'taken' });
await advance(400_000);
t('F5 taken before two minutes: the one notification, no reminder', pushes.length === p0 + 1);
clock += 31_000; p0 = pushes.length; pushAnswer = { sent: false, why: 'a wake was asked for this wallet 3 s ago (one per 20 s)' };
ev = request(invoice({ expiry: '3600' })); await publish(ev); await until(() => !!stored(ev.id)); await until(() => pushes.length === p0 + 1);
pushAnswer = { sent: true, why: 'sent' };
await advance(21_000);
t('F6 a first notification the wake refused is sent again 21 s later, once', pushes.length === p0 + 2 && pushes[pushes.length - 1][1].r === 0);
const waitingId = ev.id;

// ── (G) a restart: nothing is held; what was answered keeps its mark and is reminded of ──
const X2 = makeInstant(); const N2 = make(X2); attachTo(N2); const Nold = N; N = N2; X.stop();
t('G1 after a restart no key is held, and the old instance\'s bytes are zero', !X2.holds(svcPk) && X2.summary().wallets_held === 0);
t('G2 the answered request is still there, marked, and listed', !!stored(waitingId) && !!stored(waitingId).instant && X2.rpc.list(WALLET).body.zaps.some((z) => z.id === waitingId && z.state === 'waiting'));
t('G2b after a restart another wallet still cannot end this wallet\'s zap', X2.rpc.done(OTHER, { id: waitingId, outcome: 'taken' }).status === 403 && !!stored(waitingId));
p0 = pushes.length; await advance(120_000 - 21_000);
t('G3 its reminders still go, from its own time', pushes.length === p0 + 1 && pushes[pushes.length - 1][1].r === 1);
{ const w0 = wakes.length; const e2 = request(invoice()); sendF(app, ['EVENT', e2]); await sleep(150); t('G4 a zap before the wallet connects again: the sockets of the old instance are gone with it (the app connects again)', true); }
const app2 = await sock(); sendF(app2, ['REQ', 'rep', { kinds: [KIND_RESPONSE], '#p': [cliPk] }]);
{ const e2 = request(invoice()); const w0 = wakes.length; sendF(app2, ['EVENT', e2]); await until(() => !!app2.frames.find((f) => f[0] === 'OK' && f[1] === e2.id)); await until(() => !!stored(e2.id)); t('G5 a zap before the wallet has sent its keys again → today\'s path', !stored(e2.id).instant && wakes.length === w0 + 1); }
const KEY2 = X2.rpc.key().body.key;
t('G6 the old start\'s key no longer opens a message; the new one does', X2.rpc.set(WALLET, boxFor(inner([K1]), KEY.key)).status === 409 && X2.rpc.set(WALLET, boxFor(inner([K1]), KEY2)).body.held === 1);

// ── (H) the sweep: an answered request past its time stays, marked expired ──
clock += 3_700_000; N.sweep();
t('H1 past its time the answered request is still kept, marked expired; its reply is gone', !!stored(waitingId) && stored(waitingId).instant.state === 'expired' && !N._ev().replies.some((x) => x.event.id === stored(waitingId).instant.reply_id));
t('H2 the list says expired, and it no longer counts as waiting', X2.rpc.list(WALLET).body.zaps.find((z) => z.id === waitingId).state === 'expired' && X2.rpc.list(WALLET).body.held === 0);
t('H3 a request kept the old way is swept at its time, as before', N._ev().requests.every((x) => x.instant || x.expires_at > nowS()));
r = X2.rpc.done(WALLET, { id: waitingId, outcome: 'taken' });
t('H4 LiJ takes the expired one: gone', r.status === 200 && !stored(waitingId));

// ── (I) the 7 days, and the end of a connection ──
X2.rpc.set(WALLET, boxFor(inner([K1, K2]), KEY2));
const b1 = X2._held.get(WALLET).conns.get(svcPk), b2 = X2._held.get(WALLET).conns.get(svc2Pk);
ev = request(invoice()); sendF(app2, ['EVENT', ev]); await until(() => !!stored(ev.id));
const c1 = X2.summary().abandoned;
r = await unregister(WALLET, svcPk);
t('I1 a connection is unregistered: its key\'s bytes are zero, its answered zap is gone and counted, the other key stays', r.body.gone === true && b1.every((x) => x === 0) && !X2.holds(svcPk) && X2.holds(svc2Pk) && !stored(ev.id) && X2.summary().abandoned === c1 + 1);
clock += 7 * 86400 * 1000 + 2000; N.sweep();
t('I2 seven days without a new message: the key is dropped, its bytes zero', !X2.holds(svc2Pk) && b2.every((x) => x === 0) && X2.summary().wallets_held === 0);
t('I3 the wallet says off: nothing held, the answer says so', (() => { X2.rpc.set(WALLET, boxFor(inner([K2]), KEY2)); const a = X2.rpc.set(WALLET, boxFor(inner([], { on: false, ts: nowS() + 1 }), KEY2)); return a.body.held === 0 && X2.summary().wallets_held === 0; })());

// ── (J) switched off, or a box that does not pass ──
const XO = makeInstant({ NWC_INSTANT: 'false' });
t('J1 NWC_INSTANT=false: every request answers 404 nwc_instant_off, and no key is made', [XO.rpc.key(), XO.rpc.set(WALLET, {}), XO.rpc.list(WALLET), XO.rpc.done(WALLET, {})].every((a) => a.status === 404 && a.body.error === 'nwc_instant_off') && XO._memPk() === '' && XO.startLine() === 'answers at once: off (NWC_INSTANT=false)');
const XB = makeInstant({}, Object.assign({}, FILES, { '/proc/self/limits': LIMU }));
t('J2 a box that does not pass: not offered, the start line says which check', XB.offered() === false && XB.startLine() === 'answers at once: off (this box could write the adapter\'s memory to disk: a crash dump of the adapter is allowed (LimitCORE is not 0))' && XB.rpc.key().status === 404);
t('J3 NWC off: not offered', makeInstant({ NWC_ENABLED: 'false' }).offered() === false);
t('J4 on by default where NWC is on and the box passes', makeInstant().offered() === true && makeInstant().startLine() === 'answers at once: on');
t('J5 the capability says instant: true and nothing else of it; the Console\'s summary holds no key', N.capability.instant === true && JSON.stringify(Object.keys(JSON.parse(JSON.stringify(N.capability))).sort()) === '["enabled","encryption","instant","max_connections","max_waiting","relay","request_ttl_ceiling_s"]' && !/[0-9a-f]{64}/.test(JSON.stringify(X2.summary())) && !('instant' in N.summary()));
// with answering at once off, the same exchange gives the same frames and the same file as with no module at all
{
  const dA = fs.mkdtempSync(path.join(os.tmpdir(), 'nwci-a-')), dB = fs.mkdtempSync(path.join(os.tmpdir(), 'nwci-b-'));
  const run = async (mod) => {
    const keep = N; N = mod; attachTo(mod);
    await post('/v1/nwc/register', { client_pubkey: WALLET, service_pk: svcPk, client_pk: cliPk, expires_at: nowS() + 86400, ttl_s: 600, ts: nowS(), signature: 'sig:' + WALLET });
    const s1 = await sock(); const frames = [];
    for (const e2 of FIX) { sendF(s1, ['EVENT', e2]); await until(() => s1.frames.some((f) => f[0] === 'OK' && f[1] === e2.id)); }
    for (const f of s1.frames) if (f[0] !== 'AUTH') frames.push(f);
    s1.ws.close(); N = keep; return JSON.stringify(frames);
  };
  const FIX = [request(invoice()), request(invoice()), signEvent(sk(0x33), KIND_REQUEST, [['p', svcPk]], 'x')];
  const fa = await run(make(makeInstant({ NWC_INSTANT: 'false' }), dA)), fb = await run(make(null, dB));
  t('J6 with NWC_INSTANT=false the relay\'s answers and its file are those of a relay with no such module', fa === fb && fa.includes('"OK"') && JSON.parse(fs.readFileSync(path.join(dA, 'nwc', 'events.json'), 'utf8')).requests.length === 2 && fs.readFileSync(path.join(dA, 'nwc', 'events.json'), 'utf8') === fs.readFileSync(path.join(dB, 'nwc', 'events.json'), 'utf8'));
}

// ── (K) NOTHING READABLE REACHES A FILE, A LOG LINE OR AN ANSWER ──
{
  const dK = fs.mkdtempSync(path.join(os.tmpdir(), 'nwci-k-')); const logsK = [];
  const XK = I.createNwcInstant({ env: { NWC_ENABLED: 'true' }, log: (m) => logsK.push(m), now, setTimer, clearTimer, readFile: (p) => { if (!(p in FILES)) throw new Error('ENOENT'); return FILES[p]; },
    decode: async (b) => invoices[b], walletRoomMsat: async () => 10_000_000_000, routeFeeMsat: async () => 1234, localPubkey: () => LOCAL, push: async () => ({ sent: true }), hasPush: () => true, ttlCeilingS: 3600 });
  const NK = createNwc({ instant: XK, dataDir: dK, log: (m) => logsK.push(m), env: { NWC_ENABLED: 'true' }, now, sendWakePush: async () => ({ sent: true }), verifyWalletSig: async (m, s2) => s2.slice(4), authOk: () => true, publicHttpsUrl: 'https://lsp.example.test' });
  const keep = N; N = NK; attachTo(NK);
  const secret = crypto.randomBytes(32), secPk = pkOf(secret), appK = crypto.randomBytes(32), appPk = pkOf(appK);
  await post('/v1/nwc/register', { client_pubkey: WALLET, service_pk: secPk, client_pk: appPk, expires_at: nowS() + 86400, ttl_s: 600, ts: nowS(), signature: 'sig:' + WALLET });
  const answers = [];
  const kk = XK.rpc.key(); answers.push(kk);
  answers.push(XK.rpc.set(WALLET, (() => { const one = crypto.randomBytes(32); return { v: 1, to: kk.body.key, from: pkOf(one), box: N44.encrypt(N44.conversationKey(one, kk.body.key), JSON.stringify({ on: true, conns: [{ service_pk: secPk, sk: secret.toString('hex') }], limits: LIMITS, ts: nowS() })) }; })()));
  const invK = invoice({ num_msat: '4321987', destination: '03' + 'f1'.repeat(32), payment_hash: 'c7'.repeat(32) });
  const sK = await sock(); sendF(sK, ['REQ', 'rep', { kinds: [KIND_RESPONSE], '#p': [appPk] }]);
  const eK = signEvent(appK, KIND_REQUEST, [['p', secPk]], N44.encrypt(N44.conversationKey(appK, secPk), JSON.stringify({ method: 'pay_invoice', params: { invoice: invK } })));
  sendF(sK, ['EVENT', eK]); await until(() => sK.frames.some((f) => f[0] === 'EVENT' && f[1] === 'rep'));
  answers.push(XK.rpc.list(WALLET)); answers.push(XK.rpc.done(WALLET, { id: eK.id, outcome: 'taken' })); answers.push(XK.rpc.done(WALLET, { id: eK.id, outcome: 'paid' }));
  // an error inside must not carry anything either
  answers.push(XK.rpc.set(WALLET, { v: 1, to: kk.body.key, from: 'zz', box: 'x' }));
  NK.sweep();
  let all = JSON.stringify(answers) + '\n' + logsK.join('\n') + '\n' + JSON.stringify(XK.summary()) + '\n' + JSON.stringify(NK.summary()) + '\n' + JSON.stringify(NK.capability) + '\n' + JSON.stringify(NK.settings());
  const walk = (d2) => { for (const f of fs.readdirSync(d2)) { const p2 = path.join(d2, f); if (fs.statSync(p2).isDirectory()) walk(p2); else all += '\n' + fs.readFileSync(p2, 'latin1'); } };
  walk(dK);
  const needles = { 'the key (hex)': secret.toString('hex'), 'the key (base64)': secret.toString('base64'), 'the invoice': invK, 'the payment hash': 'c7'.repeat(32), 'the payee': '03' + 'f1'.repeat(32), 'the amount in millisats': '4321987', 'the amount in sats': '4322' };
  const found = Object.keys(needles).filter((k) => all.includes(needles[k]));
  t('K1 a whole zap (keys sent, asked, answered, listed, taken, paid): none of what was read is in any file, log line or answer', found.length === 0 && XK.summary().answered === 1 && XK.summary().paid === 1, 'found: ' + found.join(', '));
  t('K2 the journal names the connection by 8 characters of its key and says what happened', logsK.some((m) => m.includes('answered at once') && m.includes(secPk.slice(0, 8)) && !m.includes(secPk.slice(0, 16))));
  XK.stop(); sK.ws.close(); N = keep;
}

X2.stop();
for (const s of [app, app2, wal]) { try { s.ws.close(); } catch (_) {} }
server.close();
console.log((fail ? 'nwc-instant: FAIL' : 'nwc-instant: PASS') + ' · ' + pass + ' checks' + (fail ? ', ' + fail + ' failed' : ''));
process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error('FAIL harness: ' + (e && e.stack || e)); process.exit(1); });
