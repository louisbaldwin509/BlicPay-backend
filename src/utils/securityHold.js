// Peryòd prekosyon apre yon chanjman sansib sou kont lan.
//
// Kisa ki deklanche l (24 è): koneksyon sou yon NOUVO aparèy (si kliyan an te
// deja gen lòt aparèy), nouvo modpas, nouvo PIN, nouvo imèl, reyinisyalizasyon
// kòd 2 etap. Pandan peryòd la, total lajan k ap SOTI (transfè, retrè, achte
// sèvis, peye machann) pa ka depase SECURITY_HOLD_LIMIT_HTG (default 10 000 HTG).
// Kliyan an resevwa yon notifikasyon + imèl chak fwa — si se pa li, li kontakte
// sipò epi li chanje modpas li.
//
// Nouvo benefisyè: premye 24 è apre premye transfè bay yon moun, total la pa ka
// depase NEW_PAYEE_LIMIT_HTG (default 25 000 HTG).
import { prisma } from './db.js';
import { notifyUser } from './notify.js';
import { sendEmail, renderEmail, emailEnabled } from './email.js';

const HOLD_MS = 24 * 3600 * 1000;
export const HOLD_LIMIT = () => Number(process.env.SECURITY_HOLD_LIMIT_HTG || 10000);
export const NEW_PAYEE_LIMIT = () => Number(process.env.NEW_PAYEE_LIMIT_HTG || 25000);
const fmt = (n) => Number(n || 0).toLocaleString('fr-FR');

const REASONS = {
  new_device: { ht: 'Koneksyon sou yon nouvo aparèy', fr: 'Connexion depuis un nouvel appareil', en: 'Sign-in from a new device' },
  password: { ht: 'Modpas la chanje', fr: 'Mot de passe modifié', en: 'Password changed' },
  pin: { ht: 'Kòd PIN lan chanje', fr: 'Code PIN modifié', en: 'PIN changed' },
  email: { ht: 'Imèl la chanje', fr: 'Adresse e-mail modifiée', en: 'Email address changed' },
  totp: { ht: 'Kòd 2 etap reyinisyalize', fr: 'Validation en 2 étapes réinitialisée', en: '2-step verification reset' },
};

export async function startSecurityHold(userId, reason, lang = 'fr') {
  try {
    const now = new Date();
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, email: true, fullName: true, securityHoldUntil: true, securityHoldSince: true } });
    if (!u || u.role !== 'member') return;
    const active = u.securityHoldUntil && u.securityHoldUntil > now;
    await prisma.user.update({
      where: { id: userId },
      data: {
        securityHoldSince: active ? u.securityHoldSince : now,
        securityHoldUntil: new Date(now.getTime() + HOLD_MS),
        securityHoldReason: reason,
      },
    });
    const label = REASONS[reason]?.ht || reason;
    await notifyUser(userId, {
      title: 'Alèt sekirite',
      body: `${label}. Pou pwoteje w, lajan k ap soti limite a ${fmt(HOLD_LIMIT())} HTG pandan 24 è. Si se pa ou, kontakte sipò BLICPay touswit.`,
      type: 'general',
    }).catch(() => {});
    if (u.email && emailEnabled()) {
      const L = ['fr', 'en'].includes(lang) ? lang : 'fr';
      const T = {
        fr: { badge: 'Sécurité', title: 'Activité importante sur votre compte', intro: `${REASONS[reason]?.fr || reason}. Par précaution, les sorties d’argent sont limitées à ${fmt(HOLD_LIMIT())} HTG pendant 24 h.`, note: 'Si ce n’est pas vous, changez votre mot de passe et contactez le support BLICPay immédiatement.' },
        en: { badge: 'Security', title: 'Important activity on your account', intro: `${REASONS[reason]?.en || reason}. As a precaution, outgoing money is limited to ${fmt(HOLD_LIMIT())} HTG for 24 hours.`, note: 'If this wasn’t you, change your password and contact BLICPay support right away.' },
      }[L];
      await sendEmail({ to: u.email, subject: `BLICPay — ${T.title}`, html: renderEmail({ lang: L, tone: 'amber', badge: T.badge, title: T.title, hello: u.fullName, intro: T.intro, rows: [[L === 'fr' ? 'Date' : 'Date', now.toLocaleString(L === 'fr' ? 'fr-FR' : 'en-US', { timeZone: 'America/Port-au-Prince' })]], note: T.note }), text: `${T.title}\n${T.intro}\n${T.note}` }).catch(() => {});
    }
  } catch (err) {
    console.error('security hold', err.message);
  }
}

