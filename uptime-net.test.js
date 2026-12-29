'use strict';
// uptime-net.test.js (0.163.0): the three requests of a run, as the adapter really makes them (uptime-watch.js,
// netChecks) — against a web server and a WebSocket server on this machine, under a certificate made for the test.
const fs = require('fs'), os = require('os'), path = require('path'), https = require('https'), net = require('net');
const { execFileSync } = require('child_process');
const WsClient = require('ws');
const { WebSocketServer } = require('ws');
const U = require('./uptime-watch');
let pass = 0, fail = 0;
const t = (name, ok, extra) => { if (ok) pass++; else { fail++; console.log('FAIL ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); } };

(async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-net-'));
  const key = path.join(d, 'k.pem'), crt = path.join(d, 'c.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', crt], { stdio: 'ignore' });
  const ca = fs.readFileSync(crt);
  const hits = [];
  const big = JSON.stringify({ lsps: [{ pad: 'x'.repeat(3 * 1024 * 1024) }] });
  const server = https.createServer({ key: fs.readFileSync(key), cert: ca }, (req, res) => {
    hits.push(req.method + ' ' + req.url + ' ' + (req.headers['user-agent'] || ''));
    const send = (code, body, type) => { res.writeHead(code, { 'Content-Type': type || 'application/json' }); res.end(body); };
    if (req.url === '/ok/health') return send(200, '{"ok":true,"pad":"' + 'y'.repeat(50000) + '"}');
    if (req.url === '/down/health') return send(503, '{"ok":false}');
    if (req.url === '/moved/health') { res.writeHead(302, { Location: '/ok/health' }); return res.end(); }
    if (req.url === '/slow/health') return;   // never answers
    if (req.url === '/good/lsps') return send(200, JSON.stringify({ lsps: [{ pubkey: '02' + 'b'.repeat(64) }, { pubkey: '02' + 'c'.repeat(64) }] }));
    if (req.url === '/empty/lsps') return send(200, '{"lsps":[]}');
    if (req.url === '/notjson/lsps') return send(200, '<html>hello</html>', 'text/html');
    if (req.url === '/wrong/lsps') return send(200, '{"lsps":"none"}');
    if (req.url === '/gone/lsps') return send(404, JSON.stringify({ lsps: [{ pubkey: '02' + 'b'.repeat(64) }] }));   // a list in its body, under a status that is not 200
    if (req.url === '/big/lsps') return send(200, big);
    if (req.url === '/slow/lsps') return;
    send(404, '{}');
  });
  const wss = new WebSocketServer({ noServer: true });
  let opened = 0, got = 0;
  server.on('upgrade', (req, socket, head) => {
    hits.push('UPGRADE ' + req.url + ' ' + (req.headers['user-agent'] || '') + ' origin=' + (req.headers.origin || ''));
    if (req.url === '/ws') return wss.handleUpgrade(req, socket, head, (c) => { opened++; c.on('message', () => { got++; }); });
    if (req.url === '/hang') return;   // the upgrade is never answered
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port, W = 'https://localhost:' + port, L = 'wss://localhost:' + port;
  // a port nobody listens on
  const dead = await new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const N = U.netChecks({ https, WsClient, tls: { ca } });

  // n1 — the web address
  t('n1 GET /health answers 200: answered', await N.checkWeb(W + '/ok/health', 3000) === true);
  t('n1 503 is not an answer', await N.checkWeb(W + '/down/health', 3000) === false);
  t('n1 a redirect is not followed and is not an answer', await N.checkWeb(W + '/moved/health', 3000) === false && !hits.some((h) => /GET \/ok\/health/.test(h) && hits.indexOf(h) > hits.findIndex((x) => /moved/.test(x))));
  let t0 = Date.now();
  t('n1 no answer in the time given: not answered, and no longer waited for', await N.checkWeb(W + '/slow/health', 700) === false && Date.now() - t0 < 2500, Date.now() - t0);
  t('n1 nobody listening: not answered', await N.checkWeb('https://localhost:' + dead + '/health', 1500) === false);
  t('n1 a certificate that does not verify: not answered', await U.netChecks({ https, WsClient }).checkWeb(W + '/ok/health', 3000) === false);
  t('n1 an address that is not an address: not answered', await N.checkWeb('not an address', 500) === false);
  t('n1 the request names itself', hits.some((h) => h === 'GET /ok/health lijox-uptime-check'));

  // n2 — the Lightning address
  t('n2 a WebSocket that opens: answered — and it is closed again, with nothing sent', await N.checkLn(L + '/ws', 3000) === true && opened === 1 && (await new Promise((r) => setTimeout(r, 200)), got === 0 && wss.clients.size === 0));
  t('n2 no Origin is sent (as a server asks, not a browser)', hits.some((h) => h === 'UPGRADE /ws lijox-uptime-check origin='));
  t('n2 the upgrade refused: not answered', await N.checkLn(L + '/refused', 3000) === false);
  t0 = Date.now();
  t('n2 the upgrade never answered: not answered within the time given', await N.checkLn(L + '/hang', 700) === false && Date.now() - t0 < 2500, Date.now() - t0);
  t('n2 nobody listening: not answered', await N.checkLn('wss://localhost:' + dead + '/ws', 1500) === false);
  t('n2 a certificate that does not verify: not answered', await U.netChecks({ https, WsClient }).checkLn(L + '/ws', 3000) === false);
  t('n2 an address that is not an address: not answered', await N.checkLn('nonsense', 500) === false);

  // n3 — a registry's list
  const g = await N.getList(W + '/good/');
  t('n3 a list: the records, as sent', Array.isArray(g) && g.length === 2 && g[0].pubkey === '02' + 'b'.repeat(64));
  t('n3 an empty list is a list', JSON.stringify(await N.getList(W + '/empty')) === '[]');
  t('n3 not JSON, not a list, not found: no list', (await N.getList(W + '/notjson')) === null && (await N.getList(W + '/wrong')) === null && (await N.getList(W + '/gone')) === null);
  t('n3 more than 2 MB: no list', (await N.getList(W + '/big')) === null && U.LIST_MAX_BYTES === 2 * 1024 * 1024);
  t0 = Date.now();
  t('n3 no answer in the time given: no list', (await N.getList(W + '/slow', 700)) === null && Date.now() - t0 < 2500);
  t('n3 nobody listening: no list', (await N.getList('https://localhost:' + dead)) === null);

  wss.close(); server.closeAllConnections && server.closeAllConnections(); await new Promise((r) => server.close(r));
  fs.rmSync(d, { recursive: true, force: true });
  console.log(fail ? `\n${pass} passed, ${fail} failed` : `PASS · uptime-net (n1–n3, ${pass})`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL the test stopped: ' + (e && e.stack || e)); process.exit(1); });
