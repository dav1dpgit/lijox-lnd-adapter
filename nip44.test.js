// 0.155.0 — nip44.js against the OFFICIAL NIP-44 test vectors (nip44.vectors.json, the file the engine's nwc.rs
// passes), and ChaCha20 against RFC 8439's own two vectors. Every vector is run; none is skipped.
//   node nip44.test.js
'use strict';
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const N = require(path.join(__dirname, 'nip44.js'));
const S = require(path.join(__dirname, 'schnorr.js'));

let pass = 0, fail = 0;
const t = (n, ok, extra) => { (ok ? pass++ : fail++); if (!ok) console.log('FAIL ' + n + (extra ? ' — ' + extra : '')); };
const h = (s) => Buffer.from(s, 'hex');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const throws = (fn) => { try { fn(); return false; } catch (_) { return true; } };

const raw = fs.readFileSync(path.join(__dirname, 'nip44.vectors.json'));
t('the vectors file is the official one', sha(raw) === '269ed0f69e4c192512cc779e78c555090cebc7c785b609e338a62afc3ce25040');
const V = JSON.parse(raw.toString('utf8')).v2;

// RFC 8439 §2.3.2 (the block) and §2.4.2 (the cipher)
const key = h('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
t('RFC 8439 block', N.chacha20Block(key, h('000000090000004a00000000'), 1).toString('hex') === '10f1e7e4d13b5915500fdd1fa32071c4c7d1f4c733c068030422aa9ac3d46c4ed2826446079faa0914c2d705d98b02a2b5129cd1de164eb9cbd083e8a2503c4e');
const sun = Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.", 'utf8');
const sunCt = N.chacha20(key, h('000000000000004a00000000'), sun, 1);
t('RFC 8439 cipher', sunCt.toString('hex').startsWith('6e2e359a2568f98041ba0728dd0d6981e97e7aec1d4360c20a27afccfd9fae0bf91b65c5524733ab8f593dabcd62b3571639d624e65152ab8f530c359f0861d8'));
t('RFC 8439 cipher and back', N.chacha20(key, h('000000000000004a00000000'), sunCt, 1).equals(sun));

let n = 0;
for (const c of V.valid.get_conversation_key) { n++; t('conversation key ' + n, N.conversationKey(h(c.sec1), c.pub2).toString('hex') === c.conversation_key); }
t('35 conversation keys were run', n === 35);

const mk = V.valid.get_message_keys; n = 0;
for (const k of mk.keys) {
  n++; const got = N.messageKeys(h(mk.conversation_key), h(k.nonce));
  t('message keys ' + n, got.chachaKey.toString('hex') === k.chacha_key && got.chachaNonce.toString('hex') === k.chacha_nonce && got.hmacKey.toString('hex') === k.hmac_key);
}
t('the message keys were run', n === mk.keys.length && n > 0);

n = 0;
for (const [len, want] of V.valid.calc_padded_len) { n++; t('padded length of ' + len, N.calcPaddedLen(len) === want); }
t('24 padded lengths were run', n === 24);

n = 0;
for (const c of V.valid.encrypt_decrypt) {
  n++;
  const pub2 = S.pubkey(h(c.sec2)).toString('hex');
  const conv = N.conversationKey(h(c.sec1), pub2);
  t('encrypt_decrypt ' + n + ': the conversation key', conv.toString('hex') === c.conversation_key);
  t('encrypt_decrypt ' + n + ': encrypt', N.encrypt(conv, c.plaintext, h(c.nonce)) === c.payload);
  t('encrypt_decrypt ' + n + ': decrypt', N.decrypt(conv, c.payload) === c.plaintext);
  // the other side reads it with its own key
  const pub1 = S.pubkey(h(c.sec1)).toString('hex');
  t('encrypt_decrypt ' + n + ': the other side', N.decrypt(N.conversationKey(h(c.sec2), pub1), c.payload) === c.plaintext);
}
t('10 messages were run', n === 10);

n = 0;
for (const c of V.valid.encrypt_decrypt_long_msg) {
  n++;
  const plain = c.pattern.repeat(c.repeat);
  t('long message ' + n + ': the text', sha(Buffer.from(plain, 'utf8')) === c.plaintext_sha256);
  const payload = N.encrypt(h(c.conversation_key), plain, h(c.nonce));
  t('long message ' + n + ': the payload', sha(Buffer.from(payload, 'utf8')) === c.payload_sha256);
  t('long message ' + n + ': and back', N.decrypt(h(c.conversation_key), payload) === plain);
}
t('3 long messages were run', n === 3);

n = 0;
for (const len of V.invalid.encrypt_msg_lengths) { n++; t('a text of ' + len + ' bytes is refused', throws(() => N.encrypt(crypto.randomBytes(32), 'x'.repeat(len), crypto.randomBytes(32)))); }
t('4 refused lengths were run', n === 4);
n = 0;
for (const c of V.invalid.get_conversation_key) { n++; t('bad key ' + n + ' is refused (' + c.note + ')', throws(() => N.conversationKey(h(c.sec1), c.pub2))); }
t('8 bad keys were run', n === 8);
n = 0;
for (const c of V.invalid.decrypt) { n++; t('bad payload ' + n + ' is refused (' + c.note + ')', throws(() => N.decrypt(h(c.conversation_key), c.payload))); }
t('12 bad payloads were run', n === 12);

// a fresh message of this file's own: a random nonce each time, read by the other side, one changed byte refused
{
  const a = crypto.randomBytes(32), b = crypto.randomBytes(32);
  const pa = S.pubkey(a).toString('hex'), pb = S.pubkey(b).toString('hex');
  const text = JSON.stringify({ hello: 'a message of this test', n: 1 });
  const p1 = N.encrypt(N.conversationKey(a, pb), text), p2 = N.encrypt(N.conversationKey(a, pb), text);
  t('two encryptions of one text differ', p1 !== p2);
  t('the other side reads it', N.decrypt(N.conversationKey(b, pa), p1) === text);
  const raw1 = Buffer.from(p1, 'base64'); raw1[40] ^= 1;
  t('one changed byte is refused', throws(() => N.decrypt(N.conversationKey(b, pa), raw1.toString('base64'))));
  t('a stranger cannot read it', throws(() => N.decrypt(N.conversationKey(crypto.randomBytes(32), pa), p1)));
}

console.log((fail ? 'nip44: FAIL' : 'nip44: PASS') + ' · ' + pass + ' checks' + (fail ? ', ' + fail + ' failed' : ''));
process.exit(fail ? 1 : 0);
