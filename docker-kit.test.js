// docker-kit.test.js — 2026-12-31 (S78): THE DOCKER KIT HOLDS WHAT THE ADAPTER NEEDS, AND NAMES THIS RELEASE.
// Why: ops/docker/Dockerfile copies the adapter's files into the image by name. Its list was written for 0.110.0
// (27 files) and nothing held it to the code: the adapter grew to 59 files, and an image built from any tag from
// v0.119.3 (at the latest) to v0.163.0 stopped at start with "Cannot find module". This test is that hold. It is run
// with every other *.test.js at each release.
//   k: the list — every file `require` reaches from lij-adapter.js is copied; nothing copied is missing from the
//      repository; no copied .js is outside what the adapter needs; the files the adapter reads by path (the .proto
//      files, the /recover page, package.json) are copied; no test, build script, document or settings file is.
//   v: the kit names this release — the Dockerfile's build line, the compose file's image, the kit's README and the
//      runbook all carry package.json's version.
// Run: node docker-kit.test.js
'use strict';
const fs = require('fs'), path = require('path');
const rd = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
let fails = 0, oks = 0;
const check = (c, m, extra) => { if (c) oks++; else { fails++; console.log('FAIL · ' + m + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); } };

// what `require` reaches from lij-adapter.js, by the files' own text (a require inside a function counts too; a name
// that is no file in the repository — a require written in a comment — does not)
function needs(entry, read, exists) {
  const seen = new Set(), todo = [entry];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f) || !exists(f)) continue;
    seen.add(f);
    if (!f.endsWith('.js')) continue;
    let t; try { t = read(f); } catch (_) { continue; }
    const re = /require\(\s*['"]\.\/([A-Za-z0-9_\-./]+)['"]\s*\)/g; let m;
    while ((m = re.exec(t))) { const n = /\.(js|json)$/.test(m[1]) ? m[1] : m[1] + '.js'; if (!seen.has(n)) todo.push(n); }
  }
  return [...seen].sort();
}
// what the Dockerfile copies into /app: [source, place in the image]
function copies(dockerfile) {
  const out = [];
  for (const line of dockerfile.replace(/\\\n/g, ' ').split('\n')) {
    const s = line.trim();
    if (!s.startsWith('COPY ')) continue;
    const parts = s.split(/\s+/).slice(1), dst = parts[parts.length - 1];
    for (const src of parts.slice(0, -1)) out.push([src, path.posix.normalize(dst.endsWith('/') ? path.posix.join(dst, path.posix.basename(src)) : dst)]);
  }
  return out;
}

const D = rd('ops/docker/Dockerfile');
const C = copies(D), copied = C.map((c) => c[0]);
const need = needs('lij-adapter.js', rd, (f) => fs.existsSync(path.join(__dirname, f)));
const needJs = need.filter((f) => f.endsWith('.js'));

// ── k: the list ──
check(needJs.length >= 59 && needJs.includes('lij-adapter.js') && needJs.includes('lnd-grpc.js'), 'k0 the walk from lij-adapter.js finds the adapter\'s files (59 at 0.163.0)', needJs.length);
const missing = need.filter((f) => !copied.includes(f));
check(missing.length === 0, 'k1 every file `require` reaches from lij-adapter.js is copied into the image', missing);
const gone = copied.filter((f) => !fs.existsSync(path.join(__dirname, f)));
check(gone.length === 0, 'k2 every file the Dockerfile copies is in the repository', gone);
const stray = copied.filter((f) => f.endsWith('.js') && !needJs.includes(f));
check(stray.length === 0, 'k3 no .js is copied that the adapter does not need', stray);
check(new Set(copied).size === copied.length, 'k4 no file is copied twice');
// the files read by path: every .proto a needed file names, the /recover page, package.json for the version
const protos = [...new Set(needJs.flatMap((f) => { let t; try { t = rd(f); } catch (_) { return []; } return t.match(/[a-z][a-z\-]*\.proto(?=['"])/g) || []; }))].sort();
check(protos.length >= 5 && protos.every((p) => copied.includes(p)), 'k5 every .proto file the adapter names is copied', protos.filter((p) => !copied.includes(p)));
check(C.some((c) => c[0] === 'recover/index.html' && c[1] === 'recover/index.html'), 'k6 the /recover page is copied to recover/index.html (the adapter reads it there)');
check(copied.includes('package.json') && copied.includes('package-lock.json'), 'k7 package.json (the adapter reads its version from it) and the lock file are copied');
const never = copied.filter((f) => /\.test\.js$|^build_|\.py$|\.md$|\.env|config\.env|\.service$|^docs\/|^ops\//.test(f));
check(never.length === 0, 'k8 no test, build script, document, unit file or settings file is copied', never);
check(/\nWORKDIR \/data\n/.test(D) && /LIJ_DATA_DIR=\/data/.test(D) && /\nUSER node\n/.test(D), 'k9 the image still starts in /data as the user node (the adapter reads /data/.env)');

// the walk itself is held to a stand-in: a file reached only through another file, and one inside a function
{
  const files = { 'a.js': "const b = require('./b');\nfunction late() { return require('./c.js'); }\nconst p = require('./package.json');", 'b.js': "require('./d')", 'c.js': '', 'd.js': "// require('./e') names no file: it is left out", 'package.json': '{}' };
  const got = needs('a.js', (f) => files[f], (f) => f in files);
  check(JSON.stringify(got) === JSON.stringify(['a.js', 'b.js', 'c.js', 'd.js', 'package.json']), 'k10 the walk follows a file reached through another file and a require inside a function, and leaves out a name that is no file', got);
  const cp = copies('FROM x\nCOPY a.js \\\n     b.js \\\n     ./\nCOPY recover/index.html ./recover/index.html\n');
  check(JSON.stringify(cp) === JSON.stringify([['a.js', 'a.js'], ['b.js', 'b.js'], ['recover/index.html', 'recover/index.html']]), 'k11 the reading of COPY lines follows a list over several lines and a single file with its own place', cp);
}

// ── v: the kit names this release ──
const V = 'v' + JSON.parse(rd('package.json')).version;
check(D.includes('-t lijox-adapter:' + V + ' .'), 'v1 the Dockerfile\'s build line names ' + V);
const Y = rd('ops/docker/docker-compose.yml');
const img = (Y.match(/^\s*image:\s*(\S+)\s*$/m) || [])[1];
check(img === 'lijox-adapter:' + V, 'v2 the compose file runs the image lijox-adapter:' + V, img);
const R = rd('ops/docker/README.md');
check(R.includes('-t lijox-adapter:' + V + ' .') && R.includes('git checkout ' + V + '\n'), 'v3 the kit\'s README builds and checks out ' + V);
const B = rd('docs/operator-docker-runbook.md');
check(B.includes('git -C /opt/lijox checkout ' + V + '\n') && B.includes('-t lijox-adapter:' + V + ' /opt/lijox\n'), 'v4 the runbook checks out and builds ' + V);
const old = [...new Set(((D + Y + R + B).match(/lijox-adapter:v\d+\.\d+\.\d+/g) || []).filter((x) => x !== 'lijox-adapter:' + V))];
check(old.length === 0, 'v5 no other image version is named anywhere in the kit or the runbook', old);

console.log(fails ? ('FAIL · docker-kit · ' + fails) : ('PASS · docker-kit.test.js · ' + oks + ' checks'));
process.exit(fails ? 1 : 0);
