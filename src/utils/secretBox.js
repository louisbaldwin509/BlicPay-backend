// Chifre kòd kat kado yo nan baz done a (AES-256-GCM).
// Kle a: GIFTCARD_ENC_KEY (Railway). Si li pa la, nou itilize JWT_SECRET.
// ATANSYON: si kle a chanje, kòd ki te chifre ak ansyen kle a p ap ka li ankò.
import crypto from 'crypto';

const PREFIX = 'enc:v1:';
const key = () => crypto.createHash('sha256').update(`giftcard:${process.env.GIFTCARD_ENC_KEY || process.env.JWT_SECRET || ''}`).digest();

export function seal(plain) {
  if (plain == null || plain === '') return plain ?? null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}

export function open(stored) {
  if (!stored || !String(stored).startsWith(PREFIX)) return stored ?? null; // ansyen liy (pa chifre)
  try {
    const buf = Buffer.from(String(stored).slice(PREFIX.length), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
  } catch {
    console.error('[giftcard] kòd la pa ka dechifre (kle a chanje?)');
    return null;
  }
}
