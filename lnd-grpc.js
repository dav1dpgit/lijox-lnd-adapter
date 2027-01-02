'use strict';

// lnd-grpc.js v0.4
//
// v0.4 (adapter v0.18 — LSPS2 Phase D.2):
//   - openChannelSync(opts, params) — synchronous channel-open. Loads a
//     dedicated lightning-openchannel.proto (sibling of lnd-grpc.js) for
//     just the OpenChannelSync RPC. Separate from the custom-message
//     Lightning client to avoid touching the v0.1 stub. Caller supplies
//     timeout via gRPC deadline.
//   - sendToRouteV2(client, payment_hash, route) — caller-specified route
//     + payment_hash via Router service. Used for the trampoline outbound
//     leg of LSPS2 JIT (send to wallet over the newly-opened channel
//     using the SAME payment hash as the inbound HTLC).
//   - subscribeHtlcInterceptor wrapper accepts async handlers. If
//     onRequest returns a Promise, the wrapper awaits before writing the
//     response. Synchronous returns still work (backwards compatible).
//     On a Promise rejection, default to RESUME for safety.
//
// v0.3 (adapter v0.17 — LSPS2 Phase D.1):
//
// v0.3 (adapter v0.17 — LSPS2 Phase D.1):
//   - Router client + HtlcInterceptor bidirectional streaming wrapper.
//     Router.HtlcInterceptor is the only RPC the adapter uses; we expose
//     it via subscribeHtlcInterceptor(client, onRequest) where onRequest
//     receives each ForwardHtlcInterceptRequest and must synchronously
//     return a ForwardHtlcInterceptResponse to write back on the stream.
//
// v0.2.1 (adapter v0.12 cleanup):
//
// Native gRPC clients for LND.
//
// v0.1 (Step 2):
//   - Lightning client + SubscribeCustomMessages + SendCustomMessage
//
// v0.2 (Step 3):
//   - ChainNotifier client + RegisterBlockEpochNtfn (single shared block stream)
//                          + RegisterConfirmationsNtfn (per-watch)
//                          + RegisterSpendNtfn         (per-outpoint)
//   - WalletKit client + PublishTransaction (raw tx broadcast)
//
// v0.2.1 (adapter v0.12 cleanup):
//   - Bumped grpc.keepalive_time_ms from 30s to 10min. LND's
//     serverKeepaliveEnforcementPolicy.min_time defaults to 5 minutes,
//     so 30s pings were triggering repeated GOAWAY responses logged as
//     "rejected by server because of excess pings. Increasing ping
//     interval to 60000 ms" every 2-3 minutes. 10min is safely above
//     LND's 5-minute floor while still giving timely detection of a
//     half-dead connection (TCP keepalive remains the first-line check).
//   - Bumped grpc.keepalive_timeout_ms from 10s to 30s. With less
//     frequent pings, a slightly more lenient pong window costs nothing
//     and avoids spurious disconnects under transient gRPC stream load.
//
// All clients share the same TLS cert + macaroon credentials. The
// lij-adapter-v2 macaroon already covers all four RPC scope sets:
//   info:read, peers:read+write, offchain:read+write, onchain:read+write.

if (!process.env.GRPC_SSL_CIPHER_SUITES) {
  process.env.GRPC_SSL_CIPHER_SUITES = 'HIGH+ECDSA';
}

const fs = require('fs');
const path = require('path');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');

const LIGHTNING_PROTO_PATH      = path.resolve(__dirname, 'lightning.proto');
const CHAINNOTIFIER_PROTO_PATH  = path.resolve(__dirname, 'chainnotifier.proto');
const WALLETKIT_PROTO_PATH      = path.resolve(__dirname, 'walletkit.proto');
const ROUTER_PROTO_PATH                 = path.resolve(__dirname, 'router.proto');
const LIGHTNING_OPENCHANNEL_PROTO_PATH  = path.resolve(__dirname, 'lightning-openchannel.proto');

const PROTO_LOADER_OPTS = {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
};

const CHANNEL_OPTS = {
  'grpc.max_receive_message_length': 50 * 1024 * 1024,
  'grpc.max_send_message_length':    50 * 1024 * 1024,
  'grpc.keepalive_time_ms':          10 * 60 * 1000,
  'grpc.keepalive_timeout_ms':       30 * 1000,
  'grpc.keepalive_permit_without_calls': 1,
};

// Cached singletons keyed by (service, endpoint). Multiple service clients
// can share TLS credentials transparently — gRPC handles internal channel
// pooling under the hood.
const cachedClients = new Map();

// ── Credential builder (shared) ──────────────────────────────────────────────

function buildCredentials({ tlsCertPath, macaroonHex }) {
  const tlsCert = fs.readFileSync(tlsCertPath);
  const sslCreds = grpc.credentials.createSsl(tlsCert);
  const macaroonCreds = grpc.credentials.createFromMetadataGenerator(
    (_params, callback) => {
      const metadata = new grpc.Metadata();
      metadata.add('macaroon', macaroonHex);
      callback(null, metadata);
    }
  );
  return grpc.credentials.combineChannelCredentials(sslCreds, macaroonCreds);
}

