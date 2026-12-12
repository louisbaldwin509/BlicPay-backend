import jwt from 'jsonwebtoken';
import { prisma } from './db.js';
// Verifye si demann lan soti nan yon ADMIN (pa ajan) — pou bouton "tout jele" a.
export async function isAdminRequest(req) {
  try {
    const h = req.headers.authorization || '';
    const p = jwt.verify(h.startsWith('Bearer ') ? h.slice(7) : '', process.env.JWT_SECRET, { algorithms: ['HS256'] });
    const u = await prisma.user.findUnique({ where: { id: p.sub }, select: { role: true, tokenVersion: true, blocked: true } });
    return !!u && u.role === 'admin' && !u.blocked && (p.tv ?? 0) === (u.tokenVersion ?? 0);
  } catch { return false; }
}
