// Chifreman dokiman sansib yo nan baz done a (AES-256-GCM).
// Pyès idantite, selfi, rapò Didit KYC/KYB, dokiman antrepriz, resi depo/retrè:
// si yon moun ta jwenn yon kopi baz la, li wè sèlman tèks chifre.
//
// Kle: DOCS_ENC_KEY (Railway, 32+ karaktè, pa janm chanje l). Si li pa la, nou
// itilize JWT_SECRET. Pou dechifre, nou eseye tout kle posib yo — konsa si w ajoute
// DOCS_ENC_KEY pita, ansyen dokiman yo (chifre ak JWT_SECRET) rete lizib.
import crypto from 'crypto';

export const ENC_PREFIX = 'enc:d1:';
// Non chan ki chifre, kèlkeswa tab la.
export const SENSITIVE_FIELDS = new Set(['docImage', 'selfieImage', 'fileData', 'proofImage', 'diditReport', 'kybReport', 'pdfData']);

const derive = (secret) => crypto.createHash('sha256').update(`blicpay-docs:${secret}`).digest();
const writeKey = () => derive(process.env.DOCS_ENC_KEY || process.env.JWT_SECRET || '');
const readKeys = () => [process.env.DOCS_ENC_KEY, process.env.JWT_SECRET].filter(Boolean).map(derive);

export function sealField(v) {
  if (typeof v !== 'string' || v === '' || v.startsWith(ENC_PREFIX)) return v;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', writeKey(), iv);
  const data = Buffer.concat([c.update(v, 'utf8'), c.final()]);
  return ENC_PREFIX + Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}

export function openField(v) {
  if (typeof v !== 'string' || !v.startsWith(ENC_PREFIX)) return v;
  const buf = Buffer.from(v.slice(ENC_PREFIX.length), 'base64');
  for (const k of readKeys()) {
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', k, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    } catch { /* eseye pwochen kle a */ }
  }
  console.error('[docs] dokiman pa ka dechifre — kle a chanje?');
  return null;
}

const isPlain = (o) => o && typeof o === 'object' && !(o instanceof Date) && !Buffer.isBuffer(o) && o.constructor?.name !== 'Decimal';

// Chifre chan sansib yo nan done yon ekriti (create/update/upsert/createMany, nested tou).
export function sealDeep(o) {
  if (Array.isArray(o)) { o.forEach(sealDeep); return o; }
  if (!isPlain(o)) return o;
  for (const [k, v] of Object.entries(o)) {
    if (SENSITIVE_FIELDS.has(k)) {
      if (typeof v === 'string') o[k] = sealField(v);
      else if (v && typeof v === 'object' && typeof v.set === 'string') v.set = sealField(v.set);
    } else if (v && typeof v === 'object') sealDeep(v);
  }
  return o;
}

// Dechifre chan sansib yo nan rezilta yon lekti (include/nested tou).
export function openDeep(o) {
  if (Array.isArray(o)) { o.forEach(openDeep); return o; }
  if (!isPlain(o)) return o;
  for (const [k, v] of Object.entries(o)) {
    if (SENSITIVE_FIELDS.has(k) && typeof v === 'string') o[k] = openField(v);
    else if (v && typeof v === 'object') openDeep(v);
  }
  return o;
}