// ── Client factories ─────────────────────────────────────────────────────────

function makeLightningClient({ grpcEndpoint, tlsCertPath, macaroonHex }) {
  const cacheKey = `lightning:${grpcEndpoint}`;
  if (cachedClients.has(cacheKey)) return cachedClients.get(cacheKey);

  if (!grpcEndpoint || !tlsCertPath || !macaroonHex) {
    throw new Error('makeLightningClient: grpcEndpoint, tlsCertPath, macaroonHex required');
  }

  const credentials = buildCredentials({ tlsCertPath, macaroonHex });
  const packageDef = protoLoader.loadSync(LIGHTNING_PROTO_PATH, PROTO_LOADER_OPTS);
  const Lightning = grpc.loadPackageDefinition(packageDef).lnrpc.Lightning;

  const client = new Lightning(grpcEndpoint, credentials, CHANNEL_OPTS);
  cachedClients.set(cacheKey, client);
  return client;
}

function makeChainNotifierClient({ grpcEndpoint, tlsCertPath, macaroonHex }) {
  const cacheKey = `chainnotifier:${grpcEndpoint}`;
  if (cachedClients.has(cacheKey)) return cachedClients.get(cacheKey);

  if (!grpcEndpoint || !tlsCertPath || !macaroonHex) {
    throw new Error('makeChainNotifierClient: grpcEndpoint, tlsCertPath, macaroonHex required');
  }

  const credentials = buildCredentials({ tlsCertPath, macaroonHex });
  const packageDef = protoLoader.loadSync(CHAINNOTIFIER_PROTO_PATH, PROTO_LOADER_OPTS);
  const ChainNotifier = grpc.loadPackageDefinition(packageDef).chainrpc.ChainNotifier;

  const client = new ChainNotifier(grpcEndpoint, credentials, CHANNEL_OPTS);
  cachedClients.set(cacheKey, client);
  return client;
}

function makeWalletKitClient({ grpcEndpoint, tlsCertPath, macaroonHex }) {
  const cacheKey = `walletkit:${grpcEndpoint}`;
  if (cachedClients.has(cacheKey)) return cachedClients.get(cacheKey);

  if (!grpcEndpoint || !tlsCertPath || !macaroonHex) {
    throw new Error('makeWalletKitClient: grpcEndpoint, tlsCertPath, macaroonHex required');
  }

  const credentials = buildCredentials({ tlsCertPath, macaroonHex });
  const packageDef = protoLoader.loadSync(WALLETKIT_PROTO_PATH, PROTO_LOADER_OPTS);
  const WalletKit = grpc.loadPackageDefinition(packageDef).walletrpc.WalletKit;

  const client = new WalletKit(grpcEndpoint, credentials, CHANNEL_OPTS);
  cachedClients.set(cacheKey, client);
  return client;
}

// v0.3: Router client for HtlcInterceptor (LSPS2 Phase D.1).
function makeRouterClient({ grpcEndpoint, tlsCertPath, macaroonHex }) {
  const cacheKey = `router:${grpcEndpoint}`;
  if (cachedClients.has(cacheKey)) return cachedClients.get(cacheKey);

  if (!grpcEndpoint || !tlsCertPath || !macaroonHex) {
    throw new Error('makeRouterClient: grpcEndpoint, tlsCertPath, macaroonHex required');
  }

  const credentials = buildCredentials({ tlsCertPath, macaroonHex });
  const packageDef = protoLoader.loadSync(ROUTER_PROTO_PATH, PROTO_LOADER_OPTS);
  const Router = grpc.loadPackageDefinition(packageDef).routerrpc.Router;

  const client = new Router(grpcEndpoint, credentials, CHANNEL_OPTS);
  cachedClients.set(cacheKey, client);
  return client;
}

// v0.4: Lightning client for OpenChannelSync (LSPS2 Phase D.2). Separate
// proto + cache key from the v0.1 custom-message Lightning client so
// neither touches the other. Same package name (lnrpc.Lightning), so
// the underlying gRPC service is shared — only the proto definition
// differs (we declare just OpenChannelSync here).
function makeLightningOpenChannelClient({ grpcEndpoint, tlsCertPath, macaroonHex }) {
  const cacheKey = `lightning-openchannel:${grpcEndpoint}`;
  if (cachedClients.has(cacheKey)) return cachedClients.get(cacheKey);

  if (!grpcEndpoint || !tlsCertPath || !macaroonHex) {
    throw new Error('makeLightningOpenChannelClient: grpcEndpoint, tlsCertPath, macaroonHex required');
  }

  const credentials = buildCredentials({ tlsCertPath, macaroonHex });
  const packageDef = protoLoader.loadSync(LIGHTNING_OPENCHANNEL_PROTO_PATH, PROTO_LOADER_OPTS);
  const Lightning = grpc.loadPackageDefinition(packageDef).lnrpc.Lightning;

  const client = new Lightning(grpcEndpoint, credentials, CHANNEL_OPTS);
  cachedClients.set(cacheKey, client);
  return client;
}

// ── Generic streaming subscription helper ────────────────────────────────────
// Reconnect-with-backoff pattern shared across all four streaming wrappers.

