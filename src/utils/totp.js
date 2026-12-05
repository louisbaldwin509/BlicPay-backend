import crypto from 'crypto';

// Kòd 6 chif ki chanje chak 30 segonn (Google Authenticator, Microsoft
// Authenticator, Authy…) — estanda RFC 6238. San depandans deyò.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function newTotpSecret() {
  const bytes = crypto.randomBytes(20);
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}

function base32Decode(s) {
  const clean = String(s).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const c of clean) bits += B32.indexOf(c).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function hotp(key, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

export function totpNow(secret, at = Date.now()) {
  return hotp(base32Decode(secret), Math.floor(at / 30000));
}

// Aksepte kòd la pou 30 s anvan/apre (lè telefòn nan pa egzakteman alè).
// Retounen nimewo peryòd la si li bon (pou anpeche menm kòd la sèvi 2 fwa), sinon null.
export function verifyTotp(secret, code, at = Date.now()) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c) || !secret) return null;
  const key = base32Decode(secret);
  const step = Math.floor(at / 30000);
  for (const d of [0, -1, 1]) {
    const a = Buffer.from(hotp(key, step + d));
    if (crypto.timingSafeEqual(a, Buffer.from(c))) return step + d;
  }
  return null;
}

export function otpauthUrl(secret, account, issuer = 'BLICPay') {
  return `otpauth://totp/${encodeURIComponent(`${issuer}:${account}`)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
