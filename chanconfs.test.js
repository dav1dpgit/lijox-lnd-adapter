'use strict';
// chanconfs.test.js (0.135.0): what the provider states about the confirmations its LND asks for.
// 0.162.0: c5–c8 — LND's own rule by LND's version (1 from 0.21.0, 3 before it), by the channel's size, and as this box
// states it for the channel sizes it lists.
const fs = require('fs'), os = require('os'), path = require('path');
const { chanConfs, parseStated, readDefaultChanConfs, bootLine, words, ownRule, ownConfs, ownStatement } = require('./chanconfs');
let pass = 0, fail = 0;
const t = (name, ok) => { if (ok) pass++; else { fail++; console.log('FAIL ' + name); } };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'chanconfs-'));
const conf = (name, txt) => { const p = path.join(d, name); fs.writeFileSync(p, txt); return p; };

// c1 — the operator's own statement
t('c1 one number', eq(parseStated('3'), { min: 3, max: 3 }) && eq(parseStated(' 1 '), { min: 1, max: 1 }));
t('c1 a range', eq(parseStated('3-6'), { min: 3, max: 6 }) && eq(parseStated('3 - 6'), { min: 3, max: 6 }));
t('c1 not set', parseStated('') === null && parseStated(undefined) === null && parseStated('   ') === null);
t('c1 refused, with the reason', ['0', '6-3', '145', '3-145', 'three', '3,6', '-3', '3-', '1.5'].every((x) => { const r = parseStated(x); return r && typeof r.problem === 'string' && r.problem.includes('CHAN_CONFS'); }));

// c2 — LND's settings file
const one = conf('one.conf', '[Application Options]\nalias=x\n[Bitcoin]\nbitcoin.mainnet=true\nbitcoin.defaultchanconfs=1\n');
const none = conf('none.conf', '[Bitcoin]\nbitcoin.mainnet=true\n; bitcoin.defaultchanconfs=2\n# bitcoin.defaultchanconfs=4\n');
const zero = conf('zero.conf', 'bitcoin.defaultchanconfs = 0\n');
const tail = conf('tail.conf', '  Bitcoin.DefaultChanConfs = 2   \n');
t('c2 the line as written', readDefaultChanConfs(one) === 1 && readDefaultChanConfs(tail) === 2);
t('c2 a commented line is not the setting', readDefaultChanConfs(none) === 0);
t('c2 zero is LND\'s "not set"', readDefaultChanConfs(zero) === 0);
t('c2 no path, or a file that is not there', readDefaultChanConfs('') === null && readDefaultChanConfs(undefined) === null && readDefaultChanConfs(path.join(d, 'absent.conf')) === null);

// c3 — the statement, first source that holds
let c = chanConfs({ CHAN_CONFS: '2', TATARA_LND_CONF: one });
t('c3 the operator\'s statement comes first', c.min === 2 && c.max === 2 && c.from === 'CHAN_CONFS' && c.problem === '');
c = chanConfs({ TATARA_LND_CONF: one });
t('c3 then lnd.conf', c.min === 1 && c.max === 1 && c.from.startsWith('bitcoin.defaultchanconfs in ') && c.from.endsWith('one.conf'));
c = chanConfs({ TATARA_LND_CONF: none });
t('c3 lnd.conf read, the setting absent: LND\'s own rule', c.min === 3 && c.max === 6 && c.from.startsWith("LND's own rule (") && !c.from.includes('assumed'));
c = chanConfs({});
t('c3 nothing to read: LND\'s own rule, said to be assumed', c.min === 3 && c.max === 6 && c.from.includes('assumed') && c.from.includes('set CHAN_CONFS'));
c = chanConfs({ CHAN_CONFS: 'six', TATARA_LND_CONF: one });
t('c3 a statement that cannot be read is not used, and the line says so', c.min === 1 && c.max === 1 && c.problem.includes('CHAN_CONFS="six"') && bootLine(c).includes('NOT USED'));
c = chanConfs({ TATARA_LND_CONF: path.join(d, 'absent.conf') });
t('c3 a path that cannot be read: assumed', c.min === 3 && c.max === 6 && c.from.includes('assumed'));