function makeStreamingSubscription({ name, openCall, onData }) {
  let stopped = false;
  let backoffMs = 1000;
  let currentCall = null;
  let reconnectTimer = null;

  const connect = () => {
    if (stopped) return;

    let connectedLogged = false;
    const call = openCall();
    currentCall = call;

    call.on('metadata', () => {
      if (!connectedLogged) {
        connectedLogged = true;
        backoffMs = 1000;
        console.log(`[${name}] connected (gRPC stream)`);
      }
    });

    call.on('data', (msg) => {
      try {
        onData(msg);
      } catch (e) {
        console.error(`[${name}] handler error: ${e.message}`);
      }
    });

    call.on('error', (err) => {
      if (err && err.code === grpc.status.CANCELLED) {
        console.log(`[${name}] gRPC stream cancelled`);
        return;
      }
      console.error(`[${name}] gRPC error (code=${err && err.code}): ${err && err.message}`);
      scheduleReconnect();
    });

    call.on('end', () => {
      console.log(`[${name}] gRPC stream ended`);
      scheduleReconnect();
    });
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    if (reconnectTimer) return;
    console.log(`[${name}] reconnecting in ${backoffMs}ms`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      backoffMs = Math.min(backoffMs * 2, 30_000);
      connect();
    }, backoffMs);
  };

  connect();

  return {
    stop: () => {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (currentCall) {
        try { currentCall.cancel(); } catch (_) { /* ignore */ }
        currentCall = null;
      }
      console.log(`[${name}] stopped`);
    },
  };
}

// ── Lightning streaming wrappers (v0.1 — unchanged) ──────────────────────────

function subscribeCustomMessages(client, onEvent, name = 'CustomMessage') {
  return makeStreamingSubscription({
    name,
    openCall: () => client.subscribeCustomMessages({}),
    onData: (msg) => {
      onEvent({
        peer: msg.peer.toString('hex'),
        type: Number(msg.type),
        data: msg.data.toString('base64'),
      });
    },
  });
}

