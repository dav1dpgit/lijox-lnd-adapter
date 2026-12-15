'use strict';
// lease-new-start.js — 0.154.0 (S78 Tue 2026-12-15 — the operator's words of 12-14 "let's update channel leases to 180
// days, all open channels get a new start", and his "Yes" of 12-15 to: the adapter's own default from 60 to 180 days,
// and the new start by a command run on each box).
//
// THE LEASE is the number of days a wallet's channel may go unheard-from before this provider closes it
// (`LEASE_DAYS`; the Console's row says "silence before close"). A NEW START sets the moment every channel was last
// heard from to NOW, so that no channel is closed for silence before one whole term has passed from this moment; it
// takes away any per-channel term SHORTER than the box's own term (a longer one is kept), and it takes away the mark
// "warned once", so that the one warning can be sent again in the new term.
//
// It is asked for ON THE BOX, never from the Console (the operator, 2026-11-14: "the Console only receives
// information"; a lease close is a close by force, which is money):
//     node lij-adapter.js --lease-new-start
// That command only writes a request file in the adapter's data folder and exits. THE RUNNING ADAPTER reads the file
// within half a minute (and at its next start), copies `lease-state.json` beside itself first, changes the records it
// holds in memory, writes them, and says in the journal what it did. The command never writes the lease's records
// itself: the running adapter holds them in memory and would write its own copy over a file changed under it.
//
// This file closes nothing, opens nothing, pays nothing and asks LND nothing. Everything it changes is a time, a
// per-channel term and a mark in the lease's own records.
const fs = require('fs');
const path = require('path');

const REQUEST_FILE = 'lease-new-start-request';
const requestPath = (dataDir) => path.join(dataDir, REQUEST_FILE);

/// The command's part: write the request. Returns the file's path.
function writeRequest(dataDir, nowMs) {
  const file = requestPath(dataDir);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ asked_ms: nowMs }) + '\n', { mode: 0o600 });
  return file;
}

/// The running adapter's part, first step: is there a request? It is taken ONCE — a request file that cannot be
/// removed is not acted on (it would be acted on again at every look). Returns { asked_ms } or null.
function takeRequest(dataDir) {
  const file = requestPath(dataDir);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  try { fs.unlinkSync(file); } catch (_) { return null; }
  let asked = 0;
  try { asked = Number(JSON.parse(text).asked_ms) || 0; } catch (_) {}
  return { asked_ms: asked };
}

/// A copy of the state file as it stands on disk, made BEFORE anything is changed. The name carries the moment in
/// UTC; a copy of that name is never written over. Returns the copy's path, or '' when there is no state file yet.
function backup(statePath, nowMs) {
  if (!fs.existsSync(statePath)) return '';
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  let bak = statePath + '.bak-new-start-' + stamp;
  for (let i = 2; fs.existsSync(bak); i++) bak = statePath + '.bak-new-start-' + stamp + '-' + i;
  fs.copyFileSync(statePath, bak, fs.constants.COPYFILE_EXCL);
  return bak;
}

/// The change itself, on the records in memory. `days` is the box's own term (LEASE_DAYS).
/// Returns { channels, terms_removed, terms_kept, warnings_cleared, rows } — `rows` says, per channel, what stood
/// before and what stands now (for the lease's log).
function apply(state, nowMs, days) {
  const out = { channels: 0, terms_removed: 0, terms_kept: 0, warnings_cleared: 0, rows: [] };
  if (!state || !state.channels || typeof state.channels !== 'object') return out;
  if (!Number.isFinite(nowMs) || nowMs <= 0) throw new Error('the moment of the new start is not a time');
  if (!Number.isFinite(days) || days <= 0) throw new Error('the box\'s own term (LEASE_DAYS) is not a number of days');
  for (const [cp, rec] of Object.entries(state.channels)) {
    if (!rec || typeof rec !== 'object') continue;
    const own = (typeof rec.ttl_days === 'number' && rec.ttl_days > 0) ? rec.ttl_days : null;
    const row = { chan_point: cp, peer: String(rec.peer || '').slice(0, 16), last_seen_ms_before: rec.last_seen_ms || 0, ttl_days_before: own, warned_before: !!rec.warned_ms };
    rec.last_seen_ms = nowMs;
    rec.last_source = 'new start';
    if (own !== null && own < days) { rec.ttl_days = null; out.terms_removed += 1; }
    else if (own !== null) out.terms_kept += 1;
    if (rec.warned_ms) { delete rec.warned_ms; out.warnings_cleared += 1; }
    row.ttl_days_now = (typeof rec.ttl_days === 'number' && rec.ttl_days > 0) ? rec.ttl_days : days;
    out.rows.push(row);
    out.channels += 1;
  }
  state.new_start_ms = nowMs;
  return out;
}

module.exports = { REQUEST_FILE, requestPath, writeRequest, takeRequest, backup, apply };
