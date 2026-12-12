// Bouton "tout jele" (kill switch). Lè l aktive, tout operasyon ki fè lajan
// bouje bloke (503) — sof pou admin (pou yo ka korije), ak konfimasyon MonCash
// (kliyan an deja peye). Lekti yo (balans, istorik) kontinye mache.
import { prisma } from './db.js';

let cache = { at: 0, v: { frozen: false } };
export async function getFreeze({ fresh = false } = {}) {
  if (!fresh && Date.now() - cache.at < 10_000) return cache.v;
  const row = await prisma.opsFreeze.findUnique({ where: { id: 'main' } }).catch(() => null);
  cache = { at: Date.now(), v: { frozen: !!row?.frozen, reason: row?.reason || null, since: row?.since || null, by: row?.by || null } };
  return cache.v;
}
export function resetFreezeCache() { cache.at = 0; }

// Wout ki deplase lajan (POST sèlman).
const MONEY = [
  /^\/transfers\/?$/, /^\/withdrawals\/?$/, /^\/deposits\/?$/, /^\/deposits\/moncash\/start$/, /^\/deposits\/natcash\/?$/,
  /^\/payments\/[^/]+\/pay$/, /^\/services\/(airtime|giftcards)\/?$/, /^\/business\/me\/kyb\/pay$/,
  /^\/admin\/deposits\/[^/]+\/confirm$/, /^\/admin\/withdrawals\/[^/]+\/(confirm|reject)$/, /^\/admin\/users\/[^/]+\/adjust-balance$/,
];
export const isMoneyRoute = (method, path) => method === 'POST' && MONEY.some((re) => re.test(path));

export async function freezeMiddleware(req, res, next) {
  if (!isMoneyRoute(req.method, req.path)) return next();
  const f = await getFreeze();
  if (!f.frozen) return next();
  // Admin (pwopriyetè) ka toujou aji sou wout /admin pou korije sitiyasyon an.
  if (req.path.startsWith('/admin/')) {
    const { isAdminRequest } = await import('./opsFreezeAuth.js');
    if (await isAdminRequest(req)) return next();
  }
  return res.status(503).json({ error: 'Operasyon yo sispann pou yon ti tan pou rezon sekirite. Lajan ou an sekirite — eseye ankò pita.', code: 'OPERATIONS_FROZEN' });
}
