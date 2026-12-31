// guides-current.test.js — 2026-12-31 (S78): THE PROVIDERS' GUIDES NAME THIS RELEASE.
// Why: the three guides a provider installs and updates from had stood still while the adapter moved on — the Umbrel
// guide at 0.155.0, the any-LND-node guide at a checkout of v0.70.1, the Docker runbook at v0.110.0 — and nothing
// said so. This test is that word: at a release it fails until each guide's first lines and commands carry the new
// version, so a guide is read again, and brought along, with every release. It is run with every other *.test.js.
//   g: each guide's line "Guide of <date> · LIJOX Adapter <version>" names package.json's version; the tag its commands
//      check out is that version's and no other; each guide says what has been run and what has not.
//   r: the README's list "The provider's guide for your box" names the four.
// Run: node guides-current.test.js
'use strict';
const fs = require('fs'), path = require('path');
const rd = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
let fails = 0, oks = 0;
const check = (c, m, extra) => { if (c) oks++; else { fails++; console.log('FAIL · ' + m + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); } };

const ver = JSON.parse(rd('package.json')).version, V = 'v' + ver;
const GUIDES = ['docs/umbrel-operator-guide.md', 'docs/adapter-standalone-setup.md', 'docs/operator-docker-runbook.md'];

// what one guide's text says: the version in its head line, and every tag its commands check out
function reads(text) {
  const head = /^Guide of (\d{4}-\d{2}-\d{2}) · LIJOX Adapter (\d+\.\d+\.\d+) · /m.exec(text.split('\n').slice(0, 12).join('\n'));
  const tags = [...new Set((text.match(/checkout v\d+\.\d+\.\d+/g) || []).map((s) => s.slice(9)))];
  return { date: head ? head[1] : null, version: head ? head[2] : null, tags, ran: /\*\*Run[:\s(]/.test(text) && /\*\*Not yet run/.test(text) };
}

for (const g of GUIDES) {
  const r = reads(rd(g));
  check(r.version === ver, 'g1 ' + g + ' — its head line names LIJOX Adapter ' + ver, r.version);
  check(r.tags.length === 1 && r.tags[0] === V, 'g2 ' + g + ' — its commands check out ' + V + ' and no other tag', r.tags);
  check(r.ran, 'g3 ' + g + ' — it says what has been run and what has not');
}
const K = rd('ops/docker/README.md');
check(new RegExp('^Kit of \\d{4}-\\d{2}-\\d{2} · LIJOX Adapter ' + ver.replace(/\./g, '\\.') + '$', 'm').test(K), 'g4 the Docker kit\'s README names LIJOX Adapter ' + ver);

// the reading itself, held to stand-ins: an old head line, two tags, no word on what was run
{
  const a = reads('# T\n\nGuide of 2026-12-31 · LIJOX Adapter 1.2.3 · LND\n\n**Run:** x\n- **Not yet run:** y\n```\ngit checkout v1.2.3\n```\n');
  check(a.version === '1.2.3' && a.date === '2026-12-31' && JSON.stringify(a.tags) === '["v1.2.3"]' && a.ran, 'g5 a guide in order is read as in order', a);
  const b = reads('# T\n\nGuide of 2026-12-31 · LIJOX Adapter 1.2.2 · LND\n```\ngit checkout v1.2.3\n```\n```\ngit -C x checkout v1.1.0\n```\n');
  check(b.version === '1.2.2' && b.tags.length === 2 && !b.ran, 'g6 an old head line, a second tag and no word on what was run are each seen', b);
  const c = reads('# T\n' + '\n'.repeat(20) + 'Guide of 2026-12-31 · LIJOX Adapter 1.2.3 · LND\n');
  check(c.version === null, 'g7 a head line far down the page does not count: it stands in the first lines', c);
}

// ── r: the README's list ──
const R = rd('README.md');
const i = R.indexOf('**The provider\'s guide for your box**');
const list = i < 0 ? '' : R.slice(i, i + 1200);
check(i >= 0 && i < 2500, 'r1 the README has the list "The provider\'s guide for your box" near its top', i);
for (const g of GUIDES) check(list.includes('(' + g + ')') && fs.existsSync(path.join(__dirname, g)), 'r2 the list links ' + g + ', and the file is there');
check(list.includes('dav1dpgit/lijox-adapter-startos') && list.includes('docs/cards/'), 'r3 the list names the Start9 cards');

console.log(fails ? ('FAIL · guides-current · ' + fails) : ('PASS · guides-current.test.js · ' + oks + ' checks'));
process.exit(fails ? 1 : 0);
