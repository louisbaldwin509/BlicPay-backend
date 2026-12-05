import { prisma } from './db.js';
import { notifyAdmins } from './notify.js';

// Alèt sekirite an tan reyèl (vòl kont, divinasyon PIN). Yo parèt nan menm
// paj "Siveyans tranzaksyon" admin lan ak alèt AML yo.
export const SECURITY_RULES = {
  TAKEOVER_WINDOW_H: 24, // èdtan apre yon chanjman modpas
  TAKEOVER_MIN_HTG: 10_000, // montan k ap soti ki deklanche alèt la
};

export async function raiseSecurityAlert({ key, rule, severity = 'high', userId, amount = null, details = {}, notify }) {
  try {
    const r = await prisma.monitoringAlert.createMany({
      data: [{ key, rule, severity, userId, amount, details }],
      skipDuplicates: true,
    });
    if (r.count && notify) await notifyAdmins({ title: notify.title, body: notify.body, type: 'security' });
  } catch (err) {
    console.error('security alert', rule, err.message);
  }
}

// Lajan k ap soti (transfè / retrè) apre yon chanjman modpas resan: siy klasik
// yon moun ki vòlè yon kont epi k ap eseye vide l.
export async function checkTakeoverCashout(userId, amount, kind, reference) {
  if (amount < SECURITY_RULES.TAKEOVER_MIN_HTG) return;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { passwordChangedAt: true, fullName: true, clientId: true } });
  if (!u?.passwordChangedAt) return;
  const hours = (Date.now() - u.passwordChangedAt.getTime()) / 3600000;
  if (hours > SECURITY_RULES.TAKEOVER_WINDOW_H) return;
  await raiseSecurityAlert({
    key: `takeover:${kind}:${reference || Date.now()}`,
    rule: 'takeover_cashout',
    severity: 'high',
    userId,
    amount,
    details: { kind, reference, hoursAfterPasswordChange: Math.round(hours * 10) / 10 },
    notify: {
      title: 'Alèt sekirite: lajan ap soti apre chanjman modpas',
      body: `${u.fullName} (${u.clientId || '—'}) — ${amount} HTG (${kind}) ${Math.round(hours)} è apre li chanje modpas. Verifye kont lan.`,
    },
  });
}
