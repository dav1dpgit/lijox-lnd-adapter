'use strict';
// LIJOX Adapter — chanconfs.js (0.135.0, S71; the wallet repo's docs/design/channel-confs/channel-confs-r1.md).
// How many confirmations this provider's LND asks for before a channel the WALLET funds can be used. The number is
// LND's, not the adapter's: LND tells it to the wallet's node when it accepts the channel, and LND does not give it
// out over its API. So the adapter STATES it on the registry record (the `chan_confs` block, {min, max}) from what it
// can read, and the wallet checks the statement at every channel it funds against the number LND really asked for.
//
// Where the statement comes from, first that holds:
//   1. CHAN_CONFS in .env — the operator states it: one number ("3") or a range ("3-6").
//   2. bitcoin.defaultchanconfs in the lnd.conf TATARA_LND_CONF names — one number for every channel.
//   3. LND's own rule when that setting is absent: the count rises with the channel's size, to 6. Its smallest count
//      is 3 through LND 0.20 and 1 from LND 0.21.0 (0.162.0, ownRule below) — stated for the channel sizes this box
//      lists (MIN_CHANNEL_SATS to MAX_CHANNEL_SATS).
// This file reads a settings file and nothing else: no LND call, no network, no state. LND's version and the box's
// channel sizes are handed in by the caller.
const fs = require('fs');
const { parseVersion } = require('./lnd-margins');

const LND_OWN_MIN = 3, LND_OWN_MAX = 6;   // lnd through 0.20, when bitcoin.defaultchanconfs is not set: scaled with the channel's size
// 0.162.0 (S78 Mon 2026-12-28 — the operator: "Channel required confirmations is wrong (3 to 6 … when it only takes
// 1"): LND'S OWN RULE, BY LND'S VERSION. Read in LND's source, tag by tag (2026-12-28):
//     v0.19.3-beta, v0.20.0-beta, v0.20.1-beta   server.go, NumRequiredConfs: minConf 3, maxConf 6
//     v0.21.0-beta, v0.21.8-beta                 lnwallet/confscale.go: minRequiredConfs 1, maxRequiredConfs 6
// In both: a channel above 16,777,215 sats takes 6; any other takes 6 × its size ÷ 16,777,215, the whole part, not
// under the smallest count and not over 6 (LND adds an amount pushed to it to the size; a wallet that funds a channel
// here pushes none). 0.135.0–0.161.0 stated "3 to 6" whatever the LND: on LND 0.21 a channel under 5,592,405 sats
// takes 1, and the wallet's own check showed the difference on every channel it funded.
const LND_OWN_MIN_021 = 1;                // lnd from 0.21.0
const LND_OWN_FULL_SATS = 16777215;       // the size at which the count reaches 6 (and above which it is always 6)

/// The smallest count of LND's own rule for a version: { lowest, known }. A version that cannot be read gives the
/// lower of the two (1) and known = false; the caller then states a range that holds under either rule.
function ownRule(lndVersion) {
  const p = parseVersion(lndVersion);
  if (!p) return { lowest: LND_OWN_MIN_021, known: false };
  return { lowest: (p[0] > 0 || p[1] >= 21) ? LND_OWN_MIN_021 : LND_OWN_MIN, known: true };
}

/// LND's own count for a channel of `sats`, with `lowest` as the rule's smallest count.
function ownConfs(sats, lowest) {
  const size = Math.floor(Number(sats));
  if (!Number.isFinite(size) || size <= 0) return lowest;
  if (size > LND_OWN_FULL_SATS) return LND_OWN_MAX;
  return Math.max(lowest, Math.min(LND_OWN_MAX, Math.floor(LND_OWN_MAX * size / LND_OWN_FULL_SATS)));
}

