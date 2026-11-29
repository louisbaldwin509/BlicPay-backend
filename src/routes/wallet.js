import { Router } from 'express';
import { prisma } from '../utils/db.js';
import { requireAuth } from '../middleware/auth.js';
import { getUsdHtgRate } from '../utils/fxRate.js';

export const walletRouter = Router();

// Maksimòm tranzaksyon retounen lè yon peryòd dat chwazi.
export const RANGE_LIMIT = 500;

// Li ?from= ak ?to= (dat ISO). Retounen null (pa gen filtè), 'invalid', oswa
// yon kondisyon Prisma { gte, lte }.
export function parseDateRange(query) {
  const { from, to } = query || {};
  if (!from && !to) return null;
  const cond = {};
  if (from) {
    const d = new Date(String(from));
    if (Number.isNaN(d.getTime())) return 'invalid';
    cond.gte = d;
  }
  if (to) {
    const d = new Date(String(to));
    if (Number.isNaN(d.getTime())) return 'invalid';
    cond.lte = d;
  }
  if (cond.gte && cond.lte && cond.gte > cond.lte) return 'invalid';
  return cond;
}

walletRouter.get('/balance', requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  // Ekivalan an dola (USD) selon tal BRH jou a — enfòmasyon sèlman, lajan an rete an goud.
  const fx = await getUsdHtgRate().catch(() => null);
  const usdRate = fx?.rate || null;
  res.json({
    balance: user.balance,
    usdRate,
    usdRateDate: fx?.rateDate ?? null,
    balanceUsd: usdRate ? Math.round((user.balance / usdRate) * 100) / 100 : null,
  });
});

// Tal chanj USD → HTG (BRH) pou kliyan yo.
walletRouter.get('/rate', requireAuth, async (req, res) => {
  const fx = await getUsdHtgRate();
  res.json({ usdHtg: fx.rate, date: fx.rateDate, stale: !!fx.stale });
});

// Melanje depo AK retrè nan menm istorik la, klase pa dat, chak youn make
// ak yon `type` ('depo' oswa 'retrè') pou front-end lan ka afiche siy +/- la
// ak koulè ki kòrèk.
//
// Opsyonèl: ?from=ISO&to=ISO pou filtre pa dat (app mobil la — filtè Istorik).
// San dat → menm konpòtman ak anvan (50 dènye yo).
walletRouter.get('/transactions', requireAuth, async (req, res) => {
  const range = parseDateRange(req.query);
  if (range === 'invalid') return res.status(400).json({ error: 'Dat yo pa valab.' });
  const where = { userId: req.user.id, ...(range ? { createdAt: range } : {}) };
  const take = range ? RANGE_LIMIT : 50;
  const [deposits, withdrawals, fees, services] = await Promise.all([
    prisma.deposit.findMany({ where, orderBy: { createdAt: 'desc' }, take }),
    prisma.withdrawal.findMany({ where, orderBy: { createdAt: 'desc' }, take }),
    prisma.platformFee.findMany({ where, orderBy: { createdAt: 'desc' }, take }),
    prisma.serviceOrder.findMany({ where, orderBy: { createdAt: 'desc' }, take }),
  ]);

  const merged = [
    ...deposits.map((d) => ({
      id: d.id,
      type: 'depo',
      method: d.method,
      amount: d.amount,
      status: d.status,
      createdAt: d.createdAt,
    })),
    ...withdrawals.map((w) => ({
      id: w.id,
      type: 'retrè',
      method: w.method,
      amount: w.amount,
      status: w.status,
      createdAt: w.createdAt,
    })),
    // Frè BLICPay (egz. ouvèti kont antrepriz) — parèt kòm yon sòti lajan.
    ...fees.map((f) => ({
      id: f.id,
      type: 'retrè',
      method: 'frè',
      amount: f.amount,
      status: 'confirmed',
      createdAt: f.createdAt,
    })),
    // Rechaj telefòn + kat kado (Reloadly). Yon kòmand ranbouse parèt kòm "rejected".
    ...services.map((o) => ({
      id: o.id,
      type: 'retrè',
      method: o.kind === 'airtime' ? 'rechaj' : 'kat_kado',
      label: o.productName,
      amount: o.totalHtg,
      status: o.status === 'success' ? 'confirmed' : o.status === 'refunded' ? 'rejected' : 'pending',
      createdAt: o.createdAt,
    })),
  ]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, take);

  res.json({ transactions: merged });
});
