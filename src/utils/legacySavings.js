// Sòl, objektif, prè ak pòch yo RETIRE nan BLICPay (sèvis yo ka tounen yon jou
// sou yon sit apa). Lè sèvè a demare, si yon kliyan toujou gen lajan nan yon
// pòch oswa yon objektif, nou remèt li nan balans prensipal li — san frè —
// pou pèsonn pa janm gen lajan bloke. Operasyon an idanpotan: chak montan
// remèt yon sèl fwa (kondisyon sou balans/estati a nan menm UPDATE la).
import { prisma } from './db.js';
import { notifyUser } from './notify.js';

export async function refundLegacySavings() {
  let count = 0;
  try {
    const pockets = await prisma.pocket.findMany({ where: { balance: { gt: 0 } }, select: { id: true, userId: true, balance: true, name: true } });
    for (const p of pockets) {
      const ok = await prisma.$transaction(async (tx) => {
        const r = await tx.pocket.updateMany({ where: { id: p.id, balance: p.balance }, data: { balance: 0 } });
        if (r.count !== 1) return false;
        await tx.user.update({ where: { id: p.userId }, data: { balance: { increment: p.balance } } });
        return true;
      });
      if (ok) {
        count++;
        notifyUser(p.userId, { title: 'Lajan remèt nan balans ou', body: `${p.balance.toLocaleString('fr-FR')} HTG ki te nan pòch "${p.name || ''}" remèt nan balans prensipal ou.`, type: 'general' }).catch(() => {});
      }
    }
    const goals = await prisma.savingsGoal.findMany({ where: { status: { in: ['active', 'completed'] }, saved: { gt: 0 } }, select: { id: true, userId: true, saved: true, title: true } });
    for (const g of goals) {
      const ok = await prisma.$transaction(async (tx) => {
        const r = await tx.savingsGoal.updateMany({ where: { id: g.id, status: { in: ['active', 'completed'] } }, data: { status: 'withdrawn' } });
        if (r.count !== 1) return false;
        await tx.user.update({ where: { id: g.userId }, data: { balance: { increment: g.saved } } });
        return true;
      });
      if (ok) {
        count++;
        notifyUser(g.userId, { title: 'Lajan remèt nan balans ou', body: `${g.saved.toLocaleString('fr-FR')} HTG ki te nan objektif "${g.title || ''}" remèt nan balans prensipal ou.`, type: 'general' }).catch(() => {});
      }
    }
    if (count) console.log(`Legacy savings: ${count} montan remèt nan balans kliyan yo.`);
  } catch (err) {
    console.error('legacy savings refund', err.message);
  }
}
