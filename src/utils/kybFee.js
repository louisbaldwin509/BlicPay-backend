// Frè ouvèti kont antrepriz (kouvri verifikasyon Didit KYB). Kliyan an ka peye
// ak balans BLICPay li, oswa ak yon depo MonCash / NatCash ki make "kyb_fee":
// depo a kredite balans lan, epi frè a pran otomatikman lè depo a konfime.
import { prisma } from './db.js';
import { KYB_FEE, feeKind } from './diditKyb.js';
import { notifyAdmins, notifyUser } from './notify.js';

// Retounen 'charged' | 'already' | 'insufficient' | 'nobusiness'
export async function chargeKybFee(userId) {
  const business = await prisma.businessProfile.findUnique({ where: { userId } });
  if (!business) return 'nobusiness';
  const fee = await KYB_FEE(feeKind(business));
  if (business.kybFeePaidAt || fee <= 0) return 'already';
  const result = await prisma.$transaction(async (tx) => {
    // Reklame peman an AN PREMYE (kybFeePaidAt null → dat) — 2 demann an menm tan pa ka peye 2 fwa.
    const claim = await tx.businessProfile.updateMany({ where: { id: business.id, kybFeePaidAt: null }, data: { kybFeePaidAt: new Date() } });
    if (claim.count === 0) return 'already';
    // Retire frè a yon fason atomik (pa ekri yon balans kalkile davans — sa t ap efase yon kredi k rive an menm tan).
    const debit = await tx.user.updateMany({ where: { id: userId, balance: { gte: fee } }, data: { balance: { decrement: fee } } });
    if (debit.count === 0) throw new Error('KYB_INSUFFICIENT');
    await tx.$executeRaw`UPDATE "User" SET "feeableBalance" = LEAST("feeableBalance", "balance") WHERE "id" = ${userId}`;
    await tx.platformFee.create({ data: { userId, kind: 'business_opening', amount: fee, note: business.legalName } });
    return 'charged';
  }).catch((e) => { if (e.message === 'KYB_INSUFFICIENT') return 'insufficient'; throw e; });
  if (result === 'charged') {
    notifyUser(userId, { title: 'Frè ouvèti kont antrepriz', body: `${fee.toLocaleString('fr-FR')} HTG retire sou balans ou pou verifikasyon antrepriz la.`, type: 'wallet' }).catch(() => {});
    if (business.legalForm === 'pro') notifyAdmins({ title: 'Kont Pwo peye — pou egzamine', body: `${business.tradeName || business.legalName} peye frè ouvèti a. Dosye a pare pou egzamen.`, type: 'kyc' }).catch(() => {});
  }
  return result;
}

// Apèle apre yon depo konfime.
export async function afterDepositConfirmed(deposit) {
  if (deposit?.purpose !== 'kyb_fee') return;
  const r = await chargeKybFee(deposit.userId).catch((e) => { console.error('kyb fee', e); return null; });
  if (r === 'charged') {
    notifyUser(deposit.userId, { title: 'Frè peye — lanse verifikasyon an', body: 'Frè ouvèti kont antrepriz ou peye. Ale nan Kont antrepriz pou kòmanse verifikasyon an.', type: 'kyc' }).catch(() => {});
  }
}
