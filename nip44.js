// nip44.js — 0.155.0 (S78 Thu 2026-12-17, the operator's words: "Why not both?" on NIP-04 and NIP-44, and "Go. Build
// and get it done here."; the wallet repo's docs/design/nwc/nwc-instant-ok-r6.md, A4). NIP-44 VERSION 2 — encrypt and
// decrypt, for the one place this provider reads or writes NIP-44: a NWC request of a connection whose wallet sent
// this provider that connection's key (nwc-instant.js), and the message that carries those keys.
//
// The engine's nwc.rs is the reference; both pass the official test vectors (nip44.vectors.json, sha256 269ed0f6…5040;
// nip44.test.js runs every one of them). ChaCha20 is written out here (RFC 8439) so that the bytes do not depend on
// what the box's OpenSSL offers; SHA-256 and HMAC are Node's own. No network, no file, no log line in this file.
// LOCKED like schnorr.js: not changed without the operator's word.
'use strict';
const crypto = require('crypto');
const secp = require('secp256k1');

const hmac = (key, ...parts) => { const h = crypto.createHmac('sha256', key); for (const p of parts) h.update(p); return h.digest(); };
const isHex = (s, n) => typeof s === 'string' && s.length === n && /^[0-9a-f]+$/.test(s);

// ── ChaCha20 (RFC 8439): a 32-byte key, a 12-byte nonce, a 32-bit block counter ──
const rotl = (v, n) => ((v << n) | (v >>> (32 - n))) >>> 0;
function qr(x, a, b, c, d) {
  x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 16);
  x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 12);
  x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 8);
  x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 7);
}
function chacha20Block(key, nonce, counter) {
  const s = new Uint32Array(16);
  s[0] = 0x61707865; s[1] = 0x3320646e; s[2] = 0x79622d32; s[3] = 0x6b206574;
  for (let i = 0; i < 8; i++) s[4 + i] = key.readUInt32LE(i * 4);
  s[12] = counter >>> 0;
  for (let i = 0; i < 3; i++) s[13 + i] = nonce.readUInt32LE(i * 4);
  const x = Uint32Array.from(s);
  for (let i = 0; i < 10; i++) {
    qr(x, 0, 4, 8, 12); qr(x, 1, 5, 9, 13); qr(x, 2, 6, 10, 14); qr(x, 3, 7, 11, 15);
    qr(x, 0, 5, 10, 15); qr(x, 1, 6, 11, 12); qr(x, 2, 7, 8, 13); qr(x, 3, 4, 9, 14);
  }
  const out = Buffer.alloc(64);
  for (let i = 0; i < 16; i++) out.writeUInt32LE((x[i] + s[i]) >>> 0, i * 4);
  return out;
}
function chacha20(key, nonce, data, counter) {
  if (!Buffer.isBuffer(key) || key.length !== 32 || !Buffer.isBuffer(nonce) || nonce.length !== 12) throw new Error('chacha20: a 32-byte key and a 12-byte nonce');
  const out = Buffer.alloc(data.length);
  for (let off = 0, c = counter || 0; off < data.length; off += 64, c++) {
    const ks = chacha20Block(key, nonce, c);
    const n = Math.min(64, data.length - off);
    for (let i = 0; i < n; i++) out[off + i] = data[off + i] ^ ks[i];
    ks.fill(0);
  }
  return out;
}