/// LND's own rule as this box states it: { min, max, words } for channels of minSats to maxSats on this LND.
/// `lnd` not given (the adapter has not asked LND yet): the rule through 0.20 over every size, as 0.135.0 stated it.
function ownStatement(lnd) {
  if (!lnd) return { min: LND_OWN_MIN, max: LND_OWN_MAX, words: '' };
  const short = String(lnd.version == null ? '' : lnd.version).trim().split(/\s+/)[0].slice(0, 30);
  const lo = Math.floor(Number(lnd.minSats)), hi = Math.floor(Number(lnd.maxSats));
  const sized = Number.isFinite(lo) && Number.isFinite(hi) && lo > 0 && hi >= lo;
  const r = ownRule(lnd.version);
  const min = sized ? ownConfs(lo, r.lowest) : r.lowest;
  // a version that cannot be read: the largest count is the older rule's, so the range holds under either
  const max = sized ? ownConfs(hi, r.known ? r.lowest : LND_OWN_MIN) : LND_OWN_MAX;
  const sizes = sized ? 'for channels of ' + lo.toLocaleString('en-US') + ' to ' + hi.toLocaleString('en-US') + ' sats' : 'for a channel of any size (this box\'s channel sizes were not read)';
  const ver = r.known ? 'as LND ' + short + ' has it' : 'LND\'s version could not be read' + (short ? ' ("' + short + '")' : '') + ' — 1 from LND 0.21, 3 before it';
  return { min, max, words: ', ' + ver + ', ' + sizes };
}
const CONFS_MAX = 144;                    // the registry refuses more

/// CHAN_CONFS as written → { min, max }, null when not set, or { problem } when it cannot be read.
function parseStated(v) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  if (!s) return null;
  const m = /^([0-9]{1,3})(?:\s*-\s*([0-9]{1,3}))?$/.exec(s);
  if (!m) return { problem: 'CHAN_CONFS="' + s + '" is not a number ("3") or a range ("3-6")' };
  const min = Number(m[1]), max = m[2] === undefined ? min : Number(m[2]);
  if (min < 1 || max < min || max > CONFS_MAX) return { problem: 'CHAN_CONFS="' + s + '" must be from 1 to ' + CONFS_MAX + ', the first number not above the second' };
  return { min, max };
}

/// bitcoin.defaultchanconfs in an lnd.conf: the number (0 = the line is absent or 0, LND's own rule applies);
/// null = no path, or the file could not be read.
function readDefaultChanConfs(path) {
  const p = String(path || '').trim();
  if (!p) return null;
  try {
    const txt = fs.readFileSync(p, 'utf8');
    const m = /^\s*bitcoin\.defaultchanconfs\s*=\s*([^\s;#]+)\s*$/mi.exec(txt);
    if (!m) return 0;
    return /^[0-9]+$/.test(m[1]) ? Number(m[1]) : 0;
  } catch (_) { return null; }
}

/// What this provider states: { min, max, from, problem }. `from` says in plain words where the numbers came from.
/// `lnd` (0.162.0): { version, minSats, maxSats } — the running LND's version and this box's channel sizes; used only
/// where LND's own rule applies.
function chanConfs(env, lnd) {
  const e = env || {};
  const stated = parseStated(e.CHAN_CONFS);
  const problem = (stated && stated.problem) || '';
  if (stated && !stated.problem) return { min: stated.min, max: stated.max, from: 'CHAN_CONFS', problem: '' };
  const n = readDefaultChanConfs(e.TATARA_LND_CONF);
  if (n !== null && n >= 1 && n <= CONFS_MAX) return { min: n, max: n, from: 'bitcoin.defaultchanconfs in ' + String(e.TATARA_LND_CONF).trim(), problem };
  const own = ownStatement(lnd);
  if (n === 0) return { min: own.min, max: own.max, from: "LND's own rule (" + String(e.TATARA_LND_CONF).trim() + ' sets no bitcoin.defaultchanconfs)' + own.words, problem };
  return { min: own.min, max: own.max, from: "LND's own rule, assumed (lnd.conf not read — set CHAN_CONFS if it sets bitcoin.defaultchanconfs)" + own.words, problem };
}

const words = (c) => (c.min === c.max ? String(c.min) : c.min + ' to ' + c.max) + (c.max === 1 ? ' confirmation' : ' confirmations');
function bootLine(c) {
  return '[ChanConfs] a channel a wallet funds is usable after ' + words(c) + ' · from: ' + c.from + (c.problem ? ' · NOT USED: ' + c.problem : '');
}

module.exports = { chanConfs, parseStated, readDefaultChanConfs, bootLine, words, ownRule, ownConfs, ownStatement, LND_OWN_MIN, LND_OWN_MIN_021, LND_OWN_MAX, LND_OWN_FULL_SATS, CONFS_MAX };