function sendCustomMessage(client, { peerHex, type, dataBase64 }) {
  return new Promise((resolve, reject) => {
    if (!peerHex || peerHex.length !== 66) {
      reject(new Error(`sendCustomMessage: peerHex must be 66 hex chars, got ${peerHex && peerHex.length}`));
      return;
    }
    client.sendCustomMessage(
      {
        peer: Buffer.from(peerHex, 'hex'),
        type: type,
        data: Buffer.from(dataBase64 || '', 'base64'),
      },
      (err, _response) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

// ── ChainNotifier streaming wrappers (v0.2 NEW) ──────────────────────────────

/**
 * Subscribe to new block events. Single shared stream — bridge fans out to
 * all registered peers internally. Empty BlockEpoch request = "start from
 * current tip, emit each new block as it arrives."
 */
function subscribeBlockEpoch(client, onEvent, name = 'BlockEpoch') {
  return makeStreamingSubscription({
    name,
    openCall: () => client.registerBlockEpochNtfn({}),
    onData: (msg) => {
      onEvent({
        hash: msg.hash,
        height: Number(msg.height),
      });
    },
  });
}

/**
 * Subscribe to confirmations of a specific txid. Stream emits ConfDetails
 * when txid reaches num_confs depth, or Reorg if the confirming block is
 * reorged out. Stays open through reorgs.
 *
 * @param req  {txid: Buffer<32>, script: Buffer, numConfs: u32, heightHint: u32}
 */
function subscribeConfirmations(client, { txid, script, numConfs, heightHint }, onEvent, name = 'Conf') {
  return makeStreamingSubscription({
    name,
    openCall: () => client.registerConfirmationsNtfn({
      txid: txid,
      script: script || Buffer.alloc(0),
      num_confs: numConfs || 1,
      height_hint: heightHint || 0,
      include_block: false,
    }),
    onData: (msg) => {
      // proto oneof exposes both keys; only one populated per event.
      onEvent({
        conf: msg.conf || null,
        reorg: msg.reorg || null,
      });
    },
  });
}

/**
 * Subscribe to spend of a specific outpoint. Emits SpendDetails when spent
 * on chain, or Reorg if the spending block is reorged out.
 *
 * @param req  {outpoint: {hash: Buffer<32>, index: u32}, script: Buffer, heightHint: u32}
 */
function subscribeSpend(client, { outpoint, script, heightHint }, onEvent, name = 'Spend') {
  return makeStreamingSubscription({
    name,
    openCall: () => client.registerSpendNtfn({
      outpoint: {
        hash: outpoint.hash,
        index: outpoint.index || 0,
      },
      script: script || Buffer.alloc(0),
      height_hint: heightHint || 0,
    }),
    onData: (msg) => {
      onEvent({
        spend: msg.spend || null,
        reorg: msg.reorg || null,
      });
    },
  });
}

// ── WalletKit unary wrapper (v0.2 NEW) ───────────────────────────────────────

/**
 * Submit a raw transaction to LND for broadcast to the Bitcoin network.
 *
 * @returns Promise<{publish_error: string}>  empty string = success
 */
function publishTransaction(client, rawTx, label = '') {
  return new Promise((resolve, reject) => {
    if (!Buffer.isBuffer(rawTx) || rawTx.length === 0) {
      reject(new Error('publishTransaction: rawTx must be a non-empty Buffer'));
      return;
    }
    client.publishTransaction(
      { tx_hex: rawTx, label: label || '' },
      (err, response) => {
        if (err) reject(err);
        else resolve(response || { publish_error: '' });
      }
    );
  });
}

// ── Lightning (OpenChannelSync) unary wrapper (v0.4 NEW) ─────────────────────

/**
 * Open a Lightning channel synchronously via LND's OpenChannelSync RPC.
 * Returns a ChannelPoint on success. Suitable for LSPS2 zero-conf opens.
 *
 * @param client          Lightning client from makeLightningOpenChannelClient()
 * @param params          OpenChannelRequest fields (see proto)
 * @param timeoutMs       Optional deadline (default 30s)
 * @returns Promise<ChannelPoint>
 */
function openChannelSync(client, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!client) { reject(new Error('openChannelSync: client required')); return; }
    if (!params || !params.node_pubkey_string) {
      reject(new Error('openChannelSync: params.node_pubkey_string required'));
      return;
    }
    const deadline = new Date(Date.now() + (timeoutMs || 30_000));
    client.openChannelSync(params, { deadline }, (err, response) => {
      if (err) reject(err);
      else resolve(response);
    });
  });
}

// ── Lightning (OpenChannel, streaming) — the HELD open (0.124.0, wallet trusts LSP) ──────────────────────────────
/**
 * Open a channel through LND's streaming OpenChannel so a PSBT funding shim can be used (OpenChannelSync ignores
 * shims). The stream's first update is `psbt_fund` (the funding address, the exact amount, a PSBT with the one
 * output): `onPsbtFund(update)` must fund it, sign it and call FundingStateStep(psbt_verify) itself — the funding
 * manager then goes on to funding_created. Resolves with the ChannelPoint of `chan_pending` (for a zero-conf channel
 * the channel is marked open a moment later; `chan_open` is logged when it comes). Rejects on a stream error before
 * chan_pending, on an onPsbtFund failure (the stream is cancelled), or at the deadline.
 *
 * @param client   Lightning client from makeLightningOpenChannelClient() (the extended proto)
 * @param params   OpenChannelRequest fields — node_pubkey as a Buffer (the stream reads the bytes form), the shim in
 *                 funding_shim.psbt_shim { pending_chan_id, no_publish }
 * @returns Promise<{ funding_txid_bytes: Buffer, output_index: number }>
 */
function openChannelHeld(client, params, { onPsbtFund, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    if (!client) { reject(new Error('openChannelHeld: client required')); return; }
    if (!params || !Buffer.isBuffer(params.node_pubkey) || params.node_pubkey.length !== 33) { reject(new Error('openChannelHeld: params.node_pubkey must be a 33-byte Buffer')); return; }
    if (typeof onPsbtFund !== 'function') { reject(new Error('openChannelHeld: onPsbtFund required')); return; }
    let settled = false;
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    const call = client.openChannel(params);
    const timer = setTimeout(() => { try { call.cancel(); } catch (_) {} const e = new Error(`open deadline (${timeoutMs || 30000} ms) — no chan_pending from LND`); e.lijTimeout = true; done(reject, e); }, timeoutMs || 30000);
    call.on('data', (upd) => {
      if (!upd) return;
      if (upd.psbt_fund) {
        Promise.resolve().then(() => onPsbtFund(upd.psbt_fund)).catch((e) => { try { call.cancel(); } catch (_) {} done(reject, e); });
        return;
      }
      if (upd.chan_pending) {
        const cp = upd.chan_pending;
        done(resolve, { funding_txid_bytes: Buffer.from(cp.txid || []), output_index: Number(cp.output_index) || 0 });
        // 0.124.1: the stream has said what it was opened for; LND's RPC loop would otherwise sit until chan_open or
        // its shutdown (rpcserver.go 2520–2553) — a goroutine per abandoned channel. The funding flow itself does not
        // depend on this stream (it runs in the funding manager), so cancelling here changes nothing about the channel.
        setImmediate(() => { try { call.cancel(); } catch (_) {} });
        return;
      }
      if (upd.chan_open) { /* zero-conf: channel_ready exchanged — nothing more to do here */ }
    });
    call.on('error', (err) => {
      if (err && err.code === grpc.status.CANCELLED) { done(reject, new Error('open cancelled')); return; }
      done(reject, new Error(`OpenChannel stream error (code=${err && err.code}): ${err && err.message}`));
    });
    call.on('end', () => { done(reject, new Error('OpenChannel stream ended before chan_pending')); });
  });
}

// ── Router (SendToRouteV2) unary wrapper (v0.4 NEW) ──────────────────────────

