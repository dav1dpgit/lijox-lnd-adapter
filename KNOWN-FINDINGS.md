# KNOWN FINDINGS — RELEASE BLOCKERS
This repository MUST NOT go public while this file lists anything.

| # | file | what | fix |
|---|------|------|-----|
| — | (empty — milestone 1 complete, v0.47.0) | | |

History: seven operator-identity couplings were imported knowingly at
ee53b20 and removed in milestone 1 (peer/pubkey/WAN-IP literals →
operator config; registry default → optional/empty; PUBLIC URLs +
origin lists → REQUIRED with startup refusal; delegate store path →
LIJ_DATA_DIR/__dirname). Gate rule stands: full-tree scan with the
maintainer's private patterns file before any release tag.

## 2026-11-05 — wallet trusts LSP: the funding is published only once the wallet has claimed (0.124.0)

**The hole.** A JIT open published the channel's funding transaction BEFORE the wallet had claimed the payment
(`OpenChannelSync` builds, signs and publishes in one call). When the wallet refused — Oct 6: the wallet rejected its own
payment; the provider was out ~519 sats of chain fees and 35,400 sats of capital for a day — nothing came in. A hostile
wallet, or a million throw-away wallets, could repeat it for free. The JIT guard (0.104.0 / 0.111.0) limited the damage;
it did not remove the hole. The adapter had advertised `client_trusts_lsp: true` since v1 without doing it.

**The fix (jit-funding.js; the wallet repo's docs/design/jit-trust/wallet-trusts-lsp-v0.1.md).** For a wallet whose init
features carry bit 261 (LiJ engine v363+; read from LND's `ListPeers`), the channel is opened through LND's streaming
`OpenChannel` with a PSBT funding shim and `no_publish`: LND sets `NoFundingTxBit` and never stores or publishes the
transaction (v0.20.1-beta lnwallet/reservation.go 400–403, funding/manager.go 758–773 and 2811 — not at funding_signed,
not at a restart). The adapter funds it with `FundPsbt` (the coins leased under its own lock id for 48 h), signs it with
`FinalizePsbt` (publishes nothing), writes the record — the signed bytes included — to `DATA_DIR/jit-held-funding.json`
BEFORE LND learns the txid, then `FundingStateStep(psbt_verify, skip_finalize)`; LND goes on to funding_created; the
zero-conf channel is open with its funding unpublished; the payment is forwarded exactly as before. Claimed → the record
says `paid` before the payer is settled, then `PublishTransaction`. Refused → `AbandonChannel` (i_know_what_i_am_doing —
the PSBT shim sets no thaw height), `ReleaseOutput` for every coin, and the peer message `JitFundingAbandoned` (32823) so
the wallet drops a channel it owns nothing in (LND itself tells a peer nothing about an abandoned channel —
peer/brontide.go 2178–2194). ONE open function serves both rails (the interceptor's and the delivery rail's). Wallets
without the bit get the publish-first open, unchanged.

**The sweep** (boot + every minute) finishes what a crash interrupted: a `funded` record LND never listed → coins
released; a `held` channel with the wallet's balance > 0 → published (the promise is kept); `held`, empty and idle ten
minutes → abandoned; a channel gone from LND that this adapter did not abandon → `orphan`, RED on the Console (if the
wallet had claimed, the provider owes it); `paid` → published; `published` → sent again every ten minutes until one
confirmation (read from LND's transaction list — `/lnrpc.Lightning/GetTransactions`; a key without it: see **0.147.1.**
below); stray leases released. `GET /v1/jit-funding/status` answers a wallet's question about its own record — the
engine's audit drops a channel it owns nothing in only when this provider says `abandoned`.

**The guard.** A held-funding failure counts in its own column (`abandoned_24h`) and toward the wallet's own block, never
toward the arm or the halt: nothing was published, no chain fee bled, and counting it would hand three throw-away wallets
a free switch that turns JIT off for everyone (DP, question 3 of the design).

**The key.** Six more RPCs — OpenChannel, FundingStateStep, FundPsbt, FinalizePsbt, ReleaseOutput, ListLeases (MACAROON.md).
The boot probe ("[JIT-HOLD] key probe") says whether the key has them; without them every open publishes first, as
before, and `/health` and `get_info` say `jit_funding_hold.key_ok: false`.

**Not changed.** The forward itself, the fee law, the promise clock, the offline hold, the Terminus channel type (the same
parser arm serves both open calls — fork rpcserver.go 2327–2341), the funding fee (1 sat/vB, as the old open).

## 2026-11-10 — Register amount sharing: the agreed rate on a shop's static QR (0.125.0)

**What it is for.** A shop runs the wallet's Register mode beside its own register. The customer types the register's
total in the shop's currency; the figure on the shop's screen must be the figure the customer typed. Until now two
wallets converted at two rates at two times, and the Register valued the payment at a third.

**What this adapter now does** (`register-quote.js`; the design is the wallet repo's docs/register-mode-plan-v2.md and
-v2.1.md):
- **The Register answer.** A first call with the flag `?register` (the shop's Register QR; a `name@host` lookup never adds
  it) answers with the shop's business name as the payee line, the shop's currency and rate in LNURL PR #251's shape
  (`currencies`: code, name, symbol, decimals, `multiplier` = msats per smallest unit, three decimals) with
  `quote.expires`, and a callback address that carries a **rate stamp** in its path: `/lnurl/cb/<name>/r/<stamp>`.
- **The plain answer hides the business name again.** A lookup without the flag gets "Pay <name> — Lightning in a Jar",
  as before 0.119.1. The business name reaches a payor only through the Register QR.
- **The stamp** is this provider's own text — name, currency, multiplier, decimals, expiry, a random id — under an
  HMAC-SHA256 with a key kept in `DATA_DIR/register-stamp.key` (made at first use, mode 0600). Ten minutes unused; one
  use. It says nothing about the payor.
- **The stamped callback** makes the invoice for exactly the msats sent, with a 10-minute life (a plain one keeps 20),
  and writes on the entry "this invoice, these msats, at this rate" plus the figure in the shop's currency by the one
  rounding rule (round half up, both ways). It also accepts PR #251's `amount=<smallest units>.<CODE>`.
- **Never a refusal over the stamp.** Unreadable, changed, made for another name, past its ten minutes, already used with
  another amount or on an invoice already paid → the request is a plain one (no rate recorded), and the journal says why.
  The same stamp with the same msats while its invoice is still unpaid returns the same invoice (a wallet asking again
  after a lost answer).
- **The shop's currency** is filed by the shop's wallet with its name (`POST /lnurl/display`, the new `currency` field;
  the proof then covers `<the display record>:<CODE>`). No currency filed, or no rate held for it → the Register answer
  carries the name alone and the placeholder stamp `-`.
- **The Register's reads**, token-gated and owner-only under the node key's proof: `GET /lnurl/register/open` (the
  invoices asked for at an agreed rate and not yet settled, in the order asked) and the `register` record on
  `GET /lnurl/note/<hash>`.

**What a payor's wallet needs.** Nothing: the stamp rides the callback address every wallet calls back unchanged. A
wallet that reads `currencies` can show the shop's currency and convert with the multiplier.

**0.125.1.** `GET /lnurl/note/<hash>` (owner-only, as before) also answers `invoice_msat`, `delivered_msat` and
`fee_kept_msat` for any payment to the name — the Register shows a provider fee on its own line for a plain payment too.

**0.126.0.** The channel state file's holder (`peer-storage.js`; `POST /v1/peer-storage/put | meta | get`). A wallet
keeps one encrypted file here, 65,531 bytes at most — the size and the rule of BOLT #1110 peer storage (bytes the holder
cannot read, the latest only, given back to its owner), carried over HTTPS because LND has no peer storage messages in
any release. Known limits: (1) the holder is the wallet's channel partner — the one party that gains from handing back
an old file; the wallet does not trust it for freshness and checks a restored state against its Black start kit, held
by parties that do not gain. (2) Any node key that proves itself is held for, up to 20,000 wallets; a key costs nothing
to make, so the cap can be filled by someone who wants to — a full holder refuses new wallets and keeps serving the
ones it holds. (3) A lower number is refused, but the number is the wallet's own clock: a wallet whose clock was far
ahead once cannot store again until real time passes that number or the operator removes its two files in
`DATA_DIR/peer-storage/`. (4) Each request costs one LND `verifymessage`; the limits are 600 an hour per address and
300 an hour per key (`PEER_STORAGE_IP_PER_HOUR`, `PEER_STORAGE_KEY_PER_HOUR`).

**0.127.0.** A delivery in parts (`deliver-parts.js`; `deliverInParts` in `lij-adapter.js`). Found in the field
2026-11-11: a wallet with two channels and over 500,000 sats of room in total could not be paid 420,000 sats to its
Lightning address by another wallet on the same provider. `deliverToWallet` sent one HTLC over the one channel with the
most room, and an amount above that room went to a new channel open whatever the other channels held. Now the channels
are read together: when they have the room, each takes a part (the most room first), all parts under the one hash, and
nothing is opened; `walletReceivable` answers the same way, so no opening fee is quoted for an amount the parts carry.
Known limits: (1) proven only against stand-ins in `deliver-parts.test.js` — LND's handling of several `SendToRoute`
calls for one hash is read from its source, and the first field run is the proof; (2) every channel taking a part must
be active, otherwise the delivery waits for the next sweep; (3) if one part fails, the others wait in the wallet until
its own timeout for an incomplete payment, and the delivery is tried again after that; (4) a wallet paying an INVOICE
of another wallet on this provider still asks for one route for the whole amount — that send is not split to fit the
receiving wallet's channels (the wallet's engine decides the split from its own channels only).

**0.127.1.** Two things from the UM890's journal of 2026-11-11 05:56 (a 410,000-sat address payment to a wallet whose
two channels had 269,029 sats of room at most). (1) THE CHANNEL AN OPEN DELIVERS OVER. `deliverToWallet` opened a new
channel and then waited for "a channel" only while it had none in hand — a wallet that already had a channel kept the
old one, so the payment went into the channel without the room (LND: `TEMPORARY_CHANNEL_FAILURE` on our own link),
the new channel was abandoned unused, the guard filed the failure under the OLD channel's funding point, and after two
tries the wallet was blocked from JIT opens for 24 hours; the next payment was then refused at once. The delivery now
goes over the channel that call opened, found by its funding point. Every delivery-rail open for a wallet that already
had a channel was exposed to this; a wallet with no channel was not. A wallet blocked this way is released from the
Console. (2) `parts_sats` in the route answer: a request for a wallet on this provider that no one channel can carry
but its active channels together can is still answered `no_route`, now with the part sizes that fit; a wallet engine
that knows the field can send the payment in those parts (no engine reads it yet).

**0.127.2.** No change to what the adapter does: one comment line in `deliver-parts.js` reworded before the public
release. A box on 0.127.1 runs the same code.

**0.127.3.** The Console's JIT guard line (`console.js` `jitGuardLine`). Found in the field 2026-11-12: with one wallet
blocked from JIT opens after two held-funding opens failed, the Guardrails pane read "none in the last 24 h" and, under
it, "1 wallet blocked from JIT opens". The first line counts only opens whose funding was PUBLISHED and then failed
(the figure that arms and halts the guard); held-funding failures and a wallet's own block are counted apart. The line
now says what it counts — "no JIT open with published funding failed in the last 24 h" — names the held-funding
failures and the blocked wallets beside it, and is not shown as all clear while either exists. With nothing failed and
nobody blocked it reads "no failed JIT open in the last 24 h". No change to the guard itself.

**Order of the rides.** This adapter can ride before the wallet page that uses it: older pages never send the flag and
never file a currency. One visible change at the ride: a plain address lookup stops showing the business name.

**Not changed.** The hash pool, the hold, the hand-on to the payee, the fees, the range check (it still applies to
every request), the 20-minute life of a plain invoice.

## 2026-11-10 — the funding fee in LND's own unit, and three smaller things (0.124.2)

**How it was found.** Every journal of a held open since 0.124.1 read `funding fee 2 sat/vB (LND's 144-block estimate 1.0
sat/vB)`. LND's estimate on a quiet day is its own floor, 253 sat/kw — 1.012 sat/vB. 0.124.1 turned the estimate into
sat/vB and rounded UP to a whole number, so 1.012 became 2: every JIT funding paid about twice the rate it was meant to.

**Now.** The rate is kept in sat/kw from LND's answer to LND's call, with no rounding (1 sat/vB = 250 sat/kw):
- **the held open** hands it to `FundPsbt` as `sat_per_kw` (field 11 of FundPsbtRequest at v0.20.1-beta) — exact;
- **the publish-first open** (`OpenChannelSync`) takes whole sat/vB only (`sat_per_vbyte`, field 1 of
  OpenChannelRequest), so it takes the NEAREST whole sat/vB to the same number (1.012 → 1; 1.6 → 2);
- the floor and cap dials stay in sat/vB (`LSPS2_FUNDING_FEE_MIN_SAT_PER_VB`, `_MAX_SAT_PER_VB`); the rate is never
  below LND's own relay floor of 253 sat/kw, which LND would refuse.
The journal line names the unit: `funding fee 253 sat/kw = 1.01 sat/vB, given to LND in sat/kw (…)`.

**A journal line when "paid" is written.** `[JIT-HOLD] PAID written for <funding> (was held) — on disk before the payer is
settled; the publish follows`. The code always wrote `paid` before the settle and published after; nothing in the journal
showed that order.

**Refused opens are off the fee ladder.** A JIT open was counted on the wallet's open fee ladder at the open. A held open
that ended with its funding never published (abandoned on the wallet's refusal, or cancelled) is not an open the wallet
got; its stamp now comes off that wallet's ladder — exactly the stamp that open wrote (`ladder_ts` on the held record),
once (`ladder_off`). A record revived to a real channel goes back on. The publish-first open is unchanged: its funding
is public the moment it opens.

**Not changed.** The dials' names and defaults; the 144-block target; the sweep; the key (no new URI — `FundPsbt` was
already in it).

## 2026-11-05 — the review's fixes (0.124.1): the timeout trap, the fail-closed abandon, the polled fee

**How it was found.** Before 0.124.0 rode, an independent review (fresh eyes; it read the adapter, the engine and LND
v0.20.1-beta's source) was asked eight questions about the held open's money paths. Three findings could lose money; a
dozen were smaller. DP: "Go ahead." The design round is the wallet repo's docs/design/jit-trust/wallet-trusts-lsp-v0.3.md.

**1. The timeout trap (money).** Once `FundingStateStep(psbt_verify)` has been sent, LND finishes the channel ON ITS OWN:
the one-shot signal in `PsbtIntent.Verify` fires (lnwallet/chanfunding/psbt_assembler.go 293–303), `Cancel` shares that
one-shot and so changes nothing afterwards (439–446), the funding manager's zombie sweeper never expires PSBT reservations
(funding/manager.go 5233–5252), and the `OpenChannel` RPC loop does not watch the stream's context. 0.124.0's open, on its
25-s deadline or a dropped connection, sent `shim_cancel`, released the coins and closed the record as `cancelled` — while
LND could still open the channel when the wallet answered late. A payment could then land over a channel whose record was
closed; the payer would be settled; nothing would publish; the released coins could be spent elsewhere, making the held
transaction unpublishable for good. FIX: after the verify is sent (`verify_sent_at`, stamped before the call) nothing is
released on a failure; the record stays `funded`; the sweep frees the coins only on LND's own proof that the reservation
is dead — the wallet peer absent from `ListPeers`, or its `last_flap_ns` after the verify (LND cancels a peer's
reservations when it disconnects: server.go 4616 → `CancelPeerReservations`). A channel in LND's pending list counts as
present. A channel LND lists against a `cancelled`/`abandoned` record is RED and revived to `held`. The stream is
cancelled once `chan_pending` has been read (LND's RPC loop would otherwise sit until `chan_open`).

**2. The abandon's race (money, narrow).** `abandon()` read the channel once (balance, HTLCs) and then told LND to abandon;
a payment landing between the two calls would be the wallet's sats in a channel LND then wipes (`AbandonChannel` checks
nothing — rpcserver.go 3283–3301). FIX: the record goes to `abandoning` FIRST and the payment paths refuse it from that
moment (`lnurlpClientChannel` skips it; the interceptor FAILs a real-channel forward whose scid maps to it); a 2-s grace
lets a send that picked the channel a moment ago reach LND; then LND is read; only a channel just read EMPTY is abandoned.

**3. Fail-open on an LND read error.** The abandon went ahead "by the verdict" when LND could not be read. FIX: it stops,
the record goes back to `held`, the sweep retries. Only an empty channel just read is ever abandoned.

**The smaller ones, all fixed.** The sweep honoured a flow's claim on a record (`live`) before publishing — a claim could
wait up to ten minutes; publishes now come first. The late settle (the in-flight park) wrote the SETTLE before `paid`;
the order is now `paid` first on all three rails. The delivery rail published the held funding when the payment went over
ANOTHER listed channel; now only when the paid channel IS the held one. An orphan's lease was released as a stray though
an orphan can come back; it is kept. A `funded` record whose channel sat in LND's pending list read as "never listed";
the pending list is read. A crash between `FundPsbt` and the record left a lease nobody knew for 48 h; a pre-fund record
(`funding`) is written BEFORE `FundPsbt` and released by the sweep after ten minutes. A crash inside `abandon()` made a
false orphan; the `abandoning` state is finished by the sweep. A claim on a closed record was swallowed; `markPaid` now
moves any unpublished record with the bytes and says MANUAL ATTENTION. The signed transactions lived in one file; each
record also has a copy in `DATA_DIR/jit-held-funding.d/`, and a corrupt state file rebuilds from them, loudly. Abandoned
records were pruned after 14 days so a wallet away longer learned nothing; a tombstone answers "abandoned" for good.

**The fee (DP 00:01, "Go with polling the correct current fee rate, floored at 1 sat/vB", "the dials as variables").**
Both opens — the held one in `FundPsbt`, the publish-first one in `OpenChannelSync` (`sat_per_vbyte`, field 1) — now
carry LND's estimate (`/v2/wallet/estimatefee/{target}`, sat/kw × 4 / 1000, rounded up) for `LSPS2_FUNDING_FEE_TARGET_CONF`
blocks (144), never below `LSPS2_FUNDING_FEE_MIN_SAT_PER_VB` (1), never above `LSPS2_FUNDING_FEE_MAX_SAT_PER_VB` when set
(0 = no cap); no estimate → the floor. Until 0.124.0 every JIT open carried a hard-coded 1 sat/vB — the Oct 6 fee was the
same number. The rate used is in the record and on the Console.

**Noted, not changed.** `/v1/jit-funding/status` is gated by the shared route token like every wallet route: a wallet of
this provider holding the token can read another wallet's held-funding state word if it already knows that wallet's node
key and the outpoint (information only; it cannot cause a drop). The engine's `funding_known_to_books` input is always
false for an inbound channel (the wallet's books hold its own transactions) — the on-chain check that matters is
`confirmations`; the engine note says so.


## 2026-11-04 — the state kit's receipts on the Backups pane (0.123.0; the box recovery v0.1)

**What had one copy.** The float wallet of Lightning pays on-chain (the float itself and the key of every open lock), this
adapter's env (the VAPID pair — every Wake push subscription dies with it; the take-back seed; the console secret), its
state files (the push subscriptions, the wallets' Black start kit copies, the Lightning-address names, the Push Keys,
the lease state, the on-chain pay records, the Mix), bitcoin.conf's rpcauth lines, the tunnel's credentials, the units —
each on the box only. The SCB kit covered the channels; nothing covered these (the S41 runbook docketed the adapter's
state as "v2 — its own encryption ruling").

**The state kit** (the wallet repo's `ops/um890-scb/lij-state-kit.sh`, a daily timer at 00:20 after the SCB cloud leg):
one `age`-encrypted archive of exactly those pieces plus a manifest, shipped by the SCB kit's two legs — the LAN box
(seven days kept) and the worker's new `/lsp-state` door (lij-worker 0.19.0; the SCB door's twin, its own keys, the
newest and one before, 20 MB the line) — signed by the node key as the SCB is. The age key's private half is printed and
kept with the seed words; neither leg can read a byte. Not in it: the LND seed, channel.db, wallet.db, the chain, the tapes.

**This release** adds nothing to the adapter's doors: `state-kit-status.js` READS the kit's receipts from the SCB state
folder (`LIJ_SCB_STATE_DIR`, default /var/lib/lij-scb — the manifest and `status-state-{local,cloud}.json`) and the
Console's Backups pane shows them: what is in the archive (the file count, the size, when it was built, the adapter's
sha and Core's and LND's versions it names, anything that was missing), then each leg as the SCB's — ok or failed, the
last run and the last shipment apart, stale past 26 h, the leg's words. A box without the kit sees one dim row naming
the runbook. The manifest carries file names, sizes and hashes, never a secret; the pane never shows the recipient or the
node key.

## 2026-11-04 — fractional fee rates, the provider's half (0.122.0; Lightning pays on-chain Phase 2, design v0.7)

**A floor of 4 sat/vB nobody ruled.** The chain bridge turned LND's fee estimate (sat/kw) into the bundle's whole sat/vB
with `Math.max(4, Math.ceil(kw / 250))` — every wallet on this provider believed "fast" was never under 4 sat/vB, and
every on-chain action of every wallet (sweeps, opens, closes, releases) paid at least that, however quiet the mempool.
Gone: the bundle's whole numbers are now `ceil(kw / 250)` with LND's own floor (253 sat/kw ≈ 1.01 sat/vB) and nothing
else. The bundle's fields stay whole and the protocol version stays 2 — an older wallet refuses a changed version byte.

**The exact rates, a new message.** `FeeRatesKw` (type 32821, odd — an older wallet ignores it): fast / medium / slow
in sat/kw and the relay floor of the node they come from (253: LND's), sent right after every ChainDataBundle. A v362
engine reads it and feeds its estimator the exact numbers; the picker shows one decimal.

**The rail goes decimal.** `liveLockRate` reads Core's `estimatesmartfee 1 conservative` as a decimal (Core already
floors at its relay fee: 1 sat/vB on Core 29, 0.1 on 30 and later; a guard floor of 0.1 here); the lock's fee is
`ceil(vbytes × rate)`, rounded up once; `sendtoaddress fee_rate` takes the decimal as Core does. The quote carries
`lock_rate_sat_vb` as the decimal (no engine reads it as an integer — the page only prints it), and two whole numbers for
the engine in sat per kilo-vbyte: `lock_rate_sat_kvb`, and `release_rate_sat_kvb` — Core's six-block estimate, the
suggestion for the wallet's release (the rule: never a release below the rate expected to confirm within 6 blocks; the
wallet takes the higher of its own reading and this). The lock's bump still adds 2 sat/vB. `/release` already took a
faster copy for the same hash (state `released` allowed; Core's `testmempoolaccept` + `sendrawtransaction` do the
replacement) — the wallet's speed-up (Phase 3) uses it as is.