// Total lajan ki soti depi `since`.
async function outgoingSince(db, userId, since) {
  const [t, w, s, p] = await Promise.all([
    db.transfer.aggregate({ where: { fromUserId: userId, createdAt: { gte: since } }, _sum: { amount: true } }),
    db.withdrawal.aggregate({ where: { userId, createdAt: { gte: since }, status: { not: 'rejected' } }, _sum: { amount: true } }),
    db.serviceOrder.aggregate({ where: { userId, createdAt: { gte: since }, status: { not: 'refunded' } }, _sum: { totalHtg: true } }),
    db.paymentRequest.aggregate({ where: { payerUserId: userId, paidAt: { gte: since } }, _sum: { amount: true } }),
  ]);
  return (t._sum.amount || 0) + (w._sum.amount || 0) + (s._sum.totalHtg || 0) + (p._sum.amount || 0);
}

// Retounen null si operasyon an ka fèt, sinon { status, body }.
// Rele l ANNDAN tranzaksyon an, APRE debi balans lan (db = tx): liy kliyan an
// bloke, kidonk 2 operasyon an menm tan pa ka toude pase limit la.
export async function checkOutgoing(userId, amount, { toUserId, db = prisma } = {}) {
  const u = await db.user.findUnique({ where: { id: userId }, select: { role: true, securityHoldSince: true, securityHoldUntil: true } });
  if (!u || u.role !== 'member') return null;
  const now = new Date();

  if (u.securityHoldUntil && u.securityHoldUntil > now) {
    const used = await outgoingSince(db, userId, u.securityHoldSince || new Date(now.getTime() - HOLD_MS));
    const limit = HOLD_LIMIT();
    if (used + amount > limit) {
      const left = Math.max(0, limit - used);
      const until = u.securityHoldUntil.toLocaleString('fr-FR', { timeZone: 'America/Port-au-Prince', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      return { status: 403, body: { error: `Pou sekirite w, apre yon chanjman sou kont ou, ou ka voye/retire maksimòm ${fmt(left)} HTG jiska ${until}.`, code: 'SECURITY_HOLD', left, until: u.securityHoldUntil } };
    }
  }

  if (toUserId) {
    const dayAgo = new Date(now.getTime() - HOLD_MS);
    const known = await db.transfer.findFirst({ where: { fromUserId: userId, toUserId, createdAt: { lt: dayAgo } }, select: { id: true } });
    if (!known) {
      const agg = await db.transfer.aggregate({ where: { fromUserId: userId, toUserId, createdAt: { gte: dayAgo } }, _sum: { amount: true } });
      const sent = agg._sum.amount || 0;
      const limit = NEW_PAYEE_LIMIT();
      if (sent + amount > limit) {
        return { status: 403, body: { error: `Nouvo benefisyè: ou ka voye maksimòm ${fmt(Math.max(0, limit - sent))} HTG ba li pandan premye 24 è yo.`, code: 'NEW_PAYEE_LIMIT', left: Math.max(0, limit - sent) } };
      }
    }
  }
  return null;
}

export class OutgoingBlocked extends Error {
  constructor(r) { super(r.body.error); this.code = 'OUTGOING_BLOCKED'; this.http = r.status; this.payload = r.body; }
}
// Menm jan ak checkOutgoing, men li voye yon erè (pou anile tranzaksyon an).
export async function assertOutgoing(userId, amount, opts) {
  const r = await checkOutgoing(userId, amount, opts);
  if (r) throw new OutgoingBlocked(r);
}
export const isOutgoingBlocked = (e) => e?.code === 'OUTGOING_BLOCKED';