/**
 * Send a payment along a caller-specified route with a caller-specified
 * payment_hash. Returns HTLCAttempt on response (success or failure).
 *
 * Used by LSPS2 Phase D.2 trampoline-via-interceptor: after the adapter
 * opens a JIT channel to the wallet, it calls this to forward the held
 * inbound HTLC's amount to the wallet using the SAME payment_hash. On
 * success, the wallet's LDK releases the preimage (because the hash
 * matches a pending invoice); the adapter then uses that preimage to
 * SETTLE the original inbound HTLC via the interceptor.
 *
 * @param client          Router client from makeRouterClient()
 * @param paymentHash     Buffer<32> — must match a pending wallet invoice
 * @param route           Route proto: hops = [single hop to wallet]
 * @param timeoutMs       Optional deadline (default 30s)
 * @returns Promise<HTLCAttempt>
 */
function sendToRouteV2(client, paymentHash, route, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!client) { reject(new Error('sendToRouteV2: client required')); return; }
    if (!Buffer.isBuffer(paymentHash) || paymentHash.length !== 32) {
      reject(new Error('sendToRouteV2: paymentHash must be a 32-byte Buffer'));
      return;
    }
    if (!route || !Array.isArray(route.hops) || route.hops.length === 0) {
      reject(new Error('sendToRouteV2: route.hops must be non-empty array'));
      return;
    }
    const deadline = new Date(Date.now() + (timeoutMs || 30_000));
    client.sendToRouteV2(
      { payment_hash: paymentHash, route: route, skip_temp_err: false },
      { deadline },
      (err, response) => {
        if (err) reject(err);
        else resolve(response);
      }
    );
  });
}

// ── Router bidirectional streaming wrapper (v0.3 NEW) ────────────────────────

/**
 * Subscribe to LND's HtlcInterceptor bidirectional stream. For each
 * ForwardHtlcInterceptRequest the server emits, the caller's onRequest
 * handler must return a ForwardHtlcInterceptResponse (synchronous) which
 * the wrapper writes back on the same stream.
 *
 * Different from makeStreamingSubscription because:
 *   1. The RPC is bidirectional — we must initiate by calling .write()
 *   2. Each request demands exactly one response message
 *   3. Per LND docs, NOT responding blocks the HTLC indefinitely
 *
 * The onRequest handler MUST be synchronous and MUST NOT throw. The
 * wrapper catches throws and responds RESUME as a safety default, but
 * synchronous correctness is the caller's responsibility.
 *
 * Reconnect-with-backoff matches the unidirectional wrapper.
 *
 * Returns: { stop(), getCounters(), isOpen(key), isOffered(key), setTip(n), openCount() } where counters is
 * { connected, htlcs_seen, reconnects, errors, last_error, answers_refused, answers_waiting, answers_dropped,
 *   answers_past_block }.
 *
 * ONE ANSWER FOR A PART, ON THE STREAM LND OFFERED IT ON. LND takes an answer for a part it holds and has offered on
 * the open stream. The wrapper keeps, for the open stream, which parts LND has offered there and which of them have
 * their answer. An answer for a part that is offered and open is written at once. An answer for a part that has its
 * answer on this stream is not written. An answer for any other part (no stream is open, or LND has not offered the
 * part on the open one) waits: when LND offers that part, the waiting answer is written and the handler is not asked
 * about the part. Where two answers wait for one part, a SETTLE stays and any other answer gives way to it. Every
 * answer of the adapter — the handler's own and the ones given elsewhere (getCounters()._lastWrite) — takes this way.
 *
 * THE PART'S OWN BLOCK. LND's offer states the block at which LND sends the part back by itself (auto_fail_height).
 * The caller gives LND's height as it has last read it (0: not read), by setTip(n) on the returned object, or by
 * hooks.tip(). Once that height is at or over a
 * part's own block, nothing is written for the part (the answer's return is 'past'), and what was kept for it goes;
 * a FAIL or a RESUME is not written one block under that block either, and the height does not go down.
 * Up to that block an answer that waits, and every SETTLE written, is KEPT, whatever time passes: it is written each time
 * LND offers the part. Only where no block is known for a part, or no height is read, the two waits are the limits:
 * hooks.waitMs (10 s) for a waiting FAIL or RESUME on an open stream, hooks.settleWaitMs (24 h) for a SETTLE.
 *
 * ONE CALL OF THE HANDLER FOR A PART AT A TIME. When LND offers a part while the handler's earlier call for that part
 * has not ended (a new stream, for instance), the handler is not called a second time; the answer of the call under
 * way is written when it comes.
 *
 * 0.133.0 (S70): the wrapper also keeps which intercepted HTLCs are still unanswered — isOpen("chan_id:htlc_id") —
 * and tells the caller of every answer it has written to LND's stream: hooks.onResolve(incoming_circuit_key, action).
 * Both are additive and wrapped: nothing here can stop, delay or change an answer. A queued answer (the stream was
 * down) counts when it is written, not when it is queued. The record is not cleared when the stream reconnects.
 *
 * @param client       Router gRPC client from makeRouterClient()
 * @param onRequest    (req: ForwardHtlcInterceptRequest) => ForwardHtlcInterceptResponse
 * @param name         log prefix, default 'Interceptor'
 * @param hooks        optional { onResolve(incoming_circuit_key, action), tip(), waitMs, settleWaitMs }
 */