// c4 — the words
t('c4 one, a number, a range', words({ min: 1, max: 1 }) === '1 confirmation' && words({ min: 3, max: 3 }) === '3 confirmations' && words({ min: 3, max: 6 }) === '3 to 6 confirmations');
t('c4 the boot line', bootLine(chanConfs({ CHAN_CONFS: '3-6' })) === '[ChanConfs] a channel a wallet funds is usable after 3 to 6 confirmations · from: CHAN_CONFS');

// c5 — LND's own rule: its smallest count, by LND's version (read in LND's source: 3 through v0.20.1-beta, 1 from v0.21.0-beta)
t('c5 from 0.21.0 the smallest count is 1', ['0.21.0-beta', '0.21.8-beta commit=v0.21.8-beta-3-gabcdef', 'v0.21.0', '0.22.1-beta.rc1', '1.0.0', '0.100.0'].every((v) => { const r = ownRule(v); return r.lowest === 1 && r.known === true; }));
t('c5 before 0.21.0 it is 3', ['0.20.1-beta', '0.20.0-beta', '0.19.3-beta', '0.18.0-beta', '0.9.2', 'v0.20.99'].every((v) => { const r = ownRule(v); return r.lowest === 3 && r.known === true; }));
t('c5 a version that cannot be read is said to be unknown', ['', undefined, null, 'beta', 'lnd', '  '].every((v) => { const r = ownRule(v); return r.known === false && r.lowest === 1; }));

// c6 — LND's own count for a channel's size: 6 × size ÷ 16,777,215, the whole part, from the smallest count to 6
const STEPS = [[1, 1, 3], [100000, 1, 3], [2000000, 1, 3], [5592404, 1, 3], [5592405, 2, 3], [8388607, 2, 3], [8388608, 3, 3], [11184809, 3, 3], [11184810, 4, 4], [13981012, 4, 4], [13981013, 5, 5], [16777214, 5, 5], [16777215, 6, 6], [16777216, 6, 6], [100000000, 6, 6]];
t('c6 each step of the count, at the sat where it changes', STEPS.every(([s, n1, n3]) => ownConfs(s, 1) === n1 && ownConfs(s, 3) === n3));
t('c6 the same whole number LND works out (in millisats, whole division)', STEPS.every(([s, n1]) => { if (s > 16777215) return ownConfs(s, 1) === 6; const c = Number((6n * BigInt(s) * 1000n) / (16777215n * 1000n)); return ownConfs(s, 1) === Math.max(1, Math.min(6, c)); }));
t('c6 a size that is not a size gives the smallest count', ownConfs(0, 1) === 1 && ownConfs(-5, 3) === 3 && ownConfs(NaN, 1) === 1 && ownConfs(undefined, 3) === 3);

