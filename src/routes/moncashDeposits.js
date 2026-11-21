import { Router } from 'express';
import { afterDepositConfirmed } from '../utils/kybFee.js';
import { withFloatHold, FloatBlocked, drawFloat } from '../utils/cardFloat.js';
import { prisma } from '../utils/db.js';
import { requireAuth, requireVerified } from '../middleware/auth.js';
import { generateReference } from '../utils/reference.js';
import { notifyUser } from '../utils/notify.js';
import { createMoncashPayment, retrieveMoncashTransaction } from '../utils/moncash.js';

export const moncashRouter = Router();

const CLIENT_APP_URL = process.env.CLIENT_APP_URL || 'https://blicpayht.com';
const STALE_AFTER_MS = 24 * 60 * 60 * 1000; // 24 èdtan
const MIN_DEPOSIT_AMOUNT = 100; // montan minimòm pou yon depo, an HTG

// Depo MonCash ki rete "pending" plis pase 24è (kliyan an abandone peman an
// san l pa fini) yo bay "rejected" otomatikman — pa gen lajan ki janm te
// touche, se jis pou pa kite yo trennen pou tout tan nan lis annatant lan.
export async function expireStaleMoncashDeposits() {
  await prisma.deposit.updateMany({
    where: {
      method: 'moncash',
      status: 'pending',
      createdAt: { lt: new Date(Date.now() - STALE_AFTER_MS) },
    },
    data: { status: 'rejected' },
  });
}

// Etap 1: kliyan an mande yon depo MonCash. Nou kreye yon anrejistreman
// "pending" lokal, epi nou kreye sesyon peman an kot MonCash — kliyan an
// redirije vè paj MonCash pou l peye.
moncashRouter.post('/start', requireAuth, requireVerified, async (req, res) => {
  await expireStaleMoncashDeposits();

  const { amount } = req.body;
  const numericAmount = Math.round(Number(amount));

  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Montan an pa valab.' });
  }
  if (numericAmount < MIN_DEPOSIT_AMOUNT) {
    return res.status(400).json({ error: `Montan minimòm pou yon depo se ${MIN_DEPOSIT_AMOUNT} HTG.` });
  }

  const reference = generateReference('MCH-');

  // Rezève montan an sou rezèv kat la AVAN n louvri peman MonCash la — si
  // rezèv la pa ase, kliyan an pa janm rive peye.
  let deposit;
  try {
    deposit = await withFloatHold(numericAmount, null, (db) => db.deposit.create({
      data: { userId: req.user.id, amount: numericAmount, method: 'moncash', reference },
    }));
  } catch (err) {
    if (err instanceof FloatBlocked) return res.status(err.status).json(err.body);
    console.error('MonCash hold error:', err);
    return res.status(500).json({ error: 'Nou pa t kapab kòmanse peman MonCash la — eseye ankò pita.' });
  }

  try {
    const { paymentUrl } = await createMoncashPayment(numericAmount, reference);
    res.status(201).json({ paymentUrl });
  } catch (err) {
    await prisma.deposit.update({ where: { id: deposit.id }, data: { status: 'rejected' } }).catch(() => {});
    console.error('MonCash start error:', err);
    res.status(502).json({ error: 'Nou pa t kapab kòmanse peman MonCash la — eseye ankò pita.' });
  }
});

// Etap 2: MonCash redirije NAVIGATÈ kliyan an isit la apre peman an, ak yon
// transactionId nan lyen an. Nou PA fè konfyans a paramèt sa a pou kont li —
// nou redemande DIRÈKTEMAN MonCash konfime tranzaksyon an anvan nou kredite
// okenn balans. Wout sa a piblik (MonCash pa ka voye yon Authorization
// Bearer BLICPay), kidonk pa gen requireAuth.
moncashRouter.get('/callback', async (req, res) => {
  const transactionId = req.query.transactionId;
  if (!transactionId) {
    return res.redirect(`${CLIENT_APP_URL}/depo-echwe`);
  }

  try {
    const transaction = await retrieveMoncashTransaction(transactionId);
    console.log('MonCash raw transaction response:', JSON.stringify(transaction));

    // Repons MonCash lan mete tout detay yo anba yon kle "payment" —
    // konfime dirèkteman nan logs pwodiksyon yo (pa t evidan nan dokimantasyon
    // ki pa ofisyèl nou te sèvi a).
    const txReference = transaction.payment?.reference;
    if (!txReference) {
      console.error('MonCash callback: pa jwenn referans nan repons lan', transaction);
      return res.redirect(`${CLIENT_APP_URL}/depo-echwe`);
    }

    const deposit = await prisma.deposit.findUnique({ where: { reference: txReference } });

    if (!deposit) {
      console.warn('MonCash callback: depo pa jwenn pou referans', txReference);
      return res.redirect(`${CLIENT_APP_URL}/depo-echwe`);
    }
    if (deposit.status !== 'pending') {
      // Deja trete — evite doub-kredite si MonCash rele callback la de fwa.
      return res.redirect(`${CLIENT_APP_URL}/depo-konfime`);
    }

    const txCost = transaction.payment?.cost;
    const txMessage = transaction.payment?.message;
    const paidCorrectAmount = Number(txCost) === deposit.amount;
    const succeeded = String(txMessage || '').toLowerCase() === 'successful';

    if (!succeeded || !paidCorrectAmount) {
      await prisma.deposit.update({ where: { id: deposit.id }, data: { status: 'rejected' } });
      return res.redirect(`${CLIENT_APP_URL}/depo-echwe`);
    }

    await prisma.$transaction([
      prisma.deposit.update({
        where: { id: deposit.id },
        data: { status: 'confirmed', confirmedAt: new Date(), confirmedBy: 'moncash-auto' },
      }),
      prisma.user.update({
        where: { id: deposit.userId },
        data: { balance: { increment: deposit.amount }, feeableBalance: { increment: deposit.amount } },
      }),
    ]);

    await notifyUser(deposit.userId, {
      title: 'Depo konfime',
      body: `Depo MonCash ou (${deposit.amount.toLocaleString('fr-FR')} HTG) konfime — li ajoute nan balans ou.`,
      type: 'deposit',
    });
    await afterDepositConfirmed(deposit);
    await drawFloat(deposit);

    res.redirect(`${CLIENT_APP_URL}/depo-konfime`);
  } catch (err) {
    console.error('MonCash callback error:', err);
    res.redirect(`${CLIENT_APP_URL}/depo-echwe`);
  }
});
