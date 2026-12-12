import jwt from 'jsonwebtoken';
import { applyIdempotency } from '../utils/idempotency.js';
import { prisma } from '../utils/db.js';
import { hasAppAccess, PRIVATE_BETA_MESSAGE } from '../utils/access.js';
// Verifies the Authorization: Bearer <token> header and attaches
// { id, role } to req.user. Rejects the request with 401 if missing
// or invalid — every protected route depends on this running first.
//
// Li verifye tou nan baz done a ke kont lan pa bloke ni efase — konsa yon
// sesyon ki te deja louvri sou yon lòt telefòn sispann mache touswit.
export async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Ou dwe konekte pou fè sa a.' });
  }
  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (payload.kind === 'merchant') throw new Error('wrong token kind');
  } catch {
    return res.status(401).json({ error: 'Sesyon an ekspire — konekte ankò.' });
  }
  let account;
  try {
    account = await prisma.user.findUnique({ where: { id: payload.sub }, select: { blocked: true, deletedAt: true, role: true, betaAccess: true, tokenVersion: true } });
    if (!account || account.deletedAt) {
      return res.status(401).json({ error: 'Sesyon an ekspire — konekte ankò.' });
    }
    // Sesyon an te fèmen (nouvo modpas/PIN oswa "dekonekte tout aparèy").
    if ((payload.tv ?? 0) !== (account.tokenVersion ?? 0)) {
      return res.status(401).json({ error: 'Sesyon an fèmen pou sekirite — konekte ankò.', code: 'SESSION_REVOKED' });
    }
    if (account.blocked) {
      return res.status(401).json({ error: 'Kont sa a bloke. Kontakte sipò BLICPay.' });
    }
    if (!hasAppAccess(account)) {
      return res.status(401).json({ error: PRIVATE_BETA_MESSAGE, code: 'PRIVATE_BETA' });
    }
  } catch (err) {
    return next(err);
  }
  req.user = { id: payload.sub, role: account.role };
  // Anti doub-voye pou operasyon lajan (si aplikasyon an voye Idempotency-Key).
  return applyIdempotency(req, res, next);
}
// Chain after requireAuth on any admin-only route (SIPÈ admin sèlman —
// jesyon Sòl, KYC, itilizatè, finans, kreye ajan pou biwo yo, elatriye).
export function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Aksè refize — sa se pou admin sèlman.' });
  }
  next();
}
// Chain after requireAuth on routes ki ka itilize PA "admin" OSWA "agent"
// (yon ajan yon biwo espesifik) — sèlman aksyon operasyonèl debaz tankou
// konfime/rejte depo ak retrè. Tout lòt aksyon (jesyon Sòl, KYC, itilizatè,
// finans) rete requireAdmin sèlman.
export function requireAdminOrAgent(req, res, next) {
  if (req.user?.role !== 'admin' && req.user?.role !== 'agent') {
    return res.status(403).json({ error: 'Aksè refize — sa se pou admin oswa ajan sèlman.' });
  }
  next();
}
// Chain after requireAuth on any client action that should only be
// available once KYC is approved (retrè, transfè, prè, demand Sòl).
// Depo rete louvri pou tout moun — se poutèt sa `verified` pa nan JWT la
// e nou al chèche l nan baz done a chak fwa (li ka chanje apre yon
// apwobasyon KYC san kliyan an pa rekonekte).
export async function requireVerified(req, res, next) {
  const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { verified: true } });
  if (!user?.verified) {
    return res.status(403).json({ error: 'Ou dwe verifye kont ou (KYC) anvan ou ka fè sa a.' });
  }
  next();
}
// For the merchant dashboard (Bearer JWT from POST /merchant/auth/login).
export function requireMerchantAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Ou dwe konekte pou fè sa a.' });
  }
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (payload.kind !== 'merchant') throw new Error('wrong token kind');
    req.merchantId = payload.sub;
    next();
  } catch {
    return res.status(401).json({ error: 'Sesyon an ekspire — konekte ankò.' });
  }
}
// For server-to-server calls from the merchant's own backend
// (Authorization: Bearer sk_live_...). This is what a merchant uses to
// create a payment request — never expose the secret key in browser code.
export function requireMerchantSecretKey(req, res, next) {
  const header = req.headers.authorization || '';
  const secretKey = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!secretKey || !secretKey.startsWith('sk_')) {
    return res.status(401).json({ error: 'Kle sekrè a manke oswa li pa valab.' });
  }
  req.providedSecretKey = secretKey;
  next();
}
