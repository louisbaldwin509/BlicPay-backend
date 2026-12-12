// Kontwòl fwod entèn pou ekip la (ajan biwo):
//  1. Gwo montan (>= STAFF_DUAL_APPROVAL_HTG, default 25 000 HTG): yon ajan pa ka
//     kredite pou kont li — li fè 1ye validasyon, epi yon ADMIN dwe fini l.
//  2. Plafon pa ajan: total sa yon ajan kredite (depo konfime + retrè refize/remèt)
//     sou 24 è pa ka depase AGENT_DAILY_CREDIT_HTG (default 200 000 HTG).
// Admin yo (pwopriyetè) se dènye nivo — kontwòl sa yo pa aplike sou yo.
import { prisma } from './db.js';
import { notifyAdmins } from './notify.js';

export const DUAL_THRESHOLD = () => Number(process.env.STAFF_DUAL_APPROVAL_HTG || 25000);
export const AGENT_DAILY_CAP = () => Number(process.env.AGENT_DAILY_CREDIT_HTG || 200000);

const fmt = (n) => Number(n || 0).toLocaleString('fr-FR');

// Retounen null si ajan an ka kontinye, sinon { status, body } pou reponn.
export async function staffCreditGate(req, { delegate, row, label }) {
  if (req.user.role === 'admin') return null;

  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const [dep, wd] = await Promise.all([
    prisma.deposit.aggregate({ where: { confirmedBy: req.user.id, status: 'confirmed', confirmedAt: { gte: since } }, _sum: { amount: true } }),
    prisma.withdrawal.aggregate({ where: { confirmedBy: req.user.id, status: 'rejected', confirmedAt: { gte: since } }, _sum: { amount: true } }),
  ]);
  const used = (dep._sum.amount || 0) + (wd._sum.amount || 0);
  const cap = AGENT_DAILY_CAP();
  if (cap > 0 && used + row.amount > cap) {
    notifyAdmins({ title: 'Plafon ajan atenn', body: `Yon ajan eseye depase plafon ${fmt(cap)} HTG/24 è (${label} ${fmt(row.amount)} HTG). Se yon admin ki dwe trete l.`, type: 'security' }).catch(() => {});
    return { status: 403, body: { error: `Ou rive nan plafon ${fmt(cap)} HTG pou 24 è. Se yon admin ki dwe trete operasyon sa a.`, code: 'AGENT_DAILY_CAP' } };
  }

  if (row.amount >= DUAL_THRESHOLD()) {
    if (row.firstApprovedBy) {
      return { status: 409, body: { error: 'Operasyon sa a deja gen 1ye validasyon — se yon admin ki dwe fini l.', code: 'NEEDS_ADMIN' } };
    }
    const r = await delegate.updateMany({ where: { id: row.id, status: 'pending', firstApprovedBy: null }, data: { firstApprovedBy: req.user.id, firstApprovedAt: new Date() } });
    if (r.count === 0) return { status: 409, body: { error: 'Operasyon sa a deja trete.' } };
    notifyAdmins({ title: '2yèm validasyon obligatwa', body: `${label} ${fmt(row.amount)} HTG — yon ajan valide l. Ale nan panèl admin nan pou fini l.`, type: 'security' }).catch(() => {});
    return { status: 202, body: { ok: true, needsSecondApproval: true, message: `Montan an depase ${fmt(DUAL_THRESHOLD())} HTG — 1ye validasyon anrejistre. Yon admin dwe fini l.` } };
  }
  return null;
}
