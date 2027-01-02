#!/usr/bin/env node
/**
 * LIJOX LSP Adapter Daemon v0.20
 * ==============================
 *
 * v0.20 VARIABLE (S27 design final v2 — open-amount JIT receive):
 *   - /lsps2/buy accepts ABSENT/0 payment_size_msat -> mode 'variable'.
 *     No completeness gate is possible without a total, BY CONSTRUCTION;
 *     the judge becomes QUIESCENCE (no new part for LSPS2_VAR_QUIESCE_MS).
 *   - handleVariableShard holds every part (floor + CLTV per part);
 *     flushVariable sizes the channel from the OBSERVED gross (capped by
 *     LSPS2_VAR_CEILING_MSAT), fee = channelOpenFeeMsat (0.69.0: the one
 *     opening-fee law, max(CHANNEL_OPEN_FEE_MIN_SATS, ceil(sum ×
 *     CHANNEL_OPEN_FEE_PPM / 1e6)) × escalators), then reuses
 *     openChannelAndForward verbatim: B-15 forwards sum - fee, B-11
 *     settle-all settles every part, B-13/offline holds inherit.
 *   - register_secret total_msat 0 = OPEN-AMOUNT SENTINEL (engine v188).
 *     0 is falsy -> the existing mpp_record fallback declares sum - fee;
 *     an amountless invoice claims whatever total is declared, so the
 *     deduction can never break claim equality.
 *   - get_info gains a `variable` block; engine refuses gracefully when
 *     absent. Fixed-mode paths byte-identical throughout.
 *   - Straggler part after flush: FAIL (sender already holds the
 *     preimage; the part refunds).
 *
 * v0.19 (D-1 JIT safety):
 *   - 2a: offline-receive branch FAILs the HTLC immediately instead of
 *     holding it (CLTV-bounded hold was not viable).
 *   - 2b: openChannelAndForward verifies the wallet is a live LND peer
 *     (/v1/peers) before opening; FAILs fast if absent rather than hanging
 *     on openChannelSync against a peer the lagging registry thinks is up.
 * v0.18.7 (revert SQLite-backed channel store; openChannelSync isolation):
 *
 *   v0.18.5/.6 introduced `better-sqlite3` (native module + 37 transitive
 *   packages) as the backing store for the LIJOX channel registry. After
 *   those deploys, ALL openChannelSync gRPC calls to LND started failing
 *   with `13 INTERNAL: grpc: error unmarshalling request: proto: cannot
 *   parse invalid wire-format data`, even after rolling back the proto
 *   field 30 change (wire bytes verified byte-identical to v0.18.4).
 *
 *   LND was not restarted (uptime 3 days), same version (0.20.1-beta), same
 *   wire bytes — yet rejects them now. The single Node-process-level change
 *   that remains across all the failures is the native better-sqlite3 load.
 *   Reverting registryChannelStore to the in-memory MemoryChannelStore so
 *   better-sqlite3 is never required, in order to isolate whether that's
 *   the trigger.
 *
 *   Registry persistence (survives adapter restart) becomes deferred until
 *   a different storage backend is identified that doesn't conflict with
 *   the gRPC stack. SqliteChannelStore class stays in registry.js for
 *   future use, just not instantiated here.
 *
 *   RETAINED from v0.18.5/.6:
 *     - Separate, looser admin rate limiter (60/min)
 *     - Admin endpoint uses store.getAll() interface (backend-agnostic)
 *     - JIT_CHANNEL_RESERVE_PERCENT env defined but no-op (REST-path
 *       implementation deferred)
 *
 * v0.18 (LSPS2 JIT Phase D.2 — trampoline-via-interceptor + offline-receive):
 *
 *   D.2 ARCHITECTURE: We do NOT use SCID-alias matching (LND assigns its
 *   own aliases; we can't pre-choose them). Instead we use a trampoline
 *   pattern via the HtlcInterceptor + SendToRouteV2:
 *
 *     1. Payer's HTLC arrives carrying our promised SCID X in onion
 *     2. LND can't forward (no channel with SCID X) → HtlcInterceptor
 *     3. We match X in pendingJitBuys → JIT recognized → HOLD HTLC
 *     4. openChannelSync to wallet (private + zero_conf, LND-assigned alias)
 *     5. sendToRouteV2 to wallet over the NEW channel with SAME payment_hash
 *        and amount = inbound_amount_msat - fee_msat
 *     6. Wallet's LDK settles via its pending invoice (payment_hash matches)
 *        → releases preimage
 *     7. SendToRouteV2 returns the preimage
 *     8. We SETTLE the original inbound HTLC via the interceptor with that
 *        preimage. Inbound settles upstream. Atomic, non-custodial.
 *
 *   OFFLINE RECEIVE: If the wallet is not in the chain-bridge peer registry
 *   when the HTLC arrives, the HTLC is held in pendingHtlcsForOfflineWallets
 *   (do not respond to interceptor — LND keeps the HTLC open). A watchdog
 *   timer auto-FAILs the HTLC at SAFETY_BLOCKS before its CLTV expiry. A
 *   reconnect-poll timer (every RECONNECT_POLL_SECS) checks the chain-bridge
 *   registry for the offline pubkeys; when a wallet reappears, the pending
 *   HTLCs for that pubkey are processed via the same channel-open + forward
 *   flow.
 *
 *   /lsps2/pending HTTP endpoint: Wallet can query for HTLCs being held on
 *   its behalf. Macaroon auth + client_pubkey in body. Read-only / UI-facing.
 *
 *   QUOTE/RESERVATION DECOUPLING (b1): pendingJitBuys entries gain two
 *   timestamps — quote_expires_at (soft, advisory for new invoices) and
 *   reservation_expires_at (hard, FAILs HTLCs after). LSP honors the quoted
 *   fee until reservation expiry — locked-in pricing, no recompute at HTLC
 *   time. Quote expiry advisory only.
 *
 *   PHASE A.1 IN-ADAPTER: /lsps2/buy POST handler now requires client_pubkey
 *   field (66 hex chars). The pending JIT buy entry stores client_pubkey
 *   alongside fee/size/timestamps. Rust side (Phase A.1) was committed
 *   separately.
 *
 *   SAFETY:
 *     - Default RESUME on any unhandled exception in the match path
 *     - 25s timeout on openChannelSync; FAIL(temporary_channel_failure) on hang
 *     - 25s timeout on sendToRouteV2; FAIL on hang or rejection
 *     - Watchdog FAILs offline HTLCs SAFETY_BLOCKS before CLTV expiry
 *     - inFlightOpens Set prevents duplicate channel-open per promise
 *     - reservation_expires_at enforces hard cutoff
 *
 *   CONFIG additions (env overrides in parentheses):
 *     0.90.0 THE JIT GRANT (computeChannelSizeSats): channel = payment + granted;
 *       granted = base + bonus% of the payment above bonus-from, at most the ceiling, never below base
 *       JIT_GRANT_BASE_SATS 25_000 · JIT_GRANT_BONUS_PCT 50 · JIT_GRANT_BONUS_FROM_SATS 25_000 · JIT_GRANT_CEILING_SATS 62_500
 *     0.90.0 THE OPEN FEE LADDER (channelOpenFeeMsat): JIT_FEE_LADDER_SATS 100,400,1000,2000,3000,5000,10000,15000
 *     0.91.0 A CHIT PAYING THIS LSP'S OWN ADDRESS INVOICE: taken (LND's invoice cancelled) and delivered to the wallet
 *       by the hold rail — never a self-payment. DELEGATE_OWN_ONLINE_WINDOW_MS 60_000 (the least window for a wallet that is here)
 *     0.91.1 GET /rates answers at once from the copy it holds (within RATES_STALE_SECONDS) and refreshes behind the
 *       answer — a wallet is never made to wait for the upstream ticker for a copy the provider already has
 *     0.92.0 POST /lsps/registry/my-channels — before it connects, a wallet asks which channels this LSP holds under its
 *       node key (signed challenge, read-only), so a copy with no record of a channel can stop before LND closes it
 *     0.92.1 my-channels names each channel's commitment type (where a closed channel pays the wallet's share)
 *     0.93.0 one open copy at a time — a session registered in the signed my-channels request, heartbeats name
 *       another live copy of the same wallet (copies.js; LIJOX standard: one open copy per wallet)
 *     0.94.0 /lsps2/get_info states channel_type and words_recoverable; the kit holder keeps the newest kit of the
 *       last two other writers beside the newest (Black start kits across copies)
 *     0.95.0 the channel list behind findChannelScid / realChannelScids follows LND_ENDPOINT (it always asked
 *       localhost:8080); LND_REST_CA_PATH, optional, checks LND REST's certificate (D3 — a Start9's REST is not local)
 *     0.96.0 my-channels and recover-close have their own limits (wallet-limits.js; they shared the channel-open's 3
 *       an hour per address); the tunnel to LND opens on the wallet's first bytes and, once its handshake has passed,
 *       the first chain data goes out unasked (ws-tunnel.js + the bridge's pushBundle)
 *       WALLET_CHECK_IP_REQUESTS 120 · WALLET_CHECK_IP_WINDOW_MS 600_000 · MY_CHANNELS_KEY_REQUESTS 60 ·
 *       RECOVER_CLOSE_KEY_REQUESTS 10 · WALLET_CHECK_KEY_WINDOW_MS 3_600_000
 *     0.97.0 LIJOX's Tatara, slice 1 (tatara.js): TATARA_* settings bounds-checked (off unless TATARA_ENABLED=true);
 *       the registry record's tatara block (lijox-register:v3, lij-worker 0.11.0's twin); GET /tatara/info
 *     0.98.0 Tatara slices 2–3: the waiting list (tatara-list.js) and its signed routes — seat (node key), check-in,
 *       leave, pause, resume, open, announce, report (the seat key); signed notices; the start's wake ({t:"tatara"})
 *     0.99.0 Tatara slice 4: the pool's private relay at /tatara/relay (tatara-relay.js) — a room per attempt, the
 *       posting token, kind 4 for the pool's key only, memory only; one upgrade listener per path (nwc.js leaves others alone)
 *     0.100.0 Tatara slice 5 (tatara-forward.js): forwarding other providers' wallets' payouts (to declared relays only)
 *       and coin checks; the backup sender (the funding and the exits, sent after 3 minutes if no member has)
 *     0.101.0 Tatara 5a — doors 1 and 2 (tatara-ring.js, tatara-ringstore.js): the week's ring of Mix-on wallets, ring-
 *       signed seats (the tagged LSAG verifier — independently reviewed), the wake to a seat's own push address, the
 *       relay at a random other provider, seat traffic through another provider; the arrangement read from the registry
 *     0.102.0 Tatara (the phone's side): the "create" notice names the other opened seats' keys, so the creating phone seals
 *       the pool's key to each inside its announcement — the provider passes it on and never holds the pool's key
 *     0.103.0 Tatara channel pools (Phase 1b, step 12): TATARA_CHANNEL_POOLS with TATARA_CHANNEL_SIZES and LND's room for a
 *       retry's channels read from TATARA_LND_CONF; seats on the channel route; the pending channels of channel pools
 *       watched and abandoned when their pool can never fund (tatara-channels.js; the key gains AbandonChannel)
 *     0.103.1 the lnd.conf room reader moved into tatara.js (0.103.0's copy here named an undefined `fs` — every read failed)
 *     0.103.2 channel-pool sizes checked against LND's own limits (minchansize/maxchansize from TATARA_LND_CONF, LND's
 *       defaults when absent) instead of MIN/MAX_CHANNEL_SATS, which govern nothing live; a console Settings row for them
 *     0.104.0 the JIT guard (jit-guard.js): every JIT open remembered with its payment's outcome; a funded-but-failed open
 *       counted on a rolling 24 h — 1 red on Guardrails, 2 armed, 3 = JIT refused on every rail until released from the
 *       Console (JIT_GUARD_ARM_AT / JIT_GUARD_HALT_AT); PL chain fees for closes and sweeps from the transactions
 *       themselves (pl.js), a close counted when this node funded the channel, "fee unknown" never guessed
 *     0.105.0 pools per route, each with its own sizes (DP's item 20): the channel sizes no longer need to be among the
 *       on-chain sizes (it also added TATARA_CLOSE_SIZES, a "close" route and a v4 record — all gone in 0.105.1)
 *     0.105.1 the Console's page script parses again (0.104.0's "Release the guard" confirm text broke it — the code
 *       field never answered); the close pools gone (DP: a channel's coin after its close sits in the on-chain pools);
 *       the record signs v3 (lij-worker 0.12.1)
 *     0.105.2 the security review's two adapter fixes: readBody caps a request body (256 KB; the pool backup 2 MB) —
 *       it buffered without limit; getClientIp takes x-forwarded-for only when TRUST_FORWARDED_FOR=true (its last hop),
 *       otherwise cf-connecting-ip or the socket — it took the header verbatim, so a client named its own "IP"
 *     reservation_validity_hours    default 24     (LSPS2_RESERVATION_HOURS)
 *     htlc_safety_blocks            default 10     (LSPS2_HTLC_SAFETY_BLOCKS)
 *     reconnect_poll_secs           default 5      (LSPS2_RECONNECT_POLL_SECS)
 *     openchannel_timeout_ms        default 25000  (LSPS2_OPENCHANNEL_TIMEOUT_MS)
 *   recover-close (0.70.0): POST /lsps/registry/recover-close — a wallet back with
 *     only its 12 words proves the node key (signmessage over a single-use
 *     registry nonce) and this LSP force-closes every channel it holds with it;
 *     refuses while an HTLC is in flight. The LSP's commitment pays the wallet's
 *     side to its pinned m/84 address, no delay. Uses LEASE_LNCLI for the close.
 *   open_fee_ppm / open_fee_min_msat (0.69.0): THE channel-opening fee — one
 *     law on every rail: max(floor, ppm × payment) × per-wallet × scarcity;
 *     defaults 100 sats / 100 ppm  (CHANNEL_OPEN_FEE_MIN_SATS, CHANNEL_OPEN_FEE_PPM;
 *     LSPS2_VAR_FEE_PPM / LSPS2_VAR_MIN_FEE_MSAT deprecated, LSPS2_CHANNEL_OPEN_FEE_SATS ignored)
 *   lnurlp.address_host (0.68.0): the neutral host static addresses are written
 *     under (name@lightninginajar.xyz); this LSP claims names there with its
 *     node key; empty = this LSP's own host  (LNURLP_ADDRESS_HOST)
 *   chan_policy (0.66.0): the fee policy of every channel opened to a wallet,
 *     set in the open and kept hourly on private wallet channels
 *     base_fee_msat                 default 0      (LIJ_CHAN_BASE_FEE_MSAT)
 *     fee_ppm                       default 1000   (LIJ_CHAN_FEE_PPM)
 *     enforce                       default true   (LIJ_CHAN_POLICY_ENFORCE)
 *     sendtoroute_timeout_ms        default 25000  (LSPS2_SENDTOROUTE_TIMEOUT_MS)
 *
 * v0.17 (LSPS2 JIT Phase D.1 — htlc-interceptor observability):
 *   - NEW: Subscribes to LND's Router HtlcInterceptor bidirectional stream
 *     on startup. Receives every HTLC LND wants to forward through LiJ-Node.
 *     Default action: RESUME unconditionally (no behavior change for any
 *     payment). If outgoing_requested_chan_id matches a pending_jit_buy
 *     SCID, logs [LSPS2] JIT match: scid=... payment_hash=... amount=...
 *     and still RESUMES. Phase D.2 (next session) will replace RESUME-on-
 *     match with the actual channel-open + HTLC forward logic.
 *   - SAFETY: match-and-respond is synchronous, no I/O in the HTLC response
 *     path. On any throw in match logic, defaults to RESUME. Stream
 *     auto-reconnects with backoff. Graceful shutdown closes the stream
 *     cleanly before exit. Default-RESUME on malformed handler output.
 *   - NEW: CONFIG.lsps2.interceptor_enabled (defaults true). Override with
 *     LSPS2_INTERCEPTOR_ENABLED=false to disable subsystem entirely.
 *   - NEW: /health response includes interceptor block: { enabled,
 *     connected, htlcs_seen, jit_matches, reconnects, errors, last_error }.
 *     Use to verify the subsystem is healthy without traffic.
 *   - NEW: makeRouterClient + subscribeHtlcInterceptor in lnd-grpc.js v0.3.
 *     Mirrors the existing makeChainNotifierClient pattern. Adds a
 *     bidirectional-stream wrapper (subscribeHtlcInterceptor) since the
 *     interceptor RPC needs client→server response messages, unlike the
 *     existing server-streaming wrappers (BlockEpoch, Conf, Spend).
 *   - NEW: router.proto file (sibling of lightning.proto). Minimal subset
 *     containing only the HtlcInterceptor RPC and its message types.
 *
 * v0.16 (LSPS2 JIT Phase A — get_info + buy endpoints):
 *   - NEW: GET /lsps2/get_info returns the LSP's LSPS2 service terms in
 *     both machine-readable (protocol-spec fields: min/max_payment_size_msat,
 *     base_fee_msat, fee_ppm, promise_validity_secs, client_trusts_lsp)
 *     and human-readable (display strings: human_summary, fee_pct_display,
 *     channel_open_fee_display) form.
 *   - NEW: POST /lsps2/buy issues a JIT channel promise. Body:
 *       { version, payment_size_msat, token? }
 *     Response:
 *       { jit_channel_scid, lsp_pubkey, fee_msat, promise_expires_at,
 *         human_summary }
 *     Promise stored in in-memory pendingJitBuys Map keyed by jit_channel_scid.
 *     Promise expires after CONFIG.lsps2.promise_validity_secs (600s default).
 *     Map is lost on adapter restart — wallets must retry on stale promise.
 *   - NEW: CONFIG.lsps2 block with channel-open fee, per-forward fee
 *     components, pricing inputs (capital_apr_bps, expected_lifetime_days,
 *     force_close_probability_bps, adversarial_reserve_bps), and
 *     forward-compatibility for the SuperScalar channel-factory model via
 *     channel_model field ("direct" today, "superscalar_leaf" future).
 *   - NEW: Env var overrides for tunable pricing fields: LSPS2_CHANNEL_OPEN_FEE_SATS,
 *     LSPS2_FEE_PPM, LSPS2_BASE_FEE_MSAT, LSPS2_MIN_PAYMENT_SIZE_MSAT,
 *     LSPS2_MAX_PAYMENT_SIZE_MSAT, LSPS2_PROMISE_VALIDITY_SECS.
 *   - NOT YET: actual JIT channel open is Phase D (htlc-interceptor +
 *     zero_conf channel_open). For now /lsps2/buy issues the promise only;
 *     no channel is opened until a real HTLC arrives with the matching SCID.
 *   - REMOVED: /lsps2/jit 501 stub (replaced by real endpoints).
 *   - SECURITY: both endpoints require adapter secret (same as other routes
 *     except /health). LSPS2 protocol-level "permissionless discovery" is
 *     served by the macaroon being public in the LIJOX registry.
 *
 * v0.15 (correct Cloudflare URLs + route_macaroon self-heal):
 *   - FIX: registerWithRegistry() now sends endpoint, route_endpoint,
 *     wss_url, AND route_macaroon on every restart, all derived from
 *     CONFIG.public (the Cloudflare-fronted URLs) and CONFIG.adapter
 *     (the shared LSP secret).
 *   - Pre-v0.15, registration only sent `endpoint` derived from
 *     NODE_HOST, but NODE_HOST is the Lightning P2P address — its
 *     Cloudflare tunnel is a raw TCP tunnel to port 9735, not an HTTP
 *     or WSS host. Browser wallets served from the wallet web origin
 *     couldn't fetch any HTTP URL the adapter advertised (mixed-content
 *     block), and the WSS URL was pointing at the wrong tunnel.
 *   - Pre-v0.15, route_macaroon was never sent at all, so it stayed null
 *     in the worker registry. Wallets reading registry got null and
 *     either sent no auth header or a stale cached value — either way,
 *     /v1/route/build returned 401 Unauthorized after any registry reset.
 *   - NEW: CONFIG.public.{https_url, wss_url} with lij-tunnel defaults.
 *     Override via PUBLIC_HTTPS_URL / PUBLIC_WSS_URL env vars.
 *   - /info endpoint's ws_proxy_url now uses CONFIG.public.wss_url.
 *   - SECURITY MODEL: route_macaroon is the shared LSP secret. Same value
 *     across all wallet users by design — it's a capability token for
 *     the public LSP, not a per-wallet credential. Exposing via /lsps is
 *     the wallet discovery mechanism. Rotate ADAPTER_SECRET if compromised.
 *   - After this patch, every adapter restart re-asserts all four fields
 *     to the worker registry — full self-heal, no more curl band-aids.
 *
 * v0.14 (cltv_expiry_delta fix for LSP→destination hop):
 *   - FIX: /v1/route/build now adjusts route.total_time_lock to include
 *     the LSP's own outgoing cltv_expiry_delta on the LSP→destination
 *     channel. LND's QueryRoutes treats the adapter as the source and
 *     returns routes where total_time_lock equals hops[0].expiry; LDK
 *     parses this as cltv_expiry_delta=0 for the LSP→destination hop;
 *     the LSP then rejects the HTLC with incorrect_cltv_expiry(0x100d)
 *     because its actual channel_update policy requires a positive delta.
 *     Observed against the LSP↔Umbrel channel (be3478e6,
 *     time_lock_delta=80).
 *   - Idempotent: only adjusts when total_time_lock < hops[0].expiry +
 *     policy.cltv_expiry_delta, so multi-hop routes where LND already
 *     accounts for the delta chain are left untouched.
 *   - Reuses the existing lookupChannelPolicy() introduced in v0.12.
 *
 * v0.13 (ignored_pairs retry exclusions):
 *   - NEW: POST /v1/route/build accepts ignored_pairs in the body for
 *     wallet retry-with-exclusion. Pairs are hex pubkeys client-side,
 *     converted to base64 before being passed to LND's QueryRoutes.
 *
 * v0.12 (LSP self-hop policy enrichment):
 *   - NEW: /v1/route/build response includes lsp_first_hop_policy with
 *     the LSP's actual outgoing-channel policy for the first downstream
 *     hop, so the wallet's self-hop prepend has correct fee+cltv data
 *     instead of relying on counterparty.forwarding_info (wrong direction).
 *   - NEW: lookupChannelPolicy() queries LND /v1/graph/edge/{chan_id}.
 *   - NEW: LOCAL_PUBKEY cached at startup from /v1/getinfo.
 *
 * v0.11 (Phase 10b route-hint support + peer keepalive):
 *   - NEW: POST /v1/route/build endpoint accepting full QueryRoutes body
 *     including route_hints. Lets wallets pay destinations behind
 *     unannounced channels (WoS, Strike, custodial wallets, LSPs, etc.)
 *     by passing invoice route_hints through to LND's pathfinder.
 *   - NEW: Critical-peer keepalive. Adapter maintains TCP connection to
 *     configured upstream peers (e.g. Umbrel) that UM890 depends on for
 *     outbound routing. Reconnects on inactivity. Runs every 60s plus
 *     before each /v1/route/build query.
 *   - Existing GET /v1/graph/routes/{pubkey}/{amount} preserved for
 *     backward compatibility — when upgrading to Cloudflare Pro (so SBFM
 *     bypass works), wallets can revert to GET endpoint and v0.11 can be
 *     downgraded to v0.9 cleanly.
 *   - New env var: CRITICAL_PEERS — comma-separated pubkey@host:port list.
 *     (v0.47: no default — operator-set.)
 *
 * v0.9 (CORS): added CORS preflight handling and Access-Control-Allow-*
 *   headers so browser-based LiJ wallets can call HTTP endpoints from
 *   the configured wallet origins without preflight block. Origins
 *   controlled by HTTP_ALLOWED_ORIGINS env var (falls back to
 *   WS_ALLOWED_ORIGINS).
 *
 * v0.8 (Phase 10b routing): added /v1/graph/routes/:pubkey/:amount endpoint.
 *   LiJ wallet calls this for multi-hop pathfinding when destination is not
 *   the direct LSP. Adapter proxies to LND's REST /v1/graph/routes using its
 *   own macaroon; client auth is the adapter secret, passed either as
 *   x-adapter-secret OR grpc-metadata-macaroon header (the latter is what
 *   Phase 10b's wallet code already sends as `route_macaroon_hex`).
 *
 * Turns any LND node into a LIJOX-compatible Lightning Service Provider.
 *
 * Cross-platform: runs anywhere LND runs (Umbrel, RaspiBlitz, VPS, bare metal).
 * Two dependencies: dotenv + ws (WebSocket). Uses Node.js built-in https/net.
 *
 * What this does:
 *   Port 7000 — HTTP API (channel open requests from LIJOX Worker)
 *   Port 7001 — WebSocket proxy (LiJ browser nodes connect as Lightning peers)
 *   Cooperative chain-data bridge — LiJ wallets subscribe to chain notifications
 *     via custom Lightning messages, the bridge responds via LND's
 *     /v1/custommessage endpoints. LSP-side handler for the LiJ chain protocol.
 *
 * Security:
 *   - Rate limiting on channel requests (per IP)
 *   - WebSocket origin validation (configured origins only)
 *   - Channel size caps (min/max enforced)
 *   - Adapter secret required for all channel operations
 *
 * Setup:
 *   1. npm install dotenv ws
 *   2. Create .env file (see below)
 *   3. node lij-adapter.js
 *
 * .env file:
 *   LND_ENDPOINT=https://localhost:8080
 *   LND_GRPC_ENDPOINT=localhost:10009                    (v0.6: gRPC for streaming RPCs)
 *   LND_TLS_CERT_PATH=/home/USER/.lnd/tls.cert           (v0.6: gRPC TLS cert path)
 *   LND_PEER_HOST=localhost
 *   LND_PEER_PORT=9735
 *   LIJ_ADAPTER_MACAROON_HEX=your_baked_macaroon_hex
 *   ADAPTER_PORT=7000
 *   WS_PROXY_PORT=7001
 *   ADAPTER_SECRET=pick_a_random_string
 *   LIJOX_REGISTRY=            (optional — leave unset to run registry-free)
 *   LIJOX_REGISTRIES=          (0.118.0: every registry to enroll at, comma-separated — the first is read; overrides LIJOX_REGISTRY)
 *   NODE_PUBKEY=your_lnd_node_pubkey
 *   NODE_HOST=your_public_ip:9735
 *   NODE_NAME=Your Node Name
 *   FEE_PPM=1000
 *   CHANNEL_SIZE_SATS=500000
 *   PUSH_SATS=250000
 *   MIN_CHANNEL_SATS=100000
 *   MAX_CHANNEL_SATS=2000000
 *   RATE_LIMIT_REQUESTS=3
 *   RATE_LIMIT_WINDOW_MS=3600000
 *   WS_ALLOWED_ORIGINS=https://wallet.example.com   (REQUIRED)
 *   CHAIN_BRIDGE_ENABLED=true   (v0.5: set false to disable bridge subsystem only)
 *   PUBLIC_HTTPS_URL=https://lsp.example.com   (REQUIRED: public HTTPS front of the adapter HTTP API)
 *   PUBLIC_WSS_URL=wss://ws.example.com         (REQUIRED: public WSS front of the browser peer proxy)
 *   LIJOX_FILTER_URL=https://filters.example.com (0.87.0, optional: this box's block-filter server, offered to wallets in the LIJOX record)
 *   PUBLIC_REACH=cloudflare|direct|tor          (0.108.0, optional: what sits between the wallet and this box on the three
 *                                                public addresses above — `cloudflare` when a Cloudflare tunnel ends TLS
 *                                                (the default), `direct` when TLS ends on this machine (a blind relay such
 *                                                as ops/relay, or a port forward); signed into the LIJOX record as route 1)
 *   ROUTE_2_REACH / ROUTE_2_HTTPS_URL / ROUTE_2_WSS_URL / ROUTE_2_FILTER_URL (0.108.0, optional: a second door into the
 *                                                same box — e.g. the Cloudflare names beside direct ones; ROUTE_3_* a third)
 *
 * v0.5 changes (from v0.4):
 *   - New cooperative chain-data bridge subsystem
 *   - Required macaroon scopes expanded: peers:read, peers:write, onchain:read,
 *     onchain:write (in addition to v0.4's info:read, offchain:read+write)
 *   - /health response now reports chain_bridge status
 *
 * v0.6 changes (from v0.5):
 *   - Pivoted chain bridge to native gRPC for streaming subscriptions.
 *     LND's REST gateway in this build hangs on server-streaming endpoints
 *     (HTTP_status=000 on /v1/custommessage/subscribe and /v1/peers/subscribe).
 *   - Added @grpc/grpc-js + @grpc/proto-loader as dependencies.
 *   - SubscribeCustomMessages and SendCustomMessage now go through gRPC.
 *   - Non-streaming endpoints (/v1/getinfo, /v2/wallet/estimatefee) stay on REST.
 *   - New env vars: LND_GRPC_ENDPOINT, LND_TLS_CERT_PATH.
 *
 * v0.7 changes (from v0.6) — Step 3 chainnotifier integration:
 *   - Added ChainNotifier gRPC client. Bridge subscribes to:
 *       RegisterBlockEpochNtfn   (single shared stream, fans out to all peers)
 *       RegisterConfirmationsNtfn (per-watch-tx, peer-multiplexed)
 *       RegisterSpendNtfn        (per-watch-output, peer-multiplexed)
 *   - Added WalletKit gRPC client. Bridge calls PublishTransaction to fulfill
 *     wallet BroadcastTx requests, classified as Relayed/Rejected/Unavailable.
 *   - Bridge produces five outbound message types (was one in v0.6):
 *       ChainDataBundle, BlockHeightUpdate, FundingTxConfirmed,
 *       ChannelStateUpdate, BroadcastAck.
 *   - /health now includes stream counts under chain_bridge.streams.
 */

'use strict';

require('dotenv').config();

const https  = require('https');
const http   = require('http');
const net    = require('net');
const url    = require('url');
const os     = require('os');
const crypto = require('crypto');  // v0.16: for jit_channel_scid generation
const { WebSocketServer } = require('ws');
const WsClient = require('ws');   // 0.163.0: the client, for the check of another provider's Lightning address (uptime-watch.js)
const uptimeWatchLib = require('./uptime-watch');   // 0.163.0: providers check each other

// v0.5: cooperative chain bridge subsystem
// v0.6: gRPC client for streaming + custom message send
// v0.7: ChainNotifier + WalletKit clients added for Step 3 chainnotifier
const { startBridge } = require('./cooperative-chain-bridge');
const { windowLimiter } = require('./wallet-limits');   // 0.96.0 (S58, proposal 1): the wallet checks' own limits
const lnurlFetch = require('./lnurl-fetch');
const { createOnchainPayRail } = require('./onchain-pay');
const { createWholeRail } = require('./whole');   // 0.157.0: a code that takes no shards — this provider pays it whole
const { createMergeRail } = require('./merge');   // 0.159.0: several channels with this provider, made into one
const { readStateKit } = require('./state-kit-status');   // 0.123.0 (S66, the box recovery v0.1): the state kit's receipts for the Backups pane   // 0.120.0 (S66, DP "Go on Phase 1"): LIGHTNING PAYS ON-CHAIN — the provider's half (docs/design/onchain-pay/lightning-paying-onchain-v0.6.md in the wallet repo)
const { createCoreRpc } = require('./core-rpc');             // 0.120.0: the float wallet's door — Bitcoin Core, a whitelisted RPC user, twelve commands   // 0.119.3 (S66, item 2): the provider fetches a payee's pay terms or invoice for a phone the payee's server refused
const { tunnel: wsTunnel, findPeerOn } = require('./ws-tunnel');   // 0.96.0 (S58, proposals 2 and 3): the wallet's tunnel to LND
const { createTatara, readLndRoom } = require('./tatara');
const { createJitGuard } = require('./jit-guard');
const { createJitFunding } = require('./jit-funding');   // 0.124.0 (S67): WALLET TRUSTS LSP — the held open (the funding published only once the wallet has claimed)   // 0.104.0 (S59): the JIT guard — funded-but-failed opens counted, JIT halted at three   // 0.97.0 (S58): LIJOX's Tatara — the provider's part of the Mix; see tatara.js
const { createKitHolder } = require('./kits.js');
const { createNwc } = require('./nwc.js');   // 0.86.0 (S50, DP GO — NWC): the provider's half — registration, the relay at /nwc, the wake; see nwc.js
const { createNwcInstant } = require('./nwc-instant.js');   // 0.155.0: NWC — the provider answers a zap at once (the keys in memory only); see nwc-instant.js. Required AFTER nwc.js, never by it.
const { incomingBroadcastDelta } = require('./lnd-margins');   // 0.133.4: how many blocks below an incoming HTLC's expiry the running LND goes on-chain (16 from LND 0.21; 10 before)
const { createSentWatch } = require('./sent-watch');   // 0.133.0 (S70): a wallet's sent payment settled or failed here while that wallet is offline — the wake and the Console's line; see sent-watch.js
const { createPushRail } = require('./push.js');   // 0.82.0 (S49, DP GO — PUSH KEY step B): lock / claim / deliver / void / status; see push.js // 0.79.0 (S48, DP GO — LIJOX BLACK START BS1): the kit holder — sealed escape kits, one per identity, newest-wins; see kits.js
const lijDelegate = require('./delegate.js'); // v0.23: DELEGATE PAYMENT — S25 side trip; the module's entire adapter footprint is this require + one router branch
// 0.78.0: the delegate rail's same-LSP hold reaches the adapter's own machinery through these hooks
// (set at load; every function is read at call time, so the clients they use may be made later).
lijDelegate.setHooks({
  ourPubkey: () => String(CONFIG.node.pubkey || '').toLowerCase(),
  isPeerConnected: (pk) => isPeerConnected(pk),
  walletChannel: (pk) => lnurlpClientChannel(pk),
  deliverToWallet: (a) => deliverToWallet(a),
  sendWakePush: (pk, ms) => sendWakePush(pk, ms),
  holdCapMs: (pk) => clientHoldCapMs(pk),
  promiseForScid: (scidHex) => pendingJitBuys.get(scidHex) || null,
  permanentCodes: () => LNURLP_PERMANENT_CODES,
  plRecord: (kind, fields) => plRecord(kind, fields),
  leaseTouch: (pk, src) => leaseTouch(pk, src),
  // 0.91.0 (S55): a chit paying this LSP's own Lightning-address invoice — the pay code's entry by hash, taken for
  // the chit (LND's invoice cancelled, the watcher stopped), and its end
  lnurlpOwnEntry: (hashHex) => lnurlpOwnEntry(hashHex),
  lnurlpTakeForChit: (hashHex, tag) => lnurlpTakeForChit(hashHex, tag),
  lnurlpChitDone: (hashHex, ok, why) => lnurlpChitDone(hashHex, ok, why),
});

// ── OPEN-INTENT v1 (v0.35.0, S30) — docs/openintent-v1.md ─────────────────
// Trustless Mode B: the CLIENT funds its own channel; this box only stores
// signed intents (idempotent by intent_id) and reports state derived from
// our own node's observation. Possession gate at POST: the claimed pubkey
// must be a connected peer right now; the BIP-340/lightning-message sig is
// recorded for audit, with signrpc verification as the marked hardening.
// States: RECEIVED → FUNDING_SEEN (pending open observed; funding txid
// known; sticky past expiry) → CONFIRMED; EXPIRED when expiry passes with
// nothing observed. NEGOTIATING reserved for acceptor-hook builds.
// ── v0.48 (D1): ONE state root. Every adapter state file lives under
// DATA_DIR (default: beside the code). Set LIJ_DATA_DIR to relocate —
// e.g. /var/lib/lijox-adapter — and the adapter creates it at boot.
const DATA_DIR = process.env.LIJ_DATA_DIR || __dirname;
// 0.125.0 (S68, Register amount sharing — the wallet repo's docs/register-mode-plan-v2.1.md): the agreed rate's arithmetic
// and the rate stamp (register-quote.js; its key is DATA_DIR/register-stamp.key)
const registerQuote = require('./register-quote');
const regQuote = registerQuote.createRegisterQuote({ dataDir: DATA_DIR, log: (m) => console.log(m) });
try { require('fs').mkdirSync(DATA_DIR, { recursive: true }); }
catch (e) { console.error('DATA_DIR is not writable: ' + DATA_DIR + ' — ' + e.message); process.exit(1); }
// 0.131.0 (S70 Mon 2026-11-16, DP 22:07 "Yes, put it in and be careful not to break any other code. Go."): ZAPS (NIP-57)
// on the address rail — zap.js. Off unless ZAPS_ENABLED=true; off, the address answer and the callback are exactly as
// before. On: allowsNostr + nostrPubkey on the plain answer, the zap request checked at the callback and tied into the
// invoice, the receipt sent once the invoice settles (zapSettled, at each place an address entry becomes 'settled').
//
// 0.132.0 (S70 Tue 2026-11-17, DP after the review: "It sounds serious if every user is exposed when the box switch is
// on. I saw this more to be a wallet-privacy choice. Fix this in one go"): ZAPS ARE THE WALLET'S CHOICE. 0.131.0 never
// ran on a box. ZAPS_ENABLED=true now means this provider OFFERS zaps; an address takes them only while the wallet
// that owns it has said yes — its own signed choice, POST /client/prefs { zaps: true|false } (the node key's proof
// over `prefs-zaps:1|0`), kept beside its holding choice in client-prefs.json. A wallet that never chose: nothing is
// advertised for its addresses and nothing is published, exactly as before 0.131.0. Also in zap.js: one receipt key
// per address, and a receipt dated when the sender's payment reached this provider, not when the wallet took it.
//
// 0.133.0 (S70 Thu 2026-11-19, DP "Go" 11-18 22:06 and, on the words, 11-19 06:37 — the wallet repo's
// docs/design/htlc/offline-sender-r1.md §4 A and C): A WALLET'S SENT PAYMENT, SETTLED OR FAILED HERE WHILE THAT WALLET
// IS OFFLINE. The settle or the fail waits on the channel until the wallet connects; a settled one makes LND close the
// channel on-chain 10 blocks below the HTLC's expiry if the wallet has not come back. sent-watch.js sorts each such
// HTLC (in flight / completed / returned / undecided — on any doubt nothing is sent) and wakes the wallet: at once,
// then about a day, six hours and one hour before the block (kinds sent_completed / sent_returned; the words are the
// wallet's). The Console gets a card and a Guardrails row for every HTLC within 100 blocks of the block at which a
// channel goes on-chain over it — report only. lnd-grpc.js: the interceptor wrapper now keeps which HTLCs it still
// holds unanswered and reports each answer it writes to LND. Nothing here settles, fails, closes or pays.
//
// 0.133.1 (S70 Thu 2026-11-19, found on the stand-in Console before any box ran 0.133.0): in the first minutes after
// a start the new card said "no HTLC within 100 blocks of its on-chain block" and a count of 0 — before LND had been
// read at all — and "first read 180 s from now" while the first read came with the 2-minute timer, up to a minute
// later. Now the card says only when the first read comes, and the first read is made as the 3-minute grace ends.
//
// 0.133.2 (S70 Thu 2026-11-19, DP 08:18 before any ride: "Make sure the pane stays its condensed size like all other
// panes until its header is clicked to expand … we had this problem in the past"): THE CONSOLE'S CARDS MEASURED IN A
// BROWSER (console-layout.check.mjs, new — no test had looked at the page in one). The new card itself was a tile of
// the right size; the measurement found that 0.133.0's Guardrails row, with a 44-letter label, widened that pane's
// label column from 158 px to 302 px and left every value 70 px (26 px on a phone). The label is now "HTLCs near a
// close"; the new card has ONE table (two shared its condensed height); how a row was sorted has its own column.
//
// 0.133.3 (S70 Thu 2026-11-19, DP 09:18 on his first look after the ride: "The pane only shows the one zombie, but
// channels still show the four including acinc-pending, so they don't match." — and 09:43, on the proposal, "Agreed
// with your position. Go"): THE CARD LISTS EVERY PENDING HTLC. It had listed only those within 100 blocks of their
// on-chain block (and the sent payments sorted for offline wallets), and said nothing of the rest, so it could not be
// reconciled with the Channels pane's count. Now every pending HTLC on every channel is a row (title: "Pending
// HTLCs"), nearest its block first; the 100 blocks only marks the warning — the amber of the blocks-left figure and
// the Guardrails row. Every incoming HTLC is therefore sorted at each read, not only those of offline wallets and
// the near ones. The wakes are untouched.
//
// 0.133.4 (S70 Thu 2026-11-19, DP 10:51 "Go for 0.133.4"): LND'S MARGIN, READ FROM ITS VERSION. The wake for a
// completed payment counted to "expiry − 10" — LND's DefaultIncomingBroadcastDelta as it was up to 0.20. Read in
// LND's source while checking the ACINQ clock for DP: from 0.21.0 it is 16 (0.19.3 and 0.20.1: 10; 0.21.0, 0.21.6,
// 0.21.8 and the boxes' own branch: 16; no lnd.conf setting). So on LND 0.21 the wake's deadline was 6 blocks too
// high: the time stated to the wallet user could be 10 to 30 minutes later than LND's own block, and the last wake
// left at that block. lnd-margins.js (new) gives the figure for the running LND — 16 from 0.21, 10 before, 16 when
// the version cannot be read, LND_INCOMING_BROADCAST_DELTA to override — read at every sweep (sent-watch.js) and
// with every Push Key sender's wake (push.js, which had the same fixed 10 since 0.113.0). The Console's on-chain
// block for an incoming HTLC follows; the Settings report shows the figure and where it came from.
function zapsWalletOn(name) {   // has the wallet that owns this address turned zaps on?
  try {
    const rec = lnurlpRegistry[String(name || '').toLowerCase()];
    if (!rec) return false;
    const p = clientPrefs[String(rec.client_pubkey || '').toLowerCase()];
    return !!(p && p.zaps === true);
  } catch (_) { return false; }
}
function zapsWalletsOn() { try { return Object.values(clientPrefs).filter((p) => p && p.zaps === true).length; } catch (_) { return null; } }
/// POST /client/prefs { client_pubkey, zaps: true|false } — the wallet's zap choice. Nothing is written before the node
/// key's proof over `prefs-zaps:1` / `prefs-zaps:0` holds. No "awake" stamp is made here (the heartbeat is that proof).
function clientPrefsZaps(body, res) {
  const zpk = String(body.client_pubkey || '').toLowerCase();
  if (!/^[0-9a-f]{66}$/.test(zpk)) return jsonResponse(res, { ok: false, error: 'bad request' }, 400);
  { const zpr = lnurlpAuthCheck(body, 'client-prefs', zpk, 'prefs-zaps:' + (body.zaps ? '1' : '0')); if (!zpr.ok) return jsonResponse(res, { ok: false, error: 'auth: ' + zpr.code }, zpr.status); }
  try { formCounts.web(zpk, 'lijox.prefs_set'); } catch (_) {}   // 0.137.0: this request has a form inside the connection
  const zr = prefsSet(zpk, { zaps: body.zaps });
  return jsonResponse(res, zr.body, zr.status);
}
/// 0.137.0: THE WALLET'S SETTINGS, ONE FUNCTION FOR BOTH FORMS — POST /client/prefs (after its proof check) and
/// `lijox.prefs_set` inside the Lightning connection (the caller is the connection's key). `pk` is a wallet key that
/// has been proven by one of the two; params is { zaps: true|false } or { hold_ms: 0…86,400,000 }. → { status, body }:
/// what the web route has always answered.
function prefsSet(pk, params) {
  if (params && typeof params.zaps === 'boolean' && params.hold_ms === undefined) {
    if (params.zaps && !zaps.on) return { status: 409, body: { ok: false, error: 'not_offered', zaps: !!(clientPrefs[pk] && clientPrefs[pk].zaps === true), zaps_offered: false } };
    clientPrefs[pk] = Object.assign(clientPrefs[pk] || {}, { zaps: params.zaps, zaps_updated: Date.now() });
    clientPrefsPersist();
    console.log(`[prefs] ${pk.slice(0, 16)}… zaps=${params.zaps ? 'on' : 'off'}`);
    return { status: 200, body: { ok: true, zaps: params.zaps, zaps_offered: zaps.on } };
  }
  if (!params || typeof params.hold_ms !== 'number' || !(params.hold_ms >= 0) || params.hold_ms > 86400000) return { status: 400, body: { ok: false, error: 'bad request' } };
  clientPrefs[pk] = Object.assign(clientPrefs[pk] || {}, { hold_ms: Math.round(params.hold_ms), updated: Date.now() });
  clientPrefsPersist();
  const eff = clientHoldCapMs(pk);
  touchWalletActive(pk);  /* v0.54.4 (d): prefs = awake proof */
  console.log(`[prefs] ${pk.slice(0, 16)}… hold_ms=${params.hold_ms} effective=${eff} (lsp cap ${OFFLINE_HOLD_CAP_MS})`);
  return { status: 200, body: { ok: true, hold_ms_effective: OFFLINE_HOLD_ENABLED ? eff : 0, lsp_cap_ms: OFFLINE_HOLD_CAP_MS, hold_enabled: OFFLINE_HOLD_ENABLED,   // 0.80.0: the truth, not the ceiling — a provider that does not hold answers 0 and says why
    zaps: !!(clientPrefs[pk] && clientPrefs[pk].zaps === true), zaps_offered: zaps.on } };   // 0.132.0: the wallet's zap choice as this provider holds it, and whether zaps are offered — the wallet's switch shows this, not a note of its own
}
const zaps = require('./zap').createZaps({
  enabled: String(process.env.ZAPS_ENABLED || 'false').trim().toLowerCase() === 'true',
  dataDir: DATA_DIR, relays: process.env.ZAP_RELAYS,
  requestRelays: String(process.env.ZAP_REQUEST_RELAYS || 'false').trim().toLowerCase() === 'true',
  allowed: (name) => zapsWalletOn(name), countOn: () => zapsWalletsOn(),   // 0.132.0: the wallet's choice
  log: (m) => console.log(m), persist: () => lnurlpPersist(),
});
// 0.134.0 (S71, DP 2026-11-19 "Go on all subscription work"): LIJOX SUBSCRIPTIONS — the provider's part (subs.js): the
// reminder times a wallet hands its own provider, a seller's invoices and requests (the sidecar on this box holds no
// key of any seller), and one-use addresses under a host THIS provider sets. A name with "--" in it is reserved.
const subsLib = require('./subs');
const subs = subsLib.createSubs(process.env, { file: require('path').join(DATA_DIR, 'subs-wake.json'), log: (m) => console.warn(m) });
// 0.135.0 (S71, DP 2026-11-19 22:08 "1, 2, & 3 are go"): the confirmations this provider's LND asks for before a channel a
// WALLET funds can be used — stated on the registry record (the chan_confs block, lijox-register:v6) from CHAN_CONFS,
// else LND's settings file, else LND's own rule. LND does not give the number out over its API; the wallet checks the
// statement at every channel it funds against what LND really asked for.
const chanConfsLib = require('./chanconfs');
const chanConfs = chanConfsLib.chanConfs(process.env);
function subsOneUseNamesOf(pubkey) {
  const pk = String(pubkey).toLowerCase(); let n = 0;
  for (const [nm, r] of Object.entries(lnurlpRegistry)) { if (subsLib.isOneUseName(nm) && !r.used && String(r.client_pubkey).toLowerCase() === pk) n += 1; }
  return n;
}
// The next index of a wallet's ADDRESS-pool hashes across every name it holds here (its standing address and its
// one-use names share one numbering in the wallet; the selling hashes have their own).
function subsWalletNextIndex(pubkey) {
  const pk = String(pubkey).toLowerCase(); let max = 0;
  for (const [nm, r] of Object.entries(lnurlpRegistry)) { if (!subsLib.isSellingName(nm) && String(r.client_pubkey).toLowerCase() === pk) max = Math.max(max, lnurlpNextIndex(r)); }
  return max;
}
// A one-use name is used up by its first settled payment: it answers nobody after that (its record stays for the
// wallet's own reads until the sweep drops it).
function subsOneUseSettled(name, entry) {
  try {
    if (!subsLib.isOneUseName(name)) return;
    const rec = lnurlpRegistry[name]; if (!rec || rec.used) return;
    rec.used = true; rec.used_at = Date.now();
    for (const e of (rec.entries || [])) { if (e !== entry && e.status === 'free') { e.status = 'expired'; } }
    lnurlpPersist();
    console.log(`[SUBS] one-use address ${name}: paid — it takes no further payment`);
  } catch (e) { console.error(`[SUBS] one-use settle: ${e.message}`); }
}
function subsOneUseSweep() {
  let dropped = 0;
  for (const [name, rec] of Object.entries(lnurlpRegistry)) {
    if (!subsLib.isOneUseName(name)) continue;
    if (Date.now() - Number(rec.created || 0) < subsLib.ONE_USE_LIFE_S * 1000) continue;
    if ((rec.entries || []).some((e) => e.status === 'reserved' || e.status === 'accepted' || e.status === 'settle_pending')) continue;
    delete lnurlpRegistry[name]; dropped += 1;
  }
  if (dropped) { lnurlpPersist(); console.log(`[SUBS] one-use addresses: ${dropped} past their life dropped`); }
}
setInterval(() => { try { subsOneUseSweep(); } catch (e) { console.error(`[SUBS] one-use sweep failed: ${e.message}`); } }, 3600000).unref();
// The reminder sweep: each wallet with a time that has come gets the wake push {"t":"due"} — sendWakePush itself
// leaves out a wallet that is live right now, and prunes a dead subscription.
function subsWakeSweep() {
  let due = [];
  try { due = subs.wake.due(Math.floor(Date.now() / 1000)); } catch (e) { console.error(`[SUBS] reminder sweep failed: ${e.message}`); }
  for (const pk of due) {
    console.log(`[SUBS] a reminder time has come for ${pk.slice(0, 16)}… — waking`);
    sendWakePush(pk, 0, 'due', null, 86400).catch((e) => console.error(`[SUBS] reminder wake failed: ${e.message}`));
  }
}
setTimeout(subsWakeSweep, 5000).unref();   // a time that came while this box was down (within a day) is sent soon after the start
setInterval(subsWakeSweep, 30000).unref();
// The sidecar's ask at the local door: an invoice on the seller's next selling hash, carrying the subscription's
// description (the paying wallet reads the tag from it; the seller's phone reads it back from GET /lnurl/note before
// it takes the payment). From here the payment takes the Lightning-address path unchanged: held, the wallet woken,
// delivered, settled when the wallet takes it, given back when it refuses or the hold ends.
async function subsMint(q) {
  const name = subsLib.sellingNameFor(q.client);
  const rec = lnurlpRegistry[name];
  if (!rec || String(rec.client_pubkey).toLowerCase() !== q.client) return { code: 404, body: { status: 'ERROR', code: 'NOT_TAKING_PAYMENTS', reason: 'this seller has registered no selling hashes here' } };
  const amt = q.amountMsat;
  const chan = await lnurlpClientChannel(rec.client_pubkey);
  if (amt < BigInt(lnurlpMinMsat(chan, rec.client_pubkey)) || amt > BigInt(CONFIG.lsps2.variable_ceiling_msat)) return { code: 400, body: { status: 'ERROR', code: 'AMOUNT', reason: 'amount out of range' } };
  { let _rcv = null; try { _rcv = await walletReceivable(rec.client_pubkey, amt); } catch (_) { _rcv = null; }
    const _rw = receiveWords.refusal(_rcv, { halted: jitGuard.halted(), blocked: jitGuard.walletBlocked(rec.client_pubkey) });
    if (_rw) { console.log(`[SUBS] ${name}: ${amt} msat refused before minting — ${_rw}`); return { code: 400, body: { status: 'ERROR', code: 'NOT_TAKING_PAYMENTS', reason: _rw } }; } }
  const nowS0 = lnurlpNowS();
  let entry = null;
  for (const e of (rec.entries || [])) {
    if (e.status !== 'free') continue;
    if (Number(e.expires || 0) <= nowS0) { e.status = 'expired'; continue; }
    if (!/^[0-9a-f]{128}$/.test(String(e.sig || ''))) continue;   // a selling hash without the seller's signature is never used: no paying wallet would accept it
    entry = e; break;
  }
  if (!entry) { lnurlpPersist(); return { code: 503, body: { status: 'ERROR', code: 'NOT_TAKING_PAYMENTS', reason: 'the seller has no selling hash left — its wallet registers more at its next open' } }; }
  entry.status = 'reserved'; entry.amount_msat = amt.toString(); entry.reserved_at = Date.now();
  entry.subs = { description: q.description };
  if (q.noFee) entry.subs.no_fee = true;   // the seller pays the monthly Seller service: no share of this payment is kept
  delete entry.register; delete entry.pr; delete entry.zap; delete entry.note; delete entry.note_ts;
  lnurlpPersist();
  let hodl;
  try {
    const pubHints = await lnurlpBuildPublicHints(amt);
    const mintBody = { hash: Buffer.from(entry.hash, 'hex').toString('base64'), value_msat: amt.toString(), memo: q.description, expiry: String(q.expiryS), cltv_expiry: '144', private: true };
    if (pubHints.length) mintBody.route_hints = pubHints;
    try { hodl = await lndPost('/v2/invoices/hodl', mintBody); }
    catch (e1) {
      if (!pubHints.length) throw e1;
      try { const b2 = Object.assign({}, mintBody); delete b2.private; hodl = await lndPost('/v2/invoices/hodl', b2); }
      catch (e2) { const b3 = Object.assign({}, mintBody); delete b3.route_hints; hodl = await lndPost('/v2/invoices/hodl', b3); }
    }
  } catch (e) {
    entry.status = 'burned'; entry.burn_reason = 'hodl mint failed: ' + e.message; lnurlpPersist();
    return { code: 500, body: { status: 'ERROR', code: 'NOT_TAKING_PAYMENTS', reason: 'could not mint invoice' } };
  }
  lnurlpWatch(name, entry);
  console.log(`[SUBS] ${name}: minted a subscription invoice ${amt} msat, ${q.expiryS} s, hash=${entry.hash.slice(0, 16)}…`);
  return { code: 200, body: { status: 'OK', pr: hodl.payment_request, payment_hash: entry.hash, hash_sig: entry.sig, hold_s: Math.floor(lnurlpHoldMs(rec.client_pubkey) / 1000), free_left: lnurlpLiveFree(rec).filter((e) => e.sig).length } };
}
// What became of invoices the sidecar asked for (by payment hash). A seller's: its entry under the selling name. This
// node's own: LND's invoice — answered only when its memo is a subscription's, so this door reads no other invoice.
const subsPublicLimit = require('./wallet-limits').windowLimiter(parseInt(process.env.SUBS_PUBLIC_REQUESTS_PER_MIN || '120', 10) || 120, 60000);
setInterval(() => { try { subsPublicLimit.sweep(); } catch (_) {} }, 600000).unref();
async function subsStates(hashes) {
  const out = {};
  for (const raw of (Array.isArray(hashes) ? hashes.slice(0, 200) : [])) {
    const h = String(raw || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(h)) continue;
    const f = lnurlpEntryByHash(h);
    if (f) {
      if (!subsLib.isSellingName(f.name) || !f.entry.subs) continue;
      out[h] = { status: f.entry.status, invoice_msat: f.entry.amount_msat || null, delivered_msat: f.entry.delivered_msat || null, fee_kept_msat: f.entry.fee_kept_msat || null,
        accepted_at: f.entry.accepted_at || null, settled_at: f.entry.settled_at || null };
      continue;
    }
    try {
      const inv = await lndGet('/v1/invoice/' + h);
      if (!inv || !subsLib.DESCRIPTION_RE.test(String(inv.memo || ''))) continue;
      const st = inv.state === 'SETTLED' ? 'settled' : inv.state === 'CANCELED' ? 'burned' : inv.state === 'ACCEPTED' ? 'accepted' : 'reserved';
      out[h] = { status: st, invoice_msat: String(inv.value_msat || ''), delivered_msat: st === 'settled' ? String(inv.amt_paid_msat || inv.value_msat || '') : null, fee_kept_msat: null,
        accepted_at: null, settled_at: st === 'settled' ? Number(inv.settle_date || 0) * 1000 : null };
    } catch (_) { /* not an invoice of this node, or LND did not answer: no state */ }
  }
  return out;
}
function zapSettled(name, entry) {   // 0.131.0: never throws into the settle path; zap.js sends once per entry
  try { if (entry && entry.zap) zaps.onSettled(name, entry).catch((e) => console.error(`[ZAP] ${name}: ${e.message}`)); } catch (_) {}
}
// v0.48 (P4): client IPs are NOT logged unless the operator opts in.
const LOG_CLIENT_IP = (process.env.LOG_CLIENT_IP || 'off') === 'on';
// v0.54 (O3): wallet-side channel reserve at JIT open, in SATS.
// 0/unset = LND default (~1%) — proto3 cannot express true zero.
// Recommended minimum when set: the BOLT2 dust floor, ~354 sats.
const JIT_REMOTE_RESERVE_SATS = Math.max(0, parseInt(process.env.JIT_REMOTE_RESERVE_SATS || '0', 10) || 0);
// v0.54.6 (DP): the env is a CAP, not a flat value — per channel:
//   reserve = max(354 dust floor, min(CAP, 1% of channel size)).
// At channel_min 100k sats, 1% >= 1000 so this equals flat CAP today; the
// formula matters for operators allowing smaller channels.
function jitRemoteReserveFor(channelSats) {
  if (JIT_REMOTE_RESERVE_SATS <= 0) return 0;
  const onePct = Math.floor((parseInt(channelSats, 10) || 0) / 100);
  return Math.max(354, Math.min(JIT_REMOTE_RESERVE_SATS, onePct || JIT_REMOTE_RESERVE_SATS));
}
// ── v0.56.0 (S36, O5 full balance availability — DP GREEN) ──────────────────
// The wallet-side reserve on NEW JIT channels drops to the honest floor —
// max(354 BOLT2 dust, JIT_PREFUND_SATS) — governed by TWO daily governors
// (DP ruling): a COUNT of floor-reserve opens and an AGGREGATE capacity in
// sats. Above EITHER, the reserve reverts to the full 1% ("as before") and
// the prefund is suspended for that open. The PREFUND (default 400 sats,
// DP's round-up) is ADVERTISED via get_info/buy; the wallet adds it to the
// invoice (payer funds the floor), the settle-forward delivers gross − fee,
// so the 400 lands ON the user's side and leaves WITH them at close — it is
// their money, priced into the open. Behavior-neutral for wallets that do
// not yet read prefund_msat (LiJ v544+ does).
const JIT_PREFUND_SATS = Math.max(0, parseInt(process.env.JIT_PREFUND_SATS || '400', 10) || 0);
const JIT_FLOOR_MAX_OPENS_PER_DAY = Math.max(0, parseInt(process.env.JIT_FLOOR_MAX_OPENS_PER_DAY || '25', 10) || 0);
const JIT_FLOOR_MAX_SATS_PER_DAY = Math.max(0, parseInt(process.env.JIT_FLOOR_MAX_SATS_PER_DAY || '2000000', 10) || 0);
const FLOORGOV_PATH = require('path').join(DATA_DIR, 'floorgov.json');
let floorGov = { day: '', count: 0, sats: 0 };
try { floorGov = Object.assign(floorGov, JSON.parse(require('fs').readFileSync(FLOORGOV_PATH, 'utf8'))); } catch (e) {}
function floorGovSave() {
  try { require('fs').writeFileSync(FLOORGOV_PATH, JSON.stringify(floorGov)); }
  catch (e) { console.error(`[O5] floorgov persist failed: ${e.message}`); }
}
function floorGovToday() {
  const day = new Date().toISOString().slice(0, 10);   // UTC day bucket
  if (floorGov.day !== day) { floorGov = { day, count: 0, sats: 0 }; floorGovSave(); }
  return floorGov;
}
// Governor check. channelSats=0 = the advisory (buy/get_info) form: count +
// headroom only, optimistic on size — the OPEN-time check is authoritative.
function floorModeAllowed(channelSats) {
  const g = floorGovToday();
  const okCount = (JIT_FLOOR_MAX_OPENS_PER_DAY <= 0) || (g.count < JIT_FLOOR_MAX_OPENS_PER_DAY);
  const okSats  = (JIT_FLOOR_MAX_SATS_PER_DAY  <= 0) || (g.sats + (parseInt(channelSats, 10) || 0) <= JIT_FLOOR_MAX_SATS_PER_DAY);
  return okCount && okSats;
}
function floorGovRecord(channelSats) {
  const g = floorGovToday();
  g.count += 1; g.sats += (parseInt(channelSats, 10) || 0);
  floorGovSave();
  console.log(`[O5] floor-reserve open recorded: #${g.count} today, ${g.sats} sats aggregate (limits ${JIT_FLOOR_MAX_OPENS_PER_DAY}/day, ${JIT_FLOOR_MAX_SATS_PER_DAY} sats/day)`);
}
// The v0.56.0 reserve resolver: floor mode = max(354 dust, prefund, legacy
// JIT_REMOTE_RESERVE_SATS if set — the box's 400 aligns); percent mode =
// the full 1% (dust-floored), exactly the pre-knob behavior DP named.
function jitReserveForOpen(channelSats) {
  const onePct = Math.floor((parseInt(channelSats, 10) || 0) / 100);
  if (floorModeAllowed(channelSats)) {
    floorGovRecord(channelSats);
    const r = Math.max(354, JIT_PREFUND_SATS, JIT_REMOTE_RESERVE_SATS || 0);
    console.log(`[O5] reserve mode=floor: ${r} sats on ${channelSats}-sat channel`);
    return r;
  }
  const r = Math.max(354, onePct);
  console.log(`[O5] governor tripped — reserve mode=percent: ${r} sats (1%) on ${channelSats}-sat channel; prefund suspended for this open`);
  return r;
}
const OPENINTENT_PATH = require('path').join(DATA_DIR, 'openintents.json');
let openIntents = {};
try { openIntents = JSON.parse(require('fs').readFileSync(OPENINTENT_PATH, 'utf8')); } catch (e) { openIntents = {}; }
function openIntentsSave() {
  try { require('fs').writeFileSync(OPENINTENT_PATH, JSON.stringify(openIntents)); }
  catch (e) { console.error('[OpenIntent] store save failed: ' + e.message); }
}
const _oiStateCache = new Map();
async function openIntentObserve(rec) {
  const now = Date.now();
  const cached = _oiStateCache.get(rec.intent_id);
  if (cached && now - cached.ts < 5000) return cached;
  let state = 'RECEIVED';
  let funding_txid = rec.funding_txid || null;
  try {
    const open = await lndGet('/v1/channels');
    const hit = (open.channels || []).find(ch =>
      (ch.remote_pubkey || '').toLowerCase() === rec.client_pubkey.toLowerCase() &&
      Number(ch.capacity) === Number(rec.amount_sats));
    if (hit) { state = 'CONFIRMED'; funding_txid = String(hit.channel_point || '').split(':')[0] || funding_txid; }
  } catch (e) {}
  if (state !== 'CONFIRMED') {
    try {
      const pend = await lndGet('/v1/channels/pending');
      const hit = (pend.pending_open_channels || []).find(p => p.channel &&
        (p.channel.remote_node_pub || '').toLowerCase() === rec.client_pubkey.toLowerCase() &&
        Number(p.channel.capacity) === Number(rec.amount_sats));
      if (hit) { state = 'FUNDING_SEEN'; funding_txid = String(hit.channel.channel_point || '').split(':')[0] || funding_txid; }
    } catch (e) {}
  }
  if (funding_txid && state === 'RECEIVED') state = 'FUNDING_SEEN';
  if (state === 'RECEIVED' && now > Number(rec.expiry_ms || 0)) state = 'EXPIRED';
  const out = { ts: now, state: state, funding_txid: funding_txid };
  _oiStateCache.set(rec.intent_id, out);
  if (rec.last_state !== state) {
    rec.last_state = state;
    if (funding_txid) rec.funding_txid = funding_txid;
    openIntentsSave();
    console.log('[OpenIntent] ' + rec.intent_id.slice(0, 12) + '\u2026 \u2192 ' + state + (funding_txid ? (' funding=' + String(funding_txid).slice(0, 12) + '\u2026') : ''));
  }
  return out;
}
const _oiRate = new Map();
function oiRateLimited(ip) {
  const now = Date.now();
  let e = _oiRate.get(ip);
  if (!e || now > e.resetAt) { e = { n: 0, resetAt: now + 60000 }; _oiRate.set(ip, e); }
  e.n += 1;
  return e.n > 10;
}

// ── TAPEDROP (v0.36.0, S30) — mobile flight-recorder evidence pipe ────────
// Phones can't open a console; their close-tapes upload here instead.
// Possession-gated (uploader pubkey must be a live peer), 256KB cap,
// 20/hour per IP. Written to tapes/ beside the adapter + a journal digest.
const TAPES_DIR = require('path').join(DATA_DIR, 'tapes');
// 0.79.0: the kit holder's store, DATA_DIR/kits/<npub>.json (ciphertext the box cannot read)
const kitHolder = createKitHolder({ dataDir: DATA_DIR, log: (m) => console.log(m) });
// 0.126.0 (S68): the channel state file's holder — BOLT #1110's file (65,531 bytes at most) carried over HTTPS. See peer-storage.js.
const { createPeerStorage, signedText: peerStorageSignedText, sha256hex: peerStorageSha, FILE_MAX: PEER_STORAGE_FILE_MAX } = require('./peer-storage');
const receiveWords = require('./receive-words');   // 0.127.4: the address rail's refusal before an invoice is made
const deliverParts = require('./deliver-parts');   // 0.127.0: a delivery in parts over the wallet's channels
const peerStorage = createPeerStorage({ dataDir: DATA_DIR, log: (m) => console.log(m) });
// 0.136.0 (S71 Fri 2026-11-20, DP 09:45 "'The choices are: catch up, or close on purpose.' Agreed. […] go beyond A-E —
// approved"; the wallet repo's docs/incidents/2026-11-20-channel-close-r2.md §4.1): THE HIGH MARK AND THE PASS. A wallet
// states the update number of each channel record it holds (POST /v1/state, its node key's proof); this box keeps the
// highest it has stated; a wallet that states a lower number than its own high mark is behind and gets no pass; the
// pass is presented at the tunnel before the wallet's first bytes (ws-tunnel.js), so a wallet that is behind is not
// shown to LND — which would close its channels by force. STATE_PASS_REQUIRED=1 refuses every wallet without a pass
// (off by default: wallets older than this release present none). See state-marks.js.
const { createStateMarks, signedText: stateSignedText, cleanChannels: stateCleanChannels } = require('./state-marks');
const STATE_PASS_REQUIRED = /^(1|true|yes|on)$/i.test(String(process.env.STATE_PASS_REQUIRED || '').trim());
const stateMarks = createStateMarks({ dataDir: DATA_DIR, log: (m) => console.log(m), required: STATE_PASS_REQUIRED });
// 0.137.0 (S72 Tue 2026-11-24, the operator's word of 08:33 on "Section F" — the wallet repo's docs/design/routes/f2-r1.md):
// REQUESTS INSIDE THE LIGHTNING CONNECTION. A wallet's requests to this provider were web requests, readable by whoever
// ends this address's TLS. lijox-rpc.js carries them inside the Lightning connection instead (LSPS0, message 37913):
// the bridge hands it each such message with the peer's key, and a method's function is called with that key as the
// caller — no signed proof, no route token. The first request served both ways is the wallet's settings
// (`lijox.prefs_set` = POST /client/prefs; one function, prefsSet). form-counts.js counts, per wallet key and day, who
// still opens a tunnel without a pass and who still sends a moved request as a web request — the number the review of
// STATE_PASS_REQUIRED and the later refusal of the web form both need (`node lij-adapter.js --form-counts`).
const { createLijoxRpc } = require('./lijox-rpc');
const { createFormCounts } = require('./form-counts');
const webFormLib = require('./lijox-web-form');   // 0.138.0: a request that came inside the connection is carried out by its web route's own code
const formCounts = createFormCounts({ dataDir: DATA_DIR, log: (m) => console.log(m) });
const lijoxRpc = createLijoxRpc({
  dataDir: DATA_DIR, version: require('./package.json').version, perMin: process.env.LIJOX_RPC_PER_MIN,
  log: (m) => console.log(m),
  send: (peerHex, type, buf) => (chainBridge && typeof chainBridge.sendCustom === 'function') ? chainBridge.sendCustom(peerHex, type, buf) : Promise.reject(new Error('the chain bridge is not running')),
  onServed: (peerHex, method) => { if (checkPeerOf(peerHex)) return; if (method.startsWith('lijox.') && method !== 'lijox.hello' && method !== 'lijox.what_became') formCounts.rpc(peerHex, method); },   // 0.145.0: a check tunnel's key is made for one start — it is not a wallet, and is not counted as one
  serves: (peerHex, method) => !checkPeerOf(peerHex) || CHECK_METHODS.has(method),   // 0.145.0: on a check tunnel only the check methods and lijox.hello
});
// 0.145.0 (S72, F2b — the wallet repo's docs/design/routes/f2b-r1.md §2): CHECK TUNNELS. A wallet makes its checks
// before connecting on a short connection of its own, under a key made for that one start (ws-tunnel.js takes the text
// frame "lijox-check"). What this box knows of such a peer: the internet address its tunnel came from, and until when.
//   · it is served the check methods and lijox.hello, nothing else (`serves` above);
//   · its requests are limited by the tunnel's internet address, as their web forms are — not by its key, which is
//     new every time (handleHttp: `ip`);
//   · a peer on a check tunnel that HOLDS A CHANNEL with this node is a wallet's real key in the wrong place: the
//     tunnel is closed at once and the journal says so (checkTunnelHandshake);
//   · no chain data is sent to it, and it is not counted as a wallet's tunnel opening.
// The five check methods are rows of the table below. Each hands its web route the body the wallet made — the
// wallet's REAL key and its signature are inside it, and the route checks them as on the web. The connection's key
// is never taken as the wallet for these.
const CHECK_METHODS = new Set(['lijox.hello', 'lijox.state', 'lijox.registry_challenge', 'lijox.state_file', 'lijox.my_channels', 'lijox.recover_close']);
const CHECK_PEER_MS = 30000;        // a check tunnel lives 20 s at most (ws-tunnel.js); its peer is forgotten a little after
const checkPeers = new Map();       // the one-time key (hex) → { ip, until }
const checkPeerOf = (pk) => { const e = checkPeers.get(pk); if (!e) return null; if (Date.now() > e.until) { checkPeers.delete(pk); return null; } return e; };
const checkTunnelLimit = windowLimiter(parseInt(process.env.CHECK_TUNNELS_PER_MIN || '12', 10) || 12, 60000);   // per internet address
const checkCounts = { opened: 0, refused: 0, closed_for_a_channel: 0, not_found: 0 };
lijoxRpc.register('lijox.prefs_set', (caller, params) => {
  if (Object.keys(params).some((k) => k !== 'hold_ms' && k !== 'zaps')) return { status: 400, body: { ok: false, error: 'bad request' } };
  return prefsSet(caller.pubkey, params);
});
// 0.138.0 (S72, F3a-1 — DP 2026-11-24 "Go on building step 1, and finish F"; the wallet repo's f3a-r1.md): THE SEND
// PATH'S THREE ASKS INSIDE THE LIGHTNING CONNECTION. Each is carried out by its web route's own code (lijox-web-form.js):
// the adapter hands handleHttp a request it makes itself, marked with the connection's key, and sends back what the
// route answered. No money moves by these three; the payment is the Lightning payment that follows.
//   lijox.route_build    = POST /v1/route/build     the body as the web form sends it
//   lijox.route_report   = POST /v1/route/report    client_pubkey is the connection's key, whatever was sent; the
//                                                   signed proof is not needed (lnurlpAuthCheck: the key named is
//                                                   the connection's key) and is taken off if it was sent
//   lijox.outcome        = GET  /v1/outcome?hash=   the payment hash
const webForm = webFormLib.createWebForm({ handle: (req, res) => handleHttp(req, res), secret: () => CONFIG.adapter.secret, log: (m) => console.log(m) });
const plainParams = (p) => (p && typeof p === 'object' && !Array.isArray(p)) ? p : null;
lijoxRpc.register('lijox.route_build', (caller, params) => {
  const p = plainParams(params); if (!p) return { status: 400, body: { error: 'bad request' } };
  return webForm.call(caller.pubkey, 'POST', '/v1/route/build', p);
});
lijoxRpc.register('lijox.route_report', (caller, params) => {
  const p = plainParams(params); if (!p) return { status: 400, body: { error: 'bad request' } };
  const body = Object.assign({}, p, { client_pubkey: caller.pubkey });
  delete body.node_pubkey; delete body.nonce; delete body.signature;
  return webForm.call(caller.pubkey, 'POST', '/v1/route/report', body);
});
lijoxRpc.register('lijox.outcome', (caller, params) => {
  const hash = String((params && params.hash) || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) return { status: 400, body: { ok: false, error: 'bad hash' } };
  return webForm.call(caller.pubkey, 'GET', '/v1/outcome', null, { hash });
});
// 0.139.0 (S72, F3a-2 — the wallet repo's f3a-r1.md §3): THE PAGE'S ASKS INSIDE THE LIGHTNING CONNECTION. Seven requests
// that read or quote and move no money, each carried out by its web route's own code (lijox-web-form.js). Where the web
// form names the wallet's key, the request inside the connection is given the connection's key, whatever was sent.
//   lijox.lnurl_fetch      = POST /v1/lnurl/fetch            { url } — the answer can be longer than one message and
//                                                            goes back in parts (lijox-rpc.js)
//   lijox.onchain_quote    = POST /v1/onchain-pay/quote      the body as the web form sends it, without the proof
//   lijox.onchain_status   = GET  /v1/onchain-pay/status     this wallet's own payments
//   lijox.push_quote       = GET  /push/quote?amount_sats=
//   lijox.push_status      = GET  /push/status/<hash>
//   lijox.push_receivable  = GET  /push/receivable?amount_sats=   for this wallet
//   lijox.push_note        = GET  /push/note/<hash>?token=
const wholeSats = (v) => (Number.isInteger(v) && v > 0 && v <= 2100000000000000) ? v : null;
const hash64 = (v) => { const h = String(v || '').toLowerCase(); return /^[0-9a-f]{64}$/.test(h) ? h : null; };
const BAD = (why) => ({ status: 400, body: { ok: false, error: why } });
lijoxRpc.register('lijox.lnurl_fetch', (caller, params) => {
  const p = plainParams(params); if (!p || typeof p.url !== 'string' || !p.url || p.url.length > 2048) return BAD('url required');
  return webForm.call(caller.pubkey, 'POST', '/v1/lnurl/fetch', { url: p.url, client_pubkey: caller.pubkey });
});
lijoxRpc.register('lijox.onchain_quote', (caller, params) => {
  const p = plainParams(params); if (!p) return BAD('bad request');
  const body = Object.assign({}, p, { client_pubkey: caller.pubkey });
  delete body.node_pubkey; delete body.nonce; delete body.signature;
  return webForm.call(caller.pubkey, 'POST', '/v1/onchain-pay/quote', body);
});
lijoxRpc.register('lijox.onchain_status', (caller) => webForm.call(caller.pubkey, 'GET', '/v1/onchain-pay/status', null, { client_pubkey: caller.pubkey }));
lijoxRpc.register('lijox.push_quote', (caller, params) => {
  const n = wholeSats(params && params.amount_sats); if (!n) return BAD('amount_sats required');
  return webForm.call(caller.pubkey, 'GET', '/push/quote', null, { amount_sats: n });
});
lijoxRpc.register('lijox.push_status', (caller, params) => {
  const h = hash64(params && params.hash); if (!h) return BAD('bad hash');
  return webForm.call(caller.pubkey, 'GET', '/push/status/' + h, null);
});
lijoxRpc.register('lijox.push_receivable', (caller, params) => {
  const n = wholeSats(params && params.amount_sats); if (!n) return BAD('amount_sats required');
  return webForm.call(caller.pubkey, 'GET', '/push/receivable', null, { client_pubkey: caller.pubkey, amount_sats: n });
});
lijoxRpc.register('lijox.push_note', (caller, params) => {
  const h = hash64(params && params.hash); const token = String((params && params.token) || '').toLowerCase();
  if (!h) return BAD('bad hash');
  if (!/^[0-9a-f]{32}$/.test(token)) return BAD('token required');
  return webForm.call(caller.pubkey, 'GET', '/push/note/' + h, null, { token });
});
// a moved request whose WEB form names no wallet: counted when it comes as a web request (form-counts.js)
const MOVED_WEB_UNNAMED = { 'POST /v1/route/build': 'lijox.route_build', 'GET /v1/outcome': 'lijox.outcome', 'GET /push/quote': 'lijox.push_quote', 'POST /lsps2/register_secret': 'lijox.register_secret', 'GET /lease/policy': 'lijox.lease_policy' };   // 0.141.0 (F3b): the last two
// 0.139.0: a moved request whose web form names its wallet in the query string — counted with that key.
// NOT counted as web requests: GET /push/status/<hash> and GET /push/note/<hash>. They are public reads that a wallet
// of ANOTHER provider makes here by design (the holder of a Push Key is asked by whoever holds the link); such a wallet
// has no Lightning connection to this box, so its web request says nothing about an older wallet.
const MOVED_WEB_QUERY_KEY = { 'GET /v1/onchain-pay/status': 'lijox.onchain_status', 'GET /push/receivable': 'lijox.push_receivable', 'GET /v1/whole/status': 'lijox.whole_status', 'GET /v1/merge/status': 'lijox.merge_status', 'GET /v1/jit-funding/status': 'lijox.funding_status' };   // 0.141.0 (F3b): the funding check
// 0.141.0 (F3b): moved requests whose web form names its wallet as `client`. GET /lsps2/get_info is counted ONLY when
// it names one: without a key it is the public read any wallet makes of a provider it is not connected to (a
// provider's card), and that form stays.
const MOVED_WEB_QUERY_CLIENT = { 'GET /lsps2/get_info': 'lijox.jit_info', 'GET /lsps2/pending': 'lijox.pending' };
// 0.140.0 (S72, F3a-3 — the operator's word of 2026-11-25 00:19 on the wallet repo's f3a3-r1.md): THE REQUESTS THAT MOVE
// MONEY, INSIDE THE LIGHTNING CONNECTION. Five of them, each registered as "moves money": lijox-rpc.js then asks for
// `rid` (32 hex, made by the wallet once per tap), runs the route ONCE for a `rid`, keeps the answer 24 hours and
// gives that answer again to the same `rid`; `lijox.what_became {rid}` says not known / started / done with the
// answer. Each is carried out by its web route's own code, as F3a-1 and F3a-2. The body handed to the route is built
// here field by field — the fields the web form sends and no others — with the connection's key as the wallet.
//   lijox.onchain_open     = POST /v1/onchain-pay/open      { payment_hash }
//   lijox.onchain_release  = POST /v1/onchain-pay/release   { payment_hash, tx_hex }
//   lijox.push_lock        = POST /push/lock                { hash, amount_sats, expiry, note_ct?, note_token? }
//   lijox.push_void        = POST /push/void                { hash, ts, signature } — the sender's own signature stays
//   lijox.push_claim       = POST /push/claim               { hash, secret, amount_sats, expiry, holder_prefix } — 65 s
//   lijox.push_claim_status = GET /push/claim-status/<hash>  a read, no rid
// NOT HERE, ON PURPOSE: POST /push/deliver. It is asked of the provider that HOLDS a key by a wallet of another
// provider, which has no Lightning connection to this box. It stays a web request.
// A route that gave no answer within its limit (the web form's 504) is NOT kept as an answer: what the route did is
// not known, so the `rid` stays "started" and the wallet is told the request could not be carried out.
const CLAIM_WAIT_MS = 65000;
const moneyCall = async (pk, httpMethod, path, body, waitMs) => {
  const r = await webForm.call(pk, httpMethod, path, body, null, waitMs ? { waitMs } : undefined);
  if (r && r.status === 504) throw new Error('the route gave no answer in time');
  return r;
};
lijoxRpc.register('lijox.onchain_open', (caller, params) => {
  const p = plainParams(params); const h = p && hash64(p.payment_hash); if (!h) return BAD('payment_hash required (32 bytes hex)');
  return moneyCall(caller.pubkey, 'POST', '/v1/onchain-pay/open', { client_pubkey: caller.pubkey, payment_hash: h });
}, { money: true });
lijoxRpc.register('lijox.onchain_release', (caller, params) => {
  const p = plainParams(params); const h = p && hash64(p.payment_hash); if (!h) return BAD('payment_hash required (32 bytes hex)');
  const tx = String(p.tx_hex || '').toLowerCase(); if (!/^[0-9a-f]{100,20000}$/.test(tx)) return BAD('tx_hex required');
  return moneyCall(caller.pubkey, 'POST', '/v1/onchain-pay/release', { client_pubkey: caller.pubkey, payment_hash: h, tx_hex: tx });
}, { money: true });
lijoxRpc.register('lijox.push_lock', (caller, params) => {
  const p = plainParams(params); const h = p && hash64(p.hash); if (!h) return BAD('hash required');
  const body = { client_pubkey: caller.pubkey, hash: h, amount_sats: p.amount_sats, expiry: p.expiry };
  if (p.note_ct !== undefined && p.note_ct !== null && p.note_ct !== '') { body.note_ct = p.note_ct; body.note_token = p.note_token; }
  return moneyCall(caller.pubkey, 'POST', '/push/lock', body);
}, { money: true });
lijoxRpc.register('lijox.push_void', (caller, params) => {
  const p = plainParams(params); const h = p && hash64(p.hash); if (!h) return BAD('hash required');
  return moneyCall(caller.pubkey, 'POST', '/push/void', { client_pubkey: caller.pubkey, hash: h, ts: p.ts, signature: p.signature });
}, { money: true });
lijoxRpc.register('lijox.push_claim', (caller, params) => {
  const p = plainParams(params); const h = p && hash64(p.hash); if (!h) return BAD('hash required');
  return moneyCall(caller.pubkey, 'POST', '/push/claim', { client_pubkey: caller.pubkey, hash: h, secret: p.secret, amount_sats: p.amount_sats, expiry: p.expiry, holder_prefix: p.holder_prefix }, CLAIM_WAIT_MS);
}, { money: true });
lijoxRpc.register('lijox.push_claim_status', (caller, params) => {
  const h = hash64(params && params.hash); if (!h) return BAD('bad hash');
  return webForm.call(caller.pubkey, 'GET', '/push/claim-status/' + h, null, { client_pubkey: caller.pubkey });
});
// (the end of the 0.140.0 registrations)
// 0.141.0 (S72, F3b — the wallet repo's docs/design/routes/f3b-r1.md): RECEIVING AND CHANNELS INSIDE THE LIGHTNING
// CONNECTION. Nine requests. None moves money — a buy makes a promise that ends by itself, a secret is stored under a
// key, an open intent is a status record — so none carries a request id: asked again is safe. Each is carried out by
// its web route's own code. Where the web form names the wallet's key, the request inside the connection is given the
// connection's key.
//   lijox.jit_info          = GET  /lsps2/get_info?client=<the connection's key>
//   lijox.jit_buy           = POST /lsps2/buy                 { version, payment_size_msat? }
//   lijox.register_secret   = POST /lsps2/register_secret     both forms. The channel form (jit_channel_scid) is taken only
//                                                            for a promise THIS wallet bought — the web form cannot know
//                                                            who sends it; the connection can.
//   lijox.pending           = POST /lsps2/pending             the connection is the proof that the wallet is awake
//   lijox.openintent        = POST /openintent                the intent as the wallet signed it; its key must be the
//                                                            connection's (the web form only checks that the key it
//                                                            names is connected)
//   lijox.openintent_status = GET  /openintent/<id>
//   lijox.funding_status    = GET  /v1/jit-funding/status?client_pubkey=<the connection's key>&funding=<txid:vout>
//   lijox.lease_policy      = GET  /lease/policy
//   lijox.wake_schedule     = POST /v1/wake/schedule          { times } — the connection is the proof
const nowS = () => Math.floor(Date.now() / 1000);
lijoxRpc.register('lijox.jit_info', (caller) => webForm.call(caller.pubkey, 'GET', '/lsps2/get_info', null, { client: caller.pubkey }));
lijoxRpc.register('lijox.jit_buy', (caller, params) => {
  const p = plainParams(params); if (!p) return BAD('bad request');
  const body = { version: p.version, client_pubkey: caller.pubkey };
  if (p.payment_size_msat !== undefined && p.payment_size_msat !== null) body.payment_size_msat = p.payment_size_msat;
  return webForm.call(caller.pubkey, 'POST', '/lsps2/buy', body);
});
lijoxRpc.register('lijox.register_secret', (caller, params) => {
  const p = plainParams(params); if (!p) return BAD('bad request');
  const scid = String(p.jit_channel_scid || '').toLowerCase().trim();
  if (scid) {
    const pr = pendingJitBuys.get(scid);
    if (pr && String(pr.client_pubkey || '').toLowerCase() !== caller.pubkey) return { status: 403, body: { ok: false, error: 'this promise was bought by another wallet' } };
  }
  const body = Object.assign({}, p); delete body.node_pubkey; delete body.nonce; delete body.signature;
  return webForm.call(caller.pubkey, 'POST', '/lsps2/register_secret', body);
});
lijoxRpc.register('lijox.pending', (caller) => webForm.call(caller.pubkey, 'POST', '/lsps2/pending', { client_pubkey: caller.pubkey, node_pubkey: caller.pubkey, ts: nowS() }));
lijoxRpc.register('lijox.openintent', (caller, params) => {
  const p = plainParams(params); if (!p) return BAD('bad request');
  if (String(p.client_pubkey || '').toLowerCase() !== caller.pubkey) return { status: 403, body: { ok: false, code: 'NOT_THE_CONNECTIONS_KEY' } };
  return webForm.call(caller.pubkey, 'POST', '/openintent', p);
});
lijoxRpc.register('lijox.openintent_status', (caller, params) => {
  const id = String((params && params.intent_id) || ''); if (!/^[0-9A-Za-z-]{8,64}$/.test(id)) return BAD('intent_id required');
  return webForm.call(caller.pubkey, 'GET', '/openintent/' + id, null);
});
lijoxRpc.register('lijox.funding_status', (caller, params) => {
  const fu = String((params && params.funding) || '').toLowerCase(); if (!/^[0-9a-f]{64}:[0-9]{1,5}$/.test(fu)) return BAD('funding must be txid:vout');
  return webForm.call(caller.pubkey, 'GET', '/v1/jit-funding/status', null, { client_pubkey: caller.pubkey, funding: fu });
});
lijoxRpc.register('lijox.lease_policy', (caller) => webForm.call(caller.pubkey, 'GET', '/lease/policy', null));
lijoxRpc.register('lijox.wake_schedule', (caller, params) => {
  const p = plainParams(params); if (!p || !Array.isArray(p.times)) return BAD('times required');
  return webForm.call(caller.pubkey, 'POST', '/v1/wake/schedule', { v: 1, times: p.times, ts: nowS(), node_pubkey: caller.pubkey });
});
// (the end of the 0.141.0 registrations)
// 0.142.0 (S72, F3c and the rest of F3 — the wallet repo's docs/design/routes/f3c-r1.md; the operator's word of
// 2026-11-25 09:59 "everything move from the web form as possible in F"): THE REST OF THE WALLET'S REQUESTS INSIDE THE
// LIGHTNING CONNECTION, FROM ONE TABLE. Each is carried out by its web route's own code, with the body or the query the
// wallet's web request has. What a row adds:
//   key    body fields written with the connection's key (the route's challenge proof is then not needed: nonce and
//          signature are dropped, and the proof check passes on the connection's mark)
//   same   a body field that must BE the connection's key — for a route that checks a signature the wallet makes by
//          itself (it rides as before); another key is refused before the route is asked
//   qkey   query fields written with the connection's key · q  query fields taken from the request
//   tail   what follows the path (params.id), and its pattern
//   ts     `ts` is set to this box's time
//   money  the request moves money: it carries `rid` (run once, the answer kept 24 h, lijox.what_became)
//   open   the web form is never refused: wallets that are not this provider's ask it by design (the tower, the kit
//          holder, a chit's record), or a wallet sends it when it has no connection at all (a diagnostic tape)
const REST142 = [
  ['lijox.lnurl_register',      'POST', '/lnurl/register',       { key: ['client_pubkey'] }],
  ['lijox.lnurl_release',       'POST', '/lnurl/release',        { key: ['client_pubkey'] }],
  ['lijox.lnurl_display',       'POST', '/lnurl/display',        { key: ['client_pubkey'] }],
  ['lijox.lnurl_note',          'GET',  '/lnurl/note/',          { tail: /^[0-9a-f]{64}$/, qkey: ['client_pubkey'] }],
  ['lijox.lnurl_register_open', 'GET',  '/lnurl/register/open',  { q: ['name'], qkey: ['client_pubkey'] }],
  ['lijox.heartbeat',           'POST', '/v1/heartbeat',         { key: ['client_pubkey', 'node_pubkey'], ts: true }],
  ['lijox.push_subscribe',      'POST', '/lsps2/push-subscribe', { key: ['node_pubkey'] }],
  ['lijox.subs_seller',         'POST', '/v1/subs/seller',       { key: ['node_pubkey'] }],
  ['lijox.tapedrop',            'POST', '/tapedrop',             { key: ['client_pubkey', 'node_pubkey'], open: true }],
  ['lijox.nwc_register',        'POST', '/v1/nwc/register',      { same: 'client_pubkey' }],
  ['lijox.nwc_unregister',      'POST', '/v1/nwc/unregister',    { same: 'client_pubkey' }],
  ['lijox.tower_voucher',       'POST', '/v1/tower/voucher',     { open: true }],
  ['lijox.tower_put',           'POST', '/v1/tower/put',         { open: true }],
  ['lijox.tower_status',        'POST', '/v1/tower/status',      { open: true }],
  ['lijox.tower_drop',          'POST', '/v1/tower/drop',        { open: true }],
  ['lijox.kit_put',             'POST', '/v1/kit',               { open: true }],
  ['lijox.delegate_register',   'POST', '/delegate/register',    { money: true }],
  ['lijox.delegate_void',       'POST', '/delegate/void',        { money: true }],
  ['lijox.delegate_refund',     'POST', '/delegate/refund',      { money: true }],
  ['lijox.delegate_claims',     'GET',  '/delegate/claims',      { q: ['issuer', 'ts', 'sig'] }],
  ['lijox.delegate_refunds',    'GET',  '/delegate/refunds',     { q: ['issuer', 'ts', 'sig'] }],
  ['lijox.delegate_slip',       'GET',  '/delegate/slip/',       { tail: /^[0-9a-f]{64}$/, open: true }],
  // 0.144.0 (S72, F — the wallet repo's docs/design/routes/f4-r1.md): two more rows of the same table.
  //   lijox.channel_record  the record a wallet's engine sends when a channel is ready: stored under the connection's
  //                         key; the challenge and the signature are not asked for (registry.js takes the connection's
  //                         mark). Its web form is refused with the others when the operator sets LIJOX_WEB_FORMS=refuse.
  //   lijox.mix_seat        a Mix seat taken in the wallet's own name (signed by its node key): the request names the
  //                         wallet's key beside its fresh seat key, so it belongs inside. `same`: only a body that names
  //                         the connection's own key is taken — a ring-signed seat names no wallet, must never be tied
  //                         to one, and is refused here; it stays a web request. `open`: the web form is never refused
  //                         (ring-signed seats and the wallets of other providers use it).
  ['lijox.channel_record',      'POST', '/lsps/registry/channels', { key: ['node_pubkey'] }],
  ['lijox.mix_seat',            'POST', '/tatara/seat',          { same: 'node_pubkey', open: true }],
  // 0.145.0 (S72, F2b — the wallet repo's docs/design/routes/f2b-r1.md): THE CHECKS A WALLET MAKES BEFORE IT CONNECTS.
  // No key rule on any of them: the body is handed on as the wallet made it — its REAL key and that key's signature
  // inside — and the route checks them as on the web. They are asked on a check tunnel, where the connection's key is
  // a key made for one start and says nothing. `open`: their web forms are never refused (a wallet of another
  // provider asks the statement and the state file's holder by design, and an older page has no other way).
  ['lijox.state',               'POST', '/v1/state',             { open: true }],
  ['lijox.registry_challenge',  'GET',  '/lsps/registry/challenge', { open: true }],
  ['lijox.state_file',          'POST', '/v1/peer-storage/',     { tail: /^(put|meta|get)$/, open: true }],
  ['lijox.my_channels',         'POST', '/lsps/registry/my-channels', { open: true }],
  ['lijox.recover_close',       'POST', '/lsps/registry/recover-close', { open: true }],
];
for (const [name142, http142, path142, o142] of REST142) {
  lijoxRpc.register(name142, (caller, params) => {
    const p = plainParams(params) || {};
    let pth = path142, query = null, body = null;
    if (o142.tail) { const id = String(p.id === undefined || p.id === null ? '' : p.id).toLowerCase(); if (!o142.tail.test(id)) return BAD('id required'); pth = path142 + id; }
    if (http142 === 'GET') {
      query = {};
      for (const k of (o142.q || [])) { if (p[k] !== undefined && p[k] !== null) query[k] = String(p[k]); }
      for (const k of (o142.qkey || [])) query[k] = caller.pubkey;
    } else {
      body = Object.assign({}, p); delete body.rid;
      if (o142.tail) delete body.id;   // 0.145.0: a POST row with a tail — the tail is the path's, not the body's
      if (o142.same && String(body[o142.same] || '').toLowerCase() !== caller.pubkey) return { status: 403, body: { ok: false, error: 'the connection\'s key is not the request\'s key' } };
      if (o142.key) { delete body.nonce; delete body.signature; for (const k of o142.key) body[k] = caller.pubkey; }
      if (o142.ts) body.ts = nowS();
    }
    return o142.money ? moneyCall(caller.pubkey, http142, pth, body) : webForm.call(caller.pubkey, http142, pth, body, query);
  }, o142.money ? { money: true } : undefined);
}
// (the end of the 0.142.0 registrations)
// 0.149.0 (S76 Tue 2026-12-08, BOLT 12 Step 1 — the wallet repo's docs/design/bolt12/step1-r2.md section 9; the
// operator's words: "1a and 1b together", "Go ahead and add to the registry field too, now", "Go."): THE PROVIDER'S PART
// OF A WALLET PAYING AN OFFER. A wallet's request for an invoice and its answer are onion messages; LND passes one on
// only to a node it is connected to and takes one only from a node it has a channel with. Two methods, inside the
// Lightning connection only (onion-peers.js holds the rules; no web route, no money):
//   lijox.onion_peers            the connected public nodes that take onion messages — never a wallet
//   lijox.onion_connect {node}   connect to a node of the public graph, bounded
// And the registry record's `rpc` list carries the word 'bolt12' while this node's LND passes onion messages
// (registerWithRegistries): a wallet sees before it connects that offers can be paid through this provider.
const { createOnionPeers } = require('./onion-peers');
const onionPeers = createOnionPeers({
  self: () => LOCAL_PUBKEY,
  log: (m) => console.log(m),
  getInfo: async () => lndGetOk('/v1/getinfo'),
  listPeers: async () => (await lndGetOk('/v1/peers')).peers || [],
  listChannels: async () => (await lndGetOk('/v1/channels')).channels || [],
  // null = not in the public graph; [] = in it, with no address
  nodeAddresses: async (pk) => {
    const r = await lndGet('/v1/graph/node/' + pk);
    const m = lndBodyError(r);
    if (m) { if (/unable to find|not found/i.test(m)) return null; throw new Error(m.slice(0, 160)); }
    return ((r && r.node && r.node.addresses) || []).map((a) => String((a && a.addr) || '')).filter(Boolean);
  },
  connect: async (pk, host) => {
    const r = await lndPost('/v1/peers', { addr: { pubkey: pk, host }, perm: false, timeout: '12' });
    const m = lndBodyError(r);
    if (m && !/already connected/i.test(m)) throw new Error(m.slice(0, 160));
    return true;
  },
});
lijoxRpc.register('lijox.onion_peers', (caller) => onionPeers.peers(caller.pubkey));
lijoxRpc.register('lijox.onion_connect', (caller, params) => onionPeers.connect(caller.pubkey, params));
// (the end of the 0.149.0 registrations)
// 0.150.0 (S76 Tue 2026-12-08, BOLT 12 Step 2a — the wallet repo's docs/design/bolt12/step2a-r2.md section 5; the
// operator's words: "Agreed for the registry, and it should be a decision to enable for each LIJOX LSP", "Agreed." to a
// payer at the same provider asking inside its connection, "Get all done to the end."): THE LINK TO THE OFFERS HELPER
// (offers-link.js holds the rules; the helper is the repository lijox-offers, its own program on this box, which answers
// a payer's request for an invoice for a wallet's offer while that wallet is closed). OFF unless OFFERS_ON=1 in the .env.
// On: five methods inside the Lightning connection, each passed to the helper under the CALLER's own key; two answers
// for the helper on this box behind the shared secret (the web handler, "0.150.0: the two answers"); and the word
// 'offers' in the registry record while the helper answers (registerWithRegistries). No hold, wake, release or JIT
// line is touched; no money moves and no invoice is made at LND by any of it.
const { createOffersLink } = require('./offers-link');
const offersLink = createOffersLink({
  on: process.env.OFFERS_ON === '1',
  helperUrl: process.env.OFFERS_HELPER_URL || 'http://127.0.0.1:8792',
  secretFile: process.env.OFFERS_SECRET_FILE || '',
  self: () => LOCAL_PUBKEY,
  getInfo: async () => lndGetOk('/v1/getinfo'),
  listChannels: async () => (await lndGetOk('/v1/channels')).channels || [],
  // 0.151.0 (S76 Wed 2026-12-09, BOLT 12 Step 2b — the wallet repo's docs/design/bolt12/step2b-r2.md and -r3.md; the
  // operator's words: "Go on 2b. All the way to the end."): A PAYMENT ON A WALLET'S CODE MAY OPEN A NEW CHANNEL. The
  // rules are offers-link.js's (`jit`, `jitSweep`); these are the adapter's own parts they are made from — each one
  // READ here, none changed: the room function every rail reads, the one opening fee, the promise map and its
  // limits, the test "does this promise hold money or an open", the channel number maker. OFFERS_JIT=0 in the .env
  // turns this off and leaves the rest of the offers link on. Off too while the JIT guard has halted new channels.
  log: (m) => console.log(m),
  roomMsat: async (wallet) => { const list = await lnurlpClientChannels(wallet); return (list && list.length) ? list[0].room_msat : 0n; },
  // 0.152.0 (BOLT 12 Step 3, the receiving side): is a channel of this wallet active now — LND's own word, from the
  // list every rail reads; and the wake push of kind `offer_waiting` ("A payment is waiting. Open LiJ to receive it.")
  channelActive: async (wallet) => { const list = await lnurlpClientChannels(wallet); return !!(list && list.some((c) => c.active === true)); },
  wake: (wallet) => sendWakePush(wallet, 0, 'offer_waiting', null, 86400),
  jit: {
    on: () => process.env.OFFERS_JIT !== '0' && !jitGuard.halted(),
    blocked: (wallet) => jitGuard.walletBlocked(wallet),
    fee: (amountMsat, wallet) => channelOpenFeeMsat(amountMsat, wallet),
    limits: () => ({ min_msat: CONFIG.lsps2.min_payment_size_msat, max_msat: CONFIG.lsps2.max_payment_size_msat, min_shard_msat: CONFIG.lsps2.min_shard_msat,
      total_cap: JIT_PROMISE_CAPS.total, quote_ms: CONFIG.lsps2.promise_validity_secs * 1000, reservation_ms: CONFIG.lsps2.reservation_validity_hours * 3600 * 1000 }),
    promises: () => pendingJitBuys,
    busy: (scid, promise) => jitPromiseBusy(scid, promise),
    drop: (scid, promise) => { pendingJitBuys.delete(scid); if (promise && promise._b16_hash) promiseByPaymentHash.delete(promise._b16_hash); },   // the two lines the promise clock's reaper runs for a promise it takes out
    newScid: () => generateJitScid(),
    scarcity: () => scarcityMultPct(),
  },
});
// 0.152.0 (S76 Thu 2026-12-10, BOLT 12 Step 3 — the wallet repo's docs/design/bolt12/step3-r3.md sections 3 and 4 and
// step3-r5.md; the operator's words: "offline holds where the capital wasn't tied up beyond the payer's node", "at most
// 3 days", "All of these items should be a part of a Console pane"): THE HOLD AT THE PAYER'S PROVIDER. The rules are
// offer-hold.js's; these are the adapter's own parts they are made from, each one READ here: the block number, the
// channel list (which channels are a wallet's), the interceptor's own write for a held payment, the offers link's
// call to the helper. OFF unless OFFER_HOLD=1 is set in the .env (and the offers link is on). Each provider's own
// settings: OFFER_HOLD_MAX_PER_WALLET (5), OFFER_HOLD_MAX_BLOCKS (432), OFFER_HOLD_FLOOR_BLOCKS (160). No fee.
const { createOfferHold } = require('./offer-hold');
const offerHold = createOfferHold({
  on: () => process.env.OFFER_HOLD === '1' && offersLink.on(),
  file: require('path').join(DATA_DIR, 'offer-hold.json'),
  settings: { maxPerWallet: Number(process.env.OFFER_HOLD_MAX_PER_WALLET), maxBlocks: Number(process.env.OFFER_HOLD_MAX_BLOCKS), floorBlocks: Number(process.env.OFFER_HOLD_FLOOR_BLOCKS) },
  height: async () => Number((await lndGetOk('/v1/getinfo')).block_height),
  channelIdsOf: async (wallet) => {
    const ids = new Set();
    for (const c of ((await lndGetOk('/v1/channels')).channels || [])) {
      if (String(c.remote_pubkey || '').toLowerCase() !== wallet) continue;
      if (c.chan_id && c.chan_id !== '0') ids.add(String(c.chan_id));
      if (Array.isArray(c.alias_scids)) for (const al of c.alias_scids) if (al && al !== '0') ids.add(String(al));
    }
    return ids;
  },
  write: (resp) => { const w = (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) || null; if (!w) throw new Error('the interceptor is not running'); return w(resp); },
  tellHelper: (what, e) => offersLink.tellHold(what, e),
  log: (m) => console.log(m),
  emit: (name, data) => { try { SM.emit(name, data); } catch (_) {} },
});
if (offerHold.on()) {
  lijoxRpc.register('lijox.offer_hold', (caller, params) => offerHold.rpc.hold(caller.pubkey, params));
  lijoxRpc.register('lijox.offer_hold_cancel', (caller, params) => offerHold.rpc.cancel(caller.pubkey, params));
  lijoxRpc.register('lijox.offer_hold_state', (caller, params) => offerHold.rpc.state(caller.pubkey, params));
}
if (offersLink.on()) {
  lijoxRpc.register('lijox.offer_put', (caller, params) => offersLink.rpc.put(caller.pubkey, params));
  lijoxRpc.register('lijox.offer_entries', (caller, params) => offersLink.rpc.entries(caller.pubkey, params));
  lijoxRpc.register('lijox.offer_issued', (caller, params) => offersLink.rpc.issued(caller.pubkey, params));
  lijoxRpc.register('lijox.offer_drop', (caller) => offersLink.rpc.drop(caller.pubkey));
  lijoxRpc.register('lijox.offer_static', (caller, params) => offersLink.rpc.static(caller.pubkey, params));   // 0.152.0: a wallet's static invoice (BOLT 12 Step 3)
  lijoxRpc.register('lijox.offer_invoice', (caller, params) => offersLink.rpc.invoice(caller.pubkey, params));
}
// (the end of the 0.150.0 registrations)
// 0.157.0: the three requests of "this provider pays a code whole" (whole.js), each carried out by its web route's own code:
//   lijox.whole_quote   = POST /v1/whole/quote    { payment_hash, invoice }
//   lijox.whole_status  = GET  /v1/whole/status   this wallet's own payments
//   lijox.whole_cancel  = POST /v1/whole/cancel   { payment_hash } — only before anything is paid
lijoxRpc.register('lijox.whole_quote', (caller, params) => {
  const p = plainParams(params); const h = p && hash64(p.payment_hash); if (!h) return BAD('payment_hash required (32 bytes hex)');
  if (typeof p.invoice !== 'string' || !p.invoice || p.invoice.length > 4200) return BAD('invoice required');
  return webForm.call(caller.pubkey, 'POST', '/v1/whole/quote', { client_pubkey: caller.pubkey, payment_hash: h, invoice: p.invoice });
});
lijoxRpc.register('lijox.whole_status', (caller) => webForm.call(caller.pubkey, 'GET', '/v1/whole/status', null, { client_pubkey: caller.pubkey }));
lijoxRpc.register('lijox.whole_cancel', (caller, params) => {
  const p = plainParams(params); const h = p && hash64(p.payment_hash); if (!h) return BAD('payment_hash required (32 bytes hex)');
  return webForm.call(caller.pubkey, 'POST', '/v1/whole/cancel', { client_pubkey: caller.pubkey, payment_hash: h });
});
// (the end of the 0.157.0 registrations)
// 0.159.0: the four requests of "several channels made into one" (merge.js), each carried out by its web route's own code:
//   lijox.merge_quote   = POST /v1/merge/quote    { can_send: { channel point: msat } } — the plan; nothing is recorded
//   lijox.merge_start   = POST /v1/merge/start    { payment_hash, payment_secret, way, stay, can_send, max_fee_msat } — the hold invoice
//   lijox.merge_status  = GET  /v1/merge/status   this wallet's own merges
//   lijox.merge_cancel  = POST /v1/merge/cancel   { payment_hash } — only before anything is paid
const mergeSendMap = (v) => { if (!v || typeof v !== 'object' || Array.isArray(v)) return null; const ks = Object.keys(v); if (ks.length > 64) return null; const o = {}; for (const k of ks) { if (!/^[0-9a-f]{64}:[0-9]{1,5}$/.test(k) || !/^[0-9]{1,18}$/.test(String(v[k]))) return null; o[k] = String(v[k]); } return o; };
lijoxRpc.register('lijox.merge_quote', (caller, params) => {
  const p = plainParams(params); const cs = p && mergeSendMap(p.can_send); if (!cs) return BAD('can_send required: { channel point: msat }');
  return webForm.call(caller.pubkey, 'POST', '/v1/merge/quote', { client_pubkey: caller.pubkey, can_send: cs });
});
lijoxRpc.register('lijox.merge_start', (caller, params) => {
  const p = plainParams(params); const h = p && hash64(p.payment_hash); if (!h) return BAD('payment_hash required (32 bytes hex)');
  const sec = hash64(p.payment_secret); if (!sec) return BAD('payment_secret required (32 bytes hex)');
  const cs = mergeSendMap(p.can_send); if (!cs) return BAD('can_send required: { channel point: msat }');
  if (p.way !== 'existing' && p.way !== 'new') return BAD('way required: existing or new');
  if (p.way === 'existing' && !/^[0-9a-f]{64}:[0-9]{1,5}$/.test(String(p.stay || ''))) return BAD('stay required: the channel that stays');
  if (!/^[0-9]{1,18}$/.test(String(p.max_fee_msat === undefined ? '' : p.max_fee_msat))) return BAD('max_fee_msat required');
  return webForm.call(caller.pubkey, 'POST', '/v1/merge/start', { client_pubkey: caller.pubkey, payment_hash: h, payment_secret: sec, way: p.way, stay: p.way === 'existing' ? String(p.stay) : null, can_send: cs, max_fee_msat: String(p.max_fee_msat) });
});
lijoxRpc.register('lijox.merge_status', (caller) => webForm.call(caller.pubkey, 'GET', '/v1/merge/status', null, { client_pubkey: caller.pubkey }));
lijoxRpc.register('lijox.merge_cancel', (caller, params) => {
  const p = plainParams(params); const h = p && hash64(p.payment_hash); if (!h) return BAD('payment_hash required (32 bytes hex)');
  return webForm.call(caller.pubkey, 'POST', '/v1/merge/cancel', { client_pubkey: caller.pubkey, payment_hash: h });
});
// (the end of the 0.159.0 registrations)
// 0.142.0 (F5 — the plan's last step, built as a setting that is OFF until the operator turns it on): THE WEB FORM OF A
// MOVED REQUEST CAN BE REFUSED. `movedWebForm` names the method a web request has inside the connection, or null. It
// leaves out every route a wallet of ANOTHER provider asks here by design (a Push Key's status, note and cancel, a
// chit's record, the kit holder, the tower) and GET /lsps2/get_info without a wallet's key. With LIJOX_WEB_FORMS=refuse
// such a request is answered 426 and is not carried out. Until then it is served, and counted (form-counts.js) so the
// operator can see when no wallet sends the old forms any more.
const MOVED_WEB_BODY = { 'POST /client/prefs': 'lijox.prefs_set', 'POST /v1/route/report': 'lijox.route_report', 'POST /v1/lnurl/fetch': 'lijox.lnurl_fetch', 'POST /v1/onchain-pay/quote': 'lijox.onchain_quote', 'POST /v1/onchain-pay/open': 'lijox.onchain_open', 'POST /v1/onchain-pay/release': 'lijox.onchain_release', 'POST /v1/whole/quote': 'lijox.whole_quote', 'POST /v1/whole/cancel': 'lijox.whole_cancel', 'POST /v1/merge/quote': 'lijox.merge_quote', 'POST /v1/merge/start': 'lijox.merge_start', 'POST /v1/merge/cancel': 'lijox.merge_cancel', 'POST /push/lock': 'lijox.push_lock', 'POST /push/claim': 'lijox.push_claim', 'POST /lsps2/pending': 'lijox.pending', 'POST /lsps2/buy': 'lijox.jit_buy', 'POST /openintent': 'lijox.openintent', 'POST /v1/wake/schedule': 'lijox.wake_schedule' };
const movedWebForm = (method, path, sp) => {
  const k = method + ' ' + path;
  if (MOVED_WEB_UNNAMED[k]) return MOVED_WEB_UNNAMED[k];
  if (MOVED_WEB_QUERY_KEY[k]) return MOVED_WEB_QUERY_KEY[k];
  if (MOVED_WEB_BODY[k]) return MOVED_WEB_BODY[k];
  if (MOVED_WEB_QUERY_CLIENT[k]) return /^[0-9a-f]{66}$/i.test(String((sp && sp.get('client')) || '')) ? MOVED_WEB_QUERY_CLIENT[k] : null;
  if (method === 'GET' && path.startsWith('/openintent/')) return 'lijox.openintent_status';
  if (method === 'GET' && path.startsWith('/push/claim-status/')) return 'lijox.push_claim_status';
  for (const [n, h, p, o] of REST142) { if (!o.open && h === method && (o.tail ? path.startsWith(p) && path.length > p.length : path === p)) return n; }
  return null;
};
const REFUSE_WEB_FORMS = String(process.env.LIJOX_WEB_FORMS || '').trim().toLowerCase() === 'refuse';
// 0.128.0 (S69, LIJOX watch duty W1 — the wallet repo's docs/lijox-watch-standard-r1.md): THE TOWER. This box keeps
// wallets' encrypted penalty transactions (tower.js) and reads every block for the old states they answer
// (tower-watch.js; the blocks come from LND's own ChainKit). OFF unless TOWER_ENABLED=true. When it is on and the key
// cannot read blocks, nothing is accepted — a tower that cannot watch must not take a wallet's penalties.
const towerLib = require('./tower');
const { createTowerWatch } = require('./tower-watch');
const TOWER_ENABLED = String(process.env.TOWER_ENABLED || 'false').toLowerCase() === 'true';
const TOWER_QUOTA_BYTES = parseInt(process.env.TOWER_QUOTA_BYTES || '', 10) > 0 ? parseInt(process.env.TOWER_QUOTA_BYTES, 10) : 5 * 1024 * 1024;
const TOWER_KEEP_DAYS = parseInt(process.env.TOWER_KEEP_DAYS || '', 10) > 0 ? parseInt(process.env.TOWER_KEEP_DAYS, 10) : 400;
const TOWER_POLL_MS = Math.max(5000, (parseInt(process.env.TOWER_POLL_SECONDS || '', 10) || 30) * 1000);
// 0.130.0 (S70 Sun 2026-11-15, DP "Agree, and go with the build" — the wallet repo's docs/design/watchtower/
// watchtower-r4-spam.md and -r5-voucher.md): THE WAY IN (tower-admit.js). Until now any key could sign in, so somebody
// with no wallet could take every key slot. A wallet key is now ADMITTED BY A VOUCHER: its provider's node-key
// signature on the wallet's voucher key, shown with a use line that names this tower and the wallet's tower key.
// TOWER_ADMIT=open (the default while the boxes and the wallets move over) still takes a key without one;
// TOWER_ADMIT=voucher requires it. Keys held before stay admitted. The two fixed numbers became settings
// (TOWER_MAX_KEYS, and TOWER_MAX_BYTES for every key together); per vouching provider TOWER_ISSUER_MAX_KEYS and
// TOWER_ISSUER_NEW_PER_DAY; another provider's vouchers count only when this box's own node sees it with at least
// TOWER_ISSUER_MIN_CAPACITY_SATS of public channels (LND GetNodeInfo; 0 = not asked) or it is named in
// TOWER_ISSUERS_ALLOW. This box, as a provider, gives each of its own wallets ONE voucher at its first fee
// (POST /v1/tower/voucher).
const towerAdmitLib = require('./tower-admit');
const TOWER_ADMIT = String(process.env.TOWER_ADMIT || 'open').trim().toLowerCase() === 'voucher' ? 'voucher' : 'open';
const towerWhole = (name, dflt) => { const raw = String(process.env[name] || '').trim(); return /^[0-9]{1,15}$/.test(raw) && Number(raw) > 0 ? Number(raw) : dflt; };
const TOWER_MAX_KEYS = towerWhole('TOWER_MAX_KEYS', 20000);
const TOWER_MAX_BYTES = towerWhole('TOWER_MAX_BYTES', 20 * 1024 * 1024 * 1024);
const TOWER_ISSUER_MAX_KEYS = towerWhole('TOWER_ISSUER_MAX_KEYS', 2000);
const TOWER_ISSUER_NEW_PER_DAY = towerWhole('TOWER_ISSUER_NEW_PER_DAY', 50);
const TOWER_ISSUER_MIN_CAPACITY_SATS = /^[0-9]{1,15}$/.test(String(process.env.TOWER_ISSUER_MIN_CAPACITY_SATS || '').trim()) ? Number(String(process.env.TOWER_ISSUER_MIN_CAPACITY_SATS).trim()) : 2000000;
const TOWER_ISSUERS_ALLOW = String(process.env.TOWER_ISSUERS_ALLOW || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^0[23][0-9a-f]{64}$/.test(s));
const tower = TOWER_ENABLED ? towerLib.createTower({ dataDir: DATA_DIR, quotaBytes: TOWER_QUOTA_BYTES, keepDaysSilent: TOWER_KEEP_DAYS, maxWallets: TOWER_MAX_KEYS, maxBytes: TOWER_MAX_BYTES, log: (m) => console.log(m) }) : null;
const towerState = { watching: false, why: TOWER_ENABLED ? 'the block reads have not been tried yet' : 'TOWER_ENABLED is not true', probed_ms: null, height: null };
const towerLnd = {
  bestBlock: async () => { const j = await lndGetOk('/v2/chainkit/bestblock'); return { height: Number(j.block_height), hash: String(j.block_hash || '') }; },
  blockHash: async (h) => String((await lndGetOk('/v2/chainkit/blockhash?block_height=' + h)).block_hash || ''),
  block: async (hashB64) => Buffer.from(String((await lndGetOk('/v2/chainkit/block?block_hash=' + encodeURIComponent(hashB64))).raw_block || ''), 'base64'),
  publish: async (hex) => lndOrThrow(await lndPost('/v2/wallet/tx', { tx_hex: Buffer.from(hex, 'hex').toString('base64'), label: 'lijox tower penalty' }), 'PublishTransaction'),
};
const towerWatch = tower ? createTowerWatch({ tower, lnd: towerLnd, dataDir: DATA_DIR, log: (m) => console.log(m) }) : null;
// 0.130.0: can this box's key read the public graph (GetNodeInfo)? null = not tried yet.
const towerGraph = { ok: null, why: '' };
/// A node's public channel capacity as THIS box's node sees it, in sats; 0 = not in the public graph; null = the read
/// could not be made (the key lacks it, or LND did not answer).
async function towerNodeCapacity(pubkey) {
  if (!/^0[23][0-9a-f]{64}$/.test(String(pubkey || ''))) return null;
  const r = await lndGet('/v1/graph/node/' + pubkey).catch(() => null);
  if (!r) return null;
  const m = lndBodyError(r);
  if (/permission denied|macaroon|unauthorized/i.test(m)) { towerGraph.ok = false; towerGraph.why = 'the key lacks /lnrpc.Lightning/GetNodeInfo'; return null; }
  towerGraph.ok = true; towerGraph.why = '';
  if (m) return /unable to find|not found/i.test(m) ? 0 : null;
  return Number(r.total_capacity || 0);
}
const towerListed = async () => { for (const reg of CONFIG.registries) { const r = await httpsGetJson(reg + '/lsps'); if (r && r.json && Array.isArray(r.json.lsps)) return r.json.lsps; } return []; };
const towerAdmit = tower ? towerAdmitLib.createAdmit({
  dataDir: DATA_DIR, mode: TOWER_ADMIT, keepDays: TOWER_KEEP_DAYS, log: (m) => console.log(m),
  issuerMaxKeys: TOWER_ISSUER_MAX_KEYS, issuerNewPerDay: TOWER_ISSUER_NEW_PER_DAY, minCapacitySats: TOWER_ISSUER_MIN_CAPACITY_SATS, allow: TOWER_ISSUERS_ALLOW,
  self: () => String(LOCAL_PUBKEY || '').toLowerCase(),
  held: (k) => tower.has(k),
  listed: towerListed,
  verifyNode: async (text, sig) => { const r = await lndPost('/v1/verifymessage', { msg: Buffer.from(text, 'utf8').toString('base64'), signature: sig }); return String((r && r.pubkey) || '').toLowerCase() || null; },
  capacity: towerNodeCapacity,
}) : null;
/// Has this wallet paid this provider a fee yet? DP's rule (2026-11-15): after the JIT funding, or after a first
/// payment that paid the provider. Read as: a fee from this wallet in this box's own ledger (pl-events.ndjson — the
/// open fee of a JIT channel, a hold fee), or one of its channels having carried a payment (LND ListChannels).
async function towerVoucherEligible(wallet) {
  try {
    const text = require('fs').readFileSync(require('path').join(DATA_DIR, 'pl-events.ndjson'), 'utf8');
    for (const line of text.split('\n')) {
      if (!line || line.indexOf(wallet) < 0) continue;
      let e = null; try { e = JSON.parse(line); } catch (x) { continue; }
      if (e && String(e.wallet || '').toLowerCase() === wallet && (e.kind === 'open_fee' || e.kind === 'hold_fee') && Number(e.msat) > 0) return { ok: true, why: 'a fee from it is in the ledger' };
    }
  } catch (e) {}
  const r = await lndGet('/v1/channels').catch(() => null);
  if (!r || !Array.isArray(r.channels)) return { ok: false, why: 'the channels could not be read just now' };
  for (const c of r.channels) {
    if (String(c.remote_pubkey || '').toLowerCase() !== wallet) continue;
    if (Number(c.total_satoshis_sent || 0) + Number(c.total_satoshis_received || 0) > 0) return { ok: true, why: 'its channel has carried a payment' };
  }
  return { ok: false, why: 'no fee from this wallet yet' };
}
const towerDesk = tower ? towerAdmitLib.createDesk({
  dataDir: DATA_DIR, log: (m) => console.log(m), eligible: towerVoucherEligible,
  sign: async (text) => { const r = await lndPost('/v1/signmessage', { msg: Buffer.from(text, 'utf8').toString('base64') }); return String((r && r.signature) || ''); },
}) : null;
// 0.129.0 (S69, DP "I like this, do it"): THE JOINING DRILL — tower-drill.js. This box, with its own coins, proves
// that ANOTHER provider's tower publishes: a small transaction of its own stands in for an old state, the tower is
// handed the answer, and must publish it by itself within six blocks. Started by a command on the box only
// (`--tower-drill`, 0.129.1 — it spends the operator's coins: two transactions' fees; the Console shows the drills and
// starts nothing); the coins come back to this box's wallet either way.
const { createTowerDrill } = require('./tower-drill');
const towerDrillPost = (endpoint, body) => new Promise((resolve) => {
  let done = false; const finish = (v) => { if (!done) { done = true; resolve(v); } };
  try {
    const u = new url.URL(endpoint); const payload = JSON.stringify(body);
    const rq = https.request({ hostname: u.hostname, port: u.port || 443, path: u.pathname, method: 'POST', timeout: 15000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (rs) => {
      let data = ''; rs.on('data', (c) => { data += c; if (data.length > 65536) rq.destroy(); });
      rs.on('end', () => { let j = null; try { j = JSON.parse(data); } catch (e) {} finish({ status: rs.statusCode, json: j }); });
    });
    rq.on('timeout', () => rq.destroy()); rq.on('error', () => finish(null)); rq.write(payload); rq.end();
  } catch (e) { finish(null); }
});
const towerDrill = TOWER_ENABLED ? createTowerDrill({
  dataDir: DATA_DIR, log: (m) => console.log(m), post: towerDrillPost, chain: towerLnd,
  // 0.130.0: the drill's one-time key is admitted as a wallet's is — this provider vouches for it with its node key
  voucher: async (towerNodeKey, towerKey) => {
    const vsk = crypto.randomBytes(32), vk = require('./schnorr.js').pubkey(vsk).toString('hex');
    const s = await lndPost('/v1/signmessage', { msg: Buffer.from(towerAdmitLib.voucherText(vk), 'utf8').toString('base64') });
    const sig = String((s && s.signature) || ''); if (!sig) return null;
    return { key: vk, issuer: String(LOCAL_PUBKEY || '').toLowerCase(), issuer_sig: sig, use_sig: towerAdmitLib.signUse(vsk, towerNodeKey, towerKey) };
  },
  lnd: {
    fundPsbt: async (b) => lndOrThrow(await lndPost('/v2/wallet/psbt/fund', b), 'FundPsbt'),
    finalizePsbt: async (b) => lndOrThrow(await lndPost('/v2/wallet/psbt/finalize', b), 'FinalizePsbt'),
    estimateFeeSatVb: async (targetConf) => { const r = await lndGet(`/v2/wallet/estimatefee/${Math.max(1, Math.floor(Number(targetConf) || 2))}`).catch(() => null); const kw = Number(r && r.sat_per_kw); return kw > 0 ? kw * 4 / 1000 : null; },
    publish: (hex) => towerLnd.publish(hex),
  },
}) : null;
// the other listed providers whose record or health says they keep a tower — whom this box could drill
async function towerDrillCandidates() {
  const out = [];
  for (const reg of CONFIG.registries) {
    const r = await httpsGetJson(reg + '/lsps'); const l = r && r.json && Array.isArray(r.json.lsps) ? r.json.lsps : null;
    if (!l) continue;
    for (const p of l) { if (!p || p.pubkey === CONFIG.node.pubkey || !/^https:\/\//.test(String(p.endpoint || ''))) continue; out.push({ pubkey: String(p.pubkey), name: String(p.name || ''), endpoint: String(p.endpoint), tower: p.tower || null }); }
    break;
  }
  return out;
}
let towerDrillCands = { at: 0, list: [] };
async function towerDrillStart(pubkey, by) {
  if (!towerDrill) return { ok: false, error: 'the tower is not turned on at this box (the drill needs its block reads)' };
  if (!towerState.watching) return { ok: false, error: 'this box cannot read blocks now: ' + towerState.why };
  const who = String(pubkey || '').trim().toLowerCase();
  const c = (await towerDrillCandidates()).find((x) => x.pubkey === who || String(x.name || '').toLowerCase() === who);   // 0.129.1: by node key or by name
  if (!c) return { ok: false, error: 'that provider is not on the registry\'s list (give its name as listed, or its node key)' };
  try { const rec = await towerDrill.start(c, Number(process.env.TOWER_DRILL_SATS) || 20000); console.log(`[TOWER-DRILL] started by ${by}`); return { ok: true, drill: rec }; }
  catch (e) { console.error(`[TOWER-DRILL] not started (${by}): ${e.message}`); return { ok: false, error: String(e.message || e).slice(0, 240) }; }
}
const towerCapability = () => tower ? Object.assign({}, tower.capability, { offered: towerState.watching, watching: towerState.watching, admit: TOWER_ADMIT, vouchers: true }) : { offered: false };   // 0.130.0: admit = how a key gets in here; vouchers = this provider gives its own wallets theirs
const towerReport = () => ({ drills: towerDrill ? towerDrill.list().slice(-8) : [], drill_candidates: towerDrillCands.list, enabled: TOWER_ENABLED, watching: towerState.watching, why: towerState.why, quota_bytes: TOWER_QUOTA_BYTES, keep_days_silent: TOWER_KEEP_DAYS, poll_s: TOWER_POLL_MS / 1000,
  held: tower ? tower.summary() : null, watch: towerWatch ? towerWatch.summary() : null,
  // 0.130.0: the way in — who vouched for how many keys, what was refused, the vouchers this box gave, the graph read
  admit: towerAdmit ? towerAdmit.summary((k) => tower.usage(k)) : null, vouchers: towerDesk ? towerDesk.summary() : null, graph: { ok: towerGraph.ok, why: towerGraph.why },
  issuer_names: Object.assign({}, ...towerDrillCands.list.map((x) => ({ [x.pubkey]: x.name })), LOCAL_PUBKEY ? { [String(LOCAL_PUBKEY).toLowerCase()]: 'this box' } : {}) });
// The three block reads, tried end to end with the key the adapter holds. Said once in the journal; tried again every
// ten minutes while it fails (LND may still be starting), and the watch begins the moment it passes.
let towerTimer = null;
async function towerBoot() {
  if (!tower) { console.log('[TOWER] off (TOWER_ENABLED is not true) — no penalty transactions are kept on this box'); return; }
  const p = await towerWatch.probe(); towerState.probed_ms = Date.now();
  if (!p.ok) {
    const first = towerState.why !== p.why; towerState.watching = false; towerState.why = p.why;
    if (first) console.error(`[TOWER] NOT WATCHING — the key could not read a block: ${p.why}. Nothing is accepted from wallets until it can (the key needs /chainrpc.ChainKit/GetBestBlock, GetBlockHash and GetBlock — MACAROON.md). Tried again every 10 minutes.`);
    setTimeout(() => { towerBoot().catch(() => {}); }, 600000).unref();
    return;
  }
  towerState.watching = true; towerState.why = ''; towerState.height = p.height;
  if (towerState.registered_offered === false) registerWithRegistry().catch(() => {});   // 0.129.0: the record said "not offered" (it was signed before the block reads were tried) — say it again now
  const h = tower.summary();
  console.log(`[TOWER] key probe: the three block reads answer (best block ${p.height}, ${p.txs} transactions) — WATCHING every ${TOWER_POLL_MS / 1000} s · ${h.items} item(s) held for ${h.wallets} wallet key(s), ${h.bytes} bytes · ${TOWER_QUOTA_BYTES} bytes a wallet key, dropped after ${TOWER_KEEP_DAYS} silent days`);
  // 0.130.0: the way in. Keys held from before stay admitted; the graph read is tried once, on this box's own node.
  if (!towerState.admit_said) {
    towerState.admit_said = true;
    try { towerAdmit.seed(tower.heldKeys()); } catch (e) { console.error(`[TOWER] the admitted keys could not be written: ${e.message}`); }
    await towerNodeCapacity(String(LOCAL_PUBKEY || '').toLowerCase()).catch(() => null);
    const ad = towerAdmit.summary();
    console.log(`[TOWER] the way in: ${TOWER_ADMIT === 'voucher' ? 'BY VOUCHER ONLY' : 'OPEN — a key is taken with or without a voucher (TOWER_ADMIT=voucher requires one)'} · ${ad.admitted} key(s) admitted, ${ad.by_voucher} by voucher · at most ${TOWER_MAX_KEYS} keys and ${TOWER_MAX_BYTES} bytes in all · per vouching provider ${TOWER_ISSUER_MAX_KEYS} keys, ${TOWER_ISSUER_NEW_PER_DAY} new a day`);
    if (TOWER_ISSUER_MIN_CAPACITY_SATS > 0) console.log(towerGraph.ok === true
      ? `[TOWER] key probe: the graph read answers — another provider's vouchers count when this node sees it with at least ${TOWER_ISSUER_MIN_CAPACITY_SATS} sats of public channels (${TOWER_ISSUERS_ALLOW.length} provider(s) named in TOWER_ISSUERS_ALLOW)`
      : `[TOWER] key probe: the graph read did NOT answer (${towerGraph.why || 'LND gave no answer'}) — another provider's vouchers are taken only when it is named in TOWER_ISSUERS_ALLOW (${TOWER_ISSUERS_ALLOW.length} named); the key needs /lnrpc.Lightning/GetNodeInfo (MACAROON.md)`);
  }
  const look = () => towerWatch.poll().then((r) => { if (!r.ok && towerState.why !== r.why) console.error(`[TOWER] a look at the chain failed: ${r.why}`); towerState.why = r.ok ? '' : r.why; if (r.ok && r.height) towerState.height = r.height; }).catch(() => {});
  look(); towerTimer = setInterval(look, TOWER_POLL_MS); towerTimer.unref();
  setInterval(() => { try { tower.sweep(); towerAdmit.forgetSilent(); } catch (e) { console.error(`[TOWER] sweep failed: ${e.message}`); } }, 86400000).unref();
  // 0.129.0: the drills move with the chain (a look a minute); the list of providers that could be drilled, read every ten minutes
  setInterval(() => { towerDrill.tick().catch(() => {}); }, 60000).unref();
  // 0.129.1: a drill is asked for on the box (`--tower-drill`), never from the Console — the request file is read here
  const drillRequest = async () => {
    const file = require('path').join(DATA_DIR, 'tower', 'drill-request');
    let who = ''; try { who = require('fs').readFileSync(file, 'utf8').trim(); } catch (e) { return; }
    try { require('fs').unlinkSync(file); } catch (e) { return; }   // taken once: a request that cannot be removed is not acted on
    if (!who) return;
    console.log(`[TOWER-DRILL] request read from the box: "${who.slice(0, 80)}"`);
    const r = await towerDrillStart(who, 'a command on the box');
    if (!r.ok) console.error(`[TOWER-DRILL] the request was not carried out: ${r.error}`);
  };
  setInterval(() => { drillRequest().catch((e) => console.error(`[TOWER-DRILL] request failed: ${e.message}`)); }, 20000).unref();
  const cands = () => towerDrillCandidates().then((l) => { towerDrillCands = { at: Date.now(), list: l.map((x) => ({ pubkey: x.pubkey, name: x.name, offered: !!(x.tower && x.tower.offered) })) }; }).catch(() => {});
  cands(); setInterval(cands, 600000).unref();
}
// 0.109.0: the Black start page (recover/index.html beside this file), read once; absent = the route answers 404 and the console's health says so
const RECOVER_PAGE = (() => { try { return require('fs').readFileSync(require('path').join(__dirname, 'recover', 'index.html'), 'utf8'); } catch (_) { return null; } })();
const RECOVER_BUILD = RECOVER_PAGE ? ((RECOVER_PAGE.match(/const RECOVER_BUILD = '(v\d+)'/) || [])[1] || 'unknown') : null;
// 0.93.0 (S57): one open copy at a time — sessions registered by a signed my-channels request, kept in memory
const { CopyWatch } = require('./copies');
const copyWatch = new CopyWatch();
// 0.82.0: the Push Key rail. Every dependency is handed over lazily — lndGet/lndPost are consts defined
// further down the file, and the function declarations are hoisted anyway.
// 0.86.0 (S50, DP GO — NWC): the wallet registers each connection's (service key, client key) pair, signed with its
// node key; the relay keeps the encrypted requests for a sleeping phone and wakes it; nothing here reads a request.
// 0.155.0 (S78 Thu 2026-12-17, the operator: "Go. Build and get it done here." — the wallet repo's
// docs/design/nwc/nwc-instant-ok-r6.md): NWC — THE PROVIDER ANSWERS A ZAP AT ONCE. nwc-instant.js holds, in this
// process's memory only, the NWC keys a wallet sent for the connections its user chose, and with them reads and
// answers those apps' zap requests. What it is handed here are READS (LND's invoice decode, the channel list, a route
// query) and the wake. IT IS HANDED NOTHING THAT PAYS, OPENS, CLOSES OR SIGNS A TRANSACTION.
const nwcInstant = createNwcInstant({
  log: (m) => console.log(m),
  decode: (bolt11) => lndGet('/v1/payreq/' + encodeURIComponent(bolt11)),
  walletRoomMsat: async (wallet) => {
    const data = await lndGet('/v1/channels');   // every open channel, active or not: a closed wallet's channels are not active
    if (!data || !Array.isArray(data.channels)) throw new Error('the channel list could not be read');
    let room = 0n;
    for (const c of data.channels) {
      if (String(c.remote_pubkey || '').toLowerCase() !== wallet) continue;
      if (jitFunding.isBlocked(String(c.channel_point || ''))) continue;
      room += walletSideRoomMsat(c);
    }
    return Number(room);
  },
  routeFeeMsat: async ({ payee, amount_sat, route_hints, fee_limit_sat }) => {
    // the route build's own question to LND (the handler of POST /v1/route/build), asked for the zap's payee
    const lndBody = { pub_key: payee, amt: String(amount_sat), fee_limit: { fixed: String(fee_limit_sat) }, use_mission_control: (process.env.ROUTE_BUILD_USE_MC || 'on') !== 'off' };
    if (Array.isArray(route_hints) && route_hints.length > 0) lndBody.route_hints = route_hints;
    return routeFeeSumMsat(await routeBuildWithSynthesis(payee, amount_sat, lndBody, route_hints));
  },
  localPubkey: () => String(LOCAL_PUBKEY || '').toLowerCase(),
  push: (wallet, extra, ttlS) => wakePush(wallet, undefined, 'nwc_zap', extra, ttlS),   // content-free: { t: 'nwc_zap', r: 0|1|2 }
  hasPush: (wallet) => !!(PUSH_ENABLED && pushSubs[String(wallet || '').toLowerCase()]),
  ttlCeilingS: Math.max(60, parseInt(process.env.NWC_REQUEST_TTL_CEILING_S, 10) || 3600),
});
const nwc = createNwc({
  instant: nwcInstant,   // 0.155.0
  dataDir: DATA_DIR, log: (m) => console.log(m),
  sendWakePush: (pk, kind) => wakePush(pk, undefined, kind),   // 0.143.0: the answer with its reason — the [NWC] line says what happened
  authOk: (req) => authOk(req),
  publicHttpsUrl: () => CONFIG.public.https_url,   // a function: CONFIG is built further down
  verifyWalletSig: async (msg, sig) => {
    const r = await lndPost('/v1/verifymessage', { msg: Buffer.from(msg, 'utf8').toString('base64'), signature: sig });
    const m = r ? String(r.message || (r.error && r.error.message) || '') : '';
    if (/permission denied|macaroon|unauthorized/i.test(m)) throw new Error('the key lacks /lnrpc.Lightning/VerifyMessage');
    return String((r && r.pubkey) || '').toLowerCase();
  },
});
// 0.155.0: the wallet's four requests for "answer at once" — INSIDE THE LIGHTNING CONNECTION ONLY: registered here
// and nowhere else (no row in REST142, no web route, no entry in the moved-forms lists), and without `money`, so
// nothing of them is kept by once(). The caller is the connection's key.
lijoxRpc.register('lijox.nwc_instant_key', () => nwcInstant.rpc.key());
lijoxRpc.register('lijox.nwc_instant_set', (caller, params) => nwcInstant.rpc.set(caller.pubkey, params));
lijoxRpc.register('lijox.nwc_instant_list', (caller) => nwcInstant.rpc.list(caller.pubkey));
lijoxRpc.register('lijox.nwc_instant_done', (caller, params) => nwcInstant.rpc.done(caller.pubkey, params));
// 0.113.0 (S63, DP 2026-10-26 — Push item 5, and the sender's wake of item 1): the sender's lock, found as an INCOMING
// HTLC on the sender's OPEN channel (listchannels' pending_htlcs, hash_lock = the push's hash). Answers {ok, chan_point,
// active, expiration_height, height} when it sits there, {ok:false, reason} when no open channel of the sender's carries
// it (closing, closed, or settled already), {error} when LND did not answer. The Push rail refuses a claim without it.
async function pushSenderHtlc(clientPubkey, hashHex) {
  const want = Buffer.from(String(hashHex), 'hex').toString('base64');
  let chans, info;
  try { [chans, info] = await Promise.all([lndGet('/v1/channels'), lndGet('/v1/getinfo')]); } catch (e) { return { error: String(e.message || e) }; }
  if (!chans || !Array.isArray(chans.channels)) return { error: 'listchannels gave no list' };
  for (const c of chans.channels) {
    if (String(c.remote_pubkey || '').toLowerCase() !== String(clientPubkey).toLowerCase()) continue;
    const h = (c.pending_htlcs || []).find((x) => x && x.incoming && x.hash_lock === want);
    if (h) return { ok: true, chan_point: c.channel_point, active: !!c.active, expiration_height: Number(h.expiration_height), height: Number(info && info.block_height), incoming_delta: incomingBroadcastDelta(info && info.version, process.env.LND_INCOMING_BROADCAST_DELTA).delta };   // 0.133.4: the running LND's margin, for the sender's wake
  }
  return { ok: false, reason: 'no open channel of the sender\'s carries this lock' };
}
const pushRail = createPushRail({
  dataDir: DATA_DIR,
  lndGet: (p) => lndGet(p), lndPost: (p, b) => lndPost(p, b),
  deliverToWallet: (args) => deliverToWallet(args), isPeerConnected: (pk) => isPeerConnected(pk),
  sendWakePush: (pk, ms, kind) => sendWakePush(pk, ms, kind), authOk: (req) => authOk(req),   // 0.88.1: the claim window travels; 0.113.0: the kind (push_taken / push_returned to the sender)
  senderHtlc: (pk, h) => pushSenderHtlc(pk, h),   // 0.113.0 (5)
  buildPublicHints: (amt) => lnurlpBuildPublicHints(amt),
  plRecord: (k, f) => plRecord(k, f), leaseTouch: (pk, s) => leaseTouch(pk, s), touchWalletActive: (pk) => touchWalletActive(pk),
  localPubkey: () => LOCAL_PUBKEY, log: (m) => console.log(m),
  walletReceivable: (pk, msat) => walletReceivable(pk, msat),   // 0.83.0: receivability first
  proofCheck: (fields, action, clientPk, recordId) => lnurlpAuthCheck(fields, action, clientPk, recordId),   // 0.116.0 (F4): the node key's proof on the claim routes
  carry: (req, fields) => webFormLib.carry(req, fields),   // 0.140.0: the claim-status read's proof rides the query string — the connection's mark is put on those fields
  webSeen: (x, pk, m) => { if (!webFormLib.callerOf(x)) formCounts.web(pk, m); },   // 0.140.0: lock, void, claim and the claim-status read that came as web requests are counted with their wallet
  lndDelete: (p) => lndRequest('DELETE', p, null),   // 0.116.0 (F6): DeleteCanceledInvoice
});
// 0.133.0 (S70): a payment a wallet sent that was settled or failed here while that wallet is offline — the wake, tied
// to the block at which a channel would go on-chain, and the Console's line. It reads LND and sends pushes; nothing else.
const sentWatch = createSentWatch({
  dataDir: DATA_DIR, log: (m) => console.log(m),
  lndGet: (p) => lndGet(p), lndPost: (p, b) => lndPost(p, b),
  isWalletPeer: (pk) => leaseIsWalletPeer(pk),
  interceptOpen: (k) => !!(htlcInterceptor && htlcInterceptor.isOpen && htlcInterceptor.isOpen(k)),
  sendWakePush: (pk, ms, kind, extra, ttlS) => sendWakePush(pk, ms, kind, extra, ttlS),
  hasPushSub: (pk) => !!pushSubs[String(pk || '').toLowerCase()],
  isPushLock: (h) => { try { return !!pushRail._reg().out[String(h)]; } catch (_) { return false; } },   // the Push rail wakes its own sender first
  incomingDeltaSetting: process.env.LND_INCOMING_BROADCAST_DELTA,   // 0.133.4: the operator's own figure, when LND's differs from the rule in lnd-margins.js
});
setInterval(() => { sentWatch.sweep().catch((e) => console.error(`[SENT-WATCH] sweep: ${e.message}`)); }, 120000).unref();
setTimeout(() => { sentWatch.sweep().catch((e) => console.error(`[SENT-WATCH] sweep: ${e.message}`)); }, 181000).unref();   // 0.133.1: the first read comes as the start's 3-minute grace ends — when the Console says it will
// 0.120.0 (S66 Mon 2026-11-02, DP 23:12 "Go on Phase 1" — LIGHTNING PAYS ON-CHAIN, design v0.6): the rail. The float
// wallet's door opens only when ONCHAIN_PAY_RPC_URL/_USER/_PASS are set; the take-back key from ONCHAIN_PAY_TAKEBACK_SEED;
// without either the rail answers "off" and does nothing (open payments, if any, are named at boot). The notifiers are
// LND's — the spend notifier fires when the spend is IN A BLOCK, which is when B is collected (v0.6 §4, DP 20:43).
const onchainPayCore = (() => { try { return process.env.ONCHAIN_PAY_RPC_URL ? createCoreRpc({ url: process.env.ONCHAIN_PAY_RPC_URL, user: process.env.ONCHAIN_PAY_RPC_USER, pass: process.env.ONCHAIN_PAY_RPC_PASS }) : null; } catch (e) { console.error(`[ONCHAIN-PAY] float wallet door: ${e.message}`); return null; } })();
const onchainPay = createOnchainPayRail({
  dataDir: DATA_DIR, env: process.env, log: (m) => console.log(m),
  lndGet: (p) => lndGet(p), lndPost: (p, b) => lndPost(p, b),
  coreRpc: onchainPayCore,
  watchConf: ({ txid, numConfs, script, heightHint }, cb) => {
    try {
      // chainrpc wants the txid in internal byte order (the display txid reversed); 0.120.2: and the output's script — required; 0.120.3: and a height hint > 0 — required (LND's txnotifier)
      return subscribeConfirmations(tataraNotifier(), { txid: Buffer.from(txid, 'hex').reverse(), script: script || Buffer.alloc(0), numConfs: numConfs || 1, heightHint: heightHint || 0 },
        (ev) => { if (ev.conf) cb({ height: Number(ev.conf.block_height) || 0 }); }, `OnchainPayConf:${txid.slice(0, 8)}…`);
    } catch (e) { console.error(`[ONCHAIN-PAY] confirmation stream for ${txid.slice(0, 12)}… could not be opened: ${e.message}`); return null; }
  },
  watchSpend: ({ txid, vout, script, heightHint }, cb) => {
    try {
      const hash = Buffer.from(txid, 'hex').reverse();
      return subscribeSpend(tataraNotifier(), { outpoint: { hash, index: vout }, script: script || Buffer.alloc(0), heightHint: heightHint || 0 },   // 0.120.2: the output's script — required; 0.120.3: the height hint — required
        (ev) => { if (ev.spend) cb({ spending_txid: Buffer.from(ev.spend.spending_tx_hash).reverse().toString('hex'), height: Number(ev.spend.spending_height) || 0, raw_hex: ev.spend.raw_spending_tx ? Buffer.from(ev.spend.raw_spending_tx).toString('hex') : '' }); },
        `OnchainPaySpend:${txid.slice(0, 8)}…:${vout}`);
    } catch (e) { console.error(`[ONCHAIN-PAY] spend stream for ${txid.slice(0, 12)}…:${vout} could not be opened: ${e.message}`); return null; }
  },
  sendWakePush: (pk, ms, kind) => sendWakePush(pk, ms, kind),
  proofCheck: (fields, action, clientPk, recordId) => lnurlpAuthCheck(fields, action, clientPk, recordId),
  carry: (req, fields) => webFormLib.carry(req, fields),   // 0.139.0: the status read's proof rides the query string — the connection's mark is put on those fields
  webSeen: (body, pk, m) => { if (!webFormLib.callerOf(body)) formCounts.web(pk, m); },   // 0.139.0: a quote that came as a web request is counted with its wallet
  plRecord: (k, f) => plRecord(k, f), leaseTouch: (pk, s) => leaseTouch(pk, s), localPubkey: () => LOCAL_PUBKEY,
  network: 'bc',   // mainnet addresses — the UM890's chain (CONFIG is defined further down; the adapter has no testnet mode)
});
// 0.157.0 (S78 Wed 2026-12-23 — the operator's words: 12-20 "the node provides a new invoice to the wallet to pay … the
// Node … receives the full amount and turns around and pays the original … PoS in a single amount" / "3. Build it.
// Agreed."; 12-22 "I agree with #3 fee proposal"; the wallet repo's docs/design/payments-in-parts/
// whole-via-provider-r1.md): A CODE THAT TAKES NO SHARDS — THIS PROVIDER PAYS IT WHOLE (whole.js). A hold invoice of
// this box's LND on the payee's own payment hash, for the amount plus the fee; paid by the wallet in shards; the
// payee's invoice then paid in ONE piece inside the route fee quoted; its preimage settles the hold invoice. Off
// unless WHOLE_ENABLED=true. It needs no LND call this box's key does not already have (MACAROON.md).
const whole = createWholeRail({
  dataDir: DATA_DIR, env: process.env, log: (m) => console.log(m),
  lndGet: (p) => lndGet(p), lndPost: (p, b) => lndPost(p, b), lndDelete: (p) => lndRequest('DELETE', p, null),
  proofCheck: (fields, action, clientPk, recordId) => lnurlpAuthCheck(fields, action, clientPk, recordId),
  carry: (req, fields) => webFormLib.carry(req, fields),
  webSeen: (body, pk, m) => { if (!webFormLib.callerOf(body)) formCounts.web(pk, m); },
  plRecord: (k, f) => plRecord(k, f), leaseTouch: (pk, s) => leaseTouch(pk, s), localPubkey: () => LOCAL_PUBKEY,
  advertisedPpm: () => CONFIG.node.fee_ppm,
});
// 0.159.0 (S78 Thu 2026-12-24 — the operator's words: 12-20 "a wallet user option to collapse multiple channels with a
// Provider into a single channel"; 12-24 "Agreed to build into an existing channel and at the same time build into a
// new channel now, too. … should default to on."; the wallet repo's docs/design/channels/merge-channels-r4.md): SEVERAL
// CHANNELS WITH THIS PROVIDER, MADE INTO ONE (merge.js). A hold invoice of this box's LND on a hash whose preimage only
// the wallet holds, paid by the wallet out of the channels that are to close; then ONE payment to the wallet on the
// same hash through ONE channel — the one that stays, or one opened for it — by deliverToWallet with `only`. The
// wallet's take gives the preimage that settles the hold invoice. This box closes nothing: the wallet does. On unless
// MERGE_ENABLED=false. It needs no LND call this box's key does not already have (MACAROON.md).
async function mergeCanOpen(client, sizeSats) {
  if (jitGuard.halted()) return { ok: false, reason: 'this provider is not opening channels right now' };
  if (jitGuard.walletBlocked(client)) return { ok: false, reason: 'this provider is not opening channels for this wallet right now' };
  if (deliverOpening.has(client)) return { ok: false, reason: 'a channel with this wallet is opening' };
  if (!(await jitReserveOk(sizeSats + deliverReservedFundingSats(), 'merge'))) return { ok: false, reason: 'this provider cannot fund a channel of this size right now' };
  return { ok: true };
}
// LND's pending channels with this wallet, counted by kind — a list LND cannot give throws. 0.160.0: by kind, because
// only a channel THIS BOX is opening keeps a merge waiting (merge.js pendingOf). An opening is this box's unless LND
// says the other side started it.
async function mergePendingWithPeer(pubkey) {
  const pk = String(pubkey || '').toLowerCase();
  const r = await lndGet('/v1/channels/pending');
  if (!r || typeof r !== 'object' || r.message) throw new Error('the pending channels could not be read');
  const of = (list) => (Array.isArray(list) ? list : []).filter((x) => String((x.channel && x.channel.remote_node_pub) || '').toLowerCase() === pk);
  const opening = of(r.pending_open_channels);
  const byWallet = opening.filter((x) => String(x.channel.initiator || '') === 'INITIATOR_REMOTE').length;
  return { opening_by_provider: opening.length - byWallet, opening_by_wallet: byWallet,
    closing: of(r.waiting_close_channels).length + of(r.pending_force_closing_channels).length + of(r.pending_closing_channels).length };
}
const merge = createMergeRail({
  dataDir: DATA_DIR, env: process.env, log: (m) => console.log(m),
  lndGet: (p) => lndGet(p), lndPost: (p, b) => lndPost(p, b),
  proofCheck: (fields, action, clientPk, recordId) => lnurlpAuthCheck(fields, action, clientPk, recordId),
  carry: (req, fields) => webFormLib.carry(req, fields),
  webSeen: (body, pk, m) => { if (!webFormLib.callerOf(body)) formCounts.web(pk, m); },
  plRecord: (k, f) => plRecord(k, f), leaseTouch: (pk, s) => leaseTouch(pk, s), localPubkey: () => LOCAL_PUBKEY,
  deliver: (a) => deliverToWallet(a),
  roomMsat: (c) => channelRoomMsat(c), blocked: (cp) => jitFunding.isBlocked(cp),
  openFeeMsat: (amountMsat, client) => channelOpenFeeMsat(amountMsat, client),
  sizeForMsat: computeChannelSizeSats, maxChannelSats: () => CONFIG.channel.max_sats,   // the ONE sizing law, asked what size an amount needs — the merge opens nothing itself
  canOpen: (client, sizeSats) => mergeCanOpen(client, sizeSats),
  feeRateSatVb: async () => { const r = await lndGet('/v2/wallet/estimatefee/6').catch(() => null); const kw = Number(r && r.sat_per_kw); return kw > 0 ? Math.max(1, Math.ceil(kw * 4 / 100) / 10) : null; },
  pendingWithPeer: (pk) => mergePendingWithPeer(pk), peerConnected: (pk) => isPeerConnected(pk),
  hashInUse: (h) => !!lnurlpEntryByHash(h),
});
// 0.72.0 (S45 #10): the PL engine — fee ledger + daily snapshots (pl.js). Created
// at boot next to the console; the fee-realization points below write through
// plRecord, which is a no-op until then.
let plEngine = null;
function plRecord(kind, fields) { try { if (plEngine) plEngine.record(kind, fields); } catch (_) {} }
try { require('fs').mkdirSync(TAPES_DIR, { recursive: true }); } catch (e) {}
const _tdRate = new Map();
function tdRateLimited(ip) {
  const now = Date.now();
  let e = _tdRate.get(ip);
  if (!e || now > e.resetAt) { e = { n: 0, resetAt: now + 3600000 }; _tdRate.set(ip, e); }
  e.n += 1;
  return e.n > 20;
}
// \u2500\u2500 v0.44.0 (S32): TELEMETRY METER \u2014 the LSP stops expecting after a while.
// Telemetry is the wallet's choice (page v464 switch, purely client-side).
// The box meters per-pubkey tape recency; silent > TELEMETRY_DARK_MS marks
// the wallet telemetry-dark with ONE journal line, then silence \u2014 no
// nagging, no buffers, no bandwidth spent expecting. A tape re-lights it.
const TELEMETRY_DARK_MS = parseInt(process.env.LIJ_TELEMETRY_DARK_MS || String(24 * 3600 * 1000), 10);
const telemetryMeter = new Map();  // pk -> { lastAt, dark }
function telemetrySeen(pk) {
  const e = telemetryMeter.get(pk) || { lastAt: 0, dark: false };
  if (e.dark) console.log('[TelemetryMeter] ' + pk.slice(0, 16) + '\u2026 re-lit \u2014 tape after dark');
  e.lastAt = Date.now(); e.dark = false;
  telemetryMeter.set(pk, e);
}
setInterval(() => {
  const now = Date.now();
  for (const [pk, e] of telemetryMeter) {
    if (!e.dark && now - e.lastAt > TELEMETRY_DARK_MS) {
      e.dark = true;
      console.log('[TelemetryMeter] ' + pk.slice(0, 16) + '\u2026 telemetry dark >'
        + Math.round(TELEMETRY_DARK_MS / 3600000) + 'h \u2014 expectation released');
    }
  }
}, 3600000);

// 0.115.0 (S63, Kimi round 2 F17 — DP "256MiB total with the oldest past 30 days deleted first"): the tape store is
// bounded. At the cap, the oldest tapes PAST keepMs are unlinked first (oldest first) until the new tape fits; a tape
// younger than keepMs is never deleted — a store full of young tapes refuses the drop. Pure: dir, caps, now in; the
// verdict out. The file name's leading number is the tape's write time.
const TAPES_MAX_BYTES = parseInt(process.env.TAPES_MAX_BYTES || String(256 * 1024 * 1024), 10) || 256 * 1024 * 1024;
const TAPES_KEEP_DAYS = parseInt(process.env.TAPES_KEEP_DAYS || '30', 10) || 30;
function tapesSweep(dir, incomingBytes, maxBytes, keepMs, nowMs) {
  const fs = require('fs'), path = require('path');
  let files = [];
  try { files = fs.readdirSync(dir); } catch (_) { return { ok: true, total: 0, unlinked: 0 }; }
  const rows = [];
  let total = 0;
  for (const f of files) {
    let st; try { st = fs.statSync(path.join(dir, f)); } catch (_) { continue; }
    if (!st.isFile()) continue;
    const t = parseInt(f.split('-')[0], 10);
    rows.push({ f, size: st.size, at: Number.isFinite(t) ? t : st.mtimeMs });
    total += st.size;
  }
  let unlinked = 0;
  if (total + incomingBytes > maxBytes) {
    rows.sort((a, b) => a.at - b.at);   // the oldest first
    for (const r of rows) {
      if (total + incomingBytes <= maxBytes) break;
      if (nowMs - r.at < keepMs) break;   // the rest are younger — never deleted
      try { fs.unlinkSync(path.join(dir, r.f)); total -= r.size; unlinked += 1; } catch (_) {}
    }
  }
  return { ok: total + incomingBytes <= maxBytes, total, unlinked };
}
// 0.143.0 (found 2026-11-20: "the tape store is at its 256 MiB cap"): WHAT THE STORE
// HOLDS, AND THE ROOM A NEW TAPE CAN STILL GET. Once the store has filled it sits at its cap by design: each new tape
// pushes out tapes past the keep window, just enough to fit. That is routine. What is not routine is the store
// running out of tapes past the window — then the NEW tape is refused (507) and is kept nowhere on this box. The room
// = the free bytes + the bytes held by tapes past the window; it is exactly what tapesSweep can give (tapes-cap.test).
// Nothing here deletes: the rule for what is deleted stays the operator's of 0.115.0. Pure: dir, caps, now in.
function tapesState(dir, maxBytes, keepMs, nowMs) {
  const fs = require('fs'), path = require('path');
  const out = { count: 0, total: 0, oldest_at: 0, newest_at: 0, past_keep_count: 0, past_keep_bytes: 0, room_bytes: maxBytes };
  let files = [];
  try { files = fs.readdirSync(dir); } catch (_) { return out; }
  for (const f of files) {
    let st; try { st = fs.statSync(path.join(dir, f)); } catch (_) { continue; }
    if (!st.isFile()) continue;
    const t = parseInt(f.split('-')[0], 10);
    const at = Number.isFinite(t) ? t : st.mtimeMs;
    out.count += 1; out.total += st.size;
    if (!out.oldest_at || at < out.oldest_at) out.oldest_at = at;
    if (at > out.newest_at) out.newest_at = at;
    if (nowMs - at >= keepMs) { out.past_keep_count += 1; out.past_keep_bytes += st.size; }
  }
  out.room_bytes = Math.max(0, maxBytes - out.total) + out.past_keep_bytes;
  return out;
}
const tapesRefused = { n: 0, last_ms: 0 };   // since this start
let _tapesStateAt = 0, _tapesStateVal = null;
function tapesStateNow(fresh) {   // the Console asks every few seconds; the folder is read at most once a minute for it
  const n = Date.now();
  if (fresh || !_tapesStateVal || n - _tapesStateAt > 60000) { _tapesStateVal = tapesState(TAPES_DIR, TAPES_MAX_BYTES, TAPES_KEEP_DAYS * 86400000, n); _tapesStateAt = n; }
  return _tapesStateVal;
}
function tapesRoomWords(st) {
  const mib = (b) => (b / 1048576).toFixed(b < 10485760 ? 1 : 0);
  return `room a new tape can still get: ${mib(st.room_bytes)} MiB (${mib(Math.max(0, TAPES_MAX_BYTES - st.total))} free + ${mib(st.past_keep_bytes)} held by ${st.past_keep_count} tape(s) older than ${TAPES_KEEP_DAYS} days)`;
}
function tapesNote(sw, pk) {
  if (sw.ok && !sw.unlinked) return;
  const st = tapesStateNow(true), mib = (b) => Math.round(b / 1048576);
  if (sw.unlinked) console.log(`[TapeDrop] the store is at its cap (${mib(TAPES_MAX_BYTES)} MiB) \u2014 ${sw.unlinked} tape(s) older than ${TAPES_KEEP_DAYS} days deleted to make room, as set; ${tapesRoomWords(st)}`);
  if (!sw.ok) {
    tapesRefused.n += 1; tapesRefused.last_ms = Date.now();
    console.warn(`[TapeDrop] STORE FULL \u2014 the tape from ${pk.slice(0, 16)}\u2026 was REFUSED and is not kept: ${mib(sw.total)} MiB of ${mib(TAPES_MAX_BYTES)} held, every tape younger than ${TAPES_KEEP_DAYS} days (those are never deleted). Refused since this start: ${tapesRefused.n}. The two settings that decide: TAPES_MAX_BYTES, TAPES_KEEP_DAYS`);
  }
}
function tapeStoreReport() {
  const st = tapesStateNow(false);
  return { count: st.count, bytes: st.total, cap_bytes: TAPES_MAX_BYTES, keep_days: TAPES_KEEP_DAYS, oldest_ms: st.oldest_at, past_keep_count: st.past_keep_count, past_keep_bytes: st.past_keep_bytes, room_bytes: st.room_bytes, refused: tapesRefused.n, refused_last_ms: tapesRefused.last_ms };
}
setTimeout(() => { try { const st = tapesStateNow(true); console.log(`[TapeDrop] the tape store: ${st.count} tape(s), ${Math.round(st.total / 1048576)} MiB of ${Math.round(TAPES_MAX_BYTES / 1048576)}` + (st.oldest_at ? `, the oldest ${Math.floor((Date.now() - st.oldest_at) / 86400000)} days old` : '') + ` \u2014 ${tapesRoomWords(st)}` + (st.room_bytes < 16 * 1048576 ? ' \u2014 LOW: when it reaches 0 a new tape is refused' : '')); } catch (e) {} }, 7000);
// 0.119.0 (S64, Kimi round 2 F24 — engine v358 / page v1074): a tape is evidence filed under a wallet's key. Until now
// the only check was that the claimed pubkey was a connected peer — any connected peer could file a tape under any other
// connected wallet's key. A page from v1074 sends the tape as TEXT (tape_json) with the node key's proof over
// "tapedrop:<tape_id>:<sha256 hex of that text>" (lnurlpAuthCheck, the 0.112.0 digest); the file holds that text. An
// older page's unsigned drop is still taken this one release, through the old peer check, and its file is named
// `claimed-…` so a reader knows the attribution was never proven; 0.120.0 refuses unsigned drops.
function tapedropRecordId(tapeId, tapeJson) {
  return 'tapedrop:' + String(tapeId) + ':' + crypto.createHash('sha256').update(String(tapeJson), 'utf8').digest('hex');
}
async function handleTapeDrop(req, res, ip) {
  const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (tdRateLimited(ip)) return reply(429, { ok: false, code: 'RATE_LIMITED' });
  let b;
  try { b = await readBody(req); } catch (e) { return reply(400, { ok: false, code: 'BAD_JSON' }); }
  const pk = String(b.client_pubkey || '').toLowerCase();
  if (!/^[0-9a-f]{66}$/.test(pk)) return reply(400, { ok: false, code: 'BAD_FIELDS' });
  const id8 = String(b.tape_id || Date.now()).replace(/[^0-9a-zA-Z_-]/g, '').slice(0, 24) || String(Date.now());
  let payload, proven = false;
  if (typeof b.tape_json === 'string' || b.node_pubkey || b.signature) {
    if (typeof b.tape_json !== 'string') return reply(400, { ok: false, code: 'BAD_FIELDS', field: 'tape_json' });
    if (b.tape_json.length > 262144) return reply(413, { ok: false, code: 'TOO_LARGE' });
    const auth = lnurlpAuthCheck(b, 'tapedrop', pk, tapedropRecordId(id8, b.tape_json));
    if (!auth.ok) return reply(auth.status, { ok: false, code: auth.code });
    try { JSON.parse(b.tape_json); } catch (e) { return reply(400, { ok: false, code: 'BAD_JSON', field: 'tape_json' }); }
    payload = b.tape_json; proven = true;
  } else {
    const peers = await peersConnectedSet();
    if (!peers.has(pk)) return reply(403, { ok: false, code: 'PUBKEY_NOT_CONNECTED' });
    payload = JSON.stringify(b.tape || b);
    if (payload.length > 262144) return reply(413, { ok: false, code: 'TOO_LARGE' });
  }
  const fname = require('path').join(TAPES_DIR, (proven ? '' : 'claimed-') + Date.now() + '-' + id8 + '.json');
  const sw = tapesSweep(TAPES_DIR, Buffer.byteLength(payload), TAPES_MAX_BYTES, TAPES_KEEP_DAYS * 86400000, Date.now());   // 0.115.0 (F17)
  tapesNote(sw, pk);   // 0.143.0: the journal line for a routine sweep or a refusal, each with the room left; the refusals are counted
  if (!sw.ok) return reply(507, { ok: false, code: 'TAPES_FULL' });
  try { require('fs').writeFileSync(fname, payload); } catch (e) { return reply(500, { ok: false, code: 'WRITE_FAILED' }); }
  let digest = '';
  try {
    const t = proven ? JSON.parse(payload) : (b.tape || b);
    digest = ' reason=' + String((t.reason || '')).slice(0, 60) + ' events=' + ((t.tape && t.tape.events) ? t.tape.events.length : '?') + ' tip=' + JSON.stringify((t.tape && t.tape.bridge_tip) || null);
  } catch (e) {}
  console.log('[TapeDrop] ' + pk.slice(0, 16) + '\u2026 \u2192 ' + fname.split('/').pop() + digest + (proven ? '' : ' (unsigned — attribution claimed, not proven; refused from 0.120.0)'));
  try { telemetrySeen(pk); } catch (e) {}  // v0.44.0: meter the expectation
  return reply(200, { ok: true });
}

async function handleOpenIntent(req, res, path, method, ip, viaConn) {
  const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (method === 'POST' && path === '/openintent') {
    if (oiRateLimited(ip)) return reply(429, { ok: false, code: 'RATE_LIMITED' });
    let b;
    try { b = await readBody(req); } catch (e) { return reply(400, { ok: false, code: 'BAD_JSON' }); }
    const id = String(b.intent_id || '').slice(0, 64);
    const pk = String(b.client_pubkey || '').toLowerCase();
    const amt = Number(b.amount_sats);
    if (!id || !/^[0-9a-f]{66}$/.test(pk) || !(amt > 0) || !b.sig) return reply(400, { ok: false, code: 'BAD_FIELDS' });
    if (!viaConn) { try { formCounts.web(pk, 'lijox.openintent'); } catch (_) {} }   // 0.141.0 (F3b): this request has a form inside the connection
    if (openIntents[id]) {
      const st0 = await openIntentObserve(openIntents[id]);
      return reply(200, { ok: true, state: st0.state, funding_txid: st0.funding_txid || null, expiry_ms: openIntents[id].expiry_ms });
    }
    // Possession gate (v1): the claimed pubkey must be a live peer NOW.
    // HARDENING INSERTION POINT: signrpc.VerifyMessage(canonical, sig, pk)
    // replaces/augments this gate when the grpc wrapper grows the signer
    // service — the sig is recorded below either way for audit.
    const peers = await peersConnectedSet();
    if (!peers.has(pk)) return reply(403, { ok: false, code: 'PUBKEY_NOT_CONNECTED' });
    const expiry = Math.min(Number(b.expiry_ms) || 0, Date.now() + 7 * 86400000) || (Date.now() + 86400000);
    openIntents[id] = {
      v: 1, intent_id: id, client_pubkey: pk, amount_sats: amt,
      fee_rate_sat_vb: Number(b.fee_rate_sat_vb) || 0,
      created_ms: Number(b.created_ms) || Date.now(),
      expiry_ms: expiry,
      sig: String(b.sig).slice(0, 300),
      first_seen_ms: Date.now(), last_state: 'RECEIVED', funding_txid: null,
    };
    openIntentsSave();
    console.log('[OpenIntent] RECEIVED id=' + id.slice(0, 12) + '\u2026 pubkey=' + pk.slice(0, 16) + '\u2026 amt=' + amt);
    return reply(200, { ok: true, state: 'RECEIVED', expiry_ms: expiry });
  }
  if (method === 'GET' && path.startsWith('/openintent/')) {
    const id = path.slice('/openintent/'.length).slice(0, 64);
    const rec = openIntents[id];
    if (!rec) return reply(404, { ok: false, code: 'UNKNOWN_INTENT' });
    const st = await openIntentObserve(rec);
    return reply(200, { ok: true, state: st.state, funding_txid: st.funding_txid || null, expiry_ms: rec.expiry_ms });
  }
  return reply(404, { ok: false, code: 'NOT_FOUND' });
}
setInterval(function () {
  stampLoop('intent_prune', 3600000);
  const cut = Date.now() - 48 * 3600000;
  let n = 0;
  for (const idr of Object.keys(openIntents)) {
    const r = openIntents[idr];
    if (Number(r.expiry_ms || 0) < cut && r.last_state !== 'CONFIRMED') { delete openIntents[idr]; n++; }
  }
  if (n) { openIntentsSave(); console.log('[OpenIntent] pruned ' + n + ' stale intent(s)'); }
}, 3600000);

const {
  makeLightningClient,
  makeChainNotifierClient,
  makeWalletKitClient,
  makeRouterClient,
  makeLightningOpenChannelClient,
  subscribeSpend,   // 0.103.0: the channel watch's spend streams
  subscribeConfirmations,   // 0.120.0: the lock's confirmation (Lightning pays on-chain)
  subscribeHtlcInterceptor,
  openChannelSync,
  openChannelHeld,   // 0.124.0: the streaming open with the PSBT shim — the held funding
  sendToRouteV2,
} = require('./lnd-grpc');

// v0.19: LSP channel registry for Phase 1c (seed-only wallet recovery).
// Wallets POST signed channel records here so they can be retrieved by signed
// challenge after total local-state loss. Auth is intrinsic (secp256k1
// signature over a single-use nonce); these routes are PUBLIC -- they dispatch
// BEFORE the authOk gate in the http.createServer handler.
// v0.18.7: reverted to in-memory MemoryChannelStore. SqliteChannelStore is
// still exported from registry.js for future use but NOT loaded here (we want
// to isolate whether the native `better-sqlite3` load is the trigger for
// today's openChannelSync wire-format failures). Records do NOT survive
// adapter restart; persistence is deferred until a non-conflicting backend
// is identified.
const {
  makeRegistryRouter,
  NonceStore: RegistryNonceStore,
  MemoryChannelStore: RegistryMemoryChannelStore,
  buildSignedMessage: registryBuildSignedMessage,
  verifySignature: registryVerifySignature,
  pushSubscriptionRecordId,   // 0.119.0 (F13)
  NONCE_LENGTH: REGISTRY_NONCE_LENGTH,
} = require('./registry');

// ── Config ────────────────────────────────────────────────────────────────────

// 0.69.0 (S44, DP GO): THE CHANNEL-OPENING FEE knobs — rail-neutral names.
// fee = max(CHANNEL_OPEN_FEE_MIN_SATS, ceil(amount × CHANNEL_OPEN_FEE_PPM / 1e6))
// × per-wallet escalator × scarcity multiplier, for EVERY channel open on
// every rail. Defaults 100 sats / 100 ppm (0.01 %): "100 sats for opens up to
// 1,000,000 sats, then 0.01 % above". Deprecated names still load:
// LSPS2_VAR_FEE_PPM → ppm; LSPS2_VAR_MIN_FEE_MSAT → floor (msat).
// LSPS2_CHANNEL_OPEN_FEE_SATS is IGNORED — the fixed bolt11 path used to
// charge it flat, outside the law; now every rail charges the one function.
function openFeePpmFromEnv() {
  if (process.env.CHANNEL_OPEN_FEE_PPM !== undefined) return parseInt(process.env.CHANNEL_OPEN_FEE_PPM, 10);
  if (process.env.LSPS2_VAR_FEE_PPM !== undefined) {
    console.warn('[Config] LSPS2_VAR_FEE_PPM is deprecated — rename it CHANNEL_OPEN_FEE_PPM (same meaning: the % part of the channel-opening fee, in ppm)');
    return parseInt(process.env.LSPS2_VAR_FEE_PPM, 10);
  }
  return 100;
}
function openFeeMinMsatFromEnv() {
  if (process.env.CHANNEL_OPEN_FEE_MIN_SATS !== undefined) return parseInt(process.env.CHANNEL_OPEN_FEE_MIN_SATS, 10) * 1000;
  if (process.env.LSPS2_VAR_MIN_FEE_MSAT !== undefined) {
    console.warn('[Config] LSPS2_VAR_MIN_FEE_MSAT is deprecated — rename it CHANNEL_OPEN_FEE_MIN_SATS (in SATS: the floor of the channel-opening fee)');
    return parseInt(process.env.LSPS2_VAR_MIN_FEE_MSAT, 10);
  }
  return 100000;
}
if (process.env.LSPS2_CHANNEL_OPEN_FEE_SATS !== undefined) {
  console.warn('[Config] LSPS2_CHANNEL_OPEN_FEE_SATS is IGNORED since 0.69.0 — the opening fee on every rail is max(CHANNEL_OPEN_FEE_MIN_SATS, CHANNEL_OPEN_FEE_PPM × amount); delete the line');
}
// 0.90.0 (S54, DP 2026-10-04 10:19): settings no longer read — named at boot so a stale line cannot pass for a live one.
const RETIRED_0900 = {
  JIT_FEE_FREE_OPENS: 'the open fee ladder JIT_FEE_LADDER_SATS', JIT_FEE_STEP_PCT: 'the open fee ladder JIT_FEE_LADDER_SATS',
  LSPS2_CHANNEL_BUFFER_SATS: 'the JIT grant JIT_GRANT_BASE_SATS / _BONUS_PCT / _BONUS_FROM_SATS / _CEILING_SATS',
  LSPS2_CHANNEL_ROOM_PCT: 'the JIT grant JIT_GRANT_BASE_SATS / _BONUS_PCT / _BONUS_FROM_SATS / _CEILING_SATS',
};
const RETIRED_0900_SET = Object.keys(RETIRED_0900).filter((n) => process.env[n] !== undefined && String(process.env[n]).trim() !== '');
for (const n of RETIRED_0900_SET) console.warn(`[Config] ${n} is IGNORED since 0.90.0 — replaced by ${RETIRED_0900[n]}; comment the line out`);
// 0.118.0 (S63, Phase C — docs/design/routes/phase-c-r1.md §4.4): the registry has two doors (the box's direct door,
// registry.lightninginajar.xyz, and the worker on Cloudflare), kept level by a mirror. This box enrolls at EVERY registry
// listed — LIJOX_REGISTRIES, comma-separated, the first the one it reads; LIJOX_REGISTRY (one address) is read as a
// one-entry list. Empty = registry-free (v0.47 Q3). Trailing slashes dropped; repeats dropped.
const REGISTRIES_FROM_ENV = (() => {
  const raw = String(process.env.LIJOX_REGISTRIES || process.env.LIJOX_REGISTRY || '');
  const out = [];
  for (const s of raw.split(',')) { const u = s.trim().replace(/\/+$/, ''); if (u && !out.includes(u)) out.push(u); }
  return out;
})();
const CONFIG = {
  lnd: {
    endpoint:      process.env.LND_ENDPOINT  || 'https://localhost:8080',
    peer_host:     process.env.LND_PEER_HOST || 'localhost',
    peer_port:     parseInt(process.env.LND_PEER_PORT || '9735'),
    macaroon:      process.env.LIJ_ADAPTER_MACAROON_HEX || '',
    // v0.6: gRPC for streaming RPCs (REST gateway hangs on streams in this LND build)
    grpc_endpoint: process.env.LND_GRPC_ENDPOINT || 'localhost:10009',
    tls_cert_path: process.env.LND_TLS_CERT_PATH || `${os.homedir()}/.lnd/tls.cert`,
    // 0.95.0 (D3): when set, REST calls check LND's certificate against this file; empty = no check (LND local)
    rest_ca_path:  (process.env.LND_REST_CA_PATH || '').trim(),
  },
  adapter: {
    port:    parseInt(process.env.ADAPTER_PORT  || '7000'),
    ws_port: parseInt(process.env.WS_PROXY_PORT || '7001'),
    secret:  process.env.ADAPTER_SECRET || '',
  },
  registries: REGISTRIES_FROM_ENV,              // 0.118.0 (Phase C): every door of the registry this box enrolls at
  registry: REGISTRIES_FROM_ENV[0] || '',       // v0.47 (Q3): registries are OPTIONAL — empty = enroll nowhere; 0.118.0: the first of the list (the one read)
  node: {
    pubkey:  process.env.NODE_PUBKEY || '',
    host:    process.env.NODE_HOST   || '',
    name:    process.env.NODE_NAME   || 'LIJOX Node',
    fee_ppm: parseInt(process.env.FEE_PPM || '1000'),
  },
  channel: {
    size_sats: parseInt(process.env.CHANNEL_SIZE_SATS || '500000'),
    push_sats: parseInt(process.env.PUSH_SATS         || '250000'),
    min_sats:  parseInt(process.env.MIN_CHANNEL_SATS  || '100000'),
    max_sats:  parseInt(process.env.MAX_CHANNEL_SATS  || '2000000'),
    // v0.18.5: reserve_sat applied to JIT channels opened by this LSP to a
    // browser wallet. Percent of channel capacity. Default 0 → wallet can
    // spend the full receive amount. Set higher (e.g. 1) only if you have a
    // specific reason to demand a wallet-side reserve. LND honors 0 down to
    // dust_limit_satoshis.
    jit_channel_reserve_percent: parseInt(process.env.JIT_CHANNEL_RESERVE_PERCENT || '0'),
  },
  security: {
    rate_limit_requests:  parseInt(process.env.RATE_LIMIT_REQUESTS   || '3'),
    rate_limit_window_ms: parseInt(process.env.RATE_LIMIT_WINDOW_MS  || '3600000'),
    // v0.18.5: separate, looser rate limit for admin endpoints
    // (/admin/registry/channels, etc.) so operator inspection doesn't share
    // the 3/hour channel-open limit. 60/min default.
    admin_rate_limit_requests:  parseInt(process.env.ADMIN_RATE_LIMIT_REQUESTS  || '60'),
    admin_rate_limit_window_ms: parseInt(process.env.ADMIN_RATE_LIMIT_WINDOW_MS || '60000'),
    // 0.96.0 (S58, proposal 1): my-channels and recover-close — their own limits, never the channel-open's 3 an hour.
    // Per address (before LND checks the signature; many phones can share one address), then per node key (after).
    wallet_check_ip_requests:   parseInt(process.env.WALLET_CHECK_IP_REQUESTS   || '120'),
    wallet_check_ip_window_ms:  parseInt(process.env.WALLET_CHECK_IP_WINDOW_MS  || '600000'),
    my_channels_key_requests:   parseInt(process.env.MY_CHANNELS_KEY_REQUESTS   || '60'),
    recover_close_key_requests: parseInt(process.env.RECOVER_CLOSE_KEY_REQUESTS || '10'),
    wallet_check_key_window_ms: parseInt(process.env.WALLET_CHECK_KEY_WINDOW_MS || '3600000'),
    // v0.18.5: SqliteChannelStore DB file path.
    registry_db_path:     process.env.REGISTRY_DB_PATH || require('path').join(DATA_DIR, 'registry.db'),  // v0.48 (D1)
    ws_allowed_origins:   (process.env.WS_ALLOWED_ORIGINS || '')  // v0.47: REQUIRED (checked at startup)
                            .split(',').map(o => o.trim()).filter(Boolean),
  },
  // v0.5: chain bridge subsystem on/off switch (defaults enabled)
  chain_bridge: {
    enabled: (process.env.CHAIN_BRIDGE_ENABLED || 'true').toLowerCase() !== 'false',
  },
  // v0.21 LEASE (S25 item 0 == the Line-3 lease, LSP side): connection-
  // based channel expiry. "Heard from" = an authenticated peer connection
  // (DP-ratified recovery doctrine); the PWA cannot connect in the
  // background, so every reestablish IS a user touch. After ttl days
  // unheard-from, the LSP force-closes; the terminus pin pays the user's
  // balance to their m/84 tree directly (recovery-classes flavor B).
  // Fully dormant unless LEASE_ENABLE=true. DRY_RUN defaults ON: cycles
  // run and log would_close decisions but never broadcast.
  lease: {
    enabled:       (process.env.LEASE_ENABLE  || 'false').toLowerCase() === 'true',
    dry_run:       (process.env.LEASE_DRY_RUN || 'true').toLowerCase() !== 'false',
    days:          parseFloat(process.env.LEASE_DAYS || '180'),   // 0.154.0: 180 days (it was 60) — the operator, 2026-12-14: "let's update channel leases to 180 days"
    cycle_minutes: parseFloat(process.env.LEASE_CYCLE_MINUTES || '60'),
    exclude:       (process.env.LEASE_EXCLUDE_CHANPOINTS || '')
                     .split(',').map(s => s.trim()).filter(Boolean),
    lncli:         process.env.LEASE_LNCLI || 'lncli',
    state_path:    process.env.LEASE_STATE_PATH || require('path').join(DATA_DIR, 'lease-state.json'),  // v0.48 (D1)
    log_path:      process.env.LEASE_LOG_PATH   || require('path').join(DATA_DIR, 'lease-log.ndjson'),  // v0.48 (D1)
  },
  // v0.15: public Cloudflare-fronted URLs for HTTPS API and WSS proxy.
  // NODE_HOST is the Lightning P2P address (TCP-only tunnel to port 9735)
  // and is NOT usable as an HTTP or WSS host. The defaults below match
  // the lij-tunnel ingress config; override via env vars for other
  // deployments.
  public: {
    https_url: process.env.PUBLIC_HTTPS_URL || '',  // v0.47: REQUIRED (checked at startup)
    wss_url:   process.env.PUBLIC_WSS_URL   || '',  // v0.47: REQUIRED (checked at startup)
    // 0.87.0 (S52, DP): this box's block-filter server (ops/lij-tier2-filters.py), offered to wallets in the signed
    // LIJOX record when it answers. Unset = none offered; wallets read the default server.
    filter_url: String(process.env.LIJOX_FILTER_URL || '').trim().replace(/\/+$/, ''),
    // 0.108.0 (S61, Step A — docs/design/routes/routes-r1.md): the operator's signed word for what sits between the wallet
    // and this box on the addresses above (route 1 of the LIJOX record): '' = unset (registered as cloudflare, with a boot
    // hint read from the front door itself), 'cloudflare', 'direct', 'tor'. Further doors as ROUTE_2_* / ROUTE_3_*.
    reach: String(process.env.PUBLIC_REACH || '').trim().toLowerCase(),
    routes_extra: [2, 3].map((i) => ({
      n: i,
      reach: String(process.env['ROUTE_' + i + '_REACH'] || '').trim().toLowerCase(),
      https_url: String(process.env['ROUTE_' + i + '_HTTPS_URL'] || '').trim().replace(/\/+$/, ''),
      wss_url: String(process.env['ROUTE_' + i + '_WSS_URL'] || '').trim().replace(/\/+$/, ''),
      filter_url: String(process.env['ROUTE_' + i + '_FILTER_URL'] || '').trim().replace(/\/+$/, ''),
    })).filter((r) => r.reach || r.https_url || r.wss_url || r.filter_url),
  },
  // v0.11: critical peers we must stay connected to for outbound routing.
  // Each entry is "pubkey@host:port". Adapter reconnects any that drop out
  // every 60s and before serving route-build queries.
  // v0.47: operator-set, no default — leave unset if the node needs no
  // pinned outbound conduits.
  critical_peers: (process.env.CRITICAL_PEERS || '')
    .split(',').map(s => s.trim()).filter(Boolean)
    .map(spec => {
      const [pubkey, hostport] = spec.split('@');
      return { pubkey, hostport };
    }),
  // v0.16: LSPS2 JIT pricing & service terms. Drives /lsps2/get_info response.
  // Pricing rationale documented in docs/LSP_PRICING.md. Loss-leader posture:
  // channel-open fee priced below first-principles fair value to acquire flow
  // and positional liquidity ownership; per-send fees set at market (Zeus/WoS
  // comparable: 0.1% + 1 sat/send). Internal pricing_inputs are exposed in
  // /lsps2/get_info for transparency but NOT used at runtime — they document
  // the derivation so the fee fields can be tuned without recomputing.
  lsps2: {
    // Protocol-spec fields (LSPS2 standard)
    min_payment_size_msat:        parseInt(process.env.LSPS2_MIN_PAYMENT_SIZE_MSAT || '1000000'),       // 1k sat — true dust minimum
    max_payment_size_msat:        parseInt(process.env.LSPS2_MAX_PAYMENT_SIZE_MSAT || '1000000000'),    // 1M sat capacity cap
    // v0.20 VARIABLE: open-amount JIT knobs (the LSP-economics levers).
    variable_enabled:             (process.env.LSPS2_VAR_ENABLED || 'true') === 'true',
    // 0.69.0: the channel-opening fee law (see openFeePpmFromEnv above) —
    // shared by the open-amount flush, the fixed bolt11 buy and the LNURL rail.
    open_fee_ppm:                 openFeePpmFromEnv(),        // 100 = 0.01 % of the payment
    open_fee_min_msat:            openFeeMinMsatFromEnv(),    // 100,000 msat = 100 sats floor
    variable_quiesce_ms:          parseInt(process.env.LSPS2_VAR_QUIESCE_MS     || '8000',    10),  // silence = set final
    variable_ceiling_msat:        parseInt(process.env.LSPS2_VAR_CEILING_MSAT   || process.env.LSPS2_MAX_PAYMENT_SIZE_MSAT || '1000000000', 10),  // sizing cap
    // v0.32.0 (S30, DP designs 26 Jul): LSP self-protection knobs.
    jit_min_onchain_reserve_sats: parseInt(process.env.JIT_MIN_ONCHAIN_RESERVE_SATS || '2000000', 10),  // no JIT open below this confirmed on-chain floor
    // 0.90.0: the per-wallet escalator is the open fee ladder (JIT_FEE_LADDER_SATS, read beside jitInWindow)
    // v0.33.0 (S30, DP ratified): SCARCITY curve — identity-free, Sybil-proof,
    // honest-globally. Base terms while headroom ≥ ramp_start; linear to
    // max_pct at zero headroom; the reserve gate refuses below the floor.
    jit_scarcity_ramp_start_sats: parseInt(process.env.JIT_SCARCITY_RAMP_START_SATS || String(2 * parseInt(process.env.JIT_MIN_ONCHAIN_RESERVE_SATS || '2000000', 10)), 10),
    jit_scarcity_max_pct:         parseInt(process.env.JIT_SCARCITY_MAX_PCT         || '300',     10),
    base_fee_msat:                parseInt(process.env.LSPS2_BASE_FEE_MSAT         || '1000'),          // 1 sat per forward
    fee_ppm:                      parseInt(process.env.LSPS2_FEE_PPM               || '1000'),          // 0.1% per forward
    promise_validity_secs:        parseInt(process.env.LSPS2_PROMISE_VALIDITY_SECS || '600'),           // 10 min quote validity
    client_trusts_lsp:            true,                                                                  // v1 only
    supported_versions:           [1],

    // (0.69.0: the flat channel_open_fee_sats knob is gone — the fixed bolt11
    // buy charges channelOpenFeeMsat like every other rail; the manifest's
    // channel_open_fee_sats field is DERIVED from the floor, see openFeeBaselineSats.)

    // Forward-compatibility for SuperScalar channel-factory model
    channel_model:                'direct',  // "direct" today; "superscalar_leaf" when factories ship

    // Pricing inputs — exposed for transparency, not used at runtime.
    // When tuning CHANNEL_OPEN_FEE_* or fee_ppm, document the change here.
    pricing_inputs: {
      capital_apr_bps:              80,     // 0.8% APR — opportunity cost vs HODL baseline
      expected_lifetime_days:       90,     // cold-start; replace with empirical median after 100 channels
      force_close_probability_bps:  1000,   // 10% — browser-wallet risk profile
      adversarial_reserve_bps:      500,    // 5% margin
    },

    // v0.17 Phase D.1: htlc-interceptor subsystem on/off switch.
    // When enabled, adapter subscribes to LND HtlcInterceptor stream on
    // startup and observes every HTLC. Default action is RESUME for all
    // HTLCs; matches against pendingJitBuys are logged but not acted on.
    // Set LSPS2_INTERCEPTOR_ENABLED=false to disable the subsystem
    // entirely (revert to pre-v0.17 forwarding behavior).
    interceptor_enabled: (process.env.LSPS2_INTERCEPTOR_ENABLED || 'true').toLowerCase() !== 'false',

    // v0.18 Phase D.2: channel-open + trampoline parameters.
    // 0.90.0 (S54, DP 2026-10-04 09:53): THE JIT GRANT — the inbound room a JIT open gives (computeChannelSizeSats).
    jit_grant_base_sats:        parseInt(process.env.JIT_GRANT_BASE_SATS          || '25000', 10),   // every JIT gets this
    jit_grant_bonus_pct:        parseInt(process.env.JIT_GRANT_BONUS_PCT          || '50',    10),   // + this % (rounded down) …
    jit_grant_bonus_from_sats:  parseInt(process.env.JIT_GRANT_BONUS_FROM_SATS    || '25000', 10),   // … of the payment above this
    jit_grant_ceiling_sats:     parseInt(process.env.JIT_GRANT_CEILING_SATS       || '62500', 10),   // granted never exceeds this
    reservation_validity_hours: parseInt(process.env.LSPS2_RESERVATION_HOURS      || '24',    10),
    htlc_safety_blocks:         parseInt(process.env.LSPS2_HTLC_SAFETY_BLOCKS     || '10',    10),
    // B-11: MPP aggregation -- shards accumulate under the promise until the
    // sum completes or the window closes.
    agg_window_s:               parseInt(process.env.LSPS2_AGG_WINDOW_S           || '60',    10),
    min_shard_msat:             parseInt(process.env.LSPS2_MIN_SHARD_MSAT         || '1000',  10),
    reconnect_poll_secs:        parseInt(process.env.LSPS2_RECONNECT_POLL_SECS    || '5',     10),
    openchannel_timeout_ms:     parseInt(process.env.LSPS2_OPENCHANNEL_TIMEOUT_MS || '25000', 10),
    sendtoroute_timeout_ms:     parseInt(process.env.LSPS2_SENDTOROUTE_TIMEOUT_MS || '25000', 10),
    active_wait_ms:             parseInt(process.env.LSPS2_ACTIVE_WAIT_MS         || '10000', 10),   // 0.152.1: the longest a new channel is waited for to become active before the adapter pays over it (0: no wait)
  },
  // 0.66.0 (S43, DP): the fee policy of every channel this LSP opens to a
  // wallet — set IN the open (LND OpenChannelRequest fields 21–24) and kept
  // by an hourly sweep over private wallet channels (never the world peer).
  chan_policy: {
    base_fee_msat: parseInt(process.env.LIJ_CHAN_BASE_FEE_MSAT || '0',    10),
    fee_ppm:       parseInt(process.env.LIJ_CHAN_FEE_PPM       || '1000', 10),
    enforce:       (process.env.LIJ_CHAN_POLICY_ENFORCE || 'true').toLowerCase() !== 'false',
  },
  // 0.68.0 (S43, DP): the NEUTRAL ADDRESS HOST — the host every static address
  // is written under (name@lightninginajar.xyz). The registry worker answers
  // /.well-known/lnurlp/<name> there by returning THIS LSP's own answer; this
  // LSP claims each name at the worker (signed with its node key) when a wallet
  // registers it and releases it when the wallet releases. Empty = addresses
  // stay on this LSP's own host, as before.
  lnurlp: {
    address_host: String(process.env.LNURLP_ADDRESS_HOST || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''),
  },
};

// v0.49.1: macaroon presence moved into requireIdentityConfig so the
// operator sees EVERY missing item in one list instead of one at a time.

// v0.5: chain bridge handle, populated in main() if enabled
let chainBridge = null;

// v0.17 Phase D.1: htlc-interceptor handle and counters, populated in main().
// jit_matches separate from htlcs_seen — htlcs_seen comes from the gRPC
// wrapper (every HTLC observed), jit_matches comes from our own logic
// (subset of htlcs_seen where outgoing_requested_chan_id matched a
// pending JIT buy SCID).
let htlcInterceptor = null;
let interceptorJitMatches = 0;
let interceptorLastMatch = null;

// v0.18 Phase D.2: trampoline + offline-receive state.
//
// pendingHtlcsForOfflineWallets — HTLCs intercepted while the destination
// wallet was offline. Keyed by payment_hash_hex. Each entry includes the
// circuit_key (so we can FAIL/SETTLE the right HTLC later), the wallet's
// pubkey, amounts, expiry, and a back-reference to the promise that
// produced this match.
const pendingHtlcsForOfflineWallets = new Map();

// B-10: payment_secret registry for PLAIN invoices, keyed by payment_hash
// hex. JIT secrets live on the promise; plain invoices register here (engine
// v168+) so held forwards can settle via trampoline with the sender offline.
// Acceptance gates only, never claims -- the preimage stays recipient-only.
// 0.111.0 (S63): first registration wins; bounded by count and by age (see /lsps2/register_secret).
const invoiceSecretsByHash = new Map();
const INVOICE_SECRETS_MAX = 5000;              // entries kept (was a 500 FIFO anyone could flush)
const INVOICE_SECRETS_KEEP_MS = 2 * 3600 * 1000;   // an entry younger than this is never evicted to make room

// B-16: payment_hash -> { promise, scidHex }. Set the moment ANY shard binds
// a promise; real-channel HTLCs whose hash is promise-bound DIVERT into that
// same aggregate instead of resuming (one payment, one bucket, whichever hop
// each shard rode). Released on settle-all and window-short.
const promiseByPaymentHash = new Map();

// inFlightOpens — per-promise lock to prevent duplicate channel-open
// attempts. Key = promise SCID hex. Cleared when the open + forward
// completes (success OR failure).
const inFlightOpens = new Set();

// htlcWatchdogs — Map<payment_hash_hex, setTimeout-handle>. Each offline
// HTLC has a watchdog scheduled near its CLTV expiry. On wallet reconnect
// + successful forward, the watchdog is cleared.
const htlcWatchdogs = new Map();
// v0.54.1 (b): hashes whose resolution (SETTLE/FAIL/RESUME) has been written
// to LND. The watchdog belt only FAILs circuits for hashes NOT in this set,
// so a late-firing belt can never double-resolve. Unpruned by design: holds
// are rare, entries are 64-byte strings.
const resolvedHtlcHashes = new Set();
// v0.54.1 (d): last time each wallet pubkey proved it is AWAKE (an actual
// HTTP request that carries its pubkey: buy, register_secret, prefs,
// pending poll, lnurl register). A live WebSocket is NOT awake.
const walletLastActiveMs = new Map();
// 0.81.0 (S49, DP): "LAST HEARD" that cannot go blind. Every pubkey-bearing request and every peer message
// stamps the wallet here; persisted once per session gap (the lease rule), read by the console's Wallets
// pane beside the lease stamps. A wallet without a lease record — no channel, or a channel the lease never
// seeded — used to show nothing or a stale hour.
const WALLET_CONTACT_PATH = require('path').join(DATA_DIR, 'wallet-contact.json');
let walletContact = {};
try { walletContact = JSON.parse(require('fs').readFileSync(WALLET_CONTACT_PATH, 'utf8')) || {}; } catch (e) { walletContact = {}; }
function walletContactTouch(pubkeyHex, source) {
  try {
    const k = String(pubkeyHex || '').toLowerCase();
    if (!/^0[23][0-9a-f]{64}$/.test(k)) return;
    const now = Date.now();
    const cur = walletContact[k];
    const gap = (typeof LEASE_SESSION_GAP_MS === 'number') ? LEASE_SESSION_GAP_MS : 600000;
    const fresh = !cur || !cur.last_ms || (now - cur.last_ms) > gap;
    walletContact[k] = { last_ms: now, source: fresh ? String(source || 'contact') : (cur.source || String(source || 'contact')), first_ms: (cur && cur.first_ms) || now };
    if (fresh) { try { require('fs').writeFileSync(WALLET_CONTACT_PATH, JSON.stringify(walletContact)); } catch (_) {} }
  } catch (_) {}
}
function walletContactMs(pubkeyHex) {
  const c = walletContact[String(pubkeyHex || '').toLowerCase()];
  return (c && Number(c.last_ms)) || 0;
}
const ACTIVE_WINDOW_MS = Math.max(5000, parseInt(process.env.LSPS2_ACTIVE_WINDOW_MS || '75000', 10) || 75000);  /* v0.55.5: the wallet's health cadence is ~60s; a 25s window starved 35s of every minute even with the heartbeat flowing */
function touchWalletActive(pubkeyHex) {
  if (pubkeyHex && /^[0-9a-f]{66}$/.test(String(pubkeyHex).toLowerCase())) {
    walletLastActiveMs.set(String(pubkeyHex).toLowerCase(), Date.now());
    walletContactTouch(pubkeyHex, 'http');   // 0.81.0: the durable stamp too
  }
}
function walletRecentlyActive(pubkeyHex, withinMs) {   // 0.147.0: `withinMs` — a window shorter than ACTIVE_WINDOW_MS (the look at once); never a longer one
  const t = walletLastActiveMs.get(String(pubkeyHex || '').toLowerCase()) || 0;
  const win = (Number.isFinite(withinMs) && withinMs >= 0) ? Math.min(withinMs, ACTIVE_WINDOW_MS) : ACTIVE_WINDOW_MS;
  return (Date.now() - t) <= win;
}
// ── 0.147.0 (S74 Wed 2026-12-02 — the operator's test that day: a JIT payment of 72,200 sats lay parked 3.32 s at this
// node while its wallet was awake; his words "Go ahead." on the design round and "Go" on the build — the wallet repo's
// docs/design/speed-of-send/speed-of-send-r4.md): THE LOOK AT ONCE. Since 0.54.1 every JIT payment is parked and only
// the reconnect poll opens its channel — every LSPS2_RECONNECT_POLL_SECS (5 s) — once the wallet is a live peer and was
// heard within ACTIVE_WINDOW_MS (75 s). A wallet that is awake at the parking therefore waited for the poll's next
// tick: 0 to 5 s for nothing. Now the parking for a wallet whose link is UP asks for the same replay at once, on the
// next turn of the loop. Three limits:
//   1. THE SAME OPENER — processPendingHtlcsForPubkey stays the only code that opens for a parked payment; the payment
//      is parked FIRST (refund timer armed, wake push asked) and nothing opens without the proof of being awake.
//   2. ONLY THE PAYMENT JUST PARKED — the replay is given its hash and skips every other parked payment of the wallet.
//   3. A WINDOW SHORTER BY THE POLL'S OWN INTERVAL — heard within (ACTIVE_WINDOW_MS − the poll's interval), 70 s by
//      default. A wallet that passes at the parking passes at any moment of the poll's next interval too: the look at
//      once begins no opening the poll's next tick would not have begun; it begins the same opening sooner.
// A payment the look at once does not open stays parked; the poll, the wake push and the refund timer deal with it as
// before. A poll interval as long as the window (or longer) leaves no window: no look at once, the poll alone.
function jitLookAtOnceWindowMs() {
  const pollMs = Math.max(1, Number(CONFIG.lsps2.reconnect_poll_secs) || 5) * 1000;
  return ACTIVE_WINDOW_MS - pollMs;
}
function jitLookAtOnce(pubkeyHex, paymentHashHex) {
  if (!(jitLookAtOnceWindowMs() > 0)) return false;
  setImmediate(() => {
    processPendingHtlcsForPubkey(pubkeyHex, { only: paymentHashHex, at_once: true }).catch((e) =>
      console.error(`[LSPS2] look at once: processPendingHtlcsForPubkey error: ${e.message}`));
  });
  return true;
}
// ── end of the look at once
// 0.76.0 (S46, DP): ONE read for "is this wallet running right now" — LND's peer list read
// NOW (not the 4-s cache) AND the wallet's own heartbeat within 25 s: 0.75.1's two signals,
// lifted out of /v1/outcome so the hold verdict and the wake gate read the same truth.
async function walletLiveNow(pubkeyHex) {
  const key = String(pubkeyHex || '').toLowerCase();
  if (!/^[0-9a-f]{66}$/.test(key)) return { live: false, peer: false, heard_s: null };
  let peer = false;
  try {
    const pl = await lndGet('/v1/peers');
    peer = (pl.peers || []).some((q) => String(q.pub_key || '').toLowerCase() === key);
  } catch (eP) { peer = await isPeerConnected(key).catch(() => false); }
  const heardMs = Date.now() - (walletLastActiveMs.get(key) || 0);
  return { live: !!(peer && heardMs <= 25000), peer, heard_s: Math.round(heardMs / 1000) };
}

// Lightning client dedicated to OpenChannelSync (separate proto loader
// scope from the v0.1 custom-message client). Populated in main().
let lightningOpenChannelClient = null;
let routerClient = null;     // shared with subscribeHtlcInterceptor

// Counters for offline-receive observability
let offlineHtlcsHeld = 0;
let offlineHtlcsSettled = 0;
let offlineHtlcsFailed = 0;
let trampolineForwardsAttempted = 0;
let trampolineForwardsSucceeded = 0;
let trampolineForwardsFailed = 0;

// Reconnect-poll timer handle, started in main()
let reconnectPollTimer = null;

// Current chain height (for watchdog scheduling; updated by chain bridge's
// block stream — we read it via /v1/getinfo as a fallback if not yet
// populated, but typically the chain bridge has set it well before any
// HTLC arrives).
let currentBlockHeight = 0;

// D-1 2c: bounded offline-hold tunables (read from .env; OFF by default).
// When disabled, the offline branch behaves exactly like 2a (fail fast).
// ── S21 State Machine · PHASE 0 (SHADOW) ──────────────────────────
// Observes only; writes nothing. Design: docs/design-lsps2-state-machine.md.
let SM;
// v0.54.3: the banner version is SINGLE-SOURCED from package.json — the
// 0.54.2 hotfix shipped with a stale banner constant (rule-2 violation:
// the banner is the operator's deploy tracker). A constant can drift; a
// read cannot.
// 0.71.0 (S45 #6+#10): `node lij-adapter.js --totp-enroll` prints a fresh console
// secret for config.env and the otpauth URI for an authenticator app, then exits.
if (process.argv.includes('--totp-enroll')) {
  const { totpEnroll } = require('./console');
  const e = totpEnroll('LIJOX console @ ' + require('os').hostname());
  console.log('\nCONSOLE_TOTP_SECRET=' + e.secret + '\n\nAdd that line to config.env, then in your authenticator app choose "enter a setup key"\nand type the secret (or add this URI):\n\n' + e.uri + '\n');
  process.exit(0);
}
// 0.129.1 (S69, DP 2026-11-14: "the Console only receives information" — a direct money action is a deliberate command
// on the box): `node lij-adapter.js --tower-drill "<provider's name or node key>"` asks the RUNNING adapter to start a
// joining drill of that provider's tower. It only writes the request (DATA_DIR/tower/drill-request) and exits; the
// running adapter reads it within a minute, starts the drill or says why not, and the journal carries every step.
if (process.argv.includes('--tower-drill')) {
  const who = String(process.argv[process.argv.indexOf('--tower-drill') + 1] || '').trim();
  if (!who || who.startsWith('--')) { console.error('\nName the provider to drill:  node lij-adapter.js --tower-drill "<its name or node key>"\n'); process.exit(1); }
  const dir = require('path').join(DATA_DIR, 'tower'); const file = require('path').join(dir, 'drill-request');
  require('fs').mkdirSync(dir, { recursive: true });
  require('fs').writeFileSync(file, who + '\n', { mode: 0o600 });
  console.log('\nDrill request written: ' + file + '\nThe running adapter reads it within a minute. It sends ' + (Number(process.env.TOWER_DRILL_SATS) || 20000) + ' sats of this box through two on-chain transactions and gets them back less the two fees.\nFollow it in the journal (lines marked [TOWER-DRILL]) or on the Console\'s Tower card.\n');
  process.exit(0);
}
// 0.154.0 (the operator, 2026-12-14: "all open channels get a new start"; 2026-12-15 "Yes" to a command run on each
// box): `node lij-adapter.js --lease-new-start` asks the RUNNING adapter to count every channel's silence from now. It
// only writes the request (DATA_DIR/lease-new-start-request) and exits; the running adapter reads it within half a
// minute, copies lease-state.json first, and the journal says what it did (lines marked [LEASE]). Never a Console
// button: the lease closes channels by force.
if (process.argv.includes('--lease-new-start')) {
  const file = require('./lease-new-start').writeRequest(DATA_DIR, Date.now());
  console.log('\nNew-start request written: ' + file + '\nThe running adapter reads it within half a minute (a stopped adapter reads it when it starts). It first copies lease-state.json beside itself,\nthen counts every channel\'s silence from that moment and takes away any per-channel term shorter than this box\'s ' + (parseFloat(process.env.LEASE_DAYS || '180')) + ' days. It closes nothing and pays nothing.\nFollow it in the journal: the line starts with [LEASE] new start.\n');
  process.exit(0);
}
// 0.137.0: `node lij-adapter.js --form-counts [days]` prints what form-counts.js has counted (30 days unless a number
// follows): how many wallets were seen, which opened a tunnel without a pass, which sent a moved request as a web
// request. It reads the file the running adapter writes once a minute and changes nothing.
if (process.argv.includes('--form-counts')) {
  const days = Number(process.argv[process.argv.indexOf('--form-counts') + 1]) || 30;
  console.log('\n' + formCounts.reportText(days) + '\n\nRead from ' + require('path').join(DATA_DIR, 'form-counts.json') + ' (the running adapter writes it once a minute). Nothing was changed.\n');
  process.exit(0);
}
const ADAPTER_LOGIC_VERSION = 'v' + require('./package.json').version; /* O3: JIT_REMOTE_RESERVE_SATS honored at gRPC open (field 25) — the deferred REST-path reserve override, un-deferred; startup line tells the truth */ /* P7: /health default answers wallet needs only (detail behind HEALTH_DETAIL=on incl. lnd_version + counters); /health/jit admin-gated unless detail on */ /* step 1: first-run doctor — startup-only checks (cert readable, macaroon present, data-dir write probe, REST+macaroon+identity-match with 5s timeout, gRPC TCP probe), plain-sentence failures, LIJOX_DOCTOR=off escape; banner reads this const */ void ADAPTER_LOGIC_VERSION;
try { SM = require('./lij-sm.js'); }
catch (e) { SM = { emit: () => {} }; console.warn('[SM] shadow module not loaded:', e.message); }

// ── FORWARD INTEGRITY (v0.37.0, S31) — F3 un-hangable sendToRouteV2 ──────
// The 2026-07-31 wedge (intent ea8a8c49): the grpc call neither resolved
// nor rejected past its configured deadline; the awaiting interceptor
// callback hung; the intent froze in FORWARDING with HTLCs unresolved.
// This wrapper guarantees resolution: configured timeout + 5s grace, then
// a synthetic FAILED attempt the existing status branch handles normally.
async function sendToRouteV2Hard(client, hash, route, timeoutMs, tag) {
  const hard = (parseInt(timeoutMs, 10) || 25000) + 5000;
  let timer;
  const bomb = new Promise((resolve) => {
    timer = setTimeout(() => resolve({
      status: 'HARD_TIMEOUT',
      failure: { code: 'F3_HARD_TIMEOUT' },
      preimage: Buffer.alloc(0),
    }), hard);
  });
  try {
    const r = await Promise.race([sendToRouteV2(client, hash, route, timeoutMs), bomb]);
    if (r && r.status === 'HARD_TIMEOUT') {
      console.error(`[LSPS2] F3 HARD TIMEOUT after ${hard}ms (${tag || 'forward'}) — treating as failed; underlying stream abandoned`);
    }
    return r;
  } finally { clearTimeout(timer); }
}

// 0.80.0 (S49, DP): ON unless the operator writes false. The wallet's Privacy dial is the switch — it
// picks its own window, "Off" included — and an operator's silence must not fail every offline send at
// once (LSP-2 ran that way from its first day to 2026-09-24 without anyone able to see it).
const OFFLINE_HOLD_ENABLED = process.env.LSPS2_OFFLINE_HOLD_ENABLED !== 'false';
const OFFLINE_HOLD_CAP_MS = parseInt(process.env.LSPS2_OFFLINE_HOLD_CAP_MS || '180000', 10);
const OFFLINE_MIN_HEADROOM_BLOCKS = parseInt(process.env.LSPS2_OFFLINE_MIN_HEADROOM_BLOCKS || '18', 10);
// ── a channel for a payment ──
// This release opens NO channel for a payment (CHANNEL_FOR_PAYMENT_OFFERED). The on-chain reserve check (jitReserveOk)
// is asked ahead of every channel the adapter opens for a payment — a payment that arrives for a purchase, a payment to
// a Lightning address delivered into a new channel, a merge into a new channel — and for the answer to a wallet that
// asks what it can receive; it answers no. A payment that arrives for a purchase is sent back at once: nothing is held
// for it. A wallet that has a channel is served as it was.
const CHANNEL_FOR_PAYMENT_OFFERED = false;   // this release: no channel is opened for a payment
setTimeout(() => { if (!CHANNEL_FOR_PAYMENT_OFFERED) console.log('[JIT] this release opens no channel for a payment: a payment that needs a new channel is sent back; wallets with a channel are served as they were'); }, 10000).unref();
// ── end of a channel for a payment
// ── direct delivery (0.163.6) ──
// A payment held for a wallet that was away is delivered in one of two ways once the wallet is back: the adapter hands
// it back to LND, which passes the payer's own payment on over the wallet's channel; or the adapter pays the wallet
// directly and settles the payer's payment with the preimage (B-10, the direct delivery). The direct delivery is OFF:
// every held payment is handed back to LND. This release does not offer it (DIRECT_DELIVERY_OFFERED): the provider's
// setting LSPS2_DIRECT_DELIVERY=true is read, said in the journal, and not followed.
const DIRECT_DELIVERY_OFFERED = false;   // this release: the direct delivery is not offered, whatever the setting reads
const DIRECT_DELIVERY = (() => {
  const asked = String(process.env.LSPS2_DIRECT_DELIVERY || 'false').trim().toLowerCase() === 'true';
  const on = asked && DIRECT_DELIVERY_OFFERED;
  setTimeout(() => console.log(on ? '[B-10] direct delivery ON (LSPS2_DIRECT_DELIVERY=true): the adapter pays a wallet that is back directly'
    : (asked ? '[B-10] LSPS2_DIRECT_DELIVERY=true is set and NOT FOLLOWED: this release does not offer the direct delivery — a payment held for a wallet that was away is handed back to LND when the wallet is back'
      : '[B-10] direct delivery OFF on this provider (LSPS2_DIRECT_DELIVERY is not true): a payment held for a wallet that was away is handed back to LND when the wallet is back')), 10000).unref();
  return on;
})();   // ── end of direct delivery
// ── 0.152.2 (S77 Fri 2026-12-11 — read at that session's open and shown with this file's own timer and replay: the
// refund timer of a parked payment ran on while the adapter's own part for that payment was under way. A hold shorter
// than an opening takes failed the payer's payment back, and the opening went on and paid the wallet. The operator's
// words: "Yes, Go, and fix this on this round" — the three rules, and Payment holding "Off" at the same time; the
// wallet repo's docs/design/htlc/refund-timer-r2.md).
// THE RULE: ONCE THE ADAPTER HAS BEGUN ITS OWN PART FOR A PARKED PAYMENT, THE RESULT OF THAT PART DECIDES.
//   R1  the replay marks the parked record (`_delivering`) from the moment it starts an opening or a direct delivery
//       until that part has ended, and a later turn of the replay leaves a marked record alone;
//   R2  a refund timer that runs out on a marked record writes nothing: it notes that the hold's time is over
//       (`_holdOver`) and looks again every JIT_HOLD_OVER_LOOK_MS. After that note nothing new is started for the
//       payment; a part that ends without an answer leaves the record to the next look, which fails it back;
//   R3  before the adapter opens and again before it pays (openChannelAndForward), and before a direct delivery pays
//       (trampolineForwardHeld): an answer already written for the hash means nothing is paid and nothing is published.
// PAYMENT HOLDING "OFF" MEANS ONE THING ON EVERY PATH: nothing is held for a wallet that is away, and a wallet that is
// open is served. Until now: a payment that needs a new channel on an invoice with an amount was refused for an OPEN
// wallet too; and on an invoice without an amount a wallet set to Off was held for up to this provider's own limit
// (a hold of 0 handed to the timer was read as "no choice"). Now a wallet set to Off that is awake by the look at
// once's own test is parked for its opening only — JIT_NO_HOLD_OPEN_MS, and R2 above — and in every other case its
// payment is failed back at once. The provider's own switch (LSPS2_OFFLINE_HOLD_ENABLED=false) is as it was.
const JIT_NO_HOLD_OPEN_MS = 15000;     // a wallet set to Off, awake: the parking that lets its channel be opened
const JIT_HOLD_OVER_LOOK_MS = 5000;    // the hold's time is over and the adapter's own part is under way: look again

// ── D-1 2c: Web Push wake infrastructure ────────────────────────────────────
// Subscriptions are written via the signed-challenge POST /lsps2/push-subscribe
// route (same auth model as the LIJOX registry). The store is a small JSON file
// in the adapter dir so it survives restarts (unlike the in-memory channel
// store). Wakes are content-free and TTL-bounded.
const webpush = require('web-push');
const VAPID_PUBLIC_KEY  = process.env.VAPID_PUBLIC_KEY  || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT     = process.env.VAPID_SUBJECT     || 'mailto:admin@example.com';
const PUSH_ENABLED      = !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
const PUSH_SUBS_PATH    = require('path').join(DATA_DIR, 'push-subs.json');  // v0.48 (D1)
const PUSH_SUBS_MAX     = parseInt(process.env.PUSH_SUBS_MAX || '10000', 10);
if (PUSH_ENABLED) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    console.log('[PUSH] VAPID configured — wake pushes enabled');
  } catch (e) {
    console.error(`[PUSH] VAPID setup failed (wakes disabled): ${e.message}`);
  }
} else {
  console.log('[PUSH] VAPID keys absent — wake pushes disabled');
}

let pushSubs = {};  // pubkeyHex(lowercase) -> PushSubscription
try {
  if (require('fs').existsSync(PUSH_SUBS_PATH)) {
    pushSubs = JSON.parse(require('fs').readFileSync(PUSH_SUBS_PATH, 'utf-8')) || {};
    console.log(`[PUSH] loaded ${Object.keys(pushSubs).length} push subscription(s)`);
  }
} catch (e) {
  console.error(`[PUSH] failed to load push-subs (${e.message}) — starting empty`);
  pushSubs = {};
}
function persistPushSubs() {
  try {
    require('fs').writeFileSync(PUSH_SUBS_PATH, JSON.stringify(pushSubs));
  } catch (e) {
    console.error(`[PUSH] failed to persist push-subs: ${e.message}`);
  }
}

// ── LNURLp "held-claim" server — v0.26.0 (S30), Option 1, DP GO ────────────
// Wallets pre-register payment HASHES (+ LDK payment_secrets); preimages
// never leave the device. A payer hits the public LNURLp endpoints; we mint
// an exact-amount HOLD invoice on the next free hash. When it goes ACCEPTED
// the payer's HTLCs are held BY LND (that is the offline buffer), we wake
// the wallet, and on its return we pay the inner one-hop leg locked to the
// same hash: the wallet's claim reveals the preimage, which settles the
// outer hold. We can deliver or refund (cancel); we cannot claim.
const LNURLP_PATH = require('path').join(DATA_DIR, 'lnurlp-registry.json');  // v0.48 (D1)
// 0.113.1 (S63, Kimi round 2 F18): a NULL-PROTOTYPE object — `lnurlpRegistry['__proto__']` used to answer
// Object.prototype (truthy), and `.client_pubkey.toLowerCase()` on it threw inside the public handler: the process
// exited. The names themselves are refused below (lnurlpNameSafe); this is the belt.
let lnurlpRegistry = Object.create(null);
try {
  lnurlpRegistry = Object.assign(Object.create(null), JSON.parse(require('fs').readFileSync(LNURLP_PATH, 'utf8')));
  console.log(`[LNURLP] loaded ${Object.keys(lnurlpRegistry).length} name(s)`);
} catch (e) {
  lnurlpRegistry = Object.create(null);
}
const lnurlpNameSafe = (n) => /^[a-z0-9_-]{2,32}$/.test(n) && !/^(__proto__|constructor|prototype)$/.test(n);   // 0.113.1 (F18)
// 0.67.0 (S43, DP — the robust static-address design, rule 2): a hash
// carries its own expiry. The wallet registers each hash in its own engine
// for a stated life (engine v229: 30 years) and hands the same `expires`
// (unix seconds) here; this LSP never mints an expired hash and counts only
// live ones as the pool, so the wallet's ordinary top-up (fires at open when
// fewer than 20 are live) refreshes a stale pool by itself. Entries from
// before 0.67.0 carry no expiry: they get the engine's OLD life (30 days
// from the name's registration — conservative; the top-up replaces them).
const LNURLP_LEGACY_LIFE_S = 30 * 86400;
function lnurlpNowS() { return Math.floor(Date.now() / 1000); }
function lnurlpEntryLive(e, nowS) {
  return e.status === 'free' && Number(e.expires || 0) > (nowS == null ? lnurlpNowS() : nowS);
}
const LNURLP_MAX_LIVE_PER_NAME = parseInt(process.env.LNURLP_MAX_LIVE_PER_NAME || '500', 10) || 500;   // 0.115.0 (F22): a name's pool of live claims (the wallet tops up at 20)
function lnurlpLiveFree(rec) {
  const nowS = lnurlpNowS();
  return (rec && rec.entries || []).filter((e) => lnurlpEntryLive(e, nowS));
}
function lnurlpNextIndex(rec) {
  let max = -1;
  for (const e of (rec && rec.entries || [])) { if (Number.isFinite(e.index) && e.index > max) max = e.index; }
  return max + 1;
}
function lnurlpMigrateExpiry() {
  let stamped = 0, retired = 0, legacyOut = 0; const nowS = lnurlpNowS();
  for (const rec of Object.values(lnurlpRegistry)) {
    const legacy = Math.floor(Number(rec.created || Date.now()) / 1000) + LNURLP_LEGACY_LIFE_S;
    for (const e of (rec.entries || [])) {
      if (!Number.isFinite(e.expires)) { e.expires = legacy; stamped += 1; }
      if (e.status === 'free' && e.expires <= nowS) { e.status = 'expired'; retired += 1; }
    }
    // 0.67.1 (DP field 2026-09-02 07:07): a pre-0.67.0 RANDOM hash (no index)
    // is exactly the class a phone can lose; one such name refused a live
    // one this morning. Retire every unused random hash once, so only
    // seed-derived hashes (always recomputable by the wallet) stay live;
    // the wallet tops up at its next online open. In-flight entries untouched.
    if (!rec.legacy_retired_0671) {
      for (const e of (rec.entries || [])) {
        if (e.status === 'free' && !Number.isInteger(e.index)) { e.status = 'expired'; e.burn_reason = 'pre-0.67.0 random hash retired'; legacyOut += 1; }
      }
      rec.legacy_retired_0671 = true;
    }
  }
  if (stamped || retired || legacyOut) { lnurlpPersist(); console.log(`[LNURLP] expiry: stamped ${stamped} legacy hash(es), retired ${retired} expired, ${legacyOut} pre-0.67.0 random hash(es) retired (one-time)`); }
}
// v0.45 (S33, DP privacy pane): per-client preferences — today just the
// offline-hold window. Stored beside the lnurlp registry; clamped to the
// LSP's env cap. 0 = client asks for NO hold (fail fast when offline).
const CLIENT_PREFS_PATH = require('path').join(DATA_DIR, 'client-prefs.json');  // v0.48 (D1): CWD-dependence bug dies here
let clientPrefs = {};
try { clientPrefs = JSON.parse(require('fs').readFileSync(CLIENT_PREFS_PATH, 'utf8')); } catch (e) { clientPrefs = {}; }
function clientPrefsPersist() {
  try { require('fs').writeFileSync(CLIENT_PREFS_PATH, JSON.stringify(clientPrefs)); }
  catch (e) { console.error(`[prefs] persist failed: ${e.message}`); }
}
// 0.79.2 (S49): WHICH PEERS ARE WALLETS. The hold/wake rail exists for client wallets — phones behind a
// private (unannounced) channel this LSP can wake. A public channel's peer is a routing node or another
// provider: it is never held for and never woken; LND forwards to it or fails it the ordinary way. The
// operator's world conduit (LEASE_WORLD_PEER) is private but not a client either. Same predicate as
// enforceChannelPolicy, factored.
function isClientChannel(c) {
  if (!c || !c.private) return false;
  if (LEASE_WORLD_PEER && String(c.remote_pubkey || '').toLowerCase() === LEASE_WORLD_PEER.toLowerCase()) return false;
  return true;
}
function clientHoldCapMs(pk) {
  const p = clientPrefs[(pk || '').toLowerCase()];
  // v0.55.1 R1: a wallet that never stated a preference gets the 3-minute
  // DEFAULT, not the LSP ceiling — raising the ceiling must never silently
  // lengthen anyone's hold. The ceiling caps EXPLICIT wishes only.
  if (!p || typeof p.hold_ms !== 'number') return Math.min(180000, OFFLINE_HOLD_CAP_MS);
  return Math.max(0, Math.min(p.hold_ms, OFFLINE_HOLD_CAP_MS));
}
// 0.75.2 (S46, DP): ONE DIAL. The LNURL rail held an accepted payment until LND cancelled
// it near the hold invoice's CLTV (~a day) while the wake push CLAIMED 70 minutes; the
// BOLT11 rail honoured the wallet's dial. Both rails now hold for the wallet's stated
// preference (capped by this LSP's ceiling; "Off" = no hold), trimmed to the blocks the
// hold invoice actually has (cltv_expiry 144 less the headroom LND needs).
const LNURLP_HOLD_CLTV_BLOCKS = 144;   // the hold invoice's cltv_expiry (mint body below)
function lnurlpHoldMs(pubkeyHex) {
  const dial = clientHoldCapMs(pubkeyHex);
  const blocksMs = Math.max(0, LNURLP_HOLD_CLTV_BLOCKS - OFFLINE_MIN_HEADROOM_BLOCKS) * 600000;
  return Math.max(0, Math.min(dial, blocksMs));
}
const lnurlpHoldTimers = new Map();   // hashHex -> timeout: cancels an accepted hold at the dial
// 0.163.1 (2026-12-31, push.js's rule on this rail too): a hold is either being paid on or being cancelled, never both. The
// hashes whose cancel is on its way to LND; a delivery looks here, and at the status, after every wait it has made.
const lnurlpCancelling = new Set();
function lnurlpArmHoldTimer(name, entry, msOverride) {   // 0.114.0: msOverride — the watcher's arm for a hold that predates this process
  const rec = lnurlpRegistry[name]; if (!rec) return;
  const ms = Number.isFinite(msOverride) ? msOverride : lnurlpHoldMs(rec.client_pubkey);
  const t = lnurlpHoldTimers.get(entry.hash); if (t) clearTimeout(t);
  const fire = async () => {
    lnurlpHoldTimers.delete(entry.hash);
    if (entry.status !== 'accepted') return;   // delivered or already gone
    if (entry._delivering || entry._inflight_at || entry._outran) {   // 0.114.0 (F2, this rail's twin): never cancel while the delivery is in flight — a minute more, the belt probes · 0.163.1: `_outran` (below)
      console.log(`[LNURLP] ${name}: hold window over but the delivery is in flight hash=${entry.hash.slice(0,16)} — the hold stays a minute more`);
      lnurlpHoldTimers.set(entry.hash, setTimeout(() => fire().catch(() => {}), 60000));
      return;
    }
    console.log(`[LNURLP] ${name}: hold window over (${Math.round(ms / 1000)}s) hash=${entry.hash.slice(0,16)} — cancelling, the sender's sats return`);
    await lnurlpCancelOuter(name, entry, 'hold expired');
  };
  // Payment holding "Off": nothing is held for a wallet that is away; one that is OPEN is served (the 0.152.2 rule, here since
  // 0.163.1 — until then the cancel went out while the same payment was being delivered to the open wallet: paid, not collected)
  if (ms <= 0) {
    lnurlpHoldTimers.set(entry.hash, setTimeout(() => fire().catch(() => {}), JIT_NO_HOLD_OPEN_MS));
    isPeerConnected(rec.client_pubkey).catch(() => false).then((open) => {
      if (open) return;
      const w = lnurlpHoldTimers.get(entry.hash); if (w) clearTimeout(w);
      fire().catch(() => {});
    });
    return;
  }
  lnurlpHoldTimers.set(entry.hash, setTimeout(() => fire().catch(() => {}), ms));
}
// 0.81.0 (S49, DP): LUD-12 — the payer's note to the payee. Advertised on the payRequest, kept on the hash
// entry when the callback mints, handed to the owning wallet by /lnurl/note, gone after a week. The text is
// cleaned once here and never logged: NFC, control and invisible characters out (C0/C1, zero-width, bidi
// overrides), whitespace collapsed, at most LNURLP_COMMENT_MAX code points.
const LNURLP_COMMENT_MAX = 120;
const LNURLP_NOTE_TTL_MS = 7 * 24 * 3600 * 1000;
function lnurlpCleanNote(raw) {
  try {
    let s = String(raw == null ? '' : raw);
    if (!s) return '';
    try { s = s.normalize('NFC'); } catch (_) {}
    s = s.replace(/[\t\n\r\f\v]/g, ' ');   // tabs and newlines are whitespace first (they are also C0 controls)
    s = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, '');
    s = s.replace(/\s+/g, ' ').trim();
    const cps = Array.from(s);
    if (cps.length > LNURLP_COMMENT_MAX) s = cps.slice(0, LNURLP_COMMENT_MAX).join('').trim();
    return s;
  } catch (_) { return ''; }
}
function lnurlpPruneNotes() {
  const cutoff = Date.now() - LNURLP_NOTE_TTL_MS;
  for (const rec of Object.values(lnurlpRegistry)) {
    for (const e of ((rec && rec.entries) || [])) {
      if (e && e.note != null && Number(e.note_ts || 0) < cutoff) { delete e.note; delete e.note_ts; }
      if (e && e.pr && e.status !== 'reserved') delete e.pr;   // 0.125.0: the kept invoice text serves the same-stamp retry only while it is unpaid
      if (e && e.zap) { try { zaps.prune(e); } catch (_) {} }   // 0.131.0: a zap record goes with an entry that did not settle, and after a week
    }
  }
}
function lnurlpPersist() {
  try { lnurlpPruneNotes(); } catch (_) {}
  try { require('fs').writeFileSync(LNURLP_PATH, JSON.stringify(lnurlpRegistry)); }
  catch (e) { console.error(`[LNURLP] persist failed: ${e.message}`); }
}
const lnurlpWatchers = new Map();   // hashHex -> interval

// v0.30.0 (S30) — DP proposal: explicit hints through PUBLIC channels —
// ranked by the peer's balance toward us (real inbound that can carry the
// amount), peer's own advertised policy from the local graph edge. Fresh
// public channels are graph-invisible until gossip lands everywhere; a
// hint hands the payer the road early. Private channels stay LND's job
// via the invoice's private flag.
async function lnurlpBuildPublicHints(amtMsat) {
  try {
    const r = await lndGet('/v1/channels');
    const cands = (r.channels || [])
      .filter((c) => !c.private && BigInt(c.remote_balance || '0') * 1000n > amtMsat + 50000n)
      .sort((x, y) => Number(BigInt(y.remote_balance || '0') - BigInt(x.remote_balance || '0')));
    const hints = [];
    const roster = [];
    for (const c of cands) {
      if (hints.length >= 2) break;
      let edge = null;
      try { edge = await lndGet('/v1/graph/edge/' + c.chan_id); } catch (e) { continue; }
      if (!edge) continue;
      const peerPolicy = (edge.node1_pub === c.remote_pubkey) ? edge.node1_policy
        : (edge.node2_pub === c.remote_pubkey) ? edge.node2_policy : null;
      if (!peerPolicy) continue;
      hints.push({ hop_hints: [{
        node_id: c.remote_pubkey,
        chan_id: String(c.chan_id),
        fee_base_msat: parseInt(peerPolicy.fee_base_msat || '0', 10),
        fee_proportional_millionths: parseInt(peerPolicy.fee_rate_milli_msat || '0', 10),
        cltv_expiry_delta: parseInt(peerPolicy.time_lock_delta || '40', 10),
      }] });
      roster.push(c.remote_pubkey.slice(0, 12) + '…/' + c.chan_id);
    }
    if (roster.length) console.log(`[LNURLP] hint roster: ${roster.join(', ')}`);
    return hints;
  } catch (e) { return []; }
}

// v0.31.0 (S30): ONE metadata builder — the payRequest serves this exact
// string and the invoice's description_hash seals this exact string; the
// drift class ("Pay dp" vs "LNURLp dp") is structurally dead.
// 0.68.0: the host a name is written under — the neutral host when this LSP
// claimed the name there, else this LSP's own host (the request's Host).
function lnurlpAddrHost(req, rec, name) {
  if (name && subsLib.isOneUseName(name) && subs.oneUseHost) return subs.oneUseHost;   // 0.134.0: a one-use name lives under the host this provider set
  const neutral = CONFIG.lnurlp.address_host;
  if (neutral && rec && rec.neutral) return neutral;
  return (req && req.headers && req.headers.host) || 'lsp';
}
// 0.68.0: name claim / release at the registry worker, signed like the
// registration itself (LND signmessage over a canonical line; the worker
// recovers the node key and checks it is a registered LSP). Returns
// 'ok' | 'taken' | 'unavailable'.
async function lnurlpNameAt(kind, name, toPubkey) {   // 0.116.0 (K1): kind 'transfer' carries the new provider's pubkey as the fifth signed part (worker 0.15.0)
  if (!CONFIG.registry || !CONFIG.lnurlp.address_host || !CONFIG.node.pubkey) return 'unavailable';
  try {
    const ts = Math.floor(Date.now() / 1000);
    const parts = [kind, name, CONFIG.node.pubkey, String(ts)]; if (kind === 'transfer') parts.push(String(toPubkey || ''));
    const msg = 'lijox-name:v1:' + parts.map(encodeURIComponent).join(':');
    const signed = await lndPost('/v1/signmessage', { msg: Buffer.from(msg, 'utf8').toString('base64') });
    if (!signed || !signed.signature) return 'unavailable';
    const nbody = { name, lsp_pubkey: CONFIG.node.pubkey, ts, signature: signed.signature }; if (kind === 'transfer') nbody.to_lsp_pubkey = String(toPubkey || '');
    // 0.118.0 (Phase C): the same signed op at every door of the registry — 'taken' if any door says so, 'ok' if any
    // door took it (the mirror levels the rest), else 'unavailable'
    let anyOk = false;
    for (const reg of CONFIG.registries) {
      const r = await httpsPost(`${reg}/names/${kind}`, nbody).catch(() => null);
      if (r && /taken/i.test(String(r.error || ''))) return 'taken';
      if (r && r.ok) anyOk = true;
    }
    return anyOk ? 'ok' : 'unavailable';
  } catch (e) { return 'unavailable'; }
}
// 0.112.0 (S63, the external review's F7; DP "3 is a go, no grace period"): THE LIGHTNING ADDRESS IS SIGNED. /lnurl/register
// and /lnurl/release answered the published route token (= anyone) and checked only that the pubkey STRING in the body
// matched the record — and the pubkey is in every invoice. A stranger could release a wallet's name and take it under his
// own key, and payers' sats with it. Both routes now carry the push-subscribe proof (engine v352 lnurlp_auth, page
// v1061): a single-use challenge from GET /lsps/registry/challenge, signed by the node key over
//   sha256("lij-registry-v1" || action || nonce || pubkey || record_id)
// where record_id binds what is asked and is REBUILT HERE from the body received — a proof for one body is no proof for
// another:
//   lnurl-register: "<name>:<count>:<sha256 hex of the hash fields, ASCII-lowercased, sorted bytewise, joined>"
//                   (a probe with no hashes: count 0, the sha256 of nothing)
//   lnurl-release:  "<name>"
// The twin of lij-core registry_client::lnurlp_register_record_id — the rule is pinned by lnurlp-auth.test.js with the
// engine's own vectors. The signer must be the record's key (node_pubkey = client_pubkey). No grace period: an unsigned
// call is 401.
// 0.119.0 (S64, Kimi round 2 F13 — engine v358): the line of an entry is EVERY field that decides its effect —
// "<hash>:<secret>:<expires>:<index|>\n", hash and secret ASCII-lowercased, numbers as digits, an absent index empty,
// sorted bytewise — not the hash alone (a party on the path could keep the hash and swap the secret, the life or the
// index under the wallet's own signature). An empty probe is unchanged (count 0, the sha256 of nothing). The hash-alone
// form (lnurlpRegisterRecordIdV1, engines before v358) is accepted for this one release — the engine ride follows this
// ride — and logged; 0.120.0 refuses it.
function lnurlpRegisterRecordId(name, hashes) {
  const field = (e, k) => { const v = e[k]; return typeof v === 'string' ? v.replace(/[A-Z]/g, (c) => c.toLowerCase()) : (typeof v === 'number' && Number.isFinite(v)) ? String(v) : ''; };
  const lines = [];
  for (const e of (Array.isArray(hashes) ? hashes : [])) {
    if (e && typeof e === 'object' && !Array.isArray(e) && typeof e.hash === 'string') lines.push(field(e, 'hash') + ':' + field(e, 'secret') + ':' + field(e, 'expires') + ':' + field(e, 'index') + '\n');
  }
  lines.sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  const h = crypto.createHash('sha256');
  for (const x of lines) h.update(x, 'utf8');
  return String(name).replace(/[A-Z]/g, (c) => c.toLowerCase()) + ':' + lines.length + ':' + h.digest('hex');
}
function lnurlpRegisterRecordIdV1(name, hashes) {   // 0.112.0's form, kept for 0.119.0 alone
  const hs = [];
  for (const e of (Array.isArray(hashes) ? hashes : [])) {
    if (e && typeof e === 'object' && !Array.isArray(e) && typeof e.hash === 'string') hs.push(e.hash.replace(/[A-Z]/g, (c) => c.toLowerCase()));
  }
  hs.sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  const h = crypto.createHash('sha256');
  for (const x of hs) h.update(x, 'utf8');
  return String(name).replace(/[A-Z]/g, (c) => c.toLowerCase()) + ':' + hs.length + ':' + h.digest('hex');
}
// The check both routes make: fields present and well-formed, the signer is the record's key, the signature holds over
// the rebuilt record, then (and only then) the nonce is spent. Returns { ok:true } or { ok:false, code, status }.
function lnurlpAuthCheck(body, action, clientPk, recordId) {
  // 0.138.0: a request that came inside the Lightning connection needs no signed proof — LND proved the connection's key
  // at the handshake. It passes when the key it names IS that key, and is refused when it names another.
  const viaConn = webFormLib.callerOf(body);
  if (viaConn) return viaConn === String(clientPk).toLowerCase() ? { ok: true, via: 'connection' } : { ok: false, code: 'the connection\'s key is not the record\'s key', status: 403 };
  const nodePk = String((body && body.node_pubkey) || '').toLowerCase();
  const nonce = String((body && body.nonce) || '');
  const signature = String((body && body.signature) || '');
  if (!nodePk || !nonce || !signature) return { ok: false, code: 'signature required', status: 401 };
  if (!/^[0-9a-f]{66}$/.test(nodePk) || !/^[0-9a-fA-F]{64}$/.test(nonce) || !/^[0-9a-fA-F]{128}$/.test(signature)) return { ok: false, code: 'bad signature fields', status: 400 };
  if (nodePk !== String(clientPk).toLowerCase()) return { ok: false, code: 'signer is not the record\'s key', status: 403 };
  const message = registryBuildSignedMessage(action, nonce, nodePk, recordId);
  const sig = registryVerifySignature(message, signature, nodePk);
  if (!sig.ok) return { ok: false, code: sig.code || 'bad_signature', status: 401 };
  const nr = registryNonceStore.consume(nonce);   // spent only after the signature held — a bad guess does not burn a stranger's nonce
  if (!nr.ok) return { ok: false, code: nr.code, status: 401 };
  return { ok: true };
}
// 0.116.0 (S63, engine v355's lsp_proof): the same check for a GET — the proof fields ride the query string.
function proofFromQuery(sp) {
  return { node_pubkey: String(sp.get('node_pubkey') || ''), nonce: String(sp.get('nonce') || ''), signature: String(sp.get('signature') || '') };
}
// 0.116.0 (F10): a proof whose record carries the time it was made — within 90 s of now, or refused.
function proofTsOk(ts) { const t = Number(ts); return Number.isFinite(t) && Math.abs(Date.now() / 1000 - t) <= 90; }
// 0.68.0: one boot sweep — claim every name this LSP already holds (idempotent).
async function lnurlpNameSweep() {
  if (!CONFIG.registry || !CONFIG.lnurlp.address_host) return;
  let claimed = 0, taken = 0, down = 0;
  for (const [name, rec] of Object.entries(lnurlpRegistry)) {
    if (rec.neutral) continue;
    if (subsLib.isReservedName(name)) continue;   // 0.134.0: a selling name or a one-use name is never claimed at the shared host
    const r = await lnurlpNameAt('claim', name);
    if (r === 'ok') { rec.neutral = true; claimed += 1; }
    else if (r === 'taken') { rec.neutral_taken = true; taken += 1; }
    else { down += 1; break; }
  }
  if (claimed || taken) lnurlpPersist();
  console.log(`[LNURLP] neutral host ${CONFIG.lnurlp.address_host}: sweep claimed ${claimed}, taken elsewhere ${taken}${down ? ', worker unreachable ' + EMDASH + ' will retry next boot' : ''}`);
}
const EMDASH = '\u2014';

// ── 0.113.0 (S63, DP 2026-10-26 — docs/design/pathfinding/pathfinding-r9.md §3a–§3c, agreed 2026-10-25): ROUTING REPORTS ──
// Only the ADAPTER writes to LND (DP). A failure message travels back along the route encrypted for the sender alone,
// so this node, which merely forwarded the HTLC, never learns which node refused; the wallet does. After a send ends
// the wallet sends ONE signed report — the 0.112.0 proof (lnurlpAuthCheck) over "route-report" and a record_id that
// binds the content — and this node writes the TEMPORARY refusals into its own LND's mission control
// (XImportMissionControl; LND keeps its newer data, no force), so the next route ask from ANY wallet here avoids them
// until LND's own memory decays. Checks, in order: the signature; every reported pair was on a route this adapter itself
// handed out for that hash within 15 minutes (routeHandouts); only temporary codes are imported; a per-wallet cap of
// ROUTE_REPORT_MAX_PAIRS_PER_HOUR (20). Off really means off (§3e): a route ask's own ignored_pairs / ignored_nodes NEVER
// enter LND's memory — only a signed report does.
// record_id = "<hash>:<count>:<sha256 over '<from>:<to>:<scid>:<amount_msat>:<code>\n' lines, lowercased, sorted>" —
// the twin of lij-core registry_client::route_report_record_id (route-report.test.js pins the vectors).
function routeReportRecordId(hashHex, failures) {
  const low = (v) => (v === undefined || v === null) ? '' : String(v).replace(/[A-Z]/g, (c) => c.toLowerCase());
  const lines = [];
  for (const e of (Array.isArray(failures) ? failures : [])) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    lines.push(low(e.from) + ':' + low(e.to) + ':' + low(e.scid) + ':' + low(e.amount_msat) + ':' + low(e.code) + '\n');
  }
  lines.sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  const h = crypto.createHash('sha256');
  for (const l of lines) h.update(l, 'utf8');
  return low(hashHex) + ':' + lines.length + ':' + h.digest('hex');
}
const ROUTE_HANDOUT_LIFE_MS = 15 * 60 * 1000;
const ROUTE_REPORT_MAX_PAIRS_PER_HOUR = parseInt(process.env.ROUTE_REPORT_MAX_PAIRS_PER_HOUR || '20', 10) || 20;
const routeHandouts = new Map();   // payment hash → { at, pairs: Set('from:to') } — the routes this adapter handed out
const routeReportCaps = new Map(); // wallet pubkey → [ms of imported pairs in the last hour]
const routeReports = { received: 0, imported: 0, refused: 0, last: [] };   // the console's view
function routeHandoutRemember(hashHex, routes) {
  if (!hashHex || !Array.isArray(routes)) return;
  const now = Date.now();
  for (const [h, v] of routeHandouts) if (now - v.at > ROUTE_HANDOUT_LIFE_MS) routeHandouts.delete(h);
  const rec = routeHandouts.get(hashHex) || { at: now, pairs: new Set() };
  rec.at = now;
  for (const r of routes) {
    if (!r || !Array.isArray(r.hops)) continue;
    let prev = String(LOCAL_PUBKEY || '').toLowerCase();
    for (const hop of r.hops) { const pk = String((hop && hop.pub_key) || '').toLowerCase(); if (prev && pk) rec.pairs.add(prev + ':' + pk); prev = pk; }
  }
  routeHandouts.set(hashHex, rec);
  if (routeHandouts.size > 2000) routeHandouts.delete(routeHandouts.keys().next().value);
}
function routeHopsLine(routes) {   // §3b: the hops of an answer, for the journal — pubkey prefix:scid:msat
  const r = Array.isArray(routes) && routes[0];
  if (!r || !Array.isArray(r.hops) || !r.hops.length) return 'none';
  return r.hops.map((h) => `${String(h.pub_key || '').slice(0, 8)}:${h.chan_id || '?'}:${h.amt_to_forward_msat || '?'}`).join(' -> ');
}
function routeReportNote(line) { routeReports.last.push({ at: Date.now(), line }); while (routeReports.last.length > 30) routeReports.last.shift(); }
async function routeReportHandle(body, res, ip) {
  routeReports.received++;
  const pk = String((body && body.client_pubkey) || '').toLowerCase();
  const hash = String((body && body.payment_hash) || '').toLowerCase();
  const failures = Array.isArray(body && body.failures) ? body.failures : null;
  if (!/^[0-9a-f]{66}$/.test(pk) || !/^[0-9a-f]{64}$/.test(hash) || !failures) { routeReports.refused++; return errResponse(res, 'client_pubkey, payment_hash and failures required', 400); }
  if (failures.length > 64) { routeReports.refused++; return errResponse(res, 'too many failures in one report', 400); }
  if (!webFormLib.callerOf(body)) { try { formCounts.web(pk, 'lijox.route_report'); } catch (_) {} }   // 0.138.0: this request has a form inside the connection
  const auth = lnurlpAuthCheck(body, 'route-report', pk, routeReportRecordId(hash, failures));
  if (!auth.ok) { routeReports.refused++; routeReportNote(`${pk.slice(0, 16)}… ${hash.slice(0, 12)}…: refused (${auth.code})`); return errResponse(res, 'route report refused: ' + auth.code, auth.status); }
  const handout = routeHandouts.get(hash);
  const local = String(LOCAL_PUBKEY || '').toLowerCase();
  const nowS = Math.floor(Date.now() / 1000);
  const pairs = [];
  const skipped = { not_on_route: 0, permanent: 0, own_link: 0, malformed: 0, capped: 0, unnamed: 0 };
  const caps = (routeReportCaps.get(pk) || []).filter((t) => Date.now() - t < 3600000);
  for (const e of failures) {
    const from = String((e && e.from) || '').toLowerCase(), to = String((e && e.to) || '').toLowerCase();
    const msat = Number((e && e.amount_msat) || 0); const code = String((e && e.code) || '').toLowerCase();
    // 0.151.1 (DP 2026-12-09 22:52 "Go ahead and fix this"): a refusal for which the wallet's library NAMED NO CHANNEL
    // — `from` and `to` both empty — is not a malformed entry. The library names none when a refusal comes back from
    // inside a payee's hidden route (a BOLT 12 invoice), and when a refusal cannot be read. There is no pair of nodes
    // to hand LND, so nothing is imported; it is counted under its own name. His find: 100,000 sats to a Phoenix
    // offer, ten such refusals, shown on the Console as "malformed 10".
    if (from === '' && to === '') { skipped.unnamed++; continue; }
    if (!/^[0-9a-f]{66}$/.test(from) || !/^[0-9a-f]{66}$/.test(to) || !(msat > 0)) { skipped.malformed++; continue; }
    if (code !== 'temporary') { skipped.permanent++; continue; }
    if (from === local) { skipped.own_link++; continue; }   // LND knows its own channels' balances
    if (!handout || !handout.pairs.has(from + ':' + to)) { skipped.not_on_route++; continue; }
    if (caps.length >= ROUTE_REPORT_MAX_PAIRS_PER_HOUR) { skipped.capped++; continue; }
    caps.push(Date.now());
    pairs.push({ node_from: Buffer.from(from, 'hex').toString('base64'), node_to: Buffer.from(to, 'hex').toString('base64'), history: { fail_time: String(nowS), fail_amt_msat: String(Math.floor(msat)), fail_amt_sat: String(Math.floor(msat / 1000)) } });
  }
  routeReportCaps.set(pk, caps);
  let imported = 0, lndNote = '';
  if (pairs.length) {
    try {
      const r = await lndPost('/v2/router/x/importhistory', { pairs, force: false });
      if (r && (r.code || (r.error && r.error.message))) { lndNote = 'LND: ' + String(r.message || (r.error && r.error.message)); }
      else imported = pairs.length;
    } catch (e) { lndNote = 'LND: ' + e.message; }
  }
  routeReports.imported += imported;
  const line = `${pk.slice(0, 16)}… ${hash.slice(0, 12)}…: ${failures.length} refusal(s) reported, ${imported} imported` + (lndNote ? ` (${lndNote})` : '') + ` — skipped: not on a route of ours ${skipped.not_on_route}, permanent ${skipped.permanent}, own link ${skipped.own_link}, capped ${skipped.capped}, no channel named ${skipped.unnamed}, malformed ${skipped.malformed}`;
  console.log(`[ROUTE-REPORT] ${line} (from ${ip})`);
  routeReportNote(line);
  return jsonResponse(res, { ok: true, received: failures.length, imported, skipped, lnd: lndNote || null });
}
// 0.119.1 (S65, DP's Register name — engine v359 "lnurl-display"): the text/plain line is the shop's own display name when
// the name's owner filed one (POST /lnurl/display, signed), else the provider's line as before. Every sending wallet
// shows text/plain as the payee (LUD-06), so a Register mode's name reaches the customer's screen.
function lnurlpMetadata(name, host, display) {
  const dn = (typeof display === 'string' && display.trim()) ? display.trim() : '';
  return JSON.stringify([
    ['text/plain', dn || ('Pay ' + name + ' — Lightning in a Jar')],
    ['text/identifier', name + '@' + host],
  ]);
}
// 0.119.1: the display text as the page sends it — NFC, no control / zero-width / bidi / BOM characters, trimmed, at
// most 40 code points (the Register field's own length); a text that is not already in this form is refused, so the
// record the proof covers is byte for byte what is stored.
// 0.125.0 (Register amount sharing, DP 2026-11-07): THE REGISTER ANSWER. A first call that carries the flag `?register`
// (the shop's Register QR; a name@host lookup never adds it) gets the shop's business name as the payee line, the shop's
// currency with the rate (LNURL PR #251's `currencies` shape plus `quote.expires`) and a callback address with a fresh
// rate stamp in its PATH (/lnurl/cb/<name>/r/<stamp> — some wallets add "?amount=" without looking for a "?"). A plain
// first call gets the provider's own payee line again: the business name reaches a payor only through the Register.
// The currency is the one the shop's wallet filed with its name (POST /lnurl/display, `currency`); no currency filed,
// or no rate held for it → the Register answer carries the name alone and a callback with the placeholder stamp "-".
function lnurlpRegisterCurrency(rec) {
  try {
    const code = String((rec && rec.currency) || '').toUpperCase();
    if (!/^[A-Z]{3}$/.test(code) || !ratesCache || !ratesCache.rates) return null;
    const age = Date.now() - ratesCache.fetched_at_ms;
    if (age > RATES_STALE_MS) return null;
    if (age > RATES_TTL_MS) { try { ratesFetchUpstream(); } catch (_) {} }   // refreshed behind the answer, as /rates does
    const rate = Number(ratesCache.rates[code]);
    return registerQuote.currencyEntry(code, rate, Math.floor(Date.now() / 1000) + regQuote.lifeS);
  } catch (_) { return null; }
}
/// What the shop's Register reads about one of its payments: the invoice's msats, the agreed rate, the figure in the
/// shop's currency (smallest units, by the one rounding rule), when it was asked for.
function lnurlpRegisterView(e) {
  const g = e && e.register; if (!g) return null;
  return { hash: e.hash, status: e.status, invoice_msat: String(g.invoice_msat), code: g.code, decimals: g.decimals, multiplier: g.multiplier, units: String(g.units), at: g.at, expires_s: g.exp_s || null,
    delivered_msat: e.delivered_msat ? String(e.delivered_msat) : null, fee_kept_msat: e.fee_kept_msat ? String(e.fee_kept_msat) : null, payer_units: g.payer_units ? String(g.payer_units) : null };   // 0.156.0: + payer_units — the payor's own figure, when its wallet sent one; the Register decides whether to show it
}
function lnurlpDisplayClean(t) {
  return String(t || '').normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').trim();
}
function lnurlpDisplayClean40(t) { return Array.from(lnurlpDisplayClean(t)).slice(0, 40).join(''); }
// 0.119.1: the record rule — "display:<name lowercased>:<sha256 hex of the display text, UTF-8>" (the page's twin; an
// empty text clears the display name and hashes the empty string)
function lnurlpDisplayRecordId(name, display) {
  return 'display:' + String(name).replace(/[A-Z]/g, (c) => c.toLowerCase()) + ':' + crypto.createHash('sha256').update(String(display || ''), 'utf8').digest('hex');
}
// v0.31.0 (S30): honest minimum — quoting 1 sat requires the best channel
// to actually CARRY it at fee 0 (local > 1 sat + the 50-sat delivery
// cushion); otherwise quote the JIT floor. Same helper for payRequest and
// callback so the quote and the gate cannot disagree.
// 0.67.0: per-IP mint ceiling for /lnurl/cb — 60 per rolling minute.
const lnurlpMintHits = new Map();
function lnurlpMintLimited(ip) {
  const now = Date.now(); const arr = (lnurlpMintHits.get(ip) || []).filter((t) => now - t < 60000);
  if (arr.length >= 60) { lnurlpMintHits.set(ip, arr); return true; }
  arr.push(now); lnurlpMintHits.set(ip, arr);
  if (lnurlpMintHits.size > 5000) lnurlpMintHits.clear();   // bounded
  return false;
}

function lnurlpMinMsat(chan, clientPubkey) {
  return (chan && chan.room_msat > 1000n)   // 0.84.0: room, not balance
    ? 1000
    : (Number(channelOpenFeeMsat(0, clientPubkey)) + 1000000);   // 0.90.0: this wallet's ladder step × scarcity — quote and charge agree
}

// ── JIT self-protection — v0.32.0 (S30, DP designs 26 Jul) ───────────
// Floor: coins aren't free even when pubkeys are. Curve: price the repeat
// externality instead of banning it. Counters persist across restarts.
const JIT_COUNTERS_PATH = require('path').join(DATA_DIR, 'jit-counters.json');  // v0.48 (D1)
// 0.57.0 (j, DP RULED S39): ROLLING 90-DAY WINDOW — count only opens
// inside the trailing window; a farmer's afternoon prices like a farmer,
// years of honest opens do not. Shape: pubkey -> { opens: [ms,...] },
// pruned to the window and capped at 50 stamps. MIGRATION = FULL AMNESTY
// (DP blessed): legacy bare integers carry no dates, a window cannot
// backfill them — they are dropped; everyone starts at zero in-window.
const JIT_WINDOW_MS = Math.max(1, parseInt(process.env.LSPS2_JIT_WINDOW_DAYS || '90', 10)) * 86400000;
let jitOpenCounters = {};  // pubkey -> { opens: [ms,...] }
try {
  const rawCounters = JSON.parse(require('fs').readFileSync(JIT_COUNTERS_PATH, 'utf8'));
  for (const [ck, cv] of Object.entries(rawCounters)) {
    if (cv && Array.isArray(cv.opens)) {
      jitOpenCounters[ck] = { opens: cv.opens.filter((ts) => Number.isFinite(ts)) };
    }
    // bare integers (pre-0.57.0) fall through — amnesty
  }
} catch (e) { jitOpenCounters = {}; }
function jitCountersPersist() {
  try { require('fs').writeFileSync(JIT_COUNTERS_PATH, JSON.stringify(jitOpenCounters)); }
  catch (e) { console.error(`[JIT] counters persist failed: ${e.message}`); }
}
// Prune to the window (and a 50-stamp cap), return the in-window count.
function jitInWindow(k) {
  const e = jitOpenCounters[k];
  if (!e || !Array.isArray(e.opens)) return 0;
  const cutoff = Date.now() - JIT_WINDOW_MS;
  e.opens = e.opens.filter((ts) => ts >= cutoff).slice(-50);
  return e.opens.length;
}
// 0.124.2 (DP 2026-11-10 "keep refused opens off the fee ladder"): a held open whose funding was never published
// (abandoned on the wallet's refusal, or cancelled) was counted at the open; its stamp comes off. The stamp taken is
// exactly the one this open wrote (kept on the held record as ladder_ts) — never another open's. Not found → nothing
// changed. jitRestoreOpen puts that stamp back for a record revived to a real channel.
function jitForgetOpen(pubkey, stampMs, why) {
  const k = String(pubkey || '').toLowerCase();
  const e = jitOpenCounters[k];
  if (!e || !Array.isArray(e.opens) || !Number.isFinite(Number(stampMs))) return false;
  const i = e.opens.indexOf(Number(stampMs));
  if (i < 0) return false;
  e.opens.splice(i, 1);
  jitCountersPersist();
  console.log(`[JIT] open taken off the fee ladder for ${k.slice(0, 16)}… (${why}) — ${e.opens.length} in the window now`);
  return true;
}
function jitRestoreOpen(pubkey, atMs, why) {
  const k = String(pubkey || '').toLowerCase();
  if (!/^[0-9a-f]{66}$/.test(k)) return false;
  if (!jitOpenCounters[k]) jitOpenCounters[k] = { opens: [] };
  jitOpenCounters[k].opens.push(Number.isFinite(Number(atMs)) && Number(atMs) > 0 ? Number(atMs) : Date.now());
  jitOpenCounters[k].opens.sort((a, b) => a - b);
  jitInWindow(k);
  jitCountersPersist();
  console.log(`[JIT] open put back on the fee ladder for ${k.slice(0, 16)}… (${why}) — ${jitOpenCounters[k].opens.length} in the window now`);
  return true;
}
function jitRecordOpen(pubkey) {
  const k = String(pubkey || '').toLowerCase();
  if (!jitOpenCounters[k]) jitOpenCounters[k] = { opens: [] };
  jitInWindow(k);
  let stamp = Date.now();
  while (jitOpenCounters[k].opens.includes(stamp)) stamp++;   // 0.124.2: a stamp names one open (a refused held open takes exactly its own off)
  jitOpenCounters[k].opens.push(stamp);
  jitRecordOpen.lastStamp = stamp;
  jitCountersPersist();
  console.log(`[JIT] open recorded for ${k.slice(0, 16)}… (${jitOpenCounters[k].opens.length} in ${Math.round(JIT_WINDOW_MS / 86400000)}d window)`);
  return jitOpenCounters[k].opens.length;
}
// ── 0.90.0 (S54, DP 2026-10-04 10:19 "Let's make the JIT fee ladder be 100, 400, 1000, 2000, 3000, 5000, 10,000 and
// 15,000 for each after that"): THE OPEN FEE LADDER. A wallet's n-th JIT open inside the window pays step n; the last
// step repeats. Replaces the free-opens + percent-step escalator. A setting that is not a list of whole numbers ≥ 0
// falls back to the default (JIT_FEE_LADDER_BAD — the boot line names it).
const JIT_FEE_LADDER_DEFAULT = [100, 400, 1000, 2000, 3000, 5000, 10000, 15000];
const { JIT_FEE_LADDER, JIT_FEE_LADDER_BAD } = (function () {
  const raw = process.env.JIT_FEE_LADDER_SATS;
  if (raw === undefined || String(raw).trim() === '') return { JIT_FEE_LADDER: JIT_FEE_LADDER_DEFAULT.slice(), JIT_FEE_LADDER_BAD: false };
  const v = String(raw).split(/[,;\s]+/).filter(Boolean).map((x) => Number(x.replace(/_/g, '')));
  const ok = v.length > 0 && v.length <= 50 && v.every((x) => Number.isInteger(x) && x >= 0);
  return ok ? { JIT_FEE_LADDER: v, JIT_FEE_LADDER_BAD: false } : { JIT_FEE_LADDER: JIT_FEE_LADDER_DEFAULT.slice(), JIT_FEE_LADDER_BAD: true };
})();
// The step for a wallet's n-th open (n ≥ 1); past the end of the ladder, the last step.
function jitLadderStepSats(n) { return JIT_FEE_LADDER[Math.min(Math.max(1, n | 0), JIT_FEE_LADDER.length) - 1]; }
// Which open the wallet's NEXT one is, inside the window (1 = its first).
function jitNextOpenNumber(pubkey) { return jitInWindow(String(pubkey || '').toLowerCase()) + 1; }
// ── end of the ladder
// v0.33.0 (S30): the scarcity multiplier — refreshed every 30s from the
// on-chain balance; changes are logged; the boot line prints the whole
// self-protection posture.
let scarcityCache = { mult_pct: 100, confirmed: null, headroom: null, ts: 0 };
function scarcityMultPct() { return scarcityCache.mult_pct; }

// 0.61.0 (S42, DP RULED "connect the two sources"): ONE derivation of the
// open fee from the setting that actually charges it (LSPS2_VAR_MIN_FEE_MSAT),
// so the advertised number can never drift from the enforced one by hand.
// Baseline = a fresh wallet on a calm box (both multipliers 100%). The live
// quote applies the same two multipliers lnurlpFeeMsat applies, for THIS
// wallet, right now — an amount, not a formula. applies_up_to_sats is the
// receive size above which the proportional term exceeds the minimum.
// 0.90.0: the baseline is a fresh wallet's first open on a calm box — the ladder's first step or the floor, the larger.
function openFeeBaselineSats() { return Math.ceil(Math.max(CONFIG.lsps2.open_fee_min_msat, jitLadderStepSats(1) * 1000) / 1000); }
function openFeeQuote(clientPubkey) {
  const minMsat = BigInt(CONFIG.lsps2.open_fee_min_msat);
  const n = clientPubkey ? jitNextOpenNumber(clientPubkey) : 1;
  const stepMsat = BigInt(jitLadderStepSats(n)) * 1000n;
  const lowMsat = stepMsat > minMsat ? stepMsat : minMsat;   // 0.90.0: this wallet's step, or the floor — before the % term
  const sc = BigInt(scarcityMultPct());
  const feeMsat = (lowMsat * sc) / 100n;
  const ppm = BigInt(CONFIG.lsps2.open_fee_ppm);
  const upTo = ppm > 0n ? Number((lowMsat * 1000000n) / ppm / 1000n) : null;
  return {
    next_open_fee_sats:  Number((feeMsat + 999n) / 1000n),
    applies_up_to_sats:  upTo,
    per_wallet_mult_pct: minMsat > 0n ? Number((lowMsat * 100n) / minMsat) : 100,   // kept for older readers: the step over the floor
    open_number:         n,                                                          // 0.90.0: which open the next one is
    ladder_sats:         JIT_FEE_LADDER.slice(),
    window_days:         Math.round(JIT_WINDOW_MS / 86400000),
    scarcity_mult_pct:   Number(sc),
    baseline_sats:       openFeeBaselineSats(),
  };
}

// 0.62.0 (S42 field specimen c5539c2f, 2026-08-31 19:50): LND-truth checks
// for A3. "Did this attempt create a channel?" is answered by LND's channel
// list and pending list, never by the error text.
async function jitChannelsToPeer(pubkey) {
  const pk = String(pubkey || '').toLowerCase();
  const r = await lndGet('/v1/channels').catch(() => null);
  return ((r && r.channels) || []).filter(c => String(c.remote_pubkey || '').toLowerCase() === pk).length;
}
async function jitPendingOpensToPeer(pubkey) {
  const pk = String(pubkey || '').toLowerCase();
  const r = await lndGet('/v1/channels/pending').catch(() => null);
  return ((r && r.pending_open_channels) || []).filter(p => String((p.channel && p.channel.remote_node_pub) || '').toLowerCase() === pk).length;
}
async function refreshScarcity() {
  stampLoop('scarcity', 30000);
  try {
    const b = await lndGet('/v1/balance/blockchain');
    const confirmed = parseInt(b.confirmed_balance || '0', 10);
    const floor = CONFIG.lsps2.jit_min_onchain_reserve_sats;
    const ramp = Math.max(1, CONFIG.lsps2.jit_scarcity_ramp_start_sats);
    const maxPct = CONFIG.lsps2.jit_scarcity_max_pct;
    const H = confirmed - floor;
    let pct = 100;
    if (H <= 0) pct = maxPct;
    else if (H < ramp) pct = Math.round(100 + (maxPct - 100) * (ramp - H) / ramp);
    const prev = scarcityCache.mult_pct;
    scarcityCache = { mult_pct: pct, confirmed, headroom: H, ts: Date.now() };
    if (pct !== prev) {
      console.log(`[SCARCITY] multiplier ${prev}% → ${pct}% (onchain ${confirmed}, headroom ${H}, ramp ${ramp}, floor ${floor})`);
    }
  } catch (e) { /* keep last known */ }
}
setInterval(refreshScarcity, 30000);
setTimeout(async () => {
  await refreshScarcity();
  const c = CONFIG.lsps2;
  const _g = jitGrantTerms();   // 0.90.0: the ladder and the grant, live — the ride's receipt
  console.log(`[JIT] self-protection: floor=${c.jit_min_onchain_reserve_sats} ramp_start=${c.jit_scarcity_ramp_start_sats} max_mult=${c.jit_scarcity_max_pct}% | ladder(per wallet, ${Math.round(JIT_WINDOW_MS / 86400000)}d)=${JIT_FEE_LADDER.join('/')} sats${JIT_FEE_LADDER_BAD ? ' (JIT_FEE_LADDER_SATS is not a list of whole numbers — the default is used)' : ''} | live_mult=${scarcityMultPct()}% onchain=${scarcityCache.confirmed} | grant=base ${_g.base} + ${_g.pct}% of the payment above ${_g.from}, ceiling ${_g.ceiling}${_g.bad ? ' (a JIT grant setting is not a whole number ≥ 0 — its default is used)' : ''}${RETIRED_0900_SET.length ? ' | IGNORED (retired): ' + RETIRED_0900_SET.join(', ') : ''}`);
  console.log(`[JIT] promise clock: quote ${CONFIG.lsps2.promise_validity_secs} s (an ask with no invoice secret), reservation ${CONFIG.lsps2.reservation_validity_hours} h (a registered promise) | caps: ${JIT_PROMISE_CAPS.per_wallet} live promises per wallet (the oldest idle one dropped over it), ${JIT_PROMISE_CAPS.total} in total (refused over it)`);   // 0.119.2
}, 6000);

async function jitReserveOk(fundingSats, who) {
  if (!CHANNEL_FOR_PAYMENT_OFFERED) {
    console.warn(`[RESERVE] JIT open REFUSED for ${who}: this release opens no channel for a payment`);
    return false;
  }
  try {
    const b = await lndGet('/v1/balance/blockchain');
    const confirmed = parseInt(b.confirmed_balance || '0', 10);
    const floor = CONFIG.lsps2.jit_min_onchain_reserve_sats;
    if (confirmed - fundingSats < floor) {
      console.warn(`[RESERVE] JIT open REFUSED for ${who}: onchain ${confirmed} − ${fundingSats} < floor ${floor}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`[RESERVE] balance check failed (${e.message}) — refusing open (fail-closed)`);
    return false;
  }
}

// 0.69.0 (S44, DP GO): THE ONE CHANNEL-OPENING FEE. Every rail calls this and
// nothing else computes an opening fee — LNURL delivery, the fixed bolt11 buy,
// the open-amount flush and its held-replay, and LSPS1 the day it returns.
// amountMsat = the payment the open is for; clientPubkey = the wallet (per-
// wallet escalator, v0.32.0); scarcityPct = the multiplier snapshotted when
// the terms were quoted (a promise's), else the live one (v0.33.0).
function channelOpenFeeMsat(amountMsat, clientPubkey, scarcityPct) {
  const ppmFee = (BigInt(amountMsat) * BigInt(CONFIG.lsps2.open_fee_ppm) + 999999n) / 1000000n;
  const floor = BigInt(CONFIG.lsps2.open_fee_min_msat);
  let base = ppmFee > floor ? ppmFee : floor;
  // 0.90.0 (S54, DP 10:19): the wallet's step on the open fee ladder — the fee is never below it
  const step = BigInt(jitLadderStepSats(clientPubkey ? jitNextOpenNumber(clientPubkey) : 1)) * 1000n;
  if (step > base) base = step;
  const sc = BigInt(parseInt(scarcityPct, 10) || scarcityMultPct());
  return (base * sc) / 100n;
}
function lnurlpFeeMsat(amountMsat, clientPubkey) { return channelOpenFeeMsat(amountMsat, clientPubkey); }

// 0.155.0: what the WALLET can send over this channel, as this node's LND lists it — the wallet's side, less the
// reserve the wallet must keep, less the same 1,000 sats (and the commitment's fee twice with one more HTLC where the
// wallet opened the channel). A READ for nwc-instant.js's balance check; the wallet's own engine decides when it pays.
function walletSideRoomMsat(c) {
  const remote = BigInt(c.remote_balance || '0');
  const reserve = BigInt((c.remote_constraints && c.remote_constraints.chan_reserve_sat) || c.remote_chan_reserve_sat || '0');
  let fees = 0n;
  if (c.initiator === false) {
    const commitFee = BigInt(c.commit_fee || '0');
    const feePerKw = BigInt(c.fee_per_kw || '0');
    fees = 2n * (commitFee + (172n * feePerKw + 999n) / 1000n);
  }
  const room = remote - reserve - fees - 1000n;
  return room > 0n ? room * 1000n : 0n;
}
// 0.155.0: THE WHOLE FEE of the first route of a route answer, as the paying wallet meets it. LND is asked from THIS
// node, so its total_fees_msat is the fee from this node onward; this node's own fee for forwarding the wallet's
// payment into the route's first channel is not in it (the wallet adds that hop from lsp_first_hop_policy). The sum
// of the two is what a fee limit is held against. → millisats, or null when the answer holds no route.
async function routeFeeSumMsat(lndResp) {
  const rt = lndResp && Array.isArray(lndResp.routes) && lndResp.routes[0];
  if (!rt || !Array.isArray(rt.hops) || rt.hops.length === 0) return null;
  const lndFee = Number(rt.total_fees_msat || 0) || Number(rt.total_fees || 0) * 1000;
  const forwarded = Number(rt.total_amt_msat || 0) || Number(rt.total_amt || 0) * 1000;
  let pol = lndResp.lsp_first_hop_policy || null;
  if (!pol) { try { pol = await lookupChannelPolicy(rt.hops[0].chan_id); } catch (_) { pol = null; } }
  const own = pol ? (Number(pol.fee_base_msat || 0) + Math.floor(forwarded * Number(pol.fee_proportional_millionths || 0) / 1000000)) : 0;
  return lndFee + own;
}

// 0.84.0 (S49, DP's journals — the third Push Key field finding): THE ROOM. What LND will actually send on our
// side of a channel is not local_balance: the channel reserve stays put, and the initiator (this LSP, on every
// JIT channel) must keep the commitment fee with one more HTLC plus LND's fee buffer (twice that, since 0.17).
// Reading local_balance sent a 1,000-sat push into a channel LND refused (TEMPORARY_CHANNEL_FAILURE on our own
// link) — the residue DP named on the LNURL rail. One function, every rail. Conservative by 1,000 sats.
const ROOM_MARGIN_SATS = 1000;
function channelRoomMsat(c) {
  const local = BigInt(c.local_balance || '0');
  const reserve = BigInt((c.local_constraints && c.local_constraints.chan_reserve_sat) || c.local_chan_reserve_sat || '0');
  let fees = 0n;
  if (c.initiator !== false) {   // absent = assume we opened it (every LiJ wallet channel is ours)
    const commitFee = BigInt(c.commit_fee || '0');
    const feePerKw = BigInt(c.fee_per_kw || '0');
    const htlcFee = (172n * feePerKw + 999n) / 1000n;   // one more HTLC output, 172 weight units
    fees = 2n * (commitFee + htlcFee);
  }
  const room = local - reserve - fees - BigInt(ROOM_MARGIN_SATS);
  return room > 0n ? room * 1000n : 0n;
}

// 0.127.0: the pick below is the FIRST of this list — every channel toward the wallet, the most room first (ties: the
// larger balance, then LND's order). deliverToWallet reads the whole list when no one channel has the room.
async function lnurlpClientChannels(clientPubkey) {
  try {
    const r = await lndGet('/v1/channels');
    const out = [];
    for (const c of (r.channels || [])) {
      if ((c.remote_pubkey || '').toLowerCase() !== clientPubkey.toLowerCase()) continue;
      if (jitFunding.isBlocked(String(c.channel_point || ''))) continue;
      const scid = (Array.isArray(c.alias_scids) && c.alias_scids.length) ? String(c.alias_scids[0]) : String(c.chan_id);
      out.push({ chan_id: String(c.chan_id), scid: scid, local_msat: BigInt(c.local_balance || '0') * 1000n, room_msat: channelRoomMsat(c), active: !!c.active, channel_point: String(c.channel_point || '') });
    }
    const cmp = (x, y) => (x > y ? -1 : (x < y ? 1 : 0));
    out.sort((a, b) => cmp(a.room_msat, b.room_msat) || cmp(a.local_msat, b.local_msat));
    return out;
  } catch (e) { return []; }
}
async function lnurlpClientChannel(clientPubkey) {
  // v0.27.0 (S30): best channel toward the client with LSP-side liquidity.
  // The ACTIVE gate is gone — a sleeping wallet's channel reads inactive,
  // which made every scan-while-asleep quote the JIT floor despite real
  // liquidity; held-claim delivery only needs the channel to EXIST (it
  // will be active when the wallet returns). Returns the ROUTING scid in
  // the alias dialect (alias_scids[0]) when present — LND's switch wants
  // the alias for option_scid_alias channels (the B-2 disease; the
  // trampoline never hit it because it echoes the intercepted alias).
  try {
    const r = await lndGet('/v1/channels');
    let best = null;
    for (const c of (r.channels || [])) {
      if ((c.remote_pubkey || '').toLowerCase() !== clientPubkey.toLowerCase()) continue;
      if (jitFunding.isBlocked(String(c.channel_point || ''))) continue;   // 0.124.1: a held channel being abandoned takes nothing
      const localMsat = BigInt(c.local_balance || '0') * 1000n;
      const roomMsat = channelRoomMsat(c);   // 0.84.0: what LND will send, not what it holds
      const scid = (Array.isArray(c.alias_scids) && c.alias_scids.length)
        ? String(c.alias_scids[0]) : String(c.chan_id);
      if (!best || roomMsat > best.room_msat || (roomMsat === best.room_msat && localMsat > best.local_msat)) {
        best = { chan_id: String(c.chan_id), scid: scid, local_msat: localMsat, room_msat: roomMsat, active: !!c.active, channel_point: String(c.channel_point || '') };   // 0.104.0: the point, for the guard
      }
    }
    return best;
  } catch (e) { return null; }
}

// 0.67.0 (rule 3 + in-flight truth): once an attempt has gone to LND and LND
// still owns it (a deadline passed, or LND says a prior attempt is in flight),
// the belt must NOT fire another SendToRoute — it asks LND what became of the
// payment (ListPayments, in the UM890 macaroon) and acts on the answer:
// SUCCEEDED ⇒ settle the outer with the preimage (closes the loss hole where a
// receiver claiming after the 25 s RPC deadline was paid without the outer
// ever settling); FAILED with a permanent code ⇒ cancel the outer (refund the
// sender now); IN_FLIGHT ⇒ wait. Where ListPayments is not permitted (the
// Umbrel's delegate-free key) the belt re-sends at most once a minute — LND
// refuses a duplicate harmlessly — and says so once per boot.
const LNURLP_PERMANENT_CODES = new Set(['INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS', 'INVALID_ONION_VERSION', 'INVALID_ONION_HMAC', 'INVALID_ONION_KEY', 'INVALID_ONION_PAYLOAD']);
let lnurlpListPaymentsBlind = false;
async function lnurlpProbeInflight(name, entry) {
  if (lnurlpListPaymentsBlind) {
    entry._outran = true;   // 0.163.1: this key cannot learn what became of a send LND still owns — the hold is never cancelled from here on; LND ends it
    if (Date.now() - entry._inflight_at > 60000) delete entry._inflight_at;   // allow one re-send a minute
    return;
  }
  // 0.163.1: the whole list since the payment arrived (before: the last 100), and an error is an error — LND's error body comes back as data
  const look = await lijDelegate._test.lookupPaymentByHash((_m, p) => lndGet(p), entry.hash, Math.floor(Number(entry.accepted_at || entry.reserved_at || 0) / 1000) - 600);
  if (entry.status !== 'accepted' || !entry._inflight_at) return;   // 0.163.1: the send's own answer came while LND was asked
  if (look.unknown) {
    const e = { message: look.unknown };
    if (/permission|403|401/i.test(e.message)) { lnurlpListPaymentsBlind = true; console.warn('[LNURLP] in-flight truth unavailable: ListPayments is not in this macaroon — the belt will re-send once a minute instead'); }
    return;
  }
  const pay = look.found;
  if (!pay) { if (Date.now() - entry._inflight_at > 120000) { delete entry._inflight_at; delete entry.send_started_at; } return; }
  if (pay.status === 'SUCCEEDED' && /^[0-9a-f]{64}$/i.test(String(pay.payment_preimage || ''))) {
    entry.preimage = Buffer.from(pay.payment_preimage, 'hex').toString('base64');   // 0.114.0 (F3)
    try { await lndSettleHoldOrThrow(entry.preimage); }
    catch (e) {
      entry.status = 'settle_pending'; entry.settle_error = String(e.message || e).slice(0, 160); entry.settle_tries = (entry.settle_tries || 0) + 1; delete entry._inflight_at; lnurlpPersist();
      console.error(`[LNURLP] ${name}: OUTER SETTLE FAILED after late inner success (${entry.settle_error}) — hash=${entry.hash} settle_pending, the watcher retries`);
      return;
    }
    entry.status = 'settled'; entry.settled_at = Date.now(); delete entry._inflight_at; delete entry.send_started_at; delete entry.settle_error; lnurlpPersist(); lnurlpStopWatch(entry.hash);
    console.log(`[LNURLP] ${name}: SETTLED (late — inner succeeded after the RPC deadline) hash=${entry.hash.slice(0,16)}…`);
    zapSettled(name, entry);   // 0.131.0
  } else if (pay.status === 'FAILED') {
    delete entry._inflight_at; delete entry.send_started_at;
    const reason = String(pay.failure_reason || '');
    if (/INCORRECT_PAYMENT_DETAILS/.test(reason)) {
      console.warn(`[LNURLP] ${name}: recipient refused (${reason}) — cancelling the held original now`);
      await lnurlpCancelOuter(name, entry, 'recipient refused: ' + reason);
    }
  }
}
// 0.78.0 (S47, DP: the same-LSP delegate fix — "one check, then the standard hold and JIT"): ONE
// delivery for every rail that pays a wallet on this LSP. The LNURLP held claim and the delegate
// rail's held spend both come here: find the wallet's channel; open one (zero-conf JIT, the fee
// law) if there is none with room; then ONE HTLC over it for the given hash + payment secret.
//   feeMsat (optional): a FIXED skim the wallet already agreed to (an LSPS2 promise's fee). When
//   absent, the fee is channelOpenFeeMsat when a JIT open is needed and 0 otherwise.
// Returns one of:
//   { kind: 'attempt', attempt, innerMsat, feeMsat, chan }   — LND ran the HTLC; read attempt.status
//   { kind: 'refuse', reason }   — permanent for this amount (fee ≥ amount; the reserve floor)
//   { kind: 'retry', reason }    — try again on the next sweep (open failed, no tip, channel unlisted)
//   { kind: 'rejected', error }  — SendToRoute rejected before an attempt existed
// 0.117.0 (S63, Kimi round 2 F21 — DP "Go ahead … be triply careful"): ONE CHANNEL OPEN PER WALLET AT A TIME on the
// delivery rail. Two deliveries to one wallet in the same moment (an address sweep and a Push claim; two payments to
// one name) both saw "no room", both passed the reserve check (the chain balance has not moved yet) and both opened —
// two channels, two chain fees, the floor undercut by one funding; and a 'retry' after the RPC deadline re-entered
// while LND was still opening the first. Now the second caller answers 'retry' (the sweep's next tick, as any retry);
// the reserve check subtracts fundings committed to opens in flight; a re-entry asks LND for pending channels to the
// wallet before opening again; after a deadline the record stays 90 s so the next tick asks LND first. The JIT
// interceptor path (openChannelAndForward) is untouched — it has its own per-promise lock and settle-all.
const deliverOpening = new Map();   // client pubkey → { at, sizeSats, tag, deadline: bool }
const DELIVER_OPEN_HOLD_MS = 90000;
function deliverReservedFundingSats() { let s = 0; for (const o of deliverOpening.values()) s += Number(o.sizeSats) || 0; return s; }
async function deliverToWallet({ client, hashHex, secretHex, amountMsat, feeMsat: fixedFeeMsat, finalCltvDelta, tag, jitTag, only }) {
  let guardCp = '';   // 0.104.0: set when THIS call opened the channel; its payment's outcome is reported to the guard below
  let heldCp = '';    // 0.124.0: set when THIS call opened the channel with its funding HELD — paid → publish, failed → abandon
  let openedCp = '';  // 0.127.1: the funding point of the channel THIS call opened
  const amt = BigInt(amountMsat);
  const T = tag || 'deliver';
  let chan = await lnurlpClientChannel(client);
  let feeMsat = 0n;
  // 0.159.0 (merge.js — r4 §8): `only` is set by a merge and by nothing else. ONE channel carries this payment, or it is
  // refused: { channelPoint } = through THAT channel (not listed, or without the room → refuse; never another channel,
  // never in parts, never a channel opened); { newChannelSats } = through a channel opened now at THAT size and no
  // other. Why: the pick above takes the wallet's channel with the most room, and that need not be the channel that
  // stays — the payment could go into a channel that is about to close. (0.160.0, corrected: this comment said a merge's
  // own channels are full on this box's side the moment the wallet has sent out of them. They are not: while this box
  // only HOLDS the wallet's shards, they are not on its side of those channels.)
  if (only) {
    if (only.channelPoint) {
      chan = (await lnurlpClientChannels(client)).find((c) => c.channel_point === String(only.channelPoint)) || null;
      if (!chan) return { kind: 'refuse', reason: 'the channel named for this payment is not listed' };
      if (chan.room_msat < amt) return { kind: 'refuse', reason: 'the channel named for this payment lacks the room' };
    } else if (Number.isSafeInteger(only.newChannelSats) && only.newChannelSats > 0) chan = null;
    else return { kind: 'refuse', reason: 'only: neither a channel nor a size' };
  }
  if (chan && deliverOpening.has(client)) deliverOpening.delete(client);   // 0.117.0 (F21): the channel is listed — whatever open we remembered is done
  // 0.127.0: no ONE channel has the room, but the wallet's channels together do → the payment goes in parts, one per
  // channel, under the one hash; nothing is opened and no fee is taken. A new channel only when the total is short.
  if (chan && chan.room_msat < amt) {
    const plan = deliverParts.plan(await lnurlpClientChannels(client), amt, DELIVER_PARTS);
    if (plan && plan.length > 1) return deliverInParts({ client, hashHex, secretHex, amt, finalCltvDelta, T, plan });
  }
  if (!chan || chan.room_msat < amt) {   // 0.84.0: the room LND will send (reserve, commit fee, fee buffer, margin already off)
    // JIT path: same fee law as every channel-opening receive (or the fee the wallet was promised).
    feeMsat = (fixedFeeMsat !== undefined && fixedFeeMsat !== null) ? BigInt(fixedFeeMsat) : lnurlpFeeMsat(amt, client);
    if (amt <= feeMsat) {
      console.warn(`[${T}]: ${amt} msat <= opening fee ${feeMsat} — refusing`);
      return { kind: 'refuse', reason: 'amount under opening fee' };
    }
    const sizeSats = (only && only.newChannelSats) || computeChannelSizeSats(String(amt));   // 0.159.0: a merge's new channel has the size the merge names
    if (jitGuard.halted()) {   // 0.104.0: JIT is off after three wallets' funded-but-failed opens in 24 h, until released
      console.error(`[JIT-GUARD] JIT is OFF — no channel for ${client.slice(0,16)}… (${T}); release from the Console`);
      return { kind: 'refuse', reason: 'JIT opens are halted by the guard' };
    }
    if (jitGuard.walletBlocked(client)) {   // 0.111.0: this wallet's own failed opens — only this wallet is refused
      console.error(`[JIT-GUARD] wallet ${client.slice(0,16)}… is BLOCKED from JIT opens (${T}) — its own failed opens; clears 24 h after the last, or from the Console`);
      return { kind: 'refuse', reason: 'this wallet is blocked from JIT opens by the guard' };
    }
    // 0.117.0 (F21): one open per wallet at a time — another delivery is opening for this wallet right now (retry: the
    // sweep's next tick), or the last open's RPC outran its deadline less than 90 s ago: then LND's pending list says
    // whether that open landed (wait for it to list) or not (open again). The pending list is read ONLY after a
    // deadline — a wallet with some other pending channel (a channel pool's, say) is not held back by it.
    const _op = deliverOpening.get(client);
    if (_op && Date.now() - _op.at < DELIVER_OPEN_HOLD_MS) {
      if (!_op.deadline) {
        console.log(`[${T}]: an open to ${client.slice(0,16)}… is in flight (${_op.tag}, ${Math.round((Date.now() - _op.at) / 1000)} s ago) — this delivery waits (retry)`);
        return { kind: 'retry', reason: 'an open to this wallet is in flight' };
      }
      let _pendingToPeer = 0;
      try { _pendingToPeer = await jitPendingOpensToPeer(client); } catch (_) { _pendingToPeer = 0; }
      if (_pendingToPeer > 0) {
        console.log(`[${T}]: the open to ${client.slice(0,16)}… that outran its deadline ${Math.round((Date.now() - _op.at) / 1000)} s ago is pending in LND — waiting for it to list (retry), not opening another`);
        return { kind: 'retry', reason: 'a channel to this wallet is already opening' };
      }
      console.log(`[${T}]: the open to ${client.slice(0,16)}… that outran its deadline is neither pending nor listed — opening again`);
      deliverOpening.delete(client);
    } else if (_op) deliverOpening.delete(client);
    if (!(await jitReserveOk(sizeSats + deliverReservedFundingSats(), jitTag || T))) {   // 0.117.0 (F21): the reserve counts the opens in flight
      return { kind: 'refuse', reason: 'LSP on-chain reserve floor' };
    }
    console.log(`[${T}]: no usable channel — zero-conf JIT open ${sizeSats} sats to ${client.slice(0,16)}…`);
    deliverOpening.set(client, { at: Date.now(), sizeSats, tag: T, deadline: false });
    try {
      leaseRememberWalletPeer(client);   // 0.72.3: a JIT open marks the peer as a wallet for the lease
      // 0.124.0 (wallet trusts LSP): the ONE open — held when the wallet carries the bit, else today's OpenChannelSync
      const opened = await openJitChannel({ client, sizeSats, tag: T });
      heldCp = opened.held ? opened.cp : '';
      openedCp = String(opened.cp || '');
    } catch (e) {
      console.error(`[${T}]: open failed (${e.message}) — will retry`);
      if (/DEADLINE|deadline|timed? ?out/i.test(String(e.message || e))) { const o = deliverOpening.get(client); if (o) o.deadline = true; }   // 0.117.0 (F21): LND may still be opening — the record stays 90 s; the next tick asks LND's pending list first
      else deliverOpening.delete(client);
      return { kind: 'retry', reason: 'open failed: ' + e.message };
    }
    // 0.127.1 (DP's journal, 2026-11-11 05:56 on the UM890): a wallet that ALREADY had a channel without the room kept
    // that channel here — the wait below ran only while `chan` was empty — so the payment went into the old channel
    // (LND: TEMPORARY_CHANNEL_FAILURE on our own link), the new channel was abandoned, the guard filed the failure under
    // the old channel's point, and two tries blocked the wallet from JIT opens. The channel to deliver over is the one
    // THIS call opened, found by its funding point.
    chan = null;
    for (let i = 0; i < 24 && !chan; i++) {
      await new Promise((r2) => setTimeout(r2, 500));
      const _all = await lnurlpClientChannels(client);
      chan = (openedCp ? _all.find((c) => c.channel_point === openedCp) : _all.find((c) => c.room_msat >= amt - feeMsat)) || null;
    }
    deliverOpening.delete(client);   // 0.117.0 (F21): the open call returned — listed or not, the next caller reads LND
    if (only && chan && chan.channel_point !== openedCp) chan = null;   // 0.159.0: a merge's new channel is the one THIS call opened, or none
    if (!chan) {
      console.error(`[${T}]: opened channel never listed — retry`);
      if (heldCp) jitHeldFailed(heldCp, 'opened channel never listed');   // 0.124.0: a held channel LND does not list — abandon; the sweep would too
      return { kind: 'retry', reason: 'opened channel never listed' };
    }
    jitRecordOpen(client);   // v0.32.0: per-wallet open counter
    if (heldCp) jitFunding.noteLadder(heldCp, jitRecordOpen.lastStamp);   // 0.124.2: a held open that ends refused takes this stamp off again
    guardCp = chan.channel_point || ''; jitGuard.recordOpen(guardCp, client, sizeSats, T.toLowerCase().split(' ')[0], !!heldCp);   // 0.104.0 · 0.124.0: held
    if (heldCp && heldCp !== guardCp) console.warn(`[${T}]: the held funding ${heldCp} is not the channel LND lists for this wallet (${guardCp}) — the sweep sorts it out`);
  }
  const innerMsat = (amt - feeMsat).toString();
  const info = await lndGet('/v1/getinfo').catch(() => null);
  const tip = (info && info.block_height) || 0;
  if (!tip) { console.warn(`[${T}] no live tip — retry`); return { kind: 'retry', reason: 'no live tip' }; }
  const expiry = tip + Math.max(80, Number(finalCltvDelta) || 0);
  const route = {
    total_time_lock: expiry,
    total_amt_msat: innerMsat,
    hops: [{
      chan_id: chan.scid,   // v0.27.0 (S30): alias dialect — see H1
      expiry: expiry,
      amt_to_forward_msat: innerMsat,
      fee_msat: '0',
      pub_key: client,
      tlv_payload: true,
      mpp_record: {
        payment_addr: Buffer.from(secretHex, 'hex').toString('base64'),
        total_amt_msat: innerMsat,
      },
    }],
  };
  console.log(`[${T}]: delivering ${innerMsat} msat (fee ${feeMsat}) via scid=${chan.scid} (chan_id=${chan.chan_id}, active=${chan.active}, room=${chan.room_msat} msat) hash=${hashHex.slice(0,16)}…`);
  let attempt;
  try {
    attempt = await sendToRouteV2Hard(routerClient, Buffer.from(hashHex, 'hex'), route, CONFIG.lsps2.sendtoroute_timeout_ms, T);  /* F3 v0.37.0 */
  } catch (e) {
    if (guardCp && !/DEADLINE_EXCEEDED|hard.?timeout|in flight|already/i.test(String(e.message || e))) {
      jitGuard.fail(guardCp, 'reject: ' + String(e.message || e));   // 0.104.0
      if (heldCp) jitHeldFailed(heldCp, 'reject: ' + String(e.message || e));   // 0.124.0: a verdict before an attempt existed — abandon
    }
    return { kind: 'rejected', error: String(e.message || e) };
  }
  if (guardCp) {   // 0.104.0: this call's open — its payment's outcome (a hard timeout is LND's to finish, not a verdict)
    if (attempt && attempt.status === 'SUCCEEDED' && attempt.preimage && attempt.preimage.length) {
      jitGuard.settle(guardCp);
      if (heldCp && heldCp === guardCp) jitHeldPaid(heldCp, 'the wallet claimed (' + T + ')');   // 0.124.0: the funding is published now · 0.124.1: only when the payment went over the held channel (another listed channel carried it → the held one stays unclaimed; the sweep abandons it idle)
      else if (heldCp) console.warn(`[${T}]: the payment went over ${guardCp}, not the held channel ${heldCp} — the held funding stays unpublished; the sweep decides`);
    } else if (attempt && attempt.status !== 'HARD_TIMEOUT') {
      jitGuard.fail(guardCp, String((attempt.failure && attempt.failure.code) || attempt.status || 'failed'));
      if (heldCp) jitHeldFailed(heldCp, String((attempt.failure && attempt.failure.code) || attempt.status || 'failed'));   // 0.124.0: refused — abandon
    }
    // a HARD_TIMEOUT on a held channel: LND still owns the inner payment; the caller's probe decides, and the sweep
    // publishes when the wallet's balance shows the claim or abandons an empty channel 10 min idle
  }
  return { kind: 'attempt', attempt, innerMsat, feeMsat, chan };
}

// 0.127.0: the delivery in parts (see deliver-parts.js). Each part is ONE HTLC over its own channel with the SAME hash
// and payment secret; every part's mpp_record names the WHOLE amount, so the wallet holds the parts until all have
// arrived and then claims them together — one preimage. LND takes several SendToRoute calls for one hash as one
// payment and refuses a part that would take it over the total. The first part goes out alone, a moment ahead, so LND
// has the payment on its books before the others arrive. A channel that is not active yet (the wallet has only just
// connected) → 'retry', never a part LND would fail on our own link while the others wait in the wallet.
const DELIVER_PARTS = { maxParts: parseInt(process.env.LSPS2_DELIVER_MAX_PARTS || '4', 10), minPartMsat: BigInt(parseInt(process.env.LSPS2_DELIVER_MIN_PART_SATS || '1000', 10)) * 1000n };
async function deliverInParts({ client, hashHex, secretHex, amt, finalCltvDelta, T, plan }) {
  const idle = plan.filter((p) => !p.chan.active);
  if (idle.length) {
    console.log(`[${T}]: ${amt} msat fits the wallet's channels together (${plan.length} parts) but ${idle.length} of them ${idle.length === 1 ? 'is' : 'are'} not active yet — retry`);
    return { kind: 'retry', reason: 'a channel for a part is not active yet' };
  }
  const info = await lndGet('/v1/getinfo').catch(() => null);
  const tip = (info && info.block_height) || 0;
  if (!tip) { console.warn(`[${T}] no live tip — retry`); return { kind: 'retry', reason: 'no live tip' }; }
  const expiry = tip + Math.max(80, Number(finalCltvDelta) || 0);
  const addr = Buffer.from(secretHex, 'hex').toString('base64');
  const routeFor = (p) => ({
    total_time_lock: expiry,
    total_amt_msat: p.msat.toString(),
    hops: [{ chan_id: p.chan.scid, expiry: expiry, amt_to_forward_msat: p.msat.toString(), fee_msat: '0', pub_key: client, tlv_payload: true,
      mpp_record: { payment_addr: addr, total_amt_msat: amt.toString() } }],
  });
  console.log(`[${T}]: delivering ${amt} msat (fee 0) in ${plan.length} parts — ${plan.map((p) => `${p.msat} msat via scid=${p.chan.scid} (room=${p.chan.room_msat})`).join(', ')} hash=${hashHex.slice(0,16)}…`);
  const send = (p) => sendToRouteV2Hard(routerClient, Buffer.from(hashHex, 'hex'), routeFor(p), CONFIG.lsps2.sendtoroute_timeout_ms, T);
  const calls = [send(plan[0])];
  await new Promise((r2) => setTimeout(r2, 200));
  for (const p of plan.slice(1)) calls.push(send(p));
  const out = deliverParts.combine(await Promise.allSettled(calls));
  if (out.kind === 'rejected') return out;
  if (out.attempt.status !== 'SUCCEEDED') console.warn(`[${T}]: the delivery in ${plan.length} parts did not succeed (status=${out.attempt.status} code=${(out.attempt.failure && out.attempt.failure.code) || 'unknown'})`);
  return { kind: 'attempt', attempt: out.attempt, innerMsat: amt.toString(), feeMsat: 0n, chan: plan[0].chan, parts: plan.length };
}

// 0.83.0 (S49, DP GO — PUSH KEY, the first field finding): the ONE answer to "can this wallet take N msat
// from this provider right now, and at what fee?" — deliverToWallet's law, read without acting: room in
// the wallet's channel (the same 50-sat margin) → in full, fee 0; no room → a JIT open at THE ONE
// opening fee (channelOpenFeeMsat) with the fee out of the amount, unless the amount is under that fee
// or the on-chain reserve floor forbids the open. min_msat is lnurlpMinMsat's floor: the smallest a
// payer can send to this wallet today (quote and charge agree — v0.32.0×v0.33.0).
async function walletReceivable(client, amountMsat) {
  const amt = BigInt(amountMsat);
  const chans = await lnurlpClientChannels(client);
  const chan = chans[0] || null;
  const parts = (chan && chan.room_msat < amt) ? deliverParts.plan(chans, amt, DELIVER_PARTS) : null;   // 0.127.0: the channels together
  const room = (parts && parts.length > 1) ? deliverParts.totalRoomMsat(chans) : (chan ? chan.room_msat : 0n);   // 0.84.0: the room LND will send
  const minMsat = String(lnurlpMinMsat(chan, client));
  if (chan && room >= amt) return { ok: true, mode: 'channel', fee_msat: '0', receivable_msat: String(room), min_msat: minMsat };
  const fee = channelOpenFeeMsat(amt, client);
  if (amt <= fee) return { ok: false, reason: 'under_open_fee', fee_msat: String(fee), receivable_msat: String(room), min_msat: minMsat };
  const sizeSats = computeChannelSizeSats(String(amt));
  if (!(await jitReserveOk(sizeSats, 'receivable-check ' + client.slice(0, 16) + '…'))) return { ok: false, reason: 'provider_reserve', fee_msat: String(fee), receivable_msat: String(room), min_msat: minMsat };
  return { ok: true, mode: 'open', fee_msat: String(fee), receivable_msat: String(room), min_msat: minMsat, delivered_msat: String(amt - fee) };
}

async function lnurlpDeliver(name, entry) {
  if (entry.status !== 'accepted' || entry._delivering) return;
  if (entry._inflight_at) { await lnurlpProbeInflight(name, entry); return; }
  const rec = lnurlpRegistry[name];
  if (!rec) return;
  const client = rec.client_pubkey;
  if (!(await isPeerConnected(client))) return;   // v0.34.0: peer truth, not registry   // wake already sent; reconnect sweep retries
  if (entry.status !== 'accepted' || entry._delivering || entry._inflight_at || lnurlpCancelling.has(entry.hash)) return;   // 0.163.1: looked at again after the wait above — and taken in the same step
  entry._delivering = true;
  entry.send_started_at = Date.now(); lnurlpPersist();   // 0.163.1: on disk before the send — a stop in the middle of it is followed by asking LND (lnurlpBootResume)
  const nothingPaid = () => { delete entry.send_started_at; lnurlpPersist(); };
  try {
    const amt = BigInt(entry.amount_msat);
    // 0.134.0: a seller's subscription payment — the seller service's fee (SUBS_SELLER_FEE_PCT, capped) comes off what is
    // delivered; the payer's invoice is settled whole. Nothing is taken on any other payment.
    const subsFee = (entry.subs && !entry.subs.no_fee) ? subs.feeMsat(amt) : 0n;   // a seller on the monthly Seller service pays no share
    // 0.78.0: ONE delivery for every rail that pays a wallet on this LSP (see deliverToWallet)
    const out = await deliverToWallet({ client, hashHex: entry.hash, secretHex: entry.secret, amountMsat: amt - subsFee, tag: `LNURLP ${name}`, jitTag: 'lnurlp:' + name });
    if (out.kind === 'refuse') { await lnurlpCancelOuter(name, entry, out.reason); return; }
    if (out.kind === 'retry') { nothingPaid(); return; }   // logged inside; the next sweep retries
    if (out.kind === 'rejected') {
      console.error(`[LNURLP] ${name}: sendToRouteV2 rejected: ${out.error}`);
      if (/attempted value exceeds|DEADLINE_EXCEEDED|payment in flight|already/i.test(out.error)) entry._inflight_at = Date.now();   // 0.67.0: LND still owns an attempt — probe, don't re-send
      else nothingPaid();
      return;
    }
    const attempt = out.attempt, innerMsat = out.innerMsat, feeMsat = out.feeMsat;
    if (!attempt || attempt.status !== 'SUCCEEDED') {
      const fc = attempt && attempt.failure ? attempt.failure.code : 'unknown';
      const fsrc = attempt && attempt.failure ? attempt.failure.failure_source_index : undefined;   // 0.76.1: 0 = this node's own link, 1 = the wallet
      if (attempt && attempt.status === 'HARD_TIMEOUT') { entry._inflight_at = Date.now(); console.error(`[LNURLP] ${name}: attempt abandoned at the hard timeout — LND still owns it; probing`); return; }
      if (LNURLP_PERMANENT_CODES.has(fc)) {
        // 0.67.0 (rule 3): a definitive refusal ends the payment — the sender's sats go back now.
        console.warn(`[LNURLP] ${name}: recipient refused (${fc}) — cancelling the held original now, hash=${entry.hash.slice(0,16)}…`);
        await lnurlpCancelOuter(name, entry, 'recipient refused: ' + fc);
        return;
      }
      console.error(`[LNURLP] ${name}: inner leg did not succeed (status=${attempt ? attempt.status : 'none'} code=${fc} source=${fsrc === undefined ? '?' : fsrc}) — retry next sweep`);
      nothingPaid();
      return;
    }
    const preB64 = Buffer.isBuffer(attempt.preimage)
      ? attempt.preimage.toString('base64')
      : Buffer.from(attempt.preimage, attempt.preimage.length === 64 ? 'hex' : 'base64').toString('base64');
    entry.preimage = preB64; entry.delivered_msat = String(innerMsat); entry.fee_kept_msat = String(BigInt(feeMsat || 0) + subsFee);   // 0.114.0 (F3): kept — a settle that fails is retried with it · 0.134.0: with the seller service's fee
    if (subsFee > 0n) entry.subs_fee_msat = subsFee.toString();
    try {
      await lndSettleHoldOrThrow(preB64);
    } catch (e) {
      // 0.114.0 (F3): the recipient is paid; the payer's HTLC stays ACCEPTED until the settle lands — settle_pending,
      // the watcher retries the settle alone (never the inner); the bookkeeping follows the real settle
      entry.status = 'settle_pending'; entry.settle_error = String(e.message || e).slice(0, 160); entry.settle_tries = (entry.settle_tries || 0) + 1;
      delete entry._delivering; lnurlpPersist();
      console.error(`[LNURLP] ${name}: OUTER SETTLE FAILED after inner success (${entry.settle_error}) — hash=${entry.hash} settle_pending, the watcher retries`);
      return;
    }
    entry.status = 'settled';
    entry.settled_at = Date.now();
    delete entry._delivering; delete entry.settle_error; delete entry.send_started_at;
    lnurlpPersist();
    lnurlpStopWatch(entry.hash);
    console.log(`[LNURLP] ${name}: SETTLED ${innerMsat} msat delivered, fee ${feeMsat} msat kept, hash=${entry.hash.slice(0,16)}…`);
    plRecord(feeMsat > 0n ? 'open_fee' : 'hold_fee', { msat: Number(feeMsat), moved_msat: Number(innerMsat), wallet: client, name, hash: entry.hash });   // 0.72.0 PL ledger · 0.76.0: moved_msat = what was delivered
    if (subsFee > 0n) plRecord('subs_fee', { msat: Number(subsFee), moved_msat: Number(innerMsat), wallet: client, name, hash: entry.hash });   // 0.134.0: the seller service's fee, its own line
    leaseTouch(client, 'lnurl:delivered');   // 0.73.0
    zapSettled(name, entry);   // 0.131.0
    subsOneUseSettled(name, entry);   // 0.134.0
  } finally {
    delete entry._delivering;
  }
}

// 0.91.0 (S55, DP 2026-10-04 "Go", item 1): a chit (delegate.js) paying a wallet's Lightning address on THIS LSP. The
// invoice the address minted is this node's own hold invoice, which LND will not pay itself; the delegate rail takes
// it instead: the entry leaves 'reserved' for 'chit' FIRST (so the watcher's next look and every sweep leave it
// alone), the watcher stops, LND's invoice is cancelled (nobody else can pay it now), and the delegate rail delivers
// to the wallet with the entry's own hash and secret through deliverToWallet — the one delivery every rail shares.
// The entry ends 'settled' (settled_by: chit) or 'burned' (lnurlpChitDone). Only a 'reserved' entry can be taken:
// minted for this payment and not yet paid by anyone.
function lnurlpEntryByHash(hashHex) {
  const h = String(hashHex || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) return null;
  for (const [name, rec] of Object.entries(lnurlpRegistry)) {
    const entry = (rec.entries || []).find((e) => e.hash === h);
    if (entry) return { name, rec, entry };
  }
  return null;
}
function lnurlpOwnEntry(hashHex) {
  const f = lnurlpEntryByHash(hashHex);
  if (!f || !/^0[23][0-9a-f]{64}$/.test(String(f.rec.client_pubkey || '').toLowerCase()) || !f.entry.secret) return null;
  return { name: f.name, client: String(f.rec.client_pubkey).toLowerCase(), secret: f.entry.secret, status: f.entry.status, amount_msat: f.entry.amount_msat };
}
async function lnurlpTakeForChit(hashHex, tag) {
  const f = lnurlpEntryByHash(hashHex);
  if (!f || f.entry.status !== 'reserved') return false;
  f.entry.status = 'chit'; f.entry.chit_at = Date.now(); f.entry.chit = String(tag || 'delegate');
  lnurlpStopWatch(f.entry.hash);
  lnurlpPersist();
  try {
    await lndPost('/v2/invoices/cancel', { payment_hash: Buffer.from(f.entry.hash, 'hex').toString('base64') });
  } catch (e) {
    console.warn(`[LNURLP] ${f.name}: cancelling the invoice a chit took failed (${e.message}) — only the chit's page held it`);
  }
  console.log(`[LNURLP] ${f.name}: a chit takes this invoice (${f.entry.chit}) — LND's invoice cancelled; the delegate rail delivers hash=${f.entry.hash.slice(0,16)}…`);
  return true;
}
function lnurlpChitDone(hashHex, ok, why) {
  const f = lnurlpEntryByHash(hashHex);
  if (!f || f.entry.status !== 'chit') return;
  if (ok) { f.entry.status = 'settled'; f.entry.settled_at = Date.now(); f.entry.settled_by = 'chit'; }
  else { f.entry.status = 'burned'; f.entry.burn_reason = 'chit: ' + String(why || 'failed').slice(0, 120); }
  lnurlpPersist();
  console.log(`[LNURLP] ${f.name}: chit ${ok ? 'delivered — entry settled' : 'did not deliver — entry burned (' + String(why || 'failed').slice(0, 80) + ')'} hash=${f.entry.hash.slice(0,16)}…`);
}

// 0.158.0 (the operator, 2026-12-24: "agreed. Go ahead."): A NEW AMOUNT UNDER THE SAME REGISTER STAMP TAKES THE PLACE
// OF THE FIRST UNPAID REQUEST. Called once the new invoice exists and its record is written, so the payor is never
// left with neither. THE ORDER IS THE SAFETY: the old entry leaves 'reserved' HERE, in the same step as the check,
// before LND is asked anything — the watcher starts a delivery only from 'reserved' (lnurlpWatch), so from this line
// on nothing can be delivered on the old hash, whatever arrives on it. An entry that has already left 'reserved' (a
// payment arrived on it while the new invoice was being made) is NOT touched: that payment goes its way, as before.
// LND's own invoice is then cancelled (asked up to four times); a payment that reaches it in between is sent back by
// that cancel, or by the invoice's own end. Returns true when the old entry was taken back.
function lnurlpRegisterReplace(name, old, neu) {
  if (!old || !neu || old === neu || old.status !== 'reserved') return false;
  old.status = 'burned'; old.burn_reason = 'replaced: a new amount under the same Register stamp'; old.replaced_by = neu.hash; old.replaced_at = Date.now();
  if (neu.register) neu.register.replaces = old.hash;
  lnurlpStopWatch(old.hash);
  lnurlpPersist();
  const body = { payment_hash: Buffer.from(old.hash, 'hex').toString('base64') };
  let tries = 0;
  const ask = () => {
    tries++;
    lndPost('/v2/invoices/cancel', body).then(() => {
      console.log(`[LNURLP] ${name}: the replaced Register invoice is cancelled at LND hash=${old.hash.slice(0, 16)}…`);
    }).catch((e) => {
      if (tries < 4) { const t = setTimeout(ask, tries * 3000); if (t && t.unref) t.unref(); }
      else console.error(`[LNURLP] ${name}: the replaced Register invoice could NOT be cancelled at LND after ${tries} tries (${e.message}) hash=${old.hash} — nothing is delivered on it; LND ends it with its ten minutes`);
    });
  };
  ask();
  return true;
}

// called by the hold's timers (never while a delivery is under way) and by the delivery itself after a send that paid nothing
async function lnurlpCancelOuter(name, entry, why) {
  if (entry.status !== 'accepted' || lnurlpCancelling.has(entry.hash)) return;   // 0.163.1
  lnurlpCancelling.add(entry.hash);   // 0.163.1: no delivery starts while the cancel is on its way to LND
  try {
    await lndPost('/v2/invoices/cancel', { payment_hash: Buffer.from(entry.hash, 'hex').toString('base64') });
  } catch (e) {
    console.error(`[LNURLP] cancel failed for ${entry.hash.slice(0,16)}…: ${e.message}`);
  }
  entry.status = 'burned';
  entry.burn_reason = why;
  delete entry.send_started_at; lnurlpCancelling.delete(entry.hash);   // 0.163.1: the status is no longer 'accepted' — no delivery can start
  lnurlpPersist();
  lnurlpStopWatch(entry.hash);
}

function lnurlpStopWatch(hashHex) {
  const t = lnurlpWatchers.get(hashHex);
  if (t) { clearTimeout(t); lnurlpWatchers.delete(hashHex); }   // 0.65.0: timeout ids now (clearTimeout clears either kind in Node)
}

// 0.65.0 (S43, DP GO — speed): the watcher's cadence while the invoice is
// still UNPAID ('reserved'): 250 ms for the first 20 s after the mint, 1 s
// until 60 s, then the old 4 s. A payer scans and pays within seconds, and
// the flat 4 s poll was the largest single wait in a same-LSP send (avg 2 s).
// Keyed on entry.reserved_at (the mint), never on when the watcher started,
// so entries resumed at boot go straight to 4 s. Once ACCEPTED the deliverer
// belt keeps its 4 s. LookupInvoice is a local LND read on this box: nothing
// external, no peer, no chain. One poll at a time per invoice by construction
// (each poll schedules the next after it returns — setInterval could overlap).
function lnurlpWatchDelay(entry) {
  if (entry.status !== 'reserved') return 4000;
  const age = Date.now() - Number(entry.reserved_at || 0);
  if (age < 20000) return 250;
  if (age < 60000) return 1000;
  return 4000;
}

function lnurlpWatch(name, entry) {
  if (lnurlpWatchers.has(entry.hash)) return;
  const started = Date.now();
  const tick = async () => {
    try {
      const inv = await lndGet('/v1/invoice/' + entry.hash);
      const state = inv && inv.state;
      if (state === 'ACCEPTED' && entry.status === 'reserved') {
        entry.status = 'accepted';
        entry.amount_msat = String(inv.amt_paid_msat || entry.amount_msat);
        entry.accepted_at = Date.now();
        lnurlpPersist();
        const rec = lnurlpRegistry[name];
        console.log(`[LNURLP] ${name}: payment ACCEPTED (${entry.amount_msat} msat held) hash=${entry.hash.slice(0,16)}… — waking wallet`);
        if (rec) { const _lh = lnurlpHoldMs(rec.client_pubkey); if (_lh > 0) sendWakePush(rec.client_pubkey, _lh).catch(() => {}); }  /* 0.75.2: the wallet's dial, one truth · 0.88.1: Off = returned at once, no wake */
        lnurlpArmHoldTimer(name, entry);   /* 0.75.2: the hold ENDS at the dial (it used to run to LND's CLTV cancel) */
        lnurlpDeliver(name, entry).catch((e) => console.error(`[LNURLP] deliver error: ${e.message}`));
      } else if (state === 'ACCEPTED' && entry.status === 'accepted') {
        if (!lnurlpHoldTimers.has(entry.hash)) {   // 0.75.2: a hold that predates this process gets its clock from accepted_at
          const rec2 = lnurlpRegistry[name];
          const left = rec2 ? lnurlpHoldMs(rec2.client_pubkey) - (Date.now() - (entry.accepted_at || Date.now())) : 0;
          if (left <= 0 && !(entry._delivering || entry._inflight_at || entry._outran)) { lnurlpCancelOuter(name, entry, 'hold expired').catch(() => {}); }
          else { lnurlpArmHoldTimer(name, entry, Math.max(left, 60000)); }   // 0.114.0 (F2): the one timer, with its in-flight guard
        }
        // v0.28.0 (S30): watcher belt — re-attempt every 4s while accepted;
        // deliverer self-guards (online, in-flight), so this is near-free.
        lnurlpDeliver(name, entry).catch((e) => console.error(`[LNURLP] watcher deliver error: ${e.message}`));
      } else if (state === 'ACCEPTED' && entry.status === 'settle_pending') {   // 0.114.0 (F3): the settle alone, retried every 15 s
        if (entry.preimage && (!entry.settle_last_try || Date.now() - entry.settle_last_try >= 15000)) {
          entry.settle_last_try = Date.now();
          try {
            await lndSettleHoldOrThrow(entry.preimage);
            entry.status = 'settled'; entry.settled_at = Date.now(); delete entry.settle_error; lnurlpPersist(); lnurlpStopWatch(entry.hash);
            const rec3 = lnurlpRegistry[name]; const subsK = Number(entry.subs_fee_msat || 0); const feeK = Math.max(0, Number(entry.fee_kept_msat || 0) - subsK);   // 0.134.0: the seller service's fee is its own line
            plRecord(feeK > 0 ? 'open_fee' : 'hold_fee', { msat: feeK, moved_msat: Number(entry.delivered_msat || entry.amount_msat || 0), wallet: rec3 ? rec3.client_pubkey : '', name, hash: entry.hash });
            if (subsK > 0) plRecord('subs_fee', { msat: subsK, moved_msat: Number(entry.delivered_msat || entry.amount_msat || 0), wallet: rec3 ? rec3.client_pubkey : '', name, hash: entry.hash });
            subsOneUseSettled(name, entry);
            if (rec3) leaseTouch(rec3.client_pubkey, 'lnurl:delivered');
            console.log(`[LNURLP] ${name}: SETTLED on retry hash=${entry.hash.slice(0,16)}… (try ${entry.settle_tries})`);
            zapSettled(name, entry);   // 0.131.0
          } catch (e) { entry.settle_error = String(e.message || e).slice(0, 160); entry.settle_tries = (entry.settle_tries || 0) + 1; lnurlpPersist(); }
        }
      } else if (state === 'SETTLED') {
        if (entry.status !== 'settled') { entry.status = 'settled'; delete entry.settle_error; lnurlpPersist(); }
        lnurlpStopWatch(entry.hash);
        zapSettled(name, entry);   // 0.131.0 (sent once: zap.js takes only a 'waiting' record)
        subsOneUseSettled(name, entry);   // 0.134.0
      } else if (state === 'CANCELED') {
        if (entry.status === 'settle_pending') { entry.status = 'paid_unsettled'; entry.burn_reason = 'the recipient was paid but the payer\'s hold was cancelled before the settle — MANUAL ATTENTION'; lnurlpPersist(); console.error(`[LNURLP] ${name}: PAID BUT UNSETTLED hash=${entry.hash} (${entry.settle_error || 'settle failed'}) — MANUAL ATTENTION`); }   // 0.114.0 (F3)
        else if (entry.status !== 'burned' && entry.status !== 'chit') { entry.status = 'burned'; entry.burn_reason = 'canceled/expired'; lnurlpPersist(); }   // 0.91.0: a chit's cancel is not a burn
        lnurlpStopWatch(entry.hash);
      } else if (state === 'OPEN' && entry.status === 'reserved' && Date.now() - started > 1500000) {
        // 0.67.0: 25 min unpaid (invoice life is 20): past expiry — stop watching; LND cancels it.
        entry.status = 'burned'; entry.burn_reason = 'unpaid, expired';
        lnurlpPersist(); lnurlpStopWatch(entry.hash);
      }
    } catch (e) { /* transient lookup errors: keep watching */ }
    if (lnurlpWatchers.has(entry.hash)) lnurlpWatchers.set(entry.hash, setTimeout(tick, lnurlpWatchDelay(entry)));   // 0.65.0: stopped mid-tick ⇒ no re-arm
  };
  lnurlpWatchers.set(entry.hash, setTimeout(tick, lnurlpWatchDelay(entry)));
}

function lnurlpBootResume() {
  lnurlpMigrateExpiry();   // 0.67.0: stamp legacy entries, retire the expired
  let resumed = 0;
  for (const [name, rec] of Object.entries(lnurlpRegistry)) {
    for (const entry of (rec.entries || [])) {
      if (entry.status === 'reserved' || entry.status === 'accepted' || entry.status === 'settle_pending') {   // 0.114.0 (F3): a pending settle is resumed
        delete entry._delivering;
        if (entry.status === 'accepted' && entry.send_started_at && !entry._inflight_at) { entry._inflight_at = Date.now(); console.log(`[LNURLP] ${name}: a delivery was under way at the last stop hash=${entry.hash.slice(0,16)} — LND is asked what became of it`); }   // 0.163.1
        lnurlpWatch(name, entry);
        resumed += 1;
      }
    }
  }
  if (resumed) console.log(`[LNURLP] boot: resumed ${resumed} in-flight watcher(s)`);
}
setTimeout(lnurlpBootResume, 8000);   // after LND connect settles
setTimeout(() => { try { zaps.resume(lnurlpRegistry); } catch (e) { console.error(`[ZAP] boot resume failed: ${e.message}`); } }, 15000);   // 0.131.0: receipts not sent before a restart
setTimeout(() => { try { pushRail.bootResume(); } catch (e) { console.error(`[PUSH-KEY] boot resume failed: ${e.message}`); } }, 9000);   // 0.82.0
setTimeout(() => { onchainPay.boot().catch((e) => console.error(`[ONCHAIN-PAY] boot failed: ${e.message}`)); }, 9500);   // 0.120.0: the float probe, the records, the watches re-armed
setTimeout(() => { merge.boot().catch((e) => console.error(`[MERGE] boot failed: ${e.message}`)); }, 9900);   // 0.159.0: the key's one call tried, every open merge looked at again
setTimeout(() => { whole.boot().catch((e) => console.error(`[WHOLE] boot failed: ${e.message}`)); }, 9800);   // 0.157.0: the key's four calls tried, every open record looked at again
setTimeout(() => { towerBoot().catch((e) => console.error(`[TOWER] boot failed: ${e.message}`)); }, 12000);   // 0.128.0: the block reads tried, then the watch
setTimeout(() => { jitFunding.boot().then(() => jitFunding.sweep(true)).catch((e) => console.error(`[JIT-HOLD] boot failed: ${e.message}`)); }, 11000);   // 0.124.0: the key probe, then the records read against LND

// Best-effort wake. Never throws into the HTLC path; a dead subscription
// (404/410 from the push service) is pruned so we don't keep retrying it.
// 0.143.0 (found 2026-11-20): the wake has ONE place that knows what happened to it,
// and it says so. wakePush answers { sent, why } on every way out; sendWakePush (every older caller) answers as it
// always did — true when a push went out, nothing otherwise. The NWC module is handed wakePush, so its journal line
// no longer says "woke" about a phone no push went to.
// 0.150.2 (found on LiJ-Node-2, 2026-12-09): the push service's OWN answer to a refused send, for the journal — its
// body as printable characters, 160 at most. The line said only the status (400), and the reason was in the body.
function pushServiceSaid(e) { try { const b = String((e && e.body) || '').replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, 160); return b ? ' \u2014 the push service said: ' + b : ''; } catch (_) { return ''; } }
async function sendWakePush(pubkeyHex, holdMsOverride, kind, extra, ttlSOverride) { const r = await wakePush(pubkeyHex, holdMsOverride, kind, extra, ttlSOverride); return r.sent ? true : undefined; }
async function wakePush(pubkeyHex, holdMsOverride, kind, extra, ttlSOverride) {   // 0.86.0: `kind` — 'nwc' is a content-free "a request is waiting" · 0.121.0: `extra` rides in the payload (the lease warning's days), `ttlSOverride` keeps it at the push service longer
  const _wakeT0 = Date.now();   // 0.88.1: the hold's end is counted from here (the caller has just armed it)
  if (!PUSH_ENABLED) return { sent: false, why: 'push is switched off on this provider' };
  const key = (pubkeyHex || '').toLowerCase();
  // 0.76.0 (S46, DP ruled "B"): NO WAKE FOR A WALLET THAT IS LIVE RIGHT NOW. The push exists
  // for a wallet that is not running; a running one shows the payment itself, and the OS
  // banner it was getting ("Payment arriving — A payment is arriving in your open wallet now")
  // sat on top of Register mode on every sale. Two fresh signals (walletLiveNow); a closed
  // or asleep phone still gets its wake. Read before the throttle so a skip stamps nothing.
  try {
    const lv = await walletLiveNow(key);
    if (lv.live) { console.log(`[PUSH] wake skipped for ${key.slice(0,16)}… — wallet live (peer + heartbeat ${lv.heard_s}s ago)`); return { sent: false, why: `the wallet is connected and was heard ${lv.heard_s} s ago \u2014 it needs no wake` }; }
  } catch (_) {}
  // v0.43.0 (S31): per-wallet throttle - MPP shards and resume-notify must
  // not machine-gun the device. One wake per wallet per 20s window (was 60s;
  // 60s swallowed a legitimate second notification during rapid testing).
  if (!global._lijWakePushAt) global._lijWakePushAt = {};
  const _wLast = global._lijWakePushAt[key] || 0;
  if (Date.now() - _wLast < 20000) {
    console.log(`[PUSH] wake throttled for ${key.slice(0,16)}... (${Date.now() - _wLast}ms since last)`);
    return { sent: false, why: `a wake was asked for this wallet ${Math.round((Date.now() - _wLast) / 1000)} s ago (one per 20 s)` };
  }
  global._lijWakePushAt[key] = Date.now();
  const sub = pushSubs[key];
  if (!sub) {
    console.log(`[PUSH] no subscription for ${key.slice(0,16)}… — no wake sent`);
    return { sent: false, why: 'this wallet has no push subscription here' };
  }
  try {
    // v0.55.6 (S36, DP UX fix): the wake payload now CARRIES the wallet's own
    // effective hold window (the same clientHoldCapMs the hold arming uses),
    // so the device notification can state the real number instead of the
    // v400-era hardcoded "3 minutes" — a wallet dialed to 30 min was being
    // told 3. TTL follows the same window: a push the service holds shorter
    // than the hold itself can expire before an offline device returns.
    // 0.57.0 (f): rail-aware — LNURLp wakes carry the rail's own window
    // (the 70-min watch constant), not the regular rail's clientHoldCapMs;
    // a wallet dialed to 3 min was being told 3 min about a payment the
    // LNURLp rail holds for over an hour.
    // 0.88.1 (S54, DP 11:17): the wake states the window ACTUALLY held — the caller passes it (the watchdog's own
    // number, the claim window, the Lightning-address hold, the delegate hold) — or no window at all (a resume with
    // nothing held; an NWC request). The dial fallback is gone: the dial is not what a payment is held for.
    // hold_s is rounded DOWN (never more than is held); until_ms is when the hold ends, from the call's start.
    const holdMs = (typeof holdMsOverride === 'number' && Number.isFinite(holdMsOverride) && holdMsOverride > 0) ? holdMsOverride : 0;
    const msg = Object.assign({ t: kind || 'wake' }, (extra && typeof extra === 'object') ? extra : {});   // 0.121.0
    if (holdMs > 0) { msg.hold_s = Math.max(1, Math.floor(holdMs / 1000)); msg.until_ms = _wakeT0 + holdMs; }
    const ttlS = (typeof ttlSOverride === 'number' && ttlSOverride > 0) ? Math.round(ttlSOverride) : Math.max(60, Math.round((holdMs > 0 ? holdMs : clientHoldCapMs(key)) / 1000));   // the push service keeps it as long as before · 0.121.0: or as long as the caller says
    await webpush.sendNotification(sub, JSON.stringify(msg), { TTL: ttlS });   // 0.86.0: t = 'nwc' for an NWC request
    console.log(`[PUSH] wake sent to ${key.slice(0,16)}… (${msg.hold_s ? 'hold_s=' + msg.hold_s : 'no hold stated'}${msg.t !== 'wake' ? ', t=' + msg.t : ''})`);
    return { sent: true, why: 'sent' };   // 0.121.0: true to the older callers (sendWakePush)
  } catch (e) {
    const status = e && e.statusCode;
    console.error(`[PUSH] wake send failed for ${key.slice(0,16)}…: ${e.message} (status=${status})${pushServiceSaid(e)}`);   // 0.150.2: with the push service's own answer
    if (status === 404 || status === 410) {
      delete pushSubs[key];
      persistPushSubs();
      console.log(`[PUSH] pruned dead subscription for ${key.slice(0,16)}…`);
    }
    return { sent: false, why: 'the push service did not take it' + (status ? ' (status ' + status + ')' : '') + ((status === 404 || status === 410) ? ' \u2014 that subscription is dead and was removed' : '') };
  }
}

// PUBLIC signed-challenge route: store a wake subscription for a pubkey. The
// wallet proves ownership by signing a single-use registry nonce over the
// 'push-subscribe' action, so nobody can register or overwrite another wallet's
// subscription. Verify the signature BEFORE consuming the nonce.
async function handlePushSubscribe(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return jsonResponse(res, { error: 'invalid_json' }, 400);
  }
  const viaConnPs = webFormLib.callerOf(body);   // 0.142.0: inside the Lightning connection the connection's key is the proof — no nonce, no signature
  const { nonce, signature, subscription } = body || {};
  const node_pubkey = viaConnPs || (body || {}).node_pubkey;
  if (viaConnPs ? !subscription : (!node_pubkey || !nonce || !signature || !subscription)) {
    return jsonResponse(res, { error: 'missing_field',
      required: ['node_pubkey', 'nonce', 'signature', 'subscription'] }, 400);
  }
  if (!/^[0-9a-fA-F]{66}$/.test(node_pubkey)) {
    return jsonResponse(res, { error: 'field_bad', field: 'node_pubkey' }, 400);
  }
  if (!viaConnPs && !/^[0-9a-fA-F]{64}$/.test(nonce)) {
    return jsonResponse(res, { error: 'field_bad', field: 'nonce' }, 400);
  }
  if (typeof subscription !== 'object' || !subscription.endpoint ||
      !subscription.keys || !subscription.keys.p256dh || !subscription.keys.auth) {
    return jsonResponse(res, { error: 'field_bad', field: 'subscription' }, 400);
  }
  // 0.119.0 (F13): the proof binds the subscription (pushSubscriptionRecordId); the old form (nothing bound, engines
  // before v358) is accepted for this one release and logged.
  const subRecord = pushSubscriptionRecordId(subscription);
  let sig = viaConnPs ? { ok: true } : registryVerifySignature(registryBuildSignedMessage('push-subscribe', nonce, node_pubkey, subRecord), signature, node_pubkey);
  if (!sig.ok) {
    sig = registryVerifySignature(registryBuildSignedMessage('push-subscribe', nonce, node_pubkey), signature, node_pubkey);
    if (sig.ok) console.log(`[PUSH] subscription for ${String(node_pubkey).toLowerCase().slice(0, 16)}… signed in the OLD form (nothing of it bound — an engine before v358); accepted this release`);
  }
  if (!sig.ok) {
    return jsonResponse(res, { error: sig.code || 'bad_signature' }, 401);
  }
  const nres = viaConnPs ? { ok: true } : registryNonceStore.consume(nonce);
  if (!nres.ok) {
    return jsonResponse(res, { error: nres.code }, 401);
  }
  if (!viaConnPs) { try { formCounts.web(String(node_pubkey).toLowerCase(), 'lijox.push_subscribe'); } catch (_) {} }   // 0.142.0: this request has a form inside the connection
  const key = node_pubkey.toLowerCase();
  const isNew = !Object.prototype.hasOwnProperty.call(pushSubs, key);
  if (isNew && Object.keys(pushSubs).length >= PUSH_SUBS_MAX) {
    return jsonResponse(res, { error: 'store_full' }, 503);
  }
  pushSubs[key] = subscription;
  persistPushSubs();
  console.log(`[PUSH] subscription stored for ${key.slice(0,16)}… (${isNew ? 'new' : 'updated'})`);
  return jsonResponse(res, { ok: true });
}

// ── Rate Limiter ──────────────────────────────────────────────────────────────
// Tracks channel open requests per IP. Resets after the window expires.
// Prevents a single IP from flooding channel open requests.

const rateLimitMap = new Map(); // ip -> { count, resetAt }

// v0.16: LSPS2 JIT promise registry. Each entry represents a buy commitment
// the LSP has made to a wallet — when an HTLC arrives with the matching
// jit_channel_scid, Phase D will open a 0-conf channel and forward the HTLC.
// In-memory only: promises are lost on adapter restart, in which case the
// wallet must call /lsps2/buy again. Each entry is reaped when it expires.
// Key: jit_channel_scid (16 hex chars). Value: { payment_size_msat, fee_msat,
// promise_expires_at, created_at, client_ip }.
const pendingJitBuys = new Map();

// v0.19: LIJOX channel registry storage. v0.18.7: reverted to in-memory
// MemoryChannelStore — better-sqlite3 native module is not required by this
// process. Registry data does NOT survive adapter restart; that's deferred
// until a different persistence backend is wired up. Both stores are PUBLIC
// (read by registry routes); auth on routes is intrinsic via signed challenge.
const registryNonceStore   = new RegistryNonceStore();
const registryChannelStore = new RegistryMemoryChannelStore();

// F4: cache of LND's real channel SCIDs (chan_id + alias_scids + peer_scid_alias)
// as decimal strings. Refreshed every reconnect-poll tick from LND ListChannels.
// null = never successfully loaded yet -> the interceptor handler stays in safe
// RESUME mode until the first successful load, so a legit forward is never wrongly
// failed on a cold cache. Used to tell a legitimate forward (RESUME) from a
// fake/stale JIT SCID (FAIL) when no pending promise matches the outgoing SCID.
let realChannelScids = null;
let realChannelPointByScid = new Map();   // 0.124.1: scid (decimal) → channel point, for the held-funding block

// v0.12: cached at startup from /v1/getinfo. Used by lookupChannelPolicy to
// determine which side of any channel is "us" (i.e. which direction's policy
// to return for the LSP self-hop fee calculation).
let LOCAL_PUBKEY = null;

function isRateLimited(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);

  if (!entry || now > entry.resetAt) {
    // Fresh window
    rateLimitMap.set(ip, {
      count:   1,
      resetAt: now + CONFIG.security.rate_limit_window_ms,
    });
    return false;
  }

  if (entry.count >= CONFIG.security.rate_limit_requests) {
    const resetIn = Math.ceil((entry.resetAt - now) / 60000);
    console.warn(`[Security] Rate limit hit for ${ip} — resets in ${resetIn} min`);
    return true;
  }

  entry.count++;
  return false;
}

// v0.18.5: Separate rate limiter for admin endpoints (registry dump etc.).
// The channel-open isRateLimited is 3/hour by design — too tight for
// operator inspection. This one defaults 60/min, own state, own config.
const adminRateLimitMap = new Map(); // ip -> { count, resetAt }

function isAdminRateLimited(ip) {
  const now = Date.now();
  const entry = adminRateLimitMap.get(ip);

  if (!entry || now > entry.resetAt) {
    adminRateLimitMap.set(ip, {
      count:   1,
      resetAt: now + CONFIG.security.admin_rate_limit_window_ms,
    });
    return false;
  }

  if (entry.count >= CONFIG.security.admin_rate_limit_requests) {
    const resetIn = Math.ceil((entry.resetAt - now) / 1000);
    console.warn(`[Security] Admin rate limit hit for ${ip} — resets in ${resetIn}s`);
    return true;
  }

  entry.count++;
  return false;
}

// 0.96.0 (S58, proposal 1): the wallet checks' own limits (wallet-limits.js) — my-channels and recover-close share
// the address ceiling (each costs LND a verifymessage); each has its own limit per node key.
const walletCheckIpLimit   = windowLimiter(CONFIG.security.wallet_check_ip_requests,   CONFIG.security.wallet_check_ip_window_ms);
const myChannelsKeyLimit   = windowLimiter(CONFIG.security.my_channels_key_requests,   CONFIG.security.wallet_check_key_window_ms);
const recoverCloseKeyLimit = windowLimiter(CONFIG.security.recover_close_key_requests, CONFIG.security.wallet_check_key_window_ms);
// 0.119.3 (S66, item 2): the fetch-for-the-phone route's own ceiling per address (LNURL_FETCH_IP_PER_MIN, default 30 a minute)
// 0.126.0 (S68): the channel state file's own limits — a busy wallet sends one file per change, at most one every 30 s
const peerStorageIpLimit  = windowLimiter(parseInt(process.env.PEER_STORAGE_IP_PER_HOUR  || '600', 10) || 600, 3600000);
const towerIpLimit  = windowLimiter(parseInt(process.env.TOWER_IP_PER_HOUR  || '1200', 10) || 1200, 3600000);   // 0.128.0
const towerKeyLimit = windowLimiter(parseInt(process.env.TOWER_KEY_PER_HOUR || '600', 10) || 600, 3600000);
const towerVoucherKeyLimit = windowLimiter(30, 3600000);   // 0.130.0: a wallet's asks for its voucher, by its node key
const peerStorageKeyLimit = windowLimiter(parseInt(process.env.PEER_STORAGE_KEY_PER_HOUR || '300', 10) || 300, 3600000);
// 0.136.0: a wallet's statements — one after each change of channel state (the wallet waits 2 s and sends at most one every 5 s) and one before each connection
const stateIpLimit  = windowLimiter(parseInt(process.env.STATE_IP_PER_HOUR  || '3000', 10) || 3000, 3600000);
const stateKeyLimit = windowLimiter(parseInt(process.env.STATE_KEY_PER_HOUR || '2000', 10) || 2000, 3600000);
const lnurlFetchIpLimit = windowLimiter(parseInt(process.env.LNURL_FETCH_IP_PER_MIN || '30', 10) || 30, 60000);
let lnurlFetchCounts = { asked: 0, served: 0, refused: 0 };   // the only record kept — never the URL

// 0.103.0 (Phase 1b, §6.3.6): LND's room for pending inbound channels, read from the lnd.conf TATARA_LND_CONF names (null
// when not set or not readable; the module then refuses channel pools and says so).
function lndRoomFromConf() { return readLndRoom(process.env.TATARA_LND_CONF); }   // 0.103.1: the reader lives in tatara.js (0.103.0's copy here named an `fs` this file never defines)
let tataraChainNotifier = null;   // 0.103.0: a ChainNotifier client of the watch's own, made on first use
function tataraNotifier() {
  if (tataraChainNotifier) return tataraChainNotifier;
  tataraChainNotifier = makeChainNotifierClient({ grpcEndpoint: CONFIG.lnd.grpc_endpoint, tlsCertPath: CONFIG.lnd.tls_cert_path, macaroonHex: CONFIG.lnd.macaroon });
  return tataraChainNotifier;
}

// 0.104.0 (S59, DP's item 8): the JIT guard — see jit-guard.js. JIT_GUARD_ARM_AT / JIT_GUARD_HALT_AT are whole numbers
// 0–100 (0 = that step off); anything else takes the defaults 2 / 3 and says so.
function jitGuardSetting(name, dflt) {
  const raw = String(process.env[name] || '').trim();
  if (!raw) return dflt;
  if (!/^[0-9]{1,3}$/.test(raw) || Number(raw) > 100) { console.warn(`[JIT-GUARD] ${name}=${raw} is not a whole number 0–100 — using ${dflt}`); return dflt; }
  return Number(raw);
}
const JIT_GUARD_ARM_AT = jitGuardSetting('JIT_GUARD_ARM_AT', 2), JIT_GUARD_HALT_AT = jitGuardSetting('JIT_GUARD_HALT_AT', 3);
// 0.111.0 (S63, the review's F2): the halt counts DISTINCT wallets (DP's failsafe for a griefer with a million wallets);
// one wallet's own repeat failures block THAT wallet at JIT_GUARD_WALLET_AT (default 2; 0 = off), for 24 h or until the
// operator releases it from the Console — so no single wallet can switch JIT off for everyone.
const JIT_GUARD_WALLET_AT = jitGuardSetting('JIT_GUARD_WALLET_AT', 2);
const jitGuard = createJitGuard({ dataDir: DATA_DIR, log: (m) => console.log(m), armAt: JIT_GUARD_ARM_AT, haltAt: JIT_GUARD_HALT_AT, walletAt: JIT_GUARD_WALLET_AT });
if (jitGuard.halted()) console.warn(`[JIT-GUARD] JIT is OFF (halted ${new Date(jitGuard.counts().halted.at).toISOString()} after ${jitGuard.counts().halted.count} funded-but-failed opens) — every JIT open is refused until released from the Console`);
// ── 0.124.0 (S67, DP 2026-11-04 22:17 "Go on all. Agreed across the board." — WALLET TRUSTS LSP) ─────────────────────
// The held open (jit-funding.js): for a wallet whose init features carry bit 261 the JIT channel's funding transaction
// is built and signed from LND's wallet but PUBLISHED ONLY ONCE THE WALLET HAS CLAIMED the payment; refused → the channel
// is abandoned, the coins released, the wallet told (JitFundingAbandoned, 32823). Everyone else: today's open.
// LSPS2_FUNDING_HOLD=false turns it off for all. The key needs six RPCs (the boot probe says which are missing).
const JIT_FUNDING_HOLD_ENABLED = String(process.env.LSPS2_FUNDING_HOLD || 'true').toLowerCase() !== 'false';
// 0.124.1 (DP 2026-11-05 00:01 "Go with polling the correct current fee rate, floored at 1 sat/vB … the dials as
// variables"): the JIT funding's fee — BOTH opens — is LND's estimate for LSPS2_FUNDING_FEE_TARGET_CONF blocks (144,
// about a day: a zero-conf channel is in use at once), floored at LSPS2_FUNDING_FEE_MIN_SAT_PER_VB (1), capped at
// LSPS2_FUNDING_FEE_MAX_SAT_PER_VB when set (0 = no cap). Until 0.124.0 the open carried a hard-coded 1 sat/vB.
const JIT_FUNDING_FEE = { target_conf: Number(process.env.LSPS2_FUNDING_FEE_TARGET_CONF) || 144, min_sat_per_vb: Number(process.env.LSPS2_FUNDING_FEE_MIN_SAT_PER_VB) || 1, max_sat_per_vb: Number(process.env.LSPS2_FUNDING_FEE_MAX_SAT_PER_VB) || 0 };
const lndBodyError = (r) => r ? String(r.message || (r.error && r.error.message) || '') : '';   // LND's REST answers an error as a body
const lndOrThrow = (r, what) => { const m = lndBodyError(r); if (m || (r && r.code !== undefined && r.code !== 0 && r.message !== undefined)) throw new Error(`${what}: ${m || ('LND code ' + r.code)}`); return r; };
const jitFunding = createJitFunding({
  dataDir: DATA_DIR, log: (m) => console.log(m),
  settings: { enabled: JIT_FUNDING_HOLD_ENABLED, lock_seconds: Number(process.env.LSPS2_FUNDING_HOLD_LOCK_SECONDS) || 172800, fee: JIT_FUNDING_FEE, open_timeout_ms: CONFIG.lsps2.openchannel_timeout_ms },
  hrp: 'bc',
  tellWallet: async (client, txid, vout) => (chainBridge && chainBridge.sendJitFundingAbandoned) ? chainBridge.sendJitFundingAbandoned(client, txid, vout) : false,
  onOpenUndone: (rec) => jitForgetOpen(rec.client, rec.ladder_ts, `${String(rec.txid || '').slice(0, 12)}:${rec.vout} ${rec.state}`),   // 0.124.2: a refused open is not on the wallet's fee ladder
  onOpenRestored: (rec) => jitRestoreOpen(rec.client, rec.ladder_ts, `${String(rec.txid || '').slice(0, 12)}:${rec.vout} revived`),
  lnd: {
    openChannelHeld: (params, opts) => openChannelHeld(lightningOpenChannelClient, params, opts),
    fundPsbt: async (body) => lndOrThrow(await lndPost('/v2/wallet/psbt/fund', body), 'FundPsbt'),
    finalizePsbt: async (body) => lndOrThrow(await lndPost('/v2/wallet/psbt/finalize', body), 'FinalizePsbt'),
    fundingStep: async (body) => lndOrThrow(await lndPost('/v1/funding/step', body), 'FundingStateStep'),
    releaseOutput: async (body) => lndOrThrow(await lndPost('/v2/wallet/utxos/release', body), 'ReleaseOutput'),
    listLeases: async () => { const r = lndOrThrow(await lndPost('/v2/wallet/utxos/leases', {}), 'ListLeases'); return r.locked_utxos || []; },
    publishTx: async (hex) => lndOrThrow(await lndPost('/v2/wallet/tx', { tx_hex: Buffer.from(hex, 'hex').toString('base64') }), 'PublishTransaction'),
    abandonChannel: async (txid, vout) => {
      const r = await lndRequest('DELETE', `/v1/channels/abandon/${txid}/${vout}?i_know_what_i_am_doing=true`, null);
      const m = lndBodyError(r); if (m) return { ok: false, error: m }; return { ok: true, status: r && r.status };
    },
    listChannels: async () => (await lndGetOk('/v1/channels')).channels || [],
    pendingChannels: async () => lndGetOk('/v1/channels/pending'),   // 0.124.1: a channel LND has but has not opened yet counts as present
    listPeers: async () => (await lndGetOk('/v1/peers')).peers || [],   // 0.124.1: LND's proof that a reservation is dead (the peer gone, or flapped since the verify)
    // 0.124.1: the fee poll — LND's estimate for the target, sat/vB (sat_per_kw × 4 / 1000); null when LND has none
    estimateFeeSatVb: async (targetConf) => { const r = await lndGet(`/v2/wallet/estimatefee/${Math.max(1, Math.floor(Number(targetConf) || 144))}`).catch(() => null); const kw = Number(r && r.sat_per_kw); return kw > 0 ? kw * 4 / 1000 : null; },
    // 0.124.2: the same poll in LND's own unit, sat/kw, untouched — the held open hands it straight back to FundPsbt
    estimateFeeSatKw: async (targetConf) => { const r = await lndGet(`/v2/wallet/estimatefee/${Math.max(1, Math.floor(Number(targetConf) || 144))}`).catch(() => null); const kw = Number(r && r.sat_per_kw); return kw > 0 ? kw : null; },
    peerFeatures: async (client) => {
      const pl = await lndGet('/v1/peers');
      const p = (pl.peers || []).find((x) => String(x.pub_key || '').toLowerCase() === String(client).toLowerCase());
      return new Set(p && p.features ? Object.keys(p.features) : []);
    },
    // 0.147.1 (S74 Wed 2026-12-02 — the operator's second node: four fundings 3 to 724 blocks deep, their records still
    // "published" and each sent again every ten minutes for up to five days; LND answered this read "permission denied",
    // the key had no /lnrpc.Lightning/GetTransactions; his word "Sounds like 0.147.1 is a go"): an answer WITHOUT A LIST is
    // not "no confirmations". It answered 0 for any body before — a refusal, an error — and the sweep read that as "not yet
    // in a block", for good and without a word. An ERROR body throws now, with LND's reason (the words the probe below
    // takes for a missing right are the same three). A list that does not hold the transaction is still 0; so is a body
    // with no error and no list (not seen from LND, which writes an empty list out — kept so that only an error is ever
    // called a refusal).
    // ── the confirmations read (0.147.1)
    txConfirmations: async (txid) => {
      const r = await lndGet('/v1/transactions');
      if (!r || !Array.isArray(r.transactions)) {
        const m = lndBodyError(r);
        if (m || !r || typeof r !== 'object' || r.code !== undefined) throw new Error(/permission denied|macaroon|unauthorized/i.test(m) ? 'the key lacks /lnrpc.Lightning/GetTransactions' : ('GetTransactions: ' + (m ? String(m).slice(0, 120) : 'no transaction list in LND\'s answer')));
        return 0;
      }
      const t = r.transactions.find((x) => String(x.tx_hash || '').toLowerCase() === String(txid).toLowerCase());
      return t ? Number(t.num_confirmations) || 0 : 0;
    },
    // ── end of the confirmations read
    // the boot probe: six calls that cannot move money — a permission body marks the RPC missing (push.js's way)
    probe: async () => {
      const isPerm = (r) => /permission denied|macaroon|unauthorized/i.test(lndBodyError(r));
      const tries = [
        ['/lnrpc.Lightning/OpenChannel', () => lndRequest('POST', '/v1/channels/stream', { local_funding_amount: '0' })],   // "local funding amount must be non-zero" when permitted
        ['/lnrpc.Lightning/FundingStateStep', () => lndPost('/v1/funding/step', { shim_cancel: { pending_chan_id: Buffer.alloc(32, 1).toString('base64') } })],
        ['/walletrpc.WalletKit/FundPsbt', () => lndPost('/v2/wallet/psbt/fund', { psbt: '' })],
        ['/walletrpc.WalletKit/FinalizePsbt', () => lndPost('/v2/wallet/psbt/finalize', { funded_psbt: '' })],
        ['/walletrpc.WalletKit/ReleaseOutput', () => lndPost('/v2/wallet/utxos/release', { id: Buffer.alloc(32, 2).toString('base64'), outpoint: { txid_str: '00'.repeat(32), output_index: 0 } })],
        ['/walletrpc.WalletKit/ListLeases', () => lndPost('/v2/wallet/utxos/leases', {})],
      ];
      const missing = [];
      for (const [uri, call] of tries) { let a; try { a = await call(); } catch (e) { a = { message: String(e.message || e) }; } if (isPerm(a)) missing.push(uri); }
      return missing;
    },
  },
});
/// ONE open for both rails (the interceptor's openChannelAndForward and the delivery rail's deliverToWallet): the held
/// open when the wallet carries the bit and the key allows, else today's OpenChannelSync. Resolves { channelPoint (LND's
/// gRPC form), cp ("txid:vout"), held (true when the funding is held) }; throws as openChannelSync does.
async function openJitChannel({ client, sizeSats, tag }) {
  const common = {
    local_funding_amount: sizeSats, push_sat: 0, private: true, zero_conf: true, scid_alias: true,
    remote_chan_reserve_sat: jitReserveForOpen(sizeSats),   // v0.56.0 (O5): floor-or-percent, governor-gated
    commitment_type: process.env.LSPS2_COMMITMENT_TYPE || 'ANCHORS',   // T1 (terminus): STATIC_REMOTE_KEY on the Terminus-patched lnd
    ...openPolicyFields(),   // 0.66.0: the channel's fee policy, set in the open
  };
  if (await jitFunding.canHold(client)) {
    // the PSBT flow forbids fee parameters on the request (rpcserver.go 2036); the fee rides in FundPsbt
    const params = Object.assign({ node_pubkey: Buffer.from(client, 'hex') }, common);
    const r = await jitFunding.open({ client, sizeSats, params, tag });
    return { channelPoint: r.channel_point, cp: r.cp, held: true };
  }
  const fee = await jitFunding.feeRate();   // 0.124.1: the same polled rate as the held open (was a hard-coded 1 sat/vB)
  console.log(`[${tag || 'JIT'}] funding fee ${fee.rate} sat/vB — the nearest whole sat/vB to ${fee.kw} sat/kw; this open takes whole sat/vB only (${fee.source}) — publish-first open`);
  const channelPoint = await openChannelSync(lightningOpenChannelClient, Object.assign({ node_pubkey_string: client, sat_per_vbyte: String(fee.rate), min_confs: 0 }, common), CONFIG.lsps2.openchannel_timeout_ms);
  return { channelPoint, cp: channelPointStr(channelPoint), held: false };
}
/// The payment over a held channel SUCCEEDED: the record says paid BEFORE the payer is settled (a crash after this line
/// publishes at the next start); the publish itself follows on the next turn of the loop.
function jitHeldPaid(cp, why) {
  if (!cp) return false;
  if (!jitFunding.markPaid(cp)) {
    const r = jitFunding._state().records[cp];
    if (r && (r.state === 'paid' || r.state === 'published' || r.state === 'confirmed')) return true;   // already on its way
    console.error(`[JIT-HOLD] MANUAL ATTENTION: a claim was reported for ${cp} (${why}) but no publishable record exists (${r ? r.state : 'no record'}) — if the wallet holds sats in that channel the provider owes it the funding`);   // 0.124.1
    return false;
  }
  setImmediate(() => { jitFunding.publish(cp, why).catch((e) => console.error(`[JIT-HOLD] publish ${cp}: ${e.message}`)); });
  return true;
}
/// The payment over a held channel FAILED with a verdict: abandon (async; the FAIL to the payer goes out at once).
function jitHeldFailed(cp, why) {
  if (!cp) return false;
  const rec = jitFunding._state().records[cp];
  if (!rec || ['paid', 'published', 'confirmed', 'abandoned', 'cancelled'].includes(rec.state)) return false;
  setImmediate(() => { jitFunding.abandon(cp, why).catch((e) => console.error(`[JIT-HOLD] abandon ${cp}: ${e.message}`)); });
  return true;
}
setInterval(() => { jitFunding.sweep(false).catch((e) => console.error(`[JIT-HOLD] sweep: ${e.message}`)); }, 60000).unref();

/// A channel point as "txid:index" from LND's gRPC ChannelPoint (funding_txid_bytes is little-endian; the display form
/// — ListChannels, the Console — is the reverse). Empty when the bytes are not there.
function channelPointStr(channelPoint) {
  try {
    const b = channelPoint && channelPoint.funding_txid_bytes;
    if (!b || b.length !== 32) return '';
    return Buffer.from(b).reverse().toString('hex') + ':' + Number(channelPoint.output_index || 0);
  } catch (_) { return ''; }
}

// 0.97.0 (S58): LIJOX's Tatara (tatara.js) — made here, after CONFIG (the public URL, the node key, DATA_DIR). 0.103.2: the
// channel-pool size check reads LND's limits (lndRoom), not the operator's MIN/MAX_CHANNEL_SATS (channelLimits is no longer read).
const tatara = createTatara({
  log: (m) => console.log(m),
  publicHttpsUrl: () => CONFIG.public.https_url,
  channelLimits: () => ({ minChannelSats: CONFIG.channel.min_sats, maxChannelSats: CONFIG.channel.max_sats }),
  dataDir: DATA_DIR,   // 0.98.0: the list on disk, DATA_DIR/tatara/state.json
  // 0.98.0: a seat is signed by the wallet's node key — LND VerifyMessage; the recovered key must be the claimed one
  verifyWalletSig: async (msg, sig) => {
    const r = await lndPost('/v1/verifymessage', { msg: Buffer.from(msg, 'utf8').toString('base64'), signature: sig });
    const m = r ? String(r.message || (r.error && r.error.message) || '') : '';
    if (/permission denied|macaroon|unauthorized/i.test(m)) throw new Error('the key lacks /lnrpc.Lightning/VerifyMessage');
    return String((r && r.pubkey) || '').toLowerCase();
  },
  // 0.98.0: every notice to a seat is signed by this provider's node key (LND SignMessage); '' = not signed (none sent)
  signNotice: async (msg) => {
    try { const r = await lndPost('/v1/signmessage', { msg: Buffer.from(msg, 'utf8').toString('base64') }); return String((r && r.signature) || ''); }
    catch (_) { return ''; }
  },
  sendWakePush: (pk, kind) => sendWakePush(pk, undefined, kind),   // 0.98.0: the start wakes the seat's wallet, {t:"tatara"}
  // 0.100.0: the registry's records (a forwarded payout goes only to a relay a registered provider declares)
  listProviders: async () => { for (const reg of CONFIG.registries) { const r = await httpsGetJson(reg + '/lsps'); if (r && r.json && Array.isArray(r.json.lsps)) return r.json.lsps; } return []; },   // 0.118.0: the first door that answers
  getJson: (u) => httpsGetJson(u),   // 0.100.0: coin checks and the settlement check
  // 0.101.0 (door 1, (b)): the start pushed to a seat's own wake address (a subscription the phone made for that seat alone)
  sendToSubscription: async (sub, payload) => { if (!PUSH_ENABLED) return; await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 180 }); },
  postJson: (u, b) => httpsPostJson(u, b),   // 0.101.0: provider ↔ provider (a room at another provider; seat traffic passed on)
  selfPubkey: () => CONFIG.node.pubkey,
  onRecordChanged: () => { registerWithRegistry().catch((e) => console.error(`[Registry] re-registration (a new week's ring) failed: ${e.message}`)); },
  // 0.103.0 (Phase 1b): LND's room, its pending channels, AbandonChannel on a pool's dead pending channel, a spend stream, the tip
  lndRoom: () => lndRoomFromConf(),
  pendingChannels: async () => {
    const r = await lndGet('/v1/channels/pending');
    return (r && Array.isArray(r.pending_open_channels) ? r.pending_open_channels : []).map((c) => String((c && c.channel && c.channel.channel_point) || '')).filter((cp) => /^[0-9a-f]{64}:[0-9]+$/.test(cp));
  },
  abandonChannel: async (txid, vout) => {
    try {
      const r = await lndRequest('DELETE', `/v1/channels/abandon/${txid}/${vout}?i_know_what_i_am_doing=true`, null);
      const err = String((r && (r.message || (r.error && r.error.message))) || '');
      return err && !/^\s*$/.test(err) && !('status' in (r || {})) ? { ok: false, error: err } : { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  },
  watchSpend: ({ txid, vout }, cb) => {
    try {
      // chainrpc.Outpoint.hash is the transaction id in internal byte order (the display txid reversed); so is spending_tx_hash
      const hash = Buffer.from(txid, 'hex').reverse();
      return subscribeSpend(tataraNotifier(), { outpoint: { hash, index: vout }, script: Buffer.alloc(0), heightHint: 0 },
        (ev) => { if (ev.spend) cb({ spending_txid: Buffer.from(ev.spend.spending_tx_hash).reverse().toString('hex'), height: Number(ev.spend.spending_height) || 0 }); },
        `TataraSpend:${txid.slice(0, 8)}…:${vout}`);
    } catch (e) { console.error(`[Tatara] spend stream for ${txid.slice(0, 12)}…:${vout} could not be opened: ${e.message}`); return null; }
  },
  tipHeight: async () => Number((await lndGet('/v1/getinfo').catch(() => null))?.block_height || 0),
  // 0.106.0 (Phase 2b): the node's fee estimate for a hosted room's rate — LND's 6-block estimate, sat/vB to one decimal
  feeRateSatVb: async () => {
    const r = await lndGet('/v2/wallet/estimatefee/6').catch(() => null);
    const kw = Number(r && r.sat_per_kw);
    return kw > 0 ? Math.ceil(kw * 4 / 100) / 10 : null;
  },
  // 0.100.0: the backup sender — LND PublishTransaction (REST /v2/wallet/tx; the transaction's bytes base64)
  publishTx: async (hex) => {
    try {
      const r = await lndPost('/v2/wallet/tx', { tx_hex: Buffer.from(hex, 'hex').toString('base64'), label: 'tatara backup' });
      const err = String((r && (r.publish_error || r.message || (r.error && r.error.message))) || '');
      return err ? { ok: false, error: err } : { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  },
});
setInterval(() => { tatara.tick().catch((e) => console.error(`[Tatara] tick failed: ${e.message}`)); }, 1000);   // 0.98.0: countdowns, starts, timeouts

// Clean up expired entries every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap.entries()) {
    if (now > entry.resetAt) rateLimitMap.delete(ip);
  }
  for (const [ip, entry] of adminRateLimitMap.entries()) {
    if (now > entry.resetAt) adminRateLimitMap.delete(ip);
  }
  walletCheckIpLimit.sweep(); myChannelsKeyLimit.sweep(); recoverCloseKeyLimit.sweep();   // 0.96.0
  lnurlFetchIpLimit.sweep();   // 0.119.3
  reapExpiredJitBuys();   // 0.119.2: the promise clock runs on the timer too, not only on the next ask
}, 600000);

// v0.16: LSPS2 JIT helpers.

/** Generate a 16-hex-char (8-byte) SCID alias for a JIT promise. */
function generateJitScid() {
  return crypto.randomBytes(8).toString('hex');
}

// ── JIT promise clock (0.119.2, S66 Mon 2026-11-02 — "JIT promise removal clock — write-up v1") ──
// A promise carries two clocks: the QUOTE (promise_expires_at, LSPS2_PROMISE_VALIDITY_SECS, 10 min — "soft, advisory")
// and the RESERVATION (reservation_expires_at, LSPS2_RESERVATION_HOURS, 24 h — "hard": the interceptor, the held
// path, the same-LSP route builder and the console all read it). Until 0.119.1 the reaper deleted EVERY promise on the
// quote clock, and ran only at the start of the next /lsps2/buy from ANY wallet — so a wallet's invoice (the page gives
// it 60 min) outlived its promise the moment another wallet asked more than 10 minutes later: a direct payment then
// failed F4 (no promise), a same-LSP payer was told the invoice was stale, a payment held for a sleeping wallet failed
// on the wake, a chit held for a sleeping shop read "lapsed". Seen in the code, not yet on a box (no Reaped line in
// the UM890's last 24 h on 11-02).
// Now: ONE CLOCK DELETES. A promise whose wallet has registered its invoice secret (the engine does that before the
// page ever shows the invoice — lib.rs phase 4) lives to the reservation; an ask with no secret can never be paid and
// still goes at the quote. The reaper also runs on the 10-minute timer, not only on the next ask. And because a
// registered promise now lives a day, two CAPS (box settings) bound the memory: a wallet over ITS cap loses its oldest
// idle promise (no shards, no open in flight, no held payment names it) rather than being refused — a shop re-making an
// invoice after a typo is never turned away; the total cap refuses the ask with a plain message.
const JIT_PROMISE_CAPS = {
  per_wallet: parseInt(process.env.LSPS2_MAX_LIVE_PROMISES_PER_WALLET || '10', 10),
  total:      parseInt(process.env.LSPS2_MAX_LIVE_PROMISES || '2000', 10),
};
/** The clock that deletes this promise: the reservation once its secret is registered, the quote until then. */
function jitPromiseDeadline(entry) {
  return entry.payment_secret ? (entry.reservation_expires_at || entry.promise_expires_at) : entry.promise_expires_at;
}
/** Reap expired entries from pendingJitBuys — on every /lsps2/buy and on the 10-minute timer. */
function reapExpiredJitBuys(nowMs) {
  const now = nowMs || Date.now();
  let quotes = 0, reservations = 0;
  for (const [scid, entry] of pendingJitBuys.entries()) {
    if (now > jitPromiseDeadline(entry)) {
      pendingJitBuys.delete(scid);
      if (entry._b16_hash) promiseByPaymentHash.delete(entry._b16_hash);
      if (entry.payment_secret) reservations++; else quotes++;
    }
  }
  if (quotes + reservations > 0) console.log(`[LSPS2] Reaped ${quotes + reservations} expired JIT promise(s): ${quotes} unregistered past the quote clock, ${reservations} registered past the reservation clock`);
  return { quotes, reservations };
}
/** A promise that holds money or an open right now is never evicted by its own wallet's cap. */
function jitPromiseBusy(scid, entry) {
  if (entry._shards && entry._shards.size) return true;
  if (inFlightOpens.has(scid)) return true;
  for (const h of pendingHtlcsForOfflineWallets.values()) if (h && h.promise_ref === scid) return true;
  return false;
}
/** Room for one more promise from this wallet: { ok: true, evicted? } or { ok: false, error, code }. */
function jitPromiseRoom(clientPubkey) {
  const caps = JIT_PROMISE_CAPS;
  if (Number.isInteger(caps.total) && caps.total > 0 && pendingJitBuys.size >= caps.total) {
    console.warn(`[LSPS2] promise cap: ${pendingJitBuys.size} live promises on this provider (LSPS2_MAX_LIVE_PROMISES ${caps.total}) — ask from ${String(clientPubkey).slice(0, 16)}… refused`);
    return { ok: false, code: 429, error: 'this provider has too many open payment requests right now — try again in a few minutes' };
  }
  if (!(Number.isInteger(caps.per_wallet) && caps.per_wallet > 0)) return { ok: true };
  const mine = [];
  for (const [scid, entry] of pendingJitBuys.entries()) if (entry.client_pubkey === clientPubkey) mine.push([scid, entry]);
  if (mine.length < caps.per_wallet) return { ok: true };
  mine.sort((a, b) => (a[1].created_at || 0) - (b[1].created_at || 0));   // oldest first
  const idle = mine.find(([scid, entry]) => !jitPromiseBusy(scid, entry));
  if (!idle) {
    console.warn(`[LSPS2] promise cap: wallet ${String(clientPubkey).slice(0, 16)}… has ${mine.length} live promises (LSPS2_MAX_LIVE_PROMISES_PER_WALLET ${caps.per_wallet}), every one busy — ask refused`);
    return { ok: false, code: 429, error: `you have ${mine.length} payment requests open on this provider and each one is in use — wait for one to finish` };
  }
  pendingJitBuys.delete(idle[0]);
  if (idle[1]._b16_hash) promiseByPaymentHash.delete(idle[1]._b16_hash);
  console.log(`[LSPS2] promise cap: wallet ${String(clientPubkey).slice(0, 16)}… at ${mine.length} live promises (LSPS2_MAX_LIVE_PROMISES_PER_WALLET ${caps.per_wallet}) — its oldest idle promise scid=${idle[0]} (asked ${Math.round((Date.now() - (idle[1].created_at || Date.now())) / 60000)} min ago) dropped for the new ask`);
  return { ok: true, evicted: idle[0] };
}
// ── end of the promise clock

/** Format an integer with comma thousands separators (display-only). */
function fmtNum(n) {
  return Number(n).toLocaleString('en-US');
}

/** Build the human-readable summary string from current CONFIG.lsps2 values. */
function buildLsps2HumanSummary() {
  const c = CONFIG.lsps2;
  const feePct = (c.fee_ppm / 10000).toFixed(c.fee_ppm < 1000 ? 3 : 2);  // ppm → %
  const baseSat = Math.round(c.base_fee_msat / 1000);
  const validMin = Math.floor(c.promise_validity_secs / 60);
  return `Channel opening: ${fmtNum(openFeeBaselineSats())} sats. `
       + `Sending: ${feePct}% + ${baseSat} sat per payment. `
       + `Your offer is valid for ${validMin} minutes.`;
}

// ── the arrived-amount rule (0.130.1) ───────────────────────────────────────────────────────────────────────────────
// An intercepted HTLC carries two amounts: what ARRIVED on it (incoming_amount_msat) and what its onion asks this node
// to send on (outgoing_amount_msat). LND compares the two only when it forwards the HTLC itself (its own check sits
// behind the interceptor). A JIT open, and every delivery this adapter pays with an HTLC of its own, is paid by the
// adapter and settled back against what arrived — so the adapter must compare them. Until 0.130.1 it did not: the
// open forwarded (the sum of the onions' amounts − the open fee) whatever had arrived, and a payer whose onion asked
// for more than it sent was paid the difference out of this node's funds.
//   · one HTLC:  refused when less arrived than its onion asks to send on (an HTLC with no arrived amount is short);
//   · a set:     refused when the arrived amounts sum to less than what will be paid on plus the open fee.
function htlcArrivedMsat(x) { try { const v = x && x.incoming_amount_msat; return (v === undefined || v === null || v === '') ? 0n : BigInt(String(v)); } catch (_) { return 0n; } }
function htlcAskedMsat(x) { try { const v = x && x.outgoing_amount_msat; return (v === undefined || v === null || v === '') ? 0n : BigInt(String(v)); } catch (_) { return 0n; } }
function htlcArrivedShort(x) { const a = htlcArrivedMsat(x); return a <= 0n || a < htlcAskedMsat(x); }
function setArrivedShort(arrivedSumMsat, forwardMsat, feeMsat) { return BigInt(arrivedSumMsat) < BigInt(forwardMsat) + BigInt(feeMsat); }
// what arrived on a recorded set (each part remembers its own arrived amount; a part without one counts as nothing)
function shardsArrivedMsat(shards) { let a = 0n; if (shards) for (const [, sh] of shards) a += (sh && typeof sh.in_msat === 'bigint') ? sh.in_msat : 0n; return a; }
// ── end of the arrived-amount rule

// v0.18 Phase D.2: htlc-interceptor request handler — trampoline path.
//
// MAY return synchronously (for non-matches / FAIL cases) or return a
// Promise (for matches that require channel-open + sendToRouteV2). The
// v0.4 gRPC wrapper handles both transparently.
//
// SAFETY: top-level try/catch sets default to RESUME for synchronous
// throws; the Promise chain has a .catch() to RESUME on rejection.
//
// HANDLER MAY ALSO return null to deliberately HOLD the HTLC (the
// offline-receive case). When null is returned, the wrapper does NOT
// write a response. The watchdog or the reconnect-poll path will
// eventually FAIL or SETTLE the held HTLC via the deferred-write hook
// exposed by the wrapper as htlcInterceptor.getCounters()._lastWrite.
async function handleInterceptedHtlc(req) {
  try { SM.emit('htlc_intercepted', { hash: (req.payment_hash && req.payment_hash.toString) ? req.payment_hash.toString('hex') : String(req.payment_hash || ''), scid: req.outgoing_requested_chan_id ? String(req.outgoing_requested_chan_id) : null, in_msat: String(req.incoming_amount_msat || '0'), ck: req.incoming_circuit_key ? (String(req.incoming_circuit_key.chan_id) + ':' + String(req.incoming_circuit_key.htlc_id)) : null }); } catch (_) {}
  // Always-safe default response.
  const RESUME = {
    incoming_circuit_key: req.incoming_circuit_key,
    action: 'RESUME',
  };
  const FAIL_TEMP = {
    incoming_circuit_key: req.incoming_circuit_key,
    action: 'FAIL',
    failure_code: 15,  // LND lnrpc TEMPORARY_CHANNEL_FAILURE (was mislabeled 7=EXPIRY_TOO_SOON, which LND rejects -> crashes interceptor)
  };
  const FAIL_UNKNOWN = {
    incoming_circuit_key: req.incoming_circuit_key,
    action: 'FAIL',
    failure_code: 1,   // LND lnrpc INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS (was mislabeled 16=REQUIRED_NODE_FEATURE_MISSING, which LND rejects -> crashes interceptor)
  };

  // 0.130.1 THE DOOR (the arrived-amount rule): an HTLC on which less arrived than its onion asks this node to send on
  // is failed back here, before any path — nothing is held, nothing opens, nothing is paid on. No honest forward looks
  // like this (a forward never carries less in than out), and LND would refuse it too if it forwarded it itself.
  if (htlcArrivedShort(req)) {
    const _shHash = (req.payment_hash && req.payment_hash.toString) ? req.payment_hash.toString('hex') : String(req.payment_hash || '');
    console.error(`[LSPS2] SHORT: an HTLC arrived with ${htlcArrivedMsat(req)} msat and its onion asks ${htlcAskedMsat(req)} msat to be sent on (hash ${_shHash.slice(0, 16)}…) — failing back at the door, nothing opens`);
    try { SM.emit('hold_refused', { hash: _shHash, why: 'arrived short' }); } catch (_) {}
    return FAIL_TEMP;
  }

  // 0.152.0 (BOLT 12 Step 3): THE HOLD AT THE PAYER'S PROVIDER — ONE branch, entered ONLY for a payment whose hash a
  // wallet of this provider has put on the hold list (lijox.offer_hold). `offerHold.has` is one look into a map: for
  // every payment that is not on the list, nothing here runs and the handler goes on exactly as before. For a listed
  // hash, offer-hold.js answers: undefined — not from the listing wallet's own channel, or already let go: go on as
  // before; null — HELD (no answer to LND; `go`, a cancel or the 30-second look writes it later); or the answer to
  // write. A failure inside it is written into the journal and the payment goes on as before.
  if (offerHold.has((req.payment_hash && req.payment_hash.toString) ? req.payment_hash.toString('hex') : '')) {
    try { const _oh = await offerHold.onHtlc(req); if (_oh !== undefined) return _oh; }
    catch (eOh) { console.error(`[OFFER-HOLD] the hold's branch failed (${eOh && eOh.message}) — this payment goes on as any other`); }
  }

  try {
    {   // 0.114.0 (F1): a re-delivered (the interceptor stream came back) or sibling HTLC of a parked hash joins the park — the probe resolves it
      const _pkHex = (req.payment_hash && req.payment_hash.toString) ? req.payment_hash.toString('hex') : '';
      const _park = _pkHex ? jitInflight.get(_pkHex) : null;
      if (_park) {
        const ck = req.incoming_circuit_key; const key = ck ? `${ck.chan_id || '0'}:${ck.htlc_id || '0'}` : '';
        if (ck && !_park.circuits.some((c) => `${c.chan_id || '0'}:${c.htlc_id || '0'}` === key)) _park.circuits.push(ck);
        console.log(`[LSPS2] 0.114.0: HTLC for parked hash ${_pkHex.slice(0,16)}… joins the park (${_park.circuits.length} circuit(s))`);
        return null;
      }
    }
    const outgoingScidDecimal = req.outgoing_requested_chan_id;
    if (!outgoingScidDecimal || outgoingScidDecimal === '0') return RESUME;

    const outgoingScidHex = BigInt(outgoingScidDecimal).toString(16).padStart(16, '0');
    const promise = pendingJitBuys.get(outgoingScidHex);
    if (!promise) {
      // F4 guard: no JIT promise for this outgoing SCID. RESUME only if it is a
      // real channel (a legitimate forward, e.g. a wallet sending a payment out
      // through us). If the SCID is neither a promise nor a real channel, it is a
      // fake/stale JIT SCID (expired promise, or promise lost across a restart).
      // RESUMEing such an HTLC leaves LND unable to resolve it and crashes the
      // interceptor with "missing preimage" -- so FAIL it cleanly instead.
      // SAFETY: realChannelScids === null means the channel list has not loaded
      // yet; in that cold-start window we RESUME (identical to pre-F4 behavior).
      if (realChannelScids === null) return RESUME;
      if (realChannelScids.has(String(outgoingScidDecimal))) {
        // 0.124.1 (wallet trusts LSP): a channel whose held funding is being abandoned carries nothing more — a payment
        // landing between the "empty" read and LND's abandon would be the wallet's sats in a channel LND then wipes
        { const _bcp = realChannelPointByScid.get(String(outgoingScidDecimal)); if (_bcp && jitFunding.isBlocked(_bcp)) { console.warn(`[JIT-HOLD] a forward over channel ${_bcp} refused — its held funding is being abandoned`); return FAIL_TEMP; } }
        // B-1v2: real channel. RESUME as always when it is active or the peer
        // is live; when the peer is OFFLINE, LND would simply fail this
        // forward, so give it the same bounded hold as JIT (kind:'forward'):
        // wake the wallet, replay writes RESUME once the channel is back.
        // Same env gates, same cap, same watchdog. ANY error -> RESUME.
        try {
          // B-16: a sibling shard of a promise-bound payment must NOT slip
          // past the aggregate just because it fits a real channel (specimen
          // 7339fb24: 178k resumed to the recipient as a stray MPP partial
          // while 5,331k waited in the bucket). Divert it into the SAME
          // aggregate; completion mirrors the online open path exactly.
          {
            const _dHash = req.payment_hash ? Buffer.from(req.payment_hash).toString('hex') : null;
            const _bind = _dHash ? promiseByPaymentHash.get(_dHash) : null;
            if (_bind && _bind.promise && _bind.promise._shards) {
              if (resolvedHtlcHashes.has(_dHash)) {  /* v0.55.0 A4 */
                console.error(`[LSPS2] A4: divert-shard for TERMINAL hash ${_dHash.slice(0,16)}… — refusing, failing back`);
                return { incoming_circuit_key: req.incoming_circuit_key, action: 'FAIL', failure_code: 15 };
              }
              const dPromise = _bind.promise;
              const dGross = BigInt(dPromise.payment_size_msat) + BigInt(dPromise.fee_msat);
              const dOut = BigInt(req.outgoing_amount_msat || '0');
              const dCk = req.incoming_circuit_key || {};
              const dKey = `${dCk.chan_id || '0'}:${dCk.htlc_id || '0'}`;
              if (!dPromise._shards.has(dKey)) {
                dPromise._shards.set(dKey, { incoming_circuit_key: req.incoming_circuit_key, msat: dOut, in_msat: htlcArrivedMsat(req) });   // 0.130.1: what arrived on this part
                try { SM.emit('shard_registered', { hash: _dHash }); } catch (_) {}
                dPromise._shard_sum_msat += dOut;
              }
              console.log(`[LSPS2] B-16 shard DIVERTED from real-channel scid=${outgoingScidDecimal}: +${dOut} -> ${dPromise._shard_sum_msat}/${dGross} msat (${dPromise._shards.size} shard(s))`);
              if (dPromise._shard_sum_msat < dGross) {
                return null;  // HOLD — siblings complete the aggregate
              }
// 0.113.1 (S63, Kimi round 2 F8): the 0.111.0 overshoot gate on the divert path too — a set whose sum is ABOVE the
      // declared gross would fund a channel LND then refuses to forward through (a funded-but-failed open). Fail the set
      // whole, nothing opens; the payer's wallet retries a clean set.
      if (dPromise._shard_sum_msat > dGross) {
        console.warn(`[LSPS2] B-16 divert: shard sum ${dPromise._shard_sum_msat} msat > gross ${dGross} — FAILing the set whole, nothing opens (0.113.1 F8)`);
        jitFailSiblings(dPromise, req, 'B-16 overshoot');
        return FAIL_TEMP;
      }
                    console.log(`[LSPS2] B-16 aggregation COMPLETE via divert — one open+forward`);
              if (inFlightOpens.has(_bind.scidHex)) {
                console.log(`[LSPS2] B-16: open already in flight for scid=${_bind.scidHex} — HOLD shard for settle-all`);
                return null;
              }
              inFlightOpens.add(_bind.scidHex);
              try { SM.emit('open_started', { hash: _dHash, scid: _bind.scidHex, total_msat: (dPromise.total_amt_msat != null) ? String(dPromise.total_amt_msat) : null, fee_msat: (dPromise.fee_msat != null) ? String(dPromise.fee_msat) : null }); } catch (_) {}
              return openChannelAndForward(req, dPromise, _bind.scidHex, _dHash)
                .then((resp) => {
                  inFlightOpens.delete(_bind.scidHex);
                  return resp;
                })
                .catch((e) => {
                  inFlightOpens.delete(_bind.scidHex);
                  try {
                    dPromise._openFails = (dPromise._openFails || 0) + 1;
                    if (dPromise._openFails >= 3) {
                      console.error(`[LSPS2] F2 evicting promise scid=${_bind.scidHex} after ${dPromise._openFails} open failures (stuck-promise guard)`);
                      pendingJitBuys.delete(_bind.scidHex);
                      if (dPromise._b16_hash) promiseByPaymentHash.delete(dPromise._b16_hash);
                    }
                  } catch (_) {}
                  console.error(`[LSPS2] B-16 openChannelAndForward rejected for scid=${_bind.scidHex}: ${e.message}`);
                  return FAIL_TEMP;
                });
            }
          }
          const chans = await lndGet('/v1/channels').catch(() => null);
          // B-3: the onion may carry the ALIAS (B-2 rewrite) -- match either.
          const _scidS = String(outgoingScidDecimal);
          const c = chans && (chans.channels || []).find(ch => String(ch.chan_id) === _scidS || (ch.alias_scids || []).map(String).includes(_scidS));
          if (!c) return RESUME;
          // B-19: early-arrival sibling rescue. Specimen 3d832527 (S-D): the
          // FIRST shard rode this real channel before any binding existed
          // (B-16's first-arrival hole), locked the sats that forced its
          // sibling onto the alias, and the aggregate starved. If this hash
          // has a registered invoice secret and the peer has EXACTLY ONE
          // live promise, bind and divert now — the aggregate forms
          // regardless of arrival order.
          {
            const _eHash = req.payment_hash ? Buffer.from(req.payment_hash).toString('hex') : null;
            if (_eHash && invoiceSecretsByHash.has(_eHash) && !promiseByPaymentHash.has(_eHash)) {
              const _cands = [];
              const _reg = invoiceSecretsByHash.get(_eHash);   // 0.117.0 (B-19 b): the entry names its promise (jit_scid) when the invoice was a JIT one (engine v356)
              if (_reg && _reg.jit_scid && pendingJitBuys.has(_reg.jit_scid)) {
                const _np = pendingJitBuys.get(_reg.jit_scid);
                if (_np && _np.client_pubkey === c.remote_pubkey && Date.now() <= _np.reservation_expires_at && BigInt(_np.payment_size_msat || 0) > 0n) _cands.push([_reg.jit_scid, _np]);
              } else
              for (const [_psc, _ppr] of pendingJitBuys) {
                // v0.56.2 (run-2 conviction): FIXED promises only. A variable
                // promise has payment_size 0 — gross 0 — so the F1 size gate
                // can NEVER pass, and a lingering one captures every same-peer
                // secret-registered HTLC into refuse territory (the 18:31:26
                // gross-0 capture). Variable promises settle by their own
                // quiescence rail; early-bind is a fixed-promise concept.
                if (_ppr && _ppr.client_pubkey === c.remote_pubkey
                    && Date.now() <= _ppr.reservation_expires_at
                    && BigInt(_ppr.payment_size_msat || 0) > 0n) _cands.push([_psc, _ppr]);
              }
              if (_cands.length === 1) {
                const _sc = _cands[0][0];
                const _pr = _cands[0][1];
                // F1 (v0.42.0): SIZE GATE. B-19 previously bound ANY same-peer
                // HTLC with a registered secret to the sole live promise, with
                // no amount check -- so a 504-sat route-build probe got
                // captured into a stuck 104,100k promise and poisoned all
                // routing (journal 2026-07-31 07:56). A genuine shard is at
                // most the gross and at least a sane fraction of it; anything
                // far below cannot belong to this promise. Refuse the bind and
                // RESUME the HTLC on its own path.
                const _gGross = BigInt(_pr.payment_size_msat) + BigInt(_pr.fee_msat);
                const _hOut = BigInt(req.outgoing_amount_msat || '0');
                const _alreadyHeld = _pr._shard_sum_msat || 0n;
                // Ceiling: this HTLC plus what's held must not exceed gross.
                // Floor: a lone shard smaller than 1/100th of gross (and below
                // 10k sat) is not a plausible partial of THIS payment -- it is
                // an unrelated payment/probe. Both bounds must hold.
                const _plausible = (_hOut > 0n)
                  && (_alreadyHeld + _hOut <= _gGross)
                  && !(_hOut * 100n < _gGross && _hOut < 10000000n);
                // 0.117.0 (S63, Kimi round 2 F9 — DP's (b)): THE SECRET GATE. The hash's registered secret must be the
                // promise's own (the engine registers a JIT invoice's secret by scid AND by hash, v356). A plain invoice's
                // hash — the only kind the store held before — can never match, so B-19 no longer captures one.
                const _secretOk = !!(_reg && _pr.payment_secret && Buffer.isBuffer(_pr.payment_secret) && String(_reg.payment_secret || '').toLowerCase() === _pr.payment_secret.toString('hex'));
                if (!_secretOk) {
                  console.warn(`[LSPS2] B-19 bind REFUSED: hash=${_eHash.slice(0,16)}… registered secret is not promise scid=${_sc}'s (${_reg && _reg.jit_scid ? 'a JIT invoice of another promise' : 'a plain invoice'}) — not this payment; falling through to offline evaluation (0.117.0)`);
                } else if (!_plausible) {
                  // v0.56.2 (S36, DP run-2 conviction, journal 18:31:26): the
                  // refusal means "not THIS promise's payment" — it says
                  // NOTHING about peer reachability. The old raw RESUME here
                  // short-circuited the DECIDE→B-1 offline-hold rail and
                  // resumed the HTLC into a dead peer: no hold, no wake push,
                  // instant fail-back. Now the refusal FALLS THROUGH to the
                  // decision tape below, which holds+pushes when the wallet
                  // is genuinely offline and RESUMEs when it is live.
                  console.warn(`[LSPS2] F1 B-19 bind REFUSED: HTLC ${_hOut}msat implausible for promise gross ${_gGross}msat (held ${_alreadyHeld}) -- not this payment; falling through to offline evaluation (v0.56.2)`);
                } else {
                if (!_pr._shards) {
                  _pr._shards = new Map(); _pr._shard_sum_msat = 0n;
                  // 0.117.0 (B-19 b): THE WINDOW TIMER, as the main path arms it (B-11) — a set that stays short fails
                  // back and resets instead of sitting until LND's auto-fail (Kimi's "no window timer")
                  _pr._agg_deadline = Date.now() + (CONFIG.lsps2.agg_window_s * 1000);
                  const _winPr = _pr;
                  setTimeout(() => {
                    if (_winPr._shards && _winPr._shard_sum_msat < (BigInt(_winPr.payment_size_msat) + BigInt(_winPr.fee_msat))) {
                      console.warn(`[LSPS2] B-11 window (armed by B-19) closed short: ${_winPr._shard_sum_msat} msat across ${_winPr._shards.size} shard(s) -- FAILing all`);
                      try { SM.emit('agg_window_short', { hash: _winPr._b16_hash || null }); } catch (_) {}
                      if (_winPr._b16_hash) promiseByPaymentHash.delete(_winPr._b16_hash);
                      if (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) {
                        for (const [, sh] of _winPr._shards) htlcInterceptor.getCounters()._lastWrite({ incoming_circuit_key: sh.incoming_circuit_key, action: 'FAIL', failure_code: 15 });
                      }
                      _winPr._shards = null; _winPr._shard_sum_msat = 0n; _winPr._agg_deadline = 0; _winPr._agg_completed = false;
                    }
                  }, CONFIG.lsps2.agg_window_s * 1000 + 250);
                }
                _pr._b16_hash = _eHash;
                promiseByPaymentHash.set(_eHash, { promise: _pr, scidHex: _sc });
                const _dOut = BigInt(req.outgoing_amount_msat || '0');
                const _dCk = req.incoming_circuit_key || {};
                const _dKey = `${_dCk.chan_id || '0'}:${_dCk.htlc_id || '0'}`;
                if (!_pr._shards.has(_dKey)) {
                  _pr._shards.set(_dKey, { incoming_circuit_key: req.incoming_circuit_key, msat: _dOut, in_msat: htlcArrivedMsat(req) });   // 0.130.1: what arrived on this part
                  try { SM.emit('shard_registered', { hash: _eHash }); } catch (_) {}
                  _pr._shard_sum_msat += _dOut;
                }
                const _dGross = BigInt(_pr.payment_size_msat) + BigInt(_pr.fee_msat);
                console.log(`[LSPS2] B-19 early-bind: hash=${_eHash.slice(0,16)}… → sole live promise scid=${_sc}; shard DIVERTED from real channel: +${_dOut} -> ${_pr._shard_sum_msat}/${_dGross} msat (${_pr._shards.size} shard(s))`);
                if (_pr._shard_sum_msat < _dGross) {
                  return null;  // HOLD — siblings complete the aggregate
                }
                if (inFlightOpens.has(_sc)) {
                  console.log(`[LSPS2] B-19: open already in flight for scid=${_sc} — HOLD shard for settle-all`);
                  return null;
                }
                inFlightOpens.add(_sc);
                try { SM.emit('open_started', { hash: _eHash, scid: _sc, total_msat: (_pr.total_amt_msat != null) ? String(_pr.total_amt_msat) : null, fee_msat: (_pr.fee_msat != null) ? String(_pr.fee_msat) : null }); } catch (_) {}
                return openChannelAndForward(req, _pr, _sc, _eHash)
                  .then((resp) => { inFlightOpens.delete(_sc); return resp; })
                  .catch((e) => { inFlightOpens.delete(_sc); try { _pr._openFails = (_pr._openFails || 0) + 1; if (_pr._openFails >= 3) { console.error(`[LSPS2] F2 evicting promise scid=${_sc} after ${_pr._openFails} open failures (stuck-promise guard)`); pendingJitBuys.delete(_sc); if (_pr._b16_hash) promiseByPaymentHash.delete(_pr._b16_hash); } } catch (_) {} console.error(`[LSPS2] B-19 openChannelAndForward rejected for scid=${_sc}: ${e.message}`); return FAIL_TEMP; });
                }   // v0.56.2: close the plausible-bind else — refusal falls through
              }
            }
          }
          // ── DECISION TAPE (v0.40.0, S31): these two exits were silent —
          // Test A (a919c37b) rode one with zero evidence. Behavior
          // identical; every verdict now logs with its source.
          const _dtHash = req.payment_hash ? Buffer.from(req.payment_hash).toString('hex').slice(0, 16) : '????';
          // 0.79.2 (S49): a public channel's peer is a routing node or another provider — not a wallet.
          // No hold, no wake: LND forwards to it, or fails it the ordinary way and the sender routes on.
          if (!isClientChannel(c)) {
            console.log(`[DECIDE] ${_dtHash} fwd scid=${outgoingScidDecimal} in=${req.incoming_amount_msat}msat -> RESUME (public channel; peer ${c.remote_pubkey.slice(0,16)}... is a routing node or a provider, not a wallet; no hold, no wake)`);
            return RESUME;
          }
          if (c.active) {
            console.log(`[DECIDE] ${_dtHash} fwd scid=${outgoingScidDecimal} in=${req.incoming_amount_msat}msat -> RESUME (channel ACTIVE per LND; wallet ${c.remote_pubkey.slice(0,16)}...; a half-open tunnel keeps this true until LND ping-timeout)`);
            sendWakePush(c.remote_pubkey, null).catch(() => {});  /* v0.41.0: notify-on-uncertain-resume · 0.88.1: nothing is held here — no time stated */
            return RESUME;
          }
          // 0.79.2 (S49, UM890 journal 2026-09-24 00:09:48): the "channel inactive but peer LISTED — RESUME"
          // branch is gone. LND fails a forward into an inactive channel at once — no link, or a link not
          // yet EligibleToForward → unknown_next_peer, a permanent-class error the sender cannot retry past.
          // The 4-s peers cache said "listed" 1.4 s after the wallet's socket closed and a real payment died
          // as "Send failed" with the recipient one tap from opening. INACTIVE MEANS HOLD: the same rail as
          // offline — wake push, replay on channel-back or B-10 — a few seconds for an app-switch, the
          // wallet's dial for a wallet that is gone. The peers list is kept as log flavour only.
          const fwdListed = await isPeerConnected(c.remote_pubkey);
          console.log(`[DECIDE] ${_dtHash} fwd scid=${outgoingScidDecimal} in=${req.incoming_amount_msat}msat -> channel INACTIVE by LND (peer ${fwdListed ? 'listed — an app-switch or a socket LND has not yet dropped' : 'not listed'}) - evaluating B-1 hold gates`);
          const pHash = req.payment_hash ? Buffer.from(req.payment_hash).toString('hex') : null;
          if (!pHash) return RESUME;
          const tipInfo = await lndGet('/v1/getinfo').catch(() => null);
          const fwdTip = (tipInfo && tipInfo.block_height) || 0;
          const fwdAutoFail = parseInt(req.auto_fail_height, 10) || 0;
          const fwdMargin = fwdAutoFail - fwdTip;
          // 0.75.2: the dial, trimmed to the blocks this HTLC really has (LND fails it at auto_fail_height).
          const fwdHoldCap = Math.min(clientHoldCapMs(c.remote_pubkey), Math.max(0, fwdMargin - OFFLINE_MIN_HEADROOM_BLOCKS) * 600000);   // v0.45: per-client dial
          const fwdCanHold = OFFLINE_HOLD_ENABLED && fwdHoldCap > 0 && fwdTip > 0 && fwdAutoFail > 0 &&
            fwdMargin >= OFFLINE_MIN_HEADROOM_BLOCKS;
          if (!fwdCanHold) {
            console.log(`[B-1] forward to offline client ${c.remote_pubkey.slice(0,16)}... -- cannot hold (enabled=${OFFLINE_HOLD_ENABLED}, wallet dial=${Math.round(clientHoldCapMs(c.remote_pubkey) / 1000)}s, margin=${fwdMargin}) -- RESUME (LND will fail it)`);
            return RESUME;
          }
          console.log(`[B-1] forward to offline client ${c.remote_pubkey.slice(0,16)}... -- HOLDING (cap ${Math.round(fwdHoldCap/1000)}s, margin=${fwdMargin}) payment_hash=${pHash}`);
          try { SM.emit('hold_created', { hash: pHash, cap_ms: fwdHoldCap }); } catch (_) {}
          const _b18fwdFirst = holdEntryAppend(pHash, {
            kind: 'forward',
            incoming_circuit_key: req.incoming_circuit_key,
            client_pubkey: c.remote_pubkey,
            outgoing_scid_hex: BigInt(outgoingScidDecimal).toString(16).padStart(16, '0'),
            outgoing_amount_msat: req.outgoing_amount_msat,
            incoming_amount_msat: req.incoming_amount_msat,
            outgoing_expiry: req.outgoing_expiry,
            auto_fail_height: fwdAutoFail,
            htlc_received_at: Date.now(),
            promise_ref: null,
            custom_records: req.custom_records || {},
          });
          offlineHtlcsHeld += 1;
          if (_b18fwdFirst) {
            const _holdMs = scheduleHtlcWatchdog(pHash, fwdAutoFail, fwdHoldCap);  /* v0.54.5: per-client · the figure of the decision above: the wallet's choice inside the blocks this payment has */
            sendWakePush(c.remote_pubkey, _holdMs).catch(() => {});   /* 0.88.1: the window actually held */
          }
          return null;  // HOLD -- reconnect-poll RESUMEs it
        } catch (e) {
          console.warn(`[B-1] forward-hold check failed: ${e.message} -- RESUME`);
          return RESUME;
        }
      }
      console.warn(`[LSPS2] F4: no promise + unknown SCID ${outgoingScidDecimal} (hex ${outgoingScidHex}) -- FAIL (prevents missing-preimage stuck state)`);
      return FAIL_UNKNOWN;
    }

    const paymentHashHex = req.payment_hash
      ? Buffer.from(req.payment_hash).toString('hex')
      : '(missing)';

    // Validate the promise still active.
    const now = Date.now();
    if (now > promise.reservation_expires_at) {
      console.log(`[LSPS2] reservation expired for scid=${outgoingScidHex} payment_hash=${paymentHashHex} — FAIL`);
      pendingJitBuys.delete(outgoingScidHex);
      return FAIL_UNKNOWN;
    }
    if (!CHANNEL_FOR_PAYMENT_OFFERED) {   // nothing is held and nothing is added up for a channel that is not opened
      console.warn(`[JIT] a payment for scid=${outgoingScidHex} is sent back: this release opens no channel for a payment`);
      try { SM.emit('hold_refused', { hash: paymentHashHex, why: 'no channel for a payment' }); } catch (_) {}
      return FAIL_TEMP;
    }

    // B-15 (invariant I1's sum-gate, absorbed live — first Phase 1 bite):
    // the floor is the GROSS invoice face, size + fee. The old floor
    // (size − fee) double-deducted the fee from a net figure — big MPP
    // shards skipped registration and rode the single path alone, opening
    // channels that forwarded a partial the recipient could never claim
    // (M2b2 specimen 45f2e97b, 21:47:29). A true single's face EQUALS
    // gross, so singles pass byte-identically (M2b1 proven).
    const outAmtMsat = BigInt(req.outgoing_amount_msat || '0');

    // v0.20 VARIABLE: open-amount promises have no size and no fee yet —
    // the fixed gross-gate below is meaningless for them. Route to the
    // variable handler (hold + quiescence judge) and stop here.
    if (promise.mode === 'variable') {
      return handleVariableShard(req, promise, outgoingScidHex, paymentHashHex);
    }

    // 0.130.1 (the arrived-amount rule, the fixed path, per part): nothing is recorded for a part on which less
    // arrived than its onion asks to be sent on
    if (htlcArrivedShort(req)) {
      console.error(`[LSPS2] SHORT part for scid=${outgoingScidHex}: arrived ${htlcArrivedMsat(req)} msat, asked ${outAmtMsat} msat — failing back, nothing opens`);
      try { SM.emit('hold_refused', { hash: paymentHashHex, why: 'arrived short' }); } catch (_) {}
      return FAIL_TEMP;
    }
    const promiseSizeMsat = BigInt(promise.payment_size_msat);
    const promiseFeeMsat = BigInt(promise.fee_msat);
    const grossTotalMsat = promiseSizeMsat + promiseFeeMsat;
    // 0.111.0 (S63, the review's F2 — OVERSHOOT): a fixed promise is bought for one size. An HTLC LARGER than size + fee
    // can never be forwarded (the channel is sized from the promise; LND refuses the bigger forward after the funding
    // is published) — so it is failed back here, at the door, before anything opens. A payee could do this to itself at
    // no cost and burn the operator's chain fee per attempt, three of which halted JIT for everyone.
    if (outAmtMsat > grossTotalMsat) {
      console.error(`[LSPS2] OVERSHOOT: HTLC ${outAmtMsat} msat > the promise's ${grossTotalMsat} msat (size ${promiseSizeMsat} + fee ${promiseFeeMsat}) for scid=${outgoingScidHex} — failing back at the door, nothing opens`);
      try { SM.emit('hold_refused', { hash: paymentHashHex, why: 'overshoot' }); } catch (_) {}
      return FAIL_TEMP;
    }
    if (outAmtMsat < grossTotalMsat) {
      // B-11: an under-total HTLC is an MPP SHARD, not an error. Register it
      // under the promise; the window bounds the wait; the SUM (vs the same
      // minAcceptable floor the single-HTLC check used) decides. Single-HTLC
      // senders never enter here -- zero behavior change for them.
      if (outAmtMsat < BigInt(CONFIG.lsps2.min_shard_msat)) {
        console.log(`[LSPS2] B-11 shard below floor for scid=${outgoingScidHex}: ${outAmtMsat} < ${CONFIG.lsps2.min_shard_msat} -- FAIL`);
        return FAIL_UNKNOWN;
      }
      if (!promise._shards) {
        promise._shards = new Map();
        promise._shard_sum_msat = 0n;
        promise._agg_deadline = Date.now() + (CONFIG.lsps2.agg_window_s * 1000);
        setTimeout(() => {
          // Window closed short: FAIL every registered shard (code 15) and
          // reset so a clean retry can start fresh. Promise stays live.
          if (promise._shards && promise._shard_sum_msat < (BigInt(promise.payment_size_msat) + BigInt(promise.fee_msat))) {
            console.warn(`[LSPS2] B-11 window closed short: ${promise._shard_sum_msat} msat across ${promise._shards.size} shard(s) -- FAILing all`);
            try { SM.emit('agg_window_short', { hash: promise._b16_hash || null }); } catch (_) {}
            if (promise._b16_hash) promiseByPaymentHash.delete(promise._b16_hash);
            if (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) {
              for (const [, sh] of promise._shards) {
                htlcInterceptor.getCounters()._lastWrite({
                  incoming_circuit_key: sh.incoming_circuit_key,
                  action: 'FAIL',
                  failure_code: 15,
                });
              }
            }
            promise._shards = null; promise._shard_sum_msat = 0n; promise._agg_deadline = 0; promise._agg_completed = false; /* F2 v0.37.0 */
          }
        }, CONFIG.lsps2.agg_window_s * 1000 + 250);
      }
      const ck = req.incoming_circuit_key || {};
      const ckKey = `${ck.chan_id || '0'}:${ck.htlc_id || '0'}`;
      if (!promise._shards.has(ckKey)) {
        promise._shards.set(ckKey, { incoming_circuit_key: req.incoming_circuit_key, msat: outAmtMsat, in_msat: htlcArrivedMsat(req) });   // 0.130.1: what arrived on this part
        try { SM.emit('shard_registered', { hash: (req.payment_hash && req.payment_hash.toString) ? req.payment_hash.toString('hex') : String(req.payment_hash || '') }); } catch (_) {}
        promise._shard_sum_msat += outAmtMsat;
      }
      console.log(`[LSPS2] B-11 shard registered: +${outAmtMsat} -> ${promise._shard_sum_msat}/${grossTotalMsat} msat (${promise._shards.size} shard(s))`);
      // B-16: bind this payment hash to the promise so sibling shards that
      // ride a REAL channel divert into this same aggregate.
      if (paymentHashHex && paymentHashHex !== '(missing)') {
        promise._b16_hash = paymentHashHex;
        if (resolvedHtlcHashes.has(paymentHashHex)) {  /* v0.55.0 A4 */
          console.error(`[LSPS2] A4: bound-shard for TERMINAL hash ${paymentHashHex.slice(0,16)}… — refusing, failing back`);
          return { incoming_circuit_key: req.incoming_circuit_key, action: 'FAIL', failure_code: 15 };
        }
        promiseByPaymentHash.set(paymentHashHex, { promise, scidHex: outgoingScidHex });
      }
      if (promise._shard_sum_msat < grossTotalMsat) {
        return null;  // HOLD this shard -- more coming, or the window FAILs all
      }
      // ── FORWARD INTEGRITY (v0.37.0, S31): F4 exact-sum gate + F2 single-fire ──
      // Sum can only exceed gross when stale retry generations pollute the
      // aggregate (the 2026-07-31 double-forward). Never dispatch a wrong
      // sum: FAIL every registered sibling, reset the aggregate, let the
      // sender retry clean.
      if (promise._shard_sum_msat > grossTotalMsat) {
        console.error(`[LSPS2] F4 sum OVERSHOOT: ${promise._shard_sum_msat} > ${grossTotalMsat} msat across ${promise._shards.size} shard(s) — stale retry generations; FAILing all + reset`);
        try { SM.emit('var_flush_failed', { hash: promise._b16_hash || paymentHashHex, why: 'F4 sum overshoot' }); } catch (_) {}
        if (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) {
          for (const [_f4k, _f4sh] of promise._shards) {
            if (_f4k === ckKey) continue;  // triggering circuit resolves via the return below
            htlcInterceptor.getCounters()._lastWrite({
              incoming_circuit_key: _f4sh.incoming_circuit_key,
              action: 'FAIL',
              failure_code: 15,
            });
          }
        }
        if (promise._b16_hash) promiseByPaymentHash.delete(promise._b16_hash);
        promise._shards = null; promise._shard_sum_msat = 0n; promise._agg_deadline = 0; promise._agg_completed = false;
        return FAIL_TEMP;
      }
      if (promise._agg_completed) {
        console.log(`[LSPS2] F2 duplicate aggregation-complete suppressed (open+forward already proceeding)`);
        return null;
      }
      promise._agg_completed = true;
      console.log(`[LSPS2] B-11 aggregation COMPLETE -- proceeding with one open+forward`);
      // fall through: the unchanged flow below opens ONE channel and forwards
      // ONE payment; the settle section settles every shard's circuit key.
    }

    // CLTV safety: refuse to start if we wouldn't have time to open + forward.
    const tip = currentBlockHeight || 0;
    const autoFail = parseInt(req.auto_fail_height, 10) || 0;
    const margin = autoFail - tip;
    if (tip > 0 && autoFail > 0 && margin < CONFIG.lsps2.htlc_safety_blocks) {
      console.log(`[LSPS2] CLTV margin too tight for scid=${outgoingScidHex}: margin=${margin}, safety=${CONFIG.lsps2.htlc_safety_blocks} — FAIL`);
      return FAIL_TEMP;
    }

    // Per-promise lock — prevent duplicate channel-open if a retry arrives.
    if (inFlightOpens.has(outgoingScidHex)) {
      console.log(`[LSPS2] open already in flight for scid=${outgoingScidHex} — RESUME (let LND decide)`);
      return RESUME;
    }

    interceptorJitMatches += 1;
    interceptorLastMatch = {
      scid: outgoingScidHex,
      payment_hash: paymentHashHex,
      outgoing_amount_msat: req.outgoing_amount_msat,
      incoming_amount_msat: req.incoming_amount_msat,
      outgoing_expiry: req.outgoing_expiry,
      ts: now,
    };

    // Check wallet online status via chain-bridge registry.
    const walletOnline = await isPeerConnected(promise.client_pubkey);

    if (!walletOnline) {
      // D-1 2c: bounded safe hold. Fail fast (2a behavior) when the feature is
      // off, the chain tip / auto-fail height aren't known, or the payment
      // lacks comfortable CLTV headroom. Otherwise hold the HTLC briefly
      // (watchdog-capped), wake the wallet, and let the reconnect-poll replay
      // it through openChannelAndForward (which re-checks peer liveness) when
      // the user returns. Nothing is claimed while offline.
      // D-1 2c fix: the outer `tip` (currentBlockHeight) is unmaintained (0)
      // and only gates the online safety check, which is left untouched. Fetch
      // a LIVE tip here, scoped to the hold decision — shadows the outer
      // tip/margin for this block only. On getinfo failure tip stays 0 ->
      // canHold false -> safe fail-fast. No global / online-path change.
      const tip = (await lndGet('/v1/getinfo').catch(() => null))?.block_height || 0;
      const margin = autoFail - tip;
      const canHold =
        OFFLINE_HOLD_ENABLED &&
        tip > 0 && autoFail > 0 &&
        margin >= OFFLINE_MIN_HEADROOM_BLOCKS;
      if (!canHold) {
        console.log(`[LSPS2] wallet ${promise.client_pubkey.slice(0,16)}… offline — FAIL HTLC payment_hash=${paymentHashHex} (hold ${OFFLINE_HOLD_ENABLED ? 'on' : 'off'}, margin=${margin}/${OFFLINE_MIN_HEADROOM_BLOCKS})`);
        offlineHtlcsFailed += 1;
        return FAIL_TEMP;
      }
      const jitHoldCap = clientHoldCapMs(promise.client_pubkey);   // v0.45: per-client dial
      if (jitHoldCap <= 0) {
        console.log(`[LSPS2] wallet ${promise.client_pubkey.slice(0,16)}… offline — client prefers NO HOLD — FAIL fast payment_hash=${paymentHashHex}`);
        offlineHtlcsFailed += 1;
        return FAIL_TEMP;
      }
      console.log(`[LSPS2] wallet ${promise.client_pubkey.slice(0,16)}… offline — HOLDING (cap ${Math.round(jitHoldCap/1000)}s, margin=${margin}) payment_hash=${paymentHashHex}`);
      try { SM.emit('hold_created', { hash: paymentHashHex, cap_ms: jitHoldCap, via: 'jit' }); } catch (_) {}
      const _b18first = holdEntryAppend(paymentHashHex, {
        incoming_circuit_key: req.incoming_circuit_key,
        client_pubkey: promise.client_pubkey,
        outgoing_scid_hex: outgoingScidHex,
        outgoing_amount_msat: req.outgoing_amount_msat,
        incoming_amount_msat: req.incoming_amount_msat,
        outgoing_expiry: req.outgoing_expiry,
        auto_fail_height: autoFail,
        htlc_received_at: now,
        promise_ref: outgoingScidHex,
        custom_records: req.custom_records || {},
      });
      offlineHtlcsHeld += 1;
      if (_b18first) {
        const _holdMs = scheduleHtlcWatchdog(paymentHashHex, autoFail, jitHoldCap);  /* v0.54.5: per-client */
        sendWakePush(promise.client_pubkey, _holdMs).catch(() => {});  // best-effort wake · 0.88.1: the window actually held
      }
      return null;  // HOLD — wrapper writes nothing; reconnect-poll replays it
    }

    // v0.54.1 (d): the immediate-open path is RETIRED. A socket that looks
    // online can belong to a backgrounded, frozen wallet (2026-08-16); a
    // channel open needs the wallet actively co-signing. Every JIT match
    // now parks as a held payment with the refund timer and wake push; the
    // reconnect-poll opens the channel once the wallet proves activity
    // (walletRecentlyActive), typically within one 5s tick for a wallet
    // that is genuinely awake.
    {
      const _dTip = (await lndGet('/v1/getinfo').catch(() => null))?.block_height || 0;
      const _dAutoFail = parseInt(req.auto_fail_height, 10) || 0;
      const _dMargin = _dAutoFail - _dTip;
      // 0.152.2: Payment holding "Off" (a hold of 0) and a wallet that is OPEN. The link is up here; the wallet is
      // awake when it was heard within the look at once's own window. Then the payment is parked for its opening
      // only (JIT_NO_HOLD_OPEN_MS; the timer waits for an opening under way, R2). Not awake: failed back at once,
      // as before.
      const _dWish = clientHoldCapMs(promise.client_pubkey);
      const _dOffAwake = _dWish <= 0 && jitLookAtOnceWindowMs() > 0 && walletRecentlyActive(promise.client_pubkey, jitLookAtOnceWindowMs());
      const _dCap = _dWish > 0 ? _dWish : (_dOffAwake ? JIT_NO_HOLD_OPEN_MS : 0);
      if (!OFFLINE_HOLD_ENABLED || _dCap <= 0 || _dTip <= 0 || _dAutoFail <= 0 || _dMargin < OFFLINE_MIN_HEADROOM_BLOCKS) {
        console.log(`[LSPS2] JIT match but hold gates closed (hold=${OFFLINE_HOLD_ENABLED}, cap=${_dCap}${_dWish <= 0 ? ', Payment holding is Off for this wallet and it was not heard within the look at once\'s window' : ''}, margin=${_dMargin}) — FAIL fast payment_hash=${paymentHashHex}`);
        offlineHtlcsFailed += 1;
        return FAIL_TEMP;
      }
      console.log(`[LSPS2] JIT match: scid=${outgoingScidHex} payment_hash=${paymentHashHex} — HOLDING (unified path v0.54.1; cap ${Math.round(_dCap/1000)}s, margin=${_dMargin}) — ${_dWish > 0 ? 'replay opens on proven wallet activity' : 'Payment holding is Off for this wallet and it is awake: parked for its opening only'}`);
      try { SM.emit('hold_created', { hash: paymentHashHex, cap_ms: _dCap, via: 'jit-unified' }); } catch (_) {}
      // v0.55.3 A6: retries of a HELD payment are duplicates, not MPP
      // siblings. For a fixed promise, once the held sum already covers the
      // expected gross (size + fee), every further full-amount HTLC is the
      // sender's retry loop re-sending — fail it back at the door instead of
      // stacking it into an over-sum forward (22:45:01: 21,500,000 vs
      // 7,100,000, LND 'attempted value exceeds payment amount').
      try {
        if (promise.payment_size_msat) {
          const _exp = BigInt(promise.payment_size_msat) + BigInt(promise.fee_msat || 0);
          const _ex = pendingHtlcsForOfflineWallets.get(paymentHashHex);
          const _held = (_ex && _ex.entries || []).reduce((a, e) => a + BigInt(e.outgoing_amount_msat || 0), 0n);
          if (_held >= _exp) {
            console.error(`[LSPS2] A6: duplicate full-amount retry HTLC for ${paymentHashHex.slice(0,16)}… (held ${_held} ≥ expected ${_exp}) — failing back`);
            return FAIL_TEMP;
          }
        }
      } catch (_) {}
      const _dFirst = holdEntryAppend(paymentHashHex, {
        incoming_circuit_key: req.incoming_circuit_key,
        client_pubkey: promise.client_pubkey,
        outgoing_scid_hex: outgoingScidHex,
        outgoing_amount_msat: req.outgoing_amount_msat,
        incoming_amount_msat: req.incoming_amount_msat,
        outgoing_expiry: req.outgoing_expiry,
        auto_fail_height: _dAutoFail,
        htlc_received_at: Date.now(),
        promise_ref: outgoingScidHex,
        custom_records: req.custom_records || {},
      });
      offlineHtlcsHeld += 1;
      if (_dFirst) {
        const _holdMs = scheduleHtlcWatchdog(paymentHashHex, _dAutoFail, _dCap);  /* v0.54.5: per-client */
        sendWakePush(promise.client_pubkey, _holdMs).catch(() => {});   /* 0.88.1: the window actually held */
      }
      jitLookAtOnce(promise.client_pubkey, paymentHashHex);   // 0.147.0: the link is up — the same replay, now, for this payment (the poll no longer the first to look)
      return null;  // HOLD — the look at once or the reconnect-poll replays it
    }
  } catch (e) {
    console.error(`[LSPS2] handleInterceptedHtlc threw: ${e.message} — defaulting RESUME`);
    return RESUME;
  }
}

// v0.18: is the given pubkey currently registered in the chain-bridge?
// The chain bridge's registry is populated when a wallet sends
// SubscribeChainData (their first message after WSS-connect). Eviction
// at consecutive failures means stale entries are pruned. Returns
// boolean.
function isWalletOnline(pubkeyHex) {
  if (!chainBridge) return false;
  try {
    const snapshot = chainBridge.registrySnapshot();
    const target = pubkeyHex.toLowerCase();
    return snapshot.some(entry => {
      // registrySnapshot truncates peer to 'aaaa…' format — match the prefix
      const prefix = entry.peer.replace(/[……]/g, '').toLowerCase();
      return target.startsWith(prefix);
    });
  } catch (e) {
    console.error(`[LSPS2] isWalletOnline error: ${e.message}`);
    return false;
  }
}

// v0.18: compute channel size for a JIT promise.
// ── 0.90.0 (S54, DP 2026-10-04 09:53): THE JIT GRANT — the inbound room a JIT open gives the wallet. In DP's words:
// base 25,000 on every JIT; bonus = 50 % (rounded down) of the JIT amount above 25,000; granted = base + bonus, never
// more than the ceiling 62,500 (reached at a JIT of 100,000). The channel = the payment + granted. A setting that is not
// a whole number ≥ 0 falls back to its default (bad: true — the boot line names it) rather than opening a NaN channel.
const JIT_GRANT_DEFAULTS = { base: 25000, pct: 50, from: 25000, ceiling: 62500 };
function jitGrantTerms() {
  const L = CONFIG.lsps2, ok = (x) => Number.isInteger(x) && x >= 0;
  const raw = { base: L.jit_grant_base_sats, pct: L.jit_grant_bonus_pct, from: L.jit_grant_bonus_from_sats, ceiling: L.jit_grant_ceiling_sats };
  const t = { bad: false };
  for (const k of Object.keys(JIT_GRANT_DEFAULTS)) { if (ok(raw[k])) t[k] = raw[k]; else { t[k] = JIT_GRANT_DEFAULTS[k]; t.bad = true; } }
  return t;
}
// What a JIT of `paymentSats` is granted: base + the bonus, capped at the ceiling, never below base.
function jitGrantedSats(paymentSats) {
  const t = jitGrantTerms();
  const bonus = Math.floor(Math.max(0, paymentSats - t.from) * t.pct / 100);
  return Math.max(t.base, Math.min(t.ceiling, t.base + bonus));
}
// The JIT channel: the payment plus what it is granted.
function computeChannelSizeSats(paymentSizeMsat) {
  const paymentSats = Math.ceil(Number(paymentSizeMsat) / 1000);
  return paymentSats + jitGrantedSats(paymentSats);
}
// ── end of the grant

// v0.18: schedule a watchdog timer to FAIL an offline-held HTLC near its
// CLTV expiry. Conservative — fires at (auto_fail - SAFETY_BLOCKS - 2)
// blocks. Block time estimate: 10 minutes per block.
// B-18: append-or-create a held record. Returns true when this is the FIRST
// hold for the hash (caller arms the single watchdog + single wake push).
// ── S26: THE ATTEMPT JOURNAL (WoS retraction) ────────────────────────
// A wallet that was offline cannot know an incoming payment was attempted
// and then retracted — it only sees its own invoice sitting unpaid until
// expiry. The LSP is the one party that watched it happen, so it writes the
// fact down here and serves it back by payment hash.
const ATTEMPT_JOURNAL_PATH = process.env.ATTEMPT_JOURNAL_PATH
  || require('path').join(DATA_DIR, 'attempt-journal.json');  // v0.48 (D1)
const ATTEMPT_JOURNAL_MAX = 500;
let attemptJournal = {};
try {
  if (require('fs').existsSync(ATTEMPT_JOURNAL_PATH)) {
    attemptJournal = JSON.parse(require('fs').readFileSync(ATTEMPT_JOURNAL_PATH, 'utf-8')) || {};
    console.log(`[ATTEMPTS] loaded ${Object.keys(attemptJournal).length} journal entr(ies)`);
  }
} catch (e) {
  console.error(`[ATTEMPTS] failed to load journal (${e.message}) — starting empty`);
  attemptJournal = {};
}
function attemptJournalPersist() {
  try {
    const keys = Object.keys(attemptJournal);
    if (keys.length > ATTEMPT_JOURNAL_MAX) {
      // Ring: keep the newest ATTEMPT_JOURNAL_MAX by timestamp.
      keys.sort((a, b) => (attemptJournal[b].ts || 0) - (attemptJournal[a].ts || 0));
      const trimmed = {};
      for (const k of keys.slice(0, ATTEMPT_JOURNAL_MAX)) trimmed[k] = attemptJournal[k];
      attemptJournal = trimmed;
    }
    require('fs').writeFileSync(ATTEMPT_JOURNAL_PATH, JSON.stringify(attemptJournal));
  } catch (e) {
    console.error(`[ATTEMPTS] failed to persist journal: ${e.message}`);
  }
}
function attemptJournalWrite(paymentHashHex, outcome, amtMsat) {
  try {
    const h = String(paymentHashHex || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(h)) return;
    attemptJournal[h] = { outcome: String(outcome), ts: Date.now(), amt_msat: Number(amtMsat || 0) };
    attemptJournalPersist();
    console.log(`[ATTEMPTS] ${outcome} ${h.slice(0, 16)}… amt=${Number(amtMsat || 0)}msat`);
  } catch (e) {}
}

function holdEntryAppend(paymentHashHex, record) {
  const entry = {
    incoming_circuit_key: record.incoming_circuit_key,
    outgoing_amount_msat: record.outgoing_amount_msat,
    incoming_amount_msat: record.incoming_amount_msat,
    outgoing_expiry: record.outgoing_expiry,
    outgoing_scid_hex: record.outgoing_scid_hex,
  };
  const existing = pendingHtlcsForOfflineWallets.get(paymentHashHex);
  if (existing) {
    const dup = (existing.entries || []).some(en =>
      en.incoming_circuit_key && record.incoming_circuit_key &&
      String(en.incoming_circuit_key.chan_id) === String(record.incoming_circuit_key.chan_id) &&
      String(en.incoming_circuit_key.htlc_id) === String(record.incoming_circuit_key.htlc_id));
    if (!dup) (existing.entries = existing.entries || []).push(entry);
    if (record.auto_fail_height && record.auto_fail_height < existing.auto_fail_height) {
      existing.auto_fail_height = record.auto_fail_height;  // tighter deadline wins
    }
    console.log(`[B-18] hold entry appended for ${paymentHashHex.slice(0,16)}…: ${existing.entries.length} shard(s) held (single watchdog, single push)`);
    return false;
  }
  record.entries = [entry];
  pendingHtlcsForOfflineWallets.set(paymentHashHex, record);
  return true;
}

function scheduleHtlcWatchdog(paymentHashHex, autoFailHeight, capMs) {
  // v0.54.5: the refund timer honors the PER-CLIENT hold choice (Privacy
  // dial → /client/prefs → clientHoldCapMs = min(user wish, LSP ceiling)).
  // Before this, the dial changed the log line but the timer stayed at the
  // global cap. CLTV headroom below still bounds everything.
  const effCapMs = (Number.isFinite(capMs) && capMs > 0) ? capMs : OFFLINE_HOLD_CAP_MS;
  const tip = currentBlockHeight || autoFailHeight - 144;  // assume ~1 day if no tip
  const blocksUntilDeadline = autoFailHeight - tip - CONFIG.lsps2.htlc_safety_blocks - 2;
  // D-1 2c: never hold longer than the configured cap (default 3 min), even if
  // the CLTV budget would allow more. The headroom gate guarantees the
  // CLTV-derived value is far larger, so in practice the cap is what fires.
  const cltvDerivedMs = blocksUntilDeadline * 10 * 60 * 1000;
  const msUntilDeadline = Math.min(effCapMs, Math.max(30_000, cltvDerivedMs));
  // v0.54.1 (b): belt — snapshot the circuit keys NOW so the timer can
  // order the refund even if the held-payment record is gone at fire time.
  const _beltHeld = pendingHtlcsForOfflineWallets.get(paymentHashHex);
  const _beltCircuits = _beltHeld
    ? (_beltHeld.entries || [ { incoming_circuit_key: _beltHeld.incoming_circuit_key } ]).map(e => e.incoming_circuit_key)
    : [];
  const handle = setTimeout(() => {
    if (jitInflight.has(paymentHashHex)) {   // 0.114.0 (F1): the inner is LND's — the probe resolves it; look again in two minutes
      console.warn(`[LSPS2] watchdog: ${paymentHashHex.slice(0,16)}… is parked with its inner in flight — re-arming 2 min`);
      htlcWatchdogs.delete(paymentHashHex);
      scheduleHtlcWatchdog(paymentHashHex, autoFailHeight, 120000);
      return;
    }
    const held = pendingHtlcsForOfflineWallets.get(paymentHashHex);
    if (held && held._delivering) {   // 0.152.2 (R2): the adapter's own part for this payment is under way — its result decides, the timer writes nothing
      if (!held._holdOver) {
        held._holdOver = Date.now();
        console.warn(`[LSPS2] watchdog: the hold of ${paymentHashHex.slice(0,16)}… has run out while the adapter's own part for it is under way (${held._delivering}) — that part decides; nothing new is started for this payment`);
      }
      htlcWatchdogs.delete(paymentHashHex);
      scheduleHtlcWatchdog(paymentHashHex, autoFailHeight, JIT_HOLD_OVER_LOOK_MS);
      return;
    }
    if (!held) {
      // v0.54.1 (b): record gone but resolution never written — the exact
      // orphan class of 2026-08-16 (sender stuck pending until CLTV).
      if (!resolvedHtlcHashes.has(paymentHashHex) && _beltCircuits.length &&
          htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) {
        console.warn(`[LSPS2] watchdog BELT: held record for ${paymentHashHex.slice(0,16)}… is gone with no resolution written — FAILing ${_beltCircuits.length} circuit(s) back to the sender`);
        for (const _ck of _beltCircuits) {
          htlcInterceptor.getCounters()._lastWrite({ incoming_circuit_key: _ck, action: 'FAIL', failure_code: 15 });
        }
        resolvedHtlcHashes.add(paymentHashHex);
        offlineHtlcsFailed += 1;
        try { SM.emit('watchdog_fired', { hash: paymentHashHex, belt: true }); } catch (_) {}
      }
      return;
    }
    console.warn(`[LSPS2] watchdog: HTLC ${paymentHashHex.slice(0,16)}… for offline wallet expired — FAIL`);
    try { SM.emit('watchdog_fired', { hash: paymentHashHex }); } catch (_) {}
    if (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) {
      const _wdList = held.entries || [ { incoming_circuit_key: held.incoming_circuit_key } ];
      for (const _en of _wdList) {
        htlcInterceptor.getCounters()._lastWrite({
          incoming_circuit_key: _en.incoming_circuit_key,
          action: 'FAIL',
          failure_code: 15,  // temporary_channel_failure (7 is EXPIRY_TOO_SOON -- LND rejects it and crashes the interceptor; same fix FAIL_TEMP received)
        });
      }
      console.warn(`[B-18] watchdog FAILed ${_wdList.length} held shard(s) for ${paymentHashHex.slice(0,16)}…`);
    }
    // S26: the wallet was offline for this whole story — journal it so a
    // reopened wallet can say "retracted" instead of waiting out the clock.
    try {
      const _jEntries = held.entries || [];
      let _jMsat = 0;
      for (const _je of _jEntries) {
        _jMsat += Number(_je.outgoing_amount_msat || _je.incoming_amount_msat || 0);
      }
      if (!_jMsat) _jMsat = Number(held.outgoing_amount_msat || held.incoming_amount_msat || 0);
      attemptJournalWrite(paymentHashHex, 'RETRACTED', _jMsat);
    } catch (_) {}
    pendingHtlcsForOfflineWallets.delete(paymentHashHex);
    htlcWatchdogs.delete(paymentHashHex);
    resolvedHtlcHashes.add(paymentHashHex);  /* v0.54.1 (b) */
    offlineHtlcsFailed += 1;
  }, msUntilDeadline);
  htlcWatchdogs.set(paymentHashHex, handle);
  console.log(`[LSPS2] watchdog scheduled for ${paymentHashHex.slice(0,16)}…: fires in ~${Math.round(msUntilDeadline/60000)} min${(Number.isFinite(capMs) && capMs > 0 && capMs !== OFFLINE_HOLD_CAP_MS) ? ' (client hold choice)' : ''}`);
  try { SM.emit('watchdog_scheduled', { hash: paymentHashHex, in_ms: msUntilDeadline }); } catch (_) {}
  return msUntilDeadline;   // 0.88.1: the window actually held — the wake states this number
}

// ── the held payment's own blocks ──
// LND sends a held part back at the part's own block (auto_fail_height). A held payment ends ahead of that block: at
// each turn of the poll the adapter reads LND's height, and a held payment whose own block is within heldEndBlocks()
// of it ends then — through its refund timer, the one place that sends a held payment back to its payer and writes
// the wallet's journal line. This holds for a payment held for a wallet that is away and for a payment parked for a
// channel opening. The blocks kept are the ones the hold decision keeps (LSPS2_OFFLINE_MIN_HEADROOM_BLOCKS), and 3 at
// the least. With no height from LND the look decides nothing and the timer stands. A payment whose own delivery or
// opening is under way keeps that part's own rules.
// The height read is kept (lndTipSeen): the stream code asks it for each answer (lnd-grpc.js, the part's own block).
const HELD_END_FLOOR_BLOCKS = 3;
const HELD_BLOCK_LOOK_MAX_MS = 120000;
let heldBlockLookSince = 0;   // when the look that is under way began (0: none is)
let lndTipSeen = 0;           // LND's height as last read (0: not read)
let lndTipSeenAt = 0;         // ms of that read
function heldEndBlocks() { return Math.max(HELD_END_FLOOR_BLOCKS, OFFLINE_MIN_HEADROOM_BLOCKS); }
async function lndTipRead() {
  try {
    const info = await lndGet('/v1/getinfo');
    const h = parseInt(info && info.block_height, 10) || 0;
    if (h > 0) { if (h > lndTipSeen) lndTipSeen = h; lndTipSeenAt = Date.now(); }   // the height does not go down
    if (htlcInterceptor && typeof htlcInterceptor.setTip === 'function') htlcInterceptor.setTip(lndTipSeen);   // the stream code keeps LND's height as last read
    return h;
  } catch (_) { return 0; }
}
async function heldBlockEnd() {
  if (!pendingHtlcsForOfflineWallets.size) return 0;
  if (heldBlockLookSince && Date.now() - heldBlockLookSince < HELD_BLOCK_LOOK_MAX_MS) return 0;
  heldBlockLookSince = Date.now();
  let n = 0;
  try {
    const tip = await lndTipRead();
    if (!(tip > 0)) return 0;
    for (const [paymentHashHex, held] of [...pendingHtlcsForOfflineWallets]) {
      if (held._delivering || jitInflight.has(paymentHashHex)) continue;
      if (!(held.auto_fail_height > 0) || tip < held.auto_fail_height - heldEndBlocks()) continue;
      console.warn(`[LSPS2] held ${paymentHashHex.slice(0,16)}… — LND's height is ${tip}, ${held.auto_fail_height - tip} block(s) ahead of the payment's own block at LND (${held.auto_fail_height}): the hold ends`);
      cancelHtlcWatchdog(paymentHashHex);
      scheduleHtlcWatchdog(paymentHashHex, held.auto_fail_height, 1);   // the refund timer, at once
      n += 1;
    }
  } finally { heldBlockLookSince = 0; }
  return n;
}   // ── end of the held payment's own blocks

// v0.18: cancel a watchdog (called when the HTLC is settled or otherwise
// resolved before expiry).
function cancelHtlcWatchdog(paymentHashHex) {
  const handle = htlcWatchdogs.get(paymentHashHex);
  if (handle) { clearTimeout(handle); htlcWatchdogs.delete(paymentHashHex); }
}

// D-1 2b: is the wallet currently a connected LND peer? Uses the same
// /v1/peers REST call the critical-peer keepalive relies on (macaroon
// already permits it), so it is authoritative for whether openChannelSync
// can succeed and far fresher than the chain-bridge registry (~30 min lag).
// v0.34.0 (S30): ONE ORACLE — the resume paths now consult the same
// LND peer truth the HOLD decision uses. A 4s-cached /v1/peers snapshot
// serves every liveness check in a tick. The bridge registry (stale after
// iOS app-switch resumes: sockets reopen, no re-announce) survives as log
// flavor only.
let _peersCache = { ts: 0, set: new Set() };
async function peersConnectedSet() {
  const now = Date.now();
  if (now - _peersCache.ts < 4000) return _peersCache.set;
  try {
    const data = await lndGet('/v1/peers');
    _peersCache = { ts: now, set: new Set((data.peers || []).map(p => (p.pub_key || '').toLowerCase())) };
    // (0.72.2's lease stamp moved to leasePresenceTick — this function is only called
    // while HTLCs are pending, so it was never a reliable presence signal.)
  } catch (e) { /* keep last known */ }
  return _peersCache.set;
}
async function isPeerConnected(pubkeyHex) {
  return (await peersConnectedSet()).has((pubkeyHex || '').toLowerCase());
}

// ── v0.20 VARIABLE (S27 design final v2): open-amount JIT ────────────────────
// A zero-amount invoice has no total, so the fixed-mode completeness gate
// (sum >= size + fee) is impossible BY CONSTRUCTION. The judge becomes
// QUIESCENCE: hold every part; when no new part has arrived for
// variable_quiesce_ms, the set is final. The channel is sized from the
// OBSERVED gross (ceiling-capped); fee = max(min_fee, ceil(sum*ppm/1e6)),
// deducted once at flush. The wallet's amountless invoice claims WHATEVER
// total the final hop declares (engine registered the total_msat=0
// sentinel; openChannelAndForward's falsy-total fallback then declares
// sum - fee), so the deduction can never break claim equality. Offline
// hold, B-13 mid-open hold, watchdogs: inherited verbatim.
function handleVariableShard(req, promise, outgoingScidHex, paymentHashHex) {
  const FAIL_TEMP = {
    incoming_circuit_key: req.incoming_circuit_key,
    action: 'FAIL',
    failure_code: 15,
  };
  const outAmtMsat = BigInt(req.outgoing_amount_msat || '0');

  // 0.130.1 (the arrived-amount rule, the variable path, per part): the channel is sized from, and the wallet paid
  // from, the parts' asked amounts — a part on which less arrived is never recorded
  if (htlcArrivedShort(req)) {
    console.error(`[LSPS2] v0.20 SHORT part for scid=${outgoingScidHex}: arrived ${htlcArrivedMsat(req)} msat, asked ${outAmtMsat} msat — failing back, nothing opens`);
    try { SM.emit('hold_refused', { hash: paymentHashHex, why: 'arrived short' }); } catch (_) {}
    return FAIL_TEMP;
  }

  // Straggler after the set was committed: FAIL. If the flush settled, the
  // sender already holds the preimage (payment proven; this part refunds).
  if (promise._var_flushing) {
    console.log(`[LSPS2] v0.20 straggler after flush for scid=${outgoingScidHex} — FAIL`);
    return FAIL_TEMP;
  }

  // Per-part floor (same env the fixed path uses).
  if (outAmtMsat < BigInt(CONFIG.lsps2.min_shard_msat)) {
    console.log(`[LSPS2] v0.20 shard below floor for scid=${outgoingScidHex}: ${outAmtMsat} < ${CONFIG.lsps2.min_shard_msat} — FAIL`);
    return FAIL_TEMP;
  }

  // Per-part CLTV safety (mirror of the fixed path's pre-open check).
  const tip = currentBlockHeight || 0;
  const autoFail = parseInt(req.auto_fail_height, 10) || 0;
  const margin = autoFail - tip;
  if (tip > 0 && autoFail > 0 && margin < CONFIG.lsps2.htlc_safety_blocks) {
    console.log(`[LSPS2] v0.20 CLTV margin too tight for scid=${outgoingScidHex}: margin=${margin}, safety=${CONFIG.lsps2.htlc_safety_blocks} — FAIL`);
    return FAIL_TEMP;
  }

  if (!promise._shards) {
    promise._shards = new Map();
    promise._shard_sum_msat = 0n;
    promise._var_min_expiry = Number.POSITIVE_INFINITY;
    promise._var_min_autofail = Number.POSITIVE_INFINITY;
  }
  const ck = req.incoming_circuit_key || {};
  const ckKey = `${ck.chan_id || '0'}:${ck.htlc_id || '0'}`;
  if (!promise._shards.has(ckKey)) {
    promise._shards.set(ckKey, { incoming_circuit_key: req.incoming_circuit_key, msat: outAmtMsat, in_msat: htlcArrivedMsat(req) });   // 0.130.1: what arrived on this part
    promise._shard_sum_msat += outAmtMsat;
    try { SM.emit('shard_registered', { hash: paymentHashHex, mode: 'variable' }); } catch (_) {}
  }
  const exp = parseInt(req.outgoing_expiry, 10) || 0;
  if (exp > 0 && exp < promise._var_min_expiry) promise._var_min_expiry = exp;
  if (autoFail > 0 && autoFail < promise._var_min_autofail) promise._var_min_autofail = autoFail;

  // B-16 mirror: bind hash -> promise so sibling shards that ride a REAL
  // channel divert into this same aggregate.
  if (paymentHashHex && paymentHashHex !== '(missing)') {
    promise._b16_hash = paymentHashHex;
    if (resolvedHtlcHashes.has(paymentHashHex)) {  /* v0.55.0 A4 */
      console.error(`[LSPS2] A4: shard for TERMINAL hash ${paymentHashHex.slice(0,16)}… — refusing, failing back`);
      return { incoming_circuit_key: req.incoming_circuit_key, action: 'FAIL', failure_code: 15 };
    }
    promiseByPaymentHash.set(paymentHashHex, { promise, scidHex: outgoingScidHex });
  }

  console.log(`[LSPS2] v0.20 variable shard: +${outAmtMsat} -> ${promise._shard_sum_msat} msat (${promise._shards.size} part(s)); quiesce ${CONFIG.lsps2.variable_quiesce_ms}ms re-armed`);

  // QUIESCENCE: every part re-arms the timer; silence flushes.
  if (promise._var_timer) clearTimeout(promise._var_timer);
  promise._var_timer = setTimeout(() => {
    flushVariable(promise, outgoingScidHex, paymentHashHex).catch((e) => {
      // 0.113.1 (F5): a throw inside the flush used to leave `_var_flushing` true (every later flush skipped) and the
      // parts held until LND's auto-fail. Now: every part FAILed back, the aggregate reset, the flag cleared — the
      // payer's wallet retries and a clean flush follows.
      console.error(`[LSPS2] v0.20 flush error for scid=${outgoingScidHex}: ${e.message} — FAILing every part, aggregate reset`);
      try {
        const _w = (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) || null;
        if (_w && promise._shards) for (const [, sh] of promise._shards) { try { _w({ incoming_circuit_key: sh.incoming_circuit_key, action: 'FAIL', failure_code: 15 }); } catch (_) {} }
        if (promise._b16_hash) promiseByPaymentHash.delete(promise._b16_hash);
        try { SM.emit('var_flush_failed', { hash: paymentHashHex, why: 'flush threw: ' + e.message }); } catch (_) {}
      } finally {
        promise._shards = null; promise._shard_sum_msat = 0n; promise._var_flushing = false;
      }
    });
  }, CONFIG.lsps2.variable_quiesce_ms);

  return null;  // HOLD — LND keeps the HTLC pending
}

async function flushVariable(promise, scidHex, paymentHashHex) {
  promise._var_timer = null;
  if (promise._var_flushing) return;
  if (!promise._shards || promise._shards.size === 0 || promise._shard_sum_msat <= 0n) return;
  if (inFlightOpens.has(scidHex)) {
    console.log(`[LSPS2] v0.20 flush: open already in flight for scid=${scidHex} — skip`);
    return;
  }
  promise._var_flushing = true;

  const c = CONFIG.lsps2;
  const sum = promise._shard_sum_msat;
  // 0.69.0: the one opening-fee law. Scarcity = the multiplier SNAPSHOTTED
  // into this promise at buy-time (v0.33.0; a promise without one charges base
  // terms, never above what was quoted); per-wallet = this wallet's escalator,
  // the same one get_info's open_fee_quote showed it.
  const fee = channelOpenFeeMsat(sum, promise.client_pubkey, parseInt(promise.scarcity_mult_pct, 10) || 100);
  const net = sum - fee;

  const writeOne = (r) => {
    if (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) {
      htlcInterceptor.getCounters()._lastWrite(r);
    }
  };

  // 0.130.1 (the arrived-amount rule, the variable path, the whole set): what arrived across the parts must cover
  // what will be paid on (net) plus the open fee — else every part is failed back and nothing opens
  const arrived = shardsArrivedMsat(promise._shards);
  if (net > 0n && setArrivedShort(arrived, net, fee)) {
    console.error(`[LSPS2] v0.20 flush SHORT: ${arrived} msat arrived across ${promise._shards.size} part(s), ${net} msat to pay on + ${fee} msat fee — FAILing all, nothing opens`);
    for (const [, sh] of promise._shards) {
      writeOne({ incoming_circuit_key: sh.incoming_circuit_key, action: 'FAIL', failure_code: 15 });
    }
    try { SM.emit('var_flush_failed', { hash: paymentHashHex, why: 'arrived short' }); } catch (_) {}
    if (promise._b16_hash) promiseByPaymentHash.delete(promise._b16_hash);
    promise._shards = null; promise._shard_sum_msat = 0n; promise._var_flushing = false;
    return;
  }

  if (net <= 0n) {
    console.warn(`[LSPS2] v0.20 flush: gross ${sum} msat <= fee ${fee} — FAILing all ${promise._shards.size} part(s)`);
    for (const [, sh] of promise._shards) {
      writeOne({ incoming_circuit_key: sh.incoming_circuit_key, action: 'FAIL', failure_code: 15 });
    }
    // v0.25.0 (S30): honest SM terminal.
    try { SM.emit('var_flush_failed', { hash: paymentHashHex, why: 'gross <= fee' }); } catch (_) {}
    if (promise._b16_hash) promiseByPaymentHash.delete(promise._b16_hash);
    promise._shards = null; promise._shard_sum_msat = 0n; promise._var_flushing = false;
    return;
  }

  // 0.111.0 (S63, the review's F2): a set whose sum is ABOVE the declared ceiling is refused whole — the channel can
  // only be sized to the ceiling while the forward would carry the full sum, which LND then refuses after the funding
  // is published (a funded-but-failed open, counted by the guard). It used to cap the sizing and forward the full sum.
  const ceiling = BigInt(c.variable_ceiling_msat);
  if (sum > ceiling) {
    console.warn(`[LSPS2] v0.20 flush: gross ${sum} msat > the open-amount ceiling ${ceiling} — FAILing all ${promise._shards.size} part(s), nothing opens`);
    for (const [, sh] of promise._shards) {
      writeOne({ incoming_circuit_key: sh.incoming_circuit_key, action: 'FAIL', failure_code: 15 });
    }
    try { SM.emit('var_flush_failed', { hash: paymentHashHex, why: 'above ceiling' }); } catch (_) {}
    if (promise._b16_hash) promiseByPaymentHash.delete(promise._b16_hash);
    promise._shards = null; promise._shard_sum_msat = 0n; promise._var_flushing = false;
    return;
  }
  // Sizing input ONLY — openChannelAndForward's forward math reads the
  // shard sum (B-15), never this field: observed gross (never above the ceiling now).
  promise.payment_size_msat = sum.toString();
  promise.fee_msat = fee.toString();
  // promise.total_amt_msat: the v188 sentinel (0) stays falsy -> the
  // mpp_record fallback declares exactly sum - fee. Do not touch it.

  // v0.25.0 (S30): VARIABLE DEFERS TO WAKE — fixed-mode parity. The
  // variable path never vetted receiver presence at intercept (the fixed
  // path's D-1 2c does), so an offline receiver fell through to
  // openChannelAndForward's D-1 2b FAIL-fast: no hold, no wake push,
  // "never arrived". Park the WHOLE aggregate in the held-queue instead;
  // the reconnect replay rebuilds the shard set from the entries and
  // opens when the wallet returns. Aggregation state resets here so a
  // post-watchdog fresh attempt starts clean, and a late sibling shard
  // during the hold re-aggregates and JOINS the same record (dedup by
  // circuit key; single watchdog, single push). Size/fee are recomputed
  // at replay from the rebuilt sum, so held-time values never bind.
  let varPeerOnline = true;
  try { varPeerOnline = await isPeerConnected(promise.client_pubkey); }
  catch (e) { console.warn(`[LSPS2] v0.25 flush liveness check errored (${e.message}) — proceeding to open`); }
  if (!varPeerOnline) {
    const holdTip = (await lndGet('/v1/getinfo').catch(() => null))?.block_height || 0;
    const holdAutoFail = (promise._var_min_autofail === Number.POSITIVE_INFINITY) ? 0 : promise._var_min_autofail;
    const holdMargin = holdAutoFail - holdTip;
    const varWish = clientHoldCapMs(promise.client_pubkey);   // 0.152.2: Payment holding "Off" holds nothing here either (a hold of 0 used to reach the timer and was held for this provider's own limit)
    const varCanHold = OFFLINE_HOLD_ENABLED && varWish > 0 && holdTip > 0 && holdAutoFail > 0 && holdMargin >= OFFLINE_MIN_HEADROOM_BLOCKS;
    const varParts = Array.from(promise._shards.values());
    if (!varCanHold) {
      console.warn(`[LSPS2] v0.25 flush: receiver offline and hold unavailable (enabled=${OFFLINE_HOLD_ENABLED}, wallet dial=${Math.round(varWish / 1000)}s, margin=${holdMargin}/${OFFLINE_MIN_HEADROOM_BLOCKS}) — FAILing all ${varParts.length} part(s)`);
      for (const sh of varParts) {
        writeOne({ incoming_circuit_key: sh.incoming_circuit_key, action: 'FAIL', failure_code: 15 });
      }
      // v0.25.0 (S30): honest SM terminal.
      try { SM.emit('var_flush_failed', { hash: paymentHashHex, why: 'receiver offline, hold unavailable' }); } catch (_) {}
      if (promise._b16_hash) promiseByPaymentHash.delete(promise._b16_hash);
      promise._shards = null; promise._shard_sum_msat = 0n; promise._var_flushing = false;
      return;
    }
    const varExpiry = String(promise._var_min_expiry === Number.POSITIVE_INFINITY ? 0 : promise._var_min_expiry);
    console.warn(`[LSPS2] v0.25 flush: receiver offline — HOLDING ${varParts.length} part(s) (cap ${Math.round(OFFLINE_HOLD_CAP_MS/1000)}s, margin=${holdMargin}) payment_hash=${paymentHashHex}`);
    try { SM.emit('hold_created', { hash: paymentHashHex, cap_ms: OFFLINE_HOLD_CAP_MS, via: 'var' }); } catch (_) {}
    let varFirstHold = false;
    for (const sh of varParts) {
      const _isFirst = holdEntryAppend(paymentHashHex, {
        incoming_circuit_key: sh.incoming_circuit_key,
        client_pubkey: promise.client_pubkey,
        outgoing_scid_hex: scidHex,
        outgoing_amount_msat: sh.msat.toString(),
        incoming_amount_msat: ((typeof sh.in_msat === 'bigint') ? sh.in_msat : 0n).toString(),   // 0.130.1: what arrived, not what was asked
        outgoing_expiry: varExpiry,
        auto_fail_height: holdAutoFail,
        htlc_received_at: Date.now(),
        promise_ref: scidHex,
        custom_records: {},
      });
      if (_isFirst) varFirstHold = true;
    }
    offlineHtlcsHeld += varParts.length;
    if (varFirstHold) {
      const _holdMs = scheduleHtlcWatchdog(paymentHashHex, holdAutoFail, clientHoldCapMs(promise.client_pubkey));  /* v0.54.5: per-client */
      sendWakePush(promise.client_pubkey, _holdMs).catch(() => {});   /* 0.88.1: the window actually held */
    }
    promise._shards = null; promise._shard_sum_msat = 0n; promise._var_flushing = false;
    return;
  }

  // Synthetic completing request: a REAL part's circuit key (its return-
  // settle covers that part; the B-11 extras loop covers the rest), the
  // TIGHTEST expiry across parts, the observed gross as the face.
  const first = promise._shards.values().next().value;
  const synthetic = {
    incoming_circuit_key: first.incoming_circuit_key,
    outgoing_amount_msat: sum.toString(),
    incoming_amount_msat: arrived.toString(),   // 0.130.1: what arrived across the parts
    outgoing_expiry: String(promise._var_min_expiry === Number.POSITIVE_INFINITY ? 0 : promise._var_min_expiry),
    auto_fail_height: String(promise._var_min_autofail === Number.POSITIVE_INFINITY ? 0 : promise._var_min_autofail),
    custom_records: {},
  };

  console.log(`[LSPS2] v0.20 QUIESCENCE FLUSH: ${promise._shards.size} part(s), gross=${sum} fee=${fee} net=${net} — opening (sized from ${sum} msat)`);   // 0.113.1 (F5): `sizingMsat` was undeclared since 0.111.0 — strict mode threw here, before every online open-amount open
  inFlightOpens.add(scidHex);
  let resp = null;
  try {
    resp = await openChannelAndForward(synthetic, promise, scidHex, paymentHashHex);
  } finally {
    inFlightOpens.delete(scidHex);
  }

  if (resp === null) {
    // B-13/offline hold path engaged inside: the synthetic circuit key is
    // parked in the held-queue; remaining parts stay on the promise; the
    // reconnect replay flows back through openChannelAndForward and its
    // settle-all covers every part.
    console.log(`[LSPS2] v0.20 flush: hold path engaged — parts parked, replay will complete`);
    return;
  }

  // No interceptor return context in a timer — write the completing
  // response ourselves. SETTLE: extras were settled inside; this settles
  // the synthetic's part. FAIL: fail the rest too, reset for clean retry.
  writeOne(resp);
  if (resp.action === 'FAIL') {
    const ckR = synthetic.incoming_circuit_key || {};
    const reqKey = `${ckR.chan_id || '0'}:${ckR.htlc_id || '0'}`;
    if (promise._shards) {
      for (const [key, sh] of promise._shards) {
        if (key === reqKey) continue;
        writeOne({ incoming_circuit_key: sh.incoming_circuit_key, action: 'FAIL', failure_code: 15 });
      }
    }
    if (promise._b16_hash) promiseByPaymentHash.delete(promise._b16_hash);
    promise._shards = null; promise._shard_sum_msat = 0n; promise._var_flushing = false;
    if (promise._finalVerdict) {  /* v0.55.0 A2 */
      console.error(`[LSPS2] A2: flush FAILed on FINAL verdict ${promise._finalVerdict} — promise LATCHED, no clean-retry`);
    } else {
      console.log(`[LSPS2] v0.20 flush FAILed — promise reset for a clean retry`);
    }
    // v0.25.0 (S30): honest SM terminal.
    try { SM.emit('var_flush_failed', { hash: paymentHashHex, why: 'open failed' }); } catch (_) {}
  }
}

// ── the own-payment end rule (0.163.2, 2026-12-31 — DP 20:37 "Yes, build and push the adapter") ──────────────────────
// On the rails where the adapter holds a payer's payment at LND's interceptor and pays the wallet with a payment OF ITS
// OWN (a first payment that opens a channel; a payment replayed to a wallet that was away), the adapter's own payment
// must END before the payer's payment it is paid from. LND sends a held part back to the payer by itself at the part's
// auto_fail_height, whatever the adapter wants. A wallet that is silent until then and takes the adapter's payment
// afterwards is paid while the payer has its sats back: paid, not collected. So the block at which the adapter's own
// payment ends (on a channel-opening payment: the block limit the payer's payment asks for the wallet; on a replay:
// tip + 80) must lie at least OWN_PAYMENT_MIN_GAP_BLOCKS below the auto_fail_height — the blocks LND has to end its own
// unanswered payment on-chain and learn what became of it while the payer's part is still held. A payment that leaves
// fewer is not paid by the adapter: a channel-opening payment is failed back before anything opens; a replay is left to
// LND's own forward (which holds the payer's part until its own outgoing part is answered). An honest payment leaves
// far more: the wallet's invoice states 80 blocks for this provider's hop (an offer's route: 144), of which LND keeps
// some for itself (19 on LND 0.21 as recalled from its source — not re-read for this release).
// A height that cannot be read decides nothing here: the checks of before stand.
const OWN_PAYMENT_MIN_GAP_BLOCKS = (() => { const n = parseInt(process.env.LSPS2_OWN_PAYMENT_MIN_GAP_BLOCKS || '34', 10); return Number.isFinite(n) && n >= 0 ? n : 34; })();
function ownPaymentEndsTooLate(ownEndHeight, autoFailHeight) {
  const end = parseInt(ownEndHeight, 10) || 0, autoFail = parseInt(autoFailHeight, 10) || 0;
  if (!(end > 0) || !(autoFail > 0)) return false;
  return autoFail - end < OWN_PAYMENT_MIN_GAP_BLOCKS;
}
// ── end of the own-payment end rule

// 0.114.0 (S63, Kimi round 2 F1 — DP "Agreed" 2026-10-26 17:00): when LND still owns the inner payment to the wallet
// (the 30-s bomb fired, or SendToRoute says an attempt is in flight), the payer's HTLC(s) are HELD, not failed. The park
// keeps every circuit of the hash; a probe asks LND what became of the payment (ListPayments — the LNURLP belt's way):
// SUCCEEDED → every inbound SETTLED with the preimage and the success bookkeeping; FAILED → every inbound FAILed and
// the guard told; and three blocks before LND would fail the inbound itself (auto_fail_height) the probe FAILs it —
// the one residue: an inner that settles after that is paid from the operator's balance (MANUAL ATTENTION logged).
// Before: FAIL_TEMP at once, and a late inner success paid the wallet while the payer had been refunded.
// 0.163.2: the six hours of JIT_INFLIGHT_MAX_MS are for a payment whose block limit cannot be read (no tip, or no
// auto_fail_height on the record). With both known the blocks alone decide. Until 0.163.2 the six hours ran always: a
// wallet silent for six hours could take the adapter's payment after the payer's parts had been failed back — paid, not
// collected. The residue named above is met at the start by the own-payment end rule: the adapter sends no payment of
// its own whose end lies under OWN_PAYMENT_MIN_GAP_BLOCKS below the auto_fail_height.
const jitInflight = new Map();   // payment hash → { circuits, promise, scidHex, guardCp, forwardAmountMsat, auto_fail_height, at, kind, held, why }
const JIT_INFLIGHT_HEADROOM_BLOCKS = 3;
const JIT_INFLIGHT_MAX_MS = 6 * 3600 * 1000;   // a record that states no block limit: six hours, then FAIL
let jitListPaymentsBlind = false;
function jitInflightPark(o) {
  const circuits = [];
  const seen = new Set();
  const add = (c) => { if (!c) return; const k = `${c.chan_id || '0'}:${c.htlc_id || '0'}`; if (seen.has(k)) return; seen.add(k); circuits.push(c); };
  if (o.req) add(o.req.incoming_circuit_key);
  if (o.promise && o.promise._shards) for (const sh of o.promise._shards.values()) add(sh.incoming_circuit_key);
  for (const c of (o.circuits || [])) add(c);
  const held = o.held || pendingHtlcsForOfflineWallets.get(o.hash) || null;
  if (held) for (const e of (held.entries || [{ incoming_circuit_key: held.incoming_circuit_key }])) add(e.incoming_circuit_key);
  const rec = { hash: o.hash, circuits, promise: o.promise || null, scidHex: o.scidHex || null, guardCp: o.guardCp || '', held_funding: !!o.held_funding, forwardAmountMsat: String(o.forwardAmountMsat || '0'),
    auto_fail_height: parseInt(o.autoFailHeight, 10) || (held && parseInt(held.auto_fail_height, 10)) || 0, at: Date.now(), kind: o.kind || 'jit', held, why: o.why || '' };
  jitInflight.set(o.hash, rec);
  console.warn(`[LSPS2] 0.114.0: inner payment for ${o.hash.slice(0,16)}… is LND's (${rec.why}) — ${circuits.length} inbound circuit(s) HELD, probing ListPayments (FAIL by block ${rec.auto_fail_height ? rec.auto_fail_height - JIT_INFLIGHT_HEADROOM_BLOCKS : '?'})`);
  try { SM.emit('inflight_parked', { hash: o.hash, circuits: circuits.length, kind: rec.kind }); } catch (_) {}
  return rec;
}
function jitInflightWrite(rec, resp) {
  const w = (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) || null;
  if (!w) return 0;
  let n = 0;
  for (const c of rec.circuits) { try { w(Object.assign({ incoming_circuit_key: c }, resp)); n += 1; } catch (_) {} }
  return n;
}
function jitInflightClear(rec) {
  if (rec.promise) {
    if (rec.promise._b16_hash) promiseByPaymentHash.delete(rec.promise._b16_hash);
    rec.promise._shards = null; rec.promise._shard_sum_msat = 0n; rec.promise._agg_deadline = 0; rec.promise._agg_completed = false; rec.promise._var_flushing = false;
  }
  if (rec.held) { pendingHtlcsForOfflineWallets.delete(rec.hash); cancelHtlcWatchdog(rec.hash); }
  resolvedHtlcHashes.add(rec.hash);
  jitInflight.delete(rec.hash);
}
function jitInflightSettle(rec, preimageHex) {
  if (rec.held_funding) { try { jitHeldPaid(rec.guardCp, 'the wallet claimed (late)'); } catch (_) {} }   // 0.124.0 · 0.124.1: 'paid' on disk BEFORE the SETTLE, as on the other two rails
  const n = jitInflightWrite(rec, { action: 'SETTLE', preimage: Buffer.from(preimageHex, 'hex') });
  console.log(`[LSPS2] 0.114.0: inner payment for ${rec.hash.slice(0,16)}… SUCCEEDED late — ${n} inbound circuit(s) SETTLED with the preimage`);
  trampolineForwardsSucceeded += 1;
  if (rec.promise) {
    try { jitGuard.settle(rec.guardCp); } catch (_) {}
    try { plRecord('open_fee', { msat: Number(rec.promise.fee_msat || 0), moved_msat: Number(rec.forwardAmountMsat), wallet: rec.promise.client_pubkey, hash: rec.hash, scarcity_pct: rec.promise.scarcity_mult_pct || 100 }); } catch (_) {}
    try { leaseTouch(rec.promise.client_pubkey, 'jit:settled'); } catch (_) {}
    if (rec.scidHex) pendingJitBuys.delete(rec.scidHex);
  }
  if (rec.held) { offlineHtlcsSettled += 1; try { SM.emit('trampoline', { hash: rec.hash, ok: true }); } catch (_) {} }
  try { SM.emit('settle', { hash: rec.hash }); } catch (_) {}
  jitInflightClear(rec);
}
function jitInflightFail(rec, reason, tellGuard) {
  const n = jitInflightWrite(rec, { action: 'FAIL', failure_code: 15 });
  console.warn(`[LSPS2] 0.114.0: inner payment for ${rec.hash.slice(0,16)}… ${reason} — ${n} inbound circuit(s) FAILed back to the payer`);
  trampolineForwardsFailed += 1;
  if (rec.held_funding) { try { jitHeldFailed(rec.guardCp, String(reason)); } catch (_) {} }   // 0.124.0: the inner failed or the deadline passed — nothing published, abandon
  if (rec.promise) {
    if (tellGuard) { try { jitGuard.fail(rec.guardCp, String(reason)); } catch (_) {} }
    if (['INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS', 'FINAL_INCORRECT_CLTV_EXPIRY', 'FINAL_INCORRECT_HTLC_AMOUNT'].some((c) => String(reason).includes(c))) rec.promise._finalVerdict = String(reason);
    try { SM.emit('forward_result', { hash: rec.hash, ok: false, code: String(reason) }); } catch (_) {}
  }
  if (rec.held) {
    offlineHtlcsFailed += 1;
    try { attemptJournalWrite(rec.hash, 'RETRACTED', Number(rec.held.outgoing_amount_msat || rec.held.incoming_amount_msat || 0)); } catch (_) {}
    try { SM.emit('trampoline', { hash: rec.hash, ok: false }); } catch (_) {}
  }
  jitInflightClear(rec);
}
// 0.163.5: at every check the block height is read from LND (GET /v1/getinfo) and the adapter's own payment is looked
// up by its hash: LND's payment list is read backwards, page by page, until the hash is found or the start of the list
// is reached (delegate.js lookupPaymentByHash, with no date limit). A list that cannot be read decides nothing. A
// record that states a block limit (auto_fail_height) is ended by the blocks alone — when the height cannot be read at
// a check, the blocks decide nothing at that check; the six hours apply only to a record that states none. One check
// runs at a time; a check that LND has left unanswered for two minutes does not keep the next one from starting, and
// a record that another check has ended in the meantime is left alone.
const JIT_INFLIGHT_CHECK_MAX_MS = 120000;
let jitInflightCheckSince = 0;   // when the check that is under way began (0: none is)
async function jitInflightTick() {
  if (!jitInflight.size) return;
  if (jitInflightCheckSince && Date.now() - jitInflightCheckSince < JIT_INFLIGHT_CHECK_MAX_MS) return;
  jitInflightCheckSince = Date.now();
  try {
    let tip = 0;
    try { const info = await lndGet('/v1/getinfo'); tip = parseInt(info && info.block_height, 10) || 0; } catch (_) { tip = 0; }
    for (const rec of [...jitInflight.values()]) {
      let pay = null;
      if (!jitListPaymentsBlind) {
        let look;
        try { look = await lijDelegate._test.lookupPaymentByHash((_m, p) => lndGet(p), rec.hash, 0); }
        catch (e) { look = { unknown: String((e && e.message) || e) }; }
        if (look && look.found) pay = look.found;
        else if (look && look.unknown && /permission/i.test(look.unknown)) { jitListPaymentsBlind = true; console.warn('[LSPS2] 0.114.0: in-flight truth unavailable — ListPayments is not in this macaroon; parked inbounds FAIL at their block deadline'); }
      }
      if (jitInflight.get(rec.hash) !== rec) continue;   // another check ended this record while LND was being asked
      if (pay && pay.status === 'SUCCEEDED' && /^[0-9a-f]{64}$/i.test(String(pay.payment_preimage || ''))) { jitInflightSettle(rec, String(pay.payment_preimage).toLowerCase()); continue; }
      if (pay && pay.status === 'FAILED') { jitInflightFail(rec, 'FAILED: ' + String(pay.failure_reason || 'FAILED'), true); continue; }
      const outOfBlocks = tip > 0 && rec.auto_fail_height > 0 && tip >= rec.auto_fail_height - JIT_INFLIGHT_HEADROOM_BLOCKS;
      const outOfTime = !(rec.auto_fail_height > 0) && Date.now() - rec.at > JIT_INFLIGHT_MAX_MS;   // 0.163.5: only a record that states no block limit
      if (outOfBlocks || outOfTime) {
        console.error(`[LSPS2] 0.114.0: inner payment for ${rec.hash.slice(0,16)}… still LND's at the inbound's deadline (${outOfBlocks ? 'block ' + tip + ' of ' + rec.auto_fail_height : '6 h'}) — FAILing the inbound; if the inner settles later the wallet is paid from this node's balance: MANUAL ATTENTION hash=${rec.hash}`);
        jitInflightFail(rec, 'deadline: inner still in flight', false);
      }
    }
  } finally { jitInflightCheckSince = 0; }
}
setInterval(() => { jitInflightTick().catch((e) => console.error(`[LSPS2] 0.114.0 probe error: ${e.message}`)); }, 15000).unref();

// 0.113.1 (S63, Kimi round 2 F7/F20): when the completing request fails AFTER aggregation, its sibling shards used to sit
// unresolved until LND's auto-fail (only the A5 reservation path and the success path fanned out). Every post-aggregation
// FAIL_TEMP return in openChannelAndForward now fails the siblings back and resets the aggregate so the payer's wallet
// retries clean. Safe on the variable path too: flushVariable's own FAIL branch finds `_shards` already null.
function jitFailSiblings(promise, req, why) {
  try {
    if (!promise || !promise._shards || !promise._shards.size) return 0;
    const ck = (req && req.incoming_circuit_key) || {};
    const reqKey = `${ck.chan_id || '0'}:${ck.htlc_id || '0'}`;
    const _w = (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) || null;
    let n = 0;
    for (const [k, sh] of promise._shards) {
      if (k === reqKey) continue;
      if (_w) { try { _w({ incoming_circuit_key: sh.incoming_circuit_key, action: 'FAIL', failure_code: 15 }); n += 1; } catch (_) {} }
    }
    if (promise._b16_hash) promiseByPaymentHash.delete(promise._b16_hash);
    promise._shards = null; promise._shard_sum_msat = 0n; promise._agg_deadline = 0; promise._agg_completed = false;
    if (n) console.log(`[LSPS2] 0.113.1: ${n} sibling shard(s) FAILed back with the completing HTLC (${why})`);
    return n;
  } catch (e) { return 0; }
}

// v0.18: the core D.2 path. Opens channel, sends payment over it, settles
// the inbound HTLC with the returned preimage. Returns the
// ForwardHtlcInterceptResponse to write back on the stream.
async function openChannelAndForward(req, promise, scidHex, paymentHashHex) {
  trampolineForwardsAttempted += 1;
  const FAIL_TEMP = {
    incoming_circuit_key: req.incoming_circuit_key,
    action: 'FAIL',
    failure_code: 15,  // B-14: TEMPORARY_CHANNEL_FAILURE — LND rejects 7 and the rejection kills the interceptor stream (journal 18:17:19, 34 s blind)
  };
  // 0.104.0: the JIT guard — JIT is off after three funded-but-failed opens in 24 h, until the operator releases it
  if (jitGuard.halted()) {
    trampolineForwardsFailed += 1;
    console.error(`[JIT-GUARD] JIT is OFF — the open for ${promise.client_pubkey.slice(0,16)}… is refused (release from the Console)`);
    return FAIL_TEMP;
  }
  if (jitGuard.walletBlocked(promise.client_pubkey)) {   // 0.111.0: this wallet's own failed opens block it alone
    trampolineForwardsFailed += 1;
    console.error(`[JIT-GUARD] wallet ${promise.client_pubkey.slice(0,16)}… is BLOCKED from JIT opens — the open is refused (its own failed opens; clears 24 h after the last, or from the Console)`);
    return FAIL_TEMP;
  }
  // 0.163.2 THE OWN-PAYMENT END RULE, BEFORE ANYTHING OPENS: the payment the adapter will send over the new channel ends at
  // the block limit this payment asks for the wallet (req.outgoing_expiry, the route built below).
  if (ownPaymentEndsTooLate(req.outgoing_expiry, req.auto_fail_height)) {
    trampolineForwardsFailed += 1;
    console.error(`[LSPS2] 0.163.2: the payment for scid=${scidHex} asks for a wallet block limit of ${req.outgoing_expiry} while LND sends its held part(s) back at block ${req.auto_fail_height} — under ${OWN_PAYMENT_MIN_GAP_BLOCKS} blocks apart (hash=${String(paymentHashHex).slice(0,16)}…): failing every part back, nothing opens, nothing is paid`);
    try { SM.emit('hold_refused', { hash: paymentHashHex, why: 'own payment would end too late' }); } catch (_) {}
    jitFailSiblings(promise, req, 'own payment would end too late');
    return FAIL_TEMP;
  }
  let _guardCp = '';   // 0.104.0: the channel point the guard remembers, once the funding is published

  // 0.130.1 THE ARRIVED-AMOUNT RULE, THE WHOLE SET, BEFORE ANYTHING OPENS. What will be paid on is (the asked amounts −
  // the open fee); what arrived across the parts (or on the one HTLC) must cover that plus the fee. Short: every part
  // is failed back and no channel is opened.
  {
    const _setSh = !!(promise._shards && promise._shard_sum_msat > 0n);
    const _askedSet = _setSh ? promise._shard_sum_msat : htlcAskedMsat(req);
    const _arrivedSet = _setSh ? shardsArrivedMsat(promise._shards) : htlcArrivedMsat(req);
    const _feeSet = BigInt(promise.fee_msat || 0);
    if (setArrivedShort(_arrivedSet, _askedSet - _feeSet, _feeSet)) {
      trampolineForwardsFailed += 1;
      console.error(`[LSPS2] SHORT set for scid=${scidHex}: ${_arrivedSet} msat arrived, ${_askedSet - _feeSet} msat to pay on + ${_feeSet} msat fee (hash=${String(paymentHashHex).slice(0,16)}…) — failing every part back, nothing opens`);
      try { SM.emit('hold_refused', { hash: paymentHashHex, why: 'arrived short' }); } catch (_) {}
      jitFailSiblings(promise, req, 'arrived short');
      return FAIL_TEMP;
    }
  }

  // D-1 2b: fresh peer-liveness gate. The chain-bridge registry that routed
  // us here can lag ~30 min, so confirm the wallet is a connected LND peer
  // right now. If not, FAIL fast instead of hanging to the openChannelSync
  // timeout (and avoid LND briefly tracking a half-open channel to a ghost).
  try {
    if (!(await isPeerConnected(promise.client_pubkey))) {
      trampolineForwardsFailed += 1;
      console.log(`[LSPS2] peer ${promise.client_pubkey.slice(0,16)}… not a live LND peer at open time — FAIL fast (D-1 2b)`);
      jitFailSiblings(promise, req, 'peer gone at open time');   // 0.113.1 (F7)
      return FAIL_TEMP;
    }
  } catch (e) {
    console.warn(`[LSPS2] peer-liveness check errored (${e.message}) — proceeding with open attempt`);
  }

  // v0.55.0 A5: reservation preflight — never open on a dead promise.
  if (promise.reservation_expires_at && Date.now() > promise.reservation_expires_at) {
    trampolineForwardsFailed += 1;
    console.error(`[LSPS2] A5: promise reservation EXPIRED — failing all shards back, no open (hash=${paymentHashHex.slice(0,16)}…)`);
    resolvedHtlcHashes.add(paymentHashHex);
    try {
      if (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite && promise._shards) {
        const _reqK = `${(req.incoming_circuit_key||{}).chan_id || '0'}:${(req.incoming_circuit_key||{}).htlc_id || '0'}`;
        for (const [k, sh] of promise._shards) { if (k !== _reqK) htlcInterceptor.getCounters()._lastWrite({ incoming_circuit_key: sh.incoming_circuit_key, action: 'FAIL', failure_code: 15 }); }
      }
    } catch (_) {}
    return FAIL_TEMP;
  }
  // v0.55.0 A3: HARD CAP — one channel open per promise, ever. The retry
  // storm of 2026-08-16 opened five real channels for one doomed payment.
  // (Alias-reuse on retryable failures is a noted follow-up; the cap alone
  // kills the burn class.)
  promise._openCount = (promise._openCount || 0) + 1;
  if (promise._openCount > 1) {
    trampolineForwardsFailed += 1;
    console.error(`[LSPS2] A3: open attempt #${promise._openCount} for one promise — REFUSED (cap=1); failing back (hash=${paymentHashHex.slice(0,16)}…)`);
    resolvedHtlcHashes.add(paymentHashHex);
    try { SM.emit('forward_result', { hash: paymentHashHex, ok: false, code: 'a3_cap' }); } catch (_) {}   // 0.62.0: the SM showed HOLDING@1173s after this fail-back
    return FAIL_TEMP;
  }
  if (resolvedHtlcHashes.has(paymentHashHex)) {   // 0.152.2 (R3): an answer has already been written for this hash — nothing opens
    trampolineForwardsFailed += 1;
    console.error(`[LSPS2] 0.152.2: an answer was already written for ${paymentHashHex.slice(0,16)}… — no channel is opened for it`);
    jitFailSiblings(promise, req, 'answered already');
    return FAIL_TEMP;
  }
  const _a3ChansBefore = await jitChannelsToPeer(promise.client_pubkey);   // 0.62.0: baseline for the A3 release check
  // Step 1: open channel.
  const channelSizeSats = computeChannelSizeSats(promise.payment_size_msat);
  // v0.18.6: reserve override via proto field 30 was rolled back (see header).
  // CONFIG.channel.jit_channel_reserve_percent is RETAINED for future REST
  // path implementation but has no effect on this code path — LND uses its
  // default ~1% reserve regardless. Logged for observability.
  const desiredReserveSats = Math.floor(
    channelSizeSats * CONFIG.channel.jit_channel_reserve_percent / 100
  );
  if (CONFIG.channel.jit_channel_reserve_percent !== 0) {
    console.warn(`[LSPS2] JIT_CHANNEL_RESERVE_PERCENT=${CONFIG.channel.jit_channel_reserve_percent}% requested (would be ${desiredReserveSats} sat) but reserve-override is currently inoperative; LND default (~1%) will apply`);
  }
  // v0.32.0 (S30): on-chain reserve floor — fail-fast mirrors D-1 2b.
  if (!(await jitReserveOk(channelSizeSats, 'lsps2:' + promise.client_pubkey.slice(0, 16)))) {
    trampolineForwardsFailed += 1;
    // 0.113.1 (F20): used to write FAIL_TEMP here and return null — which flushVariable read as "hold path engaged" (one
    // part failed, the rest held, the promise wedged). The caller writes the answer: the interceptor for a fixed promise,
    // flushVariable's FAIL branch for an open-amount one (fan-out + reset).
    jitFailSiblings(promise, req, 'on-chain reserve floor');   // 0.113.1 (F7)
    return FAIL_TEMP;
  }
  console.log(`[LSPS2] opening ${channelSizeSats}-sat channel to ${promise.client_pubkey.slice(0,16)}…`);
  const _dtOpenT0 = Date.now();  /* v0.40.0 */
  let channelPoint;
  let _held = false;   // 0.124.0: the funding is held back until the wallet has claimed
  try {
    leaseRememberWalletPeer(promise.client_pubkey);   // 0.72.3
    // 0.124.0 (wallet trusts LSP): ONE open for both rails — held when the wallet carries the bit, else today's
    // OpenChannelSync (private, zero-conf, scid alias, the Terminus commitment type, the reserve, the fee policy)
    const opened = await openJitChannel({ client: promise.client_pubkey, sizeSats: channelSizeSats, tag: 'LSPS2' });
    channelPoint = opened.channelPoint; _held = opened.held;
    jitRecordOpen(promise.client_pubkey);   // v0.32.0: per-wallet open counter (success only)
    if (_held) jitFunding.noteLadder(opened.cp, jitRecordOpen.lastStamp);   // 0.124.2: a held open that ends refused takes this stamp off again
    _guardCp = opened.cp; jitGuard.recordOpen(_guardCp, promise.client_pubkey, channelSizeSats, 'lsps2', _held);   // 0.104.0: the funding is public from here · 0.124.0: or held
  } catch (e) {
    // B-13: mid-open peer-disconnect -> HOLD + retry-open-on-reconnect.
    // The wallet passed the D-1 2b liveness gate but dropped mid-negotiation
    // (specimen 2026-07-06 22:17:58). LND aborts the pending zero-conf
    // channel on disconnect, so a fresh open on return is clean. Park the
    // triggering HTLC in the SAME held-queue the offline-at-intercept path
    // uses; the reconnect poll replays it through this very function.
    // B-11 shards stay parked on the promise; settle-all covers them.
    // Gates mirror D-1 2c: hold enabled, live tip, CLTV headroom.
    // ── F6 (v0.39.0, S31): hold-class revival ─────────────────────────────
    // Bust the 4s peer cache on ANY open failure: it answered "online" for
    // an entire retry storm (05:26 e5d62742) while LND said otherwise, so
    // the next shard must see LND truth and take the D-1 2c hold+push path.
    try { _peersCache = { ts: 0, set: new Set() }; } catch (_) {}
    // LND's actual phrasing is "peer <pubkey> is not online" -- the old
    // literal "peer is not online" NEVER matched (convicted across both
    // 2026-07-31 incidents), so B-13 mid-open holds were dead for this
    // class. "received funding error" is the backgrounded wallet's
    // acceptance gate refusing the open -- exactly the case hold+wake
    // exists for; the reconnect-poll replay retries the open once the
    // user returns and the gate is up.
    // v0.39.1 (S31): error-agnostic. "4 DEADLINE_EXCEEDED after 25s"
    // (half-open tunnel, frozen wallet mid-accept) matched nothing --
    // third silent class in one day. Every open failure in a JIT LSP is
    // the hold+wake case; the gates below bound it exactly as before.
    const disconnectClass = true; /* v0.39.1: every open failure holds when gates allow */
    if (disconnectClass && OFFLINE_HOLD_ENABLED) {
      const autoFail = parseInt(req.auto_fail_height, 10) || 0;
      const tip = (await lndGet('/v1/getinfo').catch(() => null))?.block_height || 0;
      const margin = autoFail - tip;
      if (tip > 0 && autoFail > 0 && margin >= OFFLINE_MIN_HEADROOM_BLOCKS) {
        console.warn(`[B-13] disconnect mid-open for scid=${scidHex} (${e.message}) — HOLDING (cap ${Math.round(OFFLINE_HOLD_CAP_MS/1000)}s, margin=${margin}) payment_hash=${paymentHashHex}`);
        try { SM.emit('hold_created', { hash: paymentHashHex, cap_ms: OFFLINE_HOLD_CAP_MS, via: 'b13' }); } catch (_) {}
        // 0.62.0 (S42 field specimen c5539c2f): A3 had counted this aborted
        // attempt, so the replay this hold exists for was REFUSED as
        // "attempt #2" and the payment failed back. A3 stops REAL channels
        // being opened twice for one promise; an attempt LND aborted before
        // funding created nothing and must not consume the cap. Verified
        // against LND: no new channel to this wallet, nothing pending.
        try {
          const _after = await jitChannelsToPeer(promise.client_pubkey);
          const _pend = await jitPendingOpensToPeer(promise.client_pubkey);
          if (_after <= _a3ChansBefore && _pend === 0) {
            promise._openCount = Math.max(0, (promise._openCount || 1) - 1);
            console.warn(`[A3] attempt released for ${paymentHashHex.slice(0,16)}… — LND created no channel (${_after} open, ${_pend} pending to this wallet); the replay may open once`);
          } else {
            console.warn(`[A3] attempt KEPT for ${paymentHashHex.slice(0,16)}… — a channel exists or is pending to this wallet (${_after} open, ${_pend} pending); cap holds`);
          }
        } catch (_) {}
        const _b18b13First = holdEntryAppend(paymentHashHex, {
          incoming_circuit_key: req.incoming_circuit_key,
          client_pubkey: promise.client_pubkey,
          outgoing_scid_hex: scidHex,
          outgoing_amount_msat: req.outgoing_amount_msat,
          incoming_amount_msat: req.incoming_amount_msat,
          outgoing_expiry: req.outgoing_expiry,
          auto_fail_height: autoFail,
          htlc_received_at: Date.now(),
          promise_ref: scidHex,
          custom_records: req.custom_records || {},
        });
        offlineHtlcsHeld += 1;
        if (_b18b13First) {
          const _holdMs = scheduleHtlcWatchdog(paymentHashHex, autoFail, clientHoldCapMs(promise.client_pubkey) || JIT_NO_HOLD_OPEN_MS);  /* v0.54.5: per-client · 0.152.2: a wallet set to Off is parked for one more try at its opening, not for this provider's own limit */
          sendWakePush(promise.client_pubkey, _holdMs).catch(() => {});   /* 0.88.1: the window actually held */
        }
        return null;  // HOLD — reconnect-poll replays through openChannelAndForward
      }
      console.warn(`[B-13] disconnect mid-open but hold gates failed (tip=${tip}, autoFail=${autoFail}, margin=${margin}) — FAIL`);
    }
    trampolineForwardsFailed += 1;
    console.error(`[LSPS2] openChannelSync failed for scid=${scidHex} after ${Date.now() - _dtOpenT0}ms: ${e.message}`);
    if (/DEADLINE/i.test(e.message || '')) {
      console.warn(`[DECIDE] ${paymentHashHex.slice(0,16)} open DEADLINE - the gRPC call gave up but LND's funding negotiation CONTINUES; this open may COMPLETE in background when the wallet returns (the 2x 204k orphan class). Reconcile channels for ${promise.client_pubkey.slice(0,16)}... before the next open.`);
    }
    // F1 (v0.37.0): deregister the triggering shard so a sender retry
    // generation cannot double the aggregate sum (the 2026-07-31 wedge).
    try {
      const _f1ck = (req && req.incoming_circuit_key) || {};
      const _f1key = `${_f1ck.chan_id || '0'}:${_f1ck.htlc_id || '0'}`;
      if (promise && promise._shards && promise._shards.has(_f1key)) {
        const _f1sh = promise._shards.get(_f1key);
        promise._shards.delete(_f1key);
        try { promise._shard_sum_msat -= BigInt((_f1sh && _f1sh.msat) || 0); } catch (_) {}
        promise._agg_completed = false;
        console.warn(`[LSPS2] F1 deregistered failed shard ${_f1key}: sum now ${promise._shard_sum_msat} msat (${promise._shards.size} shard(s))`);
      }
    } catch (_) {}
    return FAIL_TEMP;
  }
  console.log(`[LSPS2] channel opened — funding txid index=${channelPoint.output_index} (${Date.now() - _dtOpenT0}ms)`);  /* v0.40.0 */
  try { SM.emit('open_result', { hash: paymentHashHex, ok: true }); } catch (_) {}

  // Step 2: find the SCID of the new channel via ListChannels. Zero-conf
  // channels have a placeholder real SCID but a usable alias_scids list.
  let newChannelScid;
  try {
    newChannelScid = await findChannelScid(promise.client_pubkey, channelPoint);
  } catch (e) {
    trampolineForwardsFailed += 1;
    console.error(`[LSPS2] findChannelScid failed: ${e.message}`);
    jitGuard.fail(_guardCp, 'no scid: ' + e.message);   // 0.104.0
    if (_held) jitHeldFailed(_guardCp, 'no scid: ' + e.message);   // 0.124.0: nothing published — abandon
    jitFailSiblings(promise, req, 'no scid');   // 0.113.1 (F7)
    return FAIL_TEMP;
  }
  if (!newChannelScid) {
    trampolineForwardsFailed += 1;
    console.error(`[LSPS2] new channel has no usable SCID yet — FAIL`);
    jitGuard.fail(_guardCp, 'no usable scid');   // 0.104.0
    if (_held) jitHeldFailed(_guardCp, 'no usable scid');   // 0.124.0
    jitFailSiblings(promise, req, 'no usable scid');   // 0.113.1 (F7)
    return FAIL_TEMP;
  }

  // Step 3: build route + sendToRouteV2 with the inbound payment_hash.
  // B-15: aggregate-aware forward — when B-11 shards completed the gross,
  // forward Σ − fee (== size, the net the recipient expects), never the
  // triggering shard alone.
  const _inGross = (promise._shards && promise._shard_sum_msat > 0n)
    ? promise._shard_sum_msat
    : BigInt(req.outgoing_amount_msat);
  const forwardAmountMsat = (_inGross - BigInt(promise.fee_msat)).toString();
  {   // 0.130.1: the arrived-amount rule once more, on the amount now fixed (a part may have joined while the open ran)
    const _arrivedNow = (promise._shards && promise._shard_sum_msat > 0n) ? shardsArrivedMsat(promise._shards) : htlcArrivedMsat(req);
    if (setArrivedShort(_arrivedNow, forwardAmountMsat, promise.fee_msat || 0)) {
      trampolineForwardsFailed += 1;
      console.error(`[LSPS2] SHORT at the forward for scid=${scidHex}: ${_arrivedNow} msat arrived, ${forwardAmountMsat} msat to pay on + ${promise.fee_msat} msat fee — nothing is paid on`);
      jitGuard.fail(_guardCp, 'arrived short');
      if (_held) jitHeldFailed(_guardCp, 'arrived short');
      jitFailSiblings(promise, req, 'arrived short');
      return FAIL_TEMP;
    }
  }
  // Option B: payment_secret is registered out-of-band by the wallet (POST
  // /lsps2/register_secret) right after it builds the invoice, BEFORE it is
  // shown to the payer. It is NOT in the intercepted HTLC: it lives in the
  // wallet's final-hop onion layer, encrypted for the wallet, which this
  // (penultimate) node cannot decrypt. Stored on the promise as a 32-byte
  // Buffer plus total_amt_msat (the NET the wallet expects == forwardAmountMsat).
  const paymentSecretBuf = promise.payment_secret || null;
  const totalAmtMsat = promise.total_amt_msat ? String(promise.total_amt_msat) : forwardAmountMsat;
  if (!paymentSecretBuf) {
    trampolineForwardsFailed += 1;
    console.error(`[LSPS2] no MPP payment_secret in incoming HTLC for scid=${scidHex} — FAIL`);
    jitGuard.fail(_guardCp, 'no payment secret');   // 0.104.0
    if (_held) jitHeldFailed(_guardCp, 'no payment secret');   // 0.124.0
    jitFailSiblings(promise, req, 'no payment secret');   // 0.113.1 (F7)
    return FAIL_TEMP;
  }

  const route = {
    total_time_lock: parseInt(req.outgoing_expiry, 10),
    total_fees_msat: '0',
    total_amt_msat: forwardAmountMsat,
    hops: [{
      chan_id: newChannelScid,
      amt_to_forward_msat: forwardAmountMsat,
      fee_msat: '0',
      expiry: parseInt(req.outgoing_expiry, 10),
      pub_key: promise.client_pubkey,
      tlv_payload: true,
      mpp_record: {
        payment_addr: paymentSecretBuf,
        total_amt_msat: totalAmtMsat,
      },
    }],
  };

  if (resolvedHtlcHashes.has(paymentHashHex)) {   // 0.152.2 (R3): answered while the channel was being opened — the adapter does not pay, and nothing is published
    trampolineForwardsFailed += 1;
    console.error(`[LSPS2] 0.152.2: ${paymentHashHex.slice(0,16)}… was answered while its channel was being opened — the adapter's own payment is NOT sent; the channel is given up`);
    jitGuard.fail(_guardCp, 'answered during the opening');
    if (_held) jitHeldFailed(_guardCp, 'answered during the opening');
    jitFailSiblings(promise, req, 'answered during the opening');
    return FAIL_TEMP;
  }
  console.log(`[LSPS2] sendToRouteV2: forwarding ${forwardAmountMsat}msat to ${promise.client_pubkey.slice(0,16)}… via scid=${newChannelScid}`);
  let htlcAttempt;
  try {
    const paymentHash = Buffer.from(paymentHashHex, 'hex');
    htlcAttempt = await sendToRouteV2Hard(routerClient, paymentHash, route, CONFIG.lsps2.sendtoroute_timeout_ms, 'jit-or-trampoline');  /* F3 v0.37.0 */
  } catch (e) {
    if (/DEADLINE_EXCEEDED|hard.?timeout|in flight/i.test(String(e && e.message || ''))) {   // 0.114.0 (F1): LND still owns it — HOLD every circuit and probe
      jitInflightPark({ hash: paymentHashHex, req, promise, scidHex, guardCp: _guardCp, held_funding: _held, forwardAmountMsat, autoFailHeight: req.auto_fail_height, why: 'rejected as in flight: ' + (e && e.message || '?') });
      return null;
    }
    trampolineForwardsFailed += 1;
    console.error(`[LSPS2] sendToRouteV2 rejected for scid=${scidHex}: ${e.message}`);
    try { SM.emit('forward_result', { hash: paymentHashHex, ok: false, code: 'reject:' + ((e && e.message) || '?') }); } catch (_) {}  /* F3 v0.37.0 */
    jitGuard.fail(_guardCp, 'reject: ' + (e && e.message || '?'));   // 0.104.0
    if (_held) jitHeldFailed(_guardCp, 'reject: ' + (e && e.message || '?'));   // 0.124.0
    jitFailSiblings(promise, req, 'send rejected');   // 0.113.1 (F7)
    return FAIL_TEMP;
  }

  if (htlcAttempt.status === 'HARD_TIMEOUT') {   // 0.114.0 (F1): the 30-s bomb — LND still owns the inner; HOLD every circuit and probe, never FAIL_TEMP
    jitInflightPark({ hash: paymentHashHex, req, promise, scidHex, guardCp: _guardCp, held_funding: _held, forwardAmountMsat, autoFailHeight: req.auto_fail_height, why: 'hard timeout' });
    return null;
  }
  if (htlcAttempt.status !== 'SUCCEEDED' || !htlcAttempt.preimage || htlcAttempt.preimage.length === 0) {
    trampolineForwardsFailed += 1;
    const failCode = htlcAttempt.failure && htlcAttempt.failure.code;
    console.error(`[LSPS2] sendToRouteV2 did not succeed: status=${htlcAttempt.status} failure_code=${failCode}`);
    if (htlcAttempt.status !== 'HARD_TIMEOUT') jitGuard.fail(_guardCp, String(failCode || htlcAttempt.status || 'failed'));   // 0.104.0: a hard timeout is LND's to finish, not a verdict
    if (_held && htlcAttempt.status !== 'HARD_TIMEOUT') jitHeldFailed(_guardCp, String(failCode || htlcAttempt.status || 'failed'));   // 0.124.0: the wallet refused — nothing published, abandon
    /* v0.55.0 A2: a FINAL-NODE verdict means the recipient's wallet itself
       refused this payment's details — no retry can ever succeed. Latch. */
    try {
      if (['INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS','FINAL_INCORRECT_CLTV_EXPIRY','FINAL_INCORRECT_HTLC_AMOUNT'].includes(String(failCode))) {
        promise._finalVerdict = String(failCode);
        resolvedHtlcHashes.add(paymentHashHex);
        console.error(`[LSPS2] A2: FINAL-NODE VERDICT ${failCode} — promise latched; clean-retry refused, further shards for this hash will be failed back`);
      }
    } catch (_) {}
    try { SM.emit('forward_result', { hash: paymentHashHex, ok: false, code: failCode }); } catch (_) {}
    jitFailSiblings(promise, req, 'send did not succeed: ' + String(failCode || htlcAttempt.status));   // 0.113.1 (F7)
    return FAIL_TEMP;
  }

  trampolineForwardsSucceeded += 1;
  console.log(`[LSPS2] sendToRouteV2 succeeded — preimage received, SETTLING inbound`);
  jitGuard.settle(_guardCp);   // 0.104.0: the open earned its fee
  if (_held) jitHeldPaid(_guardCp, 'the wallet claimed (LSPS2)');   // 0.124.0: 'paid' on disk before the SETTLE below; the publish follows at once
  plRecord('open_fee', { msat: Number(promise.fee_msat || 0), moved_msat: Number(forwardAmountMsat), wallet: promise.client_pubkey, hash: paymentHashHex, scarcity_pct: promise.scarcity_mult_pct || 100 });   // 0.72.0 PL ledger · 0.76.0: moved_msat = what was forwarded
  leaseTouch(promise.client_pubkey, 'jit:settled');   // 0.73.0
  // B-16: payment settled — release the hash→promise binding.
  if (promise && promise._b16_hash) promiseByPaymentHash.delete(promise._b16_hash);
  try { SM.emit('settle', { hash: paymentHashHex }); } catch (_) {}
  // B-11: settle every EXTRA registered shard with the same preimage (shards
  // share the payment_hash) via the deferred write; the request's own circuit
  // key settles through the original return below. Single-HTLC flows have no
  // shard set -- unchanged.
  if (promise._shards && promise._shards.size) {
    const ckR = req.incoming_circuit_key || {};
    const reqKey = `${ckR.chan_id || '0'}:${ckR.htlc_id || '0'}`;
    let extra = 0;
    if (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) {
      for (const [key, sh] of promise._shards) {
        if (key === reqKey) continue;
        htlcInterceptor.getCounters()._lastWrite({
          incoming_circuit_key: sh.incoming_circuit_key,
          action: 'SETTLE',
          preimage: htlcAttempt.preimage,
        });
        extra += 1;
      }
    }
    console.log(`[LSPS2] B-11 settled ${extra} extra shard(s) + the completing HTLC`);
    promise._shards = null; promise._shard_sum_msat = 0n; promise._agg_deadline = 0; promise._agg_completed = false; /* F2 v0.37.0 */
  }

  // Promise consumed.
  pendingJitBuys.delete(scidHex);

  return {
    incoming_circuit_key: req.incoming_circuit_key,
    action: 'SETTLE',
    preimage: htlcAttempt.preimage,
  };
}

// ── 0.152.1 (S76 Thu 2026-12-10 — the operator's test that day on his second node: a payment on a wallet's offer opened
// a 30,800-sat channel, the adapter's own payment over it left in the same second, and LND refused it. The journal:
// "sendToRouteV2 did not succeed: status=FAILED failure_code=15"; LND's own line of that moment: "[ERR] HSWC: Link
// 16000000:0:22 is not available to forward". The channel was abandoned, nothing was published; the payer's four
// further tries met the one-open-for-one-promise rule. His words: "Yes, repair the two defects A & B. Go ahead and get
// it fully done."): THE NEW CHANNEL MUST BE ABLE TO CARRY A PAYMENT BEFORE THE ADAPTER PAYS OVER IT.
// findChannelScid answered as soon as LND listed the channel with its number. LND lists a zero-conf channel before the
// wallet's "channel ready" has arrived, and until then the channel's link carries no payment: LND answers its own
// payment TEMPORARY_CHANNEL_FAILURE (15; htlcswitch/switch.go, getLocalLink). The field `active` of the same list IS
// that test (rpcserver.go: the wallet is a connected peer and link.EligibleToForward()).
// Now: a channel that is listed with its number and NOT active is read again every JIT_ACTIVE_STEP_MS until LND lists
// it active, for LSPS2_ACTIVE_WAIT_MS at the most (10 s; 0: no wait — the adapter as it was before 0.152.1). Limits:
//   1. THE ANSWER IS THE ANSWER OF BEFORE — the number findChannelScid found, in every case: active, the wait run out,
//      the channel gone from the list, a list that cannot be read. The payment that follows is LND's to take or to
//      refuse, as before; nothing is decided here.
//   2. ONLY "LISTED AND NOT ACTIVE" WAITS. A channel that is active at the first look is not read a second time.
//   3. Nothing is opened, paid, failed or written here; the one thing read is LND's channel list.
const JIT_ACTIVE_STEP_MS = 100;
function jitActiveWaitMs() {
  const v = Number(CONFIG.lsps2 && CONFIG.lsps2.active_wait_ms);
  return (Number.isFinite(v) && v >= 0) ? Math.min(v, 30000) : 10000;
}
async function jitActiveFirst(fundingOutpoint, ch, queryChannels, scid) {
  if (ch && ch.active === true) return scid;
  const waitMs = jitActiveWaitMs();
  if (!(waitMs > 0)) return scid;
  const short = String(fundingOutpoint).slice(0, 12) + '…' + String(fundingOutpoint).slice(-2);
  const t0 = Date.now(); let looks = 0;
  while (Date.now() - t0 < waitMs) {
    await new Promise((r) => setTimeout(r, JIT_ACTIVE_STEP_MS));
    looks++;
    let now;
    try { now = (await queryChannels()).find((c) => c && c.channel_point === fundingOutpoint); }
    catch (e) { continue; }   // a list that could not be read is read again at the next step
    if (!now) { console.warn(`[LSPS2] the new channel ${short} is no longer in LND's list after ${Date.now() - t0} ms — nothing more is waited for`); return scid; }
    if (now.active === true) { console.log(`[LSPS2] the new channel ${short} is active after ${Date.now() - t0} ms (${looks} look(s)) — the payment over it goes now`); return scid; }
  }
  console.warn(`[LSPS2] the new channel ${short} is still not active after ${waitMs} ms (${looks} look(s)) — the payment over it goes all the same; LND refuses it while the channel cannot carry one`);
  return scid;
}
// ── end of the wait for an active channel

// v0.18: locate the SCID of a newly-opened channel by funding outpoint.
// For zero-conf channels, prefer alias_scids[0] over the placeholder
// confirmed_scid. Uses /v1/listchannels REST endpoint.
async function findChannelScid(peerPubkeyHex, channelPoint) {
  // The channel point's funding txid is in funding_txid_bytes (32-byte
  // buffer). For comparison with REST's hex-string-flipped txid format,
  // we need to reverse the bytes (LND wire format vs RPC display format).
  const txidBytes = channelPoint.funding_txid_bytes;
  if (!txidBytes || txidBytes.length !== 32) {
    throw new Error('channelPoint missing funding_txid_bytes');
  }
  // Reverse for display format (matches /v1/channels response).
  const txidHex = Buffer.from(txidBytes).reverse().toString('hex');
  const fundingOutpoint = `${txidHex}:${channelPoint.output_index}`;

  // 0.95.0: the channel list comes through the one REST builder (LND_ENDPOINT), never a host of its own.

  // F4b: a freshly-opened zero-conf channel may not have its alias_scids
  // populated in /v1/channels for a few hundred ms after openChannelSync returns
  // (caused "new channel has no usable SCID yet -- FAIL"). Retry the lookup until
  // a usable SCID appears or the budget is spent (~3s default, well within the
  // HTLC CLTV safety margin already checked before the open).
  // B-6: the replay path races the wallet's just-completed re-establishment;
  // 3s loses that race (M3b: open succeeded, alias never seen, clean FAIL,
  // orphan channel). 60 x 500ms = up to 30s of patience, still far inside
  // the 3-minute hold watchdog that bounds total exposure.
  const scidAttempts = (CONFIG.lsps2 && CONFIG.lsps2.scid_lookup_attempts) || 60;
  const scidDelayMs  = (CONFIG.lsps2 && CONFIG.lsps2.scid_lookup_delay_ms) || 500;

  // 0.95.0: any answer but HTTP 200 is an error (lndGetOk), as before.
  const queryChannels = async () => (await lndGetOk('/v1/channels')).channels || [];

  for (let attempt = 0; attempt < scidAttempts; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, scidDelayMs));
    const channels = await queryChannels();
    for (const ch of channels) {
      if (ch.channel_point === fundingOutpoint) {
        // For zero-conf channels, prefer alias_scids[0] (the alias LND assigned).
        if (Array.isArray(ch.alias_scids) && ch.alias_scids.length > 0) {
          if (attempt > 0) console.log(`[LSPS2] findChannelScid: alias ready after ${attempt} retr${attempt === 1 ? 'y' : 'ies'} (~${attempt * scidDelayMs}ms)`);
          return jitActiveFirst(fundingOutpoint, ch, queryChannels, String(ch.alias_scids[0]));   // 0.152.1: the same number, once the channel can carry a payment
        }
        if (ch.chan_id && ch.chan_id !== '0') return jitActiveFirst(fundingOutpoint, ch, queryChannels, String(ch.chan_id));   // 0.152.1
        // matched the channel but no usable SCID yet -- fall through and retry
      }
    }
  }
  console.warn(`[LSPS2] findChannelScid: no usable SCID for ${fundingOutpoint} after ${scidAttempts} attempts (~${scidAttempts * scidDelayMs}ms)`);
  return null;
}

// F4: refresh the realChannelScids cache from LND ListChannels. Collects every
// channel's chan_id, all alias_scids, and peer_scid_alias as decimal strings.
// Reads the channel list the same way findChannelScid does (lndGetOk: LND_ENDPOINT,
// any answer but HTTP 200 an error — 0.95.0). On success, atomically swaps in the
// new Set. On failure, keeps the last good Set (never resets to null after a
// successful load), so a transient LND blip — or an LND error reply — cannot flip
// the handler into wrongly FAILing legitimate forwards.
async function refreshRealChannelScids() {
  try {
    const channels = (await lndGetOk('/v1/channels')).channels || [];
    const next = new Set();
    const points = new Map();
    for (const ch of channels) {
      const cp = String(ch.channel_point || '');
      if (ch.chan_id && ch.chan_id !== '0') { next.add(String(ch.chan_id)); points.set(String(ch.chan_id), cp); }
      if (Array.isArray(ch.alias_scids)) {
        for (const a of ch.alias_scids) if (a && a !== '0') { next.add(String(a)); points.set(String(a), cp); }
      }
      if (ch.peer_scid_alias && ch.peer_scid_alias !== '0') { next.add(String(ch.peer_scid_alias)); points.set(String(ch.peer_scid_alias), cp); }
    }
    realChannelScids = next;
    realChannelPointByScid = points;
  } catch (e) {
    console.warn(`[LSPS2] F4: refreshRealChannelScids failed: ${e.message} (keeping ${realChannelScids === null ? 'null/cold' : realChannelScids.size + ' cached'})`);
  }
}

// v0.18: process held HTLCs for a wallet that just came online. Iterates
// pendingHtlcsForOfflineWallets, runs the standard openChannel+forward
// flow for each match.
async function processPendingHtlcsForPubkey(pubkeyHex, opts) {
  // 0.147.0: the look at once (jitLookAtOnce) names ONE parked payment and asks for the shorter window; the poll
  // passes nothing and runs exactly as before.
  const _only = (opts && opts.only) ? String(opts.only).toLowerCase() : null;
  const _atOnce = !!(opts && opts.at_once);
  // D-1 2c replay gate: registry "online" (HTTP re-register) can precede the
  // wallet's Lightning P2P link to LND coming back. Replaying before the peer
  // is live drives openChannelAndForward into a ghost-peer FAIL (EXPIRY_TOO_SOON
  // stream crash). Hold until the peer is authoritatively connected; the 5s
  // poll retries next tick. Ample CLTV margin (~94 blocks) covers the wait.
  if (!(await isPeerConnected(pubkeyHex))) {
    // v0.34.0: speak only for the interesting shape (registry says online,
    // peer dead) — the every-5s genuinely-offline poll stays silent.
    if (isWalletOnline(pubkeyHex)) console.log(`[LSPS2] held HTLC for ${pubkeyHex.slice(0,16)}… — registered but peer not live yet, waiting`);
    return;
  }
  // v0.54.1 (d): a connected socket is NOT an awake wallet. A backgrounded
  // phone keeps the WebSocket open for a minute or two while the wallet
  // inside is frozen and cannot co-sign a channel open (2026-08-16). Only
  // proceed when the wallet has made a pubkey-bearing HTTP request within
  // the activity window; the wake push is already out and foregrounding
  // produces that request (pending poll / prefs / register_secret).
  if (_atOnce && !walletRecentlyActive(pubkeyHex, jitLookAtOnceWindowMs())) {
    console.log(`[LSPS2] look at once: wallet ${pubkeyHex.slice(0,16)}… not heard within ${Math.round(jitLookAtOnceWindowMs()/1000)}s — the payment stays parked for the poll`);
    return;
  }
  if (!walletRecentlyActive(pubkeyHex)) {
    if (isWalletOnline(pubkeyHex)) console.log(`[LSPS2] held HTLC for ${pubkeyHex.slice(0,16)}… — socket alive but no wallet activity in ${Math.round(ACTIVE_WINDOW_MS/1000)}s (last: ${(walletLastActiveMs.get(pubkeyHex)? Math.round((Date.now()-walletLastActiveMs.get(pubkeyHex))/1000)+'s ago':'never')}) — waiting for the wallet to prove it is awake`);
    return;
  }
  try { SM.emit('replay_started', { pubkey: pubkeyHex }); } catch (_) {}
  for (const [paymentHashHex, held] of pendingHtlcsForOfflineWallets) {
    if (held.client_pubkey.toLowerCase() !== pubkeyHex.toLowerCase()) continue;
    if (_only && String(paymentHashHex).toLowerCase() !== _only) continue;   // 0.147.0: the look at once touches the payment just parked and no other
    if (_atOnce && held.kind === 'forward') continue;                        // 0.147.0: … and only a JIT payment; a payment parked for a channel coming back keeps the poll's rhythm
    if (held._delivering) continue;                                          // 0.152.2 (R1): the adapter's own part for this payment is under way, begun by an earlier turn — this turn leaves the record alone (no second delivery, no other answer)
    if (held._holdOver) continue;                                            // 0.152.2 (R2): the hold's time is over — nothing new is started; the timer's next look fails it back
    // B-1v2: forward-kind holds (existing channel, peer was offline) replay
    // by simply RESUMEing -- LND forwards over the now-live channel. Requires
    // the CHANNEL active, not just the peer; if not yet, skip this tick
    // (5s poll retries; the watchdog still bounds the wait).
    if (held.kind === 'forward') {
      // B-10: if the invoice secret is registered, settle via TRAMPOLINE --
      // the adapter pays the recipient directly with the same payment_hash
      // and settles the inbound with the preimage (write queues if the
      // sender is offline). No secret -> legacy grace+RESUME below.
      const invSec0 = invoiceSecretsByHash.get(paymentHashHex);
      // 0.117.0 (B-19 b): a JIT invoice's hash (engine v356 registers it with its promise's scid) is NOT a trampoline
      // candidate — its held first shard is a part of a larger payment, and a trampoline would pay that part alone
      // (the wallet refuses it and the A2 latch would fail the siblings); such a hold RESUMEs like any other
      const invSec = (invSec0 && invSec0.jit_scid) ? null : invSec0;
      if (invSec0 && invSec0.jit_scid) console.log(`[B-10] held ${paymentHashHex.slice(0,16)}… is a JIT invoice's shard (promise scid=${invSec0.jit_scid}) — no trampoline; RESUME path`);
      // B-18: the trampoline settles ONE payment in full; a multi-shard held
      // set must RESUME its shards instead (a partial trampoline pays a
      // fraction the recipient can never claim — M3a2 specimen).
      if (jitInflight.has(paymentHashHex)) continue;   // 0.114.0 (F1): the probe owns a parked hash — no second send, no RESUME
      if (DIRECT_DELIVERY && invSec && (!held.entries || held.entries.length === 1)) {   // 0.163.6: only where the provider has turned the direct delivery on
        held._delivering = 'a direct delivery';   // 0.152.2 (R1): from here the refund timer waits for this delivery
        try {
          const done = await trampolineForwardHeld(held, paymentHashHex, invSec);
          if (done === 'inflight') continue;   // 0.114.0 (F1): parked; the held record and its watchdog stay (the watchdog re-arms while parked)
          if (done) {
            pendingHtlcsForOfflineWallets.delete(paymentHashHex);
            cancelHtlcWatchdog(paymentHashHex);
            continue;
          }
          console.warn(`[B-10] trampoline did not complete for ${paymentHashHex.slice(0,16)}... -- falling back to RESUME path`);
        } catch (e) {
          console.error(`[B-10] trampoline error for ${paymentHashHex.slice(0,16)}...: ${e.message} -- falling back to RESUME path`);
        } finally {
          held._delivering = null;   // 0.152.2 (R1): the delivery has ended, whatever its end
        }
        if (pendingHtlcsForOfflineWallets.get(paymentHashHex) !== held) continue;   // 0.152.2 (R3): the record is no longer this one — it was answered elsewhere; nothing is handed back to LND
        if (held._holdOver) continue;   // 0.152.2 (R2): the hold's time ran out during the delivery — no RESUME; the timer's next look fails it back
      }
      try {
        const chans = await lndGet('/v1/channels').catch(() => null);
        if (pendingHtlcsForOfflineWallets.get(paymentHashHex) !== held) continue;   // the record got its answer while LND was asked (the hold's end, or another look): one answer for a payment
        const scidDec = BigInt('0x' + held.outgoing_scid_hex).toString();
        // B-3: held entries store the onion scid, which may be the ALIAS.
        const c = chans && (chans.channels || []).find(ch => (String(ch.chan_id) === scidDec || (ch.alias_scids || []).map(String).includes(scidDec)) && ch.active);
        if (!c) { console.log(`[B-1] ${paymentHashHex.slice(0,16)}... peer live but channel not active yet -- waiting`); continue; }
        // B-9: active != forwardable. The alias needs a beat to register in
        // the switch's forwarding index after re-establish; RESUMEing on the
        // first sighting made non-strict forwarding see only the small
        // confirmed-scid channels (M4: 32/1 sat vs a 501-sat HTLC). Mark the
        // first active sighting and RESUME on a later tick.
        if (!held._activeSince) {
          held._activeSince = Date.now();
          console.log(`[B-9] ${paymentHashHex.slice(0,16)}... channel active -- grace before RESUME (forwarding index settling)`);
          continue;
        }
        if (Date.now() - held._activeSince < 4000) { continue; }
        if (htlcInterceptor && htlcInterceptor.getCounters && htlcInterceptor.getCounters()._lastWrite) {
          const _rsList = held.entries || [ { incoming_circuit_key: held.incoming_circuit_key } ];
          console.log(`[B-1] channel back -- RESUME ${_rsList.length} held forward shard(s) ${paymentHashHex.slice(0,16)}...`);
          try { SM.emit('resumed', { hash: paymentHashHex }); } catch (_) {}
          for (const _en of _rsList) {
            htlcInterceptor.getCounters()._lastWrite({
              incoming_circuit_key: _en.incoming_circuit_key,
              action: 'RESUME',
            });
          }
        }
        pendingHtlcsForOfflineWallets.delete(paymentHashHex);
        cancelHtlcWatchdog(paymentHashHex);
      } catch (e) {
        console.error(`[B-1] forward replay failed for ${paymentHashHex.slice(0,16)}...: ${e.message}`);
      }
      continue;
    }
    const promise = pendingJitBuys.get(held.promise_ref);
    if (!promise) {
      console.warn(`[LSPS2] reconnect-process: promise gone for held HTLC ${paymentHashHex.slice(0,16)}… — FAIL`);
      if (htlcInterceptor && htlcInterceptor.getCounters()._lastWrite) {
        const _pgList = held.entries || [ { incoming_circuit_key: held.incoming_circuit_key } ];
        for (const _en of _pgList) {
          htlcInterceptor.getCounters()._lastWrite({
            incoming_circuit_key: _en.incoming_circuit_key,
            action: 'FAIL',
            failure_code: 15,  // B-14: TEMPORARY_CHANNEL_FAILURE — LND rejects 16 the same way (see the 833 comment); latent crasher on the held-forward fail path
          });
        }
      }
      pendingHtlcsForOfflineWallets.delete(paymentHashHex);
      cancelHtlcWatchdog(paymentHashHex);
      resolvedHtlcHashes.add(paymentHashHex);  /* v0.54.1 (b) */
      offlineHtlcsFailed += 1;
      continue;
    }
    if (inFlightOpens.has(held.promise_ref)) continue;
    inFlightOpens.add(held.promise_ref);  /* v0.54.1 (c): guard set BEFORE the open — the replay is now the ONLY opener, and two ticks can never double-open */
    held._delivering = 'an opening';   // 0.152.2 (R1): from here the refund timer waits for this opening

    const _jitEntries = held.entries || [ {
      incoming_circuit_key: held.incoming_circuit_key,
      outgoing_amount_msat: held.outgoing_amount_msat,
      incoming_amount_msat: held.incoming_amount_msat,
      outgoing_expiry: held.outgoing_expiry,
    } ];
    console.log(_atOnce
      ? `[LSPS2] wallet ${pubkeyHex.slice(0,16)}… awake — processing held HTLC ${paymentHashHex.slice(0,16)}… at once (${_jitEntries.length} shard(s))`   // 0.147.0
      : `[LSPS2] wallet ${pubkeyHex.slice(0,16)}… back online — processing held HTLC ${paymentHashHex.slice(0,16)}… (${_jitEntries.length} shard(s))`);
    inFlightOpens.add(held.promise_ref);
    // B-18: rebuild the aggregate so B-15's forward (Σ − fee) and the
    // settle-all path cover EVERY shard, exactly as on the live path.
    if (!promise._shards) { promise._shards = new Map(); promise._shard_sum_msat = 0n; }
    for (const _en of _jitEntries) {
      const _ck = _en.incoming_circuit_key || {};
      const _key = `${_ck.chan_id || '0'}:${_ck.htlc_id || '0'}`;
      if (!promise._shards.has(_key)) {
        promise._shards.set(_key, { incoming_circuit_key: _en.incoming_circuit_key, msat: BigInt(_en.outgoing_amount_msat || '0'), in_msat: htlcArrivedMsat(_en) });   // 0.130.1: what arrived on this part, as the held record wrote it
        promise._shard_sum_msat += BigInt(_en.outgoing_amount_msat || '0');
      }
    }
    // v0.25.0 (S30): variable promises recompute size/fee from the
    // REBUILT sum — held-time values may predate sibling shards that
    // joined the hold during the offline window. Fixed promises keep
    // their quoted values untouched. Belt: a rebuilt gross at or under
    // the floor can never fund net>0 — FAIL the set instead.
    if (promise.mode === 'variable' && promise._shard_sum_msat > 0n) {
      const _vsum = promise._shard_sum_msat;
      const _vfee = channelOpenFeeMsat(_vsum, promise.client_pubkey, parseInt(promise.scarcity_mult_pct, 10) || 100);   // 0.69.0: the one law
      if (_vsum <= _vfee) {
        console.warn(`[LSPS2] v0.25 replay: rebuilt gross ${_vsum} msat <= fee ${_vfee} — FAILing ${_jitEntries.length} held part(s)`);
        if (htlcInterceptor && htlcInterceptor.getCounters()._lastWrite) {
          for (const _fe of _jitEntries) {
            htlcInterceptor.getCounters()._lastWrite({ incoming_circuit_key: _fe.incoming_circuit_key, action: 'FAIL', failure_code: 15 });
          }
        }
        pendingHtlcsForOfflineWallets.delete(paymentHashHex);
        cancelHtlcWatchdog(paymentHashHex);
        inFlightOpens.delete(held.promise_ref);
        resolvedHtlcHashes.add(paymentHashHex);  /* v0.54.1 (b) */
        offlineHtlcsFailed += _jitEntries.length;
        continue;
      }
      const _vceil = BigInt(CONFIG.lsps2.variable_ceiling_msat);
      if (_vsum > _vceil) {   // 0.111.0 (S63, F2): above the ceiling = refused whole, as on the live path (it used to cap the sizing and forward the full sum)
        console.warn(`[LSPS2] replay: rebuilt gross ${_vsum} msat > the open-amount ceiling ${_vceil} — FAILing ${_jitEntries.length} held part(s), nothing opens`);
        if (htlcInterceptor && htlcInterceptor.getCounters()._lastWrite) {
          for (const _fe of _jitEntries) {
            htlcInterceptor.getCounters()._lastWrite({ incoming_circuit_key: _fe.incoming_circuit_key, action: 'FAIL', failure_code: 15 });
          }
        }
        pendingHtlcsForOfflineWallets.delete(paymentHashHex);
        cancelHtlcWatchdog(paymentHashHex);
        inFlightOpens.delete(held.promise_ref);
        resolvedHtlcHashes.add(paymentHashHex);
        offlineHtlcsFailed += _jitEntries.length;
        continue;
      }
      promise.payment_size_msat = _vsum.toString();
      promise.fee_msat = _vfee.toString();
    }
    const _last = _jitEntries[_jitEntries.length - 1];
    // Synthesize a request-like object for openChannelAndForward.
    const syntheticReq = {
      incoming_circuit_key: _last.incoming_circuit_key,
      outgoing_amount_msat: _last.outgoing_amount_msat,
      incoming_amount_msat: _last.incoming_amount_msat,
      outgoing_expiry: _last.outgoing_expiry,
      auto_fail_height: held.auto_fail_height,
      payment_hash: Buffer.from(paymentHashHex, 'hex'),
      custom_records: held.custom_records,
    };
    openChannelAndForward(syntheticReq, promise, held.promise_ref, paymentHashHex)
      .then((resp) => {
        inFlightOpens.delete(held.promise_ref);
        held._delivering = null;   // 0.152.2 (R1): the opening has ended
        // v0.54.1 (a): openChannelAndForward returning null means HOLD —
        // the open failed and B-13 re-parked the payment. The held record
        // and its refund timer MUST survive; only a resolution actually
        // WRITTEN to LND may clear them. This is the 2026-08-16 root cause.
        if (!resp) {
          console.warn(`[LSPS2] replay: open returned HOLD/no-result for ${paymentHashHex.slice(0,16)}… — held payment and refund timer stay in place${held._holdOver ? ' (the hold\'s time is over: the timer\'s next look fails it back unless LND still owns the adapter\'s payment)' : ''}`);
          return;
        }
        if (resp.action === 'FAIL' && pendingHtlcsForOfflineWallets.get(paymentHashHex) !== held) {   // 0.152.2 (R3): answered elsewhere while the opening ran, and the opening paid nothing — no second FAIL is written
          console.warn(`[LSPS2] replay: ${paymentHashHex.slice(0,16)}… was answered while its opening ran — the opening paid nothing; nothing more is written`);
          return;
        }
        if (resp && htlcInterceptor && htlcInterceptor.getCounters()._lastWrite) {
          htlcInterceptor.getCounters()._lastWrite(resp);
          resolvedHtlcHashes.add(paymentHashHex);  /* v0.54.1 (b) */
          if (resp.action === 'SETTLE') offlineHtlcsSettled += 1;
          else offlineHtlcsFailed += 1;
          // v0.25.0 (S30): a failed multi-entry held set must FAIL every
          // sibling circuit key, not just the synthetic's — otherwise the
          // rest dangle at LND until CLTV.
          if (resp.action === 'FAIL' && _jitEntries.length > 1) {
            const _lck = _last.incoming_circuit_key || {};
            const _lkey = `${_lck.chan_id || '0'}:${_lck.htlc_id || '0'}`;
            let _fanned = 0;
            for (const _fe of _jitEntries) {
              const _fck = _fe.incoming_circuit_key || {};
              if (`${_fck.chan_id || '0'}:${_fck.htlc_id || '0'}` === _lkey) continue;
              htlcInterceptor.getCounters()._lastWrite({ incoming_circuit_key: _fe.incoming_circuit_key, action: 'FAIL', failure_code: 15 });
              _fanned += 1;
            }
            if (_fanned) console.warn(`[LSPS2] v0.25 replay FAIL fanned to ${_fanned} sibling shard(s) for ${paymentHashHex.slice(0,16)}…`);
          }
        }
        pendingHtlcsForOfflineWallets.delete(paymentHashHex);
        cancelHtlcWatchdog(paymentHashHex);
      })
      .catch((e) => {
        inFlightOpens.delete(held.promise_ref);
        held._delivering = null;   // 0.152.2 (R1)
        console.error(`[LSPS2] held-HTLC processing failed for ${paymentHashHex.slice(0,16)}…: ${e.message}`);
        // Leave HTLC in held-state for watchdog to FAIL on expiry.
      });
  }
}

// v0.18: poll the chain-bridge registry every CONFIG.lsps2.reconnect_poll_secs.
// For each pending offline HTLC, check if its wallet is now online; if so,
// trigger the open+forward flow.
function reconnectPollTick() {
  stampLoop('reconnect_poll', (CONFIG.lsps2.reconnect_poll_secs || 30) * 1000);
  // F4: keep the real-channel SCID cache warm every tick (fire-and-forget),
  // independent of whether there are offline HTLCs to process.
  refreshRealChannelScids();
  // v0.28.0 (S30): the LNURLp sweep lives ABOVE the early return — the
  // v0.26 placement at the bottom sat behind
  // `pendingHtlcsForOfflineWallets.size === 0 return` and never executed
  // once (field: watchers resumed, wallet online, zero attempts).
  for (const [lnName, lnRec] of Object.entries(lnurlpRegistry)) {
    // v0.34.0: no registry pre-filter — the deliverer gates on peer truth.
    for (const lnEntry of (lnRec.entries || [])) {
      if (lnEntry.status === 'accepted') {
        lnurlpDeliver(lnName, lnEntry).catch((e) =>
          console.error(`[LNURLP] sweep deliver error: ${e.message}`));
      }
    }
  }
  if (Date.now() - lndTipSeenAt >= 4000) lndTipRead().catch(() => {});   // LND's height, kept for the stream code: read at each turn of the poll
  if (pendingHtlcsForOfflineWallets.size === 0) return;
  heldBlockEnd().catch((e) => console.error(`[LSPS2] reconnect-poll heldBlockEnd error: ${e.message}`));   // the held payment's own blocks
  // De-duplicate pubkeys among pending HTLCs (one wallet may have multiple).
  const pubkeys = new Set();
  for (const [, held] of pendingHtlcsForOfflineWallets) {
    pubkeys.add(held.client_pubkey.toLowerCase());
  }
  for (const pubkey of pubkeys) {
    // v0.34.0 (S30): no registry gate — the callee checks LND peer truth
    // (the oracle the HOLD used) and stays silent while genuinely offline.
    processPendingHtlcsForPubkey(pubkey).catch((e) =>
      console.error(`[LSPS2] reconnect-poll processPendingHtlcsForPubkey error: ${e.message}`));
  }
  // v0.34.0 (S30): the v0.26 bottom sweep removed — redundant since v0.28
  // moved the sweep above the early return; one sweep, one gate, one oracle.
}

// ── Channel Size Validator ────────────────────────────────────────────────────

function validateChannelSize(requested_sats) {
  const size = requested_sats || CONFIG.channel.size_sats;
  if (size < CONFIG.channel.min_sats) {
    throw new Error(
      `Channel too small: ${size} sats (minimum ${CONFIG.channel.min_sats})`
    );
  }
  if (size > CONFIG.channel.max_sats) {
    throw new Error(
      `Channel too large: ${size} sats (maximum ${CONFIG.channel.max_sats})`
    );
  }
  return size;
}

// ── LND Client (native https) ─────────────────────────────────────────────────

const lndUrl = new url.URL(CONFIG.lnd.endpoint);

// 0.95.0 (D3, DP 2026-10-10): the TLS of every REST call to LND, in one place (this file and the chain bridge).
// LND_REST_CA_PATH set → the certificate LND's REST answers with is CHECKED against that file — on a Start9, REST
// goes through StartOS's proxy on the internal network, so the file is StartOS's root CA. Unset → no check, as
// before: on a box where REST is 127.0.0.1, nothing else can answer there.
let LND_REST_CA = null;
if (CONFIG.lnd.rest_ca_path) {
  try { LND_REST_CA = require('fs').readFileSync(CONFIG.lnd.rest_ca_path); }
  catch (e) { LND_REST_CA = null; /* requireIdentityConfig stops the start — always, doctor or not */ }
}
function lndRestTls() {
  // Asking for the check never quietly turns it off: a set but unreadable file still checks (against the system's
  // authorities, which refuse LND's self-signed certificate) — and the start is refused before any call anyway.
  if (CONFIG.lnd.rest_ca_path) return { ca: LND_REST_CA || undefined, rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}

// 0.95.0: the REST port LND_ENDPOINT names. The URL parser drops a written ':443' (https's default), which sent
// "https://host:443" to 8080; a written port is now kept, and no port at all still means LND's 8080.
function lndRestPort() {
  if (lndUrl.port) return Number(lndUrl.port);
  return /^https:\/\/[^/]*:443(\/|$)/i.test(String(CONFIG.lnd.endpoint).trim()) ? 443 : 8080;
}

// 0.95.0: the one builder for a REST call to LND — host and port from LND_ENDPOINT, TLS from lndRestTls().
// Resolves { status, data } (the raw body); the callers below decide what an answer means.
function lndRequestRaw(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const options = Object.assign({
      hostname:           lndUrl.hostname,
      port:               lndRestPort(),
      path,
      method,
      headers: {
        'Grpc-Metadata-macaroon': CONFIG.lnd.macaroon,
        'Content-Type':           'application/json',
      },
    }, lndRestTls());
    if (payload) options.headers['Content-Length'] = Buffer.byteLength(payload);

    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, data }));
      // an answer cut off halfway (LND restarting) is an error — never a wait with no end
      res.on('error', reject);
      res.on('close', () => { if (!res.complete) reject(new Error('LND REST answer cut off (aborted)')); });
    });

    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// 0.114.0 (S63, Kimi round 2 F3): a hold-invoice SETTLE whose answer is read — lndRequest hands an LND error body back
// as data, so "invoice already canceled" used to pass for a settle. Throws on any error body.
async function lndSettleHoldOrThrow(preimageB64) {
  const r = await lndPost('/v2/invoices/settle', { preimage: preimageB64 });
  const m = r ? String(r.message || (r.error && r.error.message) || '') : '';
  if (r && (m || r.code !== undefined)) throw new Error(m || ('LND code ' + r.code));
  return r;
}
// Unchanged contract: the parsed body, whatever the HTTP status (an LND error reply comes back as data).
function lndRequest(method, path, body) {
  return lndRequestRaw(method, path, body).then(({ data }) => {
    try { return JSON.parse(data); }
    catch (e) { throw new Error(`JSON parse error: ${data}`); }
  });
}

// 0.95.0: a GET where any answer but HTTP 200 is an error — for reads where an error reply taken as data would do
// harm (the channel list behind findChannelScid and realChannelScids).
async function lndGetOk(path) {
  const { status, data } = await lndRequestRaw('GET', path, null);
  if (status !== 200) throw new Error(`HTTP ${status}: ${String(data).slice(0, 200)}`);
  try { return JSON.parse(data); }
  catch (e) { throw new Error(`parse: ${String(data).slice(0, 200)}`); }
}

const lndGet  = path         => lndRequest('GET',  path, null);
const lndPost = (path, body) => lndRequest('POST', path, body);

// v0.12: look up a public channel's policy for the direction outbound FROM us.
// Used by POST /v1/route/build to tell the wallet what fee/cltv WE will charge
// on our first outgoing hop (the LSP self-hop), since the wallet's local view
// of our policy (LDK ChannelDetails.counterparty.forwarding_info) describes
// the OPPOSITE direction (counterparty→wallet, not wallet→peer-via-us).
// Returns null on any lookup failure; caller decides how to handle.
// 0.66.0 (S43, DP): CHANNEL FEE POLICY.
// LSP-1 kept showing LND's config default (base 2000 msat) on freshly opened
// wallet channels because the open never said what the policy should be. Now
// (1) every open carries it (LND OpenChannelRequest fields 21–24, lnd ≥ 0.16;
// older LND ignores unknown fields, no harm), and (2) enforceChannelPolicy
// corrects channels opened before 0.66.0: PRIVATE channels only, never the
// world peer, only when the live policy differs, one UpdateChannelPolicy per
// channel (in both boxes' macaroons). Runs 30 s after boot and hourly. The
// world/exchange channels are never read or written here.
function openPolicyFields() {
  return {
    base_fee: CONFIG.chan_policy.base_fee_msat,
    fee_rate: CONFIG.chan_policy.fee_ppm,
    use_base_fee: true,
    use_fee_rate: true,
  };
}
async function enforceChannelPolicy(reason) {
  if (!CONFIG.chan_policy.enforce || !LOCAL_PUBKEY) return;
  const want = CONFIG.chan_policy;
  let chans;
  try { chans = await lndGet('/v1/channels'); } catch (e) { console.warn(`[POLICY] listchannels failed: ${e.message}`); return; }
  let checked = 0, fixed = 0;
  for (const c of (chans.channels || [])) {
    if (!c.private || (LEASE_WORLD_PEER && c.remote_pubkey === LEASE_WORLD_PEER)) continue;
    const edge = await lndGet(`/v1/graph/edge/${c.chan_id}`).catch(() => null);   // quiet: a zero-conf channel has no edge until it confirms
    if (!edge) continue;
    const mine = edge.node1_pub === LOCAL_PUBKEY ? edge.node1_policy : (edge.node2_pub === LOCAL_PUBKEY ? edge.node2_policy : null);
    if (!mine) continue;
    checked++;
    const base = Number(mine.fee_base_msat), ppm = Number(mine.fee_rate_milli_msat);
    if (base === want.base_fee_msat && ppm === want.fee_ppm) continue;
    const [txid, idx] = String(c.channel_point).split(':');
    try {
      await lndPost('/v1/chanpolicy', {
        chan_point: { funding_txid_str: txid, output_index: Number(idx) },
        base_fee_msat: String(want.base_fee_msat),
        fee_rate_ppm: want.fee_ppm,
        time_lock_delta: Number(mine.time_lock_delta) || 80,
      });
      fixed++;
      console.log(`[POLICY] ${c.remote_pubkey.slice(0,16)}… chan ${c.chan_id}: base ${base}→${want.base_fee_msat} msat, ppm ${ppm}→${want.fee_ppm} (${reason})`);
    } catch (e) {
      console.warn(`[POLICY] chan ${c.chan_id}: update failed: ${e.message}`);
    }
  }
  console.log(`[POLICY] sweep (${reason}): ${checked} wallet channel(s) read, ${fixed} corrected — want base ${want.base_fee_msat} msat / ${want.fee_ppm} ppm`);
}

async function lookupChannelPolicy(chanId) {
  if (!LOCAL_PUBKEY) {
    console.warn('[v0.12] lookupChannelPolicy called before LOCAL_PUBKEY cached');
    return null;
  }
  try {
    const edge = await lndGet(`/v1/graph/edge/${chanId}`);
    if (!edge || !edge.node1_pub || !edge.node2_pub) {
      console.warn(`[v0.12] graph/edge/${chanId}: missing node pubs in response`);
      return null;
    }
    let policy;
    if      (edge.node1_pub === LOCAL_PUBKEY) policy = edge.node1_policy;
    else if (edge.node2_pub === LOCAL_PUBKEY) policy = edge.node2_policy;
    else {
      console.warn(`[v0.12] chan ${chanId}: LOCAL_PUBKEY ${LOCAL_PUBKEY.slice(0,16)}... is neither endpoint`);
      return null;
    }
    if (!policy) {
      console.warn(`[v0.12] chan ${chanId}: outbound-from-us policy is null (channel disabled or stale?)`);
      return null;
    }
    // LND calls the ppm field fee_rate_milli_msat; BOLT 7 calls it
    // fee_proportional_millionths. Same semantic (fee in millionths per msat).
    return {
      fee_base_msat:               policy.fee_base_msat,
      fee_proportional_millionths: parseInt(policy.fee_rate_milli_msat || '0', 10),
      cltv_expiry_delta:           parseInt(policy.time_lock_delta || '0', 10),
    };
  } catch (e) {
    console.warn(`[v0.12] lookupChannelPolicy(${chanId}) failed: ${e.message}`);
    return null;
  }
}

// ── LSP Operations ────────────────────────────────────────────────────────────

// ── B-2: scid-alias dialect rewrite ─────────────────────────────────────────
// For private channels that negotiated option_scid_alias, LND's switch
// indexes the link under the ALIAS and refuses the real scid in onions (the
// privacy feature working as designed). External senders use the alias from
// the invoice hint and forward fine; our route answers carried the REAL scid
// and died with UnknownNextPeer. Rewrite any hop whose chan_id matches one of
// OUR channels carrying alias_scids to that alias -- the dialect the invoice
// speaks. Other nodes' hops are never in the map, so they pass untouched.
async function rewriteHopsToAliases(routes) {
  try {
    const data = await lndGet('/v1/channels');
    const aliasByReal = new Map();
    for (const ch of (data.channels || [])) {
      if (ch.alias_scids && ch.alias_scids.length > 0 && ch.chan_id) {
        aliasByReal.set(String(ch.chan_id), String(ch.alias_scids[0]));
      }
    }
    if (!aliasByReal.size) return routes;
    for (const r of (routes || [])) {
      for (const h of (r.hops || [])) {
        const alias = aliasByReal.get(String(h.chan_id));
        if (alias) {
          console.log(`[B-2] hop scid rewrite: ${h.chan_id} -> alias ${alias}`);
          h.chan_id = alias;
        }
      }
    }
  } catch (e) {
    console.warn(`[B-2] alias rewrite skipped: ${e.message}`);
  }
  return routes;
}

// ── B-1v2: same-LSP offline route synthesis ─────────────────────────────────
// LND's QueryRoutes prunes inactive channels and knows nothing of JIT promise
// SCIDs, so a LiJ sender paying a same-LSP recipient who is offline (or not
// yet channeled) gets "no routes" even though WE know the hop. When LND cannot
// answer, synthesize the one-hop LSP-as-source route ourselves. Fires ONLY on
// LND failure/empty; every working path is untouched. The handler's B-2 alias
// rewrite runs downstream and dialect-corrects these hops like any others.
// GUARD (B-1 lesson): if the wallet sent ignored_pairs it is routing around a
// bounce -- never re-offer the hop it just excluded.
async function routeBuildWithSynthesis(destination, amountSat, lndBody, routeHints) {
  // B-17v2 (hop pinning, hoisted): run a66fcc00 proved the escaping shard's
  // real route came from LND's OWN pathfinder — v1's pin sat below this
  // early return and never ran. A request whose hint scid is a live JIT
  // promise for this destination is paying a JIT invoice; it never consults
  // the pathfinder and falls straight to promise synthesis, so every shard
  // rides the alias into one aggregate by construction.
  let pinnedToPromise = false;
  let hintScidHexSeen = null;  /* v0.55.0 A1 */
  try {
    const hhScid = routeHints && routeHints[0] && routeHints[0].hop_hints
      && routeHints[0].hop_hints[0] && routeHints[0].hop_hints[0].chan_id;
    if (hhScid != null) {
      const hintHex = BigInt(String(hhScid)).toString(16).padStart(16, '0');
      hintScidHexSeen = hintHex;  /* v0.55.0 A1 */
      const hp = pendingJitBuys.get(hintHex);
      if (hp && hp.client_pubkey === destination && Date.now() <= hp.reservation_expires_at) {
        pinnedToPromise = true;
        console.log(`[SYNTH] B-17v2 hint scid=${hintHex} is a live JIT promise — pinning to the alias (pathfinder skipped)`);
      } else {
        // B-19: the pin declined silently at 16:09:34 (specimen 3d832527);
        // it now states its reasons.
        console.log(`[SYNTH] B-19 pin-miss: hint scid=${hintHex} not pinned (promise=${hp ? 'found' : 'absent'}${hp ? `, client_match=${hp.client_pubkey === destination}, unexpired=${Date.now() <= hp.reservation_expires_at}` : ''})`);
      }
    }
  } catch (e) {}
  let lndResp = null, lndErr = null;
  if (!pinnedToPromise) {
    try {
      lndResp = await lndPost(`/v1/graph/routes/${destination}/${amountSat}`, lndBody);
    } catch (e) { lndErr = e; }
    if (lndResp && Array.isArray(lndResp.routes) && lndResp.routes.length > 0) {
      return lndResp;  // LND answered -- normal path, nothing synthesized.
    }
  }

  if (lndBody && Array.isArray(lndBody.ignored_pairs) && lndBody.ignored_pairs.length > 0) {
    console.log(`[SYNTH] skipping synthesis: wallet excluded ${lndBody.ignored_pairs.length} pair(s) (routing around a bounce)`);
    if (lndErr) throw lndErr;
    return lndResp || { routes: [] };
  }

  let hintDelta = 0;
  try {
    const hh = routeHints && routeHints[0] && routeHints[0].hop_hints && routeHints[0].hop_hints[0];
    if (hh && hh.cltv_expiry_delta) hintDelta = parseInt(hh.cltv_expiry_delta, 10) || 0;
  } catch (e) {}

  let chanIdDecimal = null, chanCapacity = null, flavor = null;
  let a1Refused = false;   // v0.56.4 (6e)
  let partsHint = null;    // 0.127.1: no one channel can carry it, the wallet's active channels together can — the part sizes
  try {
    const data = pinnedToPromise ? null : await lndGet('/v1/channels');
    // B-8: a peer may have SEVERAL channels (JIT churn). Pick the one with
    // the most LSP-side spendable that covers the amount; .find()'s first
    // match was the drained old channel and starved everything behind it.
    const mine = ((data && data.channels) || []).filter(ch => ch.remote_pubkey === destination);
    if (mine.length) {
      const amtN = Number(amountSat) || 0;
      let best = null, bestSpend = -Infinity;
      for (const ch of mine) {
        const sp = Number(ch.local_balance || 0) - Number(ch.local_chan_reserve_sat || 0);
        if (sp > bestSpend) { best = ch; bestSpend = sp; }
      }
      if (best && bestSpend >= amtN) {
        chanIdDecimal = String(best.chan_id); chanCapacity = String(best.capacity || amountSat); flavor = 'channel';
      } else {
        console.log(`[SYNTH] no channel to ${destination.slice(0,16)}... can carry ${amtN} (best spendable ${bestSpend === -Infinity ? 'n/a' : bestSpend} across ${mine.length}) -- trying JIT promise`);
        try {   // 0.127.1: the sizes a sender can split this payment into so that each part fits one of the wallet's channels
          const _pl = deliverParts.plan(mine.filter((c) => c.active && !jitFunding.isBlocked(String(c.channel_point || ''))).map((c) => ({ scid: String(c.chan_id), room_msat: channelRoomMsat(c) })), BigInt(amtN) * 1000n, DELIVER_PARTS);
          if (_pl && _pl.length > 1) partsHint = _pl.map((p) => Number(p.msat / 1000n));
        } catch (_) {}
      }
    }
  } catch (e) {}

  if (!chanIdDecimal) {
    const now = Date.now();
    // v0.55.0 A1: HINT-FAITHFUL selection. The old loop took the FIRST live
    // promise for the destination (Map insertion order) and ignored the
    // payer's hint — with two live promises for one wallet, every payment
    // boarded the older rail and met the wrong payment_secret (incident
    // 2026-08-16, five burned opens). Now: a PINNED hint uses ITS OWN scid;
    // a present-but-unmatched hint REFUSES substitution (stale invoice —
    // say so, never misroute); only a hintless request may fall back.
    if (pinnedToPromise && hintScidHexSeen) {
      chanIdDecimal = BigInt('0x' + hintScidHexSeen).toString();
      chanCapacity = String(amountSat);
      flavor = 'jit-pinned';
    } else if (hintScidHexSeen) {
      console.log(`[SYNTH] A1: hint scid=${hintScidHexSeen} is not a live matching promise — REFUSING substitution (stale invoice; payer needs a fresh one). No route synthesized.`);
      a1Refused = true;   // v0.56.4 (6e): label the routeless response below
    } else {
      for (const [scidHex, p] of pendingJitBuys) {
        if (p.client_pubkey === destination && now <= p.reservation_expires_at) {
          chanIdDecimal = BigInt('0x' + scidHex).toString();
          chanCapacity = String(amountSat);
          flavor = 'jit';
          break;
        }
      }
    }
  }

  if (!chanIdDecimal) {
    // v0.56.4 (S36, 6e payer-visible A1 refusal — DP-confirmed, additive on
    // the ALREADY-FAILING path only): when A1 refused substitution, the
    // routeless response carries a structured token so the SENDER's wallet
    // can say why ('stale QR — ask for a fresh one') instead of a generic
    // route failure. A labeled response beats throwing lndErr here — the
    // payment fails either way; only the sentence improves. Every other
    // branch is byte-identical.
    if (a1Refused) {
      const _resp = (lndResp && typeof lndResp === 'object') ? lndResp : { routes: [] };
      if (!Array.isArray(_resp.routes) || _resp.routes.length === 0) {
        _resp.routes = _resp.routes || [];
        _resp.lijox_refusal = { code: 'stale_jit_promise' };
        return _resp;
      }
    }
    if (partsHint) {   // 0.127.1: no route for the whole amount — say the part sizes that fit (an engine that does not know the field reads "no routes" as before)
      const _rp = (lndResp && typeof lndResp === 'object') ? lndResp : { routes: [] };
      _rp.lijox_parts_sats = partsHint;
      console.log(`[SYNTH] ${destination.slice(0,16)}...: ${amountSat} sats fit the wallet's channels in ${partsHint.length} parts (${partsHint.join(' + ')}) — said in the answer`);
      return _rp;
    }
    if (lndErr) throw lndErr;
    return lndResp || { routes: [] };
  }

  const info = await lndGet('/v1/getinfo').catch(() => null);
  const tip = (info && info.block_height) || 0;
  if (!tip) {
    if (lndErr) throw lndErr;
    return lndResp || { routes: [] };
  }

  const finalDelta = Math.max(hintDelta, 80);
  const expiry = tip + finalDelta;
  const amtMsat = String(amountSat * 1000);
  console.log(`[SYNTH] no LND route to ${destination.slice(0,16)}... -- synthesizing one-hop (${flavor}) chan_id=${chanIdDecimal} expiry=${expiry} (tip=${tip}, delta=${finalDelta})`);
  return {
    routes: [{
      total_time_lock: expiry,
      total_fees: '0',
      total_amt: String(amountSat),
      total_fees_msat: '0',
      total_amt_msat: amtMsat,
      hops: [{
        chan_id: chanIdDecimal,
        chan_capacity: chanCapacity,
        amt_to_forward: String(amountSat),
        fee: '0',
        expiry: expiry,
        amt_to_forward_msat: amtMsat,
        fee_msat: '0',
        pub_key: destination,
        tlv_payload: true,
      }],
    }],
    _synth: flavor,
  };
}

// ── B-10: trampoline settle for held forwards ───────────────────────────────
// Mirrors the JIT forward core: one-hop route over the held channel's scid
// (the onion's alias -- what the recipient link speaks), SendToRouteV2 with
// the SAME payment_hash, and on preimage settle the inbound via the deferred
// interceptor write. Returns true on settle.
async function trampolineForwardHeld(held, paymentHashHex, invSec) {
  const scidDec = BigInt('0x' + held.outgoing_scid_hex).toString();
  const info = await lndGet('/v1/getinfo').catch(() => null);
  const tip = (info && info.block_height) || 0;
  if (!tip) { console.warn('[B-10] no live tip -- skip trampoline this tick'); return false; }
  if (htlcArrivedShort(held)) {   // 0.130.1 (the arrived-amount rule): this delivery is paid by the adapter — never more than arrived
    console.error(`[B-10] SHORT: the held HTLC ${String(paymentHashHex).slice(0,16)}… arrived with ${htlcArrivedMsat(held)} msat and asks ${htlcAskedMsat(held)} msat — not paid on`);
    return false;
  }
  const amtMsat = String(held.outgoing_amount_msat);
  const expiry = tip + 80;
  if (ownPaymentEndsTooLate(expiry, held.auto_fail_height)) {   // 0.163.2 (the own-payment end rule): this delivery is the adapter's own payment — it must end before the held payment it is paid from
    if (!held._ownEndLate) { held._ownEndLate = Date.now(); console.error(`[B-10] 0.163.2: LND sends the held HTLC ${String(paymentHashHex).slice(0,16)}… back at block ${held.auto_fail_height}; the adapter's own payment to the wallet would end at block ${expiry} — under ${OWN_PAYMENT_MIN_GAP_BLOCKS} blocks apart: not paid by the adapter (LND's own forward, or the hold's timer, ends it)`); }
    return false;
  }
  const route = {
    total_time_lock: expiry,
    total_amt_msat: amtMsat,
    hops: [{
      chan_id: scidDec,
      expiry: expiry,
      amt_to_forward_msat: amtMsat,
      fee_msat: '0',
      pub_key: held.client_pubkey,
      tlv_payload: true,
      mpp_record: {
        payment_addr: Buffer.from(invSec.payment_secret, 'hex').toString('base64'),
        total_amt_msat: amtMsat,
      },
    }],
  };
  const paymentHash = Buffer.from(paymentHashHex, 'hex');
  if (resolvedHtlcHashes.has(paymentHashHex) || pendingHtlcsForOfflineWallets.get(paymentHashHex) !== held) {   // 0.152.2 (R3): the payer's payment has been answered, or is no longer this parked record — the adapter does not pay
    console.warn(`[B-10] 0.152.2: ${String(paymentHashHex).slice(0,16)}… ${resolvedHtlcHashes.has(paymentHashHex) ? 'has an answer written already' : 'is no longer parked under this record'} — not paid on`);
    return false;
  }
  console.log(`[B-10] trampoline: forwarding ${amtMsat}msat to ${held.client_pubkey.slice(0,16)}... via scid=${scidDec} (held forward)`);
  try { SM.emit('trampoline', { hash: paymentHashHex, phase: 'start' }); } catch (_) {}   // 0.80.0: the census follows the delivery
  let htlcAttempt;
  try {
    htlcAttempt = await sendToRouteV2Hard(routerClient, paymentHash, route, CONFIG.lsps2.sendtoroute_timeout_ms, 'jit-or-trampoline');  /* F3 v0.37.0 */
  } catch (e) {
    console.error(`[B-10] sendToRouteV2 rejected: ${e.message}`);
    if (/DEADLINE_EXCEEDED|hard.?timeout|in flight/i.test(String(e.message || ''))) {   // 0.114.0 (F1): LND owns it — park, probe, no RESUME
      jitInflightPark({ hash: paymentHashHex, held, kind: 'trampoline', why: 'rejected as in flight: ' + e.message });
      try { SM.emit('trampoline', { hash: paymentHashHex, phase: 'inflight' }); } catch (_) {}
      return 'inflight';
    }
    try { SM.emit('trampoline', { hash: paymentHashHex, ok: false }); } catch (_) {}
    return false;
  }
  if (htlcAttempt && htlcAttempt.status === 'HARD_TIMEOUT') {   // 0.114.0 (F1): never RESUME a second HTLC while LND owns the first — park, probe
    jitInflightPark({ hash: paymentHashHex, held, kind: 'trampoline', why: 'hard timeout' });
    try { SM.emit('trampoline', { hash: paymentHashHex, phase: 'inflight' }); } catch (_) {}
    return 'inflight';
  }
  if (!htlcAttempt || htlcAttempt.status !== 'SUCCEEDED') {
    const failCode = htlcAttempt && htlcAttempt.failure ? htlcAttempt.failure.code : 'unknown';
    console.error(`[B-10] trampoline did not succeed: status=${htlcAttempt ? htlcAttempt.status : 'none'} failure_code=${failCode}`);
    try { SM.emit('trampoline', { hash: paymentHashHex, ok: false }); } catch (_) {}
    /* v0.55.0 A2 (trampoline site): same final-node latch. */
    try {
      if (['INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS','FINAL_INCORRECT_CLTV_EXPIRY','FINAL_INCORRECT_HTLC_AMOUNT'].includes(String(failCode))) {
        resolvedHtlcHashes.add(paymentHashHex);
        console.error(`[B-10] A2: FINAL-NODE VERDICT ${failCode} — hash latched; further shards will be failed back`);
      }
    } catch (_) {}
    return false;
  }
  // v0.54.1 (e): the outbound is PAID — the inbound settle is now a debt
  // the LSP is owed. It must be written no matter what; _lastWrite (v0.54.1
  // (f)) delivers to the live interceptor stream or queues until it is
  // back. Declaring success without this write is how the LSP pays out
  // and never collects (suspected in early testing per DP, 2026-08-16).
  console.log(`[B-10] preimage received -- SETTLING inbound for ${paymentHashHex.slice(0,16)}... (delivery guaranteed: live stream or queue)`);
  htlcInterceptor.getCounters()._lastWrite({
    incoming_circuit_key: held.incoming_circuit_key,
    action: 'SETTLE',
    preimage: htlcAttempt.preimage,
  });
  resolvedHtlcHashes.add(paymentHashHex);
  try { SM.emit('trampoline', { hash: paymentHashHex, ok: true }); } catch (_) {}   // 0.80.0: SETTLED, not a HOLDING ghost
  return true;
}

async function connectPeer(pubkey, host) {
  console.log(`[LSP] Connecting to peer ${pubkey}@${host}`);
  const result = await lndPost('/v1/peers', {
    addr: { pubkey, host },
    perm: false,
  });
  if (result.message && !result.message.includes('already')) {
    throw new Error(`Peer connect failed: ${result.message}`);
  }
  console.log(`[LSP] Peer connected or already connected`);
  return true;
}

async function openChannel(pubkey, size_sats, push_sats) {
  leaseRememberWalletPeer(pubkey);   // 0.72.3
  console.log(`[LSP] Opening channel to ${pubkey} — ${size_sats} sats, pushing ${push_sats}`);
  const result = await lndPost('/v1/channels', {
    node_pubkey_string:   pubkey,
    local_funding_amount: String(size_sats),
    push_sat:             String(push_sats),
    private:              true,
    spend_unconfirmed:    false,
  });
  if (result.code && result.code !== 0) {
    throw new Error(`Channel open failed: ${result.message}`);
  }
  console.log(`[LSP] Channel opening: txid=${result.funding_txid_str}`);
  return result;
}

async function waitForPeer(pubkey, timeoutMs = 30000) {
  console.log(`[LSP] Waiting for peer ${pubkey} to appear (browser-node flow)...`);
  const start = Date.now();
  const pollIntervalMs = 1000;
  while (Date.now() - start < timeoutMs) {
    const data = await lndGet('/v1/peers');
    const peers = data.peers || [];
    if (peers.some(p => p.pub_key === pubkey)) {
      console.log(`[LSP] Peer ${pubkey} confirmed connected`);
      return true;
    }
    await new Promise(r => setTimeout(r, pollIntervalMs));
  }
  throw new Error(`Peer ${pubkey} did not connect within ${timeoutMs}ms — ensure browser wallet has established WebSocket connection first`);
}
// 0.146.0 (the operator, 2026-11-25: "When not going through lightning I want to know as both the wallet user and the
// LSP user"): ONE OF THE FIVE CHECKS THAT CAME AS A WEB REQUEST is counted with its wallet (form-counts.js then says it
// in the journal and the Console shows today's count) — but only for a wallet that HOLDS A CHANNEL WITH THIS NODE. A
// wallet of another provider asks the statement and the state file's holder here by design, as web requests; that is
// not a request that should have been inside this node's Lightning connection. Counted in readBody — the one place
// every posted body is read — so the four routes themselves are not touched; and counted where the body NAMES the key,
// before its proof is checked. (The challenge names no wallet and is not counted.)
const CHECK_WEB_PATHS = [['/v1/state', 'lijox.state'], ['/v1/peer-storage/', 'lijox.state_file'], ['/lsps/registry/my-channels', 'lijox.my_channels'], ['/lsps/registry/recover-close', 'lijox.recover_close']];
function checkCameAsWeb(req, body) {
  if (webFormLib.callerOf(req)) return;   // it came inside a connection
  const path = String((req && req.url) || '').split('?')[0];
  const hit = CHECK_WEB_PATHS.find(([p]) => (p.endsWith('/') ? path.startsWith(p) && path.length > p.length : path === p));
  const pk = String((body && body.node_pubkey) || '').toLowerCase();
  if (!hit || !/^0[23][0-9a-f]{64}$/.test(pk)) return;
  hasChannelWith(pk).then((own) => { if (own) { try { formCounts.web(pk, hit[1]); } catch (_) {} } }, () => {});
}
async function hasChannelWith(pubkey) {
  const data = await lndGet('/v1/channels');
  const channels = data.channels || [];
  return channels.some(c => c.remote_pubkey === pubkey);
}

// ── v0.11: Critical-peer keepalive ────────────────────────────────────────────
// UM890's outbound routing depends on staying connected to upstream peers
// (initially Umbrel via hairpin NAT). The Umbrel channel has been observed
// going inactive repeatedly when the peer connection drops — the channel
// itself stays open on-chain but LND marks it inactive and refuses to use it
// for outbound payments. Reconnecting the peer brings the channel active
// within ~10 seconds. This helper runs on a 60s timer and before each
// route-build query, so user-facing latency is bounded.
//
// Hardening backlog (separate work): (a) migrate Umbrel-9735 to Cloudflare
// TCP tunnel so we don't depend on the home router port-forward, (b) prefer
// the Tor onion address that Umbrel actually gossips, (c) systemd timer as a
// belt-and-suspenders fallback if the adapter is restarting.

let lastPeerCheckMs = 0;

async function ensureCriticalPeersConnected(force = false) {
  // Cheap fast-path: don't hammer LND. If we checked < 30s ago and aren't
  // explicitly forcing, skip. The 60s background timer handles the slow path.
  const now = Date.now();
  if (!force && now - lastPeerCheckMs < 30000) {
    return { skipped: true };
  }
  lastPeerCheckMs = now;

  if (CONFIG.critical_peers.length === 0) {
    return { skipped: true, reason: 'no critical peers configured' };
  }

  let peersList;
  try {
    const data = await lndGet('/v1/peers');
    peersList = (data.peers || []).map(p => p.pub_key);
  } catch (e) {
    console.error(`[Keepalive] Failed to list peers: ${e.message}`);
    return { error: e.message };
  }

  const actions = [];
  for (const { pubkey, hostport } of CONFIG.critical_peers) {
    if (peersList.includes(pubkey)) {
      // Already connected — nothing to do.
      continue;
    }
    console.warn(`[Keepalive] Critical peer ${pubkey.slice(0,20)}... not connected; reconnecting to ${hostport}`);
    try {
      // LND's /v1/peers POST takes addr: { pubkey, host } where host is "ip:port".
      const result = await lndPost('/v1/peers', {
        addr: { pubkey, host: hostport },
        perm: true,
      });
      if (result.message && !result.message.includes('already')) {
        console.error(`[Keepalive] Peer reconnect failed for ${pubkey.slice(0,20)}...: ${result.message}`);
        actions.push({ pubkey, ok: false, message: result.message });
      } else {
        console.log(`[Keepalive] Peer ${pubkey.slice(0,20)}... reconnect initiated`);
        actions.push({ pubkey, ok: true });
      }
    } catch (e) {
      console.error(`[Keepalive] Peer reconnect error for ${pubkey.slice(0,20)}...: ${e.message}`);
      actions.push({ pubkey, ok: false, message: e.message });
    }
  }
  return { actions };
}

function startCriticalPeerKeepalive() {
  if (CONFIG.critical_peers.length === 0) {
    console.log('[Keepalive] No critical peers configured — keepalive disabled');
    return;
  }
  const peerSummary = CONFIG.critical_peers
    .map(p => `${p.pubkey.slice(0,16)}...@${p.hostport}`)
    .join(', ');
  console.log(`[Keepalive] Critical peer keepalive started for: ${peerSummary}`);
  console.log('[Keepalive] Check interval: 60s; force-check before each /v1/route/build query');

  // Background timer: every 60 seconds, check & reconnect missing peers.
  setInterval(() => {
    stampLoop('keepalive', 60000);
    ensureCriticalPeersConnected(true).catch(e => {
      console.error(`[Keepalive] Background check failed: ${e.message}`);
    });
  }, 60000);

  // Run once immediately on startup so we don't wait 60s for the first check.
  // Delayed 5s to let LND fully initialize after our own startup.
  setTimeout(() => {
    ensureCriticalPeersConnected(true).catch(() => {});
  }, 5000);
}

// ── WebSocket Proxy ───────────────────────────────────────────────────────────
// Browser-based LiJ nodes cannot make raw TCP connections.
// This proxy accepts WebSocket connections and pipes them to LND's TCP port 9735.
//
// Security: validates Origin header against allowed origins whitelist.
// Only connections from configured origins are accepted.

function startWebSocketProxy() {
  const wss = new WebSocketServer({
    port: CONFIG.adapter.ws_port,
    verifyClient: ({ origin, req }, cb) => {
      // Allow connections with no origin (e.g. direct testing tools)
      // but reject origins that are set and not in the whitelist
      if (origin && !CONFIG.security.ws_allowed_origins.includes(origin)) {
        console.warn(`[Security] WebSocket rejected — unauthorized origin: ${origin}`);
        cb(false, 403, 'Forbidden');
        return;
      }
      cb(true);
    },
  });

  wss.on('connection', (ws, req) => {
    const clientIp = getClientIp(req);   // 0.105.2: the same rule as the API (cf-connecting-ip, else the socket; x-forwarded-for only when trusted)
    const origin = req.headers.origin || 'unknown';

    console.log(`[WS] Peer connection from ${clientIp} (origin: ${origin})`);

    // 0.96.0 (S58): ws-tunnel.js pipes the socket to LND's peer port — TCP opens on the wallet's first bytes (a socket
    // engine v322 opened early holds nothing at LND); once its handshake has passed, the first chain data goes unasked.
    wsTunnel(ws, {
      host: CONFIG.lnd.peer_host,
      port: CONFIG.lnd.peer_port,
      // 0.136.0: a pass the wallet presents is taken before anything is opened to LND; without one the wallet is
      // passed through as before unless STATE_PASS_REQUIRED is set (state-marks.js)
      // 0.145.0: check — a check tunnel (the text frame "lijox-check") is counted against its internet address
      gate: { take: (h) => stateMarks.takePass(h), required: () => stateMarks.required(), check: () => { const okc = checkTunnelLimit.hit(clientIp).ok; if (okc) checkCounts.opened++; else checkCounts.refused++; return okc; } },
      onHandshake: (local) => {
        if (local.check) { checkTunnelHandshake(local, clientIp).catch((e) => console.warn(`[WS] check tunnel: ${e.message}`)); return; }   // 0.145.0: no chain data on a check tunnel
        pushFirstBundle(local).catch((e) => console.warn(`[WS] first chain data: ${e.message}`));
      },
    });
    ws.on('close', () => console.log(`[WS] Peer disconnected: ${clientIp}`));
  });

  wss.on('listening', () => {
    console.log(`[WS] WebSocket proxy listening on port ${CONFIG.adapter.ws_port}`);
    console.log(`[WS] Allowed origins: ${CONFIG.security.ws_allowed_origins.join(', ')}`);
  });

  wss.on('error', err => {
    console.error(`[WS] Server error: ${err.message}`);
  });
}

// 0.96.0 (S58, DP 2026-10-12 20:18 — proposal 3): THE FIRST CHAIN DATA, UNASKED. The wallet's CHAIN dot waited a
// round trip it did not need: the wallet asked (SubscribeChainData) once its connection was up, and only then did the
// bridge answer with a ChainDataBundle. Now the tunnel's own address finds the wallet's node key in ListPeers (LND
// names an inbound peer by the address it came from — the tunnel's end) and the bridge sends the bundle at once.
// Type 32803 is odd: a peer that does not know it ignores it; the engine takes a bundle whether or not it asked.
// The wallet still subscribes and is answered as before. No peer matched, or no bridge: nothing sent, nothing changed.
// 0.145.0 (F2b): THE PEER ON A CHECK TUNNEL. LND names an inbound peer by the address it came from — the tunnel's own
// end — so the key on the tunnel is known a moment after its handshake. That key is noted with the internet address
// the tunnel came from (handleHttp limits its requests by that address). A key that holds a channel with this node
// is a wallet's REAL key on a check tunnel: only a broken or hostile wallet does that, and LND would talk channels
// with it — the tunnel is closed at once. Nothing is sent to a check tunnel unasked.
async function checkTunnelHandshake(local, clientIp) {
  const found = await findPeerOn(local, async () => ((await lndGet('/v1/peers')) || {}).peers || []);
  if (!found) {
    checkCounts.not_found++;
    if (local.alive()) console.log(`[WS] check tunnel: no LND peer on the tunnel's address (port ${local.port}) within 2 s — its requests will be limited by their key`);
    return;
  }
  let holds = false; try { holds = await hasChannelWith(found.peerHex); } catch (_) { holds = false; }
  if (holds) {
    checkCounts.closed_for_a_channel++;
    console.warn(`[WS] check tunnel: the key on it (${found.peerHex.slice(0, 16)}…) HOLDS A CHANNEL with this node — a check tunnel is for a key made for one start; the tunnel is closed`);
    try { local.close('the key on a check tunnel holds a channel with this node'); } catch (_) {}
    return;
  }
  checkPeers.set(found.peerHex, { ip: 'check:' + clientIp, until: Date.now() + CHECK_PEER_MS });
  if (checkPeers.size > 2000) { const t = Date.now(); for (const [k, e] of checkPeers) if (t > e.until) checkPeers.delete(k); }
  console.log(`[WS] check tunnel: its one-time key ${found.peerHex.slice(0, 16)}… found ${found.ms} ms after its handshake (the check methods are served to it, limited by its internet address)`);
}

async function pushFirstBundle(local) {
  if (!chainBridge || typeof chainBridge.pushBundle !== 'function') return;
  const found = await findPeerOn(local, async () => ((await lndGet('/v1/peers')) || {}).peers || []);
  try { if (found || local.alive()) formCounts.tunnel(found ? found.peerHex : (local.passKey || null), !!local.passKey); } catch (_) {}   // 0.137.0: one tunnel opening, with a pass or without, under the wallet's key
  if (!found) {
    if (local.alive()) console.log(`[WS] no LND peer on the tunnel's address (port ${local.port}) within 2 s — the wallet asks for its chain data as before`);
    return;
  }
  // 0.136.0: the pass names a wallet key; the wallet on the tunnel is known only now, after its handshake — a difference is written down (nothing is closed here)
  if (local.passKey && found.peerHex !== local.passKey) console.warn(`[WS] the pass was made for ${local.passKey.slice(0, 16)}… and the wallet on the tunnel is ${found.peerHex.slice(0, 16)}…`);
  for (let i = 0; i < 3 && local.alive(); i++) {
    if (i) await new Promise((r) => setTimeout(r, 200));
    if (await chainBridge.pushBundle(found.peerHex, 'handshake')) {
      console.log(`[WS] ${found.peerHex.slice(0, 16)}… found on the tunnel ${found.ms} ms after its handshake; its first chain data sent unasked`);
      return;
    }
  }
}

// ── Registry Registration ─────────────────────────────────────────────────────

function httpsPost(endpoint, body) {
  return new Promise((resolve, reject) => {
    const parsed  = new url.URL(endpoint);
    const payload = JSON.stringify(body);
    const options = {
      hostname: parsed.hostname,
      port:     parsed.port || 443,
      path:     parsed.pathname,
      method:   'POST',
      headers: {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { resolve({ raw: data }); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// ── 0.58.0 (a): lijox-register:v1 canonical message ─────────────────────────
// The registration record is SIGNED by the node identity key (LND
// signmessage) over every advertised field; the registry worker verifies by
// public-key recovery and refuses anything else. This function is the
// VERBATIM twin of canonicalRegisterMsg in lij-worker/src/index.js — any
// change there changes here in the same release, or registration 403s.
// 0.87.0 (lij-worker 0.8.0): a record that offers a block-filter server is signed as
// 'lijox-register:v2:' + the v1 fields + filter_url + filter_sp ('1'/'0'); one without is v1, byte for byte.
// 0.108.0 (lij-worker 0.13.0, S61 — Step A): a record that carries a `routes` list is signed as 'lijox-register:v4:' +
// the v1 fields + filter_url ('' when none) + filter_sp + every tatara field ('' / '0' when no block) + ONE field holding
// every route as reach|endpoint|wss_url|filter_url, routes joined by ';' (percent-encoded with the field).
// 0.129.0 (lij-worker 0.21.0, S69): a record that carries a `tower` block is signed as 'lijox-register:v5:' + every v4
// field in place + offered ('1'/'0') + quota_bytes + keep_days_silent + form. A record without the block signs as before.
// 0.135.0 (lij-worker 0.22.0, S71): a record that carries a `chan_confs` block is signed as 'lijox-register:v6:' + every
// v5 field in place (the tower's four as '0', '0', '0', '' without a tower) + min + max. Without the block: as before.
// 0.144.0 (lij-worker 0.24.0, S72 — F4): a record that carries an `rpc` list is signed as 'lijox-register:v7:' + every
// v6 field in place (the chan_confs block's two as '0', '0' without the block) + the list's words joined by ','.
// 0.161.0 (S78, the operator 2026-12-28 "Agreed on all suggestions" — all four new facts in one new signed form of the
// record): THIS PROVIDER'S TERMS, as its registry record states them (lijox-register:v8). The same numbers this box
// charges and enforces, read from where they are enforced: the percent part of the fee to open a channel
// (channelOpenFeeMsat), the fee ladder for a wallet's 1st, 2nd, 3rd … channel inside the window (jitLadderStepSats),
// the window, the days of silence before a channel is closed (0 while the lease is off or only a dry run — this box
// then closes nothing), the smallest channel. Whole
// numbers in the registry's ranges (lij-worker 0.30.0, cleanTerms). The floor of the opening fee stays where it was,
// in channel_open_fee_sats.
function registryTerms() {
  const whole = (v) => { const x = Math.round(Number(v)); return Number.isFinite(x) && x > 0 ? x : 0; };
  const lease = (CONFIG.lease && CONFIG.lease.enabled && !CONFIG.lease.dry_run && Number(CONFIG.lease.days) > 0) ? Math.max(1, whole(CONFIG.lease.days)) : 0;   // a lease that is off, or only a dry run, closes nothing: 0
  return {
    open_fee_ppm: Math.min(1000000, whole(CONFIG.lsps2.open_fee_ppm)),
    open_fee_ladder_sats: JIT_FEE_LADDER.slice(0, 50).map(whole),
    open_fee_window_days: Math.min(3650, Math.max(1, whole(JIT_WINDOW_MS / 86400000))),
    lease_days: Math.min(36500, lease),
    min_channel_size_sats: whole(CONFIG.channel.min_sats),
  };
}
function canonicalRegisterMsg(f) {
  const s = (v) => (v === null || v === undefined) ? '' : String(v);
  const n = (v) => String(Number(v) || 0);
  const fields = [
    s(f.pubkey), n(f.ts), s(f.name), s(f.endpoint), s(f.wss_url),
    s(f.route_endpoint), s(f.route_macaroon),
    n(f.fee_ppm), n(f.fee_base_sats), n(f.channel_open_fee_sats),
    n(f.max_channel_size_sats), (f.supports_jit ? '1' : '0'),
  ];
  if (f.terms) {
    // 0.30.0: v8 — a record that states this provider's terms (`terms`): the percent part of its fee to open a channel
    // (parts per million), the fee for a wallet's 1st, 2nd, 3rd … channel inside a window (sats; the last step
    // repeats), that window in days, after how many days of silence it closes a channel (0 = it does not), and the
    // smallest channel it opens (sats). Every v7 field in place (the rpc words joined by ',', '' where the record has
    // none), then the block's five.
    const t = f.tatara || {};
    const tf = TATARA_FIELDS.map(([k, kind]) => kind === 'list' ? (t[k] || []).map((x) => n(x)).join(',')
      : kind === 'bool' ? (t[k] ? '1' : '0') : kind === 'int' ? n(t[k]) : s(t[k]));
    const rf = (f.routes || []).map((r) => [s(r.reach), s(r.endpoint), s(r.wss_url), s(r.filter_url)].join('|')).join(';');
    const w = f.tower || {};
    const c = f.chan_confs || {};
    const m = f.terms;
    return 'lijox-register:v8:' + fields.concat([s(f.filter_url), (f.filter_sp ? '1' : '0')], tf, [rf], [(w.offered ? '1' : '0'), n(w.quota_bytes), n(w.keep_days_silent), s(w.form)], [n(c.min), n(c.max)], [(f.rpc || []).map((x) => s(x)).join(',')], [n(m.open_fee_ppm), (m.open_fee_ladder_sats || []).map((x) => n(x)).join(','), n(m.open_fee_window_days), n(m.lease_days), n(m.min_channel_size_sats)]).map(encodeURIComponent).join(':');
  }
  if (f.rpc && f.rpc.length) {
    // 0.24.0: v7 — a record that says which request forms this provider takes inside the Lightning connection (`rpc`,
    // today the one word 'lsps0'). Every v6 field in place (the chan_confs block's two as '0', '0' where the record
    // has none), then ONE field: the words joined by ','.
    const t = f.tatara || {};
    const tf = TATARA_FIELDS.map(([k, kind]) => kind === 'list' ? (t[k] || []).map((x) => n(x)).join(',')
      : kind === 'bool' ? (t[k] ? '1' : '0') : kind === 'int' ? n(t[k]) : s(t[k]));
    const rf = (f.routes || []).map((r) => [s(r.reach), s(r.endpoint), s(r.wss_url), s(r.filter_url)].join('|')).join(';');
    const w = f.tower || {};
    const c = f.chan_confs || {};
    return 'lijox-register:v7:' + fields.concat([s(f.filter_url), (f.filter_sp ? '1' : '0')], tf, [rf], [(w.offered ? '1' : '0'), n(w.quota_bytes), n(w.keep_days_silent), s(w.form)], [n(c.min), n(c.max)], [f.rpc.map((x) => s(x)).join(',')]).map(encodeURIComponent).join(':');
  }
  if (f.chan_confs) {
    // 0.22.0: v6 — a record that states how many confirmations this provider asks for before a channel the WALLET funds
    // can be used. Every v5 field in place (the tower's four as '0', '0', '0', '' where the record keeps no tower), then
    // the block's two: min, max.
    const t = f.tatara || {};
    const tf = TATARA_FIELDS.map(([k, kind]) => kind === 'list' ? (t[k] || []).map((x) => n(x)).join(',')
      : kind === 'bool' ? (t[k] ? '1' : '0') : kind === 'int' ? n(t[k]) : s(t[k]));
    const rf = (f.routes || []).map((r) => [s(r.reach), s(r.endpoint), s(r.wss_url), s(r.filter_url)].join('|')).join(';');
    const w = f.tower || {};
    return 'lijox-register:v6:' + fields.concat([s(f.filter_url), (f.filter_sp ? '1' : '0')], tf, [rf], [(w.offered ? '1' : '0'), n(w.quota_bytes), n(w.keep_days_silent), s(w.form)], [n(f.chan_confs.min), n(f.chan_confs.max)]).map(encodeURIComponent).join(':');
  }
  if (f.tower) {
    // 0.21.0: v5 — a record that says it keeps a tower (LIJOX watch duty W1). Every v4 field in place ('' / '0' where the
    // record has none, the routes field '' without a list), then the tower's four: offered, quota_bytes,
    // keep_days_silent, form.
    const t = f.tatara || {};
    const tf = TATARA_FIELDS.map(([k, kind]) => kind === 'list' ? (t[k] || []).map((x) => n(x)).join(',')
      : kind === 'bool' ? (t[k] ? '1' : '0') : kind === 'int' ? n(t[k]) : s(t[k]));
    const rf = (f.routes || []).map((r) => [s(r.reach), s(r.endpoint), s(r.wss_url), s(r.filter_url)].join('|')).join(';');
    const w = f.tower;
    return 'lijox-register:v5:' + fields.concat([s(f.filter_url), (f.filter_sp ? '1' : '0')], tf, [rf], [(w.offered ? '1' : '0'), n(w.quota_bytes), n(w.keep_days_silent), s(w.form)]).map(encodeURIComponent).join(':');
  }
  if (f.routes && f.routes.length) {
    const t = f.tatara || {};
    const tf = TATARA_FIELDS.map(([k, kind]) => kind === 'list' ? (t[k] || []).map((x) => n(x)).join(',')
      : kind === 'bool' ? (t[k] ? '1' : '0') : kind === 'int' ? n(t[k]) : s(t[k]));
    const rf = f.routes.map((r) => [s(r.reach), s(r.endpoint), s(r.wss_url), s(r.filter_url)].join('|')).join(';');
    return 'lijox-register:v4:' + fields.concat([s(f.filter_url), (f.filter_sp ? '1' : '0')], tf, [rf]).map(encodeURIComponent).join(':');
  }
  if (f.tatara) {
    const t = f.tatara;
    const tf = TATARA_FIELDS.map(([k, kind]) => kind === 'list' ? (t[k] || []).map((x) => n(x)).join(',')
      : kind === 'bool' ? (t[k] ? '1' : '0') : kind === 'int' ? n(t[k]) : s(t[k]));
    return 'lijox-register:v3:' + fields.concat([s(f.filter_url), (f.filter_sp ? '1' : '0')], tf).map(encodeURIComponent).join(':');
  }
  if (f.filter_url) {
    return 'lijox-register:v2:' + fields.concat([s(f.filter_url), (f.filter_sp ? '1' : '0')]).map(encodeURIComponent).join(':');
  }
  return 'lijox-register:v1:' + fields.map(encodeURIComponent).join(':');
}
// 0.97.0 (lij-worker 0.11.0, S58 — Tatara step 4): a record that offers Tatara pools is signed as 'lijox-register:v3:' +
// the v1 fields + filter_url ('' when none) + filter_sp + the tatara block in this order. VERBATIM twin of the worker's
// TATARA_FIELDS — any change there changes here in the same release, or registration 403s.
const TATARA_FIELDS = [
  ['v', 'int'], ['sizes', 'list'], ['min_people', 'int'], ['max_people', 'int'], ['countdown_s', 'int'],
  ['wake_window_s', 'int'], ['max_retries', 'int'], ['strikes', 'int'], ['max_pools_per_size', 'int'],
  ['max_pools_total', 'int'], ['max_list_per_size', 'int'], ['max_fee_rate', 'int'], ['channel_pools', 'bool'],
  ['channel_sizes', 'list'], ['relay_url', 'str'], ['relay_for_others', 'bool'], ['forward_payouts', 'bool'],
  ['forward_coin_checks', 'bool'], ['coin_check_url', 'str'], ['ring_hash', 'str'],
];

// 0.87.0: the address rule — the registry's cleanFilterUrl and the wallet engine's clean_filter_base (v296).
const FILTER_URL_RE = /^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/;
function filterUrlOk(t) { return !!t && t.length <= 200 && !t.endsWith('/') && FILTER_URL_RE.test(t); }

// 0.101.0: POST JSON to a URL, answer { status, json } (json null when the body is not JSON). 10 s limit, 64 KB answer.
function httpsPostJson(endpoint, body) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const payload = JSON.stringify(body || {});
      const req = https.request(endpoint, { method: 'POST', timeout: 10000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Accept': 'application/json' } }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; if (data.length > 65536) req.destroy(); });
        res.on('end', () => { let j = null; try { j = JSON.parse(data); } catch (_) {} finish({ status: res.statusCode, json: j }); });
        res.on('error', (e) => finish({ status: 0, json: null, error: e.message }));
      });
      req.on('timeout', () => { req.destroy(new Error('no answer in 10 s')); });
      req.on('error', (e) => finish({ status: 0, json: null, error: e.message }));
      req.end(payload);
    } catch (e) { finish({ status: 0, json: null, error: e.message }); }
  });
}

// 0.87.0: GET a URL, answer { status, json } (json null when the body is not JSON). 10 s limit.
function httpsGetJson(endpoint) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = https.get(endpoint, { timeout: 10000, headers: { 'Accept': 'application/json' } }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; if (data.length > 65536) req.destroy(); });
        res.on('end', () => { let j = null; try { j = JSON.parse(data); } catch (_) {} finish({ status: res.statusCode, json: j, headers: res.headers || {} }); });   // 0.108.0: the headers ride along (the reach check reads cf-ray)
        res.on('error', (e) => finish({ status: 0, json: null, error: e.message }));
      });
      req.on('timeout', () => { req.destroy(new Error('no answer in 10 s')); });
      req.on('error', (e) => finish({ status: 0, json: null, error: e.message }));
    } catch (e) { finish({ status: 0, json: null, error: e.message }); }
  });
}

// 0.87.0: this box's filter server as last checked — the registration, /health and the console read it.
const filterStatus = { url: CONFIG.public.filter_url, ok: false, sp: false, checked_ms: 0, note: CONFIG.public.filter_url ? 'not checked yet' : 'none configured' };
async function checkFilterServer() {
  const u = CONFIG.public.filter_url;
  filterStatus.url = u; filterStatus.checked_ms = Date.now();
  if (!u) { filterStatus.ok = false; filterStatus.sp = false; filterStatus.note = 'none configured'; return filterStatus; }
  if (!filterUrlOk(u)) {
    filterStatus.ok = false; filterStatus.sp = false;
    filterStatus.note = 'LIJOX_FILTER_URL is not a plain https:// address (a host, an optional :port and path, 200 characters at most) — not offered';
    return filterStatus;
  }
  const tip = await httpsGetJson(u + '/tip');
  if (tip.status !== 200 || !tip.json || !(Number(tip.json.height) > 0)) {
    filterStatus.ok = false; filterStatus.sp = false;
    filterStatus.note = 'the filter server did not answer /tip (' + (tip.error || ('HTTP ' + tip.status)) + ') — not offered in this registration';
    return filterStatus;
  }
  const info = await httpsGetJson(u + '/sp/info');
  filterStatus.ok = true;
  filterStatus.sp = info.status === 200 && !!info.json && info.json.format === 'spcommit-v1';
  filterStatus.note = 'answers at block ' + Number(tip.json.height) + (filterStatus.sp ? '; serves the silent-payment index' : '; no silent-payment index');
  return filterStatus;
}

// ── 0.108.0 (S61, Step A — docs/design/routes/routes-r1.md §2): the record's `routes` ──────────────────────────────────
// Every door into this box, in the operator's order: route 1 = PUBLIC_HTTPS_URL / PUBLIC_WSS_URL / LIJOX_FILTER_URL with
// PUBLIC_REACH; routes 2 and 3 from ROUTE_n_*. `reach` is the operator's signed statement — `direct` (TLS ends on this
// machine; a relay in between sees ciphertext), `cloudflare` (Cloudflare's edge ends TLS), `tor` (a slot). Two checks keep
// the record honest without the operator's word: a route that CLAIMS direct but answers with Cloudflare's own header
// (cf-ray) is registered as cloudflare and the journal says so (a positive Cloudflare mark cannot be false; a failed probe
// proves nothing and leaves the claim as stated); an UNSET PUBLIC_REACH is registered as cloudflare — the honest default
// for every box set up with the tunnel — with a hint when the front door does not answer through Cloudflare. A secondary
// route's filter server is offered only when it answers /tip, as route 1's is. A malformed secondary route is skipped
// with a line, never refused: the box keeps registering its first door. The address rules are the registry's.
const ROUTE_REACH = ['direct', 'cloudflare', 'tor'];
const WSS_URL_RE = /^wss:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/;
function wssUrlOk(t) { return !!t && t.length <= 200 && !t.endsWith('/') && WSS_URL_RE.test(t); }
const routesStatus = { routes: [], notes: [], checked_ms: 0 };   // the registration, /health and the console read it
async function probeReach(httpsUrl) {
  // answers { cf: true } when the door answers with Cloudflare's header, { cf: false } when it answers without it,
  // { cf: null } when it does not answer (nothing proven)
  const r = await httpsGetJson(httpsUrl + '/health');
  if (!r || !r.status) return { cf: null, note: 'no answer (' + ((r && r.error) || 'unknown') + ')' };
  const h = r.headers || {};
  const cf = !!(h['cf-ray'] || h['CF-RAY']);
  return { cf, note: 'HTTP ' + r.status + (cf ? ' through Cloudflare (cf-ray)' : ' without Cloudflare\'s header') };
}
async function buildRoutes() {
  const notes = [];
  const out = [];
  // route 1
  const r1 = { reach: CONFIG.public.reach || '', endpoint: CONFIG.public.https_url, wss_url: CONFIG.public.wss_url, filter_url: (filterStatus.ok ? CONFIG.public.filter_url : '') || null };
  if (r1.reach && !ROUTE_REACH.includes(r1.reach)) { notes.push('PUBLIC_REACH=' + r1.reach + ' is not one of ' + ROUTE_REACH.join('|') + ' — registered as cloudflare'); r1.reach = 'cloudflare'; }
  const p1 = await probeReach(r1.endpoint);
  if (!r1.reach) {
    r1.reach = 'cloudflare';
    notes.push('PUBLIC_REACH is unset — route 1 registered as cloudflare' + (p1.cf === false ? '; the front door answers WITHOUT Cloudflare\'s header (' + p1.note + ') — set PUBLIC_REACH=direct if TLS ends on this machine' : p1.cf === true ? ' (the front door answers through Cloudflare)' : ' (the front door ' + p1.note + ')'));
  } else if (r1.reach === 'direct' && p1.cf === true) {
    notes.push('PUBLIC_REACH=direct but ' + r1.endpoint + ' answers through Cloudflare (' + p1.note + ') — registered as cloudflare, not as claimed');
    r1.reach = 'cloudflare';
  } else notes.push('route 1 ' + r1.reach + ': ' + r1.endpoint + ' — ' + p1.note);
  out.push(r1);
  // routes 2 and 3
  for (const x of (CONFIG.public.routes_extra || [])) {
    const r = { reach: x.reach, endpoint: x.https_url, wss_url: x.wss_url, filter_url: null };
    if (!ROUTE_REACH.includes(r.reach)) { notes.push('ROUTE_' + x.n + '_REACH=' + (x.reach || '(unset)') + ' is not one of ' + ROUTE_REACH.join('|') + ' — route ' + x.n + ' skipped'); continue; }
    if (!filterUrlOk(r.endpoint)) { notes.push('ROUTE_' + x.n + '_HTTPS_URL is not a plain https:// address — route ' + x.n + ' skipped'); continue; }
    if (!wssUrlOk(r.wss_url)) { notes.push('ROUTE_' + x.n + '_WSS_URL is not a plain wss:// address — route ' + x.n + ' skipped'); continue; }
    if (out.some((o) => o.endpoint === r.endpoint)) { notes.push('ROUTE_' + x.n + '_HTTPS_URL repeats another route\'s address — route ' + x.n + ' skipped'); continue; }
    if (x.filter_url) {
      if (!filterUrlOk(x.filter_url)) notes.push('ROUTE_' + x.n + '_FILTER_URL is not a plain https:// address — not offered on route ' + x.n);
      else {
        const tip = await httpsGetJson(x.filter_url + '/tip');
        if (tip.status === 200 && tip.json && Number(tip.json.height) > 0) r.filter_url = x.filter_url;
        else notes.push('route ' + x.n + '\'s filter server did not answer /tip (' + (tip.error || ('HTTP ' + tip.status)) + ') — not offered on route ' + x.n);
      }
    }
    const p = await probeReach(r.endpoint);
    if (r.reach === 'direct' && p.cf === true) { notes.push('ROUTE_' + x.n + '_REACH=direct but ' + r.endpoint + ' answers through Cloudflare (' + p.note + ') — registered as cloudflare, not as claimed'); r.reach = 'cloudflare'; }
    else notes.push('route ' + x.n + ' ' + r.reach + ': ' + r.endpoint + ' — ' + p.note);
    out.push(r);
  }
  routesStatus.routes = out; routesStatus.notes = notes; routesStatus.checked_ms = Date.now();
  return out;
}

// 0.71.0: verbatim twin of the worker's canonicalUnregisterMsg (lij-worker/src/index.js).
function canonicalUnregisterMsg(pubkey, ts) {
  return 'lijox-unregister:v1:' + [String(pubkey), String(Number(ts) || 0)].map(encodeURIComponent).join(':');
}
// 0.71.0: registry liveness. The worker marks a record stale after 24h without a
// registration, so we re-register every LIJOX_REGISTER_EVERY_HOURS (6). The
// console reads registryStatus.
const registryStatus = { last_ok: 0, last_error: '', next_ms: 0, every_h: parseFloat(process.env.LIJOX_REGISTER_EVERY_HOURS || '6'), doors: {} };   // 0.118.0: doors — each registry's last answer
let registryTimer = null;

// `node lij-adapter.js --unregister`: sign a departure with the node key and POST
// it; the worker deletes the record. Operator's hand only — never on restart.
async function unregisterFromRegistry() {
  if (!CONFIG.registry) { console.log('[Registry] no registry configured — nothing to leave'); return { ok: false, code: 'NO_REGISTRY' }; }
  const ts = Math.floor(Date.now() / 1000);
  const canonical = canonicalUnregisterMsg(CONFIG.node.pubkey, ts);
  const signed = await lndPost('/v1/signmessage', { msg: Buffer.from(canonical, 'utf8').toString('base64') });
  if (!signed || !signed.signature) throw new Error('LND signmessage returned no signature; LND said: ' + JSON.stringify(signed).slice(0, 300));
  // 0.118.0 (Phase C): the signed departure at every door
  const results = [];
  for (const reg of CONFIG.registries) {
    const result = await httpsPost(`${reg}/lsps/unregister`, { pubkey: CONFIG.node.pubkey, ts, signature: signed.signature }).catch((e) => ({ ok: false, error: e.message }));
    console.log('[Registry] Unregister at ' + reg + ':', result);
    results.push(Object.assign({ registry: reg }, result || {}));
  }
  return results.length === 1 ? results[0] : { ok: results.every((r) => r && r.ok), results };
}

async function registerWithRegistry() {
  if (!CONFIG.registry) {
    console.log('[Registry] no registry configured — running registry-free (LIJOX registries are optional)');
    return;
  }
  if (!CONFIG.node.pubkey || !CONFIG.node.host) {
    console.warn('[Registry] NODE_PUBKEY or NODE_HOST not set — skipping');
    return;
  }
  console.log(`[Registry] Registering with ${CONFIG.registries.join(', ')}`);
  try {
    // v0.15: register with Cloudflare-fronted URLs and shared macaroon.
    // - endpoint, route_endpoint, wss_url from CONFIG.public so the
    //   worker registry self-asserts the correct HTTPS/WSS hostnames on
    //   every restart. NODE_HOST is the Lightning P2P (TCP-only) tunnel
    //   host and must NOT be used as an HTTP/WSS URL host.
    // - route_macaroon = CONFIG.adapter.secret (i.e. ADAPTER_SECRET env
    //   var) so wallets reading the registry record receive the auth
    //   token they need to call /v1/route/build. Without this, the
    //   wallet sends no usable auth header and the adapter responds 401
    //   Unauthorized. This is a SHARED LSP secret, not a per-wallet
    //   credential — see header changelog for the security model.
    // 0.58.0 (b, S41 review #2 fix): registration is SIGNED. ts bounds the
    // proof (worker rejects |now-ts| > 600s); the signature binds the FULL
    // record, so nothing advertised can be altered after signing. A failed
    // signmessage aborts here — never send a body the worker will 403.
    const body = {
      name:           CONFIG.node.name,
      pubkey:         CONFIG.node.pubkey,
      endpoint:       CONFIG.public.https_url,
      route_endpoint: CONFIG.public.https_url,
      route_macaroon: CONFIG.adapter.secret,
      wss_url:        CONFIG.public.wss_url,
      fee_ppm:        CONFIG.node.fee_ppm,
      // 0.60.0 (S41 close, DP): ADVERTISE the policy the box already
      // ENFORCES — these fields sat in the canonical's field list (signed
      // as '0') but were never sent, so the registry served 0 and the
      // marketplace card showed '—' while the box enforced 20k/60k. The
      // verbatim canonical twin on the worker covers them unchanged.
      fee_base_sats:  0,
      channel_open_fee_sats: openFeeBaselineSats(),   // 0.61.0: DERIVED from LSPS2_VAR_MIN_FEE_MSAT — the number lnurlpFeeMsat charges at baseline
      max_channel_size_sats: CONFIG.channel.max_sats,
      supports_jit:   true,
      ts:             Math.floor(Date.now() / 1000),
    };
    // 0.87.0 (S52, DP): offer this box's block-filter server when it answers (lijox-register:v2)
    if (CONFIG.public.filter_url) {
      await checkFilterServer();
      console.log('[Registry] filter server ' + CONFIG.public.filter_url + ': ' + filterStatus.note);
      if (filterStatus.ok) { body.filter_url = CONFIG.public.filter_url; body.filter_sp = filterStatus.sp; }
    }
    // 0.97.0 (S58): the Tatara block when the module is on (lijox-register:v3); off = v1/v2 as before
    const tb = tatara.recordBlock();
    if (tb) { body.tatara = tb; console.log('[Registry] tatara block: sizes ' + tb.sizes.join(',') + ' · relay ' + tb.relay_url); }
    // 0.108.0 (S61, Step A): every door into this box, signed (lijox-register:v4); route 1 repeats the fields above
    const routes = await buildRoutes();
    for (const ln of routesStatus.notes) console.log('[Registry] ' + ln);
    body.routes = routes;
    // 0.129.0 (S69, DP "Add the tower info to the registry record"): the tower block when the tower is turned on
    // (lijox-register:v5) — offered is what the box is doing NOW (watching or not); off = the record as before
    if (tower) { body.tower = { offered: !!towerState.watching, quota_bytes: TOWER_QUOTA_BYTES, keep_days_silent: TOWER_KEEP_DAYS, form: 'teos-v1' }; towerState.registered_offered = body.tower.offered; console.log('[Registry] tower block: ' + (body.tower.offered ? 'offered' : 'NOT offered (not watching)') + ' · ' + TOWER_QUOTA_BYTES + ' bytes a wallet key · ' + TOWER_KEEP_DAYS + ' days'); }
    // 0.135.0 (S71): what this provider states about the confirmations for a channel a wallet funds (lijox-register:v6)
    body.chan_confs = { min: chanConfs.min, max: chanConfs.max };
    // 0.144.0 (S72, F4): this provider's signed word that it takes requests inside the Lightning connection
    // (lijox-register:v7). Stated only while the path is up (the chain bridge carries it) — the same condition as the
    // `rpc` field on /health. WHICH methods it serves a wallet asks inside the connection (lijox.hello).
    if (chainBridge && lijoxRpc.capability && lijoxRpc.capability.lsps0 === true) body.rpc = ['lsps0'];
    // 0.149.0 (S76, BOLT 12 Step 1): 'bolt12' beside it while this node's LND passes onion messages — a wallet on this
    // provider can then pay offers (lijox.onion_peers, lijox.onion_connect). The word needs no new signed form: the
    // list is one field of lijox-register:v7, and a registry takes any 1 to 4 words (lij-worker 0.24.0, cleanRpc).
    // LND not answering the read = the word is left out this time.
    if (body.rpc && await onionPeers.takes().catch(() => false)) body.rpc.push('bolt12');
    // 0.150.0 (S76, BOLT 12 Step 2a): 'offers' beside them while the operator has the offers helper on and it answers —
    // a wallet on this provider can then be paid by an offer while it is closed. The same one field of lijox-register:v7.
    if (body.rpc && await offersLink.running().catch(() => false)) body.rpc.push('offers');
    // 0.161.0: this provider's terms, signed (lijox-register:v8) — what a wallet shows of a provider before it is chosen
    body.terms = registryTerms();
    const signWith = async (canonical) => {
      const signed = await lndPost('/v1/signmessage', {
        msg: Buffer.from(canonical, 'utf8').toString('base64'),
      });
      if (!signed || !signed.signature) {
        // 0.59.0 (b, docketed S41): quote LND VERBATIM — the macaroon abort
        // took an inference to diagnose; a constant-string log convicts
        // nothing. Next time the journal names the cause itself.
        throw new Error('LND signmessage returned no signature — registration aborted; LND said: ' + JSON.stringify(signed).slice(0, 300));
      }
      return signed.signature;
    };
    // 0.118.0 (Phase C): ONE signed record, posted to EVERY door of the registry — the same bytes at each, so the
    // mirror between the doors has nothing to level. A registry older than lij-worker 0.13.0 does not know routes
    // (its canonical is v3): that one gets the first door alone, signed once more for it.
    body.signature = await signWith(canonicalRegisterMsg(body));
    let v3 = null, v4 = null, v5 = null, v6 = null;
    let v7 = null;   // 0.161.0: the record without its terms, for a registry that does not know them
    const errors = [];
    for (const reg of CONFIG.registries) {
      let result = await httpsPost(`${reg}/lsps/register`, body).catch((e) => ({ ok: false, error: e.message }));
      const terms0 = body.terms;
      if (result && !result.ok && body.terms && /signature does not verify/i.test(String(result.error || ''))) {   // 0.161.0: a registry older than lij-worker 0.30.0 does not know the terms block
        console.log('[Registry] ' + reg + ' does not know the terms block (its answer: ' + result.error + ') — registering without it (v7)');
        delete body.terms;   // every older form below is made from the record without them; they are put back after this registry
        if (!v7) { v7 = Object.assign({}, body); delete v7.signature; v7.signature = await signWith(canonicalRegisterMsg(v7)); }
        result = await httpsPost(`${reg}/lsps/register`, v7).catch((e) => ({ ok: false, error: e.message }));
      }
      if (result && !result.ok && body.rpc && /signature does not verify/i.test(String(result.error || ''))) {   // 0.144.0: a registry older than lij-worker 0.24.0 does not know the rpc list
        console.log('[Registry] ' + reg + ' does not know the rpc list (its answer: ' + result.error + ') — registering without it (v6)');
        if (!v6) { v6 = Object.assign({}, body); delete v6.rpc; delete v6.signature; v6.signature = await signWith(canonicalRegisterMsg(v6)); }
        result = await httpsPost(`${reg}/lsps/register`, v6).catch((e) => ({ ok: false, error: e.message }));
      }
      if (result && !result.ok && body.chan_confs && /signature does not verify/i.test(String(result.error || ''))) {   // 0.135.0: a registry older than lij-worker 0.22.0 does not know the chan_confs block
        console.log('[Registry] ' + reg + ' does not know the chan_confs block (its answer: ' + result.error + ') — registering without it (v5)');
        if (!v5) { v5 = Object.assign({}, body); delete v5.rpc; delete v5.chan_confs; delete v5.signature; v5.signature = await signWith(canonicalRegisterMsg(v5)); }
        result = await httpsPost(`${reg}/lsps/register`, v5).catch((e) => ({ ok: false, error: e.message }));
      }
      if (result && !result.ok && body.tower && /signature does not verify/i.test(String(result.error || ''))) {   // 0.129.0: a registry older than lij-worker 0.21.0 does not know the tower block
        console.log('[Registry] ' + reg + ' does not know the tower block (its answer: ' + result.error + ') — registering without it (v4)');
        if (!v4) { v4 = Object.assign({}, body); delete v4.rpc; delete v4.chan_confs; delete v4.tower; delete v4.signature; v4.signature = await signWith(canonicalRegisterMsg(v4)); }
        result = await httpsPost(`${reg}/lsps/register`, v4).catch((e) => ({ ok: false, error: e.message }));
      }
      if (result && !result.ok && body.routes && /signature does not verify/i.test(String(result.error || ''))) {
        console.log('[Registry] ' + reg + ' does not know routes (its answer: ' + result.error + ') — registering the first door alone (v3)');
        if (!v3) { v3 = Object.assign({}, body); delete v3.rpc; delete v3.routes; delete v3.chan_confs; delete v3.tower; delete v3.signature; v3.signature = await signWith(canonicalRegisterMsg(v3)); }
        result = await httpsPost(`${reg}/lsps/register`, v3).catch((e) => ({ ok: false, error: e.message }));
      }
      if (terms0) body.terms = terms0;   // 0.161.0: the next registry is offered the whole record again
      console.log('[Registry] Registered at ' + reg + ':', result);
      const door = registryStatus.doors[reg] || (registryStatus.doors[reg] = { last_ok: 0, last_error: '' });
      if (result && result.ok) { door.last_ok = Date.now(); door.last_error = ''; }
      else { door.last_error = (result && (result.error || JSON.stringify(result))) || 'unknown'; errors.push(reg + ': ' + door.last_error); }
    }
    if (errors.length < CONFIG.registries.length) registryStatus.last_ok = Date.now();
    if (errors.length < CONFIG.registries.length) offersLink.said(Array.isArray(body.rpc) && body.rpc.indexOf('offers') >= 0);   // 0.150.1: a registry took this record — what it says of the offers helper is noted (offers-link.js follow registers again when it is no longer so)
    registryStatus.last_error = errors.join(' · ');
  } catch (e) {
    console.error('[Registry] Registration failed:', e.message);
    registryStatus.last_error = e.message;
  }
  registryStatus.next_ms = Date.now() + registryStatus.every_h * 3600 * 1000;
}

// ── 0.163.0: PROVIDERS CHECK EACH OTHER (uptime-watch.js; the wallet repo's docs/design/uptime/
// providers-check-each-other-r1.md). Every 10 minutes this box asks every OTHER provider on its registry's list whether
// its web address and its Lightning address answer, keeps a count per provider per day for 30 days
// (DATA_DIR/uptime-watch.json), and hands the counts out signed with this node's key at GET /v1/uptime-report. A
// registry says of each provider what the OTHERS saw. UPTIME_WATCH=0 turns the checks off. Nothing here touches a
// channel, a payment or a wallet.
const UPTIME_WATCH_PATH = require('path').join(DATA_DIR, 'uptime-watch.json');
const UPTIME_WATCH_ON = !/^(0|off|false|no)$/i.test(String(process.env.UPTIME_WATCH || '').trim());
const uptimeNet = uptimeWatchLib.netChecks({ https, WsClient });   // the three requests a run makes: a registry's list, a web address, a Lightning address
const uptimeWatch = uptimeWatchLib.createWatch({
  on: UPTIME_WATCH_ON,
  ownKey: () => LOCAL_PUBKEY || CONFIG.node.pubkey || '',
  ownHosts: () => [CONFIG.public.https_url, CONFIG.public.wss_url, CONFIG.public.filter_url, CONFIG.node.host].concat(...(CONFIG.public.routes_extra || []).map((x) => [x.https_url, x.wss_url, x.filter_url])).filter(Boolean),
  registries: () => (CONFIG.registries || []).slice(),
  getList: uptimeNet.getList, checkWeb: uptimeNet.checkWeb, checkLn: uptimeNet.checkLn,
  resolve: async (host) => (await require('dns').promises.lookup(host, { all: true })).map((a) => a.address),
  sign: async (text) => { const r = await lndPost('/v1/signmessage', { msg: Buffer.from(text, 'utf8').toString('base64') }); return String((r && r.signature) || ''); },
  load: () => { try { return require('fs').readFileSync(UPTIME_WATCH_PATH, 'utf8'); } catch (_) { return null; } },
  save: (text) => { const fs0 = require('fs'), tmp = UPTIME_WATCH_PATH + '.tmp'; fs0.writeFileSync(tmp, text); fs0.renameSync(tmp, UPTIME_WATCH_PATH); },
  log: (line) => console.log(line),
});
function uptimeRunNow() {
  return uptimeWatch.run().then((r) => { console.log('[Uptime] ' + (r.counted ? ('asked ' + r.asked + ', answered ' + r.answered + ' — ' + r.witness + ' answered from elsewhere') : ('not counted' + (r.asked ? ' (asked ' + r.asked + ', answered ' + r.answered + ')' : '') + ': ' + r.why))); return r; })
    .catch((e) => { console.log('[Uptime] the run failed: ' + String((e && e.message) || e)); return null; });
}

// ── 0.73.0: console notes — per instance, DATA_DIR/console-notes.json, never in git.
// Shape keeps the old lij-console's notes.json (summary + per-channel-point notes),
// adds wallet labels (per pubkey). The old file is imported once if ours is absent.
const CONSOLE_NOTES_PATH = process.env.CONSOLE_NOTES_PATH || require('path').join(DATA_DIR, 'console-notes.json');
let consoleNotes = { version: 1, summary: { text: '', updated: 0 }, channels: {}, wallets: {} };
try {
  const fs0 = require('fs');
  if (fs0.existsSync(CONSOLE_NOTES_PATH)) {
    const j = JSON.parse(fs0.readFileSync(CONSOLE_NOTES_PATH, 'utf8'));
    consoleNotes = Object.assign(consoleNotes, j, { summary: Object.assign({ text: '', updated: 0 }, j.summary || {}), channels: j.channels || {}, wallets: j.wallets || {} });
  } else {
    const old = process.env.CONSOLE_NOTES_IMPORT || require('path').join(require('os').homedir(), 'lij-console', 'notes.json');
    if (fs0.existsSync(old)) {
      const j = JSON.parse(fs0.readFileSync(old, 'utf8'));
      consoleNotes.summary = Object.assign({ text: '', updated: 0 }, j.summary || {});
      consoleNotes.channels = j.channels || {};
      fs0.writeFileSync(CONSOLE_NOTES_PATH, JSON.stringify(consoleNotes, null, 1));
      console.log(`[Console] imported notes from ${old} (${Object.keys(consoleNotes.channels).length} channel notes)`);
    }
  }
} catch (e) { console.error('[Console] notes load failed: ' + e.message); }
function consoleNotesSave() { require('fs').writeFileSync(CONSOLE_NOTES_PATH, JSON.stringify(consoleNotes, null, 1)); }
function consoleNoteSet(kind, key, text) {
  const t = String(text || '').slice(0, 2000);
  if (kind === 'summary') consoleNotes.summary = { text: t, updated: Date.now() };
  else if (kind === 'channel') { if (!/^[0-9a-f]{64}:\d+$/.test(key)) throw new Error('bad channel point'); if (t) consoleNotes.channels[key] = { text: t, updated: Date.now() }; else delete consoleNotes.channels[key]; }
  else if (kind === 'wallet') { if (!/^0[23][0-9a-f]{64}$/.test(key)) throw new Error('bad pubkey'); if (t) consoleNotes.wallets[key] = { label: t.slice(0, 80), updated: Date.now() }; else delete consoleNotes.wallets[key]; }
  else throw new Error('bad kind');
  consoleNotesSave();
  return { ok: true, kind, key, text: t };
}

// ── 0.74.0 (DP): the SETTINGS REPORT — read-only. Every dial the box runs on, with
// its value and its source (.env or the adapter's default). Secrets: set/unset only.
// Nothing here can be changed from the console; changing any of it is a text file
// and a restart, and the pane says so.
function settingsReport() {
  const E = process.env;
  const src = (name) => (E[name] !== undefined && E[name] !== '') ? '.env' : 'default';
  const row = (group, label, name, value, unit, note) => ({ group, label, name, value, unit: unit || '', source: src(name), note: note || '' });
  const L = CONFIG.lsps2, C = CONFIG.channel, N = CONFIG.node, Ls = CONFIG.lease;
  const rows = [
    row('Advertised fees', 'routing fee (card)', 'FEE_PPM', N.fee_ppm, 'ppm', 'advertised only — what a payment pays is LND\'s policy on the channel (see LND actual)'),
    row('Advertised fees', 'LSPS2 base fee', 'LSPS2_BASE_FEE_MSAT', L.base_fee_msat, 'msat', 'per forward, advertised in get_info and route hints'),
    row('Advertised fees', 'LSPS2 fee', 'LSPS2_FEE_PPM', L.fee_ppm, 'ppm', 'per forward, advertised'),
    row('Channel-open fee', 'open fee', 'LSPS2_VAR_FEE_PPM', L.open_fee_ppm, 'ppm', 'of the opening payment; the JIT, bolt11 and LNURL rails share it'),
    row('Channel-open fee', 'open fee floor', 'LSPS2_OPEN_FEE_MIN_MSAT', L.open_fee_min_msat, 'msat', 'the least an open costs the wallet'),
    ...(() => { const g = jitGrantTerms(), f = (x) => x.toLocaleString('en-US'); return [   // 0.90.0: the JIT grant, live
      row('JIT sizing (inbound liquidity)', 'size rule', '', 'payment + granted · granted = ' + f(g.base) + ' + ' + g.pct + '% of the payment above ' + f(g.from) + ', at most ' + f(g.ceiling), '', 'computeChannelSizeSats — granted is the inbound room the JIT gives the wallet' + (g.bad ? ' · a setting is unreadable — its default is used' : '')),
      row('JIT sizing (inbound liquidity)', 'base', 'JIT_GRANT_BASE_SATS', g.base, 'sats', 'every JIT gets at least this'),
      row('JIT sizing (inbound liquidity)', 'bonus', 'JIT_GRANT_BONUS_PCT', g.pct, '%', 'of the payment above the bonus start, rounded down'),
      row('JIT sizing (inbound liquidity)', 'bonus start', 'JIT_GRANT_BONUS_FROM_SATS', g.from, 'sats', 'the payment size where the bonus begins'),
      row('JIT sizing (inbound liquidity)', 'ceiling', 'JIT_GRANT_CEILING_SATS', g.ceiling, 'sats', 'granted never exceeds this'),
    ]; })(),
    row('JIT sizing (inbound liquidity)', 'channel min', 'MIN_CHANNEL_SATS', C.min_sats, 'sats', ''),
    row('JIT sizing (inbound liquidity)', 'channel default', 'CHANNEL_SIZE_SATS', C.size_sats, 'sats', ''),
    row('JIT sizing (inbound liquidity)', 'channel max', 'MAX_CHANNEL_SATS', C.max_sats, 'sats', 'JIT opens are not capped by this (intentional, S44)'),
    row('Channels a wallet funds', 'confirmations asked for', 'CHAN_CONFS', chanConfsLib.words(chanConfs), '', 'stated on the registry record; from: ' + chanConfs.from),   // 0.135.0
    row('JIT sizing (inbound liquidity)', 'payment min', 'LSPS2_MIN_PAYMENT_SIZE_MSAT', L.min_payment_size_msat, 'msat', ''),
    row('JIT sizing (inbound liquidity)', 'payment max', 'LSPS2_MAX_PAYMENT_SIZE_MSAT', L.max_payment_size_msat, 'msat', ''),
    row('JIT sizing (inbound liquidity)', 'open-amount JIT', 'LSPS2_VAR_ENABLED', L.variable_enabled, '', 'variable-amount receives'),
    row('JIT sizing (inbound liquidity)', 'quiesce', 'LSPS2_VAR_QUIESCE_MS', L.variable_quiesce_ms, 'ms', 'silence that finalises an open-amount set'),
    row('Guardrails', 'on-chain reserve floor', 'JIT_MIN_ONCHAIN_RESERVE_SATS', L.jit_min_onchain_reserve_sats, 'sats', 'no JIT open below this confirmed balance'),
    row('Guardrails', 'scarcity ramp start', 'JIT_SCARCITY_RAMP_START_SATS', L.jit_scarcity_ramp_start_sats, 'sats', 'headroom where the open-fee multiplier starts rising'),
    row('Guardrails', 'scarcity max', 'JIT_SCARCITY_MAX_PCT', L.jit_scarcity_max_pct, '%', 'multiplier at zero headroom'),
    row('Guardrails', 'open fee ladder', 'JIT_FEE_LADDER_SATS', JIT_FEE_LADDER.map((x) => x.toLocaleString('en-US')).join(' · '), 'sats', 'a wallet\'s 1st, 2nd … JIT open in the window; the last step for every open after; × the scarcity multiplier; never below the open-fee floor or the % of the payment' + (JIT_FEE_LADDER_BAD ? ' · the setting is unreadable — the default is used' : '')),   // 0.90.0
    row('Guardrails', 'window', 'LSPS2_JIT_WINDOW_DAYS', Math.round(JIT_WINDOW_MS / 86400000), 'days', ''),
    row('Guardrails', 'floor opens per day', 'JIT_FLOOR_MAX_OPENS_PER_DAY', JIT_FLOOR_MAX_OPENS_PER_DAY, '', ''),
    row('Guardrails', 'own payment ends before', 'LSPS2_OWN_PAYMENT_MIN_GAP_BLOCKS', OWN_PAYMENT_MIN_GAP_BLOCKS, 'blocks', 'a payment the adapter sends to a wallet itself must end at least this many blocks below the block at which LND sends the payer\'s held part back (0.163.2)'),
    row('Guardrails', 'promise validity', 'LSPS2_PROMISE_VALIDITY_SECS', L.promise_validity_secs, 's', 'the quote clock — an ask with no invoice secret yet is dropped after this'),
    row('Guardrails', 'promise reservation', 'LSPS2_RESERVATION_HOURS', L.reservation_validity_hours, 'h', 'the reservation clock — a promise with its invoice secret registered lives this long (0.119.2); payments after it fail'),
    row('Guardrails', 'live promises per wallet', 'LSPS2_MAX_LIVE_PROMISES_PER_WALLET', JIT_PROMISE_CAPS.per_wallet, '', 'over it, the wallet\'s oldest idle promise is dropped for the new ask (0.119.2)'),
    row('Guardrails', 'live promises in total', 'LSPS2_MAX_LIVE_PROMISES', JIT_PROMISE_CAPS.total, '', 'over it, the ask is refused (0.119.2)'),
    // 0.124.0 (S67): wallet trusts LSP — the held JIT funding
    row('Wallet trusts LSP', 'hold the funding', 'LSPS2_FUNDING_HOLD', JIT_FUNDING_HOLD_ENABLED ? 'true' : 'false', '', (jitFunding.capability().key_ok ? 'the key holds the six RPCs' : 'KEY LACKS ' + (jitFunding.capability().missing_rpcs.join(', ') || '(not probed yet)') + ' — every open publishes first until re-baked') + ' · a wallet gets it only with init feature bit ' + jitFunding.FEATURE_BIT + ' (engine v363+); refused payments publish nothing (0.124.0)'),
    row('Wallet trusts LSP', 'coin lease', 'LSPS2_FUNDING_HOLD_LOCK_SECONDS', Number(process.env.LSPS2_FUNDING_HOLD_LOCK_SECONDS) || 172800, 's', 'the funding\'s inputs are leased under the adapter\'s own lock id for this long; released on abandon, spent on publish'),
    row('Wallet trusts LSP', 'funding fee target', 'LSPS2_FUNDING_FEE_TARGET_CONF', JIT_FUNDING_FEE.target_conf, 'blocks', 'the JIT funding\'s fee (BOTH opens) is LND\'s estimate for this many blocks, polled at each open; 144 = about a day — a zero-conf channel is in use at once (0.124.1; was a hard-coded 1 sat/vB)'),
    row('Wallet trusts LSP', 'funding fee floor', 'LSPS2_FUNDING_FEE_MIN_SAT_PER_VB', JIT_FUNDING_FEE.min_sat_per_vb, 'sat/vB', 'the polled rate never goes below this (and the floor is used when LND has no estimate)'),
    row('Wallet trusts LSP', 'funding fee cap', 'LSPS2_FUNDING_FEE_MAX_SAT_PER_VB', JIT_FUNDING_FEE.max_sat_per_vb || 'off', JIT_FUNDING_FEE.max_sat_per_vb ? 'sat/vB' : '', 'the polled rate never goes above this when set; 0 = no cap'),
    row('Offline hold', 'hold for offline wallets', 'LSPS2_OFFLINE_HOLD_ENABLED', OFFLINE_HOLD_ENABLED, '', 'on by default (0.80.0) — the wallet\'s Privacy dial picks its window, Off included; false here fails every offline send at once'),
    row('Offline hold', 'ceiling', 'LSPS2_OFFLINE_HOLD_CAP_MS', OFFLINE_HOLD_CAP_MS, 'ms', Math.round(OFFLINE_HOLD_CAP_MS / 60000) + ' min — the most a wallet\'s dial can ask for'),
    row('Offline hold', 'CLTV headroom', 'LSPS2_OFFLINE_MIN_HEADROOM_BLOCKS', OFFLINE_MIN_HEADROOM_BLOCKS, 'blocks', 'the least room an HTLC must have left to be held at all'),
    row('Channel for a payment', 'offered', '', CHANNEL_FOR_PAYMENT_OFFERED ? 'yes' : 'no', '', 'this release opens no channel for a payment: a payment that needs a new channel is sent back; wallets with a channel are served as they were'),
    row('Offline hold', 'direct delivery', 'LSPS2_DIRECT_DELIVERY', DIRECT_DELIVERY ? 'true' : 'false', '', 'off in this release, whatever the setting reads — a payment held for a wallet that was away is handed back to LND when the wallet is back'),
    row('Push Key', 'offered', 'PUSH_KEY_ENABLED', pushRail.settings().enabled ? 'true' : 'false', '', 'off unless true (0.163.3) — false refuses a new key, a claim and a payout through another provider; what is under way runs to its end'),
    row('Push Key', 'delivery fee base', 'PUSH_DELIVERY_FEE_BASE_MSAT', pushRail.settings().fee_base_msat, 'msat', 'the sender pays it on top of the amount; kept whether or not a route costs it (0.82.0)'),
    row('Push Key', 'delivery fee', 'PUSH_DELIVERY_FEE_PPM', pushRail.settings().fee_ppm, 'ppm', 'of the amount — the ceiling a cross-provider delivery may spend'),
    row('Push Key', 'timelock margin', 'PUSH_CLTV_MARGIN_BLOCKS', pushRail.settings().cltv_margin_blocks, 'blocks', 'added to the window\'s blocks on the lock invoice — 144 by default since 0.113.0 (about a day for the sender to come online after a last-minute take)'),
    row('Push Key', 'hold fee', 'PUSH_HOLD_FEE_PPM_PER_DAY', pushRail.settings().hold_fee_ppm_per_day, 'ppm/day', 'per million of the amount per day of the window, inside the lock\'s fee (0.113.0; 0 = none)'),
    row('Stores', 'tape store cap', 'TAPES_MAX_BYTES', TAPES_MAX_BYTES, 'bytes', Math.round(TAPES_MAX_BYTES / 1048576) + ' MiB — at the cap the oldest tapes past the keep window are unlinked first; a store of young tapes refuses a drop (0.115.0)'),
    row('Stores', 'tape keep window', 'TAPES_KEEP_DAYS', TAPES_KEEP_DAYS, 'days', 'a tape younger than this is never deleted'),
    row('Stores', 'address claims per name', 'LNURLP_MAX_LIVE_PER_NAME', LNURLP_MAX_LIVE_PER_NAME, 'live entries', 'a Lightning-address name\'s pool of live claims; the wallet tops up at 20 (0.115.0)'),
    row('Routing reports', 'cap per wallet', 'ROUTE_REPORT_MAX_PAIRS_PER_HOUR', ROUTE_REPORT_MAX_PAIRS_PER_HOUR, 'pairs/h', 'a wallet\'s signed routing report may write this many refused pairs an hour into LND\'s routing memory (0.113.0)'),
    row('Push Key', 'amount floor', 'PUSH_MIN_SATS', pushRail.settings().min_sats, 'sats', ''),
    row('Push Key', 'amount ceiling', 'PUSH_MAX_SATS', pushRail.settings().max_sats, 'sats', ''),
    // 0.120.0 (S66): Lightning pays on-chain — design v0.6 §8
    row('Lightning pays on-chain', 'offered', 'ONCHAIN_PAY_ENABLED', onchainPay.settings().enabled ? 'true' : 'false', '', 'false stops NEW payments only — the open ones run to their end (take-backs, collections, status)'),
    row('Lightning pays on-chain', 'provider\'s fee', 'ONCHAIN_PAY_FEE_SATS', onchainPay.settings().fee_sats, 'sats', 'flat, not refundable once the lock is sent (DP: 1,000)'),
    row('Lightning pays on-chain', 'share of the amount', 'ONCHAIN_PAY_FEE_PPM', onchainPay.settings().fee_ppm, 'ppm', 'optional, on top of the flat fee — 0 (DP)'),
    row('Lightning pays on-chain', 'amount floor', 'ONCHAIN_PAY_MIN_SATS', onchainPay.settings().min_sats, 'sats', ''),
    row('Lightning pays on-chain', 'amount ceiling', 'ONCHAIN_PAY_MAX_SATS', onchainPay.settings().max_sats, 'sats', 'per payment'),
    row('Lightning pays on-chain', 'take-back window', 'ONCHAIN_PAY_REFUND_BLOCKS', onchainPay.settings().refund_blocks, 'blocks', 'T = the block at the lock + this; the wallet stops releasing 12 blocks before T'),
    row('Lightning pays on-chain', 'daily ceiling', 'ONCHAIN_PAY_DAILY_SATS', onchainPay.settings().daily_sats, 'sats', 'locked in any rolling 24 hours, all wallets; the float\'s balance is the hard stop'),
    row('Lightning pays on-chain', 'open at once', 'ONCHAIN_PAY_MAX_OPEN', onchainPay.settings().max_open, '', 'box-wide; no per-wallet cap (DP)'),
    row('Pays a code whole', 'offered', 'WHOLE_ENABLED', whole.settings().enabled ? 'true' : 'false', '', 'false stops NEW quotes only — the open ones run to their end'),
    row('Pays a code whole', 'amount ceiling', 'WHOLE_MAX_SATS', whole.settings().max_sats, 'sats', 'per payment'),
    row('Pays a code whole', 'open at once', 'WHOLE_MAX_OPEN', whole.settings().max_open, '', 'box-wide; at most ' + whole.settings().max_open_wallet + ' of them for one wallet'),
    row('Pays a code whole', 'lock asked of the shards', 'WHOLE_LOCK_BLOCKS', whole.settings().lock_blocks, 'blocks', 'the hold invoice\'s final lock time; never under 144'),
    row('Merges channels', 'offered', 'MERGE_ENABLED', merge.settings().enabled ? 'true' : 'false', '', 'on unless false; false stops NEW merges only — the open ones run to their end'),
    row('Merges channels', 'into a new channel', 'MERGE_NEW_CHANNEL', merge.settings().new_channel ? 'true' : 'false', '', 'on unless false; false leaves only the way into a channel the wallet already has'),
    row('Merges channels', 'merge fee', 'MERGE_FEE_SATS', merge.settings().fee_sats, 'sats', 'zero unless set; may be negative; the whole fee never goes under zero'),
    row('Merges channels', 'a close counted as', 'MERGE_CLOSE_VBYTES', merge.settings().close_vbytes, 'vB', 'times LND\'s 6-block fee rate: this box\'s fixed figure for the close of a channel it opened'),
    row('Merges channels', 'least delivered', 'MERGE_LEAST_SATS', merge.settings().least_sats, 'sats', ''),
    row('Merges channels', 'lock asked of the shards', 'MERGE_LOCK_BLOCKS', merge.settings().lock_blocks, 'blocks', 'the hold invoice\'s final lock time; never under 170'),
    row('Merges channels', 'margin', 'MERGE_MARGIN_BLOCKS', merge.settings().margin_blocks, 'blocks', 'kept between the last block of the payment to the wallet and the block the shards end at; never under 40'),
    row('Pays a code whole', 'margin', 'WHOLE_MARGIN_BLOCKS', whole.settings().margin_blocks, 'blocks', 'kept between the last block of the payment to the payee and the block the shards end at; never under 40'),
    row('NWC', 'switch', 'NWC_ENABLED', nwc.settings().enabled ? 'on' : 'off', '', 'off by default; on = this provider keeps and relays NWC requests for its wallets (never pays, never reads one) — 0.86.0'),
    row('NWC', 'request ttl ceiling', 'NWC_REQUEST_TTL_CEILING_S', nwc.settings().request_ttl_ceiling_s, 's', 'the longest a waiting request is kept; the wallet\'s own dial governs within it'),
    row('NWC', 'relay', '', nwc.settings().relay || 'n/a', '', 'derived from PUBLIC_HTTPS_URL — the same tunnel, path /nwc'),
    row('NWC', 'answers at once', 'NWC_INSTANT', nwcInstant.offered() ? 'on' : 'off', '', 'on unless set to false, where NWC is on and this box passes its own check; this provider then holds, in memory only, the NWC keys a wallet sends it, and answers that wallet\'s zap requests "paid" for LiJ to pay when it is opened (never pays) — 0.155.0'),
    row('Zaps', 'offered', 'ZAPS_ENABLED', zaps.summary().enabled ? 'on' : 'off', '', zaps.summary().enabled ? 'this provider OFFERS zaps (NIP-57); an address takes them only while its wallet has turned them on (Privacy → LSP → Nostr zaps in the wallet) — 0.132.0' : 'off by default — ' + zaps.summary().why_off),
    row('Zaps', 'wallets with zaps on', '', zaps.summary().wallets_on === null ? 'n/a' : String(zaps.summary().wallets_on), '', 'each wallet\'s own signed choice (client-prefs.json); a wallet that never chose has them off'),
    row('Zaps', 'receipt keys', '', zaps.summary().key_file ? 'one per address' : 'n/a', '', 'each address\'s nostrPubkey is made from DATA_DIR/zap-receipt.key and the address name — no one key signs for two addresses (0.132.0)'),
    row('Sent payments, wallet offline', 'wakes', '', 'at once, then 144 / 36 / 6 blocks before the block', '', 'a wallet\'s sent payment settled or failed here while that wallet is offline: its wallet user is woken (kinds sent_completed / sent_returned); nothing is sent when the sorting is in doubt, or past the block — 0.133.0, sent-watch.js'),
    (() => { const sr = sentWatch.report(); return row('Sent payments, wallet offline', 'the block', 'LND_INCOMING_BROADCAST_DELTA', 'expiry \u2212 ' + sr.incoming_delta + ' (completed) \u00b7 expiry + 3 (returned)', 'blocks', 'completed: LND closes the channel on-chain at that block to collect \u2014 ' + sr.incoming_delta + ' blocks below the expiry here (' + sr.incoming_delta_note + '; LND 0.21 and above: 16, before: 10; the setting overrides \u2014 0.133.4); returned: a wallet engine before v376 closes its own channel when it returns past it (v376 and newer wait 4,032 blocks)'); })(),
    row('Sent payments, wallet offline', 'Console warning', '', '100', 'blocks', 'the Console\'s card "Pending HTLCs" lists every pending HTLC; one within this many blocks of the block at which a channel goes on-chain over it is marked, and counted on Guardrails; read every 2 min; report only'),
    row('Zaps', 'relays', 'ZAP_RELAYS', zaps.summary().relays.join(', '), '', 'where every receipt is sent'),
    row('Zaps', 'sender\'s relays', 'ZAP_REQUEST_RELAYS', zaps.summary().request_relays ? 'on' : 'off', '', 'on = receipts also go to the relays the sender names (any server the sender picks; off by default)'),
    row('Zaps', 'since start', '', (() => { const c = zaps.summary().counts; return c.requests + ' taken, ' + c.refused + ' refused, ' + c.sent + ' receipt(s) sent, ' + c.failed + ' failed, ' + c.dropped + ' not sent (the wallet had zaps off, or a chit paid)'; })(), '', ''),
    row('Tatara', 'switch', 'TATARA_ENABLED', tatara.settings().enabled ? (tatara.settings().ok ? 'on' : 'REFUSED') : 'off', '', tatara.settings().problems.length ? tatara.settings().problems.join(' · ') : 'off by default; on = this provider offers Mix pools and declares its limits in the registry record (0.97.0: slice 1 — declared only)'),
    row('Tatara', 'sizes', 'TATARA_SIZES', (tatara.settings().sizes || []).join(', '), 'sats', 'on-chain → on-chain pools'),
    row('Tatara', 'channel pools', 'TATARA_CHANNEL_POOLS / TATARA_CHANNEL_SIZES', tatara.settings().channel_pools ? ((tatara.settings().channel_sizes || []).join(', ') || 'on') : 'off', 'sats', tatara.settings().lnd_limits ? `sizes checked against LND's own limits ${tatara.settings().lnd_limits.min_chan_size}–${tatara.settings().lnd_limits.max_chan_size} sats (minchansize/maxchansize in TATARA_LND_CONF, LND's defaults where absent; 0.103.2)` : 'sizes are checked against LND\'s limits read from TATARA_LND_CONF (0.103.2)'),
    row('Tatara', 'people', 'TATARA_MIN_PEOPLE / TATARA_MAX_PEOPLE', tatara.settings().min_people + '–' + tatara.settings().max_people, '', 'LiJ pools are 3 to 6'),
    row('Tatara', 'relay', '', tatara.settings().relay || 'n/a', '', 'derived from PUBLIC_HTTPS_URL — the same tunnel, path /tatara/relay'),
    row('Tatara', 'public rooms', 'TATARA_PUBLIC_ROOMS / TATARA_PUBLIC_RELAY / TATARA_ROOM_WINDOW_S', tatara.settings().public_rooms ? `on · ${tatara.settings().public_relay} · ${tatara.settings().room_window_s} s` : 'off', '', '0.106.0 (Phase 2b): a size with seats waiting but fewer than the minimum gets a room on the public Joinstr relay, N = the minimum; the LIJOX pool wins if the list fills by itself before a stranger is in. Rooms now: ' + ((tatara.rooms && tatara.rooms()) || []).map((r) => `${r.size} sats ${r.phase} (${r.strangers} stranger(s), ${r.registered} registered, ${r.ends_in_s} s)`).join(' · ')),
    row('Lease', 'enabled', 'LEASE_ENABLE', Ls.enabled, '', ''),
    row('Lease', 'dry run', 'LEASE_DRY_RUN', Ls.dry_run, '', 'true = logs would_close, never closes'),
    row('Lease', 'silence before close', 'LEASE_DAYS', Ls.days, 'days', 'per-channel ttl overrides it (lease state)'),
    row('Lease', 'cycle', 'LEASE_CYCLE_MINUTES', Ls.cycle_minutes, 'min', 'a close lands within one cycle of the ttl'),
    row('Lease', 'session gap', 'LEASE_SESSION_GAP_MIN', Math.round(LEASE_SESSION_GAP_MS / 60000), 'min', 'contact after this much silence = a new session (one write, one log line)'),
    row('Lease', 'exclusions', '', Object.values(leaseExclude.chan_points || {}).filter((v) => v && v.excluded).length + ' from console' + (Ls.exclude.length ? ' + ' + Ls.exclude.length + ' from .env' : ''), '', leaseExclude.saved_at ? 'list saved' : 'list NEVER saved — the lease closes nothing'),
    row('Lease', 'lncli command', 'LEASE_LNCLI', Ls.lncli, '', 'the box\'s admin lncli, used only by the lease close'),
    row('Registry', 'registries', 'LIJOX_REGISTRIES', CONFIG.registries.join(', ') || '(none — registry-free)', '', CONFIG.registries.length > 1 ? 'every write goes to each door; the first is read' : ''),   // 0.118.0 (Phase C)
    row('Registry', 're-register every', 'LIJOX_REGISTER_EVERY_HOURS', registryStatus.every_h, 'h', 'the registry marks a record stale after 24 h without one'),
    row('Registry', 'advertised name', 'NODE_NAME', N.name, '', ''),
    row('Registry', 'advertised host', 'NODE_HOST', N.host, '', 'Tor or clearnet URI for peers'),
    row('Registry', 'filter server', 'LIJOX_FILTER_URL', CONFIG.public.filter_url || '(none — wallets read the default)', '', filterStatus.note),   // 0.87.0
    row('Front doors', 'API port', 'ADAPTER_PORT', CONFIG.adapter.port, '', ''),
    row('Front doors', 'WS proxy port', 'WS_PROXY_PORT', CONFIG.adapter.ws_port, '', ''),
    row('Front doors', 'public HTTPS', 'PUBLIC_HTTPS_URL', CONFIG.public.https_url, '', ''),
    row('Front doors', 'public WSS', 'PUBLIC_WSS_URL', CONFIG.public.wss_url, '', ''),
    row('Front doors', 'reach (route 1)', 'PUBLIC_REACH', CONFIG.public.reach || '(unset — registered as cloudflare)', 'cloudflare', (routesStatus.notes[0] || '')),   // 0.108.0
    ...((CONFIG.public.routes_extra || []).map((x) => row('Front doors', 'route ' + x.n, 'ROUTE_' + x.n + '_*', (x.reach || '?') + ' · ' + (x.https_url || '?') + ' · ' + (x.wss_url || '?') + (x.filter_url ? ' · ' + x.filter_url : ''), '', (routesStatus.notes.find((n) => n.indexOf('route ' + x.n) >= 0 || n.indexOf('ROUTE_' + x.n) >= 0) || '')))),
    row('Front doors', 'allowed origins', 'WS_ALLOWED_ORIGINS', E.WS_ALLOWED_ORIGINS || '(default)', '', ''),
    row('Console', 'port', 'CONSOLE_PORT', E.CONSOLE_PORT || 7004, '', 'loopback + Tailscale only'),
    row('Console', 'session', 'CONSOLE_SESSION_HOURS', E.CONSOLE_SESSION_HOURS || 12, 'h', ''),
    row('Console', 'Tailscale bind', 'CONSOLE_TAILSCALE', E.CONSOLE_TAILSCALE || 'true', '', ''),
    row('Secrets', 'route token (published)', 'ADAPTER_SECRET', E.ADAPTER_SECRET ? 'set' : 'unset', '', 'a capability token every wallet receives via the registry — not an admin secret'),
    row('Secrets', 'LND macaroon', 'LIJ_ADAPTER_MACAROON_HEX', E.LIJ_ADAPTER_MACAROON_HEX ? 'set' : 'unset', '', 'least-privilege bake (MACAROON.md)'),
    row('Secrets', 'console TOTP', 'CONSOLE_TOTP_SECRET', E.CONSOLE_TOTP_SECRET ? 'set' : 'unset', '', ''),
    row('Secrets', 'VAPID (web push)', 'VAPID_PRIVATE_KEY', E.VAPID_PRIVATE_KEY ? 'set' : 'unset', '', ''),
    row('Paths', 'data dir', 'LIJ_DATA_DIR', DATA_DIR, '', 'registries, tapes, lease state, notes, PL'),
    row('Paths', 'LND REST', 'LND_ENDPOINT', (CONFIG.lnd && CONFIG.lnd.endpoint) || '', '', ''),
    row('Paths', 'LND REST certificate', 'LND_REST_CA_PATH', (CONFIG.lnd && CONFIG.lnd.rest_ca_path) || '(empty — not checked)', '', 'checked against this file when set (0.95.0)'),
  ];
  return rows;
}

// ── 0.71.0: the console's snapshot — what the panes show, assembled here so the
// console module knows nothing about the adapter's internals. Balances and
// channels from LND's REST API; wallets from the LNURL registry; leases, loops,
// registry status and backup legs from this process. Tor/clearnet per peer from
// listpeers' address.
async function consoleSnapshot() {
  const fs = require('fs');
  const [info, chans, peers, pending, wb, txsAll] = await Promise.all([
    lndGet('/v1/getinfo').catch(() => ({})),
    lndGet('/v1/channels').catch(() => ({ channels: [] })),
    lndGet('/v1/peers').catch(() => ({ peers: [] })),
    lndGet('/v1/channels/pending').catch(() => ({})),
    lndGet('/v1/balance/blockchain').catch(() => ({})),
    lndGet('/v1/transactions').catch(() => ({})),
  ]);
  // 0.73.4 (DP): "opened on" — the funding transaction's timestamp from the wallet's
  // chain history (needs GetTransactions in the macaroon); otherwise the block the
  // short channel id points at (an alias scid — zero-conf — carries no block).
  const txTime = {};
  for (const t of ((txsAll && txsAll.transactions) || [])) txTime[t.tx_hash] = Number(t.time_stamp) * 1000;
  // 0.71.2: channel balances are summed from ListChannels — ChannelBalance is not in
  // the URI-level macaroon (bake-permissions.json), so 0.71.0/0.71.1 showed 0/0.
  let sumLocal = 0, sumRemote = 0, sumUnsettled = 0;
  for (const c of (chans.channels || [])) { sumLocal += Number(c.local_balance || 0); sumRemote += Number(c.remote_balance || 0); sumUnsettled += Number(c.unsettled_balance || 0); }
  // 0.73.4/0.73.5: the old console's Principles 1 & 2 (DP, v0.5) — metrics only, no target (DP).
  // From the LSP's seat: wallet OUTBOUND = the wallets' spendable = remote on wallet
  // channels; wallet INBOUND = the wallets' receive room = local on wallet channels;
  // ext OUT = local on non-wallet channels (what the LSP can push to the network);
  // ext IN = remote on non-wallet channels. P1 cover = ext_out / wallet_out;
  // P2 cover = ext_in / wallet_in. ALL channels, as the old console did — 0.73.5 counted
  // active ones only, and wallet channels are inactive whenever the phone is closed,
  // so the wallet side summed to 0 and both covers read n/a (DP, 2026-09-10).
  const pr = { wallet_out: 0, wallet_in: 0, ext_out: 0, ext_in: 0, wallet_n: 0, ext_n: 0, wallet_active: 0, ext_active: 0 };
  for (const c of (chans.channels || [])) {
    if (c.active) { if (leaseIsWalletPeer(c.remote_pubkey)) pr.wallet_active++; else pr.ext_active++; }
    if (leaseIsWalletPeer(c.remote_pubkey)) { pr.wallet_out += Number(c.remote_balance || 0); pr.wallet_in += Number(c.local_balance || 0); pr.wallet_n++; }
    else { pr.ext_out += Number(c.local_balance || 0); pr.ext_in += Number(c.remote_balance || 0); pr.ext_n++; }
  }
  pr.p1_cover = pr.wallet_out ? pr.ext_out / pr.wallet_out : null;
  pr.p2_cover = pr.wallet_in ? pr.ext_in / pr.wallet_in : null;
  // 0.74.5 (DP): the old console's top boxes — Treasury, On-chain, Can send, Can receive,
  // Top inbound peer (the routing-fee box is PL's now and was left out on purpose).
  let localActive = 0, remoteActive = 0, nActive = 0, extInActive = 0, top = null;
  for (const c of (chans.channels || [])) {
    if (!c.active) continue;
    nActive++; localActive += Number(c.local_balance || 0); remoteActive += Number(c.remote_balance || 0);
    if (!leaseIsWalletPeer(c.remote_pubkey)) { const r = Number(c.remote_balance || 0); extInActive += r; if (!top || r > top.sats) top = { pubkey: c.remote_pubkey, alias: c.peer_alias || '', label: (consoleNotes.wallets[c.remote_pubkey] || {}).label || '', sats: r }; }
  }
  const onchainTotal = Number(wb.confirmed_balance || 0) + Number(wb.unconfirmed_balance || 0);
  // 0.120.4 (DP 11-03 13:01): the float wallet (Bitcoin Core, Lightning pays on-chain) — its own box, and inside Treasury
  const fl = (() => { try { const f = onchainPay.summary().float; return (f && f.ok) ? { sats: Number(f.balance_sats || 0), unconfirmed: Number(f.unconfirmed_sats || 0), probed_at: f.probed_at || 0 } : null; } catch (_) { return null; } })();
  const floatTotal = fl ? fl.sats + fl.unconfirmed : 0;
  const boxes = {
    treasury: sumLocal + onchainTotal + floatTotal, onchain_total: onchainTotal, anchor_reserve: Number(wb.reserved_balance_anchor_chan || 0), float: fl,
    can_send: localActive, can_receive: remoteActive, n_active: nActive,
    top_inbound: top ? { alias: top.label || top.alias || top.pubkey.slice(0, 12) + '…', sats: top.sats, pct: extInActive ? top.sats / extInActive : 0 } : null,
  };
  const peerAddr = {};
  for (const p of (peers.peers || [])) peerAddr[p.pub_key] = p.address || '';
  // 0.74.0: LND's ACTUAL fee policy on wallet channels, read-only (GetChanInfo), so the
  // advertised numbers on the settings report can be checked against what is charged.
  const lndPolicy = { checked: 0, matches: 0, mismatches: [], error: '' };
  try {
    const own = String(info.identity_pubkey || '').toLowerCase();
    const walletChans = (chans.channels || []).filter((c) => leaseIsWalletPeer(c.remote_pubkey) && c.chan_id && String(c.chan_id) !== '0').slice(0, 12);
    for (const c of walletChans) {
      const ci = await lndGet('/v1/graph/edge/' + c.chan_id).catch(() => null);
      if (!ci || !ci.node1_policy) continue;
      const pol = String(ci.node1_pub || '').toLowerCase() === own ? ci.node1_policy : ci.node2_policy;
      if (!pol) continue;
      lndPolicy.checked++;
      const base = Number(pol.fee_base_msat || 0), ppm = Number(pol.fee_rate_milli_msat || 0);
      if (base === CONFIG.lsps2.base_fee_msat && ppm === CONFIG.lsps2.fee_ppm) lndPolicy.matches++;
      else lndPolicy.mismatches.push({ chan_id: String(c.chan_id), base_msat: base, ppm });
    }
  } catch (e) { lndPolicy.error = String(e && e.message || e).slice(0, 80); }
  const walletPubkeys = new Set(Object.values(lnurlpRegistry).map((r) => r && r.client_pubkey).filter(Boolean));
  const nowMs = Date.now();
  const channels = (chans.channels || []).map((c) => {
    const lease = leaseState.channels && leaseState.channels[c.channel_point];
    let leaseTxt = '';
    if (lease && lease.last_seen_ms) {
      // 0.71.1: the effective ttl is the channel's own or the global default —
      // ttl_days is null by default, which 0.71.0 read as 0 ("past ttl" everywhere).
      const daysLeft = leaseTtlDays(lease) - (nowMs - lease.last_seen_ms) / 86400000;
      leaseTxt = (daysLeft > 0 ? Math.floor(daysLeft) + ' d left' : 'past ttl') + (!(CONFIG.lease && CONFIG.lease.enabled) ? ' (lease off)' : (CONFIG.lease.dry_run ? ' (dry run)' : ''));
    }
    return {
      remote_pubkey: c.remote_pubkey, alias: c.peer_alias || '', address: peerAddr[c.remote_pubkey] || '',
      capacity: Number(c.capacity), local_balance: Number(c.local_balance), remote_balance: Number(c.remote_balance),
      active: !!c.active, private: !!c.private, pending_htlcs: (c.pending_htlcs || []).length,
      wallet: leaseIsWalletPeer(c.remote_pubkey), lease: leaseTxt, excluded: leaseIsExcluded(c.channel_point), channel_point: c.channel_point,
      lease_ttl_days: lease ? leaseTtlDays(lease) : CONFIG.lease.days, lease_override_days: (lease && typeof lease.ttl_days === 'number' && lease.ttl_days > 0) ? lease.ttl_days : null,   // 0.111.0
      last_seen_ms: lease ? (lease.last_seen_ms || 0) : 0, last_source: lease ? (lease.last_source || '') : '',
      opened_ms: txTime[String(c.channel_point || '').split(':')[0]] || 0,
      opened_block: (() => { try { const h = Number(BigInt(c.chan_id || '0') >> 40n); return (h > 0 && h < 8000000) ? h : 0; } catch (_) { return 0; } })(),
      initiator: !!c.initiator,
      note: (consoleNotes.channels[c.channel_point] || {}).text || '', label: (consoleNotes.wallets[c.remote_pubkey] || {}).label || '',
    };
  }).sort((a, b) => {   // 0.73.3 (DP): the LiJ wallet channels together first, then the peer-node/LSP channels; within each group by peer, then by channel — a wallet's channels sit next to each other
    if (a.wallet !== b.wallet) return a.wallet ? -1 : 1;
    if (a.remote_pubkey !== b.remote_pubkey) {
      const la = (a.label || a.alias || a.remote_pubkey).toLowerCase(), lb = (b.label || b.alias || b.remote_pubkey).toLowerCase();
      if (la !== lb) return la < lb ? -1 : 1;
      return a.remote_pubkey < b.remote_pubkey ? -1 : 1;
    }
    return a.channel_point < b.channel_point ? -1 : a.channel_point > b.channel_point ? 1 : 0;
  });
  // 0.71.1: "first seen" = the name's registration; "last heard" = the newest
  // lease stamp for that wallet's channel(s) (the lease loop stamps a channel
  // whenever its peer is connected), or its newest hold/settle.
  const heardByPeer = {};
  for (const rec of Object.values((leaseState && leaseState.channels) || {})) if (rec && rec.peer && rec.last_seen_ms) heardByPeer[rec.peer] = Math.max(heardByPeer[rec.peer] || 0, rec.last_seen_ms);
  const wallets = [];
  const remoteByPeer = {};   // 0.74.3: the wallet's side of its channel(s)
  for (const c of (chans.channels || [])) remoteByPeer[c.remote_pubkey] = (remoteByPeer[c.remote_pubkey] || 0) + Number(c.remote_balance || 0);
  for (const [name, rec] of Object.entries(lnurlpRegistry)) {
    if (!rec) continue;
    const entries = rec.entries || [];
    let act = 0; for (const e of entries) { if (e && e.accepted_at > act) act = e.accepted_at; if (e && e.settled_at > act) act = e.settled_at; }
    wallets.push({ pubkey: rec.client_pubkey || '', name, holds: entries.filter((e) => e && e.status === 'accepted').length, hashes: entries.length, first_seen_ms: rec.created || 0, last_heard_ms: Math.max(heardByPeer[rec.client_pubkey] || 0, act, walletContactMs(rec.client_pubkey)), label: (consoleNotes.wallets[rec.client_pubkey] || {}).label || '', remote_sats: remoteByPeer[rec.client_pubkey] === undefined ? null : remoteByPeer[rec.client_pubkey] });
  }
  // 0.77.1 (S46, DP 2026-09-14): the count stuck at the pay-code registry. A wallet that has a
  // channel here (JIT-opened, or registered in the LIJOX channel registry, or remembered by the
  // lease loop) but no pay code on this box was neither counted nor listed. Now every known
  // wallet peer gets a row -- pay code or not -- and the count is distinct over all of them.
  const knownPubkeys = new Set(wallets.map((w) => String(w.pubkey || '').toLowerCase()).filter(Boolean));
  const walletOnly = new Set();
  for (const k of leaseWalletPeers) walletOnly.add(k);
  try { for (const pk of registryChannelStore.byPubkey.keys()) walletOnly.add(String(pk).toLowerCase()); } catch (_) {}
  for (const c of (chans.channels || [])) if (leaseIsWalletPeer(c.remote_pubkey)) walletOnly.add(String(c.remote_pubkey).toLowerCase());
  const firstOpen = {};
  for (const c of channels) { const k = String(c.remote_pubkey || '').toLowerCase(); if (c.opened_ms && (!firstOpen[k] || c.opened_ms < firstOpen[k])) firstOpen[k] = c.opened_ms; }
  // 0.78.1 (DP, console screenshot): a wallet with two pay codes listed twice, each copy
  // repeating its recovery sub-row — one row per wallet now; the names share the cell.
  {
    const byPk = new Map();
    for (const w of wallets) {
      const k = String(w.pubkey || '').toLowerCase();
      const g = byPk.get(k);
      if (!g) { byPk.set(k, Object.assign({}, w, { pubkey: k })); continue; }
      g.name = [g.name, w.name].filter(Boolean).join(' \u00b7 ');
      g.holds += w.holds; g.hashes += w.hashes;
      g.first_seen_ms = Math.min(g.first_seen_ms || Infinity, w.first_seen_ms || Infinity); if (!isFinite(g.first_seen_ms)) g.first_seen_ms = 0;
      g.last_heard_ms = Math.max(g.last_heard_ms || 0, w.last_heard_ms || 0);
    }
    wallets.length = 0; for (const g of byPk.values()) wallets.push(g);
  }
  for (const k of walletOnly) {
    if (!k || knownPubkeys.has(k)) continue;
    knownPubkeys.add(k);
    wallets.push({ pubkey: k, name: '', holds: 0, hashes: 0, first_seen_ms: firstOpen[k] || 0, last_heard_ms: Math.max(heardByPeer[k] || 0, walletContactMs(k)), label: (consoleNotes.wallets[k] || {}).label || '', remote_sats: remoteByPeer[k] === undefined ? null : remoteByPeer[k], channel_only: true });
  }
  const walletCount = knownPubkeys.size;   // distinct by pubkey -- a wallet with several pay codes counts once; a wallet with only a channel counts too (0.77.1)
  // 0.71.1: unconfirmed on-chain — the wallet's 0-conf transactions and LND's
  // pending sweeps. Needs GetTransactions / PendingSweeps in the macaroon;
  // without them the pane says so instead of guessing.
  const unconfirmed = {};
  const txTimeMs = {};   // 0.153.0: the time LND holds for each transaction of its wallet's list — a pending sweep's "since" is the time of the transaction that made the coin it sweeps
  try {
    const tx = await lndGet('/v1/transactions');
    if (tx && tx.transactions) {
      for (const t of tx.transactions) { const ms = Number(t.time_stamp) * 1000; if (t.tx_hash && ms > 0) txTimeMs[String(t.tx_hash).toLowerCase()] = ms; }
      const zero = tx.transactions.filter((t) => Number(t.num_confirmations) === 0);
      // 0.78.1 (DP): LND's wallet keeps every transaction it PUBLISHES — a wallet's own tx
      // broadcast through this node (lij-broadcast:*), a force close whose LSP share the sweeper
      // owns — and never marks the ones with none of its outputs mined. They sit at 0 conf in its
      // list for good though they confirmed long ago. Only transactions that move this node's
      // funds are listed; the rest are counted.
      const mine = zero.filter((t) => Number(t.amount) !== 0 || Number(t.total_fees) > 0);
      unconfirmed.txs = mine.map((t) => ({ txid: t.tx_hash, amount: Number(t.amount), fee: Number(t.total_fees), label: t.label || '', time_ms: Number(t.time_stamp) * 1000 }));
      unconfirmed.published_for_others = zero.length - mine.length;
    }
    else unconfirmed.error = 'GetTransactions: ' + JSON.stringify(tx).slice(0, 120);
  } catch (e) { unconfirmed.error = 'GetTransactions: ' + e.message; }
  try {
    const sw = await lndGet('/v2/wallet/sweeps/pending');
    if (sw && sw.pending_sweeps) unconfirmed.sweeps = sw.pending_sweeps.map((x) => ({ outpoint: ((x.outpoint || {}).txid_str || '') + ':' + ((x.outpoint || {}).output_index || 0), amount: Number(x.amount_sat), kind: x.witness_type || '', fee_rate: x.sat_per_vbyte || x.requested_sat_per_vbyte || '', tries: x.broadcast_attempts || 0, since_ms: txTimeMs[String((x.outpoint || {}).txid_str || '').toLowerCase()] || 0 }));   // 0.153.0: since_ms — 0 when LND's list does not hold the coin's transaction
  } catch (_) {}
  if (unconfirmed.error && !unconfirmed.sweeps) unconfirmed.error += ' — add lnrpc.Lightning/GetTransactions and walletrpc.WalletKit/PendingSweeps to the macaroon (MACAROON.md) to see this pane';
  const pend = [];
  for (const [kind, key] of [['opening', 'pending_open_channels'], ['closing', 'pending_closing_channels'], ['force-closing', 'pending_force_closing_channels'], ['waiting close', 'waiting_close_channels']]) {
    for (const x of (pending[key] || [])) { const ch = x.channel || {}; pend.push({ kind, remote_pubkey: ch.remote_node_pub || '', capacity: Number(ch.capacity || 0), channel_point: ch.channel_point || '', closing_txid: String(x.closing_txid || ''), limbo: Number(x.limbo_balance || 0) }); }   // 0.119.3 (item 5): the closing txid (closing, force-closing and waiting-close rows carry one) and the limbo balance
  }
  const backups = {};
  const SCB_DIR = process.env.LIJ_SCB_STATE_DIR || '/var/lib/lij-scb';
  // 0.121.0 (S66 Wed 2026-11-04, DP's item 2 — "what is being backed up should be listed"): the kit's two legs ship LND's
  // channel.backup, the STATIC channel backup — every channel's point and peer, enough to get the funds back by a force
  // close from each peer after a disaster; not balances, not keys. The local leg runs on every change of the file (and
  // whatever else LND writes in that folder) and once a day; the cloud leg once a day, shipping only when the file's
  // hash changed. Each run stamps ok — so "ok 6 min ago" was a RUN, not a shipment; the leg's last-sha file is written
  // only when a shipment happened, and its time is the last shipment.
  const LEG_WORDS = { local: 'the LAN box \u2014 on every change of the file, and once a day', cloud: 'the worker \u2014 once a day, only when the file changed' };
  for (const leg of ['local', 'cloud']) {
    try {
      const st = JSON.parse(fs.readFileSync(`${SCB_DIR}/status-${leg}.json`, 'utf8'));
      let shipped = 0; try { shipped = Math.round(fs.statSync(`${SCB_DIR}/${leg}.last-sha`).mtimeMs); } catch (_) {}
      backups[leg] = { ok: st.ok !== false, at_ms: (st.last_ok || st.last_attempt || 0) * 1000, stale: !st.last_ok || (nowMs / 1000 - st.last_ok) > 26 * 3600, note: st.err || '', shipped_ms: shipped, where: LEG_WORDS[leg] };
    } catch (_) {}
  }
  try {
    const scbFile = process.env.LIJ_SCB_FILE || `${os.homedir()}/.lnd/data/chain/bitcoin/mainnet/channel.backup`;
    const sst = fs.statSync(scbFile); const buf = fs.readFileSync(scbFile);
    backups.what = { file: scbFile, bytes: sst.size, changed_ms: Math.round(sst.mtimeMs), sha256: crypto.createHash('sha256').update(buf).digest('hex'), channels: (chans.channels || []).length,
      words: 'LND\u2019s static channel backup \u2014 every channel\u2019s point and peer, enough to recover the funds by a force close from each peer after a disaster; not balances, not keys' };
  } catch (e) { backups.what = { error: 'channel.backup not readable here (' + (e && e.code ? e.code : 'error') + ') \u2014 set LIJ_SCB_FILE' }; }
  // 0.123.0 (S66 Wed 2026-11-04, the box recovery v0.1 — DP's rulings): THE STATE KIT — the box's own state (the float
  // wallet's keys, this adapter's env and state files, bitcoin.conf, the tunnel, the units) in one age-encrypted archive a
  // day, shipped by the same two legs (the wallet repo's ops/um890-scb/lij-state-kit.sh, a daily timer); its manifest and
  // the two status files are read from the SCB state folder. null = the kit has never run on this box.
  backups.state = readStateKit(SCB_DIR, nowMs);
  const loops = {};
  for (const [name, v] of Object.entries(loopStamps)) loops[name] = { last: v.last || 0, period_ms: v.period_ms, stale: !v.last || (nowMs - v.last) > Math.max(5 * v.period_ms, 120000) };
  let tapes = 0, lastTape = 0;
  try { for (const f of fs.readdirSync(TAPES_DIR)) { tapes++; const t = parseInt(f.split('-')[0], 10); if (t > lastTape) lastTape = t; } } catch (_) {}
  const pendingOpenLocal = (pending.pending_open_channels || []).reduce((a, x) => a + Number((x.channel || {}).local_balance || 0), 0);
  // 0.119.3 (DP's item 6): the money that is not yet settled anywhere — unconfirmed on-chain, in flight in channels,
  // the local side of opens still confirming, and the limbo of closes in progress (LND's total over every closing channel)
  const limbo = Number(pending.total_limbo_balance || 0);
  const pendingBox = { total: Number(wb.unconfirmed_balance || 0) + sumUnsettled + pendingOpenLocal + limbo, onchain_unconfirmed: Number(wb.unconfirmed_balance || 0), in_flight: sumUnsettled, opening: pendingOpenLocal, closing: limbo };
  boxes.pending = pendingBox;
  return {
    node: { alias: info.alias, pubkey: info.identity_pubkey, version: info.version, block_height: info.block_height, synced: !!info.synced_to_chain, synced_to_graph: info.synced_to_graph, num_peers: info.num_peers, num_active: info.num_active_channels, num_inactive: info.num_inactive_channels, num_pending: info.num_pending_channels, uris: info.uris || [] },
    balances: { onchain_confirmed: Number(wb.confirmed_balance || 0), onchain_unconfirmed: Number(wb.unconfirmed_balance || 0), local: sumLocal, remote: sumRemote, unsettled: sumUnsettled, pending_open_local: pendingOpenLocal, limbo, reserved_anchor: Number(wb.reserved_balance_anchor_chan || 0), principles: pr, boxes },   // 0.119.3: limbo
    // 0.71.2 (DP: "bring in the guardrail multipliers we set for the desktop" — the
    // [JIT] self-protection boot line, live): the scarcity multiplier and its inputs,
    // the per-wallet open ladder, the JIT sizing and the daily floor cap.
    guardrails: {
      live_mult_pct: scarcityMultPct(), onchain_confirmed: scarcityCache.confirmed, headroom: scarcityCache.headroom, refreshed_ms: scarcityCache.ts,
      reserve_floor_sats: CONFIG.lsps2.jit_min_onchain_reserve_sats, ramp_start_sats: CONFIG.lsps2.jit_scarcity_ramp_start_sats, max_mult_pct: CONFIG.lsps2.jit_scarcity_max_pct,
      ladder_sats: JIT_FEE_LADDER.slice(), grant: jitGrantTerms(), window_days: Math.round(JIT_WINDOW_MS / 86400000), floor_max_opens_per_day: JIT_FLOOR_MAX_OPENS_PER_DAY,   // 0.90.0: the ladder and the grant
      channel_min_sats: CONFIG.channel.min_sats, channel_size_sats: CONFIG.channel.size_sats, channel_max_sats: CONFIG.channel.max_sats,
      open_fee_min_sats: Math.round(CONFIG.lsps2.open_fee_min_msat / 1000), fee_ppm: CONFIG.node.fee_ppm, lease_days: CONFIG.lease.days, lease_enabled: !!(CONFIG.lease && CONFIG.lease.enabled), lease_dry_run: !!(CONFIG.lease && CONFIG.lease.dry_run), lease_cycle_min: CONFIG.lease.cycle_minutes,
      jit_guard: jitGuard.counts(),   // 0.104.0
      lease_list_saved_at: leaseExclude.saved_at || 0, lease_excluded: (chans.channels || []).filter((c) => leaseIsExcluded(c.channel_point)).length, lease_leased: (chans.channels || []).filter((c) => !leaseIsExcluded(c.channel_point) && c.remote_pubkey !== LEASE_WORLD_PEER).length,
    },
    channels, wallets, wallet_count: walletCount, pending: pend, unconfirmed, summary_note: consoleNotes.summary.text || '',
    delegate: (() => { try { return lijDelegate.report(); } catch (_) { return null; } })(),   // 0.77.0: the delegate rail's guardrails
    nwc: Object.assign({}, nwc.settings(), nwc.summary()),   // 0.86.0: connections, waiting requests, wakes today
    nwc_instant: nwcInstant.summary(),   // 0.155.0: answering at once — numbers and the reason when it is off; for the Console alone, never on /health
    not_inside: (() => { try { return formCounts.today(); } catch (_) { return null; } })(),   // 0.146.0: today's moved requests that came as web requests
    onchain_pay: (() => { try { return onchainPay.summary(); } catch (_) { return null; } })(),   // 0.120.0: the Float pane — the float, the open payments, the take-backs due, fees and chain costs
    merge: (() => { try { return merge.summary(); } catch (_) { return null; } })(),   // 0.159.0: the pane of merges — it shows, it does not act
    whole: (() => { try { return whole.summary(); } catch (_) { return null; } })(),   // 0.157.0: the pane of payments paid whole — it shows, it does not act
    tower: (() => { try { return towerReport(); } catch (_) { return null; } })(),   // 0.128.0
    jit_funding: (() => { try { return jitFunding.snapshot(); } catch (_) { return null; } })(),   // 0.124.0: the held fundings — the records, the counts, the key
    settings: settingsReport(), lnd_policy: lndPolicy,
    registry_records: (() => { const out = {}; try { for (const [pk, inner] of registryChannelStore.byPubkey) out[pk] = Array.from(inner.values()).map((r) => ({ channel_id: r.channel_id, funding: r.funding_txid + ':' + r.funding_vout, value_sat: r.channel_value_sat, close_height: r.close_height || null })); } catch (_) {} return out; })(),
    registry: { url: CONFIG.registry || '', urls: CONFIG.registries, doors: registryStatus.doors, last_ok: registryStatus.last_ok, last_error: registryStatus.last_error, next_ms: registryStatus.next_ms, every_h: registryStatus.every_h, https_url: CONFIG.public.https_url, wss_url: CONFIG.public.wss_url, filter: Object.assign({}, filterStatus), routes: routesStatus.routes, routes_notes: routesStatus.notes },   // 0.87.0: the filter server as last checked · 0.108.0: the routes as registered
    backups, loops, watchdog: !!process.env.NOTIFY_SOCKET,
    offer_hold: await (async () => { try { return Object.assign(await offerHold.pane(), { helper: offersLink.helperAsync() }); } catch (_) { return null; } })(),   // 0.152.0: the hold at the payer's provider — its settings, what is held, what ended (information only)
    sent_watch: (() => { try { return sentWatch.report(); } catch (_) { return null; } })(),   // 0.133.0: HTLCs near the block at which a channel goes on-chain; sent payments settled or failed here for offline wallets
    jit_now: jitNowMemory(),   // 0.111.0: the live promises, aggregating sets and held payments (was the public /health/jit)
    deliver_opening: [...deliverOpening.entries()].map(([pk, o]) => ({ wallet: pk.slice(0, 16), size_sats: o.sizeSats, tag: o.tag, age_s: Math.round((Date.now() - o.at) / 1000), after_deadline: !!o.deadline })),   // 0.117.0 (F21)
    inflight_parked: [...jitInflight.values()].map((r) => ({ hash: r.hash.slice(0, 16), circuits: r.circuits.length, kind: r.kind, age_s: Math.round((Date.now() - r.at) / 1000), fail_by: r.auto_fail_height ? r.auto_fail_height - JIT_INFLIGHT_HEADROOM_BLOCKS : null })),   // 0.114.0 (F1)
    routing_reports: { received: routeReports.received, imported: routeReports.imported, refused: routeReports.refused, cap_per_hour: ROUTE_REPORT_MAX_PAIRS_PER_HOUR, handouts_remembered: routeHandouts.size, last: routeReports.last.slice(-10) },   // 0.113.0 (S63): the wallets' routing reports and what went into LND
    lease: (() => { const r = leaseStatusReport(); delete r.channels; return r; })(),   // 0.111.0: the lease's figures (was the public /lease/status; the per-channel rows ride the channels) uptime_s: Math.round(process.uptime()), tapes, last_tape_ms: lastTape, tape_store: tapeStoreReport(),
  };
}

// ── HTTP Server ───────────────────────────────────────────────────────────────

function authOk(req) {
  // v0.8: accept secret via either x-adapter-secret (other adapter routes) or
  // grpc-metadata-macaroon (Phase 10b wallet code already sends this for
  // route queries). Header names are lowercased by Node's http parser.
  const secret = CONFIG.adapter.secret;
  return (
    (req.headers['x-adapter-secret']        || '') === secret ||
    (req.headers['grpc-metadata-macaroon']  || '') === secret
  );
}

// 0.105.2 (S59 security review, M2): the client's address for the per-IP limiters. Cloudflare's edge sets cf-connecting-ip
// (it fronts the tunnel and strips what a client sent); otherwise the socket's own address — x-forwarded-for is trusted
// only when the operator says the front proxy overwrites it (TRUST_FORWARDED_FOR=true), and then its LAST hop. It used
// to take x-forwarded-for verbatim, so a client could name a fresh "IP" per request and walk past every limiter.
const TRUST_XFF = String(process.env.TRUST_FORWARDED_FOR || '').toLowerCase() === 'true';
function getClientIp(req) {
  const cf = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cf) return cf;
  if (TRUST_XFF) { const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean); if (xff.length) return xff[xff.length - 1]; }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function jsonResponse(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function errResponse(res, msg, status = 400) {
  jsonResponse(res, { error: msg }, status);
}

// 0.105.2 (S59 security review, H1): a body is buffered only up to `maxBytes` (256 KB unless the route says otherwise —
// the pool backup takes 2 MB); past it the request is destroyed and the body refused. It used to buffer without limit.
const READ_BODY_MAX = 256 * 1024;
function readBody(req, maxBytes) {
  const cap = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : READ_BODY_MAX;
  return new Promise((resolve, reject) => {
    let body = '', size = 0, over = false;
    req.on('data', chunk => {
      if (over) return;
      size += chunk.length;
      if (size > cap) { over = true; body = ''; try { req.destroy(); } catch (_) {} reject(new Error('Body too large')); return; }
      body += chunk;
    });
    req.on('end', () => {
      if (over) return;
      try {
        const parsed = body ? JSON.parse(body) : {};
        // 0.73.0: any POST that names its wallet is proof of life for the lease
        if (parsed && typeof parsed.client_pubkey === 'string') leaseTouch(parsed.client_pubkey, 'api:' + String(req.url || '').split('?')[0]);
        try { checkCameAsWeb(req, parsed); } catch (_) {}   // 0.146.0: one of the five checks that came as a web request is counted with its wallet
        resolve(webFormLib.carry(req, parsed));   // 0.138.0: a body from a request that came inside a connection carries that connection's key
      }
      catch (e) { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

// v0.19: build the LIJOX registry router. Takes our existing helpers as
// dependencies so handlers use the same response shapes as the rest of the
// adapter (jsonResponse/errResponse + readBody for body parsing).
const registryRouter = makeRegistryRouter({
  nonceStore:   registryNonceStore,
  channelStore: registryChannelStore,
  jsonResponse,
  errResponse,
  readBody,
  callerOf: webFormLib.callerOf,   // 0.144.0: a channel record that came inside a connection is stored under that connection's key (lijox.channel_record)
});

// ── CORS handling (v0.9) ──────────────────────────────────────────────────────
// Browser-based wallets call HTTP endpoints cross-origin
// and need CORS preflight + headers. Origins from HTTP_ALLOWED_ORIGINS env var.

const HTTP_ALLOWED_ORIGINS = (process.env.HTTP_ALLOWED_ORIGINS
  || process.env.WS_ALLOWED_ORIGINS || '')  // v0.47: falls back to the WS origin list; REQUIRED via WS_ALLOWED_ORIGINS
  .split(',').map(s => s.trim()).filter(Boolean);

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && HTTP_ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin',  origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Adapter-Secret, Grpc-Metadata-Macaroon');
    res.setHeader('Access-Control-Max-Age',       '86400');
    res.setHeader('Vary',                         'Origin');
  }
}

// ═════════════════════════════════════════════════════════════════════
// v0.21 LEASE — connection-based channel expiry (the Line-3 lease).
// last_seen = the most recent cycle in which this channel's peer held an
// authenticated connection. Expiry fires an LSP force-close via stock
// lncli: REST CloseChannel is a streaming RPC and the REST gateway hangs
// on streams in this LND build (see CONFIG.lnd comment); a gRPC helper in
// lnd-grpc.js is the future refinement. State survives restarts
// (lease-state.json); every decision appends to lease-log.ndjson.
// POST /lease/ttl (per-channel override) is THE hook the future
// PAID-EXTENSION flow calls after payment — v1 auth is the adapter
// secret; the fuller build fronts it with an order+invoice flow that
// lands on this same setter.
const leaseFs = require('fs');
// ── 0.72.3 (DP asked "are we certain the lease only impacts wallets?" — it was NOT:
// the cycle walked EVERY channel in listchannels — exchange peers, routing peers,
// the Umbrel — skipping only LEASE_WORLD_PEER and LEASE_EXCLUDE_CHANPOINTS; the dry
// run was the only protection). The lease now considers a channel ONLY when its
// peer is a known LiJ wallet: a pubkey this adapter opened a JIT channel to
// (persisted here, survives restarts), or one that registered a pay-code pool
// (lnurlpRegistry), or one holding a live LSPS2 promise. Everything else is
// skipped and logged once per boot as skip_non_wallet.
const LEASE_WALLETS_PATH = process.env.LEASE_WALLETS_PATH || require('path').join(DATA_DIR, 'lease-wallet-peers.json');
let leaseWalletPeers = new Set();
try { leaseWalletPeers = new Set(JSON.parse(require('fs').readFileSync(LEASE_WALLETS_PATH, 'utf8')).map((k) => String(k).toLowerCase())); } catch (_) {}
function leaseRememberWalletPeer(pubkey) {
  const k = String(pubkey || '').toLowerCase();
  if (!/^0[23][0-9a-f]{64}$/.test(k) || leaseWalletPeers.has(k)) return;
  leaseWalletPeers.add(k);
  try { require('fs').writeFileSync(LEASE_WALLETS_PATH, JSON.stringify([...leaseWalletPeers])); } catch (e) { console.error('[LEASE] wallet-peer file write failed: ' + e.message); }
}
function leaseIsWalletPeer(pubkey) {
  const k = String(pubkey || '').toLowerCase();
  if (leaseWalletPeers.has(k)) return true;
  for (const rec of Object.values(lnurlpRegistry)) if (rec && String(rec.client_pubkey || '').toLowerCase() === k) return true;
  for (const pr of promiseByPaymentHash.values()) if (pr && String(pr.client_pubkey || '').toLowerCase() === k) return true;
  return false;
}
// ── 0.72.4 (DP RULED, 2026-09-08: "I would rather have a safe list of what is
// EXCLUDED from the lease, rather than the reverse. I know with whom I have
// channels open."): the lease considers every channel EXCEPT the ones on the
// operator's exclusion list — set and saved from the console, per instance,
// in DATA_DIR/lease-exclude.json (gitignored; never shared). Until the operator
// has SAVED the list at least once, the lease closes nothing (it behaves as a
// dry run and logs exclusion_list_unsaved once per boot): an unset list is not
// consent. The wallet-peer recognition above is used for LABELS only.
const LEASE_EXCLUDE_PATH = process.env.LEASE_EXCLUDE_PATH || require('path').join(DATA_DIR, 'lease-exclude.json');
let leaseExclude = { version: 1, saved_at: 0, chan_points: {} };   // cp -> { excluded: bool, peer, note, set_at }
try { const j = JSON.parse(require('fs').readFileSync(LEASE_EXCLUDE_PATH, 'utf8')); if (j && j.chan_points) leaseExclude = Object.assign({ version: 1, saved_at: 0, chan_points: {} }, j); } catch (_) {}
function leaseExcludeSave() {
  leaseExclude.saved_at = Date.now();
  require('fs').writeFileSync(LEASE_EXCLUDE_PATH, JSON.stringify(leaseExclude, null, 1));
}
function leaseIsExcluded(cp) {
  if (CONFIG.lease.exclude.includes(cp)) return true;                       // .env list still honoured
  const e = leaseExclude.chan_points[cp];
  return !!(e && e.excluded);
}
function leaseListSaved() { return !!leaseExclude.saved_at; }
let leaseUnsavedLogged = false;
// ── 0.73.0 (DP RULED 2026-09-08: "any contact" is liveliness; measure it when the
// wallet ACTS, not when the adapter happens to look; write once per session):
// leaseTouch(pubkey, source) is called from every place a wallet identifies
// itself — every custom message a peer sends (the chain bridge), every POST body
// carrying client_pubkey (readBody), the GET routes that name a wallet, the JIT
// interceptor, the LNURL delivery, tapes. It stamps last_seen on every lease
// record with that peer, in memory. A SESSION starts when the previous stamp is
// older than LEASE_SESSION_GAP_MIN (10): that first touch persists the state and
// writes one `touch` line with its source; later touches in the session only
// move the in-memory stamp (the hourly cycle persists it anyway).
const LEASE_SESSION_GAP_MS = Math.max(1, parseFloat(process.env.LEASE_SESSION_GAP_MIN || '10')) * 60000;
// 0.121.0 (S66 Wed 2026-11-04, DP's item 1): THE ONE WARNING — this many days before the lease would close a channel, one push
// to its wallet; once per channel lifetime (the stamp lives on the lease record, which is born and pruned with the channel).
const LEASE_WARN_MS = Math.max(0.01, parseFloat(process.env.LEASE_WARN_DAYS || '2')) * 86400000;
const LEASE_WARN_PUSH_TTL_S = 2 * 86400;   // the push service keeps the warning two days — a phone that is off today may be on tomorrow
function leaseTouch(pubkey, source) {
  try {
    const k = String(pubkey || '').toLowerCase();
    walletContactTouch(k, source);   // 0.81.0: the wallet is heard whether or not a lease record exists for it
    if (!/^0[23][0-9a-f]{64}$/.test(k) || !leaseState || !leaseState.channels) return;
    const now = Date.now();
    let newSession = false, hit = false;
    for (const [cp, rec] of Object.entries(leaseState.channels)) {
      if (!rec || String(rec.peer || '').toLowerCase() !== k) continue;
      hit = true;
      if (!rec.last_seen_ms || now - rec.last_seen_ms > LEASE_SESSION_GAP_MS) { newSession = true; rec.last_source = source; }
      rec.last_seen_ms = now;
    }
    if (hit && newSession) { leaseSaveState(); leaseLog({ event: 'touch', peer: k.slice(0, 16), source }); }
  } catch (_) {}
}
// (0.72.5's 30-second presence poll is retired — with contact-driven stamps it is
// not a measure of anything; the hourly cycle still stamps peers that are merely
// connected, which is what a routing peer's "contact" looks like.)
// ── 0.72.5: LEASE PRESENCE LOOP. Every 30 s: one listpeers, and every lease record
// whose peer is connected gets last_seen_ms = now; persisted when anything moved.
// (0.72.2 put the stamp inside peersConnectedSet(), which the adapter only calls
// while HTLCs are pending for an offline wallet — so in ordinary conditions it never
// ran, and DP's channel stayed at 58 d through a day of use.) Runs whenever the
// adapter runs, lease enabled or not, so the stamps are true the day it is enabled.
let leasePresenceDirty = false;
async function leasePresenceTick() {
  stampLoop('lease_presence', 30000);
  try {
    const data = await lndGet('/v1/peers');
    const connected = new Set((data.peers || []).map((p) => String(p.pub_key || '').toLowerCase()));
    const now = Date.now();
    if (leaseState && leaseState.channels) {
      for (const rec of Object.values(leaseState.channels)) {
        if (rec && rec.peer && connected.has(String(rec.peer).toLowerCase())) { rec.last_seen_ms = now; leasePresenceDirty = true; }
      }
    }
    if (leasePresenceDirty) { leasePresenceDirty = false; leaseSaveState(); }
  } catch (_) { /* keep last known */ }
}
// (not scheduled since 0.73.0 — see leaseTouch above)
const LEASE_WORLD_PEER = (process.env.LEASE_WORLD_PEER || '').trim(); // v0.47: operator-set pubkey of a world conduit that must never be leased; empty = no exclusion
let leaseState = { version: 1, channels: {} }; // chan_point -> { last_seen_ms, ttl_days, peer }
let leaseTimer = null;
// ── 0.57.0 (a): LOOP STAMPS — every stamped loop marks its cycle so a
// silent multi-day stall can't hide (the lease was the only stamped loop
// while reconnect-poll — the one that delivers offline-held HTLCs — ran
// dark). stampLoop(name, periodMs) at the top of each tick; GET /ops/loops
// (item b, authOk-gated — NEVER /health) serves the aggregate.
const loopStamps = {};
function stampLoop(name, periodMs) {
  const e = loopStamps[name] || (loopStamps[name] = { count: 0, period_ms: periodMs, last: 0 });
  e.count += 1; e.last = Date.now(); e.period_ms = periodMs;
}
let leaseCycles = 0;
let leaseLastCycleAt = 0;

function leaseLoadState() {
  try {
    const raw = JSON.parse(leaseFs.readFileSync(CONFIG.lease.state_path, 'utf8'));
    if (raw && raw.channels) leaseState = raw;
  } catch (_) { /* first run: empty state */ }
}
function leaseSaveState() {
  try { leaseFs.writeFileSync(CONFIG.lease.state_path, JSON.stringify(leaseState, null, 1)); }
  catch (e) { console.error(`[Lease] state save failed: ${e.message}`); }
}
function leaseLog(entry) {
  try { leaseFs.appendFileSync(CONFIG.lease.log_path, JSON.stringify(Object.assign({ ts: new Date().toISOString() }, entry)) + '\n'); }
  catch (_) {}
}
function leaseTtlDays(rec) {
  return (rec && typeof rec.ttl_days === 'number' && rec.ttl_days > 0) ? rec.ttl_days : CONFIG.lease.days;
}
// 0.154.0: THE LEASE'S NEW START (lease-new-start.js). A request written on the box is taken once; the state file is
// copied first; a copy that cannot be made stops the change (nothing is changed without the copy); then every record's
// silence counts from now, a per-channel term shorter than the box's own is taken away, and the records are written.
// Nothing here closes a channel, asks LND anything or pays anything.
function leaseNewStartLook() {
  try {
    const NS = require('./lease-new-start');
    const rq = NS.takeRequest(DATA_DIR);
    if (!rq) return;
    const now = Date.now();
    let bak = '';
    try { bak = NS.backup(CONFIG.lease.state_path, now); }
    catch (e) { console.error(`[LEASE] new start NOT done: the copy of ${CONFIG.lease.state_path} could not be made (${e.message}) — nothing was changed; run the command again`); leaseLog({ event: 'new_start_refused', why: 'no copy: ' + e.message }); return; }
    const r = NS.apply(leaseState, now, CONFIG.lease.days);
    leaseSaveState();
    for (const row of r.rows) leaseLog(Object.assign({ event: 'new_start' }, row));
    console.log(`[LEASE] new start: ${r.channels} channel record(s) — silence is counted from now, so none can be closed for silence before ${CONFIG.lease.days} days have passed (${new Date(now + CONFIG.lease.days * 86400000).toISOString().slice(0, 10)}); ${r.terms_removed} per-channel term(s) shorter than ${CONFIG.lease.days} days taken away, ${r.terms_kept} longer kept; ${r.warnings_cleared} "warned once" mark(s) cleared · asked on the box ${rq.asked_ms ? new Date(rq.asked_ms).toISOString() : 'at a time not written'} · the copy before the change: ${bak || 'none (there was no state file yet)'}${CONFIG.lease.enabled ? (CONFIG.lease.dry_run ? ' · the lease is on in DRY RUN (it closes nothing)' : ' · the lease is ON') : ' · the lease is dormant (LEASE_ENABLE is not true)'}`);
  } catch (e) { console.error(`[LEASE] new start failed: ${e.message}`); }
}

// ── 0.70.0 (S44, DP GO — Piece B): RECOVER-CLOSE ─────────────────────────────
// A wallet that comes back with ONLY its 12 words has no channel state, so it
// cannot reestablish; LND answers its "unknown channel" error by wiping the
// link and closing nothing (link.go processRemoteError → LinkFailureForceNone),
// and the lease timer never fires while that wallet keeps connecting. This
// endpoint is the missing piece: the wallet proves it owns the node key and
// asks this LSP to force-close every channel it holds with that key. The LSP's
// commitment pays the wallet's side to its pinned m/84 address, no delay.
//   POST /lsps/registry/recover-close  { node_pubkey, nonce, signature }
//   nonce     = a single-use challenge from GET /lsps/registry/challenge
//   signature = LND-style signmessage (zbase32) over "lij-recover-close-v1:" + nonce
//               by the NODE key — verified by LND /v1/verifymessage; the
//               recovered pubkey must equal node_pubkey (private nodes are never
//               "valid" in LND's graph sense; equality is the proof — S26).
// Refuses, closing NOTHING, when any of those channels carries an HTLC in
// flight (payments_in_flight; the wallet retries in minutes). Never closes
// without a fresh, consumed nonce — a replay months later must not close
// channels the wallet opened since.
const RECOVER_CLOSE_DOMAIN = 'lij-recover-close-v1:';
// 0.153.0 (S78 Mon 2026-12-14 — the wallet repo's docs/design/balance-transfer/balance-transfer-r6.md, F2; the operator's
// ruling of 2026-12-12 "Agreed, as the fallback for a stop between close asked and signed … Needs a one-channel
// recover-close in the adapter", and his word of 12-14 "carry on to the end"): ONE CHANNEL. With `chan_point` in the
// body the wallet asks for the force close of THAT channel only — a move of a channel to another provider that
// stopped after its cooperative close was asked for: the close can no longer finish, and this box's commitment pays
// the wallet's side to its pinned m/84 address with no delay, where the wallet's own force close would wait the
// channel's delay. The signature is then over "lij-recover-close-one-v1:" + nonce + ":" + chan_point (the channel is
// inside what the node key signs). Everything else is as for all channels: the limits, the nonce, the refusal while
// a payment is in flight ON THAT CHANNEL (others are not looked at, and not touched). A channel point that is not an
// open channel of this key: nothing is closed, and the answer says where it stands (`not_open`, with the pending
// list). An adapter before 0.153.0 does not read `chan_point`: it checks the signature against the all-channels
// words, finds it does not match, and closes nothing (`bad_signature`) — a wallet can never close ALL by asking for one.
const RECOVER_CLOSE_ONE_DOMAIN = 'lij-recover-close-one-v1:';
async function handleRecoverClose(req, res, ip) {
  // 0.96.0 (S58): the wallet checks' own address ceiling, before LND is asked to check anything (was the channel-open's 3 an hour)
  const ipLim = walletCheckIpLimit.hit(ip);
  if (!ipLim.ok) { console.warn(`[Security] Wallet-check limit hit for ${ip} — resets in ${ipLim.reset_s} s`); return errResponse(res, 'Rate limit exceeded', 429); }
  let body;
  try { body = await readBody(req); } catch (e) { return errResponse(res, 'Invalid JSON'); }
  const pk = String(body.node_pubkey || '').toLowerCase().trim();
  const nonce = String(body.nonce || '').toLowerCase().trim();
  const sig = String(body.signature || '').trim();
  if (!/^0[23][0-9a-f]{64}$/.test(pk)) return errResponse(res, 'node_pubkey must be 66 lowercase hex chars');
  if (!/^[0-9a-f]{64}$/.test(nonce)) return errResponse(res, 'nonce must be 64 hex chars');
  if (!sig) return errResponse(res, 'Missing signature');
  // 0.153.0: one channel, when the wallet names it
  const one = (body.chan_point === undefined || body.chan_point === null || body.chan_point === '') ? '' : String(body.chan_point).toLowerCase().trim();
  if (one && !/^[0-9a-f]{64}:\d{1,5}$/.test(one)) return errResponse(res, 'chan_point must be <64 hex chars>:<output index>');
  const what = one ? 'close-one' : 'close-all';
  // 1. signature → recovered pubkey must equal the claimed node key
  let recovered = '';
  try {
    const r = await lndRequest('POST', '/v1/verifymessage', {
      msg: Buffer.from(one ? RECOVER_CLOSE_ONE_DOMAIN + nonce + ':' + one : RECOVER_CLOSE_DOMAIN + nonce, 'utf8').toString('base64'),
      signature: sig,
    });
    const emsg = String((r && (r.message || r.error)) || '');
    if (!r || (!r.pubkey && /permission|macaroon|unauthenticated|unavailable|deadline|connection|EOF|unimplemented/i.test(emsg))) {
      return jsonResponse(res, { ok: false, reason: 'verify_unavailable' }, 503);
    }
    recovered = String((r && r.pubkey) || '').toLowerCase();
  } catch (e) {
    return jsonResponse(res, { ok: false, reason: 'verify_unavailable' }, 503);
  }
  if (!recovered || recovered !== pk) {
    console.warn(`[Recover] BAD_SIG from ${ip} for ${pk.slice(0, 16)}`);
    return jsonResponse(res, { ok: false, reason: 'bad_signature' }, 401);
  }
  // 0.96.0 (S58): this key's own limit, counted only now that the signature has proven the key; the nonce stays unspent
  const keyLim = recoverCloseKeyLimit.hit(pk);
  if (!keyLim.ok) { console.warn(`[Recover] ${pk.slice(0, 16)}: limit hit — resets in ${keyLim.reset_s} s`); return errResponse(res, 'Rate limit exceeded', 429); }
  // 2. consume the nonce AFTER the signature check (same order as the registry)
  const nr = registryNonceStore.consume(nonce);
  if (!nr.ok) return jsonResponse(res, { ok: false, reason: nr.code }, 400);
  // 3. what this LSP holds with that key
  let open = [], pending = [];
  try {
    const r = await lndGet('/v1/channels');
    open = ((r && r.channels) || []).filter(c => String(c.remote_pubkey || '').toLowerCase() === pk);
  } catch (e) {
    return jsonResponse(res, { ok: false, reason: 'lnd_unavailable' }, 503);
  }
  // 0.77.2 (S46, DP's #20 run): the wallet's FIRST channel height — the lowest real block
  // encoded in its channel ids (open + closed; zero-conf aliases sit at block 16,000,000
  // and are skipped). A words-only restore has no birthday; scanning from a year is
  // hundreds of megabytes of filters. From here it is days.
  let firstChannelHeight = 0;
  try {
    const heights = [];
    const scidHeight = (id) => { try { const n = BigInt(String(id || '0')); const h = Number(n >> 40n); return (h > 0 && h < 10000000) ? h : 0; } catch (_) { return 0; } };
    for (const c of open) { const h = scidHeight(c.chan_id); if (h) heights.push(h); }
    const cl = await lndGet('/v1/channels/closed');
    for (const c of ((cl && cl.channels) || [])) if (String(c.remote_pubkey || '').toLowerCase() === pk) { const h = scidHeight(c.chan_id); if (h) heights.push(h); }
    if (heights.length) firstChannelHeight = Math.min(...heights);
  } catch (_) {}
  try {
    const pr = await lndGet('/v1/channels/pending');
    for (const k of ['pending_open_channels', 'pending_closing_channels', 'pending_force_closing_channels', 'waiting_close_channels']) {
      for (const pc of ((pr && pr[k]) || [])) {
        const ch = pc.channel || pc;
        if (String(ch.remote_node_pub || '').toLowerCase() === pk) pending.push({ chan_point: ch.channel_point, state: k });
      }
    }
  } catch (e) { /* pending list is informational */ }
  if (one) {   // 0.153.0: that channel alone — from here `open` holds it and nothing else
    open = open.filter(c => String(c.channel_point || '').toLowerCase() === one);
    if (!open.length) {
      const there = pending.filter(x => String(x.chan_point || '').toLowerCase() === one);
      console.log(`[Recover] close-one ${pk.slice(0, 16)}: ${one.slice(0, 16)}… is not an open channel of this key (${there.length ? there[0].state : 'not pending either'}) — nothing closed`);
      return jsonResponse(res, { ok: true, one: true, reason: 'not_open', closed: [], pending: there, first_channel_height: firstChannelHeight });
    }
  }
  if (!open.length) {
    console.log(`[Recover] close-all ${pk.slice(0, 16)}: no open channels (${pending.length} pending)`);
    return jsonResponse(res, { ok: true, reason: 'no_channels', closed: [], pending, first_channel_height: firstChannelHeight });   // 0.77.2
  }
  // 4. refuse while a payment is in flight — nothing closes in this case
  const inFlight = open.filter(c => Array.isArray(c.pending_htlcs) && c.pending_htlcs.length > 0)
                       .map(c => ({ chan_point: c.channel_point, htlcs: c.pending_htlcs.length }));
  if (inFlight.length) {
    console.log(`[Recover] ${what} ${pk.slice(0, 16)}: refused, ${inFlight.length} channel(s) with HTLCs in flight`);
    return jsonResponse(res, Object.assign({ ok: false, reason: 'payments_in_flight', in_flight: inFlight, retry_after_s: 120 }, one ? { one: true } : {}), 409);
  }
  // 5. force-close each (the same lncli call the lease loop uses)
  const closed = [], failed = [];
  for (const c of open) {
    const parts = String(c.channel_point || '').split(':');
    try {
      const out = await leaseForceClose(parts[0], parts[1]);
      // 0.77.3 (S47, DP's #20 re-run): lncli (LND cmd/commands closeChannel, 0.20.1) prints ONLY
      // {"closing_txid": "<hex>"} on stdout (the broadcast note goes to stderr). 0.77.2 matched a
      // bare "txid" key and never found it — every answer carried closing_txid null. Both keys match now.
      let closingTxid = null;
      try { const m = String(out).match(/"(?:closing_)?txid"\s*:\s*"([0-9a-fA-F]{64})"/); if (m) closingTxid = m[1].toLowerCase(); } catch (_) {}
      closed.push({ chan_point: c.channel_point, capacity_sats: Number(c.capacity) || 0, wallet_side_sats: Number(c.remote_balance) || 0, closing_txid: closingTxid, result: out.slice(0, 200) });
      console.log(`[Recover] ${what} ${pk.slice(0, 16)}: force-closed ${c.channel_point} · closing txid ${closingTxid || 'NOT FOUND in lncli output: ' + String(out).replace(/\s+/g, ' ').slice(0, 120)}`);
    } catch (e) {
      failed.push({ chan_point: c.channel_point, error: String(e.message || e).slice(0, 200) });
      console.error(`[Recover] ${what} ${pk.slice(0, 16)}: close FAILED ${c.channel_point}: ${e.message}`);
    }
  }
  if (!closed.length) return jsonResponse(res, Object.assign({ ok: false, reason: 'close_failed', failed, pending, first_channel_height: firstChannelHeight }, one ? { one: true } : {}), 500);
  return jsonResponse(res, Object.assign({ ok: true, closed, failed, pending, first_channel_height: firstChannelHeight }, one ? { one: true } : {}));   // 0.77.2 · 0.153.0: `one` when one channel was asked for
}

// ── 0.92.0 (S57, DP 2026-10-07 "Proposal 4"): MY-CHANNELS ─────────────────────────────
// A wallet asks, BEFORE it connects, which channels this LSP holds under its node key. A copy of a wallet that has
// no record of one of them (another phone or computer opened it) can then stop and ask its person, instead of
// connecting: its engine answers LND's re-establish for an unknown channel with LDK's bogus one, and LND force-closes
// that channel (Oct 6, the SA tester's 35,400-sat JIT channel). The provider is the one party that always knows a
// channel exists. READ-ONLY — nothing is closed or changed here. The answer goes to the key holder only:
//   POST /lsps/registry/my-channels  { node_pubkey, nonce, signature }
//   nonce     = a single-use challenge from GET /lsps/registry/challenge
//   signature = LND-style signmessage (zbase32) over "lij-my-channels-v1:" + nonce by the NODE key, verified by LND
//               /v1/verifymessage; the recovered pubkey must equal node_pubkey (as recover-close)
//   200 { ok: true, channels: [{ chan_point, capacity_sats, wallet_side_sats, active, pending_htlcs, commitment_type }],
//         pending_open: [{ chan_point, capacity_sats, commitment_type }] }   — this key's open channels and pending opens
//   0.92.1: commitment_type as LND names it (STATIC_REMOTE_KEY pays a closed channel's wallet share to its m/84 address)
// A wallet that gets no answer starts as it always has (DP: the check must never lock up the device).
const MY_CHANNELS_DOMAIN = 'lij-my-channels-v1:';
// ── 0.126.0 (S68 Wed 2026-11-11): THE CHANNEL STATE FILE'S HOLDER ─────────────────────────────────────────────────────
//   POST /v1/peer-storage/put   { node_pubkey, nonce, signature, version, state_fp, file_b64 }  → { ok, version }
//   POST /v1/peer-storage/meta  { node_pubkey, nonce, signature }                               → { ok, found, version, state_fp, at }
//   POST /v1/peer-storage/get   { node_pubkey, nonce, signature }                               → { ok, found, version, state_fp, at, file_b64 }
//   nonce     = a single-use challenge from GET /lsps/registry/challenge
//   signature = LND-style signmessage (zbase32) by the NODE key over
//               "lij-peer-storage-v1:<action>:<nonce>" and, for a put, ":<version>:<sha256 hex of the file>"
// Held for ANY wallet that proves its node key — a channel with this provider is not asked for (LIJOX: MUST hold for
// others). The file is BOLT #1110's: bytes the holder cannot read, 65,531 at most, the latest only. A lower number is
// refused (409). A reconnecting wallet asks meta alone and fetches the file only when state_fp differs from its own.
// 0.128.0 (S69): THE TOWER'S DOOR — public; every request is signed (BIP-340) by a key the wallet makes for this
// tower alone, over SHA-256 of "lijox-tower-v1|<action>|<key>|<group>|<ts>[|<sha256 of the items>]" (tower.js).
//   POST /v1/tower/put     { key, group, ts, signature, items: [{ hint, blob (base64) }] }  → { ok, kept, items, bytes, quota_bytes }
//   POST /v1/tower/drop    { key, group, ts, signature }                                    → { ok, dropped }
//   POST /v1/tower/status  { key, ts, signature }                                           → { ok, items, bytes, quota_bytes, last_ms, keep_days_silent, watching }
//   0.130.0: a put or a status may carry `voucher: { key, issuer, issuer_sig, use_sig }` (tower-admit.js); the answers say `admitted`.
// The box cannot read what it keeps: an item opens only with the id of the old state it answers, seen in a block.
async function handleTower(req, res, ip, action) {
  if (action === 'voucher') return handleTowerVoucher(req, res, ip);   // 0.130.0: the provider's side — one of THIS provider's wallets asks for its voucher
  if (action !== 'put' && action !== 'drop' && action !== 'status') return errResponse(res, 'Not found', 404);
  if (!tower) return jsonResponse(res, { ok: false, code: 'not_offered' }, 404);
  const ipLim = towerIpLimit.hit(ip);
  if (!ipLim.ok) { console.warn(`[Security] Tower limit hit for ${ip} — resets in ${ipLim.reset_s} s`); return errResponse(res, 'Rate limit exceeded', 429); }
  let body;
  try { body = await readBody(req, 400000); } catch (e) { return errResponse(res, 'Invalid JSON or body too large'); }
  if (action === 'put' && !towerState.watching) return jsonResponse(res, { ok: false, code: 'not_watching' }, 503);   // before anything is kept
  const v = towerLib.verifyRequest(action, body, Math.floor(Date.now() / 1000));
  if (!v.ok) return jsonResponse(res, { ok: false, code: v.code }, v.code === 'signature' ? 401 : 400);
  const keyLim = towerKeyLimit.hit(body.key);
  if (!keyLim.ok) return errResponse(res, 'Rate limit exceeded', 429);
  if (action === 'put') {
    // 0.130.0: THE WAY IN (tower-admit.js). A key is admitted by a voucher, once; TOWER_ADMIT=open still takes a key
    // without one. A refused key gets 403 with the reason and nothing of it is kept.
    const adm = await towerAdmit.admit(body.key, body.voucher);
    if (!adm.ok) return jsonResponse(res, { ok: false, code: adm.code, admit: TOWER_ADMIT }, 403);
    const r = tower.put(body.key, body.group, v.items);
    if (r.ok) { towerAdmit.noteHeld(body.key); r.admitted = adm.admitted; if (adm.voucher_refused) r.voucher_refused = adm.voucher_refused; }
    return jsonResponse(res, r, r.ok ? 200 : (r.code === 'quota' ? 413 : 507));
  }
  if (action === 'drop') return jsonResponse(res, tower.drop(body.key, body.group));
  // status: a voucher may ride it, so a wallet with nothing new to send can still be admitted by its voucher
  let adm = null;
  if (body.voucher && towerState.watching) adm = await towerAdmit.admit(body.key, body.voucher);
  const st = Object.assign(tower.status(body.key), { watching: towerState.watching, admit: TOWER_ADMIT, admitted: towerAdmit.standing(body.key) });
  if (adm && (!adm.ok || adm.voucher_refused)) st.voucher_refused = adm.ok ? adm.voucher_refused : adm.code;
  return jsonResponse(res, st);
}
// 0.130.0: THE PROVIDER'S SIDE OF THE VOUCHER. One of this provider's own wallets asks — once, at its first fee, whether
// its Watchtower switch is on or off — for this node's signature on its voucher key. The ask is signed by the wallet's
// NODE key (the registry challenge; action "tower-voucher", record "voucher:<voucher key>" — the engine's lsp_proof).
// One voucher a wallet, for its life: the same key asked again gets the same signature; another key is refused.
//   POST /v1/tower/voucher  { node_pubkey, nonce, signature, voucher_key }  → { ok, issuer, voucher_key, issuer_sig }
async function handleTowerVoucher(req, res, ip) {
  if (!towerDesk) return jsonResponse(res, { ok: false, code: 'not_offered' }, 404);
  const ipLim = towerIpLimit.hit(ip);
  if (!ipLim.ok) { console.warn(`[Security] Tower limit hit for ${ip} — resets in ${ipLim.reset_s} s`); return errResponse(res, 'Rate limit exceeded', 429); }
  let body;
  try { body = await readBody(req, 4000); } catch (e) { return errResponse(res, 'Invalid JSON or body too large'); }
  const pk = String((body && body.node_pubkey) || '').toLowerCase(), vk = String((body && body.voucher_key) || '').toLowerCase();
  if (!/^0[23][0-9a-f]{64}$/.test(pk) || !/^[0-9a-f]{64}$/.test(vk)) return jsonResponse(res, { ok: false, code: 'bad_request' }, 400);
  const auth = lnurlpAuthCheck(body, 'tower-voucher', pk, 'voucher:' + vk);
  if (!auth.ok) return jsonResponse(res, { ok: false, code: 'auth', error: 'auth: ' + auth.code }, auth.status);
  const keyLim = towerVoucherKeyLimit.hit(pk);
  if (!keyLim.ok) return errResponse(res, 'Rate limit exceeded', 429);
  const r = await towerDesk.issue(pk, vk);
  if (!r.ok) return jsonResponse(res, { ok: false, code: r.code, why: r.why || '' }, r.code === 'not_yet' ? 403 : (r.code === 'already_issued' ? 409 : 503));
  return jsonResponse(res, { ok: true, issuer: String(LOCAL_PUBKEY || '').toLowerCase(), voucher_key: r.voucher_key, issuer_sig: r.issuer_sig });
}
// ── 0.136.0: a wallet's statement of its channel records, and its pass for the tunnel (state-marks.js) ──
//   POST /v1/state  { node_pubkey, at, signature, channels: { "txid:vout": update number }, want_pass }
//     → { ok: true, behind: [], pass_required, pass?, pass_ttl_s? }                      not behind (a pass when asked for)
//     → { ok: true, behind: [{ chan_point, stated, mark }], pass_required }               behind its own high mark: no pass
//     → { ok: false, reason: 'clock', now_ms }  (409)                                      the statement's time is off or was used: state again with now_ms
//   signature = the node key's signature (LND SignMessage form, as the wallet signs everywhere here) over
//               "lijox-state-v1:<node_pubkey>:<at>:<sha256 hex of the statement in its fixed form>"
//   The statement's own time stands in for a nonce, so a wallet states and gets its pass in ONE request — it is
//   asked before every Lightning connection. A copy of an old statement can do no harm: marks only rise.
async function handleState(req, res, ip) {
  const ipLim = stateIpLimit.hit(ip);
  if (!ipLim.ok) { console.warn(`[Security] State limit hit for ${ip} — resets in ${ipLim.reset_s} s`); return errResponse(res, 'Rate limit exceeded', 429); }
  let body;
  try { body = await readBody(req, 64 * 1024); } catch (e) { return errResponse(res, 'Invalid JSON'); }
  const pk = String((body && body.node_pubkey) || '').toLowerCase().trim();
  const at = body && body.at;
  const sig = String((body && body.signature) || '').trim();
  if (!/^0[23][0-9a-f]{64}$/.test(pk)) return errResponse(res, 'node_pubkey must be 66 lowercase hex chars');
  if (!Number.isSafeInteger(at) || at <= 0) return errResponse(res, 'at must be the time in whole milliseconds');
  if (!sig) return errResponse(res, 'Missing signature');
  const channels = stateCleanChannels(body.channels);
  if (!channels) return errResponse(res, 'channels must be { "txid:vout": whole number }, 64 at most');
  // the signature → the recovered key must be the claimed node key
  let recovered = '';
  try {
    const r = await lndRequest('POST', '/v1/verifymessage', {
      msg: Buffer.from(stateSignedText(pk, at, channels), 'utf8').toString('base64'),
      signature: sig,
    });
    const emsg = String((r && (r.message || r.error)) || '');
    if (!r || (!r.pubkey && /permission|macaroon|unauthenticated|unavailable|deadline|connection|EOF|unimplemented/i.test(emsg))) {
      return jsonResponse(res, { ok: false, reason: 'verify_unavailable' }, 503);
    }
    recovered = String((r && r.pubkey) || '').toLowerCase();
  } catch (e) {
    return jsonResponse(res, { ok: false, reason: 'verify_unavailable' }, 503);
  }
  if (!recovered || recovered !== pk) {
    console.warn(`[State] BAD_SIG from ${ip} for ${pk.slice(0, 16)}`);
    return jsonResponse(res, { ok: false, reason: 'bad_signature' }, 401);
  }
  const keyLim = stateKeyLimit.hit(pk);
  if (!keyLim.ok) { console.warn(`[State] ${pk.slice(0, 16)}: limit hit — resets in ${keyLim.reset_s} s`); return errResponse(res, 'Rate limit exceeded', 429); }
  // A channel LND no longer holds open with this wallet (closed, or closing) cannot be closed by a reconnect: a lower
  // number for it is no reason to refuse the pass. LND is asked only when the statement is below a mark; when LND
  // cannot be asked nothing is left out — behind stays behind.
  let ignore = [];
  const below = stateMarks.behindOf(pk, channels);
  if (below.length) {
    try {
      const open = new Set();
      const r1 = await lndGet('/v1/channels');
      if (!r1 || !Array.isArray(r1.channels)) throw new Error('no channel list');
      for (const c of r1.channels) { if (String(c.remote_pubkey || '').toLowerCase() === pk) open.add(String(c.channel_point || '').toLowerCase()); }
      try {
        const r2 = await lndGet('/v1/channels/pending');
        for (const pc of ((r2 && r2.pending_open_channels) || [])) { const ch = pc.channel || pc; if (String(ch.remote_node_pub || '').toLowerCase() === pk) open.add(String(ch.channel_point || '').toLowerCase()); }
      } catch (e2) { /* pending opens: a channel not yet open has no state to be behind on */ }
      ignore = below.map((b) => b.chan_point).filter((cp) => !open.has(cp));
      if (ignore.length) console.log(`[State] ${pk.slice(0, 16)}: ${ignore.length} channel(s) below their mark are no longer open here (closed or closing) — left out of the comparison`);
    } catch (e) { ignore = []; }
  }
  const r = stateMarks.state(pk, channels, at, body.want_pass === true, { ignore });
  if (!r.ok) {
    if (r.code === 'clock') return jsonResponse(res, { ok: false, reason: 'clock', now_ms: r.now_ms }, 409);
    if (r.code === 'full' || r.code === 'store') return jsonResponse(res, { ok: false, reason: r.code }, 503);
    return jsonResponse(res, { ok: false, reason: r.code }, 400);
  }
  const out = { ok: true, behind: r.behind, pass_required: stateMarks.required() };
  if (r.pass) { out.pass = r.pass; out.pass_ttl_s = r.pass_ttl_s; }
  return jsonResponse(res, out);
}

async function handlePeerStorage(req, res, ip, action) {
  if (action !== 'put' && action !== 'meta' && action !== 'get') return errResponse(res, 'Not found', 404);
  const ipLim = peerStorageIpLimit.hit(ip);
  if (!ipLim.ok) { console.warn(`[Security] Peer-storage limit hit for ${ip} — resets in ${ipLim.reset_s} s`); return errResponse(res, 'Rate limit exceeded', 429); }
  let body;
  try { body = await readBody(req, 200000); } catch (e) { return errResponse(res, 'Invalid JSON or body too large'); }
  const pk = String((body && body.node_pubkey) || '').toLowerCase().trim();
  const nonce = String((body && body.nonce) || '').toLowerCase().trim();
  const sig = String((body && body.signature) || '').trim();
  if (!/^0[23][0-9a-f]{64}$/.test(pk)) return errResponse(res, 'node_pubkey must be 66 lowercase hex chars');
  if (!/^[0-9a-f]{64}$/.test(nonce)) return errResponse(res, 'nonce must be 64 hex chars');
  if (!sig) return errResponse(res, 'Missing signature');
  let version = 0, stateFp = '', file = null, fileSha = '';
  if (action === 'put') {
    version = Number(body && body.version);
    stateFp = String((body && body.state_fp) || '').toLowerCase();
    const b64 = String((body && body.file_b64) || '');
    if (!Number.isSafeInteger(version) || version <= 0) return errResponse(res, 'version must be a positive whole number');
    if (!/^[0-9a-f]{64}$/.test(stateFp)) return errResponse(res, 'state_fp must be 64 hex chars');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return errResponse(res, 'file_b64 must be base64');
    file = Buffer.from(b64, 'base64');
    if (file.length === 0) return errResponse(res, 'file_b64 is empty');
    if (file.length > PEER_STORAGE_FILE_MAX) return jsonResponse(res, { ok: false, reason: 'too_large', max_bytes: PEER_STORAGE_FILE_MAX }, 413);   // before LND is asked anything
    fileSha = peerStorageSha(file);
  }
  // 1. signature → recovered pubkey must equal the claimed node key (the my-channels pattern)
  let recovered = '';
  try {
    const r = await lndRequest('POST', '/v1/verifymessage', {
      msg: Buffer.from(peerStorageSignedText(action, nonce, version, fileSha), 'utf8').toString('base64'),
      signature: sig,
    });
    const emsg = String((r && (r.message || r.error)) || '');
    if (!r || (!r.pubkey && /permission|macaroon|unauthenticated|unavailable|deadline|connection|EOF|unimplemented/i.test(emsg))) {
      return jsonResponse(res, { ok: false, reason: 'verify_unavailable' }, 503);
    }
    recovered = String((r && r.pubkey) || '').toLowerCase();
  } catch (e) {
    return jsonResponse(res, { ok: false, reason: 'verify_unavailable' }, 503);
  }
  if (!recovered || recovered !== pk) {
    console.warn(`[PeerStorage] BAD_SIG from ${ip} for ${pk.slice(0, 16)} (${action})`);
    return jsonResponse(res, { ok: false, reason: 'bad_signature' }, 401);
  }
  const keyLim = peerStorageKeyLimit.hit(pk);
  if (!keyLim.ok) { console.warn(`[PeerStorage] ${pk.slice(0, 16)}: limit hit — resets in ${keyLim.reset_s} s`); return errResponse(res, 'Rate limit exceeded', 429); }
  // 2. the nonce, used up only after the signature has proven the key
  const nr = registryNonceStore.consume(nonce);
  if (!nr.ok) return jsonResponse(res, { ok: false, reason: nr.code }, 400);
  if (action === 'put') {
    const r = peerStorage.put(pk, version, stateFp, file);
    if (r.ok) return jsonResponse(res, { ok: true, version: r.version });
    const status = r.code === 'lower_version' ? 409 : r.code === 'too_large' ? 413 : r.code === 'full' ? 507 : 400;
    if (r.code === 'lower_version') console.warn(`[PeerStorage] ${pk.slice(0, 16)}: no. ${version} refused — no. ${r.held_version} is held`);
    return jsonResponse(res, { ok: false, reason: r.code, held_version: r.held_version }, status);
  }
  if (action === 'meta') {
    const m = peerStorage.meta(pk);
    return jsonResponse(res, m ? { ok: true, found: true, version: m.version, state_fp: m.state_fp, at: m.at } : { ok: true, found: false });
  }
  const g = peerStorage.get(pk);
  if (g) console.log(`[PeerStorage] handed back no. ${g.version} (${g.file.length} bytes) to ${pk.slice(0, 16)}`);
  return jsonResponse(res, g ? { ok: true, found: true, version: g.version, state_fp: g.state_fp, at: g.at, file_b64: g.file.toString('base64') } : { ok: true, found: false });
}

async function handleMyChannels(req, res, ip) {
  // 0.96.0 (S58): the wallet checks' own address ceiling, before LND is asked to check anything (was the channel-open's 3 an hour)
  const ipLim = walletCheckIpLimit.hit(ip);
  if (!ipLim.ok) { console.warn(`[Security] Wallet-check limit hit for ${ip} — resets in ${ipLim.reset_s} s`); return errResponse(res, 'Rate limit exceeded', 429); }
  let body;
  try { body = await readBody(req); } catch (e) { return errResponse(res, 'Invalid JSON'); }
  const pk = String((body && body.node_pubkey) || '').toLowerCase().trim();
  const nonce = String((body && body.nonce) || '').toLowerCase().trim();
  const sig = String((body && body.signature) || '').trim();
  if (!/^0[23][0-9a-f]{64}$/.test(pk)) return errResponse(res, 'node_pubkey must be 66 lowercase hex chars');
  if (!/^[0-9a-f]{64}$/.test(nonce)) return errResponse(res, 'nonce must be 64 hex chars');
  if (!sig) return errResponse(res, 'Missing signature');
  // 1. signature → recovered pubkey must equal the claimed node key
  let recovered = '';
  try {
    const r = await lndRequest('POST', '/v1/verifymessage', {
      msg: Buffer.from(MY_CHANNELS_DOMAIN + nonce, 'utf8').toString('base64'),
      signature: sig,
    });
    const emsg = String((r && (r.message || r.error)) || '');
    if (!r || (!r.pubkey && /permission|macaroon|unauthenticated|unavailable|deadline|connection|EOF|unimplemented/i.test(emsg))) {
      return jsonResponse(res, { ok: false, reason: 'verify_unavailable' }, 503);
    }
    recovered = String((r && r.pubkey) || '').toLowerCase();
  } catch (e) {
    return jsonResponse(res, { ok: false, reason: 'verify_unavailable' }, 503);
  }
  if (!recovered || recovered !== pk) {
    console.warn(`[MyChannels] BAD_SIG from ${ip} for ${pk.slice(0, 16)}`);
    return jsonResponse(res, { ok: false, reason: 'bad_signature' }, 401);
  }
  // 0.96.0 (S58): this key's own limit, counted only now that the signature has proven the key; the nonce stays unspent
  const keyLim = myChannelsKeyLimit.hit(pk);
  if (!keyLim.ok) { console.warn(`[MyChannels] ${pk.slice(0, 16)}: limit hit — resets in ${keyLim.reset_s} s`); return errResponse(res, 'Rate limit exceeded', 429); }
  // 2. consume the nonce AFTER the signature check (same order as recover-close and the registry)
  const nr = registryNonceStore.consume(nonce);
  if (!nr.ok) return jsonResponse(res, { ok: false, reason: nr.code }, 400);
  // 0.93.0: the copy's session number, registered only now that the key and the nonce are proven
  const sid = String((body && body.session) || '').toLowerCase();
  let otherSeen;
  if (/^[0-9a-f]{32}$/.test(sid) && copyWatch.register(pk, sid)) otherSeen = copyWatch.lastOtherSeenS(pk, sid);
  // 3. what this LSP holds with that key — open channels, then pending opens (closes are not the wallet's question)
  let channels = [];
  try {
    const r = await lndGet('/v1/channels');
    channels = ((r && r.channels) || [])
      .filter(c => String(c.remote_pubkey || '').toLowerCase() === pk)
      .map(c => ({
        chan_point: c.channel_point,
        capacity_sats: Number(c.capacity) || 0,
        wallet_side_sats: Number(c.remote_balance) || 0,
        active: !!c.active,
        pending_htlcs: Array.isArray(c.pending_htlcs) ? c.pending_htlcs.length : 0,
        commitment_type: String(c.commitment_type || ''),   // 0.92.1
      }));
  } catch (e) {
    return jsonResponse(res, { ok: false, reason: 'lnd_unavailable' }, 503);
  }
  const pendingOpen = [];
  try {
    const pr = await lndGet('/v1/channels/pending');
    for (const pc of ((pr && pr.pending_open_channels) || [])) {
      const ch = pc.channel || pc;
      if (String(ch.remote_node_pub || '').toLowerCase() === pk) pendingOpen.push({ chan_point: ch.channel_point, capacity_sats: Number(ch.capacity) || 0, commitment_type: String(ch.commitment_type || '') });   // 0.92.1
    }
  } catch (e) { /* pending opens are informational */ }
  console.log(`[MyChannels] ${pk.slice(0, 16)}: ${channels.length} open, ${pendingOpen.length} pending open` + (otherSeen !== undefined && otherSeen !== null ? ` · another copy seen ${otherSeen} s ago` : ''));
  const out = { ok: true, channels, pending_open: pendingOpen };
  if (otherSeen !== undefined) out.other_copy_seen_s = otherSeen;   // 0.93.0: null = no other copy known
  return jsonResponse(res, out);
}

function leaseForceClose(fundingTxid, outputIndex) {
  return new Promise((resolve, reject) => {
    const { execFile } = require('child_process');
    // 0.70.1 (S44): LEASE_LNCLI may be a COMMAND WITH ARGUMENTS ("docker exec
    // lightning_lnd_1 lncli" on the Umbrel). execFile takes a bare program
    // name — the whole string was looked up as one executable and failed
    // ENOENT, so no lease close (and no recover-close) could ever run there.
    // Split on whitespace: first token is the program, the rest lead the args.
    const parts = String(CONFIG.lease.lncli || 'lncli').trim().split(/\s+/).filter(Boolean);
    execFile(parts[0],
      parts.slice(1).concat(['closechannel', '--force', '--funding_txid', fundingTxid, '--output_index', String(outputIndex)]),
      { timeout: 30000 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`lncli: ${err.message} ${String(stderr || '').slice(0, 200)}`));
        resolve(String(stdout || ''));
      });
  });
}
async function leaseCycle() {
  leaseCycles++;
  leaseLastCycleAt = Date.now();
  stampLoop('lease', Math.max(1, CONFIG.lease.cycle_minutes) * 60000);  // 0.58.0 (c): stamp the timer's REAL period (was hardcoded 60s; cycle default is hourly — freshness math read every lease loop as 59min late)
  const now = leaseLastCycleAt;
  let chans, peers;
  try {
    [chans, peers] = await Promise.all([lndGet('/v1/channels'), lndGet('/v1/peers')]);
  } catch (e) {
    leaseLog({ event: 'cycle_error', error: e.message });
    return;
  }
  const connected = new Set((peers.peers || []).map(p => p.pub_key));
  const seen = new Set();
  for (const c of (chans.channels || [])) {
    if (c.remote_pubkey === LEASE_WORLD_PEER) continue;
    const cp = c.channel_point;
    seen.add(cp);
    let rec = leaseState.channels[cp];
    if (!rec) {
      rec = leaseState.channels[cp] = { last_seen_ms: now, ttl_days: null, peer: c.remote_pubkey };
      leaseLog({ event: 'seed', chan_point: cp, peer: c.remote_pubkey.slice(0, 16) });
    }
    if (connected.has(c.remote_pubkey)) { if (!rec.last_seen_ms || now - rec.last_seen_ms > LEASE_SESSION_GAP_MS) rec.last_source = 'connected'; rec.last_seen_ms = now; } // heard from
    const idleMs = now - rec.last_seen_ms;
    const ttlMs = leaseTtlDays(rec) * 86400000;
    // 0.121.0 (DP's item 1): THE ONE WARNING, LEASE_WARN_DAYS before the close — only a wallet with a Wake push subscription
    // can be reached (a live wallet needs none: its contact resets the lease); once per channel lifetime; never in dry run
    // (a close that will not happen is no alarm); never for an excluded channel; the words carry the lease's own term.
    if (CONFIG.lease.enabled && !CONFIG.lease.dry_run && !rec.warned_ms && idleMs >= ttlMs - LEASE_WARN_MS && idleMs < ttlMs && !leaseIsExcluded(cp) && pushSubs[String(c.remote_pubkey || '').toLowerCase()]) {
      const daysLeft = Math.max(1, Math.round((ttlMs - idleMs) / 86400000));
      try {
        const sent = await sendWakePush(c.remote_pubkey, undefined, 'lease', { days_left: daysLeft, ttl_days: leaseTtlDays(rec) }, LEASE_WARN_PUSH_TTL_S);
        if (sent) { rec.warned_ms = now; leaseLog({ event: 'warned', chan_point: cp, peer: c.remote_pubkey.slice(0, 16), days_left: daysLeft, ttl_days: leaseTtlDays(rec) }); }
      } catch (e) { leaseLog({ event: 'warn_error', chan_point: cp, error: e.message }); }
    }
    if (idleMs <= ttlMs) continue;
    if (leaseIsExcluded(cp)) continue;               // 0.72.4: the operator's exclusion list (console) + the .env list
    if (Array.isArray(c.pending_htlcs) && c.pending_htlcs.length > 0) {   // 0.113.0 (S63, DP 2026-10-26, Push item 4): a payment still on the channel (a Push lock, a held forward) — skip it this cycle, look again next cycle
      leaseLog({ event: 'skip_htlcs', chan_point: cp, peer: c.remote_pubkey.slice(0, 16), htlcs: c.pending_htlcs.length, idle_days: Number((idleMs / 86400000).toFixed(3)) });
      continue;
    }
    const detail = {
      chan_point: cp,
      peer: c.remote_pubkey.slice(0, 16),
      idle_days: Number((idleMs / 86400000).toFixed(3)),
      ttl_days: leaseTtlDays(rec),
    };
    if (CONFIG.lease.dry_run) {
      leaseLog(Object.assign({ event: 'would_close' }, detail));
      continue;
    }
    if (!leaseListSaved()) {
      // 0.72.4: no exclusion list has ever been saved from the console — refuse to close.
      if (!leaseUnsavedLogged) { leaseUnsavedLogged = true; leaseLog({ event: 'exclusion_list_unsaved', note: 'lease will not close anything until the operator saves the exclusion list in the console' }); console.error('[LEASE] would close ' + cp + ' but the exclusion list has never been saved from the console — refusing (see lease-log.ndjson)'); }
      leaseLog(Object.assign({ event: 'would_close_unsaved_list' }, detail));
      continue;
    }
    leaseLog(Object.assign({ event: 'closing' }, detail));
    try {
      const parts = cp.split(':');
      const out = await leaseForceClose(parts[0], parts[1]);
      leaseLog(Object.assign({ event: 'close_broadcast' }, detail, { lncli: out.slice(0, 400) }));
    } catch (e) {
      leaseLog(Object.assign({ event: 'close_error' }, detail, { error: e.message }));
    }
  }
  for (const cp of Object.keys(leaseState.channels)) {
    if (!seen.has(cp)) {
      leaseLog({ event: 'prune_gone', chan_point: cp });
      delete leaseState.channels[cp];
    }
  }
  leaseSaveState();
}
// ═════════════════════════════════════════════════════════════════════

// ═════════════════════════════════════════════════════════════════════
// v0.22 RATES — LSP-proxied BTC ticker (DP ruling: "through the LSP.
// No IP leaks."). The upstream price API is fetched from THIS box
// only; wallets read GET /rates. In-memory cache, TTL-refreshed,
// single-flight; on upstream failure the last good answer serves
// (flagged stale) up to RATES_STALE_SECONDS, then 503.
const RATES_TTL_MS   = parseFloat(process.env.RATES_TTL_SECONDS   || '120')  * 1000;
const RATES_STALE_MS = parseFloat(process.env.RATES_STALE_SECONDS || '3600') * 1000;
// 0.147.2 (S74 Wed 2026-12-02 — a report that a wallet could not be set to a currency: the wallet refuses a code its
// provider does not quote, and this list had 22 codes; 0.147.3 words this note again and changes nothing else):
// THE LIST IS EVERY NATIONAL CURRENCY THE PRICE SOURCE QUOTES — the 22 as
// they were, in their order, and 23 more (45). Left out on purpose: VEF (retired in 2018; the source still lists it),
// the three that are not a country's money (XDR, XAG, XAU), and the source's coin and bitcoin-unit codes. A provider
// that sets RATES_UPSTREAM itself keeps its own list. The wallet's own table of regions is not touched by this: no
// wallet changes the currency it shows because of this list.
// ── the rates list (0.147.2)
const RATES_CODES = 'usd,eur,gbp,jpy,cad,aud,chf,cny,inr,brl,mxn,krw,sek,nok,dkk,pln,czk,zar,try,nzd,sgd,hkd,' +
  'aed,ars,bdt,bhd,bmd,clp,gel,huf,idr,ils,kwd,lkr,mmk,myr,ngn,php,pkr,rub,sar,thb,twd,uah,vnd';
// ── end of the rates list
const RATES_UPSTREAM = process.env.RATES_UPSTREAM ||
  'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=' + RATES_CODES;
let ratesCache = null;    // { rates: {USD: n, ...}, fetched_at_ms }
let ratesFetching = null; // single-flight promise

function ratesFetchUpstream() {
  if (ratesFetching) return ratesFetching;
  ratesFetching = new Promise((resolve) => {
    try {
      const u = new URL(RATES_UPSTREAM);
      const rq = require('https').request({
        hostname: u.hostname,
        port: u.port || 443,   // 0.125.0: the port from RATES_UPSTREAM when it names one (the release check's stand-in does)
        path: u.pathname + u.search,
        method: 'GET',
        headers: { 'accept': 'application/json', 'user-agent': 'lij-lsp-rates/0.22' },
        timeout: 8000,
      }, (rs) => {
        let body = '';
        rs.on('data', (c) => { body += c; });
        rs.on('end', () => {
          try {
            const j = JSON.parse(body);
            const btc = j && j.bitcoin;
            if (btc && typeof btc.usd === 'number') {
              const rates = {};
              Object.keys(btc).forEach((k) => {
                if (typeof btc[k] === 'number') rates[k.toUpperCase()] = btc[k];
              });
              ratesCache = { rates: rates, fetched_at_ms: Date.now() };
            }
          } catch (e) { /* keep last good */ }
          resolve();
        });
      });
      rq.on('error', () => resolve());
      rq.on('timeout', () => { try { rq.destroy(); } catch (e) {} resolve(); });
      rq.end();
    } catch (e) { resolve(); }
  });
  ratesFetching.then(() => { ratesFetching = null; }, () => { ratesFetching = null; });
  return ratesFetching;
}
async function ratesHandler(res) {
  const heldFor = ratesCache ? Date.now() - ratesCache.fetched_at_ms : Infinity;
  if (heldFor > RATES_TTL_MS) {
    // 0.91.1 (S56): a copy within the stale limit answers at once and the refresh runs behind it (single-flight) — a
    // wallet's rate ask gives up at 4 s and the upstream can take 8; only no copy, or one past the limit, waits
    if (ratesCache && heldFor <= RATES_STALE_MS) ratesFetchUpstream();
    else await ratesFetchUpstream();
  }
  if (!ratesCache) return errResponse(res, 'rates unavailable', 503);
  const age = Date.now() - ratesCache.fetched_at_ms;
  if (age > RATES_STALE_MS) return errResponse(res, 'rates stale beyond limit', 503);
  return jsonResponse(res, {
    ok: true,
    usd_per_btc: ratesCache.rates.USD,
    rates: ratesCache.rates,
    fetched_at: new Date(ratesCache.fetched_at_ms).toISOString(),
    stale: age > RATES_TTL_MS,
  });
}
// ═════════════════════════════════════════════════════════════════════

// 0.111.0 (S63): the operator views that left the public API — pure reads of this process's state, for the console.
/// The lease, per channel: idle time, the effective ttl, any override, days remaining (zero LND I/O — at most one cycle old).
function leaseStatusReport() {
  const nowMs = Date.now();
  const channels = Object.entries(leaseState.channels).map(([cp, rec]) => {
    const ttl = leaseTtlDays(rec);
    const idleDays = (nowMs - rec.last_seen_ms) / 86400000;
    return {
      chan_point: cp,
      peer: (rec.peer || '').slice(0, 16),
      last_seen: new Date(rec.last_seen_ms).toISOString(),
      idle_days: Number(idleDays.toFixed(3)),
      ttl_days_effective: ttl,
      ttl_override: (typeof rec.ttl_days === 'number' && rec.ttl_days > 0) ? rec.ttl_days : null,
      days_remaining: Number((ttl - idleDays).toFixed(3)),
      excluded: leaseIsExcluded(cp),
    };
  });
  return {
    ok: true,
    enabled: CONFIG.lease.enabled,
    dry_run: CONFIG.lease.dry_run,
    wallet_peers_known: leaseWalletPeers.size,
    exclusion_list: { saved_at: leaseExclude.saved_at || 0, excluded: Object.entries(leaseExclude.chan_points).filter(([, v]) => v && v.excluded).map(([cp]) => cp) },
    default_ttl_days: CONFIG.lease.days,
    cycle_minutes: CONFIG.lease.cycle_minutes,
    cycles: leaseCycles,
    last_cycle_at: leaseLastCycleAt ? new Date(leaseLastCycleAt).toISOString() : null,
    channels,
  };
}
/// The operator's hand on one channel's lease length (the console; arm + confirm there). `raw` null/0 clears the
/// override back to the default. The floor is ONE DAY: the old public route took 0.0001 days, which the next cycle closed.
function leaseSetTtl(chanPoint, raw, by) {
  const cp = String(chanPoint || '');
  if (!/^[0-9a-f]{64}:[0-9]+$/.test(cp)) return { ok: false, error: 'chan_point must be <txid>:<index>' };
  const clearing = raw === null || raw === 0 || raw === undefined || raw === '';
  const ttl = Number(raw);
  if (!clearing && (!Number.isFinite(ttl) || ttl < 1 || ttl > 3650)) return { ok: false, error: 'ttl_days must be a number from 1 to 3650, or empty to clear the override' };
  let rec = leaseState.channels[cp];
  if (!rec) rec = leaseState.channels[cp] = { last_seen_ms: Date.now(), ttl_days: null, peer: '' };
  rec.ttl_days = clearing ? null : ttl;
  leaseSaveState();
  leaseLog({ event: 'ttl_set', chan_point: cp, ttl_days: rec.ttl_days, by: String(by || 'console').slice(0, 60) });
  return { ok: true, chan_point: cp, ttl_days: rec.ttl_days, default_ttl_days: CONFIG.lease.days };
}
/// JIT, now: the live promises, the aggregating sets, the held payments — this process's memory, no LND call.
function jitNowMemory() {
  const nowMs = Date.now();
  const promises = [], aggregating = [], held = [];
  for (const [scidHex, pr] of pendingJitBuys) {
    promises.push({ scid: scidHex, client: String(pr.client_pubkey || ''), size_msat: String(pr.payment_size_msat || 0), fee_msat: String(pr.fee_msat || 0),   // 0.119.3: full values — the console shortens and copies
      mode: pr.mode || 'fixed', secret: !!pr.payment_secret, expires_in_s: Math.round(((pr.reservation_expires_at || 0) - nowMs) / 1000),
      asked_s: Math.round((nowMs - (pr.created_at || nowMs)) / 1000) });   // 0.119.2: how long ago the wallet asked
    if (pr._shards && pr._shards.size) {
      aggregating.push({ scid: scidHex, shards: pr._shards.size, sum_msat: String(pr._shard_sum_msat), window_remaining_s: Math.max(0, Math.round(((pr._agg_deadline || 0) - nowMs) / 1000)) });
    }
  }
  for (const [ph, h] of pendingHtlcsForOfflineWallets) {
    held.push({ payment_hash: ph, kind: h.kind || 'jit', client: String(h.client_pubkey || ''), amount_msat: String(h.incoming_amount_msat || h.outgoing_amount_msat || 0),   // 0.119.3: full values
      age_s: Math.round((nowMs - (h.htlc_received_at || nowMs)) / 1000), auto_fail_height: h.auto_fail_height || null });
  }
  return { promises, aggregating, held };
}

let _healthInfo = { at: 0, info: null };   // 0.113.1 (F16): the /health getinfo memo
const handleHttp = async (req, res) => {   // 0.113.1 (F18): the handler is a named async function; createServer wraps it below
  const parsed = new url.URL(req.url, `http://localhost:${CONFIG.adapter.port}`);
  const path   = parsed.pathname;
  const method = req.method;
  const viaConn = webFormLib.callerOf(req);   // 0.138.0: the key of the connection this request came inside, or null for a web request
  // 0.142.0: a request inside the connection has no internet address — until now every one of them was limited as the
  // one address "unknown", so the per-address limits of the routes behind (the Push note read, the kit holder, …) were
  // shared by all wallets. Inside the connection the limit is per wallet.
  const viaCheck = viaConn ? checkPeerOf(viaConn) : null;   // 0.145.0: the request came inside a CHECK tunnel — its key is new every time, so it is limited by the tunnel's internet address, as its web form is
  const ip      = viaCheck ? viaCheck.ip : viaConn ? 'peer:' + viaConn : getClientIp(req);
  console.log(viaConn ? `[HTTP] ${method} ${path} inside the connection of ${viaConn.slice(0, 16)}…` : (LOG_CLIENT_IP ? `[HTTP] ${method} ${path} from ${ip}` : `[HTTP] ${method} ${path}`));  // v0.48 (P4): IP logging is opt-in
  if (!viaConn && MOVED_WEB_UNNAMED[method + ' ' + path]) { try { formCounts.web(null, MOVED_WEB_UNNAMED[method + ' ' + path]); } catch (_) {} }
  if (!viaConn && MOVED_WEB_QUERY_KEY[method + ' ' + path]) { try { formCounts.web(String(parsed.searchParams.get('client_pubkey') || '').toLowerCase(), MOVED_WEB_QUERY_KEY[method + ' ' + path]); } catch (_) {} }   // 0.139.0
  if (!viaConn && MOVED_WEB_QUERY_CLIENT[method + ' ' + path]) { try { const _c = String(parsed.searchParams.get('client') || '').toLowerCase(); if (/^[0-9a-f]{66}$/.test(_c)) formCounts.web(_c, MOVED_WEB_QUERY_CLIENT[method + ' ' + path]); } catch (_) {} }   // 0.141.0
  if (!viaConn && method === 'GET' && path.startsWith('/openintent/')) { try { formCounts.web(null, 'lijox.openintent_status'); } catch (_) {} }   // 0.141.0
  // 0.142.0: the web forms of the table's requests are counted here (the wallet's key is in the body: counted without it;
  // the push subscription is counted with its key where the body is read) — and, when the operator has set
  // LIJOX_WEB_FORMS=refuse, the web form of ANY moved request is refused here and not carried out (F5).
  const moved142 = viaConn ? null : movedWebForm(method, path, parsed.searchParams);
  if (moved142 && REST142.some((r) => r[0] === moved142) && moved142 !== 'lijox.push_subscribe') { try { formCounts.web(null, moved142); } catch (_) {} }

  // v0.9: CORS headers on every response, plus OPTIONS preflight short-circuit
  setCorsHeaders(req, res);
  if (path === '/v1/kit' || path.startsWith('/v1/peer-storage/')) kitHolder.openCors(res);   // 0.79.1 (0.126.0: and the channel state file's holder — signature-gated the same way): the kit holder answers every wallet origin (signature-gated, no credentials)
  if (path === '/v1/state') kitHolder.openCors(res);   // 0.136.0: a wallet's statement and its pass — the node key's proof, every wallet origin
  if (path.startsWith('/v1/tower/')) kitHolder.openCors(res);   // 0.128.0: the tower's routes — signature-gated the same way
  if (path.startsWith('/subs/')) kitHolder.openCors(res);   // 0.134.0: the plan server's public answers — a subscriber's wallet may be served from any origin; every request that changes anything is signed or tagged
  if (method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (moved142 && REFUSE_WEB_FORMS) {   // 0.142.0 (F5): after the CORS headers, so a wallet's page can read the answer
    console.log(`[RPC] the web form of ${moved142} was refused (${method} ${path}) — LIJOX_WEB_FORMS=refuse`);
    return jsonResponse(res, { ok: false, error: 'this request is taken inside the Lightning connection only', code: 'INSIDE_ONLY', method: moved142 }, 426);
  }

  // 0.109.0 (S61, DP 2026-10-19 — the Black start page at every provider, a LIJOX standard like the watchtower): GET
  // /recover serves the wallet site's own /recover page, the one self-contained file, shipped with this release (its hash
  // in RELEASES.md). A user with only the 12 words reaches it at any provider when lightninginajar.xyz does not open. The
  // page asks the providers and the chain servers only; this box learns nothing from it. Same CSP as the site's.
  if ((path === '/recover' || path === '/recover/' || path === '/recover/index.html') && method === 'GET') {
    if (!RECOVER_PAGE) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('no Black start page in this release'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, must-revalidate', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https: wss:; worker-src 'self' blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'" });
    res.end(RECOVER_PAGE); return;
  }

  // 0.163.0: PROVIDERS CHECK EACH OTHER — what this provider saw of the others, signed with this node's key
  // (uptime-watch.js). Open to anyone, served from memory: a request costs LND nothing.
  if (path === '/v1/uptime-report' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(uptimeWatch.answer()));
  }

  // Health check — no auth required
  if (path === '/health' && method === 'GET') {
    // 0.113.1 (F16): one getinfo per two seconds, whoever asks — the route is public and was a live LND call per hit
    /* v0.55.4: scope-free heartbeat parse. 0.55.1 referenced an
       out-of-scope parse var; its try/catch swallowed the ReferenceError,
       silently dropping every v539 heartbeat (second-send starvation). */
    { const _m = String(req.url||'').match(/[?&]client(?:_pubkey)?=([0-9a-fA-F]{66})/); if (_m) { walletContactTouch(_m[1].toLowerCase(), 'http'); console.log(`[HB] health ping from ${_m[1].slice(0,16)}… (contact only — the awake proof is the signed /v1/heartbeat since 0.116.0)`); } }   // 0.116.0 (F10): no awake stamp from a typed pubkey  /* v0.55.5: the [HTTP] logger strips query strings, so the heartbeat must announce itself */
    try {
      const info = (Date.now() - _healthInfo.at < 2000 && _healthInfo.info) ? _healthInfo.info : (_healthInfo = { at: Date.now(), info: await lndGet('/v1/getinfo') }).info;   // 0.113.1 (F16)
      // v0.5: include chain bridge status if running
      // v0.7: also surface gRPC stream counts and tip cache state for ops visibility
      const chain_bridge_status = chainBridge
        ? {
            enabled: true,
            registered_peers: chainBridge.registrySize(),
            streams: chainBridge.streamCounts(),
          }
        : { enabled: false };
      // v0.17: htlc-interceptor status. Counters come from the wrapper
      // (htlcs_seen, reconnects, errors); jit_matches is our own.
      // v0.18: filter internal-only `_lastWrite` from getCounters() output.
      const rawCounters = htlcInterceptor ? htlcInterceptor.getCounters() : {};
      const publicCounters = {};
      for (const k of Object.keys(rawCounters)) {
        if (!k.startsWith('_')) publicCounters[k] = rawCounters[k];
      }
      const interceptor_status = htlcInterceptor
        ? {
            enabled: true,
            ...publicCounters,
            jit_matches: interceptorJitMatches,
            pending_jit_buys: pendingJitBuys.size,
            last_match: interceptorLastMatch,
            // v0.18 Phase D.2:
            offline_htlcs_held:               pendingHtlcsForOfflineWallets.size,
            offline_htlcs_held_total:         offlineHtlcsHeld,
            offline_htlcs_settled:            offlineHtlcsSettled,
            offline_htlcs_failed:             offlineHtlcsFailed,
            trampoline_forwards_attempted:    trampolineForwardsAttempted,
            trampoline_forwards_succeeded:    trampolineForwardsSucceeded,
            trampoline_forwards_failed:       trampolineForwardsFailed,
            jit_guard:                        (() => { const c = jitGuard.counts(); return { level: c.level, failed_24h: c.failed_24h, halted: !!c.halted }; })(),   // 0.104.0
            in_flight_opens:                  inFlightOpens.size,
            watchdogs:                        htlcWatchdogs.size,
          }
        : { enabled: false };
      // v0.53 (P7 fingerprint audit): the default /health answers what
      // wallets actually consume (ok, active_channels, interceptor
      // enabled+connected) plus operator-chosen identity — and withholds
      // box-profiling detail (lnd version, ops counters, per-wallet
      // bridge counts) unless HEALTH_DETAIL=on.
      const HEALTH_DETAIL = (process.env.HEALTH_DETAIL || 'off') === 'on';
      const base = {
        ok:              true,
        node:            CONFIG.node.pubkey,
        name:            CONFIG.node.name,
        active_channels: info.num_active_channels,
        synced:          info.synced_to_chain,
        ws_proxy_port:   CONFIG.adapter.ws_port,
        channel_limits:  {
          min_sats: CONFIG.channel.min_sats,
          max_sats: CONFIG.channel.max_sats,
        },
        chain_bridge:    HEALTH_DETAIL ? chain_bridge_status
                                       : { enabled: !!chainBridge },
        interceptor:     HEALTH_DETAIL ? interceptor_status
                                       : { enabled: !!htlcInterceptor,
                                           connected: (rawCounters.connected !== undefined ? rawCounters.connected : null) },
        kit_holder:      kitHolder.capability,   // 0.79.0: LIJOX Black Start BS1 — this box keeps sealed escape kits
        tower:           towerCapability(),   // 0.128.0: LIJOX watch duty W1 — this box keeps wallets' encrypted penalty transactions and watches the chain for them (offered only while it is watching)
        bolt12:          onionPeers.status(),    // 0.149.0: numbers only — the connections asked for and made for wallets paying offers (onion-peers.js)
        offers:          offersLink.status(),    // 0.150.0: numbers only — whether the offers helper is on and seen, and the calls passed to it (offers-link.js)
        offer_hold:      offerHold.status(),     // 0.152.0: numbers only — payments held for a closed payee at this provider (offer-hold.js)
        rpc:             chainBridge ? lijoxRpc.capability : null,   // 0.137.0: { lsps0: true } — this provider takes requests inside the Lightning connection (LSPS0, message 37913); what it serves there it says inside the connection (lijox.hello). null without the chain bridge: no message stream
        state_pass:      stateMarks.capability,    // 0.136.0: this box keeps a wallet's high marks and gives the pass for its tunnel (required: whether a wallet without a pass is refused)
        peer_storage:    peerStorage.capability,   // 0.126.0: this box holds a wallet's channel state file (BOLT #1110's file over HTTPS; max_bytes 65531)
        recover_page:    RECOVER_BUILD,          // 0.109.0: the Black start page served at /recover (its build), null when the release carries none
        push_key:        Object.assign({}, pushRail.capability, pushRail.summary()),   // 0.82.0: this box locks and delivers Push Keys
        subs:            subs.capability(),       // 0.134.0: LIJOX Subscriptions for sellers — { url } of this provider's sidecar, or null
        wake_schedule:   subs.wakeCapability(),   // 0.134.0: POST /v1/wake/schedule — a wallet's reminder times (times only)
        wake_push:       PUSH_ENABLED ? { enabled: true, key: VAPID_PUBLIC_KEY } : { enabled: false },   // 0.150.2: this provider's OWN public key for wake notifications — a wallet subscribes with it; a subscription made for another key is refused by the push service when this box sends
        one_use:         subs.oneUse(),           // 0.134.0: one-use addresses — { host } when this provider has set LNURLP_ONE_USE_HOST, or null
        zaps:            zaps.capability(),   // 0.131.0: NIP-57 · 0.132.0: { enabled, choice: 'wallet' } — whether this provider OFFERS zaps; which addresses take them is each wallet's choice
        lnurl_fetch:     { enabled: true },   // 0.119.3 (S66, item 2): POST /v1/lnurl/fetch — the provider fetches a payee's pay terms or invoice for a phone the payee refused
        onchain_pay:     onchainPay.capability(),   // 0.120.0: Lightning pays on-chain — offered or not, the flat fee, the limits, the take-back window
        merge:           merge.capability(),   // 0.159.0: several channels made into one — offered or not, into a channel the wallet has, into a new one, the merge fee
        whole:           whole.capability(),   // 0.157.0: a code that takes no shards is paid whole by this provider — offered or not, the largest amount, the lock asked of the shards
        jit_funding_hold: jitFunding.capability(),   // 0.124.0: wallet trusts LSP — held funding offered (enabled, the key, the wallet's bit)
        nwc:             Object.assign({}, nwc.capability, nwc.summary()),   // 0.86.0: NWC offered here? the relay's address, the counts
        filter_server:   (filterStatus.ok && filterStatus.url) ? { url: filterStatus.url, sp: filterStatus.sp } : null,   // 0.87.0: this box's block-filter server, as the LIJOX record offers it
      };
      if (HEALTH_DETAIL) base.lnd_version = info.version;
      // 0.93.0 (S57): a registered copy's heartbeat — alive, how many of this provider's channels it knows, its backup
      // number; the answer names any other copy of the same wallet alive with it
      { const u = String(req.url || '');
        const mc = u.match(/[?&]client(?:_pubkey)?=([0-9a-fA-F]{66})/), ms = u.match(/[?&]session=([0-9a-f]{32})(?:&|$)/);
        if (mc && ms) {
          const mk = u.match(/[?&]known=(\d{1,6})(?:&|$)/), mb = u.match(/[?&]bn=(\d{1,15})(?:&|$)/);
          const cv = copyWatch.beat(mc[1].toLowerCase(), ms[1], mk ? Number(mk[1]) : NaN, mb ? Number(mb[1]) : NaN);
          if (cv) {
            base.copies = cv;
            if (cv.others.length) console.log(`[Copies] ${mc[1].toLowerCase().slice(0, 16)}: ${cv.others.length + 1} copies open at once — both told`);
          }
        } }
      return jsonResponse(res, base);
    } catch (e) {
      return jsonResponse(res, { ok: false, error: e.message }, 503);
    }
  }

  // v0.19: LIJOX registry routes are PUBLIC (signed-challenge auth, see
  // registry.js). MUST dispatch BEFORE the authOk gate below -- adapter
  // secret is the wrong auth model for these endpoints. Any exception
  // here logs + 500s rather than falling through to the auth gate.
  if (path.startsWith('/v1/tower/') && method === 'POST') {   // 0.128.0 (S69): public, signed by the wallet's key for this tower — the penalty transactions
    try { return await handleTower(req, res, ip, path.slice('/v1/tower/'.length)); }
    catch (e) { console.error('[TOWER] handler threw:', e); return errResponse(res, 'Internal error', 500); }
  }
  if (path === '/v1/state' && method === 'POST') {   // 0.136.0 (S71): public, the node key's proof — a wallet's statement of its channel records, and its pass
    try { return await handleState(req, res, ip); }
    catch (e) { console.error('[State] handler threw:', e); return errResponse(res, 'Internal error', 500); }
  }
  if (path.startsWith('/v1/peer-storage/') && method === 'POST') {   // 0.126.0 (S68): public, signed-challenge auth — the channel state file
    try { return await handlePeerStorage(req, res, ip, path.slice('/v1/peer-storage/'.length)); }
    catch (e) { console.error('[PeerStorage] handler threw:', e); return errResponse(res, 'Internal error', 500); }
  }
  if (path === '/lsps/registry/my-channels' && method === 'POST') {   // 0.92.0 (S57): public, signed-challenge auth, read-only
    try { return await handleMyChannels(req, res, ip); }
    catch (e) { console.error('[MyChannels] handler threw:', e); return errResponse(res, 'Internal error', 500); }
  }
  if (path === '/lsps/registry/recover-close' && method === 'POST') {   // 0.70.0 (S44): public, signed-challenge auth
    try { return await handleRecoverClose(req, res, ip); }
    catch (e) { console.error('[Recover] handler threw:', e); return errResponse(res, 'Internal error', 500); }
  }
  if (path.startsWith('/lsps/registry/')) {
    try {
      const handled = await registryRouter.tryHandle(req, res, parsed);
      if (handled) return;
    } catch (e) {
      console.error('[Registry] handler threw:', e);
      return errResponse(res, 'Internal error', 500);
    }
  }

  // D-1 2c: push-subscribe is a PUBLIC signed-challenge route (same auth model
  // as the LIJOX registry). MUST dispatch before the authOk gate below.
  if (path === '/lsps2/push-subscribe' && req.method === 'POST') {
    try {
      await handlePushSubscribe(req, res);
      return;
    } catch (e) {
      console.error('[PUSH] subscribe handler threw:', e);
      return errResponse(res, 'Internal error', 500);
    }
  }

  // 0.79.0 (S48, DP GO — LIJOX BLACK START BS1): the KIT HOLDER is PUBLIC — a wallet PUTs its
  // sealed escape kit under its own signature (verified with Node's crypto; newest seq wins);
  // anyone may GET a kit by npub (ciphertext; the words alone open it). See kits.js.
  if (path === '/v1/kit') {
    if (await kitHolder.handle(req, res, path, method, ip, readBody, jsonResponse)) return;
  }
  // 0.82.0 (S49, DP GO — PUSH KEY step B): /push/quote and /push/status/<hash> are public reads; lock, claim
  // and deliver carry the route token; void carries the sender's node-key signature. See push.js.
  if (path.startsWith('/push/')) {
    if (await pushRail.handle(req, res, path, method, ip, readBody, jsonResponse)) return;
  }
  // 0.120.0 (S66, Lightning pays on-chain): quote / open / release (POST) and status (GET) — every one signed by the
  // wallet's node key (lnurlpAuthCheck over "onchain-pay"); a record answers only the wallet whose key is on it. See onchain-pay.js.
  if (path.startsWith('/v1/onchain-pay/')) {
    if (await onchainPay.handle(req, res, path, method, ip, readBody, jsonResponse)) return;
  }
  // 0.157.0 (a code that takes no shards, paid whole): quote and cancel (POST) and status (GET) — every one signed by the
  // wallet's node key (lnurlpAuthCheck over "whole") or made inside its Lightning connection; a record answers only
  // the wallet whose key is on it. See whole.js.
  if (path.startsWith('/v1/merge/')) {   // 0.159.0
    if (await merge.handle(req, res, path, method, ip, readBody, jsonResponse)) return;
  }
  if (path.startsWith('/v1/whole/')) {
    if (await whole.handle(req, res, path, method, ip, readBody, jsonResponse)) return;
  }
  // 0.124.0 (wallet trusts LSP): the wallet asks what became of a held JIT funding — its own records only, by its node
  // pubkey and the funding outpoint "txid:vout". The engine's audit drops a channel it owns nothing in when the answer
  // is "abandoned" (the message never reached it — it was away); any other answer, or none, leaves the channel alone.
  if (method === 'GET' && path === '/v1/jit-funding/status') {
    if (!authOk(req)) return errResponse(res, 'Unauthorized', 401);
    const q = new URL(req.url, 'http://lsp.local').searchParams;
    const client = String(q.get('client_pubkey') || '').toLowerCase(), funding = String(q.get('funding') || '').toLowerCase();
    if (!/^0[23][0-9a-f]{64}$/.test(client)) return errResponse(res, 'client_pubkey must be a node pubkey', 400);
    if (!/^[0-9a-f]{64}:[0-9]{1,5}$/.test(funding)) return errResponse(res, 'funding must be txid:vout', 400);
    try { leaseTouch(client, 'api:/v1/jit-funding/status'); } catch (_) {}
    const st = jitFunding.status(client, funding);
    if (!st) return jsonResponse(res, { ok: false, error: 'not found' }, 404);
    return jsonResponse(res, Object.assign({ ok: true }, st), 200);
  }
  // 0.86.1 (DP's field test, step 2): the NWC routes dispatch on THEIR OWN prefix — 0.86.0 had this line inside the
  // /push/ block above, so /v1/nwc/register fell through to the generic 404 ("Not found") and no [NWC] line was logged.
  if (path.startsWith('/v1/nwc/')) {
    if (await nwc.handle(req, res, path, method, ip, readBody, jsonResponse)) return;   // /v1/nwc/register | /v1/nwc/unregister
  }
  // 0.97.0 (S58): LIJOX's Tatara — public routes on their own prefix (404 when the module is off)
  if (path === '/tatara' || path.startsWith('/tatara/')) {
    if (await tatara.handle(req, res, path, method, ip, readBody, jsonResponse)) return;
  }

  // v0.21: LEASE POLICY is a PUBLIC read (static JSON, zero I/O) — the
  // wallet fetches it once to render the Connections expiry line. The
  // fuller LIJOX manifest carries lease_ttl inside the signed envelope;
  // this endpoint is the v1 bridge until the manifest work lands.
  if (path === '/lease/policy' && req.method === 'GET') {
    return jsonResponse(res, {
      ok: true,
      enabled: CONFIG.lease.enabled,
      lease_ttl_days: CONFIG.lease.days,
      heard_from: 'any authenticated peer connection resets the clock',
    });
  }

  // v0.22: RATES is a PUBLIC read — see the module above. Wallets call
  // this; only the LSP's own IP ever touches the upstream ticker.
  if (path === '/rates' && req.method === 'GET') {
    return ratesHandler(res);
  }

  // S26: attempt journal read. Hash-scoped — the caller must already hold
  // the payment hashes (they are its own invoices), so this reveals nothing
  // a guesser could reach; capped to keep it from becoming a scanner.
  if (path === '/attempts' && req.method === 'GET') {
    let hashes = [];
    try {
      const q = new URL(req.url, 'http://lsp.local').searchParams;
      hashes = String(q.get('hashes') || '').split(',')
        .map((h) => h.trim().toLowerCase())
        .filter((h) => /^[0-9a-f]{64}$/.test(h))
        .slice(0, 50);
    } catch (e) { hashes = []; }
    const attempts = {};
    for (const h of hashes) { if (attemptJournal[h]) attempts[h] = attemptJournal[h]; }
    return jsonResponse(res, { ok: true, attempts });
  }

  // v0.23: DELEGATE PAYMENT — self-contained module (see delegate.js;
  // design ledgered in docs/session25.md). Own auth model: register and
  // void self-authenticate via the slip's node-key signature; the spend
  // endpoint requires DELEGATE_SECRET (Page-scoped — the master adapter
  // secret never leaves this box). Disable = comment this branch.
  if (path.startsWith('/delegate/')) {
    return lijDelegate.handle(req, res, path, req.method, lndRequest);
  }

  // ── OPEN-INTENT v1 (v0.35.0) — docs/openintent-v1.md; pre-auth like
  // /delegate (client-signed objects, possession-gated at the handler).
  if (path === '/openintent' || path.startsWith('/openintent/')) {
    return handleOpenIntent(req, res, path, method,
      viaConn ? 'peer:' + viaConn : String(req.headers['cf-connecting-ip'] || (req.socket && req.socket.remoteAddress) || '?'), viaConn);   // 0.141.0 (F3b): a request inside the connection is limited per wallet, not all of them as one address
  }

  // 0.150.0: the two answers for the offers helper — for a program on this box only, behind the shared secret. A request
  // that came through a tunnel or a proxy carries a forwarding header and is not the helper's. Off = not found here.
  if (offersLink.on() && (path === '/offers/facts' || path === '/offers/connect' || path === '/offers/jit' || path === '/offers/wake' || path === '/offers/hold_go')) {
    if (req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['forwarded'] || !offersLink.secretOk(req.headers['x-offers-secret'])) {
      return jsonResponse(res, { ok: false, error: 'auth' }, 401);
    }
    try {
      if (method === 'GET' && path === '/offers/facts') {
        const q = new URL(req.url, 'http://127.0.0.1').searchParams;
        return jsonResponse(res, await offersLink.facts(q.get('wallet'), q.get('amount_msat')));
      }
      if (method === 'POST' && path === '/offers/connect') {
        // the bounded connect of 0.149.0, counted against the wallet whose offer is being answered
        const b = await readBody(req, 4096);
        const r = await onionPeers.connect(String((b && b.wallet) || '').toLowerCase(), { node: String((b && b.node) || '') });
        return jsonResponse(res, (r && r.body) || { ok: false, error: 'no answer' }, (r && Number.isInteger(r.status)) ? r.status : 500);
      }
      if (method === 'POST' && path === '/offers/jit') {
        // 0.151.0: a promise of a new channel for one payment on a wallet's code (offers-link.js `jit`). A refusal is
        // an answer the helper reads, not an error of the call: 200 either way.
        return jsonResponse(res, await offersLink.jit(await readBody(req, 4096)));
      }
      if (method === 'POST' && path === '/offers/wake') {
        // 0.152.0: the push "a payment is waiting" for a closed wallet (offers-link.js `wake`); 200 either way
        return jsonResponse(res, await offersLink.wake(await readBody(req, 1024)));
      }
      if (method === 'POST' && path === '/offers/hold_go') {
        // 0.152.0: "send it now" came back for a payment held here (or the payee's channel at this provider is
        // active): the held payment is let go (offer-hold.js `go`); 200 either way — the helper reads the answer
        const b = await readBody(req, 1024);
        return jsonResponse(res, offerHold.go(String((b && b.payment_hash) || ''), String((b && b.how) || '').slice(0, 80)));
      }
    } catch (e) { return jsonResponse(res, { ok: false, error: String((e && e.message) || e).slice(0, 160) }, 400); }
    return jsonResponse(res, { ok: false, error: 'not found' }, 404);
  }
  // (the end of 0.150.0's two answers)

  // ── TAPEDROP (v0.36.0) — mobile flight-recorder evidence pipe.
  if (method === 'POST' && path === '/tapedrop') {
    return handleTapeDrop(req, res,
      viaConn ? 'peer:' + viaConn : String(req.headers['cf-connecting-ip'] || (req.socket && req.socket.remoteAddress) || '?'));   // 0.142.0: per wallet inside the connection
  }

  // All other routes require auth
  // ── LNURLp public surface — v0.26.0 (S30). The payRequest + callback MUST
  // be world-reachable (arbitrary payer wallets); /lnurl/register self-checks
  // authOk (adapter-secret header) so everything lives in one block.
  if (method === 'GET' && path.startsWith('/.well-known/lnurlp/')) {
    const name = path.slice('/.well-known/lnurlp/'.length).toLowerCase();
    const rec = lnurlpRegistry[name];
    if (!rec || subsLib.isSellingName(name) || (subsLib.isOneUseName(name) && rec.used)) return jsonResponse(res, { status: 'ERROR', reason: 'unknown name' }, 404);   // 0.134.0
    const host = (subsLib.isOneUseName(name) && subs.oneUseHost) ? subs.oneUseHost : (req.headers.host || 'lsp');   // 0.134.0: a one-use name's callback is under the host this provider set, as its address is
    const chan = await lnurlpClientChannel(rec.client_pubkey);
    // 0.125.0: the Register answer (the flag on the shop's own QR) or the plain one
    const isRegister = parsed.searchParams.has('register');
    const answer = {
      tag: 'payRequest',
      callback: 'https://' + host + '/lnurl/cb/' + name,
      minSendable: lnurlpMinMsat(chan, rec.client_pubkey),   // v0.31.0 honest / v0.32.0 escalated
      maxSendable: CONFIG.lsps2.variable_ceiling_msat,
      metadata: lnurlpMetadata(name, lnurlpAddrHost(req, rec, name), isRegister ? rec.display : null),   // 0.68.0: the address host; 0.119.1: the display name; 0.125.0: on the Register answer only
      commentAllowed: LNURLP_COMMENT_MAX,   // 0.81.0 (S49, DP): the payer may write to the payee (LUD-12)
    };
    if (!isRegister) Object.assign(answer, zaps.answerFields(name));   // 0.131.0: allowsNostr + nostrPubkey (NIP-57) on the plain answer only · 0.132.0: only while THIS address's wallet has zaps on — else nothing, as before 0.131.0
    if (isRegister) {
      const cur = lnurlpRegisterCurrency(rec);
      let stamp = '-';
      if (cur) { const s = regQuote.make({ name, code: cur.code, milli: cur.milli, decimals: cur.decimals }); stamp = s.stamp; cur.entry.quote.expires = s.exp_s; answer.currencies = [cur.entry]; }
      if (cur) answer.payerUnitsAllowed = true;   // 0.156.0: this callback takes the payor's own figure (payer_code, payer_units) beside the amount — a note for the shop's Register, never a change to the invoice
      answer.callback = 'https://' + host + '/lnurl/cb/' + name + '/r/' + stamp;
    }
    return jsonResponse(res, answer);
  }
  if (method === 'GET' && path.startsWith('/lnurl/cb/')) {
    // 0.125.0: /lnurl/cb/<name> is the plain callback; /lnurl/cb/<name>/r/<stamp> the Register's (the stamp is
    // case-sensitive; the name is not)
    const cbRest = path.slice('/lnurl/cb/'.length);
    const cbM = /^([^/]+)\/r\/([^/]{1,500})$/.exec(cbRest);
    const isRegisterCb = !!cbM;
    const name = (cbM ? cbM[1] : cbRest).toLowerCase();
    const rec = lnurlpRegistry[name];
    if (!rec || subsLib.isSellingName(name) || (subsLib.isOneUseName(name) && rec.used)) return jsonResponse(res, { status: 'ERROR', reason: 'unknown name' }, 404);   // 0.134.0: a selling hash is minted at the local door alone
    // the stamp, the amount and the one-use rule: register-quote.js decides (pure, tested) — the stamp must be the
    // provider's own, unchanged, within its ten minutes and unused, or the request is a plain one. NEVER a refusal over
    // the stamp (DP: "no invoice is rejected unless the wallet or merchant modifies the rate").
    const cbD = regQuote.decide({ stampText: isRegisterCb ? cbM[2] : null, name, amountRaw: parsed.searchParams.get('amount'), entries: rec.entries || [], nowS: lnurlpNowS(),
      liveMilli: (code, dec) => ((ratesCache && ratesCache.rates && (Date.now() - ratesCache.fetched_at_ms) <= RATES_STALE_MS) ? registerQuote.multiplierMilli(Number(ratesCache.rates[code]), dec) : null) });
    if (cbD.same) {
      console.log(`[LNURLP] ${name}: the same Register stamp and amount again — the same invoice returned hash=${cbD.same.hash.slice(0, 16)}…`);
      return jsonResponse(res, { pr: cbD.same.pr, routes: [] });
    }
    const amt = cbD.amt; const quote = cbD.quote; const stampWhy = cbD.why;
    const chan = await lnurlpClientChannel(rec.client_pubkey);
    const minMsat = BigInt(lnurlpMinMsat(chan, rec.client_pubkey));   // v0.31.0/v0.32.0: same helper as the quote
    if (amt < minMsat || amt > BigInt(CONFIG.lsps2.variable_ceiling_msat)) {
      return jsonResponse(res, { status: 'ERROR', reason: 'amount out of range' }, 400);
    }
    // 0.131.0: a zap request (NIP-57, the `nostr` parameter) on the PLAIN callback — checked here, before a hash is
    // reserved; a bad one is refused with its reason. Zaps off, or a Register callback: ignored, as before.
    // 0.132.0: read only while this address's wallet has zaps on — else ignored, and the payment is a plain one.
    let zapReq = null;
    if (!isRegisterCb) {
      const zc = zaps.fromCallback(name, parsed.search, amt);
      if (zc.error) {
        console.log(`[ZAP] ${name}: zap request refused — ${zc.error}`);
        return jsonResponse(res, { status: 'ERROR', reason: 'invalid zap request: ' + zc.error }, 400);
      }
      zapReq = zc.zap;
    }
    // 0.127.4: receivability first (see receive-words.js) — a payment this wallet cannot be delivered is refused HERE,
    // with its reason, before a hash is used and before the payer sends anything. No answer about the room → as before.
    {
      let _rcv = null; try { _rcv = await walletReceivable(rec.client_pubkey, amt); } catch (_) { _rcv = null; }
      const _rw = receiveWords.refusal(_rcv, { halted: jitGuard.halted(), blocked: jitGuard.walletBlocked(rec.client_pubkey) });
      if (_rw) {
        console.log(`[LNURLP] ${name}: ${amt} msat refused before minting — ${_rw}`);
        return jsonResponse(res, { status: 'ERROR', reason: _rw }, 400);
      }
    }
    // 0.67.0: never mint an expired hash (the wallet's engine would refuse
    // it); retire what we pass over so the pool count tells the truth.
    const nowS0 = lnurlpNowS();
    let entry = null;
    for (const e of (rec.entries || [])) {
      if (e.status !== 'free') continue;
      if (Number(e.expires || 0) <= nowS0) { e.status = 'expired'; continue; }
      entry = e; break;
    }
    if (!entry) { lnurlpPersist(); return jsonResponse(res, { status: 'ERROR', reason: 'no capacity — receiver must refresh their pay code' }, 503); }
    // 0.67.0 (bedtime security item): a public endpoint that burns a hash per
    // call gets a per-IP ceiling — 60 mints a minute is a café on one NAT, not a bot.
    if (lnurlpMintLimited(String(req.headers['cf-connecting-ip'] || (req.socket && req.socket.remoteAddress) || '?'))) {
      return jsonResponse(res, { status: 'ERROR', reason: 'too many requests — try again in a minute' }, 429);
    }
    entry.status = 'reserved';
    entry.amount_msat = amt.toString();
    entry.reserved_at = Date.now();
    delete entry.register; delete entry.pr;   // 0.125.0: written below, after the invoice exists
    delete entry.zap; if (zapReq) entry.zap = zaps.entryRecord(zapReq);   // 0.131.0: the request kept for the receipt
    // 0.81.0: the payer's note rides the callback (LUD-12 `comment`); cleaned, kept on the entry, never logged
    const _note = lnurlpCleanNote(parsed.searchParams.get('comment'));
    if (_note) { entry.note = _note; entry.note_ts = Date.now(); } else { delete entry.note; delete entry.note_ts; }
    lnurlpPersist();
    let hodl;
    try {
      // v0.30.0 (S30): explicit public-road hints + private flag, with
      // graceful fallbacks if LND dislikes the combination.
      const pubHints = await lnurlpBuildPublicHints(amt);
      // v0.31.0 (S30): LUD-06 seal — the invoice carries `h` =
      // SHA-256 of the EXACT metadata string served (no `d`, no memo,
      // no second string to drift). cltv 400→144: a day of hold
      // headroom without demanding 2.8 days of sender HTLC lockup.
      const metaStr = lnurlpMetadata(name, lnurlpAddrHost(req, rec, name), isRegisterCb ? rec.display : null);   // 0.68.0: sealed under the address host; 0.119.1: the display name; 0.125.0: each callback seals the answer that named it
      const mintBody = {
        hash: Buffer.from(entry.hash, 'hex').toString('base64'),
        value_msat: amt.toString(),
        description_hash: require('crypto').createHash('sha256').update(zapReq ? zapReq.text : metaStr, 'utf8').digest('base64'),   // 0.131.0: a zap's invoice is tied to the zap request alone, by its description hash (NIP-57 step 6)
        expiry: quote ? String(registerQuote.STAMPED_INVOICE_LIFE_S) : '1200',   // 0.67.0: an unpaid reservation lives 20 min (was 60) — a payer pays in seconds; a griefer burns fewer hashes · 0.125.0: an invoice at an agreed rate lives 10 min, so a rate never lives longer than 20 in all
        cltv_expiry: '144',
        private: true,
      };
      if (pubHints.length) mintBody.route_hints = pubHints;
      try {
        hodl = await lndPost('/v2/invoices/hodl', mintBody);
      } catch (e1) {
        if (pubHints.length) {
          console.warn(`[LNURLP] mint with hints+private refused (${e1.message}) — retrying hints-only`);
          try {
            const b2 = Object.assign({}, mintBody); delete b2.private;
            hodl = await lndPost('/v2/invoices/hodl', b2);
          } catch (e2) {
            console.warn(`[LNURLP] hints-only refused (${e2.message}) — retrying private-only`);
            const b3 = Object.assign({}, mintBody); delete b3.route_hints;
            hodl = await lndPost('/v2/invoices/hodl', b3);
          }
        } else {
          throw e1;
        }
      }
    } catch (e) {
      entry.status = 'burned'; entry.burn_reason = 'hodl mint failed: ' + e.message;
      lnurlpPersist();
      return jsonResponse(res, { status: 'ERROR', reason: 'could not mint invoice' }, 500);
    }
    // 0.125.0: "this invoice, these msats, at this rate" — on the entry, with the invoice kept for the same-stamp retry
    if (quote) {
      entry.register = { stamp_id: quote.id, code: quote.code, decimals: quote.decimals, multiplier: quote.multiplier, invoice_msat: amt.toString(), units: registerQuote.unitsFor(amt, quote.milli).toString(), at: Date.now(), exp_s: lnurlpNowS() + registerQuote.STAMPED_INVOICE_LIFE_S };
      { const _pu = registerQuote.payerUnits(parsed.searchParams.get('payer_code'), parsed.searchParams.get('payer_units'), quote.code); if (_pu) { entry.register.payer_units = _pu; console.log(`[LNURLP] ${name}: the payor's own figure kept beside the record — ${_pu} ${quote.code} smallest unit(s) (the provider's own: ${entry.register.units}); the invoice and its msats are as asked`); } }   // 0.156.0 (the operator, 2026-12-20 and 12-21: the fiat the payor's wallet shows is sent through to the Register; "does not change the sats that are sent, only their fiat reflection") — read by register-quote.js's payerUnits: the stamp's own currency, 1–15 digits, not zero; anything else is left out, never refused
      entry.pr = hodl.payment_request;
      lnurlpPersist();
    }
    // 0.158.0: the payor changed the amount under the same stamp — the first unpaid request is taken back now that this
    // one exists and is on file (register-quote.js decides; lnurlpRegisterReplace holds the order that makes it safe)
    if (quote && cbD.replace) {
      if (lnurlpRegisterReplace(name, cbD.replace, entry)) console.log(`[LNURLP] ${name}: a new amount under the same Register stamp — ${amt} msat takes the place of the unpaid ${cbD.replace.register ? cbD.replace.register.invoice_msat : '?'} msat (hash=${cbD.replace.hash.slice(0, 16)}… → ${entry.hash.slice(0, 16)}…)`);
      else console.log(`[LNURLP] ${name}: a new amount under the same Register stamp, but a payment has arrived on the first invoice meanwhile (it is ${cbD.replace.status}) — the first goes its way; this one stands beside it hash=${entry.hash.slice(0, 16)}…`);
    }
    if (zapReq) { zaps.minted(entry, hodl.payment_request); lnurlpPersist(); console.log(`[ZAP] ${name}: zap request taken — the invoice is tied to it; the receipt follows the settle`); }   // 0.131.0 · 0.132.0: "tied to" (a hash, nothing is encrypted)
    lnurlpWatch(name, entry);
    console.log(`[LNURLP] ${name}: minted hold invoice ${amt} msat hash=${entry.hash.slice(0,16)}…${entry.note ? ' note=' + Array.from(entry.note).length + ' chars' : ''}${quote ? ` \u00b7 Register: ${entry.register.units} ${quote.code} smallest unit(s) at ${quote.multiplier} msat each, 10 min` : (isRegisterCb ? ' \u00b7 Register callback, no agreed rate (' + (stampWhy || 'no currency filed or no rate held') + ') \u2014 a plain request' : '')}`);
    return jsonResponse(res, { pr: hodl.payment_request, routes: [] });
  }
  // 0.81.0 (S49, DP): the payee reads the payer's note — token-gated, and only the hash's owner.
  if (method === 'GET' && path.startsWith('/lnurl/note/')) {
    if (!authOk(req)) return jsonResponse(res, { ok: false, error: 'auth' }, 401);
    const hash = path.slice('/lnurl/note/'.length).toLowerCase();
    const who = String(parsed.searchParams.get('client_pubkey') || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash) || !/^[0-9a-f]{66}$/.test(who)) return jsonResponse(res, { ok: false, error: 'bad request' }, 400);
    let hit = null, owner = null;
    for (const rec of Object.values(lnurlpRegistry)) {
      const e = ((rec && rec.entries) || []).find((x) => x && x.hash === hash);
      if (e) { hit = e; owner = String(rec.client_pubkey || '').toLowerCase(); break; }
    }
    // 0.116.0 (F14, the second half): the owner proves the key — the proof fields in the query, over `note:<hash>:<client>`
    { const npr = lnurlpAuthCheck(webFormLib.carry(req, proofFromQuery(parsed.searchParams)), 'lnurl-note', who, 'note:' + hash + ':' + who); if (!npr.ok) return jsonResponse(res, { ok: false, error: 'auth: ' + npr.code }, npr.status); }
    if (!hit) return jsonResponse(res, { ok: false, error: 'unknown hash' }, 404);
    if (owner !== who) return jsonResponse(res, { ok: false, error: 'not yours' }, 403);
    touchWalletActive(who);
    return jsonResponse(res, { ok: true, note: hit.note || null, ts: hit.note_ts || null, status: hit.status || null, register: lnurlpRegisterView(hit),   // 0.125.0: the agreed rate's record, for the shop's PAID screen
      subs: hit.subs ? { description: String(hit.subs.description || '') } : null,   // 0.134.0: what the invoice on this selling hash said — the seller's phone checks its tag before it takes the payment
      invoice_msat: hit.amount_msat ? String(hit.amount_msat) : null, delivered_msat: hit.delivered_msat ? String(hit.delivered_msat) : null, fee_kept_msat: hit.fee_kept_msat ? String(hit.fee_kept_msat) : null });   // 0.125.1: what the payor paid, what reached the payee and the provider's fee — the Register's fee line on the plain path too (DP's answer 7)
  }
  // 0.125.0 (Register amount sharing): the shop's Register reads its OPEN requests — invoices asked for at an agreed rate
  // and not yet settled — in the order they were asked for ("show every waiting payment, in the order requested", DP).
  // Token-gated and owner-only: the node key's proof (action lnurl-note) over `register-open:<name>:<client>`.
  if (method === 'GET' && path === '/lnurl/register/open') {
    if (!authOk(req)) return jsonResponse(res, { ok: false, error: 'auth' }, 401);
    const oName = String(parsed.searchParams.get('name') || '').toLowerCase();
    const oWho = String(parsed.searchParams.get('client_pubkey') || '').toLowerCase();
    if (!lnurlpNameSafe(oName) || !/^[0-9a-f]{66}$/.test(oWho)) return jsonResponse(res, { ok: false, error: 'bad request' }, 400);
    { const opr = lnurlpAuthCheck(webFormLib.carry(req, proofFromQuery(parsed.searchParams)), 'lnurl-note', oWho, 'register-open:' + oName + ':' + oWho); if (!opr.ok) return jsonResponse(res, { ok: false, error: 'auth: ' + opr.code }, opr.status); }
    const oRec = lnurlpRegistry[oName];
    if (!oRec) return jsonResponse(res, { ok: false, error: 'not found' }, 404);
    if (String(oRec.client_pubkey || '').toLowerCase() !== oWho) return jsonResponse(res, { ok: false, error: 'not yours' }, 403);
    touchWalletActive(oWho);
    const nowS1 = lnurlpNowS();
    const open = (oRec.entries || []).filter((e) => e && e.register && ((e.status === 'reserved' && Number(e.register.exp_s || 0) > nowS1) || e.status === 'accepted' || e.status === 'settle_pending'))
      .sort((a, b) => Number(a.register.at || 0) - Number(b.register.at || 0)).slice(0, 20).map(lnurlpRegisterView);
    return jsonResponse(res, { ok: true, name: oName, currency: oRec.currency || null, open, now_s: nowS1 });
  }
  if (method === 'GET' && path === '/quorum/defaults') {
    // v0.46 (S33, DP design): the LSP declares the default quorum endpoint
    // set; wallets merge additions on top, never fewer. World-readable —
    // reveals nothing but public explorer URLs.
    const eps = (process.env.LIJ_QUORUM_DEFAULT_ENDPOINTS || '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    const defaults = eps.length ? eps : [
      'https://blockstream.info/api',
      'https://mempool.space/api',
      'https://btcscan.org/api',
      'https://mempool.emzy.de/api',
    ];
    return jsonResponse(res, { ok: true, endpoints: defaults });
  }
  if (method === 'POST' && path === '/client/prefs') {
    if (!authOk(req)) return jsonResponse(res, { ok: false, error: 'auth' }, 401);
    const bodyStr = await new Promise((resolve) => {
      let b = '';
      req.on('data', (c) => { b += c; if (b.length > 8192) { req.destroy(); resolve(null); } });
      req.on('end', () => resolve(b));
      req.on('error', () => resolve(null));
    });
    let body = null;
    try { body = JSON.parse(bodyStr); } catch (e) {}
    // 0.132.0: THE WALLET'S ZAP CHOICE — a body { client_pubkey, zaps: true|false } with no hold_ms, proven by the node
    // key over `prefs-zaps:1` or `prefs-zaps:0` (the engine's lsp_proof, action "client-prefs"). Off is always taken.
    // On is refused (409 not_offered) while this provider does not offer zaps, so no "on" lies waiting to start
    // publishing on a day the wallet's holder did not pick. The choice covers every address the wallet owns here.
    if (body && typeof body.zaps === 'boolean' && body.hold_ms === undefined) return clientPrefsZaps(body, res);   // (the holding choice, below, is untouched)
    if (!body || !/^[0-9a-f]{66}$/.test((body.client_pubkey || '').toLowerCase())
        || typeof body.hold_ms !== 'number' || body.hold_ms < 0 || body.hold_ms > 86400000) {
      return jsonResponse(res, { ok: false, error: 'bad request' }, 400);
    }
    // 0.116.0 (F10): the dial is the wallet's — the node key's proof over `prefs:<hold_ms>` (engine v355), or nothing
    { const fpr = lnurlpAuthCheck(body, 'client-prefs', String(body.client_pubkey).toLowerCase(), 'prefs:' + String(body.hold_ms)); if (!fpr.ok) return jsonResponse(res, { ok: false, error: 'auth: ' + fpr.code }, fpr.status); }
    const pk = body.client_pubkey.toLowerCase();
    try { formCounts.web(pk, 'lijox.prefs_set'); } catch (_) {}   // 0.137.0: this request has a form inside the connection
    const hr = prefsSet(pk, { hold_ms: body.hold_ms });   // 0.137.0: the one function both forms call
    return jsonResponse(res, hr.body, hr.status);
  }
  // 0.116.0 (S63, Kimi round 2 F10 — DP "Agreed"): THE AWAKE PROOF. The page sends this every 30 s while it is open:
  // the node key's proof (engine v355 lsp_proof, action "heartbeat") over `hb:<unix s>`; within 90 s of now. It is the
  // ONLY thing that stamps walletLastActiveMs from HTTP — the replay gate and the wake gate read a proven stamp.
  if (method === 'POST' && path === '/v1/heartbeat') {
    if (!authOk(req)) return errResponse(res, 'Unauthorized', 401);
    let hb; try { hb = await readBody(req); } catch (e) { return errResponse(res, 'Invalid JSON body', 400); }
    const hpk = String((hb && hb.client_pubkey) || '').toLowerCase();
    if (!/^[0-9a-f]{66}$/.test(hpk)) return jsonResponse(res, { ok: false, error: 'client_pubkey required' }, 400);
    if (!proofTsOk(hb.ts)) return jsonResponse(res, { ok: false, error: 'ts outside the 90-s window' }, 400);
    const hpr = lnurlpAuthCheck(hb, 'heartbeat', hpk, 'hb:' + String(Math.floor(Number(hb.ts))));
    if (!hpr.ok) { console.warn(`[HB] heartbeat from ${hpk.slice(0, 16)}… refused: ${hpr.code}`); return jsonResponse(res, { ok: false, error: 'auth: ' + hpr.code }, hpr.status); }
    touchWalletActive(hpk);
    console.log(`[HB] awake heartbeat from ${hpk.slice(0, 16)}… (signed)`);
    return jsonResponse(res, { ok: true, active_window_ms: ACTIVE_WINDOW_MS });
  }
  // 0.134.0 (S71, LIJOX Subscriptions format §12): A WALLET'S REMINDER TIMES. The whole list is replaced; an empty list
  // deletes it. The node key's proof (action "wake-schedule") over `wake:<count>:<sha256 of the times joined by ','>`.
  // The provider is told times only; at each one it sends the wake push {"t":"due"} (the sweep above).
  if (method === 'POST' && path === '/v1/wake/schedule') {
    if (!authOk(req)) return errResponse(res, 'Unauthorized', 401);
    let wb; try { wb = await readBody(req); } catch (e) { return errResponse(res, 'Invalid JSON body', 400); }
    const wpk = String((wb && wb.node_pubkey) || '').toLowerCase();
    if (!/^[0-9a-f]{66}$/.test(wpk)) return jsonResponse(res, { ok: false, error: 'node_pubkey required' }, 400);
    if (!viaConn) { try { formCounts.web(wpk, 'lijox.wake_schedule'); } catch (_) {} }   // 0.141.0 (F3b): this request has a form inside the connection
    if (!proofTsOk(wb.ts)) return jsonResponse(res, { ok: false, error: 'ts outside the 90-s window' }, 400);
    const wt = subsLib.wakeTimes(wb.times, Math.floor(Date.now() / 1000));
    if (!wt.ok) return jsonResponse(res, { ok: false, error: wt.error }, 400);
    const wpr = lnurlpAuthCheck(wb, 'wake-schedule', wpk, subsLib.wakeRecordId(wt.times));
    if (!wpr.ok) { console.warn(`[SUBS] reminder times from ${wpk.slice(0, 16)}… refused: ${wpr.code}`); return jsonResponse(res, { ok: false, error: 'auth: ' + wpr.code }, wpr.status); }
    const kept = subs.wake.set(wpk, wt.kept);
    touchWalletActive(wpk);
    console.log(`[SUBS] reminder times of ${wpk.slice(0, 16)}…: ${kept} kept`);
    return jsonResponse(res, { ok: true, kept, push: !!pushSubs[wpk] });
  }
  // 0.134.0 (format §13): A SELLER'S REQUEST TO THE SIDECAR passes through here. The node key's proof (action
  // "subs-seller") over `subs-seller:<sha256 of the request's text as sent>`; the sidecar is handed the proven key and
  // the request, and its answer goes back as it came. The sidecar never sees a request this check did not pass.
  if (method === 'POST' && path === '/v1/subs/seller') {
    if (!authOk(req)) return errResponse(res, 'Unauthorized', 401);
    if (!subs.sellerOffered) return jsonResponse(res, { status: 'ERROR', code: 'NOT_OFFERED', reason: 'this provider does not offer subscriptions for sellers' }, 404);
    let sb; try { sb = await readBody(req, 262144); } catch (e) { return errResponse(res, 'Invalid JSON body', 400); }
    const spk = String((sb && sb.node_pubkey) || '').toLowerCase();
    const text = (sb && typeof sb.body === 'string') ? sb.body : '';
    if (!/^[0-9a-f]{66}$/.test(spk) || !text || text.length > 200000) return jsonResponse(res, { status: 'ERROR', code: 'BAD_REQUEST', reason: 'node_pubkey and body required' }, 400);
    let request = null; try { request = JSON.parse(text); } catch (_) {}
    if (!request || typeof request !== 'object' || Array.isArray(request)) return jsonResponse(res, { status: 'ERROR', code: 'BAD_REQUEST', reason: 'the body is not a JSON object' }, 400);
    const spr = lnurlpAuthCheck(sb, 'subs-seller', spk, subsLib.sellerRecordId(text));
    if (!spr.ok) { console.warn(`[SUBS] seller request from ${spk.slice(0, 16)}… refused: ${spr.code}`); return jsonResponse(res, { status: 'ERROR', code: 'BAD_SIG', reason: 'auth: ' + spr.code }, spr.status); }
    touchWalletActive(spk);
    const sa = await subs.toSidecar('/seller', { seller: spk, selling_name: subsLib.sellingNameFor(spk), provider_node: String(CONFIG.node.pubkey || '').toLowerCase(), request });
    return jsonResponse(res, sa.json, sa.code >= 200 && sa.code < 600 ? sa.code : 502);
  }
  // 0.134.0 (format §13): THE LOCAL DOOR — the sidecar on this box alone (the shared secret, a loopback socket, no mark
  // of the public front). Only the adapter writes to LND, so the sidecar asks here:
  //   /v1/subs/info     this node's key, the hold ceiling, the seller service's fee
  //   /v1/subs/mint     an invoice on a SELLER's next selling hash (a wallet user who sells)
  //   /v1/subs/invoice  a plain invoice of THIS node (a business selling from its own node)
  //   /v1/subs/states   what became of invoices it asked for
  //   /v1/subs/rate     the rate this box holds for a currency
  if (method === 'POST' && /^\/v1\/subs\/(info|mint|invoice|states|rate)$/.test(path)) {
    if (!subs.sellerOffered || !subsLib.localDoorOk(req, subs.secret)) return errResponse(res, 'Not found', 404);
    let lb; try { lb = await readBody(req, 65536); } catch (e) { return errResponse(res, 'Invalid JSON body', 400); }
    if (path === '/v1/subs/info') return jsonResponse(res, { status: 'OK', node: String(CONFIG.node.pubkey || '').toLowerCase(), version: ADAPTER_LOGIC_VERSION, hold_cap_s: Math.floor(OFFLINE_HOLD_CAP_MS / 1000),
      fee_pct: subs.feePct || '0', fee_cap_sat: subs.feeCapSat, one_use_host: subs.oneUseHost || null, url: subs.url });
    if (path === '/v1/subs/states') return jsonResponse(res, { status: 'OK', states: await subsStates(lb && lb.hashes) });
    if (path === '/v1/subs/rate') {
      const code = String((lb && lb.code) || '');
      if (!/^[A-Z]{3}$/.test(code)) return jsonResponse(res, { status: 'ERROR', code: 'BAD_REQUEST', reason: 'code is a three-letter currency code' }, 400);
      if (!ratesCache || Date.now() - ratesCache.fetched_at_ms > RATES_TTL_MS) { try { await ratesFetchUpstream(); } catch (_) {} }
      const per = ratesCache && ratesCache.rates && (Date.now() - ratesCache.fetched_at_ms) <= RATES_STALE_MS ? Number(ratesCache.rates[code]) : NaN;
      if (!Number.isFinite(per) || per <= 0) return jsonResponse(res, { status: 'ERROR', code: 'RATE_UNAVAILABLE', reason: 'this box holds no fresh rate for ' + code }, 503);
      return jsonResponse(res, { status: 'OK', code, per_btc: per, fetched_at_ms: ratesCache.fetched_at_ms });
    }
    if (path === '/v1/subs/invoice') {
      const iq = subsLib.mintRequest(Object.assign({}, lb, { client_pubkey: String(CONFIG.node.pubkey || '') }));
      if (!iq.ok) return jsonResponse(res, { status: 'ERROR', code: 'BAD_REQUEST', reason: iq.error }, 400);
      try {
        const inv = await lndPost('/v1/invoices', { memo: iq.description, value_msat: iq.amountMsat.toString(), expiry: String(iq.expiryS) });
        const hh = Buffer.from(String(inv.r_hash || ''), 'base64').toString('hex');
        if (!inv.payment_request || !/^[0-9a-f]{64}$/.test(hh)) throw new Error('LND answered no invoice');
        console.log(`[SUBS] this node: a subscription invoice ${iq.amountMsat} msat, ${iq.expiryS} s, hash=${hh.slice(0, 16)}…`);
        return jsonResponse(res, { status: 'OK', pr: inv.payment_request, payment_hash: hh, node: String(CONFIG.node.pubkey || '').toLowerCase() });
      } catch (e) { console.error(`[SUBS] this node: the invoice could not be made: ${e.message}`); return jsonResponse(res, { status: 'ERROR', code: 'NOT_TAKING_PAYMENTS', reason: 'could not make the invoice' }, 500); }
    }
    const mq = subsLib.mintRequest(lb);
    if (!mq.ok) return jsonResponse(res, { status: 'ERROR', code: 'BAD_REQUEST', reason: mq.error }, 400);
    const mr = await subsMint(mq);
    return jsonResponse(res, mr.body, mr.code);
  }
  // 0.134.0: THE PLAN SERVER'S PUBLIC DOOR. /subs/<rest> is passed to the sidecar on this box (its /pub/<rest>) and
  // the answer goes back as it came — plans, agreements, status, invoices, the format's public side. No token: a
  // plan server is public, and every request that changes anything carries a subscriber's own signature or tag.
  // GET and POST only; a POST body of at most 64 KiB; a ceiling of requests per address.
  if (path.startsWith('/subs/')) {
    if (!subs.sellerOffered) return jsonResponse(res, { status: 'ERROR', code: 'NOT_OFFERED', reason: 'no plan server here' }, 404);
    if (method !== 'GET' && method !== 'POST') return jsonResponse(res, { status: 'ERROR', code: 'BAD_REQUEST', reason: 'GET or POST' }, 405);
    if (!/^\/subs\/[A-Za-z0-9._\/-]{1,200}$/.test(path) || path.includes('..') || path.includes('//')) return jsonResponse(res, { status: 'ERROR', code: 'UNKNOWN_PLAN', reason: 'no such plan' }, 404);   // a plan's address holds letters, digits, . _ - and / only
    if (!subsPublicLimit.hit(ip).ok) return jsonResponse(res, { status: 'ERROR', code: 'SLOW_DOWN', reason: 'too many requests — try again in a minute' }, 429);
    let pb = null;
    if (method === 'POST') { try { pb = await readBody(req, 65536); } catch (e) { return jsonResponse(res, { status: 'ERROR', code: 'BAD_REQUEST', reason: 'the body is not JSON, or over 64 KiB' }, 400); } }
    const pa = await subs.toSidecar('/pub/' + path.slice('/subs/'.length) + (parsed.search || ''), { method, body: pb, ip: LOG_CLIENT_IP ? ip : null });
    return jsonResponse(res, pa.json, pa.code >= 200 && pa.code < 600 ? pa.code : 502);
  }
  // 0.119.3 (S66, DP's UX list item 2 — the Bitcoin Jungle case): the provider fetches a payee's pay terms or invoice FOR
  // the phone, when the payee's server refused the browser (CORS). Route token; the URL checked and the body answered
  // verbatim by lnurl-fetch.js (https on 443 to a public address only, no redirects, 64 KiB, 10 s); the LUD-06 check
  // stays on the phone. Nothing is logged but a count: the payee is the wallet's business, not the operator's.
  if (method === 'POST' && path === '/v1/lnurl/fetch') {
    if (!authOk(req)) return errResponse(res, 'Unauthorized', 401);
    const lim = lnurlFetchIpLimit.hit(ip);
    if (!lim.ok) { lnurlFetchCounts.refused++; return errResponse(res, 'Rate limit exceeded', 429); }
    let fbody; try { fbody = await readBody(req); } catch (e) { return errResponse(res, 'Invalid JSON body', 400); }
    try { const cp = String((fbody && fbody.client_pubkey) || '').toLowerCase(); if (/^[0-9a-f]{66}$/.test(cp)) leaseTouch(cp, 'api:/v1/lnurl/fetch'); } catch (_) {}
    if (!webFormLib.callerOf(fbody)) { try { formCounts.web(String((fbody && fbody.client_pubkey) || '').toLowerCase(), 'lijox.lnurl_fetch'); } catch (_) {} }   // 0.139.0: this request has a form inside the connection
    lnurlFetchCounts.asked++;
    const out = await lnurlFetch.fetchForWallet(fbody && fbody.url);
    if (out.ok) lnurlFetchCounts.served++; else lnurlFetchCounts.refused++;
    if (lnurlFetchCounts.asked % 50 === 1) console.log(`[LNURL-FETCH] ${lnurlFetchCounts.asked} asked, ${lnurlFetchCounts.served} served, ${lnurlFetchCounts.refused} refused since start (URLs never logged)`);
    return jsonResponse(res, out, out.ok ? 200 : (out.error === 'notjson' || out.error === 'unreachable' || out.error === 'timeout' || out.error === 'redirect' || out.error === 'too_big' || out.error === 'resolve' ? 502 : 400));
  }
  if (method === 'POST' && path === '/v1/route/report') {   // 0.113.0 (S63): the wallet's signed routing report (route token + the node-key proof)
    if (!authOk(req)) return errResponse(res, 'Unauthorized', 401);
    let rbody; try { rbody = await readBody(req); } catch (e) { return errResponse(res, 'Invalid JSON body', 400); }
    return routeReportHandle(rbody, res, ip);
  }
  if (method === 'POST' && path === '/lnurl/register') {
    if (!authOk(req)) return jsonResponse(res, { ok: false, error: 'auth' }, 401);
    const bodyStr = await new Promise((resolve) => {
      let b = '';
      req.on('data', (c) => { b += c; if (b.length > 262144) { req.destroy(); resolve(null); } });
      req.on('end', () => resolve(b));
      req.on('error', () => resolve(null));
    });
    let body = null;
    try { body = webFormLib.carry(req, JSON.parse(bodyStr)); } catch (e) {}   // 0.146.1: this route reads its own body — the connection's mark is put on it, as readBody() does (a request inside the connection was asked for a signature here since 0.142.0)
    if (!body || !lnurlpNameSafe(String(body.name || '').toLowerCase())   // 0.113.1 (F18): __proto__ / constructor / prototype refused
        || !/^[0-9a-f]{66}$/.test((body.client_pubkey || '').toLowerCase())
        || !Array.isArray(body.hashes)) {
      return jsonResponse(res, { ok: false, error: 'bad request' }, 400);
    }
    const name = body.name.toLowerCase();
    // 0.134.0: a name with "--" is reserved — the wallet's own selling name, or a one-use name where this provider has
    // set its host; checked before the proof so a refused name spends no nonce
    const nameKind = subsLib.nameRule(name, String(body.client_pubkey).toLowerCase(), { sellerOffered: subs.sellerOffered, oneUseHost: subs.oneUseHost, exists: !!lnurlpRegistry[name], oneUseNamesOfWallet: subsOneUseNamesOf(body.client_pubkey) });
    if (!nameKind.ok) return jsonResponse(res, { ok: false, error: nameKind.error }, nameKind.status);
    // 0.112.0 (S63, F7): the node key's proof over THIS body — the name, the count and the hashes — or nothing happens
    let auth = lnurlpAuthCheck(body, 'lnurl-register', body.client_pubkey, lnurlpRegisterRecordId(name, body.hashes));
    if (!auth.ok && auth.status === 401 && auth.code !== 'signature required') {   // 0.119.0: the hash-alone form (engines before v358), this release only
      const old = lnurlpAuthCheck(body, 'lnurl-register', body.client_pubkey, lnurlpRegisterRecordIdV1(name, body.hashes));
      if (old.ok) { console.log(`[LNURLP] register: ${name} signed in the OLD form (the hashes alone — an engine before v358); accepted this release`); auth = old; }
    }
    if (!auth.ok) {
      console.warn(`[LNURLP] register ${name} by ${String(body.client_pubkey).slice(0, 16)}… refused: ${auth.code}`);
      return jsonResponse(res, { ok: false, error: 'auth: ' + auth.code }, auth.status);
    }
    const existing = lnurlpRegistry[name];
    if (existing && existing.client_pubkey.toLowerCase() !== body.client_pubkey.toLowerCase()) {
      return jsonResponse(res, { ok: false, error: 'name taken' }, 409);
    }
    const rec = existing || { client_pubkey: body.client_pubkey.toLowerCase(), entries: [], created: Date.now() };
    // 0.68.0: a new name is claimed at the neutral host first; taken there means
    // taken here (the wallet tries a longer name). Worker down = the name lives
    // on this LSP's host until the next boot sweep claims it.
    if (!existing && CONFIG.lnurlp.address_host && nameKind.kind === 'plain') {   // 0.134.0: a reserved name is never claimed at the shared host
      const c = await lnurlpNameAt('claim', name);
      if (c === 'taken') return jsonResponse(res, { ok: false, error: 'name taken' }, 409);
      if (c === 'ok') rec.neutral = true;
    }
    const seen = new Set(rec.entries.map((e) => e.hash));
    // 0.134.0: a payment hash lives under ONE name on this box — a hash offered again under another name (a wallet's
    // standing address and its one-use names share one numbering) is passed over, as a repeat under the same name is
    for (const [_on, _or] of Object.entries(lnurlpRegistry)) { if (_on !== name) for (const _e of (_or.entries || [])) seen.add(_e.hash); }
    const nameCap = nameKind.kind === 'one-use' ? subsLib.ONE_USE_MAX_HASHES : LNURLP_MAX_LIVE_PER_NAME;
    let added = 0, capped = false;
    let liveNow = lnurlpLiveFree(rec).length;   // 0.115.0 (F22): the cap counts live free entries — reserved/accepted/settled/expired ones are not a pool
    for (const h of body.hashes.slice(0, 100)) {
      if (!h || !/^[0-9a-f]{64}$/.test((h.hash || '').toLowerCase())
          || !/^[0-9a-f]{64}$/.test((h.secret || '').toLowerCase())) continue;
      const hh = h.hash.toLowerCase();
      if (seen.has(hh)) continue;
      if (liveNow + added >= nameCap) { capped = true; break; }   // 0.115.0 (S63, Kimi round 2 F22 — DP "500 live entries per name") · 0.134.0: five for a one-use name
      // 0.67.0: the wallet states each hash's life (engine v229: 30 years);
      // an older engine states none and gets its own old 30-day life.
      const nowS = lnurlpNowS();
      const exp = Number(h.expires);
      const entry = { hash: hh, secret: h.secret.toLowerCase(), status: 'free',
        expires: (Number.isFinite(exp) && exp > nowS) ? Math.floor(exp) : nowS + LNURLP_LEGACY_LIFE_S };
      if (Number.isInteger(h.index) && h.index >= 0) entry.index = h.index;
      if (nameKind.kind === 'selling') { if (!/^[0-9a-f]{128}$/.test(String(h.sig || '').toLowerCase())) continue; entry.sig = String(h.sig).toLowerCase(); }   // 0.134.0: the selling key's signature on the hash — a selling hash without one is not kept
      rec.entries.push(entry);
      seen.add(hh); added += 1;
    }
    lnurlpRegistry[name] = rec;
    lnurlpPersist();
    const free = lnurlpLiveFree(rec).length;   // 0.67.0: live ones only
    touchWalletActive(rec.client_pubkey);  /* v0.55.1 R2 */
    console.log(`[LNURLP] register: ${name} += ${added} hash(es); live pool ${free}${capped ? ' (AT THE CAP ' + LNURLP_MAX_LIVE_PER_NAME + ' — the rest refused)' : ''}; next_index ${lnurlpNextIndex(rec)}`);
    const ans = { ok: true, pool_size: free, added: added, next_index: lnurlpNextIndex(rec), address: name + '@' + lnurlpAddrHost(req, rec, name) };   // 0.68.0: the address as written
    if (nameKind.kind === 'selling') delete ans.address;   // 0.134.0: a selling name is nobody's address
    else ans.wallet_next_index = subsWalletNextIndex(rec.client_pubkey);   // 0.134.0: across every name of this wallet — its next hashes start here
    ans.kind = nameKind.kind;
    if (capped) { ans.capped = true; ans.cap = nameCap; }   // 0.115.0 (F22)
    return jsonResponse(res, ans);
  }
  // ── 0.57.0 (g): LNURLp name RELEASE — same auth wall as register; the
  // pubkey must match the record (a wrong name can't free someone else's).
  // 0.112.0 (S63, F7): and the record's key must PROVE itself — the node key's signature over the name (lnurlpAuthCheck).
  // Refused while any entry is reserved/accepted: a held payment's story
  // must finish (settle or burn) before the name dies.
  // 0.119.1 (S65, DP's Register name; engine v359's "lnurl-display"): the name's owner files the display name its Register
  // mode shows — under the node key's proof over "display:<name>:<sha256 of the text>" — and the pay terms' text/plain
  // carries it from then on; an empty text clears it. The record lives on the name's registry entry (dropped with the
  // name at release — a new owner never inherits it). Refused: a name this provider does not hold (404), another key's
  // name (403), a text not in the clean form (400 — the record must be what is stored).
  if (method === 'POST' && path === '/lnurl/display') {
    if (!authOk(req)) return jsonResponse(res, { ok: false, error: 'auth' }, 401);
    const dspStr = await new Promise((resolve) => {
      let b = '';
      req.on('data', (c) => { b += c; if (b.length > 8192) { req.destroy(); resolve(null); } });
      req.on('end', () => resolve(b));
      req.on('error', () => resolve(null));
    });
    let dsp = null;
    try { dsp = webFormLib.carry(req, JSON.parse(dspStr)); } catch (e) {}   // 0.146.1: the connection's mark, as in /lnurl/register
    const dspName = String((dsp && dsp.name) || '').toLowerCase();
    const dspPk = String((dsp && dsp.client_pubkey) || '').toLowerCase();
    const dspText = (dsp && typeof dsp.display === 'string') ? dsp.display : null;
    if (!lnurlpNameSafe(dspName) || !/^[0-9a-f]{66}$/.test(dspPk) || dspText === null) return jsonResponse(res, { ok: false, error: 'bad request' }, 400);
    if (lnurlpDisplayClean40(dspText) !== dspText) return jsonResponse(res, { ok: false, error: 'display not clean (NFC, no control characters, trimmed, at most 40)' }, 400);
    // 0.125.0: the shop's currency rides the same signed filing — when the field is present the record the proof covers
    // is "<the display record>:<CODE>" (an older page sends no currency and signs the display record alone, as before).
    const dspCurRaw = (dsp && typeof dsp.currency === 'string') ? dsp.currency : null;
    if (dspCurRaw !== null && dspCurRaw !== '' && (!/^[A-Z]{3}$/.test(dspCurRaw) || registerQuote.currencyDecimals(dspCurRaw) === null)) return jsonResponse(res, { ok: false, error: 'currency must be three capital letters this provider knows' }, 400);
    const dspAuth = lnurlpAuthCheck(dsp, 'lnurl-display', dspPk, lnurlpDisplayRecordId(dspName, dspText) + (dspCurRaw !== null ? ':' + dspCurRaw : ''));
    if (!dspAuth.ok) {
      console.warn(`[LNURLP] display for ${dspName} by ${dspPk.slice(0, 16)}… refused: ${dspAuth.code}`);
      return jsonResponse(res, { ok: false, error: 'auth: ' + dspAuth.code }, dspAuth.status);
    }
    const dspRec = lnurlpRegistry[dspName];
    if (!dspRec) return jsonResponse(res, { ok: false, error: 'not found' }, 404);
    if (dspRec.client_pubkey.toLowerCase() !== dspPk) return jsonResponse(res, { ok: false, error: 'pubkey mismatch' }, 403);
    if (dspText) dspRec.display = dspText; else delete dspRec.display;
    if (dspCurRaw !== null) { if (dspCurRaw) dspRec.currency = dspCurRaw; else delete dspRec.currency; }   // 0.125.0
    lnurlpPersist();
    console.log(`[LNURLP] display: ${dspName} ${dspText ? 'now reads \u201c' + dspText + '\u201d' : 'cleared'}${dspCurRaw !== null ? ' \u00b7 Register currency ' + (dspCurRaw || 'cleared') : ''} (owner ${dspPk.slice(0, 16)}…)`);
    return jsonResponse(res, { ok: true, name: dspName, display: dspText || null, currency: dspRec.currency || null, register: true });
  }

  if (method === 'POST' && path === '/lnurl/release') {
    if (!authOk(req)) return jsonResponse(res, { ok: false, error: 'auth' }, 401);
    const relStr = await new Promise((resolve) => {
      let b = '';
      req.on('data', (c) => { b += c; if (b.length > 8192) { req.destroy(); resolve(null); } });   // 0.116.0: room for the proof and transfer_to
      req.on('end', () => resolve(b));
      req.on('error', () => resolve(null));
    });
    let rel = null;
    try { rel = webFormLib.carry(req, JSON.parse(relStr)); } catch (e) {}   // 0.146.1: the connection's mark, as in /lnurl/register — without it a wallet's name stayed with the provider it left
    const relName = String((rel && rel.name) || '').toLowerCase();
    const relPk = String((rel && rel.client_pubkey) || '').toLowerCase();
    if (!lnurlpNameSafe(relName) || !/^[0-9a-f]{66}$/.test(relPk)) {   // 0.113.1 (F18): __proto__ / constructor / prototype refused
      return jsonResponse(res, { ok: false, error: 'bad request' }, 400);
    }
    // 0.112.0 (S63, F7): the node key's proof over the name — before the record is even looked at
    const relAuth = lnurlpAuthCheck(rel, 'lnurl-release', relPk, relName);
    if (!relAuth.ok) {
      console.warn(`[LNURLP] release ${relName} by ${relPk.slice(0, 16)}… refused: ${relAuth.code}`);
      return jsonResponse(res, { ok: false, error: 'auth: ' + relAuth.code }, relAuth.status);
    }
    const relRec = lnurlpRegistry[relName];
    if (!relRec) return jsonResponse(res, { ok: false, error: 'not found' }, 404);
    if (relRec.client_pubkey.toLowerCase() !== relPk) {
      return jsonResponse(res, { ok: false, error: 'pubkey mismatch' }, 403);
    }
    const relBusy = relRec.entries.filter((e) => e.status === 'reserved' || e.status === 'accepted').length;
    if (relBusy) return jsonResponse(res, { ok: false, error: 'entries in flight: ' + relBusy }, 409);
    // 0.116.0 (S63, Kimi round 2 K1 — DP "Agreed"): a release that names the provider the wallet moves to becomes a signed
    // TRANSFER at the registry (worker 0.15.0) — the name is never free in between; a plain release frees it as before
    const relTo = String((rel && rel.transfer_to) || '').toLowerCase();
    let transferred = false;
    if (relRec.neutral) {
      if (/^[0-9a-f]{66}$/.test(relTo) && relTo !== String(CONFIG.node.pubkey || '').toLowerCase()) { transferred = (await lnurlpNameAt('transfer', relName, relTo)) === 'ok'; if (!transferred) await lnurlpNameAt('release', relName); }
      else await lnurlpNameAt('release', relName);   // 0.68.0: free the neutral name too
    }
    delete lnurlpRegistry[relName];
    lnurlpPersist();
    console.log(`[LNURLP] release: ${relName} freed by ${relPk.slice(0, 16)}…${transferred ? ' — transferred at the registry to ' + relTo.slice(0, 16) + '…' : (relTo ? ' (the transfer did not land; released)' : '')}`);
    return jsonResponse(res, { ok: true, released: true, transferred });
  }

  // ── PENDING INTENTS GET (v0.38.0, S31) — Pulse W2 wake poll ────────────
  // GET /lsps2/pending[?client=<66-hex>] → non-terminal intents fusing the
  // offline held-HTLC map with shadow-SM truth (so OPENING/FORWARDING, not
  // just HOLDING, surface). Read-only; no body; no interceptor writes.
  // v0.54.4: HOISTED above the auth wall — this handler sat BELOW the
  // catch-all authOk gate since S31 and never answered a single wallet
  // (the frontend's bare fetch carries no auth header). A valid ?client
  // poll now also marks the wallet AWAKE for the (d) replay gate.
  // The POST form is retained untouched below the wall. Alpha note: without ?client
  // this lists ALL wallets' pending — fine single-tenant; revisit at the
  // external-tester gate.
  if (path === '/lsps2/pending' && method === 'GET') {
    try { const _q = new URL(req.url, 'http://lsp.local').searchParams; if (_q.get('client_pubkey')) leaseTouch(_q.get('client_pubkey'), 'api:/lsps2/pending'); } catch (_) {}   // 0.73.0
    let clientQ = null;
    try {
      const q = new URL(req.url, 'http://lsp.local').searchParams;
      const c = String(q.get('client') || '').trim().toLowerCase();
      if (/^[0-9a-f]{66}$/.test(c)) clientQ = c;
    } catch (_) {}
    if (!clientQ) return jsonResponse(res, { ok: false, error: 'client required — one wallet\'s pending, by its pubkey; the operator\'s whole view is the console\'s JIT · now pane' }, 400);   // 0.115.0 (S63, Kimi round 2 F14 — DP "Yes"): no list of every wallet's held payments to a route-token holder
    // 0.116.0 (F10): a GET names a pubkey anyone can type — it answers but proves nothing; the signed POST stamps
    const byHash = {};
    // held-HTLC map: authoritative amounts + expiry for HOLDING forwards
    try {
      for (const [ph, held] of pendingHtlcsForOfflineWallets) {
        const cpk = String(held.client_pubkey || '').toLowerCase();
        if (clientQ && cpk !== clientQ) continue;
        byHash[ph] = {
          hash8: ph.slice(0, 16),
          state: 'HOLDING',
          held_msat: String(held.outgoing_amount_msat),
          auto_fail_height: held.auto_fail_height,
          client8: cpk ? cpk.slice(0, 16) : null,
        };
      }
    } catch (_) {}
    // shadow-SM snapshot: adds OPENING/FORWARDING and live age/state
    try {
      const snap = (SM && typeof SM.snapshot === 'function') ? SM.snapshot() : [];
      for (const it of snap) {
        let cpk = null;
        try {
          const b = promiseByPaymentHash.get(it.hash);
          cpk = (b && b.promise && b.promise.client_pubkey) || null;
        } catch (_) {}
        const cpkL = cpk ? String(cpk).toLowerCase() : null;
        if (clientQ && cpkL && cpkL !== clientQ) continue;
        if (clientQ && !cpkL && !byHash[it.hash]) continue; // unknown owner, filtered query
        const row = byHash[it.hash] || { hash8: String(it.hash).slice(0, 16), client8: cpkL ? cpkL.slice(0, 16) : null };
        row.state = it.state;            // SM state wins (more advanced than held)
        row.age_s = it.age_s;
        row.sum_msat = it.sum_msat;
        row.scid = it.scid;
        byHash[it.hash] = row;
      }
    } catch (_) {}
    return jsonResponse(res, { ok: true, pending: Object.values(byHash) });
  }

  if (!authOk(req)) {
    console.warn(`[Security] Unauthorized request from ${ip}`);
    return errResponse(res, 'Unauthorized', 401);
  }

  // LSPS1: Pre-opened channel request
  if (false) { /* LSPS1 disabled 2026-05-10 - re-enable only after Sybil resistance lands */

    // Rate limiting
    if (isRateLimited(ip)) {
      return errResponse(res,
        `Rate limit exceeded — max ${CONFIG.security.rate_limit_requests} channel requests per hour`,
        429
      );
    }

    let body;
    try { body = await readBody(req); }
    catch (e) { return errResponse(res, 'Invalid JSON'); }

    const { client_pubkey, client_host, inbound_sats, is_browser_node } = body;
    if (!client_pubkey) return errResponse(res, 'Missing client_pubkey');
    if (!client_host)   return errResponse(res, 'Missing client_host');

    // Validate pubkey format (basic hex check)
    if (!/^[0-9a-f]{66}$/.test(client_pubkey)) {
      console.warn(`[Security] Invalid pubkey format from ${ip}: ${client_pubkey}`);
      return errResponse(res, 'Invalid client_pubkey format');
    }

    // Channel size validation
    let size;
    try {
      size = validateChannelSize(inbound_sats);
    } catch (e) {
      return errResponse(res, e.message);
    }

    try {
      const hasChannel = await hasChannelWith(client_pubkey);
      if (hasChannel) {
        return jsonResponse(res, { ok: true, status: 'already_open', client_pubkey });
      }

      if (is_browser_node) {
        await waitForPeer(client_pubkey);
      } else {
        await connectPeer(client_pubkey, client_host);
      }

      const push = Math.floor(size / 2);
      const result = await openChannel(client_pubkey, size, push);

      return jsonResponse(res, {
        ok:            true,
        status:        'opening',
        channel_point: result.funding_txid_str
          ? `${result.funding_txid_str}:${result.output_index}`
          : null,
        size_sats:     size,
        push_sats:     push,
        client_pubkey,
      });
    } catch (e) {
      console.error('[LSPS1] Error:', e.message);
      return errResponse(res, e.message, 500);
    }
  }

  // v0.16: LSPS2 Phase A — get_info endpoint. Returns the LSP's service
  // terms in both machine-readable (LSPS2 protocol fields) and
  // human-readable (display strings) form. Auth required.
  // ── 0.63.0 (S42, DP GO — the sender's after-the-fact truth) ─────────────
  // "Did my payment settle?" for a wallet whose driver died mid-flight and whose
  // engine has already forgotten the fulfilled record. Answered from what this
  // box KNOWS: the LNURLp registry (static-address payments it was payee for),
  // LND's own invoice ledger (any invoice minted here), the HTLC state machine
  // (intercepted forwards). One in-memory pass + at most one LND read. Gated by
  // the adapter secret like every wallet call. Vocabulary: settled | failed |
  // pending | unpaid | unknown — never a guess.
  if (path === '/v1/outcome' && method === 'GET') {
    const _hq = String(new URL(req.url, 'http://lsp.local').searchParams.get('hash') || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(_hq)) return jsonResponse(res, { ok: false, error: 'bad hash' }, 400);
    const out = { ok: true, hash: _hq, outcome: 'unknown', source: null, ts: Date.now() };
    try {
      for (const name of Object.keys(lnurlpRegistry)) {
        const e = (lnurlpRegistry[name].entries || []).find((x) => x.hash === _hq);
        if (e) {
          out.source = 'lnurlp'; out.status = e.status; out.burn_reason = e.burn_reason || null;
          out.outcome = e.status === 'settled' ? 'settled'
            : (e.status === 'accepted' || e.status === 'chit') ? 'pending'   // 0.91.0: a chit is delivering it
            : (e.status === 'free' || e.status === 'reserved') ? 'unpaid'
            : 'failed';   // burned: canceled / refunded / expired
          // 0.75.0 (S46, DP): the sender's hold verdict for a pool hash. An LNURL
          // invoice is minted by this LSP, so the sender's route ask is internal and
          // carries no hold signal (route/build never sees it) — the sender waited 30 s
          // and booked "failed" while the HTLC was held. The engine (v244) asks here
          // before an internal send: is the hash's owner connected? If not, the send is
          // a HOLD from the first second, with the owner's own cap. No pubkey leaves.
          try {
            const _owner = String(lnurlpRegistry[name].client_pubkey || '').toLowerCase();
            if (/^[0-9a-f]{66}$/.test(_owner)) {
              // 0.75.1 (S46, DP's field receipt): two signals, both fresh. LND's peer list
              // (read now, not the 4-s cache) still counts a wallet whose app closed
              // seconds ago; the wallet's own heartbeat (every ~15 s while the page is
              // open) stops the instant it closes. Live = connected AND heard within 25 s.
              const _lv = await walletLiveNow(_owner);   // 0.76.0: one liveness read, shared with the wake gate
              out.owner_live = _lv.live; out.owner_peer = _lv.peer; out.owner_heard_s = _lv.heard_s;
              // 0.76.1 (S46, DP GO): LND's height rides with the verdict — engine v249 builds an
              // internal send's HTLC expiry from it when the wallet's own tip is behind (DP's
              // Android sat six blocks behind and LND refused every internal send: the HTLC's
              // expiry was under the hold invoice's 144-block floor from LND's height).
              try { const _gi = await lndGet('/v1/getinfo'); if (_gi && _gi.block_height) out.height = Number(_gi.block_height); } catch (_) {}
              out.hold_cap_s = Math.max(1, Math.round(lnurlpHoldMs(_owner) / 1000));   // 0.75.2: the rail's real window
            }
          } catch (eL) {}
          break;
        }
      }
    } catch (_) {}
    if (out.outcome === 'unknown' || out.outcome === 'unpaid') {
      try {
        const inv = await lndGet('/v1/invoice/' + _hq);
        if (inv && inv.state) {
          out.source = out.source || 'invoice'; out.invoice_state = inv.state;
          out.outcome = inv.state === 'SETTLED' ? 'settled' : inv.state === 'ACCEPTED' ? 'pending' : inv.state === 'CANCELED' ? 'failed' : 'unpaid';
        }
      } catch (_) {}
    }
    if (out.outcome === 'unknown' && SM && typeof SM.lookup === 'function') {
      try {
        const it = SM.lookup(_hq);
        if (it) {
          out.source = 'sm'; out.sm_state = it.state;
          out.outcome = it.state === 'SETTLED' ? 'settled'
            : (it.state === 'FAILED' || it.state === 'EXPIRED' || it.state === 'ABANDONED') ? 'failed'
            : (it.state === 'PASSTHROUGH' || it.state === 'RESUMED') ? 'unknown'
            : 'pending';
        }
      } catch (_) {}
    }
    return jsonResponse(res, out);
  }
  if (path === '/lsps2/get_info' && method === 'GET') {
    const c = CONFIG.lsps2;
    const _cq = (new URL(req.url, 'http://lsp.local').searchParams.get('client') || '').toLowerCase();   // 0.61.0
    const _client = /^[0-9a-f]{66}$/.test(_cq) ? _cq : null;
    const feePct = (c.fee_ppm / 10000).toFixed(c.fee_ppm < 1000 ? 3 : 2);
    const baseSat = Math.round(c.base_fee_msat / 1000);
    return jsonResponse(res, {
      // Protocol fields
      supported_versions:    c.supported_versions,
      min_payment_size_msat: String(c.min_payment_size_msat),
      max_payment_size_msat: String(c.max_payment_size_msat),
      base_fee_msat:         String(c.base_fee_msat),
      fee_ppm:               c.fee_ppm,
      promise_validity_secs: c.promise_validity_secs,
      client_trusts_lsp:     c.client_trusts_lsp,
      // LIJOX extension fields
      channel_open_fee_sats: openFeeBaselineSats(),   // 0.61.0: derived — same number the registry advertises
      open_fee_quote:        openFeeQuote(_client),    // 0.61.0: THIS wallet's next open, multipliers applied — an amount, not a formula
      channel_model:         c.channel_model,
      // 0.94.0 (S57, DP ruling (a)): the channel type this provider opens for JIT and whether a wallet's 12 words alone
      // recover its share on a close — a field, not a rule; LiJ wallets take only words-recoverable channels
      channel_type:          String(process.env.LSPS2_COMMITMENT_TYPE || 'ANCHORS').toUpperCase(),
      words_recoverable:     String(process.env.LSPS2_COMMITMENT_TYPE || 'ANCHORS').toUpperCase() === 'STATIC_REMOTE_KEY',
      // 0.80.0 (S49, DP): whether THIS provider holds for offline wallets, and how long at most — the
      // wallet's dial and its provider card read it and say so plainly.
      offline_hold:          { enabled: OFFLINE_HOLD_ENABLED, cap_ms: OFFLINE_HOLD_CAP_MS, headroom_blocks: OFFLINE_MIN_HEADROOM_BLOCKS },
      // 0.82.0 (S49): this provider locks and delivers Push Keys — the wallet's Push tab reads the fee terms here
      push_key:              pushRail.capability,
      onchain_pay:           onchainPay.capability(),   // 0.120.0
      merge:                 merge.capability(),   // 0.159.0
      whole:                 whole.capability(),   // 0.157.0
      jit_funding_hold:      jitFunding.capability(),   // 0.124.0: wallet trusts LSP — the held open is offered to wallets with feature bit 261
      tower:                 towerCapability(),   // 0.128.0
      // 0.86.0 (S50): NWC — offered here or not (the wallet's Dials → NWC greys when not), the relay's wss address, the ceiling
      nwc:                   nwc.capability,
      // v0.56.0 (O5 full balance availability): the payer-funds-the-floor
      // prefund and the live reserve policy — a manifest-era shopping fact
      // (Dm3 reserve_policy) advertised at the source. prefund_msat is the
      // CURRENT-mode advisory; the buy response stamps the binding value.
      prefund_msat:          String(floorModeAllowed(0) ? JIT_PREFUND_SATS * 1000 : 0),
      reserve_policy: (function () { const g = floorGovToday(); return {
        mode_now:          floorModeAllowed(0) ? 'floor' : 'percent',
        floor_sats:        Math.max(354, JIT_PREFUND_SATS, JIT_REMOTE_RESERVE_SATS || 0),
        percent_fallback:  '1%',
        floor_opens_today: g.count,
        floor_sats_today:  g.sats,
        max_opens_per_day: JIT_FLOOR_MAX_OPENS_PER_DAY,
        max_sats_per_day:  JIT_FLOOR_MAX_SATS_PER_DAY,
      }; })(),
      // Human-readable display
      human_summary:            buildLsps2HumanSummary(),
      fee_pct_display:          `${feePct}%`,
      fee_sat_per_send_display: `${baseSat} sat + ${feePct}% per send`,
      channel_open_fee_display: `${fmtNum(openFeeBaselineSats())} sats (or ${(c.open_fee_ppm / 10000).toFixed(2)}% of the payment, whichever is more)`,   // 0.69.0
      // v0.20 VARIABLE: open-amount terms (engine v188+ reads this; when
      // this field is absent the engine refuses open-amount gracefully).
      variable: {
        enabled:      c.variable_enabled,
        // v0.33.0 (S30): the advertised terms ARE the live price — captions
        // built from these match the charge (buy snapshots the same
        // multiplier seconds later). Raw base + multiplier alongside for
        // transparency and the published rule.
        fee_ppm:      Math.round(c.open_fee_ppm * scarcityMultPct() / 100),
        min_fee_msat: String(Math.round(c.open_fee_min_msat * scarcityMultPct() / 100)),
        base_fee_ppm:      c.open_fee_ppm,
        base_min_fee_msat: String(c.open_fee_min_msat),
        scarcity_mult_pct: scarcityMultPct(),
        scarcity_rule: 'base terms while on-chain headroom ≥ ' + c.jit_scarcity_ramp_start_sats + ' sats above the ' + c.jit_min_onchain_reserve_sats + '-sat floor; rises linearly to ' + c.jit_scarcity_max_pct + '% at zero headroom; opens refuse below the floor',
      },
      // Pricing transparency
      pricing_inputs:        c.pricing_inputs,
    });
  }

  // v0.16: LSPS2 Phase A — buy endpoint. Issues a JIT channel promise.
  // Body: { version, payment_size_msat, token? }
  //   - version: must be 1
  //   - payment_size_msat: integer, msat (NOT sat), within [min, max]
  //   - token: optional, ignored in Phase A (Phase D may use for paid tiers)
  // Returns: { jit_channel_scid, lsp_pubkey, fee_msat, promise_expires_at,
  //           human_summary }
  // Side effect: stores the promise in pendingJitBuys keyed by jit_channel_scid.
  // Phase D (htlc-interceptor) is what actually opens the channel when the
  // matching HTLC arrives. In Phase A there is no enforcement that the
  // promise gets used; it just expires.
  // v0.18 Phase D.2: /lsps2/pending — read-only query for HTLCs being held
  // for a specific wallet. Body: { client_pubkey }. The held HTLCs surface
  // for UI display ("you have a pending payment"). Adapter-side processing
  // is automatic via reconnect-poll, so this endpoint is informational only.
  if (path === '/lsps2/pending' && method === 'POST') {
    // v0.54.4: 0.54.1's GET plumbing here was REDUNDANT and unreachable —
    // the real GET wake-poll endpoint is the v0.38 PENDING INTENTS handler,
    // now hoisted ABOVE the auth wall (it sat below it, dead, since S31).
    let body;
    try { body = await readBody(req); }
    catch (e) { return errResponse(res, `Invalid JSON body: ${e.message}`); }
    const pubkey = (body && body.client_pubkey || '').toLowerCase().trim();
    if (!pubkey || pubkey.length !== 66 || !/^[0-9a-f]{66}$/.test(pubkey)) {
      return errResponse(res, 'client_pubkey must be 66 lowercase hex chars');
    }
    if (!viaConn) { try { formCounts.web(pubkey, 'lijox.pending'); } catch (_) {} }   // 0.141.0 (F3b): this request has a form inside the connection
    // 0.116.0 (F10): the poll stamps "awake" only with the node key's proof over `pending:<unix s>` (engine v355); a poll
    // without one still answers — it just proves nothing
    if (body.signature || body.nonce || body.node_pubkey) {
      if (!proofTsOk(body.ts)) return errResponse(res, 'ts outside the 90-s window', 400);
      const ppr = lnurlpAuthCheck(body, 'lsps2-pending', pubkey, 'pending:' + String(Math.floor(Number(body.ts))));
      if (!ppr.ok) return jsonResponse(res, { ok: false, error: 'auth: ' + ppr.code }, ppr.status);
      touchWalletActive(pubkey);  /* (d): a PROVEN pending poll proves the wallet is awake */
    }
    const pending = [];
    for (const [paymentHashHex, held] of pendingHtlcsForOfflineWallets) {
      if (held.client_pubkey.toLowerCase() === pubkey) {
        pending.push({
          payment_hash:         paymentHashHex,
          scid:                 held.outgoing_scid_hex,
          outgoing_amount_msat: String(held.outgoing_amount_msat),
          incoming_amount_msat: String(held.incoming_amount_msat),
          outgoing_expiry:      held.outgoing_expiry,
          auto_fail_height:     held.auto_fail_height,
          htlc_received_at:     held.htlc_received_at,
        });
      }
    }
    return jsonResponse(res, { pending });
  }


  // Option B: register the BOLT11 payment_secret for a JIT promise. The wallet
  // POSTs this immediately after building its JIT invoice and BEFORE showing it,
  // so the secret is in place before any payment can arrive. We need it to
  // rebuild the final hop in sendToRouteV2 -- the secret is in the wallet's onion
  // layer, which this node cannot decrypt. NOT the preimage (cannot claim funds).
  // Body: { jit_channel_scid (16 hex), payment_secret (64 hex), total_msat }.
  if (path === '/lsps2/register_secret' && method === 'POST') {
    let body;
    try { body = await readBody(req); }
    catch (e) { return errResponse(res, `Invalid JSON body: ${e.message}`); }

    // B-10: hash-keyed registration for PLAIN invoices (no promise, no scid).
    // The wallet posts { payment_hash, payment_secret, total_msat } at invoice
    // creation; held forwards read it for the trampoline final hop. Bounded
    // FIFO 500. The JIT (scid-keyed) path below is untouched.
    if (body && body.payment_hash && !body.jit_channel_scid) {
      const ph  = String(body.payment_hash).toLowerCase().trim();
      const sec = String(body.payment_secret || '').toLowerCase().trim();
      const tm  = typeof body.total_msat === 'string' ? parseInt(body.total_msat, 10) : body.total_msat;
      if (!/^[0-9a-f]{64}$/.test(ph))  return errResponse(res, 'payment_hash must be 64 lowercase hex chars');
      if (!/^[0-9a-f]{64}$/.test(sec)) return errResponse(res, 'payment_secret must be 64 lowercase hex chars (32 bytes)');
      if (!Number.isInteger(tm) || tm <= 0) return errResponse(res, 'total_msat must be a positive integer');
      // 0.111.0 (S63, the review's F3): THE FIRST REGISTRATION WINS. The wallet registers before it shows the invoice,
      // so a later write for the same hash with a DIFFERENT secret can only be someone else's — it is refused, never
      // stored over the wallet's. The same values again (a retry) are fine. The store is bounded by count AND age:
      // nothing younger than two hours is evicted to make room, so a flood of junk hashes cannot flush a live
      // invoice's secret; when every entry is young the store is full and says so.
      const jitScid = String((body && body.jit_scid) || '').toLowerCase().trim();   // 0.117.0 (B-19 b, engine v356): a JIT invoice's hash names its promise
      if (jitScid && !/^[0-9a-f]{16}$/.test(jitScid)) return errResponse(res, 'jit_scid must be 16 lowercase hex chars');
      const prior = invoiceSecretsByHash.get(ph);
      if (prior) {
        if (prior.payment_secret === sec && prior.total_msat === String(tm)) { if (jitScid && !prior.jit_scid) { prior.jit_scid = jitScid; } return jsonResponse(res, { ok: true, keyed: 'payment_hash', already: true }); }
        console.warn(`[B-10] invoice secret for hash=${ph.slice(0,16)}... is ALREADY registered with other values — refused (first registration wins)`);
        return errResponse(res, 'a payment_secret is already registered for this payment_hash', 409);
      }
      if (invoiceSecretsByHash.size >= INVOICE_SECRETS_MAX) {
        const youngest = Date.now() - INVOICE_SECRETS_KEEP_MS;
        let evicted = 0;
        for (const [k, v] of invoiceSecretsByHash) {
          if (invoiceSecretsByHash.size < INVOICE_SECRETS_MAX) break;
          if (v.at < youngest) { invoiceSecretsByHash.delete(k); evicted++; }
        }
        if (invoiceSecretsByHash.size >= INVOICE_SECRETS_MAX) {
          console.warn(`[B-10] invoice secret store FULL (${invoiceSecretsByHash.size} entries, all younger than ${INVOICE_SECRETS_KEEP_MS / 3600000} h) — registration refused`);
          return errResponse(res, 'secret store full — try again later', 503);
        }
        if (evicted) console.log(`[B-10] invoice secret store: ${evicted} entries older than ${INVOICE_SECRETS_KEEP_MS / 3600000} h evicted`);
      }
      invoiceSecretsByHash.set(ph, Object.assign({ payment_secret: sec, total_msat: String(tm), at: Date.now() }, jitScid ? { jit_scid: jitScid } : {}));
      console.log(`[B-10] invoice secret registered for hash=${ph.slice(0,16)}...${jitScid ? ' (a JIT invoice — promise scid=' + jitScid + ', B-19 may bind an early shard to it)' : ''}`);
      try { SM.emit('secret_registered', { hash: ph }); } catch (_) {}
      return jsonResponse(res, { ok: true, keyed: 'payment_hash' });
    }
    const scid = (body && body.jit_channel_scid || '').toLowerCase().trim();
    const secretHex = (body && body.payment_secret || '').toLowerCase().trim();
    const totalMsat = typeof body.total_msat === 'string'
      ? parseInt(body.total_msat, 10) : body.total_msat;

    if (!/^[0-9a-f]{16}$/.test(scid)) {
      return errResponse(res, 'jit_channel_scid must be 16 lowercase hex chars');
    }
    if (!/^[0-9a-f]{64}$/.test(secretHex)) {
      return errResponse(res, 'payment_secret must be 64 lowercase hex chars (32 bytes)');
    }
    // v0.20 VARIABLE: total_msat 0 is the OPEN-AMOUNT SENTINEL (engine
    // v188 registers it for zero-amount invoices). 0 stays falsy on the
    // promise, so openChannelAndForward's existing fallback declares
    // total = sum - fee at flush. Negative/non-integer still rejected.
    if (!Number.isInteger(totalMsat) || totalMsat < 0) {
      return errResponse(res, 'total_msat must be a non-negative integer (0 = open-amount sentinel)');
    }

    // Look up the promise under the same key the buy handler stored it under.
    const promise = pendingJitBuys.get(scid);
    if (!promise) {
      return errResponse(res, `No pending JIT promise for scid ${scid} (expired, or buy not called)`, 404);
    }
    // 0.111.0 (S63, the review's F3): THE FIRST REGISTRATION WINS. The promise's scid is printed in the invoice's route
    // hints, so anyone shown the invoice could post here; the wallet always registers BEFORE it shows the invoice, so a
    // later write with other values is never the wallet's — refused, the stored secret untouched. A retry with the same
    // values is fine. (Before: any caller overwrote the secret, the forward then carried the wrong one, the wallet
    // refused it after the channel had opened, and the failure counted toward the guard.)
    if (promise.payment_secret) {
      const sameSecret = Buffer.isBuffer(promise.payment_secret) && promise.payment_secret.equals(Buffer.from(secretHex, 'hex'));
      if (sameSecret && Number(promise.total_amt_msat) === totalMsat) return jsonResponse(res, { ok: true, scid, already: true });
      console.warn(`[LSPS2] register_secret: scid=${scid} ALREADY has a payment_secret — a second registration with other values refused (first registration wins)`);
      return errResponse(res, 'a payment_secret is already registered for this promise', 409);
    }
    promise.payment_secret = Buffer.from(secretHex, 'hex');
    promise.total_amt_msat = totalMsat;
    // 0.116.0 (F10): a typed pubkey stamps nothing — the signed heartbeat is the awake proof
    console.log(`[LSPS2] register_secret: scid=${scid} total_msat=${totalMsat} (payment_secret stored on promise)`);
    try { SM.emit('secret_registered', { scid: String(scid) }); } catch (_) {}
    return jsonResponse(res, { ok: true, scid });
  }

  if (path === '/lsps2/buy' && method === 'POST') {
    let body;
    try { body = await readBody(req); }
    catch (e) { return errResponse(res, `Invalid JSON body: ${e.message}`); }

    const c = CONFIG.lsps2;
    const version          = body.version;
    const paymentSizeMsat  = body.payment_size_msat;

    if (version !== 1) {
      return errResponse(res, `Unsupported version: ${version} (supported: ${c.supported_versions.join(', ')})`);
    }
    // Accept either number or numeric string per LSPS2 spec (large integers
    // are commonly stringified for JSON safety).
    const sizeMsat = typeof paymentSizeMsat === 'string'
      ? parseInt(paymentSizeMsat, 10)
      : paymentSizeMsat;
    // v0.20 VARIABLE: absent or 0 payment_size_msat = OPEN-AMOUNT buy. The
    // engine (v188+) omits the field entirely for zero-amount invoices; the
    // channel is sized from the observed shard sum at quiescence flush.
    const isVariableBuy = (paymentSizeMsat === undefined || paymentSizeMsat === null || sizeMsat === 0);
    if (isVariableBuy && !c.variable_enabled) {
      return errResponse(res, 'Open-amount (variable) JIT is not enabled on this LSP');
    }
    if (!isVariableBuy) {
      if (!Number.isInteger(sizeMsat) || sizeMsat <= 0) {
        return errResponse(res, 'Invalid payment_size_msat (expect positive integer)');
      }
      if (sizeMsat < c.min_payment_size_msat) {
        return errResponse(res, `payment_size_msat ${sizeMsat} below minimum ${c.min_payment_size_msat}`);
      }
      if (sizeMsat > c.max_payment_size_msat) {
        return errResponse(res, `payment_size_msat ${sizeMsat} above maximum ${c.max_payment_size_msat}`);
      }
    }

    // v0.18 Phase A.1: require client_pubkey (66 lowercase hex chars).
    const clientPubkey = (body.client_pubkey || '').toLowerCase().trim();
    if (!clientPubkey || clientPubkey.length !== 66 || !/^[0-9a-f]{66}$/.test(clientPubkey)) {
      return errResponse(res, 'client_pubkey must be 66 lowercase hex chars (compressed secp256k1 pubkey)');
    }
    if (!viaConn) { try { formCounts.web(clientPubkey, 'lijox.jit_buy'); } catch (_) {} }   // 0.141.0 (F3b): this request has a form inside the connection

    // Reap expired promises before insert (cheap; bounded by map size).
    reapExpiredJitBuys();
    // 0.119.2: the caps — a wallet over its own cap loses its oldest idle promise; the provider's total cap refuses
    const room = jitPromiseRoom(clientPubkey);
    if (!room.ok) return errResponse(res, room.error, room.code || 429);

    const scid = generateJitScid();
    const now = Date.now();
    const expiresAt = now + (c.promise_validity_secs * 1000);
    const feeMsat = isVariableBuy ? 0 : Number(channelOpenFeeMsat(sizeMsat, clientPubkey));  // 0.69.0: the one law (was a flat knob); open-amount fee is computed at flush

    // v0.18 Phase D.2: store client_pubkey + dual timestamps.
    // - quote_expires_at: SOFT (advisory; new invoices issued before this)
    // - reservation_expires_at: HARD (HTLCs FAILed after this)
    // - promise_expires_at: kept for backwards-compat with the /buy response
    //   field name; equals quote_expires_at.
    const reservationExpiresAt = now + CONFIG.lsps2.reservation_validity_hours * 3600 * 1000;
    // v0.56.0 (O5): stamp the binding prefund at BUY (the wallet builds the
    // invoice from this; the open-time governor check remains authoritative
    // for the RESERVE — a between-buy-and-open flip is logged, never lossy:
    // the paid prefund still forwards to the user's side).
    const prefundMsat = floorModeAllowed(0) ? JIT_PREFUND_SATS * 1000 : 0;
    pendingJitBuys.set(scid, {
      mode:                    isVariableBuy ? 'variable' : 'fixed',   // v0.20
      payment_size_msat:       isVariableBuy ? 0 : sizeMsat,
      fee_msat:                feeMsat,
      prefund_msat:            prefundMsat,   // v0.56.0 (O5)
      client_pubkey:           clientPubkey,
      scarcity_mult_pct:       scarcityMultPct(),   // v0.33.0: snapshot — flush charges THIS
      promise_expires_at:      expiresAt,
      quote_expires_at:        expiresAt,
      reservation_expires_at:  reservationExpiresAt,
      created_at:              now,
      client_ip:               ip,
    });

    const validMin = Math.floor(c.promise_validity_secs / 60);
    const summary = `Pay ${fmtNum(Math.ceil(feeMsat / 1000))} sats to open a channel. `
                  + `You'll be able to receive up to ${fmtNum(Math.floor(sizeMsat / 1000))} sats after this. `
                  + `Offer valid for ${validMin} minutes.`;

    // 0.116.0 (F10): a buy names a pubkey anyone can type — it stamps nothing; the signed heartbeat is the awake proof
    console.log(`[LSPS2] Buy: scid=${scid} size=${sizeMsat}msat fee=${feeMsat}msat expires=${new Date(expiresAt).toISOString()} ip=${ip}`);

    return jsonResponse(res, {
      jit_channel_scid:   scid,
      lsp_pubkey:         CONFIG.node.pubkey,
      fee_msat:           String(feeMsat),
      prefund_msat:       String(prefundMsat),   // v0.56.0 (O5): binding for this promise
      promise_expires_at: expiresAt,
      human_summary:      summary,
    });
  }

  // Node info
  if (path === '/info' && method === 'GET') {
    try {
      const info = await lndGet('/v1/getinfo');
      return jsonResponse(res, {
        pubkey:       CONFIG.node.pubkey,
        host:         CONFIG.node.host,
        name:         CONFIG.node.name,
        fee_ppm:      CONFIG.node.fee_ppm,
        channels:     info.num_active_channels,
        synced:       info.synced_to_chain,
        ws_proxy_url: CONFIG.public.wss_url,  // v0.15: was NODE_HOST-derived, broken
        channel_limits: {
          min_sats: CONFIG.channel.min_sats,
          max_sats: CONFIG.channel.max_sats,
        },
      });
    } catch (e) {
      return errResponse(res, e.message, 500);
    }
  }

  // v0.8 — Phase 10b routing: proxy LND's /v1/graph/routes for LiJ wallet
  // pathfinding. Wallet calls this for multi-hop sends where destination is
  // not the direct LSP. Adapter forwards to LND using its own server-side
  // macaroon, so wallets don't need LND credentials.
  //
  // Already past authOk above — caller authenticated via adapter secret.
  if (path.startsWith('/v1/graph/routes/') && method === 'GET') {
    const parts = path.split('/').filter(Boolean);
    // Expected shape: ['v1', 'graph', 'routes', '<pubkey>', '<amount>']
    if (parts.length !== 5) {
      return errResponse(res, 'Bad path — expected /v1/graph/routes/{pubkey}/{amount_sats}');
    }
    const destPubkey = parts[3];
    const amountSats = parts[4];

    if (!/^[0-9a-f]{66}$/.test(destPubkey)) {
      return errResponse(res, 'Invalid destination pubkey format (expect 66 hex chars)');
    }
    if (!/^\d+$/.test(amountSats) || parseInt(amountSats, 10) <= 0) {
      return errResponse(res, 'Invalid amount — must be positive integer sats');
    }

    console.log(`[Phase10b] Route query: dest=${destPubkey.slice(0,20)}... amount=${amountSats} sats from ${ip}`);

    // v0.11: ensure critical peers are connected before serving the query
    // (cheap if already up, restorative if Umbrel dropped). Don't block on
    // failure — let LND respond with its own error if peer is genuinely down.
    try { await ensureCriticalPeersConnected(); } catch (e) {
      console.warn(`[Phase10b] Peer keepalive warning: ${e.message}`);
    }

    try {
      // LND REST: GET /v1/graph/routes/{pub_key}/{amt}  (amt in satoshis)
      const lndResp = await lndGet(`/v1/graph/routes/${destPubkey}/${amountSats}`);
      // Pass through unchanged so the wallet's parse_lnd_route_response sees
      // the native LND format it expects.
      return jsonResponse(res, lndResp);
    } catch (e) {
      console.error(`[Phase10b] LND route query failed: ${e.message}`);
      return errResponse(res, `LND route query failed: ${e.message}`, 502);
    }
  }

  // v0.13 (extends v0.11 + v0.12) — Phase 10b retry: POST /v1/route/build accepts the
  // full QueryRoutes parameter set including route_hints. Lets wallets pay
  // destinations behind unannounced channels (WoS, Strike, custodial wallets).
  //
  // Wallet sends:
  //   { destination, amount_sat, route_hints, fee_limit_sat? }
  // Adapter calls LND POST /v1/graph/routes/{pubkey}/{amount} with the body
  // shape LND expects (route_hints embedded in JSON body), then returns
  // LND's response verbatim so the wallet's parse_lnd_route_response works
  // unchanged.
  //
  // route_hints shape (matches LND/BOLT11):
  //   [
  //     { hop_hints: [
  //         { node_id, chan_id, fee_base_msat, fee_proportional_millionths,
  //           cltv_expiry_delta }
  //       ] }
  //   ]
  //
  // Already past authOk above.
  if (path === '/v1/route/build' && method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      return errResponse(res, `Invalid JSON body: ${e.message}`);
    }

    const destination   = body.destination;
    const amountSat     = body.amount_sat;
    const routeHints    = body.route_hints;
    const feeLimitSat   = body.fee_limit_sat;
    const ignoredPairs  = body.ignored_pairs;  // v0.13: wallet retry exclusions
    const ignoredNodes  = body.ignored_nodes;  // 0.113.0 (§3c): the nodes that refused — avoided whole (engine v353)

    if (!destination || !/^[0-9a-f]{66}$/.test(destination)) {
      return errResponse(res, 'Invalid or missing destination (expect 66 hex chars)');
    }
    // ── 0.57.0 (i): destination == this LSP — server twin of engine v222.
    // LND asked to route from itself to itself over public hints can only
    // answer out-and-back on one channel (which LDK rightly rejects); the
    // wallet's v222 self-hop is the correct route and ignores this call's
    // result anyway. Refuse with a named error instead of a doomed query.
    if (LOCAL_PUBKEY && destination.toLowerCase() === String(LOCAL_PUBKEY).toLowerCase()) {
      // 0.62.1 (S42 field specimen, DP 2026-09-01: iOS → Android same-LSP 4,000-sat
      // send, 5/5 "HTTP 422" in two seconds): the 0.57.0 (i) refusal answered
      // 422, but the engine's fetch helper turns ANY non-OK status into a failed
      // attempt BEFORE apply_lsp_route_and_send — the v222 "ignore the result"
      // branch never ran, so every same-LSP send through the retry path failed
      // since 0.57.0. Answer 200 with an empty route body: the engine's own
      // self-hop takes over as designed. (Durable form: the engine skips the
      // ask for internal sends — next engine release.)
      console.log('[Phase10b] route/build: destination is this LSP — answering empty (internal send, wallet self-hop applies)');
      return jsonResponse(res, { ok: false, error: 'destination_is_lsp', routes: [], internal: true }, 200);
    }
    if (!Number.isInteger(amountSat) || amountSat <= 0) {
      return errResponse(res, 'Invalid or missing amount_sat (expect positive integer)');
    }
    if (routeHints !== undefined && !Array.isArray(routeHints)) {
      return errResponse(res, 'route_hints must be an array (or omitted)');
    }
    // v0.13: validate ignored_pairs shape if present
    if (ignoredPairs !== undefined) {
      if (!Array.isArray(ignoredPairs)) {
        return errResponse(res, 'ignored_pairs must be an array (or omitted)');
      }
      for (const pair of ignoredPairs) {
        if (!pair || typeof pair !== 'object') {
          return errResponse(res, 'ignored_pairs entries must be objects with from/to');
        }
        if (!/^[0-9a-f]{66}$/.test(pair.from || '')) {
          return errResponse(res, 'ignored_pairs[].from must be 66 hex chars (compressed pubkey)');
        }
        if (!/^[0-9a-f]{66}$/.test(pair.to || '')) {
          return errResponse(res, 'ignored_pairs[].to must be 66 hex chars (compressed pubkey)');
        }
      }
    }

    if (ignoredNodes !== undefined) {   // 0.113.0: 66-hex each, at most 20
      if (!Array.isArray(ignoredNodes) || ignoredNodes.length > 20) return errResponse(res, 'ignored_nodes must be an array of at most 20 pubkeys (or omitted)');
      for (const n of ignoredNodes) if (!/^[0-9a-f]{66}$/.test(String(n || ''))) return errResponse(res, 'ignored_nodes[] must be 66 hex chars (compressed pubkey)');
    }
    const numHints = Array.isArray(routeHints) ? routeHints.length : 0;
    const numExcluded = Array.isArray(ignoredPairs) ? ignoredPairs.length : 0;
    const numNodes = Array.isArray(ignoredNodes) ? ignoredNodes.length : 0;
    console.log(`[Phase10b] POST route/build: dest=${destination.slice(0,20)}... amount=${amountSat} sats hints=${numHints} excluded=${numExcluded} ignored_nodes=${numNodes} from ${ip}`);

    // v0.11: force a peer check before this query — Phase 10b's whole point is
    // multi-hop routing through Umbrel, so we want the upstream channel active
    // before LND tries to find a path.
    try { await ensureCriticalPeersConnected(true); } catch (e) {
      console.warn(`[Phase10b POST] Peer keepalive warning: ${e.message}`);
    }

    // Build the LND POST body. LND's QueryRoutes accepts pub_key + amt in the
    // URL path AND additional fields in the body. We put pub_key/amt in both
    // path and body — the URL-path version is what LND actually uses for those
    // two fields, and the body is required to be valid JSON.
    const lndBody = {
      pub_key: destination,
      amt:     String(amountSat),
    };
    if (Array.isArray(routeHints) && routeHints.length > 0) {
      lndBody.route_hints = routeHints;
    }
    // v0.13: pass through ignored_pairs to LND's QueryRoutes for retry-with-
    // exclusion. LND REST expects bytes fields as base64 — convert from the
    // hex format wallet sends. Wallet sends [{ from: <66-hex>, to: <66-hex> }];
    // LND expects [{ from: <base64-of-33-bytes>, to: <base64-of-33-bytes> }].
    if (Array.isArray(ignoredPairs) && ignoredPairs.length > 0) {
      lndBody.ignored_pairs = ignoredPairs.map(pair => ({
        from: Buffer.from(pair.from, 'hex').toString('base64'),
        to:   Buffer.from(pair.to,   'hex').toString('base64'),
      }));
    }
    if (Array.isArray(ignoredNodes) && ignoredNodes.length > 0) {   // 0.113.0 (§3c): LND's QueryRoutes takes ignored_nodes as bytes
      lndBody.ignored_nodes = ignoredNodes.map((n) => Buffer.from(n, 'hex').toString('base64'));
    }
    if (Number.isInteger(feeLimitSat) && feeLimitSat > 0) {
      lndBody.fee_limit = { fixed: String(feeLimitSat) };
    }
    // v0.24.1 (S29): mission-control-weighted pathfinding. The A/B probe
    // convicted MC-blind QueryRoutes: fee-cheapest one-shot paths thread
    // stale edges (mid-hops in the 857k–938k graveyard band) while the
    // same query with MC on returns the proven ACINQ→e960fd83 corridor.
    // Default ON; ROUTE_BUILD_USE_MC=off restores the old behavior.
    if ((process.env.ROUTE_BUILD_USE_MC || 'on') !== 'off') {
      lndBody.use_mission_control = true;
    }

    try {
      // LND REST POST: /v1/graph/routes/{pub_key}/{amt} with body
      // B-1v2: wrapper synthesizes the one-hop route when LND cannot answer
      // (same-LSP recipient offline, or JIT promise unknown to the graph).
      // The B-2 alias rewrite below dialect-corrects synthesized hops too.
      const lndResp = await routeBuildWithSynthesis(destination, amountSat, lndBody, routeHints);
      // 0.113.0 (§3c): LND's REST answers "no path" as a body, not a throw (lndRequest's contract) — said as a plain
      // no_route answer so the wallet (engine v353) can ask once more avoiding only the refusing channels; an older
      // engine reads it as "no routes", as it read the bare error body before
      if (lndResp && !Array.isArray(lndResp.routes) && /unable to find a path|no path|no route/i.test(String(lndResp.message || (lndResp.error && lndResp.error.message) || ''))) {
        const lmsg = String(lndResp.message || (lndResp.error && lndResp.error.message) || '').slice(0, 200);
        console.log(`[Phase10b] route answer: none (${lmsg})`);
        return jsonResponse(res, { ok: false, error: 'no_route', routes: [], lnd_error: lmsg, parts_sats: Array.isArray(lndResp.lijox_parts_sats) ? lndResp.lijox_parts_sats : undefined }, 200);   // 0.127.1: parts_sats
      }
      // v0.12: attach our own outgoing-channel policy for the first hop so the
      // wallet can correctly compute the LSP self-hop fee. Without this the
      // wallet falls back to ChannelDetails.counterparty.forwarding_info which
      // describes the WRONG direction (counterparty→wallet, not wallet→peer-via-us).
      try {
        const firstHopChanId = lndResp && lndResp.routes && lndResp.routes[0]
          && lndResp.routes[0].hops && lndResp.routes[0].hops[0]
          && lndResp.routes[0].hops[0].chan_id;
        if (firstHopChanId) {
          const policy = await lookupChannelPolicy(firstHopChanId);
          if (policy) {
            lndResp.lsp_first_hop_policy = policy;
            console.log(`[Phase10b] lsp_first_hop_policy for chan ${firstHopChanId}: base=${policy.fee_base_msat} ppm=${policy.fee_proportional_millionths} cltv=${policy.cltv_expiry_delta}`);

            // v0.14 cltv adjustment: bake the LSP's outgoing cltv_expiry_delta
            // into route.total_time_lock. LND's QueryRoutes treats us as the
            // source and returns routes where total_time_lock equals
            // hops[0].expiry (no delta added for "us" forwarding through our
            // own channel). But the actual sender is the wallet one hop
            // upstream, so the LSP IS a real forwarder here and must apply
            // its own outgoing cltv_delta. Without this, the wallet sees
            // cltv_expiry_delta=0 for the LSP→destination hop in the parsed
            // LDK route, builds an onion with no buffer at that hop, and
            // the LSP rejects the HTLC with incorrect_cltv_expiry(0x100d).
            //
            // Idempotent: only adjusts upward if needed. Multi-hop routes
            // where LND already accounts for the cltv chain are left alone.
            const lspCltvDelta = policy.cltv_expiry_delta;
            if (Number.isInteger(lspCltvDelta) && lspCltvDelta > 0
                && Array.isArray(lndResp.routes)) {
              for (const route of lndResp.routes) {
                if (!route || !Array.isArray(route.hops) || route.hops.length === 0) continue;
                const ttl = Number(route.total_time_lock);
                const e0  = Number(route.hops[0].expiry);
                if (!Number.isInteger(ttl) || !Number.isInteger(e0)) continue;
                const minRequired = e0 + lspCltvDelta;
                if (ttl < minRequired) {
                  console.log(`[Phase10b] v0.14 cltv adjustment: total_time_lock ${ttl} → ${minRequired} (+${lspCltvDelta} for LSP outgoing on chan ${firstHopChanId})`);
                  route.total_time_lock = minRequired;
                }
              }
            }
          } else {
            console.warn(`[Phase10b] no lsp_first_hop_policy attached (lookup failed for chan ${firstHopChanId})`);
          }
        }
      } catch (e) {
        console.warn(`[Phase10b] lsp_first_hop_policy enrichment skipped: ${e.message}`);
      }
      // 0.155.0 (the NWC fee cap, the operator 2026-12-17): A NAMED LIMIT IS HELD AGAINST THE WHOLE FEE. LND applied
      // fee_limit to its own part (from this node onward); with this node's own first-hop fee the sum can still be
      // above what the wallet named. Then no route is handed out — said with status 200 in the form of no_route (the
      // engine counts any other status as a lost try and asks again). A request that names no limit never comes here.
      if (Number.isInteger(feeLimitSat) && feeLimitSat > 0 && lndResp && Array.isArray(lndResp.routes) && lndResp.routes.length > 0) {
        const _sum155 = await routeFeeSumMsat(lndResp);
        if (_sum155 !== null && _sum155 > feeLimitSat * 1000) {
          console.log(`[Phase10b] route answer: none inside the named fee limit (the whole fee ${_sum155} msat, the limit ${feeLimitSat * 1000} msat)`);
          return jsonResponse(res, { ok: false, error: 'fee_over_limit', routes: [], fee_msat: _sum155, limit_msat: feeLimitSat * 1000 }, 200);
        }
      }
      // B-2: dialect-correct the answer -- any hop over one of OUR alias-
      // negotiated channels must carry the ALIAS (what the switch indexes),
      // not the real scid (which it refuses by design). Runs AFTER the
      // policy/cltv steps so those keep using the real scid for lookups.
      if (lndResp && lndResp.routes) { await rewriteHopsToAliases(lndResp.routes); }
      // 0.113.0 (§3b): every route ask's answer on the journal, hop by hop; and remembered for 15 min so a routing report
      // may name only pairs this adapter itself handed out for that hash
      try {
        const hh = routeHints && routeHints[0] && routeHints[0].hop_hints && routeHints[0].hop_hints[0];
        const rhash = String((body && body.payment_hash) || '').toLowerCase();
        console.log(`[Phase10b] route answer: ${routeHopsLine(lndResp && lndResp.routes)}${rhash ? ' (hash ' + rhash.slice(0, 12) + '…)' : ''}${hh ? ' hint ' + String(hh.chan_id || '') : ''}`);
        if (/^[0-9a-f]{64}$/.test(rhash)) routeHandoutRemember(rhash, lndResp && lndResp.routes);
      } catch (_) {}
      // B-7: hold signal for the sender. _synth marks answers we built
      // because LND had none -- destination offline (channel) or
      // unchanneled (jit). Tell the wallet a bounded hold is in play.
      if (lndResp && lndResp._synth && typeof OFFLINE_HOLD_ENABLED !== 'undefined' && OFFLINE_HOLD_ENABLED) {
        // B-12: only signal a hold when one is PLAUSIBLE -- synth also fires
        // for online JIT (promise scids are never in LND's graph), and an
        // online recipient completes in seconds; the held UI would be noise.
        const _peerLive = await isPeerConnected(destination).catch(() => false);
        if (!_peerLive) {
          // v0.56.2 (S36 s3 conviction): the cap told to the SENDER is the
          // DESTINATION wallet's effective hold (same clientHoldCapMs the
          // hold arming and the wake push use) — the old line quoted the LSP
          // CEILING (3600s) while the armed watchdog ran the client's 180s,
          // so the sender was told to wait an hour for a 3-minute hold.
          const _dstHoldS = Math.max(1, Math.round(clientHoldCapMs(destination) / 1000));
          lndResp.lsp_hold = { active: true, kind: lndResp._synth, cap_s: _dstHoldS };
          console.log(`[B-7] hold signal attached (kind=${lndResp._synth}, cap=${_dstHoldS}s — destination's dial)`);
        }
      }
      return jsonResponse(res, lndResp);
    } catch (e) {
      console.error(`[Phase10b POST] LND route query failed: ${e.message}`);
      // 0.113.0 (§3c): no path at all — said as a plain answer, so the wallet (engine v353) can ask once more avoiding
      // only the refusing channels instead of counting the try as lost; an older engine reads it as "no routes" as before
      if (/unable to find a path|no path|no route/i.test(String(e.message))) {
        console.log(`[Phase10b] route answer: none (${String(e.message).slice(0, 120)})`);
        return jsonResponse(res, { ok: false, error: 'no_route', routes: [], lnd_error: String(e.message).slice(0, 200) }, 200);
      }
      return errResponse(res, `LND route query failed: ${e.message}`, 502);
    }
  }

  // v0.19: LIJOX registry admin dump. Same `x-adapter-secret` auth as every
  // other admin route (we're past the authOk gate above). Rate-limited via
  // the SEPARATE admin rate limiter (v0.18.5; 60/min default), so legitimate
  // operator inspection doesn't share the 3/hour channel-open limit.
  // Returns the full registry contents grouped by node_pubkey. Exposes the
  // same data the LSP already sees via LND operation (funding outpoints,
  // channel values, counterparties) plus channel_keys_id_hex which is
  // meaningless without the wallet's seed — so no incremental sensitive-data
  // exposure vs the operator's existing visibility.
  // 0.111.0 (S63, DP 2026-10-24 — the external review's F1 and F17): FOUR OPERATOR ROUTES RETIRED FROM THE PUBLIC API.
  // /lease/status, /lease/ttl, /health/jit and /ops/loops answered anyone holding the published route token — and
  // /lease/ttl set a channel's lease to a fraction of a day, which the next hourly cycle then force-closed. The data and
  // the setter live on the operator console now (loopback + Tailscale, TOTP): leaseStatusReport / leaseSetTtl /
  // jitNowMemory below; the console's snapshot carries jit_now and the lease figures. /lease/policy (the declared rule a
  // wallet is owed) stays public. The old box-local dashboard reads GET /console/lease on the console port.
  if ((path === '/lease/status' || path === '/health/jit' || path === '/ops/loops') && method === 'GET') {
    return errResponse(res, 'retired: this view is on the operator console (0.111.0)', 410);
  }
  if (path === '/lease/ttl' && method === 'POST') {
    return errResponse(res, 'retired: a channel\'s lease length is set from the operator console (0.111.0)', 410);
  }

  // 0.74.0 (DP): the public /admin/registry/channels route is RETIRED. It answered with the
  // wallets' channel records to anyone holding the published route token — a
  // management read on the internet. The same records are on the console's Wallets
  // pane (loopback + Tailscale, TOTP). No caller ever depended on it (audited 2026-09-10).
  if (path === '/admin/registry/channels') {
    return errResponse(res, 'retired: this data is on the operator console (0.74.0)', 410);
  }

  return errResponse(res, 'Not found', 404);
};
// 0.113.1 (S63, Kimi round 2 F18): a throw anywhere in the handler used to be an unhandled rejection — Node 22 exits on
// those, with every held HTLC, promise and watcher in memory. Now it is logged and answered 500; the process stays up.
let _httpThrows = 0;
const server = http.createServer((req, res) => {
  handleHttp(req, res).catch((e) => {
    _httpThrows += 1;
    console.error(`[HTTP] handler threw on ${req.method} ${String(req.url || '').slice(0, 120)}: ${e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e}`);
    try { if (!res.headersSent) jsonResponse(res, { ok: false, error: 'internal' }, 500); else res.end(); } catch (_) {}
  });
});
process.on('unhandledRejection', (e) => {   // 0.113.1 (F18): never fatal — the LSP keeps its held state; the line is the alarm
  console.error(`[Fatal?] unhandled rejection kept from exiting the process: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`);
});

// ── Startup ───────────────────────────────────────────────────────────────────

// ── v0.47 required-config check (D6: a misconfigured money service refuses
// to start, in plain sentences). The operator's identity set has NO defaults.
function requireIdentityConfig() {
  const missing = [];
  if (!CONFIG.adapter.secret)            missing.push('ADAPTER_SECRET — the admin/route auth secret. Generate: openssl rand -hex 32');
  if (!CONFIG.node.pubkey)               missing.push('NODE_PUBKEY — your Lightning node public key');
  if (!CONFIG.node.host)                 missing.push('NODE_HOST — your node\'s public Lightning P2P address host:port');
  if (!CONFIG.public.https_url)          missing.push('PUBLIC_HTTPS_URL — the public HTTPS URL fronting this adapter');
  if (!CONFIG.public.wss_url)            missing.push('PUBLIC_WSS_URL — the public WSS URL fronting the browser peer proxy');
  if (!CONFIG.security.ws_allowed_origins.length) missing.push('WS_ALLOWED_ORIGINS — comma list of wallet web origins allowed to connect');
  if (!CONFIG.lnd.macaroon)              missing.push('LIJ_ADAPTER_MACAROON_HEX — the macaroon the adapter uses to talk to LND (baking recipe in config.env.example)');
  // 0.95.0 (D3): asking for the REST certificate check with a file that cannot be read stops the start — always,
  // LIJOX_DOCTOR=off or not
  if (CONFIG.lnd.rest_ca_path && !LND_REST_CA) missing.push(`LND_REST_CA_PATH (${CONFIG.lnd.rest_ca_path}) — that file cannot be read; point it at the certificate authority LND's REST port answers with, or leave it empty`);
  if (missing.length) {
    console.error('This adapter will not start until it knows who it is. Missing required configuration:');
    for (const m of missing) console.error('  · ' + m);
    console.error('Set these in .env (see config.env.example) and start again.');
    process.exit(1);
  }
}

// ── v0.49 first-run doctor ─────────────────────────────────────────
// Startup-only checks (performance rule: nothing here runs per request).
// Each failure is a plain sentence naming the fix. LIJOX_DOCTOR=off skips.
async function runStartupDoctor() {
  if ((process.env.LIJOX_DOCTOR || 'on') === 'off') {
    console.log('[Doctor] skipped (LIJOX_DOCTOR=off).');
    return;
  }
  const fs = require('fs');
  const problems = [];

  // 1. LND TLS certificate readable
  try { fs.accessSync(CONFIG.lnd.tls_cert_path, fs.constants.R_OK); }
  catch { problems.push(`Cannot read the LND TLS certificate at ${CONFIG.lnd.tls_cert_path}. Point LND_TLS_CERT_PATH at your lnd tls.cert file.`); }

  // (macaroon presence is enforced by requireIdentityConfig; the REST check below proves it WORKS)

  // 3. Data directory actually writable (mkdir succeeding is not proof)
  try {
    const probe = require('path').join(DATA_DIR, '.doctor-write-probe');
    fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe);
  } catch (e) { problems.push(`The data directory ${DATA_DIR} is not writable: ${e.message}. Fix its permissions or set LIJ_DATA_DIR elsewhere.`); }

  // 4. LND REST reachable + macaroon accepted + node identity matches config
  if (!problems.length) {
    try {
      const info = await Promise.race([
        lndGet('/v1/getinfo'),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timed out after 5s')), 5000)),
      ]);
      const lndPub = info && info.identity_pubkey;
      if (!lndPub) {
        problems.push(`LND answered at ${CONFIG.lnd.endpoint} but returned no identity — the macaroon may be invalid or lnd is still starting.`);
      } else if (lndPub !== CONFIG.node.pubkey) {
        problems.push(`NODE_PUBKEY in your config (${String(CONFIG.node.pubkey).slice(0,16)}…) is not the node LND reports (${lndPub.slice(0,16)}…). Fix NODE_PUBKEY — wallets and registries key on it.`);
      } else {
        console.log(`[Doctor] LND REST reachable, macaroon accepted, node identity matches (${lndPub.slice(0,16)}…).`);
        console.log(`[Doctor] LND REST certificate: ${LND_REST_CA ? 'checked against ' + CONFIG.lnd.rest_ca_path : 'not checked (LND_REST_CA_PATH empty)'}.`);
      }
    } catch (e) {
      const caHint = CONFIG.lnd.rest_ca_path
        ? ` LND_REST_CA_PATH is set (${CONFIG.lnd.rest_ca_path}): on a certificate error, either that file is not the authority LND's REST answers with, or LND's certificate does not name the host in LND_ENDPOINT.`
        : '';
      problems.push(`Cannot reach LND REST at ${CONFIG.lnd.endpoint}: ${e.message}. Is lnd running? Are LND_ENDPOINT and LND_TLS_CERT_PATH right?` + caHint);
    }

    // 5. LND gRPC port reachable (HTLC interception and the chain bridge need it)
    await new Promise(resolve => {
      const [gh, gpRaw] = String(CONFIG.lnd.grpc_endpoint).split(':');
      const gp = parseInt(gpRaw || '10009');
      const sock = require('net').connect({ host: gh, port: gp, timeout: 4000 });
      sock.once('connect', () => { console.log(`[Doctor] LND gRPC port reachable at ${CONFIG.lnd.grpc_endpoint}.`); sock.destroy(); resolve(); });
      const bad = why => () => { problems.push(`Cannot reach LND gRPC at ${CONFIG.lnd.grpc_endpoint} (${why}). HTLC interception needs this port; check LND_GRPC_ENDPOINT.`); sock.destroy(); resolve(); };
      sock.once('timeout', bad('timeout'));
      sock.once('error',   e => bad(e.message)());
    });
  }

  if (problems.length) {
    console.error('The adapter found problems it cannot start with:');
    for (const m of problems) console.error('  · ' + m);
    console.error('Fix these and start again. (LIJOX_DOCTOR=off skips these checks, at your own risk.)');
    process.exit(1);
  }
  console.log('[Doctor] all checks passed.');
}

async function main() {
  requireIdentityConfig();
  await runStartupDoctor();
  console.log('╔═══════════════════════════════════════╗');
  console.log(`║   LIJOX Adapter ${ADAPTER_LOGIC_VERSION.padEnd(22)}║`);
  console.log('║   Open Lightning Service Provider     ║');
  console.log('╚═══════════════════════════════════════╝');

  // Verify LND connection
  console.log('[Startup] Connecting to LND...');
  let info;
  try {
    info = await lndGet('/v1/getinfo');
  } catch (e) {
    console.error('[Startup] LND connection failed:', e.message);
    process.exit(1);
  }
  // v0.12: cache our identity pubkey so lookupChannelPolicy can determine
  // which side of any channel is "us".
  LOCAL_PUBKEY = info.identity_pubkey;
  console.log(`[Startup] LND connected: ${info.alias} (${info.num_active_channels} active channels, pubkey ${LOCAL_PUBKEY.slice(0,16)}...)`);
  // 0.162.0: the confirmations for a channel a wallet funds, stated again now that LND has said its version — where
  // LND's own rule applies, its smallest count is 1 from LND 0.21.0 and 3 before it, and the count rises with the
  // channel's size; stated for the channel sizes this box lists. CHAN_CONFS and bitcoin.defaultchanconfs still come first.
  Object.assign(chanConfs, chanConfsLib.chanConfs(process.env, { version: info.version, minSats: CONFIG.channel.min_sats, maxSats: CONFIG.channel.max_sats }));
  console.log(`[Startup] Channel limits: ${CONFIG.channel.min_sats}–${CONFIG.channel.max_sats} sats`);
  // v0.56.1: the startup line tells the TRUTH — v0.56.0 changed the open-site
  // resolver to O5 floor-or-percent but left this line printing the retired
  // 0.54.6 cap formula.
  {
    const _g = floorGovToday();
    const _floor = Math.max(354, JIT_PREFUND_SATS, JIT_REMOTE_RESERVE_SATS || 0);
    console.log(`[Startup] JIT wallet-side reserve (O5): floor ${_floor} sats while governors allow; full 1% (dust-floored) above either limit (gRPC field 25 — new channels only)`);
    console.log(`[Startup] O5 governors: ${JIT_FLOOR_MAX_OPENS_PER_DAY}/day opens, ${JIT_FLOOR_MAX_SATS_PER_DAY} sats/day aggregate — today ${_g.count} open(s), ${_g.sats} sats; prefund ${JIT_PREFUND_SATS} sats (payer-funds-the-floor, suspended on tripped opens)`);
  }
  console.log(`[Startup] Rate limit (channel-open): ${CONFIG.security.rate_limit_requests} req / ${CONFIG.security.rate_limit_window_ms / 60000} min`);
  console.log(`[Startup] Rate limit (admin):        ${CONFIG.security.admin_rate_limit_requests} req / ${CONFIG.security.admin_rate_limit_window_ms / 1000}s`);
  for (const l of tatara.startupLines()) console.log(l);   // 0.97.0
  console.log(`[Startup] Rate limit (wallet checks): ${CONFIG.security.wallet_check_ip_requests} req / ${CONFIG.security.wallet_check_ip_window_ms / 60000} min per address; per key ${CONFIG.security.my_channels_key_requests} my-channels, ${CONFIG.security.recover_close_key_requests} recover-close / ${CONFIG.security.wallet_check_key_window_ms / 60000} min`);   // 0.96.0
  console.log(`[Startup] Registry store:            in-memory (v0.18.7 — does not survive restart; SQLite backend deferred)`);

  // Start WebSocket proxy
  startWebSocketProxy();

  // v0.5: Start cooperative chain-data bridge (Step 2 — bridge wake-up)
  // v0.6: Initialize gRPC Lightning client first, share it with the bridge.
  // v0.7: Also initialize ChainNotifier + WalletKit clients (Step 3).
  if (CONFIG.chain_bridge.enabled) {
    try {
      const grpcOpts = {
        grpcEndpoint: CONFIG.lnd.grpc_endpoint,
        tlsCertPath:  CONFIG.lnd.tls_cert_path,
        macaroonHex:  CONFIG.lnd.macaroon,
      };
      const lightningClient     = makeLightningClient(grpcOpts);
      const chainNotifierClient = makeChainNotifierClient(grpcOpts);
      const walletKitClient     = makeWalletKitClient(grpcOpts);
      console.log(`[Startup] gRPC clients ready: Lightning + ChainNotifier + WalletKit (endpoint=${CONFIG.lnd.grpc_endpoint})`);

      chainBridge = startBridge({
        onPeerActivity: (peerHex, typeId) => leaseTouch(peerHex, 'msg:' + typeId),   // 0.73.0
        onLsps0: (peerHex, buf) => lijoxRpc.onMessage(peerHex, buf),   // 0.137.0: a request inside the Lightning connection
        lightningClient,
        chainNotifierClient,
        walletKitClient,
        hostname: lndUrl.hostname,
        port:     lndRestPort(),   // 0.95.0: a written :443 is kept (was 8080)
        macaroon: CONFIG.lnd.macaroon,
        restTls:  lndRestTls(),   // 0.95.0 (D3): the same certificate rule as every other REST call
      });
      console.log('[Startup] Cooperative chain bridge: started');
      console.log(`[RPC] requests inside the Lightning connection: on (LSPS0, message 37913) — ${lijoxRpc.methodNames().length} methods: ${lijoxRpc.methodNames().join(', ')}`);
      console.log(`[RPC] the web forms of the moved requests: ${REFUSE_WEB_FORMS ? 'REFUSED (LIJOX_WEB_FORMS=refuse)' : 'served and counted (LIJOX_WEB_FORMS=refuse closes them — first read `node lij-adapter.js --form-counts`)'}`);
    } catch (e) {
      console.error('[Startup] Cooperative chain bridge failed to start:', e.message);
      console.error('[Startup] Continuing without bridge — set CHAIN_BRIDGE_ENABLED=false to suppress');
      chainBridge = null;
    }
  } else {
    console.log('[Startup] Cooperative chain bridge: disabled via CHAIN_BRIDGE_ENABLED=false');
  }

  // (0.61.0's LSPS2_CHANNEL_OPEN_FEE_SATS mismatch warning retired in 0.69.0 —
  // the knob is ignored and says so at config load.)

  // 0.71.0: `--unregister` — leave the registry and exit (operator's hand only).
  if (process.argv.includes('--unregister')) {
    try { const r = await unregisterFromRegistry(); process.exit(r && r.ok ? 0 : 1); }
    catch (e) { console.error('[Registry] Unregister failed:', e.message); process.exit(1); }
  }

  // (The registry registration moved below server.listen in 0.108.1 — the doors are probed once this box answers.)

  // 0.71.0: the operator console (loopback + Tailscale, TOTP). Disabled until
  // CONSOLE_TOTP_SECRET is set — see --totp-enroll.
  try {
    const { createPL } = require('./pl');
    plEngine = createPL({
      dataDir: DATA_DIR, lndGet, lndPost, log: (l) => console.log(l),
      isWalletPubkey: (pk) => Object.values(lnurlpRegistry).some((r) => r && r.client_pubkey === pk) || Object.values((leaseState && leaseState.channels) || {}).some((r) => r && r.peer === pk),
      channelPoints: () => new Set(Object.keys((leaseState && leaseState.channels) || {}).map((cp) => cp.split(':')[0])),
      rates: () => (ratesCache && ratesCache.rates) || null,
    });
    const { createConsole } = require('./console');
    const con = createConsole({ version: ADAPTER_LOGIC_VERSION, lndGet, snapshot: consoleSnapshot, pl: (date, opts) => plEngine.report(date, opts), log: (l) => console.log(l),
      // 0.72.4: the one operator action so far — lease exclusions (safety-increasing, so behind the session only)
      setNote: async (kind, key, text) => consoleNoteSet(kind, key, text),   // 0.73.0 notes + labels
      releaseJitGuard: async (by) => jitGuard.release(by),   // 0.104.0: the operator's hand on the guard (session + confirm, audited)
      floatTopupAddress: async () => onchainPay.topupAddress(),   // 0.120.5: a fresh receive address of the float wallet for the Console
      releaseJitWallet: async (wallet, by) => jitGuard.releaseWallet(wallet, by),   // 0.111.0: one blocked wallet back in
      setLeaseTtl: async (cp, ttl, by) => leaseSetTtl(cp, ttl, by),   // 0.111.0: a channel's lease length (was the public /lease/ttl)
      leaseStatus: () => leaseStatusReport(),   // 0.111.0: GET /console/lease — the old box-local dashboard's read (loopback + the route token)
      routeToken: () => CONFIG.adapter.secret,
      setLeaseExclude: async (cp, excluded, peer) => {
        if (!/^[0-9a-f]{64}:\d+$/.test(cp)) throw new Error('bad channel point');
        const prev = leaseExclude.chan_points[cp] || {};
        leaseExclude.chan_points[cp] = { excluded: !!excluded, peer: String(peer || prev.peer || '').slice(0, 66), set_at: Date.now() };
        leaseExcludeSave();
        leaseLog({ event: 'exclude_set', chan_point: cp, excluded: !!excluded, peer: String(peer || '').slice(0, 16) });
        return { ok: true, chan_point: cp, excluded: !!excluded, saved_at: leaseExclude.saved_at };
      },
    });
    con.start();
  } catch (e) { console.error('[Console] failed to start:', e.message); }

  // v0.11: Start critical-peer keepalive (Umbrel etc. — see CRITICAL_PEERS env).
  // Runs every 60s; also force-checked before each /v1/route/build query.
  startCriticalPeerKeepalive();

  // v0.17: Start htlc-interceptor subsystem (LSPS2 Phase D.1).
  // Subscribes to LND's Router HtlcInterceptor bidirectional gRPC stream.
  // On every HTLC LND wants to forward, we receive a request and respond
  // RESUME unconditionally. Matches against pending JIT buys are logged
  // for telemetry (Phase D.1) — Phase D.2 will replace the RESUME-on-match
  // with channel-open + HTLC-forward logic.
  if (CONFIG.lsps2.interceptor_enabled) {
    try {
      const grpcOpts = {
        grpcEndpoint: CONFIG.lnd.grpc_endpoint,
        tlsCertPath:  CONFIG.lnd.tls_cert_path,
        macaroonHex:  CONFIG.lnd.macaroon,
      };
      // v0.18: dedicated OpenChannel client + share routerClient between
      // HtlcInterceptor and SendToRouteV2.
      routerClient = makeRouterClient(grpcOpts);
      lightningOpenChannelClient = makeLightningOpenChannelClient(grpcOpts);
      htlcInterceptor = subscribeHtlcInterceptor(routerClient, handleInterceptedHtlc, 'Interceptor',
        { onResolve: (ck, action) => {
          sentWatch.noteResolution(ck, action);   // 0.133.0: each answer written to LND is remembered for the sorting
          try { SM.emit('answered', { ck: String((ck && ck.chan_id) || '0') + ':' + String((ck && ck.htlc_id) || '0'), action: String(action || '') }); } catch (_) {}   // 0.140.0: and told to the watch-only list, so a payment handed back to LND leaves it at once
        } });
      console.log('[Startup] HtlcInterceptor: subscribed (LSPS2 Phase D.2 — trampoline-via-interceptor)');

      // v0.18: kick off reconnect-poll timer for offline-HTLC processing.
      reconnectPollTimer = setInterval(reconnectPollTick, CONFIG.lsps2.reconnect_poll_secs * 1000);
      console.log(`[Startup] reconnect-poll: every ${CONFIG.lsps2.reconnect_poll_secs}s`);
      // F4: warm the real-channel SCID cache immediately so the interceptor guard
      // has data before the first HTLC, rather than waiting one poll cycle.
      refreshRealChannelScids().then(() =>
        console.log(`[Startup] F4 guard active: realChannelScids warmed (${realChannelScids ? realChannelScids.size : 0} scids)`));
    } catch (e) {
      console.error('[Startup] HtlcInterceptor / D.2 init failed:', e.message);
      console.error('[Startup] Continuing without interceptor — set LSPS2_INTERCEPTOR_ENABLED=false to suppress');
      htlcInterceptor = null;
      routerClient = null;
      lightningOpenChannelClient = null;
    }
  } else {
    console.log('[Startup] HtlcInterceptor: disabled via LSPS2_INTERCEPTOR_ENABLED=false');
  }

  // Start HTTP API server
  // ── 0.57.0 (c): WATCHDOG PETTING — in-process supervisor. With
  // NOTIFY_SOCKET present (unit carries WatchdogSec=90 + NotifyAccess=all),
  // pet systemd every 30s via systemd-notify — but ONLY while the liveness-
  // critical loops are fresh; a stalled critical loop stops the petting and
  // systemd restarts us. No NOTIFY_SOCKET ⇒ no-op, so the code ships safely
  // ahead of the live-unit edit (SHIP TOGETHER: DP pastes the unit lines in
  // the same release window). A loop that has never started is skipped —
  // a booting service must not be parked for warming up.
  const WATCHDOG_CRITICAL = ['reconnect_poll', 'scarcity', 'keepalive'];
  setInterval(() => {
    stampLoop('watchdog_pet', 30000);
    if (!process.env.NOTIFY_SOCKET) return;
    const wnow = Date.now();
    for (const wname of WATCHDOG_CRITICAL) {
      const we = loopStamps[wname];
      if (!we || !we.last) continue;
      if (wnow - we.last > Math.max(5 * we.period_ms, 120000)) {
        console.error(`[WATCHDOG] NOT petting: loop '${wname}' stale ${wnow - we.last}ms — letting systemd restart us`);
        return;
      }
    }
    try { require('child_process').execFile('systemd-notify', ['WATCHDOG=1'], () => {}); } catch (e) {}
  }, 30000);

  nwc.attach(server);   // 0.86.0: the NWC relay rides the API server — an Upgrade at /nwc (refused when NWC_ENABLED is not true)
  // 0.99.0: the Tatara relay rides it too (/tatara/relay); any other path's upgrade is refused here (nwc.js leaves them alone)
  server.on('upgrade', (req, socket, head) => {
    if (tatara.handleUpgrade(req, socket, head)) return;
    let p = ''; try { p = new URL(req.url || '', 'http://lsp.local').pathname; } catch (_) {}
    if (p === '/nwc') return;
    try { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); } catch (_) {}
    socket.destroy();
  });
  setInterval(() => { try { nwc.sweep(); } catch (e) { console.error(`[NWC] sweep failed: ${e.message}`); } }, 5 * 60 * 1000);
  await new Promise((resolve) => server.listen(CONFIG.adapter.port, () => {
    console.log(`[Startup] HTTP API listening on port ${CONFIG.adapter.port}`);
    console.log(`[Startup] Health: http://localhost:${CONFIG.adapter.port}/health`);
    console.log(`[Startup] Ready to open channels for LiJ wallets`);
    resolve();
  }));

  // Register with the LIJOX registry, then re-register on a cadence (0.71.0: the
  // worker marks a record stale after 24h without one). 0.108.1: AFTER the listener
  // is up — buildRoutes asks this box's own doors at /health, and until 0.108.1 it
  // asked before :ADAPTER_PORT answered, so every door said HTTP 502 at boot (the
  // reach reading — cf-ray or not — was right regardless; the journal line was not).
  await registerWithRegistry();
  if (CONFIG.registry && registryStatus.every_h > 0) {
    registryTimer = setInterval(() => { registerWithRegistry().catch(() => {}); stampLoop('registry', registryStatus.every_h * 3600 * 1000); }, registryStatus.every_h * 3600 * 1000);
  }
  // 0.163.0: providers check each other — the first run 2 minutes after the start, then every 10 minutes
  if (UPTIME_WATCH_ON && (CONFIG.registries || []).length) {
    const _upFirstS = Math.max(1, Number(process.env.UPTIME_WATCH_FIRST_S) || 120);   // the wait before the first run (the build's own test shortens it)
    const _up0 = setTimeout(() => { uptimeRunNow(); }, _upFirstS * 1000); if (_up0 && typeof _up0.unref === 'function') _up0.unref();
    const _upT = setInterval(() => { stampLoop('uptime', uptimeWatchLib.EVERY_S * 1000); uptimeRunNow(); }, uptimeWatchLib.EVERY_S * 1000); if (_upT && typeof _upT.unref === 'function') _upT.unref();
    console.log('[Uptime] providers check each other: on — every 10 minutes, the first run ' + _upFirstS + ' s from now; the signed report at /v1/uptime-report (UPTIME_WATCH=0 turns it off)');
  } else console.log('[Uptime] providers check each other: ' + (UPTIME_WATCH_ON ? 'no registry configured — nobody to ask' : 'switched off (UPTIME_WATCH=0)'));
  if (CONFIG.registry) offersLink.follow(() => registerWithRegistry());   // 0.150.1: the registry's word 'offers' follows the offers helper within a minute — nothing runs unless OFFERS_ON=1
  if (offersLink.on()) { const _oht = setInterval(() => { offerHold.tick().catch(() => {}); }, 30000); if (_oht && typeof _oht.unref === 'function') _oht.unref(); }   // 0.152.0: a hold that has run out is sent back; a listing no payment came for is dropped (runs for a list left from before a switch-off too)
  if (offersLink.on()) { const _ojt = setInterval(() => { try { offersLink.jitSweep(); } catch (_) {} }, 60000); if (_ojt && typeof _ojt.unref === 'function') _ojt.unref(); }   // 0.151.0: a new-channel promise made for a code that no payment came for is taken out a little after its invoice has run out

  // v0.21: LEASE startup — dormant unless LEASE_ENABLE=true. State loads
  // either way so /lease/status can answer; the cycle timer runs only
  // when enabled. The first cycle runs immediately and SEEDS every
  // existing channel at last_seen=now — grace by construction: nothing
  // can be past-ttl until a full ttl elapses from this moment.
  leaseLoadState();
  // 0.154.0: the new start asked for on the box (`--lease-new-start`) — looked for at start and every 20 s, lease enabled or not
  leaseNewStartLook();
  setInterval(leaseNewStartLook, 20000).unref();
  if (CONFIG.lease.enabled) {
    leaseCycle().catch(e => console.error(`[Lease] first cycle failed: ${e.message}`));
    leaseTimer = setInterval(() => {
      leaseCycle().catch(e => console.error(`[Lease] cycle failed: ${e.message}`));
    }, Math.max(1, CONFIG.lease.cycle_minutes) * 60000);
    console.log(`[Startup] Lease: ACTIVE${CONFIG.lease.dry_run ? ' (DRY RUN)' : ''} — ttl ${CONFIG.lease.days}d, cycle ${CONFIG.lease.cycle_minutes}m`);
  } else {
    console.log('[Startup] Lease: dormant (LEASE_ENABLE!=true)');
  }
  // 0.68.0: neutral-host name sweep — 20 s after boot (after the registry registration).
  if (CONFIG.lnurlp.address_host) {
    setTimeout(() => lnurlpNameSweep().catch((e) => console.warn(`[LNURLP] name sweep failed: ${e.message}`)), 20000);
    console.log(`[Startup] Neutral address host: ${CONFIG.lnurlp.address_host}`);
  }
  console.log(zaps.bootLine());   // 0.131.0
  console.log(subs.bootLine());   // 0.134.0
  console.log(chanConfsLib.bootLine(chanConfs));   // 0.135.0
  console.log('[State] a wallet that states a lower channel update number than its own high mark gets no pass for the tunnel · a wallet that presents no pass is ' + (STATE_PASS_REQUIRED ? 'REFUSED (STATE_PASS_REQUIRED is set)' : 'passed through as before (STATE_PASS_REQUIRED=1 refuses it)') + ` · ${stateMarks.count()} wallet(s) with marks`);   // 0.136.0
  // 0.66.0: channel fee-policy sweep — 30 s after boot, then hourly.
  if (CONFIG.chan_policy.enforce) {
    setTimeout(() => enforceChannelPolicy('boot').catch(e => console.warn(`[POLICY] boot sweep failed: ${e.message}`)), 30000);
    setInterval(() => enforceChannelPolicy('hourly').catch(e => console.warn(`[POLICY] hourly sweep failed: ${e.message}`)), 3600000);
    console.log(`[Startup] Channel fee policy: base ${CONFIG.chan_policy.base_fee_msat} msat / ${CONFIG.chan_policy.fee_ppm} ppm — set in every open; sweep 30 s after boot, then hourly`);
  } else {
    console.log('[Startup] Channel fee policy: opens carry the policy; sweep OFF (LIJ_CHAN_POLICY_ENFORCE=false)');
  }
}

// Graceful shutdown — clean up bridge before exit
function shutdown(signal) {
  console.log(`\n[Shutdown] received ${signal}`);
  // v0.18: stop reconnect poll + clear all watchdogs.
  if (reconnectPollTimer) {
    try { clearInterval(reconnectPollTimer); } catch (_) {}
    reconnectPollTimer = null;
  }
  if (registryTimer) { try { clearInterval(registryTimer); } catch (_) {} registryTimer = null; }
  if (leaseTimer) {
    try { clearInterval(leaseTimer); } catch (_) {}
    leaseTimer = null;
  }
  for (const [, handle] of htlcWatchdogs) {
    try { clearTimeout(handle); } catch (_) {}
  }
  htlcWatchdogs.clear();
  if (htlcInterceptor) {
    try { htlcInterceptor.stop(); } catch (e) { console.error('[Shutdown] interceptor stop error:', e.message); }
  }
  try { formCounts.flush(); } catch (_) {}   // 0.137.0: the last minute's counts
  try { nwcInstant.stop(); } catch (_) {}   // 0.155.0: the NWC keys held in memory are set to zero before the exit
  try { sentWatch.flush(); } catch (_) {}   // 0.133.0: the answers given to LND and the wakes sent, written before the exit
  if (chainBridge) {
    try { chainBridge.stop(); } catch (e) { console.error('[Shutdown] bridge stop error:', e.message); }
  }
  process.exit(0);
}
process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main().catch(e => {
  console.error('[Fatal]', e);
  process.exit(1);
});