## 2026-11-04 — the lease's one warning; the Backups pane says what, where and when (0.121.0)

**The lease's one warning (DP's item 1).** The lease closes a channel whose wallet has not been heard from in LEASE_DAYS
(any contact resets it). From 0.121.0 the hourly cycle sends ONE push to the wallet LEASE_WARN_DAYS (2) before that —
"Your channel closes in 2 days — open LiJ once to renew the channel lease for another 60 days. This will be your only
alert." (the wallet's service worker says it; the days are the lease's own term). Only a wallet with a Wake push
subscription can be reached (a live wallet needs none — its contact is the renewal); once per channel lifetime — the
stamp (`warned_ms`) lives on the lease record, which is born with the channel and pruned with it; never in dry run (a
close that will not happen is no alarm); never for an excluded channel. The push rides the ordinary wake rail
(`t: 'lease'`, `days_left`, `ttl_days`), kept at the push service for two days. The lease log records `warned`.

**The Backups pane (DP's item 2 — "what is being backed up should be listed").** The kit's two legs ship LND's
`channel.backup`, the STATIC channel backup: every channel's point and peer, enough to get the funds back by a force
close from each peer after a disaster — not balances, not keys. Balances are not a file that can be backed up safely
(an old `channel.db` restored and used broadcasts an old commitment and the peer's penalty takes the channel); LND's
recovery is seed + SCB → the peers publish their latest commitments → every channel closes at its true balance. The
local leg runs on every change of the file (and whatever else LND writes in that folder) and once a day; the cloud leg
once a day, shipping only when the file's hash changed; each run stamps ok — so the old pane's "ok 6 min ago" was a RUN,
not a shipment. The pane now says WHAT (the file, its size, the channel count, when it last changed, its hash — read from
LIJ_SCB_FILE, default LND's mainnet channel.backup) and per leg WHERE it goes and the last RUN and the last SHIPMENT told
apart (the leg's last-sha file is written only when a shipment happened). OPEN, DP's ruling 11-04: the kit does not cover
the float wallet's descriptors, the adapter's secrets and state (the take-back seed, the VAPID keys, the lease state,
the push subscriptions, the kit-holder store, the registry identity) or the box's configs — a design note "the box
recovery" comes before Phase 2/3.

## 2026-11-02 — Lightning pays on-chain, the provider's half (0.120.0)

**What it is (DP's name; the design docs/design/onchain-pay/lightning-paying-onchain-v0.6.md in the wallet repo).** A LiJ wallet pays an on-chain address from its Lightning balance: it pays this box two hold payments — A (the provider's flat fee ONCHAIN_PAY_FEE_SATS + the lock's miner fee, kept once the lock is sent) and B (the recipient's amount + the release's fee + a speed-up reserve, under the wallet's own payment hash H) — and this box's FLOAT WALLET (`core-rpc.js`: a Bitcoin Core wallet behind a whitelisted RPC user, twelve commands, never a right on LND) sends THE LOCK to a HAND-OVER ADDRESS made for this payment (`btc-tx.js`: OP_SIZE 32 EQUAL IF SHA256 H EQUALVERIFY W ELSE DROP T CLTV DROP L ENDIF CHECKSIG). The wallet releases to the recipient after one confirmation, publishing the secret; this box collects B only when the release is IN A BLOCK (LND's spend notifier; DP 20:43 — at the mempool a provider could hold both B and its coins if the release never confirmed). A wallet that never releases: at T the take-back returns the coins to the float and B is cancelled.

**The take-back is the one transaction the adapter signs** (Bitcoin Core's signer knows only the standard script shapes), under eight controls (v0.6 §9.1): every record carries an HMAC under a key from ONCHAIN_PAY_TAKEBACK_SEED and an edited record is never acted on (and never re-signed); the lock's output is re-read from Bitcoin Core and must match the script rebuilt from H, W, L, T and the amount; the destination must be an address the float reports as its own (getaddressinfo ismine); never before block T; testmempoolaccept before sendrawtransaction; the take-backs due are on the Float pane and every one is journaled; the code's fingerprint is the release row's sha256; RFC 6979 signatures, pinned by vectors (`btc-tx.test.js` against BIP-143's published signature, byte for byte). Nothing is mixed up between wallets or payments (DP 21:28): every route is signed by the wallet's node key (the `onchain-pay` proof action), a record answers only the wallet whose key is on it (another wallet's ask is "not found"), the hand-over address differs per payment, a lock pays one hand-over output, a take-back spends one lock.

**0.120.4 / 0.120.5 — DP's settings after the first payment (13:0x).** The floor is 10,000 sats (was 20,000); the provider's fee is 1,000 sats + 0.2% of the amount (ONCHAIN_PAY_FEE_PPM defaults to 2000; was 0) — both parts kept once the lock is sent; the Balances pane shows the float wallet's balance in its own box and inside Treasury; the Float pane hands out a fresh top-up address of the float wallet on a tap (getnewaddress, kept in onchain-pay/float.json until the next tap; Core cannot show the next unused address without handing it out).

**0.120.3 — and a height hint (read in LND's source, 12:4x).** LND's txnotifier also refuses a registration whose height hint is 0 ("a height hint greater than 0 must be provided") — 0.120.2's watches were refused with that message in turn, and the Console kept the first field payment open; the hint is the bound of LND's backward scan when a watch is registered after the fact, and the lock's block is now that hint for both watches. The Mix's spend watch (below) lacks the hint as well as the script.

**0.120.2 — the watches carry the output script (found in the journal of DP's first ride, 11-03 12:17).** LND's chain notifier refuses a confirmation or spend registration without the output's script ("an output script must be provided"); 0.120.0 sent none, so the lock's confirmation and the hand-over's spend were never seen — the wallet would have been paid on-chain and B never collected. Every watch now carries the hand-over output's P2WSH script. OPEN FINDING, the same shape elsewhere: tatara-channels.js's spend watch on a pool's inputs (`watchSpend({ txid, vout })`, lij-adapter.js 2703) registers with an empty script too — the Mix's "funding in a block / input went elsewhere" line never fires on LND 0.20; the inputs' scripts are needed there; its own fix and test next.

**The float's own balance is the limiter (DP 23:39).** Every quote reads the float wallet's balance from Bitcoin Core at that moment (not the ten-minute probe) and subtracts the locks of the quotes and openings already standing; a lock the remainder cannot cover is refused ("this provider's float cannot cover this payment right now"), whatever the daily ceiling still allows. The Float pane shows the balance, what standing quotes reserve and what is free.

**Off strands nobody.** ONCHAIN_PAY_ENABLED=false refuses new quotes; the watches, the collection on confirmation, the take-backs, the wake push, status and the Float pane keep running. The fence is probed at boot (a command outside the list must come back 403); an open fence refuses quotes. `onchain-pay.test.js` (70 checks) runs the happy path, the walk-away, every refusal, the controls, Off, the fence, the restart and the keeping-apart against stand-ins; `core-rpc.test.js` (17) the door; `btc-tx.test.js` (85) the bytes. The ride (the float wallet on the UM890) and the wallet's half (engine v361, page v1082) follow.

## 2026-11-02 — a pay site that refused browser wallets ended the payment; the console's Pending column lied (0.119.3)

**The fetch for the phone (DP's UX list item 2, the Bitcoin Jungle case of 10-29).** The wallet page fetches a payee's pay terms and its invoice straight from the payee's server; a server with no CORS header refuses a browser wallet, and both fetches failed with one message. Now the page tries direct first and, on a refusal, asks its provider (`POST /v1/lnurl/fetch`, `lnurl-fetch.js`) to fetch the same URL for it — only with its Privacy switch "Ask the provider" On (default On, Off means off); the LUD-06 description-hash check stays on the phone. The route is behind the route token and a per-address limit; it fetches https on 443 only, to a public address only (judged by what the name resolves to, the socket pinned to that address with the name in SNI and the Host header, so a name cannot be aimed at the box or the LAN after the check), follows no redirect, reads at most 64 KiB in 10 s, answers the body verbatim and says when it is not JSON. The journal keeps a count; the URL — the payee — is never logged: it is the wallet's business.

**The Pending pane (item 5).** Its column was headed "txid" and showed the channel's funding point cut to 16 characters; no closing txid was sent. Now three columns: the channel point, the closing txid (closing, force-closing and waiting-close rows carry one), the limbo balance. **Every shortened identifier in the console (item 1)** — pubkeys, channel points, scids, hashes, txids, outpoints — is a tap-to-copy of its full value; the JIT pane's scids, keys and hashes had been cut by the adapter before they were sent and are sent whole now. **The Balances pane (item 6)** gains a Pending box: unconfirmed on-chain + in flight + opening + closing (LND's limbo total), with the four parts under it.

## 2026-11-02 — a JIT promise died at the 10-minute quote clock while its invoice lived an hour (0.119.2)

**The promise clock (the S66 write-up "JIT promise removal clock — write-up v1"; seen in the code, not on a box).** Every JIT promise carried two clocks: the QUOTE (`promise_expires_at`, LSPS2_PROMISE_VALIDITY_SECS, 10 min, which the code's own comment calls "soft, advisory") and the RESERVATION (`reservation_expires_at`, LSPS2_RESERVATION_HOURS, 24 h, "hard" — the HTLC interceptor, the held-payment path, the same-LSP route builder and the console's "expires" column all read it). The reaper `reapExpiredJitBuys()` deleted every promise on the QUOTE clock, and ran only at the start of the next `/lsps2/buy` — from any wallet. So wallet A's invoice (the page gives it 60 minutes; the wallet registers its secret before it shows the invoice) lost its promise the moment wallet B asked more than 10 minutes later: a direct payment to A then failed (`F4: no promise + unknown SCID`); a same-LSP LiJ payer was told the invoice was stale (`REFUSING substitution`); a payment held for A while asleep failed on the wake (`promise gone for held HTLC`); a chit held for a sleeping shop read "the shop's payment code has lapsed". With few wallets the trigger was rare — the UM890's journal for the last 24 h on 11-02 had none of those lines — and it grew with every wallet added. Fixed in 0.119.2: ONE CLOCK DELETES — a promise whose secret is registered lives to the reservation; an ask with no secret (never shown, so never payable) still goes at the quote; the reaper also runs on the 10-minute sweep. Because a registered promise now lives a day, two box settings bound the memory: `LSPS2_MAX_LIVE_PROMISES_PER_WALLET` (10 — over it the wallet's oldest IDLE promise — no shards, no open in flight, no held payment naming it — is dropped for the new ask, so a shop re-making an invoice after a typo is never refused; every one busy = the ask is refused) and `LSPS2_MAX_LIVE_PROMISES` (2,000 — over it the ask is refused, 429, plain words). The console's JIT · now pane shows how long ago each promise was asked (dim past 60 minutes — a LiJ invoice's life) and names the 24-hour column for what it is. Still memory-only: an adapter restart drops every promise and every held payment (the write-up's item E, later). Not done (item D, the spec): the wallet does not tell the adapter its invoice's real end.

## 2026-10-28 — the console sorted its time columns by their words (0.119.1); the Register name reaches the payer (0.119.1)

**The console's sort (DP's finding, S65).** Clicking "lease" on the Channels pane, or "last heard" / "first seen" on the Wallets pane, ordered the rows wrongly. The sort key was parsed from the cell's TEXT: "58 d left" with the "contact · 3.2 h ago" line under it became the number 583.2; "3.2 h ago" sorted as 3.2 against "12 min ago" as 12; a month-first date became its digits. Fixed in 0.119.1: those cells carry `data-sort` — the lease as the milliseconds left (past ttl negative; no stamp, then excluded, last), the three stamps as milliseconds — and the sort reads it first; the words are only shown. console-sort.test.js lifts the two functions from the client script and pins the old defect beside the fix.

**The Register name (DP, S65 — "This bump is fine for Register"; engine v359).** A Register mode's shop name lived only on the merchant's phone; every sending wallet showed the provider's own line ("Pay <name> — Lightning in a Jar") as the payee. Now the name's owner files the display name under the node key's proof (`POST /lnurl/display`, record `display:<name>:<sha256 of the text>`; the text in its clean form — NFC, no control characters, trimmed, at most 40 code points — or refused), the entry keeps it (dropped with the name at release), and the pay terms' text/plain carries it. Note the LUD-06 seal: an invoice's description hash is over the terms served at that moment; a rename between a payer's terms fetch and the callback makes that one invoice refused by the payer's wallet (seconds, once).

## 2026-09-02 — the 30-day cliff, lost preimages, and registry-first LSP (S43)
- Engine registered static-address hashes with LDK for 30 days; the adapter
  kept free hashes forever and minted the oldest first. Any address older
  than a month whose 50 weren't consumed was refused by the phone as
  expired, the adapter retried the permanent refusal until the hold window,
  and the sender's sats sat held. FIXED: engine v229 (30-year life, `expires`
  + `index` in the registration) + adapter 0.67.0 (honors `expires`, mints
  live-only, counts live-only, cancels the outer on a definitive refusal,
  probes ListPayments for in-flight truth) + 0.67.1 (pre-0.67.0 random
  hashes retired once).
- Preimages were random per device in one storage key that was never in
  the backup bundle. FIXED: v229 derives them from the seed by index; the
  pool is a cache; v228 also ships the cache in the bundle.
- The wallet page used the LIJOX registry's FIRST viable entry as "the LSP"
  for every LNURLp call; with LiJ-Node-2 listed first, pay codes were
  minted at an LSP holding no channel (21,000-sat minimum) and UM890
  addresses starved of top-ups. FIXED: page v666 resolves the engine's peer
  by pubkey. See lightning-in-a-jar/docs/static-address-model.md.
- The delivery belt re-sent SendToRoute for the same hash after the 25 s RPC
  deadline; LND refused each with "attempted value exceeds payment amount".
  A receiver claiming after the deadline was paid without the outer
  settling (LSP loss). FIXED 0.67.0 (ListPayments probe; blind fallback on
  the Umbrel's macaroon — ListPayments is not in bake-permissions-nodelegate).

## 2026-09-03 — the fixed bolt11 open charged a different fee (S44)
Found reading the fee sites for DP's new opening-fee law. Three settings
priced a channel open: the LNURL rail and the open-amount flush charged
max(LSPS2_VAR_MIN_FEE_MSAT, LSPS2_VAR_FEE_PPM × amount) × escalators; the
FIXED bolt11 buy charged LSPS2_CHANNEL_OPEN_FEE_SATS flat (default 2,500
sats, no %, no escalators) — the 0.61.0 startup warning said that knob "is
not what this box charges" while the buy handler still charged it. Fixed in
0.69.0: one function, `channelOpenFeeMsat`, computes every opening fee
(LNURL, bolt11 fixed, bolt11 open-amount + its held-replay; LSPS1 when it
returns); knobs renamed rail-neutral (CHANNEL_OPEN_FEE_MIN_SATS /
CHANNEL_OPEN_FEE_PPM, defaults 100 / 100), the flat knob ignored with a
warning. Not a blocker; recorded so the public README can state the law.

## 2026-09-04 — the Umbrel's lease close could never run (S44)
`LEASE_LNCLI=docker exec lightning_lnd_1 lncli` on the Umbrel, and
`leaseForceClose` passed that whole string to `execFile` as the program name,
which fails ENOENT. The lease loop's close (and 0.70.0's recover-close, which
reuses it) could not have executed on that box; the UM890 (`lncli` on PATH)
was unaffected. Fixed in 0.70.1: the string is split on whitespace — first
token is the program, the rest lead the arguments. Found while reading the
Umbrel's .env line during the 0.70.0 ride; not observed in a journal.

## 2026-09-08 — a dead cooperative close lingered as "unconfirmed" in LND's wallet

**Seen:** the UM890's `walletbalance` showed `unconfirmed_balance: 189994` for days
with no activity. `lncli listchaintxns` had three 0-conf transactions labelled
`lij-broadcast:N` (the adapter's chain-bridge broadcast label): `fd916231…`
(189,994 sats to us) and two 0-amount ones. `bitcoin-cli getmempoolentry` answered
"not in mempool" for all three; `pendingsweeps` was empty.

**Cause:** `fd916231…` was a wallet's cooperative close, broadcast through this node
on 2026-09-03, then double-spent by the wallet's holder commitment (`f27b2772…`,
block 965353 — the boot force-close defect fixed by the engine's `lij_coop_hold`).
The real funds arrived via the commitment and are confirmed. LND's wallet keeps a
published transaction whose inputs were spent by another confirmed transaction as
"unconfirmed" indefinitely and counts it in `unconfirmed_balance`; the 0-amount
ones are other wallets' broadcasts LND recorded because it published them.

**Fix (operator's hand):** verify `getmempoolentry` says "not in mempool", then
`lncli wallet removetx <txid>` for each. Result: `unconfirmed_balance: 0`, confirmed
unchanged. Nothing moves; a record of an impossible transaction is deleted.

**Console:** 0.71.1's Unconfirmed on-chain pane shows such transactions (needs
GetTransactions in the macaroon). A "remove dead transaction" action behind
arm-and-confirm is on the phase-2 list.

## 2026-09-08 — the lease considered every channel, not only wallets' (found before dry run was turned off)

**Seen:** DP asked whether the lease only affects wallet channels before switching
`LEASE_DRY_RUN` off. Reading the cycle: it walked EVERY channel in `listchannels`
— exchange peers, routing peers, the other LSP — skipping only `LEASE_WORLD_PEER`
and `LEASE_EXCLUDE_CHANPOINTS`. With dry run off, any of those peers offline for
60 days (Tor hiccups included) would have been force-closed. Compounded by the
stamping defect fixed in 0.72.2 (a wallet online between hourly ticks kept
ageing). The dry run — on since the lease shipped — was the only protection.

**Fix (0.72.4, DP RULED — "a safe list of what is excluded, rather than the
reverse; I know with whom I have channels open"):** the lease considers every
channel EXCEPT the ones on the operator's exclusion list, set and saved from the
console per channel (DATA_DIR/lease-exclude.json — per instance, gitignored, never
shared). Until that list has been saved at least once, the lease refuses to close
anything, even with dry run off (`exclusion_list_unsaved` / `would_close_unsaved_list`
in the log): an unset list is not consent. The 0.72.3 wallet-recognition stays
only as the console's "wallet" label.

**Before flipping dry run off on any box:** ride ≥0.72.4, exclude every
non-wallet channel in the console (the Guardrails row must show "list saved" and
the right excluded count), read `lease-log.ndjson` for `would_close` (wallet
channels only), and re-seed if stamps predate 0.72.2.

## 2026-09-10 — the "admin" secret was public, and one admin route sat on the internet

**Seen:** while comparing against Alby Hub's 2026 management-API breach. The adapter's
`ADAPTER_SECRET` is by design the route token every wallet receives from the registry
(`route_macaroon`) — a capability token, public. The setup guide (0.71.0) called it
"admin and route auth", and `GET /admin/registry/channels` (the wallets' channel
records) was served on the public API behind that token, i.e. to anyone.

**Fix (0.74.0):** the route is retired (410); the records are on the console's
Wallets pane (loopback + Tailscale, TOTP). Docs corrected: there is no admin secret
on the public API and nothing must ever be gated by the route token alone. The console
remains the only management surface and never reaches the internet.

## 2026-10-24 — the external review (Kimi K3 via OpenRouter; S63): four adapter findings fixed in 0.111.0

**Seen:** the review package built from f9312fb (the public-API extracts of lij-adapter.js plus the modules); every
finding checked against the whole tree before anything changed.

- **Anyone could force-close every idle wallet channel.** `POST /lease/ttl` sat behind the published route token and
  accepted 0.0001 days; `GET /lease/status` listed every channel point; the next hourly cycle closed. `/health/jit`
  (the operator's float, every wallet's balances, live promises, held payments) and `/ops/loops` (backup staleness)
  answered the same token. **Fix:** the four routes answer 410; the data and the setter are on the console (loopback +
  Tailscale, TOTP): GET /console/lease, the lease setter on each channel row (floor one day, arm + confirm), the JIT · now
  pane. The lease was put into dry run on both boxes the night the finding landed and comes off with this ride.
- **Anyone shown a JIT invoice could make the payment fail.** `/lsps2/register_secret` let any caller overwrite a
  promise's payment secret (the scid is in the invoice's route hints); the forward then carried the wrong secret, the
  wallet refused it after the channel had opened, and the failure counted toward the guard. The hash-keyed store (plain
  invoices) overwrote too and its 500-entry FIFO could be flushed with junk. **Fix:** the first registration wins (the
  wallet registers before it shows the invoice; the same values again are fine; other values are refused 409); the hash
  store is bounded by count (5000) and age (nothing younger than two hours is evicted; full = 503).
- **A payment larger than its promise opened a channel that could never carry it.** The fixed-promise path had no
  branch for an HTLC above size + fee: the channel was sized from the promise, LND refused the bigger forward after the
  funding was published, the operator paid the open's chain fee, the payee paid nothing. The open-amount flush capped the
  sizing and forwarded the full sum (the same outcome). **Fix:** an HTLC above the promise is failed back at the door
  (TEMPORARY_CHANNEL_FAILURE), nothing opens; an open-amount set above the ceiling is refused whole, on the live path and
  on the replay. A payer who overpays a fixed-amount JIT invoice is refused now — rare, and the right side to err on.
- **One wallet could switch JIT off for everyone, for free, as often as it liked.** The guard counted funded-but-failed
  opens; three from one wallet (a wrong secret for its own promise suffices) halted JIT on every rail until released.
  **Fix (DP's ruling):** the halt counts DISTINCT WALLETS — his failsafe for a griefer with a million wallets stands, wallet
  number three still halts JIT for everyone; a single wallet's repeat failures block THAT wallet alone at
  JIT_GUARD_WALLET_AT (default 2; not 1 — S46's Register-QR incident was a wallet refusing payments because its block
  height lagged), for 24 h after its last failure or until released from the Console's Guardrails, which lists the
  blocked wallets. What remains, stated plainly: three throwaway wallets can still halt JIT at no cost — the price of
  zero-conf JIT; the guard is the answer until a wallet pays something before an open.

Still open from the same review, in order of weight: unsigned `/client/prefs` (any wallet's hold dial set to 0); the chit
refund's double pay on a transport error; the held-HTLC pool with no ceiling; the route-lookup, Push claim and kit-store
limits; `cf-connecting-ip` trusted from any socket (harmless behind the relay kit's Caddy, which strips it — other setups
must).

## 2026-10-24 — the external review, item 3: the Lightning address is signed (0.112.0)

- **Anyone holding the published route token could take a wallet's Lightning address.** `POST /lnurl/register` and
  `POST /lnurl/release` sat behind the route token (published to every wallet, i.e. anyone) and checked only that the
  pubkey STRING in the body matched the record — and a wallet's node pubkey is in every invoice it hands out. A stranger
  could release `alice@…` and register it again under his own key with his own hashes; every payer who kept the address
  would then pay him. **Fix (DP: "3 is a go, no grace period"):** both calls carry the push-subscribe proof — a
  single-use challenge from `GET /lsps/registry/challenge`, signed by the wallet's node key over the action and the
  record asked for: `<name>:<count>:<sha256 of the hash fields>` to register (a probe signs over the empty list), the
  name to release. The adapter rebuilds the record from the body it received, so a proof for one body is no proof for
  another; the signer must be the record's key; the nonce is spent only after the signature held. Unsigned calls are
  refused (401) from 0.112.0 — wallet engine v352 / page v1061 shipped first and sign both. `lnurlp-auth.test.js`
  (a1–a2) pins the record rule with the engine's own vectors and the refusals.


## 2026-10-27 — Kimi K3.1 Pro's round 2, F13 / F24 / K6a: signed writes sign their effect (0.119.0, with engine v358, page v1074 and lij-worker 0.18.0)

DP 12:21 ("Agreed on all of 0 … and then 3. Go"). Three findings of the second round, each needing the engine, the
adapter and the worker in lockstep; each reachable only by a party on the path (the tunnel or relay operator, or a
broken TLS) who keeps a wallet's real signature and swaps what rides beside it:
- **F13 — three signed writes did not sign the data that decides their effect.** The channel record's proof bound the
  `channel_id` alone (`registry.js`: the funding outpoint, the value, the keys id and a close could all be swapped);
  the push subscription's proof bound nothing of the subscription (`handlePushSubscribe`: the endpoint and keys could
  be replaced — wake pushes to a stranger's endpoint); the Lightning-address registration's record covered each
  entry's hash alone (`lnurlpRegisterRecordId`: the secret, the life and the index were uncovered). FIXED: the records
  now bind every field — `post-channel` "<channel_id>:<sha256 over the canonical record's other fields>"
  (`channelRecordId`), `push-subscribe` "sub:<sha256 over endpoint, p256dh, auth>" (`pushSubscriptionRecordId`),
  `lnurl-register` lines of `hash:secret:expires:index` — the twins of lij-core registry_client's
  `channel_record_id`, `push_subscription_record_id` and `lnurlp_register_record_id` (engine v358), pinned by vectors
  on both sides (registry.test.js, lnurlp-auth.test.js, push-subscribe-proof.test.js). The OLD forms are accepted
  for THIS ONE RELEASE and logged ("signed in the OLD form … an engine before v358") — this release rides before the
  engine; 0.120.0 refuses them.
- **F24 — TapeDrop accepted a tape under any CONNECTED pubkey.** `/tapedrop`'s only check was that the claimed
  `client_pubkey` was a connected peer, so any connected peer could file evidence under another wallet's key. FIXED:
  a page from v1074 sends the tape as text (`tape_json`) with the node key's proof over
  `tapedrop:<tape_id>:<sha256 of the text>` (`tapedropRecordId`, lnurlpAuthCheck — the 0.112.0 digest; "tapedrop"
  joins the engine's fixed proof list) and the file holds that text; an older page's unsigned drop is still taken this
  one release through the old peer check, its file named `claimed-…` and the journal saying the attribution was never
  proven; 0.120.0 refuses unsigned drops. tapedrop-proof.test.js (10).
- **K6a — the cloud-copy push's proof bound no copy** (the worker's finding 6a: the digest was action‖nonce‖pubkey, so a
  captured authorisation could push any copy at any number). Not this repository's code: FIXED in lij-worker 0.18.0
  (`lij-backup-v2`: the digest carries the copy's fingerprint and its number; v1 still taken from older engines for one
  release) and engine v358 (signs v2, says `auth_v: 2`). Recorded here because the three ride together.
- **/recover** carried in this release is the wallet repo's v989 (the directory's two doors, the direct door first).

## 2026-10-26 — Phase C: the registry's two doors (0.118.0, with lij-worker 0.17.0 and lij-registry on the UM890)

DP 21:41: "keep the worker as the Cloudflare door. Agreed that the box has the same rules as the worker so they
behave the same. Go." (docs/design/routes/phase-c-r1.md §4.4 in the wallet repo.) Not a defect — the step recorded:
- **One registry address was all this box knew.** The LIJOX registry now has two doors — the box's direct door
  (`registry.lightninginajar.xyz`, the worker's own code under Node on the UM890 with a file store) and the worker
  on Cloudflare — kept level by a mirror the box drives. `LIJOX_REGISTRIES` lists every door this box enrolls at
  (comma-separated; the first is the one it reads); `LIJOX_REGISTRY` is read as a one-entry list; empty is
  registry-free as before. One signed record is posted to every door — the same bytes at each, so the mirror has
  nothing to level; a door older than lij-worker 0.13.0 gets the first door alone (v3), signed once more for it. The
  signed departure (`--unregister`) and every name claim, release or transfer go to each door ('taken' if any door
  says so, 'ok' if any door took it). The provider list is read from the first door that answers. The console's
  Registry row lists every door and its last answer; the snapshot carries `urls` and `doors`. A door that cannot be
  reached is that door's error for the hour, never a skipped registration elsewhere. The SCB push (ops/um890-scb's
  script) still names the worker alone — the mirror carries the copy to the box.

## 2026-10-26 — Kimi K3.1 Pro's round 2, B-19 made right and the one-open rule (0.117.0, with engine v356)

DP's 19:13 rulings: B-19 "(b). Go."; F21 "Go ahead, yes, but make sure it doesn't cause any trouble with normal
opens/payments. Be triply careful".
- **F9 / B-19 — the early-arrival sibling rescue could only misfire.** It was built for a real case (specimen 3d832527:
  the first shard of a JIT payment rode the wallet's existing real channel before any hash→promise binding existed;
  its sibling went to the alias; the aggregate starved) but keyed on `invoiceSecretsByHash`, which the engine fills
  only for PLAIN invoices — a JIT invoice registered its secret by scid, never by hash. So B-19 could never see the
  payment it was built for, and the only payments it could bind were plain-invoice ones, held with no window timer.
  Now engine v356 registers a fixed JIT invoice's secret by hash as well, with the promise's scid beside it
  (`jit_scid`); this adapter keeps the scid on the entry, B-19 binds a shard only when the hash's registered secret
  equals the promise's (the promise the entry names, else the peer's sole fixed promise — a plain invoice can never
  match), and arms the B-11 window timer when it creates the aggregate (a short set fails back and resets). The
  trampoline (B-10) skips an entry that carries `jit_scid`: a JIT invoice's held first shard is a part of a larger
  payment, and paying it alone would be refused by the wallet and trip the A2 latch against the siblings. A box on
  0.117.0 with an older engine sees no `jit_scid` and B-19 binds nothing (the secret never matches) — safe.
- **F21 — two deliveries to one wallet at once opened two channels.** An address sweep and a Push claim (or two
  payments to one name) both saw "no room" and passed the reserve check (the chain balance had not moved yet) and
  both called openChannelSync — two channels, two chain fees, the floor undercut by one funding; and a 'retry' after
  the RPC deadline re-entered while LND was still opening the first. Scoped to the DELIVERY rail only
  (`deliverToWallet`): one open per wallet at a time (`deliverOpening`; a second caller answers 'retry' — the sweep's
  next tick, as any retry); the reserve check adds the fundings of opens in flight; after a deadline the record is
  kept 90 s and the next entry reads LND's pending list for that wallet — pending means wait for it to list, nothing
  means open again. The pending list is read ONLY after a deadline, so a wallet with some other pending channel (a
  channel pool's) is never held back. The JIT interceptor path (`openChannelAndForward`, its per-promise
  `inFlightOpens` and settle-all) is untouched — DP: a working process is not to be impaired. The console snapshot
  lists `deliver_opening`.

## 2026-10-26 — Kimi K3.1 Pro's round 2, the proofs (0.116.0, with engine v355 and page v1069)

DP's rulings of 17:00/17:17 that needed the engine: F10 "Agreed", F4+F6 "Both. Agreed." (as corrected), F14 "Yes", K1
"Agreed". Engine v355 adds `lsp_proof(endpoint, action, record_id)` — the 0.112.0 proof for any action on a fixed list
(heartbeat, lsps2-pending, client-prefs, push-claim, push-deliver, push-claim-status, lnurl-note): the page assembles
the record from the body it is about to send, the engine signs the provider's single-use challenge over it with the
node key, this adapter rebuilds the record and refuses anything else (`lnurlpAuthCheck`). **A box on 0.116.0 needs
wallets on page v1069 or later** — an older page's claims, prefs and note reads are refused and its held payments do
not replay until it updates (the PWA updates on open). Deploy the page first.
- **F10 — self-declared pubkeys counted as proof of life.** `/health?client=`, the GET wake poll, `/client/prefs`, a JIT
  buy and `register_secret` all stamped `walletLastActiveMs` from a pubkey anyone can type (it is in every invoice); the
  replay gate and the wake gate read that stamp. A stranger could push a held payment's replay through while the
  phone's socket was alive but the app frozen — the open fails, the payment is failed back early. Now the stamp comes
  only from a verified proof: `POST /v1/heartbeat` (the page sends it every 30 s while open; record `hb:<unix s>`,
  within 90 s of now), the signed `POST /lsps2/pending` (`pending:<unix s>`), `/client/prefs` (`prefs:<hold_ms>`, the
  proof required — the dial was writable by anyone naming the pubkey), and the register/release/report/claim that were
  signed already. `/health?client=` and the GET poll still answer and stamp the Wallets pane's "last heard"; the buy and
  `register_secret` stamp nothing. The journal line for an unsigned ping says "contact only".
- **F4 — a stranger with a Push hash could claim at a provider under the real recipient's pubkey** (and read its
  claim-status). The claim, the delivery ask and the claim-status read carry the claimant's node-key proof over the
  hash, its own key, the secret's digest and the cross-provider fields (`claim:…`), the invoice it hands over
  (`deliver:…`), or the hash (`claim-status:…`, the fields in the query string).
- **F6 — a squat could cost the operator a JIT open and burn the hash for the real recipient.** The JIT open on a
  claim is KEPT (a new wallet needs it). The guard: a second PROVEN claimant replaces an unpaid (reserved) claim — the
  same invoice, the record now the second one's; a claim the holder has paid belongs to its claimant until it ends; a
  key whose claim delivery burned after a channel was opened for it is refused further claims that need an open for
  24 h (`claim_open_blocked`, `PUSH_CLAIM_OPEN_BLOCK_MS`); and after a burn the canceled claim invoice is DELETED from
  LND (`DeleteCanceledInvoice`, `DELETE /v1/invoices?invoice_hash=`) so the real recipient can claim the hash here
  again — LND never mints a hash twice otherwise. The key is probed at boot; without the URI the gap is logged and a
  burned claim's hash stays unclaimable here, as before. The URI is in both bake-permissions files and MACAROON.md.
- **F14, the second half — the payer's-note read** took a self-asserted pubkey as the owner: the proof is required
  (`note:<hash>:<client>`).
- **K1 — the free interval at a switch.** The wallet's release may name the provider it moves to (`transfer_to`); this
  provider then sends the registry the signed transfer (worker 0.15.0, `lijox-name:v1:transfer:<name>:<oldpk>:<ts>:<newpk>`)
  instead of a release, and the name is never free in between; the answer says `transferred`. A plain release frees
  the name as before.

## 2026-10-26 — Kimi K3.1 Pro's round 2, the numbers and F14 (0.115.0)

DP's rulings of 17:17 PDT, the ones with a number or a plain yes and no engine work in them:
- **F17 — TapeDrop had no disk bound.** A connected peer (any node through the tunnel) could post ~5 MiB an hour per
  address for good; nothing ever deleted a tape. DP: "256MiB total with the oldest past 30 days deleted first." Now
  `tapesSweep` runs before every write: at the cap the oldest tapes past the keep window go first, oldest first, until
  the new tape fits; a tape younger than the window is never deleted — a store full of young tapes refuses the drop
  (507 `TAPES_FULL`, a journal line). `TAPES_MAX_BYTES` and `TAPES_KEEP_DAYS` are box settings, on the Settings report.
- **F22 — the Lightning-address hash store had no ceiling per name.** Any proven key could grow its name's pool by
  ~20 KB a request, every request persisted. DP: "500 live entries per name." The register counts the LIVE free
  entries (reserved, accepted, settled and expired ones are not a pool), adds up to the cap and answers `capped: true`
  with the cap named; the wallet tops up at 20 live, so no wallet nears it. `LNURLP_MAX_LIVE_PER_NAME` is a box setting.
- **F14 — `/lsps2/pending` without `client` listed every wallet's held payments** (hash8, msat, deadline, client8) to
  any holder of the published route token — the reconnaissance for F10. DP: "Yes." It needs `client` now (400 without);
  the operator's whole view has been the console's JIT · now pane since 0.111.0.

## 2026-10-26 — Kimi K3.1 Pro's round 2, DP's rulings 1–3 (0.114.0): the in-flight park, the settle truth, the chit refund

DP's rulings on RULINGS.md §B at 17:00 PDT: "1. (F19) Agreed. 2. (F1) Agreed. 3. (F2+F3) Agreed. Fix this hole." While
closing F2/F3 the same two holes turned up on the LNURL-pay rail (its hold timer cancelled with no in-flight check; its
settle was never read) and on the claim side of Push (a hard timeout counted as a failed try; twelve of them cancelled
the holder's payment while LND could still deliver) — closed with the same shapes.
- **F1 — the JIT rail failed the payer back while LND still ran the inner payment.** sendToRouteV2Hard's 30-s bomb (or
  LND's "payment is in transition") answered FAIL_TEMP at once; when the inner then SUCCEEDED, LND paid the wallet from
  this node's balance and the payer had already been refunded — the operator paid the recipient. Now `jitInflight` parks
  every circuit of the hash (the request's, the promise's shards, the held record's entries) and returns HOLD; a 15-s
  probe reads ListPayments (the LNURLP belt's way): SUCCEEDED → every circuit SETTLED with the preimage plus the success
  bookkeeping (guard, PL, lease, the promise consumed); FAILED → every circuit FAILed and the guard told; neither by
  three blocks before the inbound's auto_fail_height (or six hours with no tip) → FAILed, with the one residue logged
  (`MANUAL ATTENTION hash=`: an inner that settles after that is paid from the node's balance). trampolineForwardHeld's
  fallback used to RESUME a second HTLC with the same hash after a hard timeout — it parks; a re-delivered HTLC of a
  parked hash joins the park; the held-queue watchdog re-arms (2 min) instead of failing a parked hash; the console
  snapshot lists `inflight_parked`. Without ListPayments in the macaroon the probe is blind and the block deadline rules.
- **F3 — a failed settle was recorded as settled.** `lndRequest` hands LND's error body back as data, so
  `await lndPost('/v2/invoices/settle')` never threw: "invoice already canceled" counted as settled, the record said
  taken/settled, the recipient had the sats and the sender's HTLC was later failed back by LND — a free payment. Now
  `settleInvoice` (push.js) / `lndSettleHoldOrThrow` (lij-adapter.js) read the answer; a refused settle leaves
  `settle_pending` with the preimage KEPT; the watcher retries the settle alone every 15 s (never the inner); a hold
  LND cancels under it becomes `paid_unsettled` with `MANUAL ATTENTION` in the reason and the journal (grep
  `PAID BUT UNSETTLED`). The sender's wake and the PL row follow the real settle. Sites: settleOuter, the claim's settle
  (settleIn), the LNURLP delivery and its late probe. bootResume resumes settle_pending records.
- **F2 — the window timers cancelled with no in-flight check.** The Push expiry timer, the claim-window timer and the
  LNURLP hold timer (both arms) now wait a minute at a time while `_delivering` / `deliver_inflight_at` / `_inflight_at`
  is set, and probe meanwhile. A direct delivery marks the record and, after a hard timeout or an "in flight" refusal,
  answers `{ error: 'in_flight' }` (the page shows "Not available: in_flight" until its next update says "On their
  way"); the claim side (`deliverIn`) keeps `deliver_inflight_at` and `probeIn` reads ListPayments instead of a second
  send or a counted failure. A delivery that outruns the RPC and then FAILS at LND is cleared by the probe, and the next
  window tick returns the sats.
- **F19 — the chit refund fee drain.** `/delegate/refund` paid any invoice ≤ the remainder, each with the 50-sat fee
  allowance uncounted: a 1,000-sat remainder split into a million 1-msat refunds cost the operator 50 sats a time. Now a
  part-refund invoice is refused (`PARTIAL_REFUND`, the remainder named): the invoice asks for the whole remainder or
  carries no amount; the routing fee paid counts against the chit (`refunded_msat` += amount + fee; `refund_fee_msat`).
  A failed payment still leaves the chit OWED and uncounted.

**DP's further rulings (17:17):** F10 go (engine: the heartbeat and the pending poll carry a signature; adapter 0.115.0);
F4/F6 go, as corrected (signed claim routes; the guard tightened — one failed claim-open blocks the hash 24 h; the JIT
open on a claim kept); K1 the transfer op, K2 accept with cacheTtl 30 (worker 0.15.0); the numbers — TapeDrop 256 MiB
total, the oldest past 30 days unlinked first; the LNURL hash store 500 live entries per name; /lsps1/channel removed;
the per-IP rate limit awaits his word after the walk-through; F14 yes (refuse the unfiltered `/lsps2/pending`); **W-3
logged, not changed:** raise the holder's cap and, when a kit does not fit, split it into two kits — to be done with
the Offline room / Black start revamp. Open: F9/B-19 (recommended: make it see the JIT hash — engine registers the JIT
invoice's secret by hash too; bind only on a matching secret; arm the window timer), F21 (a scenario was asked for;
given), F13/F24 (the next engine round).

## 2026-10-26 — Kimi K3.1 Pro's round 2 (0.113.1): the defects fixed without a ruling; the rest wait on DP

The second outside review (K3.1 Pro over the 0.112.0 bundle; its findings and the three checks against the tree sit in
the wallet repo at ops/review/kimi/round2/, the rulings list in RULINGS.md there). 22 of its 24 adapter findings are
real. **Fixed in 0.113.1, no policy in them:**
- **F5 — every ONLINE open-amount JIT receive since 0.111.0 neither opened nor failed.** The 0.111.0 ceiling fix removed
  the capped sizing but left ``${sizingMsat}`` in the quiescence-flush log line; in strict mode that threw before the
  open, the timer's catch only logged, `_var_flushing` stayed true (every later flush skipped) and the parts sat until
  LND's auto-fail. No test covered flushVariable. Now the line reads the sum, and a flush that throws FAILs every part,
  resets the aggregate and clears the flag — the payer's wallet retries clean.
- **F18 — one request killed the process.** `/lnurl/register` (and release) with the name `__proto__` or `constructor`
  (the regex admitted both) reached Object.prototype through the plain-object registry; `.client_pubkey.toLowerCase()`
  on it threw inside the public async handler, nothing caught it, no `unhandledRejection` handler existed, Node 22
  exited — with every held HTLC, promise and watcher in memory. Any self-made key passed the 0.112.0 proof for a new
  name. Now: those names are refused (400), the registry is a null-prototype object, the HTTP handler is wrapped (a
  throw is logged and answered 500), and an unhandled rejection is logged, never fatal (the line `[Fatal?] unhandled
  rejection kept from exiting the process` is the alarm — grep the journal for it).
- **F20** — the on-chain reserve fail-fast wrote FAIL_TEMP and returned null, which flushVariable read as "hold engaged":
  one part failed, the rest held, the promise wedged. It returns FAIL_TEMP. **F7/F8** — the post-aggregation failures in
  openChannelAndForward (no scid, no secret, the send rejected or not succeeded, the peer gone at open time, the reserve)
  left the sibling shards unresolved until auto-fail; `jitFailSiblings` fails them back and resets the aggregate at every
  one; the B-16 divert path gets the 0.111.0 overshoot gate. **F11** — two concurrent `/delegate/register` for one nonce
  both minted a funding invoice (the later write won; a paid first invoice was orphaned): the register runs under
  `withNonceLock`, a same-digest repeat answers the stored invoice. **F16** — `/health` was a live getinfo per hit:
  memoised 2 s. **F15/F23** — NWC: a register/unregister older than the connection's last accepted one is refused; REQ
  filters take full 64-hex keys only (an empty string in `authors` matched every event).

**Open, each needing DP's ruling before code (RULINGS.md §B):** F19 the chit refund fee drain (a 1-msat refund paid with
the 50-sat fee allowance, never counted); F1 the JIT rail's fail-back on a hard timeout while LND's inner payment still
runs (a late success is paid from the operator's balance — the LNURLP rail already probes; the JIT rail and
trampolineForwardHeld's RESUME fallback do not); F2/F3 the Push expiry and claim-window timers cancelling with no
in-flight check, and a failed outer settle recorded as settled; F4/F6 the unsigned Push claim (a hash squat; a JIT open
to a stranger); F10 self-declared pubkeys as proof of life (the replay gate reads them); F9 B-19's early bind sees only
plain-invoice hashes; F13/F24 signed writes that do not sign their effect (on-path only); F21 concurrent JIT opens to one
wallet; F14 the unfiltered `/lsps2/pending`; F17/F22 caps with a number in them. NOT a bug: F12 (the SQLite store is dead
code — the in-memory store runs, a known limitation).

## 2026-10-26 — DP's Push Key test (B claiming while A was offline) and the routing reports (0.113.0)

- **The sender's wallet had to be open for its own Push to settle — and nothing told it.** A holder settles the sender's
  HTLC with the preimage the recipient revealed, but LND can only settle (or fail back) an HTLC on the sender's channel
  while the sender's wallet is connected; a wallet that stays closed past the HTLC's timelock risks a force close (the
  holder's LND goes to chain to collect a settled HTLC; the sender's own LDK goes to chain to reclaim an expired one),
  and the old 40-block margin left a last-minute take with under seven hours. **DP's five points, built as 0.113.0:**
  (1) the SENDER is woken when its push is taken (`push_taken`) and when it is returned (`push_returned`), with the time
  by which to open — the lock's HTLC expiry less LND's 10-block broadcast delta, read from the sender's channel; the
  wallet page says so on the Push screen too; (2) the timelock margin is 144 blocks (`PUSH_CLTV_MARGIN_BLOCKS`; 72 h →
  576); (3) a hold fee inside the lock's fee, `PUSH_HOLD_FEE_PPM_PER_DAY` per million per day of the window, 0 until the
  operator sets it; (4) the lease skips a channel with HTLCs on it (`skip_htlcs` in the lease log) and looks again next
  cycle; (5) a claim or a delivery is REFUSED when no open channel of the sender's carries the lock's HTLC
  (`sender_channel_closed`; LND unreadable → 503, never a guess) — this node never pays a recipient against a lock it
  could only collect on-chain. `push.test.js` (102 checks) pins all five.
- **A failed send replayed the same five routes** (the LunaNode send of 2026-10-25, CoinGate refusing four times on four
  different channels; docs/design/pathfinding/pathfinding-r9.md in the wallet repo). This node's LND never learned of the
  refusals — a failure message travels back encrypted for the sender alone, and the wallet excluded one channel pair
  per try, never the node. **Fix (DP agreed 2026-10-25; only the adapter writes to LND):** `POST /v1/route/report` —
  after a send ends the wallet (engine v353) sends ONE signed report of every refusal; this node checks the signature
  (the 0.112.0 proof over `route-report` and `<hash>:<count>:<sha256 of the refusal lines>`), keeps only pairs that sat
  on routes it handed out for that hash within 15 minutes, only temporary codes, at most `ROUTE_REPORT_MAX_PAIRS_PER_HOUR`
  (20) a wallet, and writes them into its own LND's mission control (`XImportMissionControl`, no force — the macaroon
  recipe of 2026-10-25). A route ask's own `ignored_pairs` / `ignored_nodes` never write (the wallet's Routing reports
  switch Off really means off). `route/build` now takes `ignored_nodes` (the node-first rule), answers `no_route` as a
  plain 200 when LND finds no path (the engine then asks once more avoiding only the refusing channels), and journals
  every answer hop by hop. The console has a Routing reports card. `route-report.test.js` (22 checks).

**0.127.4.** Receivability first on the address rail (`receive-words.js`, the callback in `lij-adapter.js`). Found in
the field 2026-11-12: 8,000 sats sent to an address whose wallet could receive 7,510; the amount was over the channel's
room, so delivery needed a new channel, and the amount was under that provider's opening fee. The callback had made the
invoice anyway; the payer's sats were held, delivery refused, the hold was cancelled, and the payer's wallet said only
that the recipient declined. The callback now reads `walletReceivable` before it uses a hash, and refuses with an LNURL
error of at most 140 characters that says what the wallet can receive now and what a new channel costs. It also
refuses, before minting, a payment that needs an open the JIT guard would refuse. Not covered: a payment that fits when
the invoice is made and no longer fits when it is paid — that one is still refused at delivery, as before.

**0.128.0.** Two things.

*The tower* (`tower.js`, `tower-watch.js`, three routes and the start-up check in `lij-adapter.js`, a Console card).
LIJOX watch duty W1: the provider keeps wallets' encrypted penalty transactions and watches the chain for the old
states they answer. Off unless `TOWER_ENABLED=true`. What is checked: the encryption gives The Eye of Satoshi's own
test bytes; a block is believed only when its header hashes to the hash asked for; a held item is published only when
it opens with the old state's id AND spends that transaction and nothing else; after a stop the blocks missed are read
(2,016 at most — a longer gap is said in the journal and the older blocks are NOT read); the last twelve heights are
read again when their hash changes. Known limits, stated: (1) main output only — an old state's HTLC outputs are not
answered; (2) the watch looks every 30 seconds and a wallet's delay is 144 blocks, so a box down for a day can miss the
window; (3) the fee of a penalty is fixed when the wallet signs it — the box cannot raise it; the wallet sends two, at
two rates; (4) a put replayed inside its ten minutes keeps nothing twice, a drop replayed inside its ten minutes drops
again what the wallet may have put back; (5) nothing here has run against a real old state on the chain — the checks
are unit checks and a stand-in boot. The registry record does not carry the tower yet (that needs the worker's twin);
`/health` and `get_info` do.

*The chit refund* (`delegate.js`). Found 2026-11-13 while re-baking the key: the refund paid through
`POST /v1/channels/transactions` (SendPaymentSync), which LND 0.21 no longer has — the bake refused the permission, and
a refund asked of an LND 0.21 box could not have paid. No refund had failed on either box (the journal count was 0).
The refund now pays through `/v2/router/send` with the spend rail's fee limit and timeout. A payment whose outcome is
not known when the answer is due is no longer written down as failed: the chit stays `PAYING`, the answer is 503
`REFUND_PENDING`, and the next ask reads LND's own payment record — paid (200, `resolved_earlier: true`), failed (owed
again), or still unknown (409 `REFUND_IN_FLIGHT`). Before this an unknown outcome was booked as failed, and a wallet
that asked again with a new invoice could have been paid twice. `delegate-refund.test.js` (17 checks).

**0.129.0.** *The tower on the registry record* (`canonicalRegisterMsg` — the twin of lij-worker 0.21.0 — and
`registerWithRegistry` in `lij-adapter.js`). A record with a tower block signs as `lijox-register:v5`; one without
signs exactly as before, so a box with the tower off is untouched. `offered` on the record is the state at
registration; the first registration after a start is signed before the block reads have been tried and says "not
offered", and the record is sent again the moment the reads pass. A wallet must still ask the provider's `/health`
before it counts on a tower: the record can be up to six hours old.

*The joining drill* (`tower-drill.js`, the Console's Tower card, `POST /console/tower-drill`). Known limits, stated:
(1) it proves the tower published ONE answer on ONE day — not that it will tomorrow; (2) a pass needs the drilled
tower's node to relay a transaction and a miner to take it within six blocks: the answer pays twice the rate LND
estimates for two blocks, and a fee spike in those six blocks can fail a tower that did publish; (3) the drilling box
must itself be able to read blocks (its own tower turned on and watching); (4) the drill's one-time key and the answer
sit in `DATA_DIR/tower/drills.json` (owner-only) until the drill ends — losing that file while a drill runs loses the
drill amount if the tower also fails; (5) the transaction that stands in for an old state pays an ordinary script, not
a channel's: the drill exercises the tower's hint match, decryption, input check and publish, not LDK's penalty
signing (that is the wallet's side, tested in the engine). Not run against a real tower before this release — the
checks are unit checks with the real holder and watch behind a stand-in chain (`tower-drill.test.js`, 20).

**0.129.1.** The joining drill is started on the box, not from the Console. 0.129.0 put a "Drill" button and
`POST /console/tower-drill` in the Console; a drill spends the operator's coins (two on-chain fees), and the Console's
rule is that it shows information and moves no money. Both are removed. `node lij-adapter.js --tower-drill "<name or
node key>"` writes a request file (`DATA_DIR/tower/drill-request`) and exits; the running adapter reads it within
twenty seconds, removes it, and starts the drill or says in the journal why not. The Console's Tower card lists the
drills and their results. No drill was run with the button.

**0.130.0.** Who may use the tower: the voucher. What was open before: `verifyRequest` took any BIP-340 key, the
holder allowed 20,000 keys (a fixed number) and one address may send 1,200 requests an hour — so one address could
take every key slot in under 17 hours with one small item a key, after which every NEW wallet was refused (`full`)
until those keys had been silent for 400 days. Nothing could be read, published or removed by it; it locked new
wallets out. From this release a key is admitted by a voucher (`tower-admit.js`; README, "Who may use the tower").
What is NOT solved, said plainly: (1) with `TOWER_ADMIT=open` — the default, so that wallets on an older page are
not locked out on the day of the release — the old opening is still there; the operator sets `TOWER_ADMIT=voucher`
once its wallets show "admitted by voucher". (2) The tower learns WHICH PROVIDER vouched for a key. (3) A provider
and a tower working together can match a voucher to a wallet; they can already do that by the times of the uploads
and by the hints (both towers of a channel hold the same items). (4) A real provider that turns bad can use its whole
allowance at a tower (`TOWER_ISSUER_MAX_KEYS`); the Console's Tower card shows keys and bytes per vouching provider.
(5) A provider with no public channels is taken only when named in `TOWER_ISSUERS_ALLOW`; a box whose key cannot read
the graph (GetNodeInfo) takes NO other provider's vouchers except those named — the start-up line "[TOWER] key
probe: the graph read" says which. (6) A wallet whose provider gives no voucher (an older release, or the wallet has
paid it no fee yet — `not_yet`) is not admitted at a tower that requires one; a paid way in is designed, not built.
(7) The first-fee check reads this box's own fee ledger and LND's channel totals; a wallet whose only channel is
closed and whose fee predates the ledger gets `not_yet`. Not run against real boxes before this release — the
checks are `tower-admit.test.js` (45), `tower-route.test.js` (51), `tower-drill.test.js` (23) and the stand-in boot.

**0.130.1.** The arrived-amount rule — a provider could be made to pay out more than it received. Found on
2026-11-03, fixed on 2026-11-16; every release before this one has it. An intercepted HTLC carries what ARRIVED on it
(`incoming_amount_msat`) and what its onion asks this node to send on (`outgoing_amount_msat`). LND compares the two
only when it forwards an HTLC itself: its check (`CheckHtlcForward`, on the outgoing link) sits behind the
interceptor (`interceptForward`) — read in LND 0.21.8. The adapter's JIT open paid the wallet the sum of the onions'
amounts less the open fee, and settled the incoming HTLCs for whatever had arrived, without comparing them. So a
payer whose onion asked for 1,000,000 sats on while 1,000 sats arrived — with a wallet of its own as the payee —
was paid the difference from the provider's own funds, once per channel open. The same held for a held forward the
adapter delivers with an HTLC of its own (B-10). Whether it was ever used against the two nodes that ran these
releases is not known; nothing in their journals records the arrived amount beside the amount paid on.
What 0.130.1 does: (1) THE DOOR — the interceptor's handler fails back, before any of its paths, an HTLC on which
less arrived than its onion asks to be sent on (an HTLC with no arrived amount counts as short); (2) every part of a
set remembers what arrived on it, on all five paths that record parts; (3) the fixed and the open-amount JIT paths
refuse a short part before recording it; (4) the open-amount flush and the open itself refuse the WHOLE SET — every
part failed back, no channel opened — when the arrived amounts sum to less than what would be paid on plus the open
fee, and the open compares once more at the moment the amount is fixed; (5) a held forward that arrived short is not
paid on by the adapter (it falls back to LND's own forward, which checks). `jit-arrived.test.js` (39 checks) lifts
those functions out of the adapter's source: the payer's onion asks for more than arrived — one HTLC, one part of a
set, a part with no record — and nothing opens. One limit: a set of open-amount parts that 0.130.0 was HOLDING for an
offline wallet at the moment of the upgrade was written with the asked amount in the arrived field, and is taken at
that word once.

**0.131.0.** Zaps to a LiJ Lightning address failed in Nostr apps — found 2026-11-16 from a Primal (Android) user's
error `FailedToFetchZapInvoice(cause=kotlin.IllegalArgumentException: Failed requirement.)` zapping
lij@lightninginajar.xyz. Primal's `LightningPayHelper.fetchInvoice` opens with `require(payRequest.allowsNostr ==
true)` when it sends a zap request; no address answer of this adapter had ever carried `allowsNostr` or
`nostrPubkey` (the worker passes the answer through unchanged), so the app stopped before it asked for an invoice and
nothing reached the box. NIP-57 tells apps to check those two fields first, so this was the provider's gap, not the
app's. Known since S66 (2026-11-02: "our Lightning-address service publishes no zap receipts"), held for the
operator's privacy vetting; built on his word the same evening. What 0.131.0 does, behind `ZAPS_ENABLED=true`:
(1) the two fields on the plain answer (the Register answer is unchanged); (2) the callback checks a zap request as
NIP-57 Appendix D says, before a hash is reserved, and refuses a bad one with its reason — the text is read with
decodeURIComponent, and once more with `+` as a space only when the first reading does not verify, so a request
sent with either encoding is taken exactly as the sender signed it; (3) the invoice's description hash is SHA-256 of
the request (step 6) — an invoice without a zap request is sealed to the metadata as before; (4) at each of the four
places an address entry becomes `settled`, the receipt (Appendix E: p, P, e, a, k carried over, bolt11, description;
no preimage) is signed with DATA_DIR/zap-receipt.key and sent once to `ZAP_RELAYS`, tried again after 60 s and
5 min, then given up (the payment itself is settled either way); a receipt not sent before a restart is sent at
boot within a day; a chit-paid entry sends none (its invoice was cancelled). The receipt key file is made once and
never overwritten — a file there that holds no key leaves zaps off. Not done: the sender's own relays by default
(they are any server the sender picks, and would learn the box's address — `ZAP_REQUEST_RELAYS=true` turns them on);
the zap request's content as the payee's note when no `comment` comes with it (note.test.js pins the note line).
Checks: `zap.test.js` (105), the full suite, the stand-in boot with a zap request; a zap request built by nostr-tools
(a separate library) is taken in all three encodings and nostr-tools verifies the receipt. Not yet run against a
real zap on a box.

**0.132.0.** Zaps are each wallet's choice — the review of 0.131.0, which never ran on a box. The review (the same
night, by a second Session) found four things a zap-enabled box would have made public, and the operator ruled the
whole of it a wallet's privacy choice. What was wrong in 0.131.0, and what 0.132.0 does:
(1) THE SWITCH COVERED THE WHOLE BOX. With `ZAPS_ENABLED=true` every address advertised zaps, so any sender could
cause a public receipt for any wallet on the provider, and the wallet's holder had no say. Now the setting means the
provider OFFERS zaps; an address takes them only while its wallet has said yes (`POST /client/prefs { zaps }`, the
node key's proof over `prefs-zaps:1|0`; the choice covers every address the wallet owns here). Never chosen = off =
exactly the answers and the callback of 0.130.1. "On" is refused (409 `not_offered`) while the provider does not
offer zaps, so no stored "on" starts publishing on a day the holder did not pick. The wallet's word at the moment a
receipt would be sent decides: zaps turned off while a zap is held — no receipt.
(2) THE RECEIPT'S DATE WAS THE SETTLE TIME, and a LiJ payment settles only when the phone is online — every receipt
recorded for good when the wallet was open. Now a receipt is dated when the sender's payment reached this provider
(`accepted_at`), else when the invoice was made; never the settle time, never "now".
(3) ONE KEY SIGNED EVERY RECEIPT OF THE BOX, so one question to a relay ("every kind-9735 event by this key") listed
every zap of every wallet on the provider. Now each address has its own receipt key:
HMAC-SHA256(the box's secret, "lijox-zap-receipt-key-v1|<name>"). Receipts of one address share that key, as they
already share the recipient's Nostr key; nothing is added there.
(4) Found in the same read: an entry a chit paid, whose record still waited, would have had a receipt sent at the
next start (the boot resume took any settled entry with a waiting record). It sends none now.
(5) Wording: the invoice is "tied to" the zap request — a hash; nothing is encrypted.
WHAT IS NOT CLOSED, said plainly: (a) A receipt can only be SENT after the wallet took the payment. The relays, and
anyone reading them at that moment, see when it appears; with a held zap that is when the phone came online. It is
no longer written into the receipt, and a reader who comes later cannot see it. (b) The box connects to `ZAP_RELAYS`
itself, so those relays see its outgoing address. This is not new with zaps: since 0.119.3 `POST /v1/lnurl/fetch`
(the fetch for a wallet whose payee refused its browser) makes the box fetch any public https address for anyone who
holds the route token, and that token is published in the registry record — so any party can already learn the
box's outgoing address; the rates source and the push services see it too. Hiding it needs ONE outgoing path for
every call the adapter makes (a relay or Tor), not a setting for zaps alone; not built. (c) The receipt's invoice
names this provider's node, as every receipt of a provider-made invoice does. (d) A sender can name any Nostr key as
the recipient; the provider cannot check it. (e) An address that moves to another provider gets another
`nostrPubkey`; an app that checks old receipts against the new key will not count the old ones.
Checks: `zap.test.js` (129; the per-address key against a plain HMAC, the date, the choice read from the registry's
owner, a wallet that turns zaps off while a zap is held, the chit-paid entry at the next start), the full suite, and
the stand-in boot — an address whose wallet chose answers the two fields, one whose wallet did not answers none and
its callback ignores a `nostr` parameter; the signed choice turns it on and off; a proof over the other value is
refused. Not yet run against a real zap, a real relay, or a real wallet's switch.

**0.133.0.** A wallet's sent payment, settled or failed here while that wallet is offline — the wake, and the
Console's line. Found 2026-11-18 on a provider box: an HTLC a wallet had sent sat on its channel past its expiry. The
provider had failed it back; the wallet had gone offline before the fail could be signed. What is true of every
Lightning channel: an HTLC leaves a channel only when BOTH sides sign. A provider can settle or fail a wallet's
payment on its own, but the settle or the fail then waits on the channel until that wallet connects. Two things
follow, and a wallet that is a phone app is offline most of the time:
(1) THE PAYMENT WAS SETTLED HERE (the provider holds the preimage and has paid it on). If the wallet has not come
back, LND goes on-chain to collect it 10 blocks below the HTLC's expiry — the wallet's channel is closed on-chain.
Only the wallet opening before that block prevents it. A payment to an offline wallet can be taken hours after the
sender closed the app, so this is an ordinary case, not a rare one.
(2) THE PAYMENT WAS FAILED HERE. Nothing is owed to the provider. But a wallet engine older than v376 closed its
OWN channel when it next opened to a chain 3 blocks past the expiry — before the provider's waiting fail could
arrive. Engine v376 (the wallet repo, the same week) makes the wallet wait 4,032 blocks for its own sends.
Until 0.133.0 only the Push rail told the sender (push_taken / push_returned, 0.113.0); every other rail was silent.
What 0.133.0 does — `sent-watch.js`, read-only to LND:
(A) THE WAKE. Every 2 minutes it reads the HTLCs that are incoming on wallet channels whose wallet is offline and
sorts each one: still in flight · completed (settled here) · returned (failed here) · undecided. The evidence, in
order: LND's own record of a forward (the outgoing half still on its channel = in flight; gone, and LND's forwarding
history holds the forward under the HTLC's own number = completed; gone with no such record and the outgoing channel
still open = returned); the interceptor still holds it unanswered = in flight; this adapter's own answer to LND
(SETTLE = completed, FAIL = returned; `lnd-grpc.js` now reports every answer it writes); this node's invoice, read
on its record of THIS HTLC (SETTLED / CANCELED / ACCEPTED). A sorting counts only when two sweeps in a row agree,
and none is made in the first 3 minutes after a start. ON ANY DOUBT NOTHING IS SENT. The wallet is then woken — kind
`sent_completed` (with the time to open by, stated short of the estimate because blocks can come faster than ten
minutes) or `sent_returned` — at once, and again when about a day (144 blocks), six hours (36) and one hour (6) are
left before the block: expiry − 10 for a completed payment, expiry + 3 for a returned one. Nothing is sent past that
block. A wallet with several such payments gets ONE line of wakes, by its completed payment with the lowest block
(else its returned one). A Push Key lock's first wake stays the Push rail's own. The words shown are the wallet's
(page v1141 and newer; an older wallet shows "Payment waiting — Open the LiJ app.").
(C) THE CONSOLE. A card, "HTLCs near their on-chain block", and a Guardrails row: every HTLC within 100 blocks of
the block at which a channel goes on-chain over it — an outgoing HTLC at its expiry, a completed incoming one at
expiry − 10, a returned incoming one on a wallet channel at expiry + 3 (shown past that block too) — with peer,
channel, amount, hash, the block, what happens at it, and the wakes sent. Report only; it has no button.
WHAT IS NOT CLOSED, said plainly: (a) An HTLC with no evidence at all — not held by the interceptor, not forwarded,
no invoice here, no remembered answer — is UNDECIDED and gets no wake. That is what an HTLC answered by an adapter
older than 0.133.0 looks like (its answers were not remembered), and what an HTLC LND refused by itself looks like.
The Console still lists it only if it is one of the sorted kinds; an undecided one is not listed. (b) The settle of
a FORWARDED payment is read from LND's forwarding history by the HTLC's number on its channel; an LND whose records
carry no such numbers leaves every forwarded payment undecided, and the Console says so. (c) Which channel number
the interceptor's circuit key uses for a zero-conf channel, that LND's forwarding record is written when the settle
comes back (not when the sender signs), and that a held HTLC shows no forwarding channel — these are recalled from
LND's code, not re-read at the commit the boxes run; the sorting matches a channel under every number LND gives for
it, and falls to "undecided" where a recalled fact would be wrong. (d) A wake needs the wallet's push subscription
and a phone that shows notifications; a wallet without one is named on the Console and cannot be woken. (e) The
provider's own rule is not changed: LND still closes 10 blocks below the expiry for a settled payment whose sender
stays away. (f) The stuck HTLC that started this is left as it is (the operator's decision); it is past its block
and gets no wake.
Checks: `sent-watch.test.js` (the marks, the sorting case by case, the sweep against a stand-in LND: two-sweep rule,
the start's grace, one line of wakes per wallet, nothing past the block, a restart, a wallet with no subscription, a
Push Key lock, a wake that did not go out, LND unreadable), `console-sent-watch.test.js` (the card and the Guardrails
row as written in the page; no button), the full suite, and the stand-in boot: the adapter started against a
stand-in LND with two offline wallets — the returned and the completed payment were sorted through the real REST
calls, the two wakes left through the real push call to a stand-in push service, and the Console showed the card.
Not yet seen on a box: a real HTLC sorted, an interceptor answer remembered, a real phone woken.

**0.133.1.** The Console's new card spoke before it had read. For the first minutes after a start 0.133.0's card
said "no HTLC within 100 blocks of its on-chain block" and a count of 0 — LND had not been read yet — and "first
read 180 s from now" while the first read came with the 2-minute timer, up to a minute after that. Seen on the
stand-in Console the hour 0.133.0 was tagged; 0.133.0 ran on no box. Now the card says only when the first read
comes ("nothing is said about any HTLC before it"), and the first read is made as the 3-minute grace ends, so the
time shown is the time it happens. The Guardrails row was already absent until the first read. Nothing else changed.

**0.133.2.** The Console's cards, measured in a browser — and what the first measurement found. The operator asked,
before any ride, that the new card keep the condensed size every card has until its header is clicked. It did: one
tile, never taller than 56 % of the window, its table scrolling inside, expanded and put back by its header. But no
test had ever looked at the Console in a browser, and the first measurement found something else: 0.133.0's new
GUARDRAILS row had a 44-letter label ("HTLCs within 100 blocks of an on-chain close"). A pane's rows share one
label column, sized to the longest label, so that column grew from 158 px to 302 px and every value in Guardrails
was left 70 px wide (26 px on a phone) — the pane's content three to seven times as long. Neither 0.133.0 nor
0.133.1 ran on a box. What 0.133.2 does: the label is "HTLCs near a close" (the count and the 100 blocks moved into
the value); the new card has ONE table, as every other pane has — the sent payments further out than 100 blocks
follow the near HTLCs in it (two tables shared the card's condensed height, and the second was a sliver when the
first was long); how each row was sorted has its own column instead of sitting inside the long sentence.
`console-layout.check.mjs` (new) serves the real page with a stand-in box's snapshot and measures every card at a
desk width and a phone width: all cards one tile of the same width, none taller than the condensed height, the page
never scrolling sideways, the new card's table scrolling inside it, Guardrails' label column as wide with the new row
as without it, the header click expanding and putting back, nothing moving at a refresh. Run on 0.133.1's files it
fails eight ways; on 0.133.2 it passes. It needs a browser (PLAYWRIGHT_MODULE) and says so when there is none — it
never passes unseen. Found by the same look, NOT changed here: the Console's own CSP refuses inline `style=""`
attributes, and sixteen of them in older panes (small spacings) are therefore not applied.

**0.133.3.** The card lists every pending HTLC. Seen by the operator on his first look after the 0.133.2 ride: the
new card showed one HTLC while the Channels pane showed four channels with a pending HTLC. Nothing was missorted:
0.133.0's card listed only the HTLCs within 100 blocks of the block at which a channel goes on-chain over them (and
the sent payments sorted for offline wallets), and the other three were 192 blocks and more from theirs. But the
card said nothing about HTLCs further out, so the two panes could not be reconciled by looking — a pending HTLC that
is hours old is unusual on its own, and the operator should see every one. Now the card ("Pending HTLCs") lists
EVERY pending HTLC on every channel, the fewest blocks left first, each with its sorting and the block at which a
channel goes on-chain over it; its head counts them all and, of them, those within 100 blocks. The 100 blocks is
the WARNING only: the amber of the blocks-left figure (red at 6 or fewer, and past the block) and the Guardrails
row, which now also says how many are pending in all. Every incoming HTLC is sorted at each read (before: only
those on offline wallets' channels and the near ones) — one invoice read for an HTLC that is not forwarded, not held
and not answered by the adapter; the forwarding history is read only when a forwarded HTLC's outgoing half is gone.
The wakes are untouched. Also seen on that box, and now a fact rather than a recollection: LND 0.21.8's forwarding
record carries `incoming_htlc_id` and `outgoing_htlc_id`.

**0.133.4.** LND's margin for an incoming HTLC it holds the preimage of is 16 blocks on LND 0.21, not 10 — and the
adapter had the 10 written in. Found 2026-11-19 while reading LND's source for another question (when LND closes a
channel over an outgoing HTLC — at its expiry exactly; that part stood). LND goes on-chain to collect a settled
incoming HTLC `DefaultIncomingBroadcastDelta` blocks below its expiry; `server.go` wires the default in and lnd.conf
has no setting. Read tag by tag in `lncfg/config.go`: v0.19.3-beta and v0.20.1-beta say 10; v0.21.0-beta,
v0.21.6-beta and v0.21.8-beta say 16 ("up to 6 blocks waiting for close tx confirmation" were added). The
adapter's fixed 10 — in `push.js` since 0.113.0 (the Push Key sender's wake) and in `sent-watch.js` since 0.133.0
— had been taken from older LND and marked "not re-read". WHAT WAS WRONG ON LND 0.21: (1) the wake of a completed
sent payment counted to expiry − 10, 6 blocks above LND's block. The time it states keeps a tenth and three blocks
back, which covered the 6 only while more than 20 blocks were left; inside that, the time shown to the wallet user
was 10 to 30 minutes LATER than LND's block, and the last wake (6 blocks by the old count) left when LND was
already at its block. (2) The Push Key sender's wake stated a time an hour later than LND's block (it keeps no
margin back for fast blocks — unchanged here, noted). (3) The Console showed an incoming HTLC's on-chain block 6 too
high. No wake under the wrong figure had been seen on the operator's first box when it was found. WHAT 0.133.4
DOES: `lnd-margins.js` (new) gives the figure for the running LND from its version — 16 from 0.21, 10 before, 16
when the version cannot be read (the larger figure is the lower block number: an earlier time for the wallet user,
never a later one) — and `LND_INCOMING_BROADCAST_DELTA` overrides it for an LND that differs. `sent-watch.js` reads
it at every sweep (an LND replaced under a running adapter is followed at the next read, and the journal says the
figure once); `push.js` gets it with each read of the sender's lock. The Settings report shows the figure and where
it came from. A release of LND that changes the figure again needs a new line in `lnd-margins.js`. READ THE SAME DAY, AND NOT
CHANGED: the Lightning-address hold. LND cancels an accepted hold invoice's HTLC by itself
`DefaultHoldInvoiceExpiryDelta` blocks below its expiry — the incoming margin + 2: 18 on LND 0.21, 12 before
(`lncfg/invoices.go`; lnd.conf `invoices.holdexpirydelta` overrides). The adapter never holds an address payment
longer than the time of 144 − 18 = 126 blocks (`LSPS2_OFFLINE_MIN_HEADROOM_BLOCKS`), and less when the wallet's dial
or the provider's ceiling is shorter. On LND 0.20 that left 6 blocks between the adapter's longest hold and LND's own
cancel; on LND 0.21 it leaves none. It matters only for a provider whose hold ceiling (`LSPS2_OFFLINE_HOLD_CAP_MS`)
is 21 hours or more: there, with blocks faster than ten minutes, LND can cancel a held address payment before the
time the wallet was told. Below that ceiling the adapter's own timer ends the hold long before. The interceptor's
paths count from the `auto_fail_height` LND sends with each HTLC and so follow LND by themselves.

**0.133.5.** No change to what the adapter does. Two lines were changed before the 0.130.0–0.133.4 work went to
the public copy of this repository: the first comment line of `zap.js` named the place the operator was in when he
gave his word for 0.131.0, and one of the private addresses `zap.test.js` feeds to the relay check was an address of
the operator's own network. The place name is out; the test's address is now `192.168.1.12`, an address of the same
private range (the check refuses the whole range, and the test says so as before). A box on 0.133.4 runs the same
code as 0.133.5; the version exists so that one version number names one set of file hashes in RELEASES.md.

**0.134.0.** LIJOX Subscriptions, the provider's part (see the README's paragraph): reminder times, the plan server's The seller service's fee has two options (design r9 §1): the share per payment, or the provider's monthly plan; the choice, its start on the 1st of the next month and the lapse rule live in the sidecar, and the adapter only honours `no_fee` on a mint request from the sidecar on this box (exactly `true`, nothing else).
public door and local door, selling names, one-use addresses, the seller service's fee. Two things found while
building it, both corrected in this release. (1) The PL ledger recorded the Lightning-pays-on-chain fees each day and
never added them into a period total: `pl.js` summed a fixed list of fields that the 0.120.0 fields were never added
to, so the Console's "Lightning pays on-chain fees" line and the revenue above it read 0 for those fees since 0.120.0
(seen in a run: one `onchain_pay_fee` event of 5,000 sats gave a day total of 0). The events themselves were always
written, so the totals are right from this release on for every past day as well — nothing was lost. (2) Nothing
stopped the same payment hash from being registered under two names of one wallet (its standing address and a second
name): the repeat check looked at one name's entries only. No wallet registered two names before this release; now a
hash offered again under another name is passed over.

**0.136.0.** A wallet that is behind its channels is not passed through to LND — what it does, and its limits. LND
closes a channel by force the moment the other side reconnects with an older state. The adapter cannot read a
wallet's reconnect message, and LND's
API gives out one of the two numbers it compares (`num_updates` is its local chain's height only), so the wallet's
own signed record decides: the box keeps the highest update number a wallet has stated per channel, and a wallet
that states a lower number gets no pass for its tunnel. Its limits, as built: (1) A wallet that presents NO pass is
passed through as before unless `STATE_PASS_REQUIRED=1` is set — wallets older than this release present none, so
the setting is off by default and the protection is, until it is set, a second record the wallet asks before it
connects, not a locked entry. (2) The high mark is as fresh as the wallet's last statement: a change of state in the
last seconds before a wallet's app was put away may not have been stated, and a wallet behind only by that change is
not seen as behind. (3) The box writes nothing down when a wallet without a pass is passed through, so it cannot
yet say how many such wallets still connect; that count is needed before the setting can be turned on with
confidence, and it is not built. (4) The marks name each stated wallet's channels (funding outpoints the box already
sees in LND) and are kept in `DATA_DIR/state-marks/`; a pass is kept in memory only and is gone at a restart — the
wallet asks again.

**0.137.0.** Requests inside the Lightning connection — what this release does, and what it does not yet do. It builds
the path (LSPS0, message 37913, `lijox-rpc.js`) and serves one request on it, the wallet's settings. Its limits, as
built: (1) Every other request a wallet makes is still a web request; they move in later releases, group by group.
(2) The checks a wallet makes before it connects (`POST /v1/state`, the channel state file, "which channels do you
hold") are web requests and stay so in this release: they protect the connection and cannot ride inside it; a short
connection under a one-time key is designed for them and not built. (3) No method that transfers money is served yet;
`rid` and its 24-hour store are built and tested so the first such method starts on them. A request whose function
throws leaves its `rid` "started": what was done is not known to the path, a repeat runs nothing, and each money
method's own design must say how "started" is settled. (4) An answer for a peer that has disconnected is dropped; the
wallet's own deadline ends its wait. (5) The path needs the chain bridge: with `CHAIN_BRIDGE_ENABLED=false` there is
no message stream, `/health` says `rpc: null`, and wallets use the web form. (6) The counts of `form-counts.js` name
a tunnel's wallet only when LND shows the peer within two seconds of its handshake; a tunnel whose wallet was not
named is counted apart. Found while building it: nothing in work already released.

**0.138.0.** The send path's three asks inside the connection (`lijox.route_build`, `lijox.route_report`,
`lijox.outcome`), carried out by their web routes' own code — what it does not yet do. (1) Only a route that reads its
body with `readBody()` hands the connection's key on to the proof check. A route with a reader of its own (for one,
`POST /lnurl/register`) is refused there with "signature required" if it is asked inside a connection before it has
been taught; that is the safe way for it to fail, and no such route is registered as a method yet. (2) A proof that
rides a query string (`proofFromQuery`) is not met by the connection yet; the GET routes that use one are not moved
yet. (3) The web form of the route request and of the outcome check names no wallet, so `--form-counts` counts those
that still come as web requests by method only, not by wallet. (4) A handler that never answers is given 25 s, then
the wallet is told 504; the wallet's own deadlines are shorter (15 s for a route, 8 s for an outcome). (5) Nothing
here was run against LND before the release: the three routes' code is the code that already answers them on the
web, and the path under them is the one 0.137.0 proved on a box. Found while building it: nothing in work already
released.

**0.139.0.** The wallet page's seven asks inside the connection (`lijox.lnurl_fetch`, `lijox.onchain_quote`,
`lijox.onchain_status`, `lijox.push_quote`, `lijox.push_status`, `lijox.push_receivable`, `lijox.push_note`) — what
it does not yet do. (1) 0.138.0's point (2) is met for one route: the on-chain status read's proof from the query
string carries the connection's mark. The other three GET routes with a proof in the query (the Push claim's status,
the payer's-note read, the Register's read of its open requests) are not taught and not moved. (2) `lijox.push_status` and `lijox.push_note`
answer a wallet connected to this box. A wallet of another provider still reads them over the web, as it must; that
web form stays for good and is not counted as an older form. (3) An on-chain quote makes a record and two hold
invoices that stand for 15 minutes. If its answer is lost on the way back, the record stands until it expires and
counts against the float for that time — the same as when a web answer is lost. The wallet asks again with a new
payment hash. (4) `lijox.lnurl_fetch` inside the connection is limited per wallet where the web form is limited per
address. (5) Nothing here was run against LND before the release: the routes' code is the code that already answers
on the web. Found while building it: nothing in work already released.

**0.140.0.** The requests that move money inside the connection (`lijox.onchain_open`, `lijox.onchain_release`,
`lijox.push_lock`, `lijox.push_void`, `lijox.push_claim`, with `rid`; the read `lijox.push_claim_status`), and the
watch-only list told of every answer written to LND — what it does not yet do. (1) A stored answer is the answer to
that request; what happened later is not in it. A claim answered "on their way" answers so to its `rid` for 24
hours. News is read with the status reads. (2) A refusal is an answer and is kept like any other: a wallet that wants
the request carried out again makes a new `rid`. (3) The kept answers live in `DATA_DIR/lijox-rid/`, one file per
wallet key; 2,000 a wallet in 24 hours, then 429. (4) A route that outlives its limit (25 s; 65 s for a claim) leaves
its `rid` "started" for good: the path cannot say what the route did, and the wallet reads the state with the status
read. (5) The provider still cannot say how a payment it forwarded to an outside node ended: `/v1/outcome` answers
"unknown" for it (from this release at once, where it used to say "pending" for up to two and a half minutes first). Listening
to LND's own HTLC events is designed after this work. (6) Two GET routes with a proof in the query are still not
taught the connection's mark: the payer's-note read and the Register's read of its open requests. (7) Nothing here
was run against LND before the release. Found while building it: `hold_refused` had been reported to the list from
five places and handled in none (a `[SM-NOTE] unknown event` line each time); an entry whose whole set of parts was
refused stayed on the list for good.

**0.141.0.** Receiving and channels inside the connection (nine methods, none with `rid`) — what it does not yet do,
and what was found while reading the routes. (1) FOUND: the web form of `POST /openintent` does not check the
intent's signature; it checks only that the key the intent names is connected at that moment. Anyone who knows a
connected wallet's node key can register an intent in its name. The effect is a status record, ten a minute per
address; no money and no channel follow from it. Inside the connection the intent must name the connection's key.
The web form stays as it is until the release that refuses the moved requests as web requests. (2) FOUND: the web
form of `POST /lsps2/register_secret` cannot tell who sends it (the route token is shared by every wallet); since
0.111.0 the first registration for a promise wins. Inside the connection a channel secret is taken only from the
wallet that bought the promise. The plain form (an invoice's hash) names no wallet in either form. (3)
`GET /lsps2/get_info` is counted as a web form only when it names a wallet (`?client=`); without one it is the read
any wallet makes of a provider it is not connected to, and it is not refused later. (4) `f3b-forms.test.js` compares
both forms on the real routes for five of the nine; `/lsps2/get_info`, `/lsps2/buy` and `/lsps2/register_secret` are
tested as registrations only (what each hands to its route). They have not run on LND. (5) `GET /lsps2/pending`
(the old unsigned poll) has no form inside the connection; the signed POST's form is the one moved.

**0.142.0.** The rest of the wallet's requests inside the connection (22 methods from one table) and the setting
that refuses the old web forms — what it does not yet do, and what was found. (1) FOUND AND REPAIRED: since 0.138.0
every request inside the connection was limited as the one internet address "unknown", so the per-address limits of
the routes behind it (the Push note read, the kit holder, the open intent before 0.141.0) were shared by all wallets.
From this release such a request is limited per wallet. (2) `f3c-forms.test.js` compares both forms on the real
routes for the two routes whose code changed (the push subscription, a note read with its proof in the query). The
other twenty are tested as registrations: what each hands to its route. None has run on LND. (3) The three chit
requests that move money carry `rid`; whether `/delegate/register` moves money by itself was not settled by
reading (it answers a funding invoice the wallet then pays) — it is treated as if it did. (4) `LIJOX_WEB_FORMS=refuse`
is off by default and is not tested against a real wallet: a wallet that has not yet heard this box's `lijox.hello`
answer sends web forms, and with the setting on those are refused until it has. Turn it on only after
`--form-counts` shows no web forms for some days. (5) NOT MOVED: the checks a wallet makes before it connects
(`/v1/state`, `/v1/peer-storage/…`, `/lsps/registry/my-channels`, `/lsps/registry/recover-close`) — they need the
connection on a one-time key, which is not built; `/health`, `/rates` and the registry (public reads with no wallet
key); `/push/deliver` and every request a wallet makes of a provider it is not connected to.

**0.143.0.** The wake line and the tape store, said as they are — what this release does not do. (1) The NWC module
holds a wallet to one wake a minute and stamps that minute BEFORE the wake's outcome is known: a wake that was not
sent (the wallet was connected) still holds the next one for a minute. Unchanged; the journal now shows both lines.
(2) The tape store's rule is unchanged: tapes older than the keep days are deleted first, a younger tape never, and
when none older is left the NEW tape is refused. This release measures and shows that; it does not choose what to
give up. A tape's file name does not carry the wallet's key, so no wallet has a share of its own: one wallet can use
up the room for all (twenty tapes an hour from one internet address, 256 KB each). (3) Read in the wallet's page:
a channel-close tape the box refuses stays on the phone and is sent again on its next pass; the page's other tape
sender was not read. (4) The state of the store is read from the folder at most once a minute for the Console.
(5) Not run on LND or against a real push service: the tests use the module with a stand-in wake call, and the
source of `wakePush` is checked for an answer on every way out.

**0.144.0.** The channel record and a Mix seat inside the connection; the `rpc` list on the registry record — what
this release does not do, and what was found. (1) FOUND: the census behind 0.142.0 missed the Mix requests. They were
read for this release. One names the wallet's key and moves: a seat taken in the wallet's own name
(`lijox.mix_seat`). The others stay web requests on purpose: a ring-signed seat proves "one of this provider's
Mix-on wallets" and never which — inside the connection the provider would know which, so it is refused there; the
seat actions are signed by the seat key and are not tied to a wallet; the forwards are asked of other providers.
(2) `lijox.channel_record` is tested through both forms on the real route (`f4-forms.test.js`, registry.js with its
own stores). `lijox.mix_seat` is tested as a registration only; `POST /tatara/seat` itself is not changed. Neither
has run on LND. (3) The `rpc` list is put on the record only while the path inside the connection is up (the chain
bridge on). The stand-in boot of the build script runs with the bridge off, so the record it registers carries no
list; the list on a record signed by LND, and a real registry taking it, are not seen until a box runs this
release against lij-worker 0.24.0. The fall-back for an older registry is run in `f4-forms.test.js` on the
adapter's own loop with stand-in registries. (4) A wallet reads the list from the registry's copy of the record. No
wallet release checks the provider's signature on a registry record itself — the registry does, when it takes the
record. Whoever serves or carries the registry read could take the list out; a wallet then acts as it does without
it (it asks the provider on its `/health` hint; the wallet page that follows this release asks without a hint). (5) STILL NOT MOVED: the
checks a wallet makes before it connects (`/v1/state`, `/v1/peer-storage/…`, `/lsps/registry/my-channels`,
`/lsps/registry/recover-close`) — they need the connection on a one-time key, which is not built.

**0.146.1.** The three name routes inside the Lightning connection — a defect of 0.142.0 to 0.146.0, repaired. (1) WHAT
WAS WRONG: `/lnurl/register`, `/lnurl/display` and `/lnurl/release` read their own body and never put the
connection's mark on it, so each asked a request inside the connection for a signature — which the table's own rule
takes off. Seen on a box on 2026-11-26: a wallet that switched provider was answered `auth: signature required`, and
its name stayed with the provider it left (not released, not transferred at the shared host). The same held for a
name asked for, a refill of its payment hashes and a display name sent inside the connection; on that box the
journal shows no such refusal, only the release. (2) WHY NO TEST SAW IT: `f3c-forms.test.js` runs the table on a
stand-in for the web form and, on the real routes, only the two routes 0.142.0 changed. `name-routes-inside.test.js`
now runs the three routes as written, in both forms, with real signatures. (3) NOT REPAIRED BY THIS RELEASE: a name
that stayed behind at a provider while this defect was live is still there until its wallet releases it (the wallet
does so at its next switch away from that provider) — nothing here goes back and frees it. (4) The stand-ins of the
new test: the shared host's name calls (recorded, answered "ok"), the store, the address host. (5) Not run on a box.

**0.146.0.** "Not inside Lightning" — what this release does not do. (1) The five checks are counted where the body
NAMES a wallet's key, before the key's proof is checked: someone who knows a wallet's key and that it holds a
channel here can make the journal line and the Console's count appear for it. Each of those routes is limited per
internet address. (2) One LND call (`/v1/channels`) is made for each such web request, to learn whether the key
holds a channel. (3) The journal line is once an hour per wallet and method and is kept in memory: after a restart
the first such request is said again. (4) The Console's pane shows today by the box's UTC day, as form-counts.js
keeps it. (5) Not run on a box.

**0.145.0.** Check tunnels and the five check methods — what this release does not do. (1) NOT RUN AGAINST LND: a
check tunnel was run against the adapter's own tunnel code with a stand-in for LND's port (`ws-tunnel.test.js`
k0–k6), the registrations against a stand-in for the web form, and `checkTunnelHandshake` with stand-ins for LND's
peer list and channel list (`f2b-forms.test.js`). What LND does with a peer under a new key each time is read from
its source (f2-r1 §1: a peer without a channel takes one of `num-restricted-slots`, default 100, while connected).
(2) The peer on a check tunnel is known to this box a moment AFTER its handshake (LND's peer list is asked, up to
2 seconds). A request that arrives before that is served as from any connected key and limited by that key. The
limit on check tunnels per internet address bounds what this is worth to anyone. (3) A key on a check tunnel that
holds a channel gets the tunnel closed — but by then LND and that wallet may have exchanged their channel messages.
The rule protects against nothing the wallet has already done; it stops the tunnel being used further and writes the
fact down. A correct wallet never does it (its engine refuses to make a check connection under its own key).
(4) The web forms of the five stay open and are not counted as moved: a wallet of another provider asks the
statement and the state file's holder by design. (5) The per-address limit of check tunnels counts the address this
box sees. Behind a relay or Cloudflare that is the address the relay hands on (`getClientIp`), as for every other
limit here.

**0.146.2.** The Console: two text sizes in one table, and every value grey. (1) WHAT WAS SEEN (the operator's phone,
2026-11-30): in "Wallets served" the "wallet" heading and the wallet ids at the stylesheet's size, the "pay-code name"
heading, the names and the recovery rows about half again as large; and every text in the card in the grey of the
parts marked dim. (2) THE SIZES: the stylesheet asks for one size (table 13 px, ids 12 px). A phone browser enlarges
text by itself in a block wider than the screen while `text-size-adjust` is `auto`; the stylesheet had no such line,
and the enlarged cells are the ones wider than the phone. The stylesheet now says `text-size-adjust:100%`. NOT SEEN
IN A TEST: that browser cannot be run in this repo's checks (Chrome does not enlarge); the proof is the operator's
phone after the release is installed. If two sizes still show, this cause was read wrongly. (3) THE INLINE STYLES:
the Console's CSP is `style-src` by the hash of the one stylesheet, and under it a browser refuses every
`style="…"` attribute. The page wrote 16 (14 spacings, 2 sizes); none had ever applied — 12 refusals on one load,
and the count line's 6 px gap measured 0. One of them was 0.78.1's repair for the "sized different" recovery lines.
All 16 are classes now; that wrapper is removed (the id inside has its own 12 px). The CSP is not loosened. Found
once before for one card (console-sent-watch.test.js); now a test reads the whole file. (4) THE GREY: each of the 22
panes was written `class="dim"` for its "…" placeholder and nothing took the class off, so everything written into
the pane inherited grey. The grey is on the placeholder itself now and goes with it. (5) THE CHECKS:
console-style.test.js (no style attribute, no grey pane, the text-size line, the CSP without unsafe-inline, every
class in the stylesheet); console-layout.check.mjs at the desk and the phone width (no CSP refusal, pane names 13 px,
table text 13 px, ids 12 px, nothing above 18 px, a wallet id and a name bright, labels grey). (6) NOT LOOKED AT WITH
LIVE CONTENT: the panes that are empty in the stand-in snapshot (PL, Float, Tower, NWC, Unconfirmed on-chain).

**0.147.0.** A JIT payment parked while its wallet is awake: the look at once. (1) WHAT WAS SEEN (the operator's
test, 2026-12-02): a JIT payment of 72,200 sats took 7.8 s; for 3.32 s of it the payment lay parked at the receiving
wallet's provider, from "HOLDING" to "back online — processing held HTLC", while the wallet was awake (it had bought
the promise 12 s before). (2) WHY: since 0.54.1 every JIT payment is parked and only the reconnect poll opens — every
5 s — when the wallet is a connected peer and was heard within 75 s. Both were true at the parking; the wait was the
poll's timer, 0 to 5 s on every JIT receive with an amount. (3) THE CHANGE: the parking for a wallet whose link is up
asks for the same replay at once (`jitLookAtOnce`), on the next turn of the loop: the same opener; only the payment
just parked; the wallet heard within 75 s less the poll's interval (70 s), so that it begins no opening the poll's
next tick would not have begun. A payment it does not open stays parked for the poll, the wake push and the refund
timer, as before. (4) WHAT IT DOES NOT CHANGE: the parking itself, the two conditions, the poll, the refund timer, the
wake push, the guard against two openings, the opening, the held funding, the JIT guard, the parking for a wallet
whose link is down, a payment without an amount (its own path: 8 s of silence by default, then an opening without
the parking when the link is up). (5) WHEN THE WALLET'S LINK DROPS — run on the code as written
(jit-look-at-once.test.js E): already down when the replay looks → the payment stays parked; gone at the opening
function's own check a moment later → failed back to the payer, not parked; it drops DURING the opening → parked
again and opened when the wallet is back, if 18 blocks are left before the payment's expiry and LND made no channel in
the failed try (else failed back; a channel left pending keeps the one-opening-per-promise count, and the next try is
refused); it drops AFTER the channel is open and before the wallet has claimed → failed back to the payer, the held
funding abandoned, one failed opening counted for the wallet (two within 24 h block that wallet from JIT for 24 h) —
or, when LND still owns the payment to the wallet after its time limit, the payer's payment is held and LND asked.
(6) THE COST OF LOOKING SOONER: the opening and the wallet's exchange take about 2.4 s; a wallet that drops inside
them ends as in (5). Those 2.4 s began at the poll's tick; they begin at the parking now. A wallet that drops in the
seconds before the tick used to stay parked and be paid on its return; the same drop can now fall inside the opening.
The window is the same length and starts nearer the wallet's last sign of life. (7) NOT SEEN ON A BOX until both of
the operator's nodes run it: one JIT receive on each, the journal from "HOLDING" to "… at once".

**0.147.1.** A published funding whose record was never closed: the read that got no answer. (1) WHAT WAS SEEN (the
operator's second node, 2026-12-02): four records in `jit-held-funding.json` in state `published`, the highest sent to
LND 725 times over 133.7 hours, the journal saying "(not yet in a block)" each time. LND's own list showed all four
fundings in blocks, 3 to 720 confirmations, and each channel had been open. (2) THE CAUSE, READ IN THE BYTES: the sweep
closes a published record when `GET /v1/transactions` shows the funding with one confirmation. That node's key had no
`/lnrpc.Lightning/GetTransactions` (it was baked from `bake-permissions-nodelegate.json`, which did not carry the read);
LND answered `{"code":2, "message":"permission denied", "details":[]}`; the adapter's read took `r.transactions || []`
— an empty list for ANY body — and answered 0; and the sweep's `catch (_) { confs = 0; }` did the same for a read that
threw. Nothing in the journal, the start-up probe or the Console's "JIT funding" pane said this read had failed. (One
place does name the same missing right, for its own read: the Console's "Unconfirmed on-chain" pane, since 0.71.1 —
"GetTransactions: … — add lnrpc.Lightning/GetTransactions and walletrpc.WalletKit/PendingSweeps to the macaroon". By the
code that pane showed it on that node; the pane was not looked at there.) (3) WHAT IT COST: no money
and no channel. A resend of a transaction LND already knows is accepted as done ("already", "exists", "duplicate").
The cost was a journal that said something untrue for five days, four records that never closed, and one pointless
call to LND per record every ten minutes. It also hid what the words would otherwise mean: a funding that truly is not
in a block looked exactly the same. (4) THE REPAIR: (a) lij-adapter.js — the read throws when LND's answer is an error
body, with LND's reason ("the key lacks /lnrpc.Lightning/GetTransactions" for the three words the probe takes for a
missing right); a list without the transaction is still 0. (b) jit-funding.js — the sweep keeps the reason of a failed
read; the record stays `published` and is still sent again every ten minutes (that resend protects a funding that
really is not in a block, and without an answer the adapter cannot tell the two apart), but the line says
"(LND would not say whether it is in a block — <reason>)"; one line when the read stops answering (with MANUAL
ATTENTION and the repair when the key is the cause, a plain line otherwise), one when it answers again; the read is
tried once at the start ("[JIT-HOLD] key probe: LND does not answer the read …"). (c) `bake-permissions-nodelegate.json`
carries the read (42 names); MACAROON.md has the section. (d) The Console's snapshot of the held fundings gains
`confirm_read_ok` (true / false / null before the first read) and `confirm_read_why`; `/health` and `get_info` say what
they said (the reason can carry LND's own error words and stays off the public answer). (5) WHAT DID NOT CHANGE:
holding the funding does not depend on this read — the six required RPCs are the same six, and a key without the read
still holds. The Console's "JIT funding" pane is unchanged (it shows the record's state and "sent again N×" as before;
it does not yet show the failed read — the two fields are there for it). (6) ON THE OPERATOR'S NODES: the second node's key was baked again that day
under 0.147.0 and the sweep closed all four records at the restart ("is in a block (724 conf) — done", 706, 558, 7);
the first node's key has the read. 0.147.1's new lines have therefore not been seen on a box, and should not be: they
appear only on a key without the read or an LND that fails. SEEN HERE: the adapter itself, started against a stand-in
LND that answers the transaction list with that node's own 55 bytes, wrote the start-up line with the right's name,
after the line that it can hold a funding (a one-off run of the check script's boot; the check script's own stand-in
answers a body with no error and no list, and pins that the line is then NOT written).

**0.147.2.** A wallet could not be set to a currency its provider does not quote: the list of currencies a provider
quotes. (1) WHAT WAS SEEN (a report, 2026-12-02): on a new wallet, Dials → Display currency → Other → a code outside
the list did not take. (2) THE CAUSE, READ IN THE BYTES: the wallet shows only a currency its provider quotes (GET
/rates; the picker answers "<code> isn't in
your LSP's rate list — keeping USD" for any other), and this adapter asked the price source for a fixed list of 22
codes — `RATES_UPSTREAM`'s default. The source quotes more. (3) THE CHANGE: the default list is every
national currency the source quotes: the 22 as they were, in their order, and AED ARS BDT BHD BMD CLP GEL HUF IDR ILS
KWD LKR MMK MYR NGN PHP PKR RUB SAR THB TWD UAH VND (45). Left out on purpose: VEF (retired in 2018, still listed by
the source), XDR, XAG and XAU (no country's money), and the source's coin and bitcoin-unit codes. One request to the
source as before; nothing else in the fetch is changed. A provider that sets `RATES_UPSTREAM` in its settings keeps its
own list. (4) WHAT IT DOES NOT DO: it changes no wallet's currency. The wallet's own table of regions (which currency a
phone's region starts in) names only the 22 old codes, so a wallet that has made no pick shows what it showed; a wallet
that has picked keeps its pick. The ruling that day: a wallet in use is never moved to another currency;
a brand-new setup is asked once, and never again — that is a wallet page change, not in this release. (5) ALSO WIDER
NOW: wherever this adapter answers a rate by its code — a shop's Register quote, a Subscriptions plan's rate — it can
answer for any of the 45. Which codes the wallet OFFERS in those places is the wallet's own list, not read for this
release. (6) KNOWN ROUGHNESS, IN THE WALLET, NOT HERE: the three formatters read in the wallet page print two decimals
for every currency but JPY; VND, IDR, CLP and KRW have none in daily use, KWD and BHD have three. The figure is
right; its decimals are not the currency's own. (7) BEFORE THE RIDE the source was asked from the box with the whole list (the ride's first command),
because a list the source refused would leave a restarted adapter with no rates at all.

**0.147.3.** Wording only. The notes of 0.147.2 — in this file, in RELEASES.md and above the rates list in
lij-adapter.js — are written again; that comment is the only difference in lij-adapter.js, and nothing the adapter
does is changed. docs/umbrel-operator-guide.md is its third release (the Lightning app's own LND 0.21.8 as the
starting point, the direct way in first, the key by ops/rebake.py, a service file for an Umbrel).

**0.148.0.** Two repairs out of a review of every public key the wallet and the adapter put on view (the wallet
repo's docs/design/public-keys/, findings 4 and 8). Neither answers a known attack; both make a public key that is
on view worth less to whoever could one day work out its private key. (1) A TAKE-BACK KEY FOR EACH LOCK
(onchain-pay.js). Until 0.147.3 one key, made from ONCHAIN_PAY_TAKEBACK_SEED, took back every lock of Lightning
paying on-chain; its public key is in every lock's script and is on the chain from the first lock that is spent,
so the one private key would have reached every lock still open. Now each quote's key is
HMAC-SHA256(the seed, "lij-onchain-pay-takeback-v2" || the payment's hash). The record keeps its L under the
record's own HMAC as before; at a take-back the key is made again from the hash and must give the record's L, else
the take-back is refused and said in the journal ("key mismatch"). A lock quoted before 0.148.0 carries the old L
and is taken back with the old key. The wallet takes L from each quote and compares it with nothing, so no wallet
changes. The Console's Float pane says "a key for each lock". No setting, no new secret: the same seed.
GOING BACK: an adapter below 0.148.0 cannot take back a lock that 0.148.0 quoted (it would sign with the old key and
Bitcoin Core would refuse the transaction — nothing is lost, and 0.148.0 takes it back when it runs again); do not
go below 0.148.0 while the Float pane lists an open payment quoted by it. (2) THE WRITE WORD OF A BLACK START KIT
(kits.js). A holder took any kit with a good signature and kept the highest sequence number, so a kit of rubbish
signed with the identity's key and the highest number there is would push the true kit out for good. A wallet now
sends a write word made by a hash from its 12 words for this holder alone; the holder keeps its hash from the
first newest put that carries one and from then on refuses (403 WRITE_WORD) every put without it. What it does not
cover: a holder that never held the wallet's kit takes the first word it is given (the wallet's own put is refused
there and it is told); public relays cannot be given such a rule; a record with no word kept is as before, until
the wallet's first put with a word. Reading a kit is not changed. lij-adapter.js is not changed by this release.

**0.149.0.** The provider's part of a wallet paying a BOLT 12 offer (the wallet repo's
docs/design/bolt12/step1-r2.md, section 9). TWO METHODS inside the Lightning connection: `lijox.onion_peers` and
`lijox.onion_connect` (`onion-peers.js`, 30 checks in `onion-peers.test.js`). WHAT A WALLET IS TOLD: only public
nodes — a node with a public channel here, or a node a wallet asked for by key that is in LND's public graph. A
wallet is never listed, and a request to connect to a key that is not in the public graph gets the same answer
whether or not that key is connected, so one wallet cannot learn of another. WHAT THIS BOX DOES FOR A WALLET: one
outbound connection to an announced address (two addresses tried at most, an onion address never). THE BOUNDS: a
caller with a channel here; 6 in ten minutes for one caller, 30 for the box; at most 24 such connections open at
once. NOT CLOSED BY THE ADAPTER: its LND key has ConnectPeer and no DisconnectPeer (`bake-permissions.json`), and
no key is baked again for this release; a connection made this way stays until the other node or LND ends it, and
is forgotten by the adapter when it restarts (it then no longer counts against the 24, and the node is listed again
only after a wallet asks for it). THE REGISTRY: the record's `rpc` list carries `bolt12` beside `lsps0` while LND's
own feature list has onion messages (bit 38 or 39); the signed form is unchanged (lijox-register:v7, the list is one
field of it) and a registry needs no change (lij-worker 0.24.0 takes any 1 to 4 words). An LND that does not pass
onion messages: the word is left out and `lijox.onion_peers` answers `takes: false`. GOING BACK to 0.148.0: the two
methods and the word go; a wallet then pays only offers whose first node its provider is already connected to.

**0.150.0.** The link to the offers helper (the wallet repo's docs/design/bolt12/step2a-r2.md, section 5): a wallet
is paid by a BOLT 12 offer while it is closed. OFF UNLESS THE OPERATOR SETS `OFFERS_ON=1` — off, the five methods
are not registered, the two paths are not found, and the registry record has no `offers`. FIVE METHODS inside the
Lightning connection (`offers-link.js`, 25 checks in `offers-link.test.js`), each passed to the helper's port on
this box under the CALLER's key — a wallet cannot name another wallet; 60 calls per wallet in ten minutes. TWO
ANSWERS FOR THE HELPER, behind a shared secret of 64 hex letters read from a file, refused when the request carries
a forwarding header (it came through a tunnel): the facts (this node's key, the block number, room — the most this
node can send over ONE of its channels with that wallet, its balance there less its reserve) and the connect (the
bounded connect of 0.149.0, counted against the wallet whose offer is answered). WHAT THE HELPER HOLDS, AND THIS
ADAPTER NEVER SEES IN ITS OWN FILES: each offer's private signing key — a provider that runs the helper can sign an
invoice on a hash of its own for that offer and keep that payment; the same kind of trust as a Lightning address.
It cannot take a payment made on the wallet's hash. NOT TOUCHED: the hold, the wake, the release, JIT; no invoice
is made at LND and no key is baked again for the adapter (the helper has its own macaroon of two rights).
LIMITS KNOWN AT RELEASE: a payer whose own node is this LND cannot be answered by an onion message (LND never
passes one back to the peer it came from) — that payer asks inside its connection (`lijox.offer_invoice`); no JIT
for an offer payment yet (a wallet without room gets a refusal in words).

**0.150.1.** The registry's word follows the offers helper (the wallet repo's docs/design/bolt12/step2a-r3.md,
section 6). FOUND on LiJ-Node-2, 2026-12-09: the adapter registered at 07:25:45 UTC, its helper started at 07:26:27
UTC, and the registry did not say `offers` — 0.150.0 looked at the helper only when it registered, every
`LIJOX_REGISTER_EVERY_HOURS` (6). The same gap ran the other way: a helper that stopped stayed named for up to 6
hours. REPAIR: offers-link.js `follow` looks at the helper once a minute (a fresh look) and the adapter registers
again when the answer is no longer what the last registration a registry took said (`said`). Also passed on to the
helper, for 0.1.2 of it: `replace` on `lijox.offer_entries`, a payment `hash` on `lijox.offer_issued`.
LIMIT KNOWN AT RELEASE: while a registration is refused by every registry, the adapter tries again each minute for as
long as the helper's state differs from the last record a registry took.

**0.150.2.** A provider says its own public key for wake notifications. FOUND on LiJ-Node-2, 2026-12-09, in a test
of a payment to a closed wallet: the box held the payment, tried to wake the wallet, and its journal said `[PUSH] wake
send failed … Received unexpected response code (status=400)` — at every try. THE CAUSE: a browser's notification
subscription is made for one public key (the page's `applicationServerKey`), and only the holder of that key's private
half can send to it. The wallet's page carried ONE key, the first node's, for every provider; this box has its own
key pair, as every provider should. So no wallet on any provider but the first node was ever woken. REPAIR, the
provider's part: `/health` → `wake_push: { enabled, key }` (the box's own `VAPID_PUBLIC_KEY`; `{ enabled: false }`
without keys); the wallet's page (v1237) subscribes with it and hands the subscription over at every start. AND: the
journal line of a refused send carries the push service's own answer, 160 printable characters at most
(`pushServiceSaid`) — the line named the status alone, and the reason was in the body.
LIMITS KNOWN AT RELEASE: a subscription a wallet made for another key stays in this box's file until the wallet hands
a new one over (the push service's 400 is not taken as "dead": only 404 and 410 are); a wallet page before v1237 on
this box is not woken.


**0.151.0.** A payment on a wallet's offer may open a new channel (BOLT 12 Step 2b). The helper asks for a promise
when the wallet has no room for the amount asked (`/offers/jit`); the promise is the adapter's own kind, so the hold
for a closed wallet, the wait for all shards, the open, the adapter's own payment and the settle are unchanged code.
WHAT THE OPERATOR SHOULD KNOW: (1) the opening fee comes OUT of what the payer sends. A single use new-channel
invoice asks the payer for the amount plus the fee plus 400 sats for the wallet's side of the new channel's reserve; a
payer of an offer pays the invoice's amount and nothing on top, so the wallet receives the amount less the fee, and
the reserve is held from that. (2) An ask for an invoice is free, and every such ask with no room makes a promise.
A wallet has at most 5 of these at once and none of its other promises is dropped for one, so five asks that are
never paid stop new-channel payments on that wallet's offers until their invoices have run out (ten minutes) — they
stop nothing else. (3) The promise lives in memory, as every promise does: a restart of the adapter between an ask
and its payment fails that payment back ("F4"). (4) The room the helper is told is now the adapter's own room
function's figure. 0.150.x told it balance less reserve, so an amount within about a thousand sats of that got an
invoice LND then could not pay on; read in the code, not seen on a box.
LIMITS KNOWN AT RELEASE: the wallet's own asks (its single use new-channel invoices) can still drop one of these
promises when that wallet is at its cap of live promises (`LSPS2_MAX_LIVE_PROMISES_PER_WALLET`, 10) — the promise
clock's own rule, not changed here; the hash of an entry is not put in the store of invoice secrets by hash (asks
are free and that store is bounded: it stays the wallets' own).

**0.152.0.** Async payments (BOLT 12 Step 3): a wallet's static invoice is passed to the helper, a closed wallet is
woken by one push when a payment waits for it, and — with `OFFER_HOLD=1` — a wallet's payment for a closed payee is
held HERE, at the payer's provider, until the payee's side says "send it now" (`offer-hold.js`).
WHAT THE OPERATOR SHOULD KNOW: (1) the interceptor asks one question more for every payment: is its hash on the hold
list (one look into a map). A hash that is not listed changes nothing; for a listed hash the hold's branch is entered
only when the payment comes in from a channel of the wallet that listed it. (2) A held payment is an HTLC from the
wallet that LND has locked in and not yet forwarded. It ties up the WALLET's sats in its channel with this node and
nothing of this node's. It is sent back when the wallet cancels, when the hold's blocks are used up (432 unless set),
or when the payment itself has only `OFFER_HOLD_FLOOR_BLOCKS` (160) blocks left — LND's own rule for a held payment
near its end comes later than that. (3) The list is kept in `offer-hold.json` beside the adapter's other state, so a
restart keeps it; LND offers a held payment to the interceptor again and it stays held. A payment the helper cannot
tell the payee's side of (the helper is down, its async messages are off, no route could be sent on) is sent back
at once: it is not held for days with nobody knowing. (4) One wallet has at most 5
payments held or listed at once (its own setting here); the sixth ask is refused and nothing is sent. (5) No fee is
taken for holding. (6) Needs LND (Terminus) build 2 on this box (fields 72 and 74 handed to subscribers); on LND
0.21.8 as released the two messages never reach the helper, so leave `OFFER_HOLD` and `OFFERS_ASYNC` unset there.
LIMITS KNOWN AT RELEASE: the hold's branch was tested against stand-ins and in the adapter's own tests; at release it
had not yet held a payment on a box. A payer and a payee at this same provider send no message at all — the helper
notes the held payment for the payee and lets it go when the payee's channel is active. "Send it now" is believed by
the path key it arrives with (only the route this box's helper made for that payment arrives with it); the messages
carry no signature of their own, as the async payments rule has none.

**0.152.1.** The new channel must be able to carry a payment before the adapter pays over it. FOUND on LiJ-Node-2,
2026-12-10, in the operator's test of a payment on a wallet's offer that opens a new channel (30,000 sats, opening fee
24,200): the channel was opened, the adapter's own payment over it left in the same second, and LND refused it — the
journal "sendToRouteV2 did not succeed: status=FAILED failure_code=15", LND's own line of that moment "[ERR] HSWC: Link
16000000:0:22 is not available to forward". The channel's funding was held, so the channel was abandoned and nothing
was published; no chain fee was paid. The payer's wallet tried the same invoice four more times and each try met the
rule of one channel open for one promise (0.55.0). A second payment nine minutes later, on a new invoice, went through:
there LND listed the channel's alias one read (500 ms) later and the channel was active by then.
CAUSE: `findChannelScid` answered as soon as LND listed the channel with its number. LND lists a zero-conf channel
before the wallet's "channel ready" has arrived, and until then the channel's link carries no payment (LND answers its
own payment TEMPORARY_CHANNEL_FAILURE, 15). Every channel opened for a payment went through this function, so the
defect is as old as the opening itself; how often it struck before is not known — the journal line names the code and
not its cause.
NOW: a channel that is listed with its number and not active is read again every 100 ms until LND lists it active (the
field `active` of the same list: the wallet is a connected peer and the channel's link can carry a payment), for
`LSPS2_ACTIVE_WAIT_MS` at the most (10 s; 0 = no wait, the adapter as before). The number answered is the number of
before in every case — active, the wait run out, the channel gone from the list, a list that cannot be read — and the
payment that follows is LND's to take or to refuse, as before. Nothing is opened, paid, failed or written by the wait.
ALSO FOUND, NOT CHANGED: the journal prints a refusal's code as a number when it is not one of the four codes this
repository's copy of LND's list names (`router.proto`), and never says which node refused (`failure_source_index`).
LIMIT KNOWN AT RELEASE: the wait was tested against a stand-in for LND's list; at release it had not yet waited on a
box. After a failed open the invoice of that promise still cannot be paid (one open for one promise stands); a payer's
wallet that asks the offer for a new invoice gets a new promise.

**0.152.2.** The refund timer of a parked payment waits for the adapter's own part, and Payment holding "Off" means
one thing on every path. FOUND 2026-12-11 by reading, then shown with this file's own functions run together (the
parking, the timer, the look at once, the replay, the opening and the direct delivery; `refund-timer-open.test.js` run
on 0.152.1's file): a hold of one second against an opening that takes 2.5 s wrote FAIL for the payer's payment at
1.0 s and SETTLE at 2.5 s — the payer was refunded and the adapter's own payment to the wallet succeeded. The same on
the direct delivery to a wallet that has a channel. It has not been seen on a box; whether it ever happened on one is
not known. In a journal it would read "watchdog: HTLC … for offline wallet expired — FAIL" followed, for the same
hash within the next minute, by "sendToRouteV2 succeeded — preimage received, SETTLING inbound" (or the direct
delivery's "preimage received -- SETTLING inbound").
CAUSE: every payment that needs a new channel is parked with a refund timer (0.54.1) whose length is the wallet's own
Payment holding choice — any number of milliseconds a wallet signs. When the timer ran out it looked at one thing,
whether LND still owned the adapter's payment after the hard time limit (0.114.0), and otherwise failed the payer's
payment back. Nothing told it that an opening, or the adapter's own payment, was under way; and the opening did not
look, before its own payment, whether the payer's payment had been answered meanwhile. An opening can take about a
minute at the most (25 s for the channel, 10 s for it to be active, 30 s for the payment). So a wallet that came back
in the last seconds of its hold could cause it by accident, and a wallet that states a hold shorter than an opening
takes caused it every time. What a provider lost each time: the payment less the opening fee, from its own side of
the new channel, and the channel's mining fee. The JIT guard did not count it. The Lightning address rail has had the
guard since 0.114.0 ("never cancel while the delivery is in flight"); this rail had none.
NOW: (R1) the replay marks the parked record from the moment it starts an opening or a direct delivery until that part
has ended, and a later turn of the replay leaves a marked record alone. (R2) A timer that runs out on a marked record
writes nothing; it notes that the hold's time is over and looks again every 5 s. After that note nothing new is
started for the payment, and a part that ends without an answer is failed back at the next look. A part whose payment
LND still owns is the probe's, as before. (R3) Before the adapter opens and again before it pays, and before a direct
delivery pays, an answer already written for the hash means nothing is paid and nothing is published. A payer's
payment can stay held past the wallet's hold by the length of an opening that began before the hold ended.
SHOWN BY THE SAME TEST ON 0.152.1's FILE, AND CLOSED BY R1: (1) a promise taken off the list while its opening ran —
the poll's next turn failed the payer's payment back ("promise gone", FAIL at 5 s) and the opening still paid the
wallet (SETTLE at 8 s). (2) A direct delivery slower than the poll's interval (5 s): every turn of the poll asked LND
for the same payment again, three asks in 12 s in the test. What LND does with such a repeat was not read.
PAYMENT HOLDING "OFF" (found the same day, changed in this release on the operator's word): the sheet says "A payment
to you while the wallet is closed fails at once." Until 0.152.1 a payment that needs a new channel, on an invoice with
an amount, was failed back for an OPEN wallet too (the parking's gate read a hold of 0 as "closed"); on an invoice
without an amount a wallet set to Off and away was HELD, for this provider's own limit (a hold of 0 handed to the
timer was read as "no choice"); and so was an opening broken off for such a wallet. Now a wallet set to Off that is
awake — its link up and heard within the look at once's window — is parked for its opening only (15 s, and R2), and in
every other case its payment is failed back at once.
ALSO FOUND, NOT CHANGED: (1) the provider's own switch `LSPS2_OFFLINE_HOLD_ENABLED=false` still refuses every payment
that needs a new channel on an invoice with an amount, an open wallet's too. (2) What LND does with an answer for a
payment it no longer holds was not read; this file's own comments record such a write ending the interceptor's stream
once, for 34 s.
LIMITS KNOWN AT RELEASE: tested against stand-ins for LND and with a counted clock; at release no box had run it.

**0.153.0.** Recover-close of one channel, and the Console's sweep rows. NOT A DEFECT OF THE ADAPTER: a new request, for
the wallet's repair of a move between providers that stops (the wallet repo's
`docs/design/balance-transfer/balance-transfer-r6.md`, F2). SEEN 2026-11-30 and 2026-12-12 on the author's nodes: a
wallet moved a channel to another provider by closing the old channel into the new one; the move stopped after the old
channel's close had been asked for; that close could no longer be signed, and the wallet's Lightning library closed
the channel by force with the WALLET's transaction — the wallet's money then waits the channel's delay. The provider's
transaction pays the wallet at once. Until 0.152.2 a wallet could ask a provider to close by force only ALL channels of
its key (`/lsps/registry/recover-close`, for a wallet that has lost its channel data). NOW: with `chan_point` in the
request, and the signature over "lij-recover-close-one-v1:" + nonce + ":" + chan_point, that channel alone is closed,
when it carries no payment; other channels of the key are not looked at. A channel point that is not an open channel
of the key closes nothing and is answered `not_open`. An adapter before 0.153.0 does not read `chan_point`; it checks
the signature against the all-channels words, which a one-channel signature does not match, and closes nothing — a
request for one channel can never close all (`recover-close-one.test.js`, o8, runs 0.152.2's file).
THE CONSOLE (the operator, 2026-12-14: "for sweep rows, the 'since' column shows the try count, not a time"): the
"Unconfirmed on-chain" card's last column showed, for a pending sweep, LND's count of broadcast tries. LND's list of
pending sweeps holds no time. NOW the adapter hands each sweep the time LND's own transaction list holds for the
transaction that made the coin (`since_ms`; 0 when that list has no such transaction, shown as a dash), and the count
of tries stands with the sweep's name.
LIMITS KNOWN AT RELEASE: tested against stand-ins for LND; at release no box had closed one channel this way. What LND
does when asked to close by force a channel whose cooperative close is under way was not run (the wallet publishes its
own transaction ten minutes after its request when the provider's close has not appeared).

**0.154.0.** The lease is 180 days with a new start asked for on the box; a waiting Mix seat asked for again.
THE LEASE (the operator, 2026-12-14: "let's update channel leases to 180 days, all open channels get a new start";
2026-12-15 "Yes" to the default and to a command on each box): `LEASE_DAYS` left out now means 180 days; it meant 60. A
box that sets the number keeps it. THE NEW START is `node lij-adapter.js --lease-new-start`: the command writes a
request file in the data folder and exits; the running adapter takes it once, within half a minute or at its next
start, copies `lease-state.json` first (no copy, no change), sets every record's last contact to that moment, takes
away a per-channel term shorter than the box's own, clears the "warned once" mark so the one warning can go out again,
and writes one journal line and one row a channel in the lease's log. It is not on the Console: the lease closes
channels by force, and the Console only receives information. `lease-new-start.test.js` runs the adapter's own lease
cycle before and after: a channel silent 400 days is closed without a new start and not closed after one; 181 days
after it, it is.
KNOWN EFFECTS: (1) the lease's clock IS the last contact (`last_seen_ms`), so after a new start the Console's lease
column shows the new start as every channel's last contact, source "new start" — the real last contact before it is
in the lease's log (`new_start` rows) and in the copy. (2) A provider's coins in the channel of a wallet that never
comes back stay there three times as long as on the 60-day term. (3) The command and the adapter must read the same
settings: the command is run in the adapter's folder, by the adapter's user; a request written to another data folder
is never read, and no journal line appears.
MIX (the operator, 2026-12-13: "The provider did not take the seat: Already seated." on a wallet that showed no coin in
any pool): READ — the wallet's own record of its seat was gone (its state came back from an older copy), so it could
neither check in nor leave, and `seat()` refused it until the list dropped the seat days later. NOW a seat that only
waits is given up for the new one, which goes to the end of the line; a seat in a start or in a pool is refused as
before (`tatara-list.test.js` L1, `tatara-doors.test.js` D2).
LIMITS KNOWN AT RELEASE: tested against stand-ins; at release no box had run a new start.

**0.155.0.** NWC — the provider answers a zap at once; the NWC fee cap. (The operator, 2026-12-17: his rulings of that
day on rounds 2 to 5 of the wallet repo's docs/design/nwc/nwc-instant-ok-*.md, and "Go. Build and get it done here.")
WHAT CHANGED IN WHAT THIS PROVIDER KNOWS: until 0.154.0 it never held a key that reads an NWC request. From 0.155.0,
for the connections a wallet user switches on, it holds that connection's NWC key and reads that app's requests — the
invoice, the amount, the payee. It holds them in memory only (nwc-instant.js) and still never pays.
A SECRET HELD IN A RUNNING NODE.JS PROGRAM CANNOT BE WIPED WITH CERTAINTY — a standing finding. The key's bytes are a
Buffer that is set to zero when dropped; but the signing arithmetic (schnorr.js) works on numbers the language copies
and frees by itself, the wallet's message is a string while it is read, and the garbage collector may have moved any
of them. What is promised and tested (nwc-instant.test.js K1): never in a file, never in a log line, never in an
answer; the Buffers zero when dropped; nothing held after a restart. What is NOT promised: that no copy remains in
the running process's memory until that memory is used again. This is why the adapter refuses to offer it on a box
where its memory could reach the disk (a crash dump, swap).
AFTER A RESTART the amounts of zaps answered before it are not known to the adapter any more (they were in memory):
until LiJ takes those zaps, the day's limit and the balance check for NEW zaps of that wallet do not count them. The
wallet's own engine holds its limits when it pays; a zap answered in that gap can end "not paid" in LiJ.
THE 30 SECONDS ARE BY PAYEE NODE (as in the wallet): everyone who receives zaps through one service shares that
service's node, so a second zap inside 30 s to anyone on the same service is not answered at once.
LND SEES AN INVOICE this provider decodes and the route it asks for, as it sees any invoice it decodes; it never sees
an NWC key (the wallet's message is encrypted to the adapter's memory key before it enters the Lightning connection).
NOT TESTED AT RELEASE: on a box (the tests run the real relay against stand-ins for LND); under Docker; what apport
does with a dump of the adapter when `CoredumpFilter=0` is set (the ride's own test); Nostr apps other than Nostur
on an empty preimage.

**0.156.0.** Register — the payor's own figure. (The operator, 2026-12-20: with a LiJ wallet paying, the fiat amount
typed or shown on the payor's wallet "is sent through to the Register to be displayed on the screen while it is waiting
for payment … with a check at the Register device to ensure it is within tolerance"; 2026-12-21: "does not change the
sats that are sent, only their fiat reflection".)
WHAT WAS SEEN: a payor's wallet works out the sats from the figure typed at ITS provider's rate; the shop's Register
shows the invoice's msats at the rate THIS provider stamped. Two rates, so the two screens could differ by one smallest
unit (the operator's test of 12-20: equal on the first payment, $0.01 apart on the second).
WHAT 0.156.0 DOES: a Register callback takes two more parameters beside `amount`: `payer_code` and `payer_units` — the
figure the payor's own screen shows, in whole smallest units. Under a standing stamp, and only when the code is the
stamp's own currency and the figure is 1 to 15 digits and not zero, it is kept on the record as `payer_units` and
handed to the shop's Register on the two owner-only routes it already reads. The Register answer says
`payerUnitsAllowed: true` where a rate is offered.
WHAT IT DOES NOT DO, and this is the rule: the invoice, its msats, its life, the stamp's one use and this provider's
own `units` are exactly as before. The figure is the payor's word, not this provider's: it is not checked against the
rate here. The shop's Register decides whether to show it (LiJ: only within its own tolerance of this provider's
figure). A plain request, a used or changed stamp, another currency, a figure that is not whole units: nothing is
kept, and NOTHING IS REFUSED over it.
WHAT A PROVIDER NOW HOLDS THAT IT DID NOT: for a Register request whose payor's wallet sends it, the amount that
payor's screen showed, in the shop's currency — beside the msats and the provider's own figure it already held, for as
long as the record lives. Nothing that names the payor.

**0.157.0.** A code that takes no shards — this provider pays it whole. (The operator, 2026-12-20: a payment to a
point-of-sale terminal that had to go in shards was refused; "the node provides a new invoice to the wallet to pay …
the Node … receives the full amount and turns around and pays the original … PoS in a single amount" — "Build it.";
2026-12-22: "I agree with #3 fee proposal".)
WHAT WAS SEEN: the refusal is the wallet's own, made before anything is sent — the amount does not fit its largest
channel in one piece, and the invoice does not say the payee takes a payment in parts. The invoice itself stays
payable until it runs out.
WHAT 0.157.0 DOES (whole.js, off unless WHOLE_ENABLED=true): on the wallet's signed request this box reads the invoice,
asks its LND for a route that carries the amount in ONE piece, and answers with a fee (the route's fee plus this box's
own policy on the channel the route leaves by, in whole sats) and a hold invoice of its LND on the SAME payment hash
for the amount plus the fee. The wallet pays that in shards. When LND holds all of it, this box pays the payee's
invoice in one piece inside the route fee quoted; the payment's preimage settles the hold invoice. Not paid: the hold
invoice is cancelled and the shards go back.
THE RULES IT KEEPS: (1) the hold invoice is never cancelled while a payment LND still owns may succeed — a payment
with no final word is asked for in LND's own list every 5 s; (2) "never started" is concluded only from two reads of
that list that find nothing, the first not before 90 s after the send; a list that could not be read concludes
nothing; (3) the send is `max_parts: 1`, with a fee limit that is the smaller of the route fee quoted and what LND
holds over the amount; (4) the outgoing lock time is counted from the shard that ends FIRST, less the margin (80
blocks unless set, never under 40); (5) the invoice is read again at the moment of paying and must be the hash and the
amount quoted; (6) a paid payment whose settle fails is settled again every 15 s with the preimage kept on disk; (7)
the record says "paying" on disk before LND is asked to send.
WHAT CAN STILL GO WRONG, said plainly: a hold invoice that LND itself lets go while the payment to the payee is out
(the margin is there so that it does not) leaves this box having paid without collecting. The record then says LOST,
the journal says so in capitals, and the record is never pruned. Not seen; not provable away.
WHAT A PROVIDER NOW HOLDS THAT IT DID NOT: the text of an invoice its wallet could not pay, the payee's node key and
the amount, for 30 days after the payment ends, and until the adapter's next start or next such payment after
that (DATA_DIR/whole/). It is the payer the payee's side sees.
NOT IN THIS RELEASE: a line on the signed registry record (the capability is on /health and /lsps2/get_info, as
Lightning pays on-chain is); a price of its own for the service.

**0.158.0.** Register — a changed amount takes the place of the first unpaid request. (The operator, 2026-12-23, from
the field: "When trying to send a new amount while the Waiting for payment was displayed it would not advance."
2026-12-24, on "the provider cancels the first unpaid invoice, makes the new one at the same rate, and tells the
Register the new amount": "agreed. Go ahead.")
WHAT WAS READ: a rate stamp was good for ONE invoice (register-mode-plan-v2.1 §2). A payor's wallet that had asked for
an invoice (the Review), then went back, changed the amount and asked again, handed in the same stamp. The stamp read
"already used", so the second request was a plain one: no agreed rate, no record for the shop's Register. The Register
went on showing the first amount until that invoice ended, ten minutes later.
WHAT IT DOES NOW: the same stamp with another amount, while its invoice is still unpaid and alive, keeps the agreed
rate. A new invoice is made as every Register invoice is (ten minutes), its record written, and THEN the first request
is taken back: its entry is written off as replaced (so the Register's list no longer carries it) and its invoice is
cancelled at LND. The same stamp with the same amount still returns the same invoice. A stamp is spent, as before, once
a payment has ARRIVED on its invoice (held, being delivered or paid) or its invoice has ended; "its invoice" is the
newest made under the stamp.
THE ORDER THAT MAKES IT SAFE (register-replace.test.js a4, d2, d3): the first entry leaves 'reserved' in the same step
as the check that it is still unpaid, BEFORE LND is asked to cancel anything. The watcher starts a delivery to the
wallet only from 'reserved', so from that step on nothing is delivered on the first hash, whatever arrives on it —
also when the watcher's own read of LND was under way at that moment. An entry a payment has already arrived on is not
touched: that payment goes its way and the new invoice stands beside it.
WHAT CAN STILL HAPPEN: LND's cancel is asked up to four times (0, 3, 9 and 18 seconds). If all four fail, or the
adapter is restarted between the writing off and the cancel, the first invoice stays payable at LND until its ten
minutes end, with nothing delivering on it and nothing watching it. A payor who paid THAT invoice in that time (their
wallet has moved on to the new one) would have the payment held at LND with nobody to settle or cancel it. LND gives a
held payment back by itself only some blocks before that payment's own time limit — hours, not minutes (LND's
behaviour as known; NOT READ in LND's code for this release). No sats are lost and the shop is not paid twice. The
journal says the failed cancel as an error with the whole hash, so the operator can cancel that invoice by hand. Not
seen.
WHAT IT COSTS THE POOL: each replaced request uses one more of the wallet's registered hashes, as every plain request
already did; the mint limit per address (60 a minute) stands in front of both.
NOT SEEN: on a phone; a payment arriving on the first invoice in the same moment as the replacing, against a real LND
(read: a hold invoice cancelled with a payment held gives that payment back).

**0.159.0.** Several channels with this provider, made into one. (The operator, 2026-12-20: "a wallet user option to
collapse multiple channels with a Provider into a single channel"; 2026-12-23: "Why not merge into A?  Saves a new
channel step."; 2026-12-24: "Agreed to build into an existing channel and at the same time build into a new channel
now, too.  Adapter is set for on … and should default to on.")
WHAT 0.159.0 DOES (merge.js, on unless MERGE_ENABLED=false): the wallet gives a payment hash whose preimage only it
holds. This box makes a hold invoice on it for M, everything the wallet can send out of the channels that are to close;
the wallet pays it out of those channels. With all of M held, this box pays the wallet M less the fee on the SAME hash
through ONE channel — the one that stays, or one opened for it. The wallet takes that payment by giving the preimage;
the preimage settles the hold invoice. Neither side can end with both amounts: one secret does both. The wallet then
closes the other channels in agreement. This box closes none.
THE ONE CHANGE TO THE DELIVERY (deliverToWallet): an option `only`, set by a merge and by nothing else. { channelPoint }:
that channel carries the payment, or it is REFUSED (not listed, or without the room) — never another channel, never
parts, never a channel opened. { newChannelSats }: a channel is opened now at that size and it alone carries the
payment; if it does not list, or the open gave no funding point, the answer is "retry" and nothing is sent. Why it is
needed: the delivery picks the wallet's channel with the most room, and that need not be the channel that stays — a
merge delivered the usual way could put the sats into a channel that is about to close. (CORRECTED in 0.160.0. This
read: "the moment the wallet has sent out of a channel that channel has the most room". That was wrong: while this box
only HOLDS the wallet's shards they are not on its side of those channels, so those channels have no more room than
before.)
Two lines of the function changed (the names it takes; the size of the open), the rest is added; without `only` every line
runs as in 0.158.0 (deliver-only.test.js runs the function's own text both ways).
WHAT IT NEVER DOES: cancel the hold invoice while its payment to the wallet may still succeed — after a hard timeout, a
rejection by LND (its words are not parsed), or a call that broke, only LND's own list decides: SUCCEEDED settles,
FAILED gives back, no payment listed 90 s after the send on two reads gives back, a list that cannot be read is waited
for. Pay when a shard came through a channel that is not one of those to close. Pay with less lock time left on the
shards than its own payment's 80 blocks plus the margin. Open a second channel beside one this merge already opened
(asked again, it uses a channel that has listed since, or waits for one that is opening).
THE SIZE OF A NEW CHANNEL: the old channels' sizes added together, never under what the sizing law gives for the amount,
never over MAX_CHANNEL_SATS; a balance that needs more is refused ("too large for one channel here"). The reserve
check, the guard and "one open per wallet at a time" stand in front of it as for every open.
THE FEE: for each close of a channel this box opened, LND's 6-block rate times MERGE_CLOSE_VBYTES (200) — fixed in the
quote; what the close then costs more or less is this box's. NOT READ in LND's code: the fee LND agrees to for a close
the wallet starts on a channel this box opened. The merge fee: MERGE_FEE_SATS. A new channel: the opening fee at the
listed price, booked among the opening fees; the rest is the PL's "merge fees".
WHAT CAN STILL HAPPEN: a wallet that takes the payment and then closes nothing keeps several channels, the old ones
holding only its reserve — nothing is lost on either side. A new channel opened for a merge whose payment then fails is
handled as every such open is (a held funding is abandoned; the guard counts it). The fixed close figure can be under
the real fee when fees rise between the merge and the closes.
NOT IN THIS RELEASE: the wallet's side (engine and page) — until they are out nothing asks these routes. A line on the
signed registry record (the capability is on /health and /lsps2/get_info).
NOT SEEN: any of it against a real LND or a wallet. In particular: LND keeping to the named channel on a route it sends
itself (the route names the channel; deliverToWallet has always sent that way); one payment carrying a channel's whole
balance into another; the wallet's engine taking a payment on a hash it is itself paying out on.

**0.160.0.** Merge — what keeps a merge waiting, each reason in its own words. (The operator's first field test,
2026-12-26: two channels of long standing with nothing closing, and the wallet read "A channel with … is opening or
closing." On the repair: "For the fixes, go ahead with all three.")
WHAT WAS FOUND: 0.159.0 refused a merge when LND's pending list held ANY channel with the wallet, and gave three
different reasons the one sentence "a channel with this wallet is opening or closing" (a pending channel; a pending
list that could not be read; a channel this box is abandoning). In the field the pending channel was an OPENING THE
WALLET ITSELF HAD STARTED about two weeks before: its funding transaction never confirmed, and the wallet no longer
held it. LND keeps the record of an opening the other side started for 2,016 blocks without a confirmation (LND's
behaviour as documented; NOT READ in LND's code for this release). Nothing was written to the journal for a refused
plan, so the box could not say why.
WHAT 0.160.0 DOES: (1) LND's pending channels with the wallet are counted BY KIND — this box is opening; the wallet is
opening (LND says the other side started it: `initiator` = `INITIATOR_REMOTE`); closing (waiting, by force, the old
kind). ONLY A CHANNEL THIS BOX IS OPENING keeps a merge waiting. An opening the wallet started is the wallet's to judge
— a wallet that holds one refuses by itself. A closing channel is out of Lightning already. (2) Each reason has its
own words: "this provider is opening a channel to this wallet", "this provider is giving up a channel with this
wallet", "this provider cannot read its pending channels right now". (3) The plan's answer carries `pending` (the
three counts, or null when the list could not be read). (4) ONE JOURNAL LINE for every plan or start that gives no
merge: `[MERGE] plan for <wallet>…: REFUSED — <reason> · N channel(s) listed · pending with this wallet: a this box is
opening, b the wallet is opening, c closing` (or `no way fits — …` with each way's reason). (5) Way "new", asked again:
only a channel this box is opening is waited for — never an opening the wallet started.
WHAT A WALLET ON AN OLDER PAGE SEES: a page that knows only the old sentence shows a new reason in brackets after
"cannot merge your channels right now".
WHAT CAN STILL HAPPEN: an opening the wallet started that DOES confirm during a merge becomes one more channel beside
the merged one — nothing is lost, and the wallet can merge again. An opening LND lists without saying who started it
counts as this box's and keeps the merge waiting.
ALSO CORRECTED: the reason given for the delivery's option `only` — in the comment in the delivery and in the 0.159.0
entry above. The code of the delivery is unchanged (deliver-only.test.js; the release check holds the function against
0.159.0's but for that comment).
NOT SEEN: on a phone or against a real LND. SEEN: the field names the count reads, in one box's `lncli
pendingchannels` output (`pending_open_channels[].channel.remote_node_pub` and `.initiator`).
RUN SINCE (the operator's report, 2026-12-26, with 0.160.0 on two providers): a merge carried through on a phone
against a real LND. Not known from the report: which way it took (into a channel the wallet had, or a new one).
NOT RUN: three channels; a wallet closed in the middle of a merge.

**0.161.0.** This provider's terms on its registry record. (The operator, 2026-12-28, on the design of the provider
cards: all four new facts in one new signed form of the record.) FOUND in the design: a wallet could not show, before a
provider is chosen, the percent part of its fee to open a channel (the record stated the floor only), what a later
channel costs, after how many days of silence it closes a channel, or its smallest channel. NOW: the record carries
`terms` with those five numbers, read from the settings that are enforced (a lease that is off or only a dry run is
stated as 0: such a box closes nothing), signed as `lijox-register:v8` (every v7
field in place, then the five). A registry that does not know the block answers "signature does not verify"; it is
given the record without the block, signed as v7, and the block is put back before the next registry is asked. Every
older step down is made from the record without the block. NOT CHANGED: any fee, any limit, any setting, the lease,
what is charged for a channel; every other field of the record.
NOT SEEN: against a real LND or a real registry. RUN: terms-record.test.js (the terms from stand-in settings; the
signed text against two records and their texts as the registry writes them; the posting loop against stand-in
registries of four ages).

**0.162.0.** The confirmations for a channel a wallet funds: LND's own rule, by LND's version. (The operator,
2026-12-28: "Channel required confirmations is wrong (3 to 6 … when it only takes 1".) FOUND, read in LND's source tag
by tag: through v0.20.1-beta the rule's smallest count is 3 (`server.go`, `NumRequiredConfs`, `minConf`); from
v0.21.0-beta it is 1 (`lnwallet/confscale.go`, `minRequiredConfs`). In both the count is 6 × the channel's size ÷
16,777,215 sats, the whole part, from the smallest count to 6. `chanconfs.js` had "3 to 6" written in for every LND
(0.135.0), so a box on LND 0.21 with no `bitcoin.defaultchanconfs` and no `CHAN_CONFS` stated 3 to 6 on its registry
record while its LND asked for 1, and a wallet's own check showed that difference on every channel it funded. NOW: the
adapter hands `chanconfs.js` LND's version (from the `getinfo` it already makes when it starts) and the box's channel
sizes (`MIN_CHANNEL_SATS`, `MAX_CHANNEL_SATS`); where LND's own rule applies, the statement is that version's rule for
those sizes. A version that cannot be read gives 1 to the older rule's count for the largest size, and the boot line
says why. NOT CHANGED: `CHAN_CONFS` and `bitcoin.defaultchanconfs` still come first; the form of the record
(`chan_confs: {min, max}`, signed as before); what LND asks for — the adapter states it and does not set it; any
setting. LIMITS, said plainly: the statement covers the sizes the box lists — a wallet that funds a larger channel can
be asked for more (LND decides, up to 6); the statement is made when the adapter starts, so after an LND upgrade the
adapter is restarted; LND adds an amount pushed to it to the size, and a wallet that funds a channel here pushes none.
NOT SEEN: against a real LND (the rule was read in its source, not run). RUN: chanconfs.test.js (c5–c8: the smallest
count by version; each step of the count at the sat where it changes, against whole division in millisats; the
statement for a spread of versions and sizes; every input gives a range from 1 to 6).

**0.163.0.** Providers check each other. (The operator, 2026-12-28, on uptime measured in one place: "Let's find a
better way to measure and keep the uptime data."; 2026-12-29: "I like that Providers check each other.") FOUND: uptime
on the provider list was measured by one registry home alone; a registry on a provider's own box measured nothing, and
a wallet that read the list there showed no figures. NOW: `uptime-watch.js` (NEW). Every 10 minutes the adapter asks
every other provider on its registry's list whether its web address answers `GET /health` with 200 and whether its
Lightning address takes a WebSocket, keeps a count per provider per UTC day for 30 days (`uptime-watch.json` in the
data folder, written once per counted run), and serves the counts signed with the node's key at `GET
/v1/uptime-report`. THE RULE THAT MATTERS: a run counts only when something that is certainly not this box answered
in it — a registry or a provider whose name resolves to none of this box's own addresses. A registry on the same box,
or a node behind the same router, can go on answering while the line to the outside is dead; counting such a run
would mark every provider elsewhere as down for this box's own outage. NOT CHANGED: registration, every other route,
every payment path, the keys (signmessage is used as the registration uses it). LIMITS: two providers on one line see
that line's outage as their own and drop their runs — only a provider elsewhere records it; a run in which the only
provider elsewhere is itself down, and no registry elsewhere answers, is dropped too (down and cut off cannot be told
apart without a second witness); a provider can misstate what it saw — round 1 has no rule against that beyond the
signature. NOT SEEN: on a box. RUN on the build machine: the three requests against a web server and a WebSocket
server under a test certificate (uptime-net.test.js, n1–n3); the adapter's own lines, read out of lij-adapter.js, with
stand-ins for the network, the resolver and LND and a real file (uptime-wiring.test.js, w1–w7); the rules
(uptime-watch.test.js, c1–c15); and the booted adapter, which read the list from a stand-in registry on the same
machine, asked the two providers on it, and DROPPED the run — as it must, with nothing but its own machine answering.
ADDED AFTER THE RELEASE (2026-12-29, notes only): SEEN in the field the same day, read from the outside — two providers
on 0.163.0 each counted their first run and served a signed report naming the other two providers; a registry on
0.31.0 took both reports (the signatures verified against the two records' keys) and its list gave each provider what
the others saw. NOT SEEN: a dropped run in the field (a box whose own line is down); the journals.

**0.163.1.** A held payment is either being paid on or being cancelled, never both. SEEN on one of the author's nodes on
2026-12-31: two wallets locked Push Keys, claimed their own keys on the same provider, and voided them while the claims
were being paid. The provider's payments to the wallets went through; the locks they should have been collected from
were cancelled; the records ended `paid_unsettled`, whose journal line says MANUAL ATTENTION.
CAUSE 1 (Push Key, since 0.82.0). The void looked only at `deliver_inflight_at`, which a claim on the SAME provider sets
only after LND's time limit; while that claim is being paid it carries `_delivering`, which the void did not read (the
window's timer did, since 0.114.0). And both sides looked BEFORE their waits and not after: a void that finished while
the claim was still at its checks (the wallet's room, the sender's channel, the connection, for another provider's claim
the reading of its invoice) was followed by the payment all the same; a claim that began while the cancel was on its
way to LND was paid on a lock about to be gone.
CAUSE 2 (a Lightning address' hold, found while repairing the first; since 0.75.2). For a wallet set to Payment holding
"Off" the hold's timer fired at once — the cancel went out — and the delivery was started in the same turn. An OPEN wallet
was paid, and the payer had the payment back. The rule of 0.152.2 ("served while it is open") had not reached this path.
CAUSE 3 (both). What became of a payment LND still owned was looked for in the newest 100 payments only, and an error
body from LND was read as an empty list: either was taken, after two minutes, for "there is none", and the hold was free
to be cancelled. A stop of the adapter in the middle of a payment left no mark that one was under way.
NOW: `cancelling` (push.js) and `lnurlpCancelling` (lij-adapter.js) hold the hashes whose cancel is on its way; each side
looks at the other and takes its turn in one step, and looks again after every wait. A void while a claim is being paid
is answered 409. `deliver_started_at` / `send_started_at` are written before a payment is sent; after a start, a marked
record is treated as one LND owns until LND has answered. The list is walked to the record's own time (delegate.js's
lookupPaymentByHash), and anything but a complete answer decides nothing. Where the box's key may not read the payment
list, an address' hold whose delivery outran its time is no longer cancelled by the adapter; LND ends it. A wallet set to
"Off" that is connected has 15 s for its delivery (the figure of 0.152.2); one that is away has nothing held, as before.
NOT CHANGED: fees, limits, the routes and their fields, the two stores' forms (two marks more), the keys. READ AND LEFT
AS THEY ARE: the cancels of merge.js, whole.js and offer-hold.js (each takes its turn in one step), delegate.js's void
(under the chit's own lock), onchain-pay.js.
LIMITS KNOWN AT RELEASE: a record that ended `paid_unsettled` stays so — nothing in LND can collect on a cancelled
invoice. Tested against stand-ins for LND with a counted clock (hold-cancel.test.js, each check ends on what was paid
out against what was collected; the files of 0.163.0 fail it). NOT SEEN: on a box.

**0.163.2.** The adapter's own payment must end before the payment it is paid from. FOUND on 2026-12-31 while the code
that holds a payer's parts was run through every order of a wallet that answers late; no use of it has been seen.
WHERE: the two rails on which the adapter holds the payer's payment at LND's interceptor and pays the wallet with a
payment of its own — a first payment that opens a channel (openChannelAndForward), and a payment replayed to a wallet
that was away (trampolineForwardHeld). The held parts (`jitInflight`, 0.114.0) wait for LND's word on that payment.
CAUSE 1. `JIT_INFLIGHT_MAX_MS` (six hours) was written "with no tip at all" and ran always: after six hours the parts
were failed back to the payer while the wallet could still take the adapter's payment. A wallet silent for six hours
and one minute was then paid from the provider's own sats.
CAUSE 2. Nothing compared the two block limits. A channel-opening payment is paid on with the block limit the payment
itself asks for the wallet (`outgoing_expiry`); a replay with tip + 80. LND fails a held part back by itself at the
part's `auto_fail_height`. A payment that asks for a wallet limit at or above that block — which a payer can make —
left a wallet able to wait until the part had gone back and to take the adapter's payment afterwards.
NOW: the six hours apply only where the tip or the part's `auto_fail_height` cannot be read; with both known the parts
are held until three blocks below the `auto_fail_height`, as before. And `ownPaymentEndsTooLate`: the adapter sends no
payment of its own whose end lies fewer than `LSPS2_OWN_PAYMENT_MIN_GAP_BLOCKS` (34) below the `auto_fail_height`. A
channel-opening payment that asks for it is failed back before anything opens; a replay is not paid by the adapter and
goes back to LND's own forward, which keeps the payer's part until its own outgoing part is answered. The Console's
Settings show the figure. An honest payment leaves about 61 blocks on an invoice's route and about 125 on an offer's.
NOT CHANGED: fees, limits, routes and their fields, the stores, the keys; push.js and every other file.
STILL OPEN, NOT IN THIS RELEASE: a Lightning address' hold and a Push Key pay the wallet through deliverToWallet, whose
payment ends at tip + 80 (or the wallet's own figure if higher) while the held payment it is paid from ends where its
own invoice says. A delivery late in a long hold can end above the block at which LND cancels the held invoice; by the
figures in the code that is a delivery later than about 52 blocks into a Lightning address' hold. Read, not tested.
LIMITS KNOWN AT RELEASE: LND's own figures (the block at which it fails a held part back, the blocks it needs to end
an unanswered payment on-chain) were not re-read for this release; 34 is the author's choice and is a setting. A payer
whose route leaves fewer than 34 blocks is refused where it was served before. Tested against stand-ins for LND with a
counted clock and counted blocks (own-payment-end.test.js, part B ends every order on what was paid out against what was
collected; the file of 0.163.1 fails it). NOT SEEN: on a box.

**0.163.3.** Push Key is off unless the provider turns it on. DECIDED on 2026-12-31, the day of 0.163.1 and 0.163.2.
NOW: one setting, `PUSH_KEY_ENABLED`, off unless it reads `true`. Off: a quote, a lock, the receivable answer, a claim
and a delivery asked by another provider's wallet are each refused where they come in (`push_key_off`, HTTP 409),
before LND is asked anything and before the registry is written. The Push Key part of the provider's record says it
neither locks nor delivers, in the fields it already had (no new field). The start writes one line that says OFF; the
Console's Settings show the setting.
WHAT IS UNDER WAY RUNS TO ITS END: a locked key goes back to its sender when its window ends or when the sender
cancels it; a delivery in flight is asked of LND and collected; a claim the other provider already paid is delivered;
status, claim-status and the note stay readable. A key that was locked and not yet claimed when the switch goes off
can no longer be claimed: it goes back to its sender.
NOT CHANGED: how any payment is made — the switch only refuses; fees, limits, routes, the stores, the keys.
LIMITS KNOWN AT RELEASE: a wallet does not read the record's Push Key fields yet: with the rail off its Push Key send
stops at the quote, and a claim at such a provider is refused in the provider's words. The setting stays off until a
release says to turn it on. Tested against stand-ins for LND with a counted clock (push-key-off.test.js: every money
check ends on what was paid out against what was collected; the files of 0.163.2 fail it). NOT SEEN: on a box. Not
tagged in the public repository: 0.163.4 is the one to take.

**0.163.4.** 0.163.3 with one comment in push.js shortened. Nothing the adapter does changes: lij-adapter.js is the
file of 0.163.3, push.js differs from 0.163.3's in that one comment and nowhere else, and every test passes as it
stood. NOT SEEN: on a box.

**0.163.5.** The held parts: the block height from LND at every check, the adapter's own payment looked up by its hash.
WHERE: the held parts of 0.114.0 (`jitInflight`), on the two rails of 0.163.2 — a first payment that opens a channel,
and a payment replayed to a wallet that was away. NOW: at every check (every 15 s while a part is held) the adapter
asks LND for the block height (`GET /v1/getinfo`) and looks its own payment up by its hash: LND's payment list is read
backwards, page by page, with no date limit, until the hash is found or the start of the list is reached. A list that
cannot be read decides nothing, and so does a payment LND does not list. A part whose record states a block limit
(`auto_fail_height`) is sent back three blocks below that limit and by nothing else: at a check where LND gives no
height the blocks decide nothing. The six hours apply only to a record that states no block limit. One check runs at a
time; a check that LND leaves unanswered for two minutes does not keep the next one from starting, and what the next
one has ended is not ended a second time. Nothing to set, no key change. lij-adapter.js alone differs from 0.163.4.
Tested against a stand-in for LND alone, with a counted clock (own-payment-end.test.js, part E: the orders end on what
was paid out against what was collected; the file of 0.163.4 fails it; 11 rules broken on purpose, each turns it red).
NOT SEEN: on a box.

**0.163.6.** Direct delivery is off unless the provider turns it on. WHERE: a payment held for a wallet that was away
(0.80.0), at the moment the wallet is back. There are two ways to deliver it. The adapter hands it back to LND, and LND
passes the payer's own payment on over the wallet's channel; a payment in several parts always went this way. Or the
adapter pays the wallet directly and settles the payer's payment with the preimage (the direct delivery); a payment in
one part went this way when the wallet had registered its invoice. NOW: one setting, `LSPS2_DIRECT_DELIVERY`, off
unless it reads `true`. Off, every held payment is handed back to LND once the wallet's channel is active. On, the
direct delivery is made as in 0.163.5. The Console's Settings show the setting, and the journal says which it is about
ten seconds after a start. Nothing else changes: what is held, for how long, and when a held payment goes back to its
payer are as they were. LIMITS KNOWN AT RELEASE: a payment that LND passes on keeps the block limits its payer gave
it; one held for longer than those leave room for is refused by the wallet and goes back to the payer. How long that
is was not measured. lij-adapter.js alone differs from 0.163.5. Tested against stand-ins for LND with a counted clock
(direct-delivery.test.js; the file of 0.163.5 fails it; 10 rules broken on purpose, each turns it red).
NOT SEEN: on a box.

**0.163.7.** The answers to LND, the hold for a wallet that is away, and no channel for a payment. WHERE: the stream on
which LND offers each payment part to the adapter (lnd-grpc.js, `subscribeHtlcInterceptor`); a payment held for a
wallet whose channel is not active (0.80.0); the on-chain reserve check that is asked ahead of every channel the
adapter opens for a payment (`jitReserveOk`). NOW, THE ANSWERS: on one stream LND gets one answer for a part it has
offered there. An answer for a part LND has not offered on the open stream waits for that offer and is written then; a
SETTLE stays over any other waiting answer, and each SETTLE written is kept and written again when LND offers its part
again. The adapter keeps each part's own block (LND's `auto_fail_height`) and LND's height, read at each turn of the
poll: at or over that block nothing is written for the part and what was kept for it goes, and a FAIL or a RESUME is
not written one block under it either. The handler is called for one part once at a time. NOW, THE HOLD: the refund
timer gets the hold worked out for the payment (the wallet's choice inside the blocks the payment has), and each turn
of the poll ends a held payment that is within 18 blocks of its own block (`LSPS2_OFFLINE_MIN_HEADROOM_BLOCKS`; 3 at
the least). The hand-back to LND asks, after its look at LND's channel list, whether the held record is still the one
it began with. `LSPS2_DIRECT_DELIVERY=true` is read, said in the journal, and not followed: every held payment is
handed back to LND. NOW, NO CHANNEL FOR A PAYMENT: this release opens no channel for a payment. The reserve check
answers no ahead of asking LND, in each of its four places: a payment that arrives for a purchase, a payment to a
Lightning address that would be delivered into a new channel, a merge into a new channel, and the answer to a wallet
that asks what it can receive (`provider_reserve`, with what its channels can take). A payment that arrives for a
purchase is sent back at once; nothing is held for it. A wallet with a channel is served as it was. The Console's
Settings show the row "Channel for a payment: no", and the journal says it about ten seconds after a start. Nothing to
set; no key change. LIMITS KNOWN AT RELEASE: a wallet with no channel at this provider gets none from this release, and
a payment larger than a wallet's channels can take is sent back. A purchase can still be made; the payment for it is
sent back. lnd-grpc.js and lij-adapter.js differ from 0.163.6; the start-up function and the HTTP handler are as
0.163.6 released them. Tested against stand-ins for LND with a counted clock (interceptor-answers.test.js,
hold-hand-back.test.js, direct-delivery.test.js, channel-offered.test.js; the files of 0.163.6 fail each; 34 rules
broken on purpose, each turns its test red).
NOT SEEN: on a box.
