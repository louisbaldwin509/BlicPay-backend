// Anti doub-voye (Idempotency-Key). Aplike otomatikman nan requireAuth sou tout
// POST ki gen header "Idempotency-Key". San header → pa chanje anyen.
//  - Premye fwa: nou make kle a "ap trete", epi nou kite operasyon an kouri.
//  - Si menm kle a rive ankò pandan l ap trete → 409 (pa refè l).
//  - Si l te reyisi → nou remèt menm repons lan (header Idempotent-Replay: true).
//  - Si l te echwe (4xx/5xx) → nou efase kle a pou kliyan an ka eseye ankò.
import { prisma } from './db.js';

const TTL_MS = 15 * 60 * 1000;
// Repons ki ka gen done sansib (kòd kat kado…) pa estoke — se yon konfimasyon sèlman.
const NO_BODY = /^\/services/;
let lastCleanup = 0;

export async function applyIdempotency(req, res, next) {
  if (req._idem || req.method !== 'POST' || !req.user) return next();
  req._idem = true;
  const key = String(req.headers['idempotency-key'] || '').trim();
  if (!key) return next();
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(key)) return res.status(400).json({ error: 'Idempotency-Key pa valab.' });

  const userId = req.user.id;
  const route = (req.baseUrl || '') + (req.path || '');

  if (Date.now() - lastCleanup > 60 * 1000) {
    lastCleanup = Date.now();
    prisma.idempotencyKey.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - TTL_MS) } } }).catch(() => {});
  }

  let row;
  try {
    row = await prisma.idempotencyKey.create({ data: { userId, key, route } });
  } catch (e) {
    if (e.code !== 'P2002') return next(e);
    const prev = await prisma.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });
    if (!prev) return res.status(409).json({ error: 'Eseye ankò.', code: 'RETRY' });
    if (prev.route !== route) return res.status(422).json({ error: 'Idempotency-Key deja itilize pou yon lòt operasyon.' });
    if (prev.statusCode == null) {
      return res.status(409).json({ error: 'Operasyon sa a deja ap trete — tann yon ti moman.', code: 'IN_PROGRESS' });
    }
    res.set('Idempotent-Replay', 'true');
    return res.status(prev.statusCode).json(prev.body ?? { ok: true, replay: true });
  }

  let settled = false;
  const release = () => { if (!settled) { settled = true; prisma.idempotencyKey.delete({ where: { id: row.id } }).catch(() => {}); } };
  const origJson = res.json.bind(res);
  res.json = (body) => {
    if (!settled) {
      settled = true;
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const stored = NO_BODY.test(route) ? { ok: true, replay: true } : body;
        prisma.idempotencyKey.update({ where: { id: row.id }, data: { statusCode: res.statusCode, body: stored ?? { ok: true } } }).catch(() => {});
      } else {
        prisma.idempotencyKey.delete({ where: { id: row.id } }).catch(() => {});
      }
    }
    return origJson(body);
  };
  // Si kliyan an fèmen koneksyon an AVAN repons lan, nou kite kle a "ap trete" — operasyon an ap fini e res.json ap estoke l.
  res.on('close', () => { if (res.writableFinished) release(); });
  next();
}