function subscribeHtlcInterceptor(client, onRequest, name = 'Interceptor', hooks = null) {
  let stopped = false;
  let backoffMs = 1000;
  let currentCall = null;
  let reconnectTimer = null;
  let counters = {
    connected: false,
    htlcs_seen: 0,
    reconnects: 0,
    errors: 0,
    last_error: null,
    answers_refused: 0,
    answers_waiting: 0,
    answers_dropped: 0,
    answers_past_block: 0,
  };
  // 0.133.0: the HTLCs handed to this adapter and not yet answered ("chan_id:htlc_id" → ms), and the word to the caller
  const openKeys = new Map();
  const ckStr = (ck) => `${String((ck && ck.chan_id) || '0')}:${String((ck && ck.htlc_id) || '0')}`;
  const noteOpen = (ck) => {
    try {
      if (!ck) return;
      if (openKeys.size > 5000) { const old = Date.now() - 30 * 86400 * 1000; for (const [k, t] of openKeys) if (t < old) openKeys.delete(k); }
      openKeys.set(ckStr(ck), Date.now());
    } catch (_) { /* never in the way of an HTLC */ }
  };
  const noteAnswer = (resp) => {
    try {
      if (!resp || !resp.incoming_circuit_key) return;
      openKeys.delete(ckStr(resp.incoming_circuit_key));
      if (hooks && typeof hooks.onResolve === 'function') hooks.onResolve(resp.incoming_circuit_key, resp.action);
    } catch (_) { /* never in the way of an answer */ }
  };
  // ── one answer for a part, on the stream LND offered it on (the head of this function states the rules) ──
  const WAIT_MS = (hooks && Number.isFinite(hooks.waitMs) && hooks.waitMs > 0) ? hooks.waitMs : 10000;
  const SETTLE_WAIT_MS = (hooks && Number.isFinite(hooks.settleWaitMs) && hooks.settleWaitMs > 0) ? hooks.settleWaitMs : 24 * 3600 * 1000;
  const KEPT_MAX = 100000;     // the most SETTLEs kept at one time; over it the first goes, with a line in the journal
  let offered = new Map();     // the open stream: part → ms of LND's offer, while the part has no answer there
  let answered = new Map();    // the open stream: part → the answer written there
  let streamSince = 0;         // ms at which the open stream began
  const waiting = new Map();   // part → { resp, at }: an answer that waits for LND's offer of its part
  const settles = new Map();   // part → { resp, at }: each SETTLE written, kept for LND's next offer of its part
  const ownBlock = new Map();  // part → the block at which LND sends the part back by itself (auto_fail_height of LND's offer)
  const running = new Set();   // parts whose handler call has not ended
  const isSettle = (r) => String(r && r.action) === 'SETTLE';
  let tipSet = 0;   // LND's height as the caller last gave it (setTip)
  const tipNow = () => { try { const t = (hooks && typeof hooks.tip === 'function') ? Number(hooks.tip()) : tipSet; return t > 0 ? t : 0; } catch (_) { return 0; } };
  // at or over the part's own block nothing is written for it; a FAIL or a RESUME is not written one block under it either (the height is a read of a moment ago)
  const pastBlock = (key, resp) => { const b = ownBlock.get(key) || 0, t = tipNow(); return b > 0 && t > 0 && t >= b - ((resp && !isSettle(resp)) ? 1 : 0); };
  const writeNow = (key, resp) => {
    currentCall.write(resp);
    offered.delete(key);
    answered.set(key, String(resp.action));
    if (answered.size > 5000) answered.delete(answered.keys().next().value);
    if (isSettle(resp)) {
      settles.set(key, { resp, at: Date.now() });
      if (settles.size > KEPT_MAX) {
        const first = settles.keys().next().value;
        settles.delete(first);
        console.error(`[${name}] MANUAL ATTENTION: more than ${KEPT_MAX} SETTLEs are kept — the SETTLE kept for part ${first} goes`);
      }
    } else if (!waiting.has(key)) {
      ownBlock.delete(key);
    }
    noteAnswer(resp);
  };
  const sweepKept = () => {
    try {
      const now = Date.now(), tip = tipNow();
      for (const [key, b] of ownBlock) {
        if (!(tip > 0 && b > 0 && tip >= b)) continue;   // the part's own block has not come, or no height is read
        const wt = waiting.get(key);
        if (wt) {
          waiting.delete(key);
          counters.answers_dropped += 1;
          console.error(`[${name}] MANUAL ATTENTION: the answer ${wt.resp && wt.resp.action} that waited for part ${key} is dropped — the part's own block ${b} has come (LND's height ${tip})`);
        }
        settles.delete(key);
        offered.delete(key);
        if (tip >= b + 144) ownBlock.delete(key);
      }
      for (const [key, st] of settles) {
        if (ownBlock.get(key) > 0 && tip > 0) continue;   // kept until its part's own block
        if (now - st.at >= SETTLE_WAIT_MS) settles.delete(key);
      }
      if (currentCall) {
        for (const [key, wt] of waiting) {
          if (ownBlock.get(key) > 0 && tip > 0) continue;   // kept until its part's own block
          const age = now - Math.max(wt.at, streamSince);
          if (age < (isSettle(wt.resp) ? SETTLE_WAIT_MS : WAIT_MS)) continue;
          waiting.delete(key);
          counters.answers_dropped += 1;
          console.error(`[${name}] MANUAL ATTENTION: the answer ${wt.resp && wt.resp.action} for part ${key} is dropped — LND has not offered that part on the open stream in ${Math.round(age / 1000)}s, and no block is known for it`);
        }
      }
      counters.answers_waiting = waiting.size;
    } catch (_) { /* the sweep is not in the way of an answer */ }
  };
  const sweepLater = (ms) => { const t = setTimeout(sweepKept, ms + 20); if (t && typeof t.unref === 'function') t.unref(); };
  const sweepTimer = setInterval(sweepKept, Math.min(WAIT_MS, 5000));
  if (sweepTimer && typeof sweepTimer.unref === 'function') sweepTimer.unref();
  const answer = (resp) => {
    const key = ckStr(resp && resp.incoming_circuit_key);
    if (pastBlock(key, resp)) {   // LND has sent this part back at its own block: nothing is written for it
      counters.answers_past_block += 1;
      const line = `[${name}] part ${key}: its own block ${ownBlock.get(key)} has come (LND's height ${tipNow()}) — ${resp && resp.action} is not written`;
      if (isSettle(resp)) console.error(line + ' — MANUAL ATTENTION'); else console.warn(line);
      offered.delete(key); waiting.delete(key); settles.delete(key);
      counters.answers_waiting = waiting.size;
      return 'past';
    }
    if (currentCall && offered.has(key)) {
      try { writeNow(key, resp); waiting.delete(key); counters.answers_waiting = waiting.size; return true; }
      catch (e) { console.error(`[${name}] live-stream write failed: ${e && e.message} — the answer waits`); }
    } else if (currentCall && answered.has(key)) {
      counters.answers_refused += 1;
      console.warn(`[${name}] part ${key} has its answer on this stream (${answered.get(key)}) — ${resp && resp.action} is not written`);
      return 'refused';
    } else {
      console.warn(`[${name}] ${currentCall ? 'LND has not offered part ' + key + ' on the open stream' : 'no stream is open'} — the answer ${resp && resp.action} waits for LND's offer of the part`);
    }
    const had = waiting.get(key);
    if (had && (isSettle(had.resp) || !isSettle(resp))) {
      counters.answers_refused += 1;
      console.warn(`[${name}] part ${key} has a waiting answer (${had.resp && had.resp.action}) — ${resp && resp.action} is not kept`);
      return 'refused';
    }
    waiting.set(key, { resp, at: Date.now() });
    counters.answers_waiting = waiting.size;
    sweepLater(isSettle(resp) ? SETTLE_WAIT_MS : WAIT_MS);
    return 'queued';
  };
  counters._lastWrite = answer;

  const connect = () => {
    if (stopped) return;

    // Bidirectional: call returns a DuplexStream — we read AND write.
    const call = client.htlcInterceptor();
    counters.connected = true;
    currentCall = call;
    offered = new Map(); answered = new Map(); streamSince = Date.now();   // a new stream: LND offers on it each part it holds
    if (waiting.size) {
      console.warn(`[${name}] stream open — ${waiting.size} answer(s) wait for LND's offer of their part`);
      sweepLater(WAIT_MS);
    }
    let connectedLogged = false;

    call.on('metadata', () => {
      if (!connectedLogged) {
        connectedLogged = true;
        backoffMs = 1000;
        counters.connected = true;
        console.log(`[${name}] connected (bidi gRPC stream)`);
      }
    });

    call.on('data', (req) => {
      counters.htlcs_seen += 1;
      noteOpen(req && req.incoming_circuit_key);   // 0.133.0
      const key = ckStr(req && req.incoming_circuit_key);
      if (currentCall === call) {
        const ownB = parseInt(req && req.auto_fail_height, 10) || 0;
        if (ownB > 0) ownBlock.set(key, ownB);
        answered.delete(key); offered.set(key, Date.now());
        const wt = waiting.get(key) || settles.get(key);
        if (wt && pastBlock(key, wt.resp)) {   // the part's own block has come: the answer kept for it is not written, and it goes
          waiting.delete(key); settles.delete(key); counters.answers_waiting = waiting.size; counters.answers_past_block += 1;
          console.error(`[${name}] LND offers part ${key} at its own block ${ownBlock.get(key)} (LND's height ${tipNow()}) — the answer ${wt.resp && wt.resp.action} kept for it is not written${isSettle(wt.resp) ? ' — MANUAL ATTENTION' : ''}`);
          return;
        }
        if (wt) {   // an answer for this part waits, or its SETTLE is kept: it is written, and the handler is not asked
          try {
            writeNow(key, wt.resp); waiting.delete(key); counters.answers_waiting = waiting.size;
            console.warn(`[${name}] LND offers part ${key} — the answer ${wt.resp && wt.resp.action} kept for it is written; the handler is not asked`);
          } catch (e) {
            console.error(`[${name}] the answer kept for part ${key} could not be written: ${e && e.message} — it stays kept`);
          }
          return;
        }
        if (running.has(key)) {   // the handler's call for this part has not ended: it is not called a second time, and its answer is written here when it comes
          console.warn(`[${name}] LND offers part ${key} while the handler's call for it has not ended — the handler is not asked a second time`);
          return;
        }
      }
      running.add(key);

      // v0.4: handler may return a value OR a Promise. Promise.resolve()
      // normalizes both cases. We write the response back on the stream
      // after the (possibly-async) handler completes.
      //
      // If the handler returns null/undefined (D.2 offline-HTLC case where
      // we deliberately hold the HTLC without responding), we do NOT call
      // call.write() — the HTLC stays open until either the handler
      // eventually writes via a deferred path or a watchdog FAILs it.
      let result;
      try {
        result = Promise.resolve(onRequest(req));
      } catch (e) {
        // Synchronous throw from handler — log + RESUME
        counters.errors += 1;
        counters.last_error = e && e.message;
        console.error(`[${name}] onRequest threw sync: ${e && e.message}; RESUME`);
        running.delete(key);
        try {
          answer({ incoming_circuit_key: req.incoming_circuit_key, action: 'RESUME' });
        } catch (we) {
          console.error(`[${name}] sync-fallback write failed: ${we && we.message}`);
        }
        return;
      }

      result
        .then((resp) => {
          // Handler explicitly chose to hold the HTLC (no response now).
          if (resp === null || resp === undefined) return;

          // Validate response shape — RESUME-fallback on anything malformed.
          if (typeof resp !== 'object' || !resp.incoming_circuit_key) {
            counters.errors += 1;
            counters.last_error = 'onRequest returned malformed response';
            console.error(`[${name}] onRequest returned malformed; RESUME`);
            resp = { incoming_circuit_key: req.incoming_circuit_key, action: 'RESUME' };
          }
          try {
            answer(resp);
          } catch (e) {
            counters.errors += 1;
            counters.last_error = `write failed: ${e && e.message}`;
            console.error(`[${name}] write back failed: ${e && e.message}`);
          }
        })
        .catch((e) => {
          counters.errors += 1;
          counters.last_error = e && e.message;
          console.error(`[${name}] onRequest rejected: ${e && e.message}; RESUME`);
          try {
            answer({ incoming_circuit_key: req.incoming_circuit_key, action: 'RESUME' });
          } catch (we) {
            console.error(`[${name}] reject-fallback write failed: ${we && we.message}`);
          }
        })
        .then(() => { running.delete(key); }, () => { running.delete(key); });

    });

    call.on('error', (err) => {
      counters.connected = false;
      if (currentCall === call) currentCall = null;  /* v0.54.1 (f) */
      if (err && err.code === grpc.status.CANCELLED) {
        console.log(`[${name}] gRPC stream cancelled`);
        return;
      }
      counters.errors += 1;
      counters.last_error = err && err.message;
      console.error(`[${name}] gRPC error (code=${err && err.code}): ${err && err.message}`);
      scheduleReconnect();
    });

    call.on('end', () => {
      counters.connected = false;
      if (currentCall === call) currentCall = null;  /* v0.54.1 (f) */
      console.log(`[${name}] gRPC stream ended`);
      scheduleReconnect();
    });
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    if (reconnectTimer) return;
    counters.reconnects += 1;
    console.log(`[${name}] reconnecting in ${backoffMs}ms`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      backoffMs = Math.min(backoffMs * 2, 30_000);
      connect();
    }, backoffMs);
  };

  connect();

  return {
    stop: () => {
      stopped = true;
      try { clearInterval(sweepTimer); } catch (_) { /* ignore */ }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (currentCall) {
        try { currentCall.end(); } catch (_) { /* ignore */ }
        try { currentCall.cancel(); } catch (_) { /* ignore */ }
        currentCall = null;
      }
      counters.connected = false;
      console.log(`[${name}] stopped`);
    },
    getCounters: () => ({ ...counters }),
    isOpen: (key) => openKeys.has(String(key)),   // 0.133.0
    setTip: (n) => { const v = Number(n); if (v > tipSet) tipSet = v; },   // LND's height as the caller last read it; it does not go down
    isOffered: (key) => !!currentCall && offered.has(String(key)) && !pastBlock(String(key)),   // LND has offered the part on the open stream, it has no answer there, and its own block has not come
    openCount: () => openKeys.size,
  };
}

module.exports = {
  // Client factories
  makeLightningClient,
  makeChainNotifierClient,
  makeWalletKitClient,
  makeRouterClient,
  makeLightningOpenChannelClient,
  // Lightning wrappers (v0.1)
  subscribeCustomMessages,
  sendCustomMessage,
  // ChainNotifier wrappers (v0.2)
  subscribeBlockEpoch,
  subscribeConfirmations,
  subscribeSpend,
  // WalletKit wrappers (v0.2)
  publishTransaction,
  openChannelHeld,   // 0.124.0
  // Router wrappers (v0.3)
  subscribeHtlcInterceptor,
  // OpenChannelSync + SendToRouteV2 (v0.4 — LSPS2 Phase D.2)
  openChannelSync,
  sendToRouteV2,
};
