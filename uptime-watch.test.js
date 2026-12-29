'use strict';
// uptime-watch.test.js (0.163.0): providers check each other — the rules and the arithmetic of uptime-watch.js.
const crypto = require('crypto');
const U = require('./uptime-watch');
let pass = 0, fail = 0;
const t = (name, ok, extra) => { if (ok) pass++; else { fail++; console.log('FAIL ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); } };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const PK = (c) => '02' + String(c).repeat(64).slice(0, 64);
const OWN = PK('a'), B = PK('b'), C = PK('c');
const T0 = Date.UTC(2026, 11, 29, 12, 0, 0), DAY = 86400000;
const rec = (k, name) => ({ pubkey: k, name, endpoint: 'https://' + name + '.example', wss_url: 'wss://ws-' + name + '.example' });

(async () => {
  // c1 — which addresses are asked
  t('c1 a provider with an https web address and a wss Lightning address', eq(U.targets(rec(B, 'bee')), { web: 'https://bee.example/health', ln: 'wss://ws-bee.example' }));
  t('c1 a trailing slash is not doubled', U.targets({ endpoint: 'https://bee.example/', wss_url: 'wss://ws-bee.example' }).web === 'https://bee.example/health');
  t('c1 not https, not wss, missing, or with a name and password: not asked', [{ endpoint: 'http://bee.example', wss_url: 'wss://w.example' }, { endpoint: 'https://bee.example', wss_url: 'ws://w.example' }, { endpoint: 'https://bee.example' }, { wss_url: 'wss://w.example' }, {}, null, { endpoint: 'https://u:p@bee.example', wss_url: 'wss://w.example' }, { endpoint: 'not an address', wss_url: 'wss://w.example' }].every((r) => U.targets(r) === null));
  t('c1 an address inside a private network is not asked', ['localhost', 'box.local', 'x.internal', 'nas.lan', '10.0.0.5', '127.0.0.1', '192.168.1.20', '172.16.0.1', '172.31.255.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', 'intranet', '::1', 'fe80::1', '999.1.1.1'].every((h) => U.privateHost(h) === true)
    && ['bee.example', '8.8.8.8', '172.15.0.1', '172.32.0.1', '100.63.0.1', '192.169.0.1'].every((h) => U.privateHost(h) === false));
  t('c1 a resolved number inside a private network or on this machine', ['127.0.0.1', '10.1.2.3', '192.168.0.9', '::1', '::', 'fe80::1', 'febf::1', 'fc00::1', 'fd12:3456::1', '::ffff:192.168.1.1', '::ffff:127.0.0.1', '', 'fe80::1%eth0'].every((a) => U.privateIp(a) === true)
    && ['8.8.8.8', '203.0.113.7', '2606:4700::6810:1', '2001:db8::1', '::ffff:8.8.8.8', 'fec0::1'].every((a) => U.privateIp(a) === false));
  t('c1 a private address in either place refuses the record', U.targets({ endpoint: 'https://192.168.1.20', wss_url: 'wss://w.example' }) === null && U.targets({ endpoint: 'https://bee.example', wss_url: 'wss://10.0.0.5' }) === null);

  // c2 — whom this box asks
  const list0 = [rec(C, 'sea'), rec(OWN, 'own'), rec(B, 'bee'), rec(B, 'bee-again'), { pubkey: PK('d'), endpoint: 'http://dee.example', wss_url: 'wss://w.example' }, { pubkey: 'nonsense' }, null];
  t('c2 every listed provider but itself, once each, in key order, with two usable addresses', eq(U.peers(list0, OWN).map((p) => p.pubkey), [B, C]) && U.peers(list0, OWN.toUpperCase()).length === 2 && U.peers(null, OWN).length === 0);
  const many = []; for (let i = 0; i < 60; i++) many.push(rec('02' + String(i).padStart(64, '0'), 'n' + i));
  t('c2 at most 40 in one run', U.peers(many, OWN).length === U.MAX_PEERS && U.MAX_PEERS === 40);

  // c3 — the counts
  let s = U.apply(null, [{ pubkey: B, web: true, ln: true }, { pubkey: C, web: true, ln: false }], T0);
  t('c3 one run: asked once each; answered only where both answered', eq(s.p[B].d, { '2026-12-29': [1, 1] }) && eq(s.p[C].d, { '2026-12-29': [1, 0] }) && s.p[B].last_ok_ms === T0 && s.p[C].last_ok_ms === 0 && s.p[C].last_ms === T0 && s.p[B].since_ms === T0);
  s = U.apply(s, [{ pubkey: B, web: false, ln: true }, { pubkey: C, web: true, ln: true }], T0 + 600000);
  t('c3 a second run the same day adds to the day', eq(s.p[B].d, { '2026-12-29': [2, 1] }) && eq(s.p[C].d, { '2026-12-29': [2, 1] }) && s.p[B].last_ok_ms === T0 && s.p[B].last_ms === T0 + 600000 && s.p[B].since_ms === T0);
  s = U.apply(s, [{ pubkey: B, web: true, ln: true }], T0 + DAY);
  t('c3 the next day is a day of its own', eq(Object.keys(s.p[B].d), ['2026-12-29', '2026-12-30']) && eq(s.p[B].d['2026-12-30'], [1, 1]));
  const late = U.apply(JSON.parse(JSON.stringify(s)), [{ pubkey: B, web: true, ln: true }], T0 + 30 * DAY);   // a copy: apply changes the value it is handed
  t('c3 a day older than 30 days is dropped, and a provider with no day left is dropped', !late.p[B].d['2026-12-29'] && !!late.p[B].d['2026-12-30'] && late.p[C] === undefined);
  t('c3 a result without a proper key counts nothing', eq(U.apply(null, [{ pubkey: 'x', web: true, ln: true }, null], T0).p, {}));
  t('c3 a kept value that cannot be read starts anew', eq(U.apply('not json', [], T0).p, {}) && U.parse('{"v":2,"p":{}}') === null && U.parse(null) === null);

  // c4 — the report's text
  const seen = U.seenOf(s, T0 + DAY);
  t('c4 what was seen: keys and days in order, numbers only', eq(Object.keys(seen), [B, C]) && eq(seen[B], { since_ms: T0, last_ms: T0 + DAY, last_ok_ms: T0 + DAY, d: { '2026-12-29': [2, 1], '2026-12-30': [1, 1] } }));
  t('c4 answered is never given as more than asked; a day with nothing asked is left out', eq(U.seenOf({ v: 1, p: { [B]: { d: { '2026-12-29': [2, 9], '2026-12-30': [0, 0] }, since_ms: 1, last_ms: 2, last_ok_ms: 2 } } }, T0 + DAY)[B].d, { '2026-12-29': [2, 2] }));
  const canon = U.canon(seen);
  t('c4 the canonical form', canon === B + '=' + T0 + ',' + (T0 + DAY) + ',' + (T0 + DAY) + '|2026-12-29:2:1,2026-12-30:1:1;' + C + '=' + T0 + ',' + (T0 + 600000) + ',' + (T0 + 600000) + '|2026-12-29:2:1', canon);
  const shuffled = {}; shuffled[C] = { last_ok_ms: seen[C].last_ok_ms, d: seen[C].d, last_ms: seen[C].last_ms, since_ms: seen[C].since_ms }; shuffled[B] = { d: { '2026-12-30': [1, 1], '2026-12-29': [2, 1] }, since_ms: T0, last_ms: T0 + DAY, last_ok_ms: T0 + DAY };
  t('c4 the same text whatever order the report\'s fields came in', U.canon(shuffled) === canon);
  const text = U.signedText(OWN.toUpperCase(), T0 + DAY, seen);
  t('c4 the signed text: the name, the reporter, the time, the fingerprint of what was seen', text === 'lijox-uptime:v1:' + OWN + ':' + (T0 + DAY) + ':' + crypto.createHash('sha256').update(canon, 'utf8').digest('hex'));
  const seen2 = JSON.parse(JSON.stringify(seen)); seen2[B].d['2026-12-29'][1] = 2;
  t('c4 one count changed changes the text', U.signedText(OWN, T0 + DAY, seen2) !== text && U.signedText(OWN, T0 + DAY + 1, seen) !== text && U.signedText(B, T0 + DAY, seen) !== text);

  // the stand-ins for a run
  const mk = (o) => {
    const w = { saved: [], signed: [], asked: [], logs: [], clock: o.t || T0 };
    const dns = Object.assign({ 'own.example': ['203.0.113.7'], 'ws-own.example': ['203.0.113.7'], 'reg-home.example': ['203.0.113.7'], 'reg-far.example': ['198.51.100.9'], 'bee.example': ['192.0.2.11'], 'ws-bee.example': ['192.0.2.11'], 'sea.example': ['192.0.2.12'], 'ws-sea.example': ['192.0.2.12'] }, o.dns || {});
    w.watch = U.createWatch({
      ownKey: () => (o.ownKey === undefined ? OWN : o.ownKey), ownHosts: () => o.ownHosts || ['https://own.example', 'wss://ws-own.example'],
      registries: () => o.registries || ['https://reg-far.example'], getList: async (r) => { w.asked.push('list ' + r); const g = (o.lists || {})[r]; if (g === 'throw') throw new Error('down'); return g === undefined ? [rec(OWN, 'own'), rec(B, 'bee'), rec(C, 'sea')] : g; },
      resolve: async (h) => { if (o.noDns) throw new Error('no dns'); const a = dns[h]; return typeof a === 'function' ? a() : (a || []); },
      checkWeb: async (u) => { w.asked.push('web ' + u); const v = (o.web || {})[u]; if (v === 'throw') throw new Error('x'); return v === undefined ? true : v; },
      checkLn: async (u) => { w.asked.push('ln ' + u); const v = (o.ln || {})[u]; return v === undefined ? true : v; },
      sign: async (text) => { w.signed.push(text); if (o.noSign) throw new Error('lnd is away'); return 'sig(' + text.length + ')'; },
      load: () => (o.kept === undefined ? null : o.kept), save: (x) => { w.saved.push(x); }, now: () => w.clock, log: (l) => w.logs.push(l), on: o.on,
    });
    return w;
  };

  // c5 — a counted run
  let w = mk({ web: { 'https://sea.example/health': false } });
  let r = await w.watch.run();
  t('c5 a run with a registry elsewhere: counted — one provider answered, one did not', r.counted === true && r.asked === 2 && r.answered === 1 && r.why === '' && /reg-far\.example/.test(r.witness), r);
  t('c5 each other provider is asked its web address and its Lightning address, once; this box is not asked', eq(w.asked.slice().sort(), ['list https://reg-far.example', 'ln wss://ws-bee.example', 'ln wss://ws-sea.example', 'web https://bee.example/health', 'web https://sea.example/health']));
  t('c5 the counts are written once', w.saved.length === 1 && eq(JSON.parse(w.saved[0]).p[B].d, { '2026-12-29': [1, 1] }) && eq(JSON.parse(w.saved[0]).p[C].d, { '2026-12-29': [1, 0] }));
  let a = w.watch.answer();
  t('c5 the report: this node, the time, what was seen, signed once over its text', a.v === 1 && a.reporter === OWN && a.at_ms === T0 && a.every_s === 600 && a.days === 30 && eq(Object.keys(a.seen), [B, C]) && w.signed.length === 1 && w.signed[0] === U.signedText(OWN, T0, a.seen) && a.signature === 'sig(' + w.signed[0].length + ')');
  t('c5 a request for the report signs nothing', (w.watch.answer(), w.watch.answer(), w.signed.length === 1));
  w.clock = T0 + 600000; r = await w.watch.run();
  t('c5 the next run adds to the same day and signs the new report', r.counted && eq(w.watch.answer().seen[B].d, { '2026-12-29': [2, 2] }) && w.signed.length === 2 && w.watch.answer().at_ms === T0 + 600000 && w.saved.length === 2);

  // c6 — this box cut off, with everything near it still answering through the router
  w = mk({ registries: ['https://reg-home.example'], dns: { 'bee.example': ['203.0.113.7'], 'sea.example': ['192.0.2.12'] }, web: { 'https://sea.example/health': false }, ln: { 'wss://ws-sea.example': false } });
  r = await w.watch.run();
  t('c6 the registry on this box answers, a node behind the same router answers, the one elsewhere does not: THE RUN IS DROPPED', r.counted === false && r.asked === 2 && /cut off/.test(r.why) && w.saved.length === 0 && eq(w.watch.state().p, {}) && w.signed.length === 0, r);
  t('c6 with nothing counted the report is the empty, unsigned one', eq(w.watch.answer(), { v: 1, reporter: OWN, at_ms: 0, every_s: 600, days: 30, seen: {}, signature: '' }));
  // c7 — no names resolve at all
  w = mk({ noDns: true, lists: { 'https://reg-far.example': 'throw' }, web: { 'https://bee.example/health': false, 'https://sea.example/health': false }, ln: { 'wss://ws-bee.example': false, 'wss://ws-sea.example': false } });
  r = await w.watch.run();
  t('c7 no registry answers and none was read before: nothing is asked of anybody', r.counted === false && r.asked === 0 && /no registry gave its list/.test(r.why) && w.asked.filter((x) => /^(web|ln) /.test(x)).length === 0);
  // a list read earlier is used for a day
  const lists = { 'https://reg-far.example': undefined };
  w = mk({ lists });
  await w.watch.run(); lists['https://reg-far.example'] = null; w.clock = T0 + 3600000; w.asked.length = 0;
  r = await w.watch.run();
  t('c7 no registry answers now: the list read an hour ago is used; a provider elsewhere that answers makes the run count', r.counted === true && /the provider/.test(r.witness) && w.asked.filter((x) => /^web /.test(x)).length === 2, r);
  w.clock = T0 + 26 * 3600000; r = await w.watch.run();
  t('c7 a list older than a day is not used', r.counted === false && /none was read in the last day/.test(r.why));

  // c8 — the registry is on this box; a provider elsewhere is the proof
  w = mk({ registries: ['https://reg-home.example'] });
  r = await w.watch.run();
  t('c8 the only registry is on this box; a provider elsewhere answers: counted', r.counted === true && r.answered === 2 && /the provider/.test(r.witness));
  w = mk({ registries: ['https://own.example'] });
  t('c8 a registry under one of this box\'s own names is this box', (r = await w.watch.run(), r.counted === true && /the provider/.test(r.witness)));
  // c9 — two registries: the first on this box, the second elsewhere; every provider is down
  w = mk({ registries: ['https://reg-home.example', 'https://reg-far.example'], web: { 'https://bee.example/health': false, 'https://sea.example/health': 'throw' }, ln: { 'wss://ws-bee.example': false, 'wss://ws-sea.example': false } });
  r = await w.watch.run();
  t('c9 the registry elsewhere answered, no provider did: counted, and the two are recorded as not answering', r.counted === true && r.answered === 0 && /reg-far\.example/.test(r.witness) && eq(w.watch.state().p[B].d, { '2026-12-29': [1, 0] }) && eq(w.watch.state().p[C].d, { '2026-12-29': [1, 0] }) && eq(w.asked.filter((x) => /^list /.test(x)), ['list https://reg-home.example', 'list https://reg-far.example']));
  w = mk({ registries: ['https://reg-far.example', 'https://reg-home.example'] });
  await w.watch.run();
  t('c9 once a registry elsewhere has answered, no further registry is asked', eq(w.asked.filter((x) => /^list /.test(x)), ['list https://reg-far.example']));
  // a registry on this machine or inside the private network is no proof, whatever this box's own names resolve to
  w = mk({ registries: ['https://127.0.0.1:7005', 'https://192.168.1.5:7005', 'https://reg-lan.example'], lists: { 'https://127.0.0.1:7005': [rec(OWN, 'own'), rec(B, 'bee')], 'https://192.168.1.5:7005': [rec(OWN, 'own'), rec(B, 'bee')], 'https://reg-lan.example': [rec(OWN, 'own'), rec(B, 'bee')] }, dns: { '127.0.0.1': ['127.0.0.1'], '192.168.1.5': ['192.168.1.5'], 'reg-lan.example': ['10.0.0.8'], 'bee.example': ['fd00::5'] } });
  r = await w.watch.run();
  t('c9 a registry on this machine, one inside the private network, one whose name resolves to a private number, and a provider at a local IPv6 number: no proof — dropped', r.counted === false && /cut off/.test(r.why) && w.asked.filter((x) => /^list /.test(x)).length === 3, r);
  w = mk({ registries: ['https://reg-home.example'], dns: { 'bee.example': ['2606:4700::6810:1', '104.21.5.5'] }, web: { 'https://sea.example/health': false }, ln: { 'wss://ws-sea.example': false } });
  r = await w.watch.run();
  t('c9 a provider that answers from public numbers, IPv6 among them, is proof', r.counted === true && /the provider/.test(r.witness), r);
  // a name that stands for no number is no proof
  w = mk({ registries: ['https://reg-nowhere.example'], lists: { 'https://reg-nowhere.example': [rec(OWN, 'own'), rec(B, 'bee')] }, dns: { 'bee.example': [] }, web: {}, ln: {} });
  r = await w.watch.run();
  t('c9 an answer from a name that resolves to nothing is no proof', r.counted === false && /cut off/.test(r.why));

  // c10 — the switch
  w = mk({ on: false });
  r = await w.watch.run();
  t('c10 switched off: nothing is asked, nothing kept, and the report says off', r.counted === false && r.why === 'switched off' && w.asked.length === 0 && eq(w.watch.answer(), { v: 1, reporter: OWN, off: true }) && w.watch.status().on === false);
  // c11 — no key yet; no other provider; two runs at once
  w = mk({ ownKey: '' });
  t('c11 before this node\'s key is known nothing runs', (r = await w.watch.run(), r.counted === false && /public key/.test(r.why) && w.asked.length === 0 && w.watch.answer().reporter === ''));
  w = mk({ lists: { 'https://reg-far.example': [rec(OWN, 'own')] } });
  r = await w.watch.run();
  t('c11 alone on the list: nothing to ask; the report is signed, empty', r.counted === false && /no other provider/.test(r.why) && eq(w.watch.answer().seen, {}) && w.watch.answer().signature !== '' && w.saved.length === 0);
  w = mk({});
  const both = await Promise.all([w.watch.run(), w.watch.run()]);
  t('c11 a run that starts while one is under way does nothing', w.asked.filter((x) => /^list /.test(x)).length === 1 && both.some((x) => x.counted === true));
  // c12 — what was kept is read at the start
  w = mk({ kept: JSON.stringify(s), t: T0 + DAY });
  r = await w.watch.run();
  t('c12 the kept counts are read at the start and added to', eq(w.watch.state().p[B].d, { '2026-12-29': [2, 1], '2026-12-30': [2, 2] }) && w.watch.status().peers === 2);
  w = mk({ kept: '{broken' });
  t('c12 a kept file that cannot be read starts anew', eq(w.watch.state().p, {}));
  // c13 — the signer is away
  w = mk({ noSign: true });
  r = await w.watch.run();
  t('c13 LND cannot sign: the counts are kept, the report stays unsigned, and the log says so', r.counted === true && w.saved.length === 1 && w.watch.answer().signature === '' && eq(w.watch.answer().seen, {}) && w.logs.some((l) => /could not be signed/.test(l)) && w.watch.status().signed === false);
  // c14 — names
  t('c14 the name of an address', U.hostOf('https://Bee.Example:8443/x') === 'bee.example' && U.hostOf('wss://ws-bee.example') === 'ws-bee.example' && U.hostOf('bee.example') === 'bee.example' && U.hostOf('') === '' && U.hostOf('::::') === '');

  // c15 — a name service that gives another number at every ask
  let nth = 0; const turn = () => ['203.0.113.' + (10 + (nth++))];
  w = mk({ ownHosts: ['https://own.example', 'wss://ws-own.example', 'https://reg-own.example'], registries: ['https://reg-own.example'], dns: { 'own.example': turn, 'ws-own.example': turn, 'reg-own.example': turn },
    web: { 'https://bee.example/health': false, 'https://sea.example/health': false }, ln: { 'wss://ws-bee.example': false, 'wss://ws-sea.example': false } });
  r = await w.watch.run();
  t('c15 a registry under one of this box\'s own names is this box even when the name service gives another number at every ask', r.counted === false && r.asked === 2 && w.saved.length === 0, r);

  console.log(fail ? `\n${pass} passed, ${fail} failed` : `PASS · uptime-watch (c1–c15, ${pass})`);
  process.exit(fail ? 1 : 0);
})();