// c7 — the statement where LND's own rule applies, with LND's version and this box's channel sizes handed in
const BOX = (v, lo, hi) => ({ version: v, minSats: lo === undefined ? 100000 : lo, maxSats: hi === undefined ? 2000000 : hi });
c = chanConfs({ TATARA_LND_CONF: none }, BOX('0.21.8-beta commit=v0.21.8-beta-3-gabcdef'));
t('c7 LND 0.21, channels of 100,000 to 2,000,000 sats: 1', c.min === 1 && c.max === 1 && c.from === "LND's own rule (" + none + ' sets no bitcoin.defaultchanconfs), as LND 0.21.8-beta has it, for channels of 100,000 to 2,000,000 sats');
t('c7 its boot line', bootLine(c) === '[ChanConfs] a channel a wallet funds is usable after 1 confirmation · from: ' + c.from);
c = chanConfs({ TATARA_LND_CONF: none }, BOX('0.20.1-beta'));
t('c7 LND 0.20, the same sizes: 3', c.min === 3 && c.max === 3 && c.from.includes('as LND 0.20.1-beta has it'));
c = chanConfs({ TATARA_LND_CONF: none }, BOX('0.21.0-beta', 100000, 12000000));
t('c7 LND 0.21, channels up to 12,000,000 sats: 1 to 4', c.min === 1 && c.max === 4 && words(c) === '1 to 4 confirmations');
c = chanConfs({ TATARA_LND_CONF: none }, BOX('0.20.1-beta', 100000, 12000000));
t('c7 LND 0.20, the same: 3 to 4', c.min === 3 && c.max === 4);
c = chanConfs({ TATARA_LND_CONF: none }, BOX('0.21.0-beta', 6000000, 20000000));
t('c7 a box whose smallest channel is large, and whose largest is above 16,777,215 sats: 2 to 6', c.min === 2 && c.max === 6);
c = chanConfs({ TATARA_LND_CONF: none }, BOX('not a version'));
t('c7 a version that cannot be read: a range that holds under either rule, and the line says why', c.min === 1 && c.max === 3 && c.from.includes("LND's version could not be read (\"not\")") && c.from.includes('1 from LND 0.21, 3 before it'));
c = chanConfs({ TATARA_LND_CONF: none }, { version: '0.21.8-beta', minSats: undefined, maxSats: 'x' });
t('c7 channel sizes that were not read: every size, said so', c.min === 1 && c.max === 6 && c.from.includes("this box's channel sizes were not read"));
c = chanConfs({}, BOX('0.21.8-beta'));
t('c7 lnd.conf not read: the same rule, still said to be assumed', c.min === 1 && c.max === 1 && c.from.includes('assumed') && c.from.includes('set CHAN_CONFS') && c.from.includes('as LND 0.21.8-beta has it'));
c = chanConfs({ CHAN_CONFS: '3-6', TATARA_LND_CONF: none }, BOX('0.21.8-beta'));
t('c7 the operator\'s statement still comes first', c.min === 3 && c.max === 6 && c.from === 'CHAN_CONFS');
c = chanConfs({ TATARA_LND_CONF: one }, BOX('0.20.1-beta'));
t('c7 then lnd.conf\'s own number, whatever the version', c.min === 1 && c.max === 1 && c.from.startsWith('bitcoin.defaultchanconfs in '));
c = chanConfs({ TATARA_LND_CONF: none });
t('c7 before LND has been asked: as 0.135.0 stated it', c.min === 3 && c.max === 6 && c.from === "LND's own rule (" + none + ' sets no bitcoin.defaultchanconfs)');
t('c7 the statement alone', JSON.stringify(ownStatement(BOX('0.21.8-beta'))) === JSON.stringify({ min: 1, max: 1, words: ', as LND 0.21.8-beta has it, for channels of 100,000 to 2,000,000 sats' }) && JSON.stringify(ownStatement(undefined)) === JSON.stringify({ min: 3, max: 6, words: '' }));

// c8 — whatever is handed in, the statement is a range the registry takes: whole numbers, 1 ≤ min ≤ max ≤ 6
let bad = 0;
for (const v of ['0.21.8-beta', '0.20.1-beta', '', 'x', undefined, '0.21', '21.0.0']) for (const lo of [undefined, -1, 0, 1, 20000, 100000, 5592405, 16777215, 30000000, 'a']) for (const hi of [undefined, -1, 0, 1, 2000000, 5592404, 5592405, 16777216, 1e12, 'b']) {
  const r = chanConfs({ TATARA_LND_CONF: none }, { version: v, minSats: lo, maxSats: hi });
  if (!(Number.isInteger(r.min) && Number.isInteger(r.max) && r.min >= 1 && r.max >= r.min && r.max <= 6 && typeof r.from === 'string' && r.from.length < 400)) bad++;
}
t('c8 every version and every pair of sizes gives a range from 1 to 6', bad === 0);

fs.rmSync(d, { recursive: true, force: true });
console.log(fail ? `\n${pass} passed, ${fail} failed` : `PASS · chanconfs (c1–c8, ${pass})`);
process.exit(fail ? 1 : 0);