// ── keys ──
/// The ECDH x-coordinate between a 32-byte secret key (a Buffer) and an x-only public key (64 hex; the even-y point).
function sharedX(sk, xonlyHex) {
  if (!Buffer.isBuffer(sk) || sk.length !== 32 || !secp.privateKeyVerify(sk)) throw new Error('nip44: the secret key is not a key');
  if (!isHex(xonlyHex, 64)) throw new Error('nip44: the public key is 32-byte hex');
  const pub = Buffer.concat([Buffer.from([2]), Buffer.from(xonlyHex, 'hex')]);
  if (!secp.publicKeyVerify(pub)) throw new Error('nip44: the public key is not a point');
  return Buffer.from(secp.ecdh(pub, sk, { hashfn: (x) => x }, Buffer.alloc(32)));
}
/// NIP-44's conversation key: HKDF-extract (salt "nip44-v2") over the ECDH x-coordinate.
function conversationKey(sk, xonlyHex) {
  const x = sharedX(sk, xonlyHex);
  const k = hmac(Buffer.from('nip44-v2', 'utf8'), x);
  x.fill(0);
  return k;
}
/// HKDF-expand (SHA-256) of the conversation key with the message's nonce, 76 bytes: the cipher's key, the cipher's
/// nonce, the key of the check value.
function messageKeys(conv, nonce) {
  if (!Buffer.isBuffer(conv) || conv.length !== 32) throw new Error('nip44: the conversation key is 32 bytes');
  if (!Buffer.isBuffer(nonce) || nonce.length !== 32) throw new Error('nip44: the nonce is 32 bytes');
  const t1 = hmac(conv, nonce, Buffer.from([1]));
  const t2 = hmac(conv, t1, nonce, Buffer.from([2]));
  const t3 = hmac(conv, t2, nonce, Buffer.from([3]));
  const okm = Buffer.concat([t1, t2, t3]);
  return { chachaKey: okm.subarray(0, 32), chachaNonce: okm.subarray(32, 44), hmacKey: okm.subarray(44, 76) };
}

// ── padding ──
function calcPaddedLen(len) {
  if (!Number.isInteger(len) || len < 1) throw new Error('nip44: a length of 1 or more');
  if (len <= 32) return 32;
  const nextPower = 2 ** (Math.floor(Math.log2(len - 1)) + 1);
  const chunk = nextPower <= 256 ? 32 : nextPower / 8;
  return chunk * (Math.floor((len - 1) / chunk) + 1);
}
function pad(text) {
  const plain = Buffer.from(String(text), 'utf8');
  if (plain.length < 1 || plain.length > 65535) throw new Error('nip44: the text is 1 to 65535 bytes');
  const out = Buffer.alloc(2 + calcPaddedLen(plain.length));
  out.writeUInt16BE(plain.length, 0);
  plain.copy(out, 2);
  return out;
}
function unpad(padded) {
  if (padded.length < 2) throw new Error('nip44: bad padding');
  const len = padded.readUInt16BE(0);
  const plain = padded.subarray(2, 2 + len);
  if (len === 0 || plain.length !== len || padded.length !== 2 + calcPaddedLen(len)) throw new Error('nip44: bad padding');
  return plain.toString('utf8');
}

// ── the message ──
/// base64( 0x02 ‖ nonce(32) ‖ ciphertext ‖ check(32) ). `nonce` is given by the tests only.
function encrypt(conv, text, nonce) {
  const n = nonce || crypto.randomBytes(32);
  const k = messageKeys(conv, n);
  const padded = pad(text);
  const ct = chacha20(k.chachaKey, k.chachaNonce, padded, 0);
  const mac = hmac(k.hmacKey, n, ct);
  padded.fill(0);
  return Buffer.concat([Buffer.from([2]), n, ct, mac]).toString('base64');
}
function decrypt(conv, payload) {
  const p = String(payload == null ? '' : payload);
  if (!p.length || p[0] === '#') throw new Error('nip44: unknown version');
  if (p.length < 132 || p.length > 87472) throw new Error('nip44: bad payload size');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(p)) throw new Error('nip44: not base64');
  const data = Buffer.from(p, 'base64');
  if (data.toString('base64') !== p) throw new Error('nip44: not base64');
  if (data.length < 99 || data.length > 65603) throw new Error('nip44: bad data size');
  if (data[0] !== 2) throw new Error('nip44: unknown version');
  const nonce = data.subarray(1, 33), ct = data.subarray(33, data.length - 32), mac = data.subarray(data.length - 32);
  const k = messageKeys(conv, nonce);
  const want = hmac(k.hmacKey, nonce, ct);
  if (!crypto.timingSafeEqual(want, mac)) throw new Error('nip44: the check value does not match');
  const padded = chacha20(k.chachaKey, k.chachaNonce, ct, 0);
  const text = unpad(padded);
  padded.fill(0);
  return text;
}

module.exports = { encrypt, decrypt, conversationKey, sharedX, messageKeys, calcPaddedLen, chacha20, chacha20Block };
