// 0.154.0 (S78 Tue 2026-12-15 — the operator's words of 12-14 "let's update channel leases to 180 days, all open channels
// get a new start", and his "Yes" of 12-15): THE LEASE'S TERM IS 180 DAYS BY DEFAULT, AND A NEW START IS ASKED FOR ON THE BOX.
//   node lease-new-start.test.js
// lease-new-start.js is run as it is. The adapter's own lease cycle (`leaseCycle`), its term (`leaseTtlDays`) and the
// part that takes the box's request (`leaseNewStartLook`) are read from lij-adapter.js and run with stand-ins for LND,
// for the close by force and for the files — so "a channel silent for 400 days is NOT closed after a new start, and IS
// closed without one" is shown with the adapter's own code, not with a copy of its rule.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const NS = require('./lease-new-start');
const src = fs.readFileSync(path.join(__dirname, 'lij-adapter.js'), 'utf8');
let fails = 0;
const ok = (m) => console.log('  ok · ' + m);
const check = (cond, m, x) => { if (!cond) { fails++; console.log('FAIL · ' + m + (x !== undefined ? ' — ' + JSON.stringify(x).slice(0, 700) : '')); } else ok(m); };
const DAY = 86400000;
const fnOf = (name, isAsync) => { const head = (isAsync ? 'async function ' : 'function ') + name + '('; const a = src.indexOf('\n' + head); if (a < 0) throw new Error('not in lij-adapter.js: ' + head); const b = src.indexOf('\n}\n', a); return src.slice(a + 1, b + 3); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lease-new-start-'));
const PEER_A = '02' + 'aa'.repeat(32), PEER_B = '03' + 'bb'.repeat(32), PEER_C = '02' + 'cc'.repeat(32), PEER_D = '03' + 'dd'.repeat(32);
const CP_A = '11'.repeat(32) + ':0', CP_B = '22'.repeat(32) + ':1', CP_C = '33'.repeat(32) + ':0', CP_D = '44'.repeat(32) + ':0';

// The adapter's own lease code over stand-ins. `o.now` is the clock; `o.days` the box's term; nothing is connected.
function world(o) {
  const w = { closed: [], log: [], saved: 0, journal: [], errors: [], pushes: [] };
  const dir = o.dir || tmp();
  w.dir = dir; w.statePath = o.statePath || path.join(dir, 'lease-state.json');
  w.state = o.state;
  if (o.writeState !== false) fs.writeFileSync(w.statePath, JSON.stringify(w.state, null, 1));
  const CONFIG = { lease: { enabled: o.enabled !== false, dry_run: !!o.dry_run, days: o.days, cycle_minutes: 60, state_path: w.statePath } };
  const realNow = Date.now;
  const body = fnOf('leaseTtlDays') + fnOf('leaseNewStartLook') + fnOf('leaseCycle', true) +
    '\n; return { leaseTtlDays, leaseNewStartLook, leaseCycle, state: () => leaseState };';
  const mk = new Function('CONFIG', 'DATA_DIR', 'leaseState', 'leaseLog', 'leaseSaveState', 'console', 'require', 'lndGet', 'stampLoop', 'LEASE_WORLD_PEER', 'LEASE_SESSION_GAP_MS', 'LEASE_WARN_MS', 'LEASE_WARN_PUSH_TTL_S',
    'leaseIsExcluded', 'pushSubs', 'sendWakePush', 'leaseListSaved', 'leaseForceClose', 'Date',
    'let leaseCycles = 0, leaseLastCycleAt = 0, leaseUnsavedLogged = false;\n' + body);
  class FakeDate extends Date { constructor(...a) { if (a.length) super(...a); else super(w.now); } static now() { return w.now; } }
  w.now = o.now;
  w.api = mk(CONFIG, dir, w.state, (e) => w.log.push(e), () => { w.saved += 1; fs.writeFileSync(w.statePath, JSON.stringify(w.state, null, 1)); },
    { log: (m) => w.journal.push(m), warn: (m) => w.journal.push(m), error: (m) => w.errors.push(m) },
    (name) => (name === './lease-new-start' ? NS : require(name)),
    async (p) => (p === '/v1/channels' ? { channels: o.channels } : p === '/v1/peers' ? { peers: (o.connected || []).map((k) => ({ pub_key: k })) } : {}),
    () => {}, '', 600000, 2 * DAY, 2 * 86400,
    () => false, o.pushSubs || {}, async (pk) => { w.pushes.push(pk); return true; }, () => true,
    async (txid, idx) => { w.closed.push(txid + ':' + idx); return 'closing'; }, FakeDate);
  void realNow;
  return w;
}
const chan = (cp, peer) => ({ channel_point: cp, remote_pubkey: peer, pending_htlcs: [] });

(async () => {
  // ══ s — what the adapter's file holds ══
  check(/days:\s+parseFloat\(process\.env\.LEASE_DAYS \|\| '180'\),/.test(src) && !/process\.env\.LEASE_DAYS \|\| '60'/.test(src), 's1 the term with no setting is 180 days (it was 60)');
  check(/if \(process\.argv\.includes\('--lease-new-start'\)\) \{\n  const file = require\('\.\/lease-new-start'\)\.writeRequest\(DATA_DIR, Date\.now\(\)\);/.test(src) && src.indexOf("process.argv.includes('--lease-new-start')") < src.indexOf('const ADAPTER_LOGIC_VERSION ='),
    's2 the command on the box writes the request and exits before the adapter\'s own start');
  { const look = fnOf('leaseNewStartLook').split('\n').map((l) => l.split('//')[0]).join('\n');
    const bad = ['leaseForceClose', 'lndPost', 'lndGet', 'lndRequest', 'lndDelete', 'closechannel', 'sendToRoute', 'openJitChannel', 'sendWakePush', 'process.env'].filter((x) => look.includes(x));
    check(bad.length === 0, 's3 the part that carries out a new start closes nothing, asks LND nothing, pays nothing and sends no push', bad);
    check(look.indexOf('NS.backup(') > 0 && look.indexOf('NS.backup(') < look.indexOf('NS.apply(') && look.indexOf('NS.apply(') < look.indexOf('leaseSaveState()'), 's4 its order: the copy, then the change, then the write'); }
  check(/\n  leaseLoadState\(\);\n  \/\/ 0\.154\.0:[^\n]*\n  leaseNewStartLook\(\);\n  setInterval\(leaseNewStartLook, 20000\)\.unref\(\);\n  if \(CONFIG\.lease\.enabled\) \{/.test(src), 's5 the request is looked for at start and every 20 s, whether the lease is on or not');
  { const con = fs.readFileSync(path.join(__dirname, 'console.js'), 'utf8');
    check(!/new.start|lease-new-start|newStart/i.test(con), 's6 the Console has no button, route or word for it: it is asked for on the box'); }

  // ══ r — the request file ══
  { const d = tmp();
    check(NS.takeRequest(d) === null, 'r1 no request: nothing to take');
    const f = NS.writeRequest(d, 1790000000000);
    check(f === path.join(d, 'lease-new-start-request') && (fs.statSync(f).mode & 0o777) === 0o600, 'r2 the command writes DATA_DIR/lease-new-start-request, readable by its owner only');
    const t = NS.takeRequest(d);
    check(t && t.asked_ms === 1790000000000 && !fs.existsSync(f) && NS.takeRequest(d) === null, 'r3 a request is taken ONCE: the file is gone and a second look finds nothing', t);
    fs.mkdirSync(path.join(d, 'x')); fs.mkdirSync(path.join(d, 'x', 'lease-new-start-request'));
    check(NS.takeRequest(path.join(d, 'x')) === null, 'r4 something of that name that is not a file is not a request');
    fs.writeFileSync(path.join(d, 'lease-new-start-request'), 'not json');
    const u = NS.takeRequest(d);
    check(u && u.asked_ms === 0, 'r5 a request file with other words in it is still a request (its time is not known)', u); }

  // ══ a — the change on the records ══
  { const st = { version: 1, channels: {
      [CP_A]: { last_seen_ms: 5, ttl_days: 30, peer: PEER_A, warned_ms: 9, last_source: 'connected' },
      [CP_B]: { last_seen_ms: 7, ttl_days: 365, peer: PEER_B },
      [CP_C]: { last_seen_ms: 8, ttl_days: null, peer: PEER_C },
      [CP_D]: { last_seen_ms: 0, ttl_days: 180, peer: PEER_D, kept_field: 'x' },
      junk: null } };
    const r = NS.apply(st, 2000, 180);
    check(r.channels === 4 && [CP_A, CP_B, CP_C, CP_D].every((cp) => st.channels[cp].last_seen_ms === 2000 && st.channels[cp].last_source === 'new start'), 'a1 every record\'s silence is counted from the moment of the new start', r);
    check(st.channels[CP_A].ttl_days === null && r.terms_removed === 1, 'a2 a per-channel term SHORTER than the box\'s term is taken away (30 days under 180)');
    check(st.channels[CP_B].ttl_days === 365 && st.channels[CP_D].ttl_days === 180 && r.terms_kept === 2, 'a3 a per-channel term as long as the box\'s term or longer is KEPT (365; 180)');
    check(st.channels[CP_C].ttl_days === null, 'a4 a record with no term of its own stays so');
    check(!('warned_ms' in st.channels[CP_A]) && r.warnings_cleared === 1, 'a5 the mark "warned once" is cleared, so the one warning can be sent again in the new term');
    check(st.channels[CP_A].peer === PEER_A && st.channels[CP_D].kept_field === 'x' && st.channels.junk === null && Object.keys(st.channels).length === 5, 'a6 nothing else of a record is touched; no record is added or removed');
    const rowA = r.rows.find((x) => x.chan_point === CP_A);
    check(rowA.last_seen_ms_before === 5 && rowA.ttl_days_before === 30 && rowA.warned_before === true && rowA.ttl_days_now === 180 && r.rows.find((x) => x.chan_point === CP_B).ttl_days_now === 365, 'a7 each row says what stood before and what stands now', rowA);
    check(st.new_start_ms === 2000, 'a8 the state carries the moment of its last new start'); }
  { const st = { version: 1, channels: { [CP_A]: { last_seen_ms: 5, ttl_days: 30, peer: PEER_A } } }; const before = JSON.stringify(st);
    let threw = 0; for (const [n, d] of [[NaN, 180], [0, 180], [2000, NaN], [2000, 0], [2000, -1]]) { try { NS.apply(st, n, d); } catch (_) { threw += 1; } }
    check(threw === 5 && JSON.stringify(st) === before, 'a9 a moment or a term that is not a number: refused, and NOTHING is changed');
    check(NS.apply(null, 2000, 180).channels === 0 && NS.apply({}, 2000, 180).channels === 0, 'a10 no records: nothing to do'); }

  // ══ b — the copy made first ══
  { const d = tmp(); const f = path.join(d, 'lease-state.json');
    check(NS.backup(f, 1790000000000) === '', 'b1 no state file yet: no copy, and that is said');
    fs.writeFileSync(f, '{"version":1,"channels":{"x":{"last_seen_ms":1}}}');
    const b1 = NS.backup(f, 1790000000000);
    check(b1.startsWith(f + '.bak-new-start-2026') && fs.readFileSync(b1, 'utf8') === fs.readFileSync(f, 'utf8'), 'b2 the copy stands beside the state file, named with the moment, and holds the same bytes', b1);
    fs.writeFileSync(f, '{"version":1,"channels":{}}');
    const b2 = NS.backup(f, 1790000000000);
    check(b2 !== b1 && fs.readFileSync(b1, 'utf8').includes('"x"') && fs.readFileSync(b2, 'utf8') === '{"version":1,"channels":{}}', 'b3 a second copy in the same second gets its own name: a copy is never written over', b2); }

  // ══ c — the adapter's own lease cycle, without and with a new start ══
  const NOW = 1797000000000;
  const stateOf = () => ({ version: 1, channels: {
    [CP_A]: { last_seen_ms: NOW - 400 * DAY, ttl_days: null, peer: PEER_A },                  // silent 400 days
    [CP_B]: { last_seen_ms: NOW - 100 * DAY, ttl_days: 60, peer: PEER_B },                    // silent 100 days, its own term 60
    [CP_C]: { last_seen_ms: NOW - 179 * DAY, ttl_days: null, peer: PEER_C, warned_ms: NOW - DAY },   // one day short of 180, already warned
    [CP_D]: { last_seen_ms: NOW - 10 * DAY, ttl_days: 365, peer: PEER_D } } });
  const chans = [chan(CP_A, PEER_A), chan(CP_B, PEER_B), chan(CP_C, PEER_C), chan(CP_D, PEER_D)];
  { const w = world({ now: NOW, days: 180, state: stateOf(), channels: chans });
    await w.api.leaseCycle();
    check(JSON.stringify(w.closed.sort()) === JSON.stringify([CP_A, CP_B].sort()), 'c1 WITHOUT a new start (the lease on): the channel silent 400 days and the one past its own 60-day term are closed by force', w.closed); }
  { const w = world({ now: NOW, days: 180, state: stateOf(), channels: chans });
    const before = fs.readFileSync(w.statePath, 'utf8');
    w.api.leaseNewStartLook();
    check(w.saved === 0 && w.journal.length === 0 && fs.readFileSync(w.statePath, 'utf8') === before, 'c2 no request on the box: the look changes nothing and writes nothing');
    NS.writeRequest(w.dir, NOW - 5000);
    w.api.leaseNewStartLook();
    const baks = fs.readdirSync(w.dir).filter((f) => f.startsWith('lease-state.json.bak-new-start-'));
    check(baks.length === 1 && fs.readFileSync(path.join(w.dir, baks[0]), 'utf8') === before, 'c3 the request is carried out: FIRST a copy of lease-state.json as it stood', baks);
    const onDisk = JSON.parse(fs.readFileSync(w.statePath, 'utf8'));
    check(w.saved === 1 && [CP_A, CP_B, CP_C, CP_D].every((cp) => onDisk.channels[cp].last_seen_ms === NOW) && onDisk.channels[CP_B].ttl_days === null && onDisk.channels[CP_D].ttl_days === 365 && !('warned_ms' in onDisk.channels[CP_C]),
      'c4 then the records in memory and on disk: every silence from now, the 60-day term gone, the 365-day term kept, the warned mark cleared', onDisk.channels);
    check(w.journal.length === 1 && /^\[LEASE\] new start: 4 channel record\(s\)/.test(w.journal[0]) && w.journal[0].includes('1 per-channel term(s) shorter than 180 days taken away, 1 longer kept') && w.journal[0].includes('1 "warned once" mark(s) cleared') && w.journal[0].includes(baks[0]) && w.journal[0].includes('the lease is ON'),
      'c5 ONE journal line says what was done, where the copy is, and whether the lease is on', w.journal);
    check(w.log.filter((e) => e.event === 'new_start').length === 4 && w.log.find((e) => e.event === 'new_start' && e.chan_point === CP_B).ttl_days_before === 60, 'c6 the lease\'s own log carries one row a channel, with what stood before');
    check(!fs.existsSync(NS.requestPath(w.dir)), 'c7 the request is gone');
    w.api.leaseNewStartLook();
    check(w.saved === 1 && w.journal.length === 1, 'c8 the next look does nothing: one request, one new start');
    await w.api.leaseCycle();
    check(w.closed.length === 0, 'c9 AFTER the new start the same cycle closes NOTHING — not the channel silent 400 days, not the one that had a 60-day term', w.closed);
    w.now = NOW + 179 * DAY; await w.api.leaseCycle();
    check(w.closed.length === 0, 'c10 179 days after the new start, with nobody heard from: still nothing closed', w.closed);
    w.now = NOW + 181 * DAY; await w.api.leaseCycle();
    check(JSON.stringify(w.closed.sort()) === JSON.stringify([CP_A, CP_B, CP_C].sort()), 'c11 181 days after it: the three channels on the box\'s 180-day term are closed; the one with its own 365-day term is not', w.closed);
    w.now = NOW + 366 * DAY; w.closed.length = 0; await w.api.leaseCycle();
    check(w.closed.includes(CP_D), 'c12 the 365-day term runs from the new start too', w.closed); }
  // the one warning is sent again in the new term
  { const w = world({ now: NOW, days: 180, state: stateOf(), channels: chans, pushSubs: { [PEER_C]: { endpoint: 'x' } } });
    await w.api.leaseCycle();
    check(w.pushes.length === 0, 'c13 a channel already warned once is not warned again in the same term');
    NS.writeRequest(w.dir, NOW); w.api.leaseNewStartLook();
    w.now = NOW + 179 * DAY; await w.api.leaseCycle();
    check(w.pushes.length === 1 && w.pushes[0] === PEER_C && w.closed.filter((x) => x === CP_C).length === 0, 'c14 after a new start the one warning goes out again, two days before the new term ends', w.pushes); }
  // a copy that cannot be made stops the change
  { const d = tmp(); const sp = path.join(d, 'state-is-a-folder'); fs.mkdirSync(sp);
    const st = stateOf(); const before = JSON.stringify(st);
    const w = world({ now: NOW, days: 180, state: st, channels: chans, dir: d, statePath: sp, writeState: false });
    NS.writeRequest(d, NOW); w.api.leaseNewStartLook();
    check(JSON.stringify(w.state) === before && w.saved === 0 && w.errors.length === 1 && /^\[LEASE\] new start NOT done: the copy of /.test(w.errors[0]) && w.log.some((e) => e.event === 'new_start_refused'),
      'c15 the copy cannot be made: NOTHING is changed, nothing is written, and the journal says so', w.errors); }
  // the lease dormant or in dry run: the new start is still carried out, and the line says which
  { const w = world({ now: NOW, days: 180, state: stateOf(), channels: chans, enabled: false });
    NS.writeRequest(w.dir, NOW); w.api.leaseNewStartLook();
    check(w.saved === 1 && w.journal[0].includes('the lease is dormant (LEASE_ENABLE is not true)') && w.state.channels[CP_A].last_seen_ms === NOW, 'c16 with the lease dormant the new start is still carried out, and the line says the lease is dormant');
    const v = world({ now: NOW, days: 180, state: stateOf(), channels: chans, dry_run: true });
    NS.writeRequest(v.dir, NOW); v.api.leaseNewStartLook();
    check(v.journal[0].includes('the lease is on in DRY RUN (it closes nothing)'), 'c17 in dry run the line says so'); }
  // the term itself: 180 with no per-channel term
  { const w = world({ now: NOW, days: 180, state: { version: 1, channels: { [CP_A]: { last_seen_ms: NOW - 100 * DAY, ttl_days: null, peer: PEER_A } } }, channels: [chan(CP_A, PEER_A)] });
    await w.api.leaseCycle();
    check(w.closed.length === 0 && w.api.leaseTtlDays({ ttl_days: null }) === 180, 'c18 a channel silent 100 days is not closed on a 180-day term (on the 60-day term it was)', w.closed); }

  console.log(fails ? '\nlease-new-start: ' + fails + ' FAILED' : '\nPASS · lease-new-start (s1–s6, r1–r5, a1–a10, b1–b3, c1–c18)');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('FAIL · the test threw: ' + (e && e.stack || e)); process.exit(1); });
