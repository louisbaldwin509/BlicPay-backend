import { Router } from 'express';
import { prisma } from '../utils/db.js';
import { requireAuth } from '../middleware/auth.js';

export const pocketsRouter = Router();

pocketsRouter.use(requireAuth);

pocketsRouter.get('/', async (req, res) => {
  const pockets = await prisma.pocket.findMany({ where: { userId: req.user.id }, orderBy: { createdAt: 'asc' } });
  res.json({ pockets });
});

pocketsRouter.post('/', async (req, res) => {
  const { name, target } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Bay pòch la yon non.' });

  const pocket = await prisma.pocket.create({
    data: { userId: req.user.id, name: name.trim(), target: target ? Math.round(Number(target)) : null },
  });
  res.status(201).json({ pocket });
});

// Mete lajan nan yon pòch — soti nan balans prensipal la.
pocketsRouter.post('/:id/deposit', async (req, res) => {
  const { amount } = req.body;
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Montan an pa valab.' });
  }

  const pocket = await prisma.pocket.findFirst({ where: { id: req.params.id, userId: req.user.id } });
  if (!pocket) return res.status(404).json({ error: 'Pòch la pa jwenn.' });

  const amt = Math.round(numericAmount);
  let updated;
  try {
    updated = await prisma.$transaction(async (tx) => {
      const debit = await tx.user.updateMany({ where: { id: req.user.id, balance: { gte: amt } }, data: { balance: { decrement: amt } } });
      if (debit.count === 0) throw new Error('INSUFFICIENT_BALANCE');
      return tx.pocket.update({ where: { id: pocket.id }, data: { balance: { increment: amt } } });
    });
  } catch (e) {
    if (e.message === 'INSUFFICIENT_BALANCE') return res.status(400).json({ error: 'Ou pa gen ase nan kont prensipal la.' });
    throw e;
  }

  res.json({ pocket: updated });
});

// Depanse (retire) lajan nan yon pòch — lajan an SOTI nèt (pa retounen nan balans prensipal la).
pocketsRouter.post('/:id/spend', async (req, res) => {
  const { amount } = req.body;
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Montan an pa valab.' });
  }

  const pocket = await prisma.pocket.findFirst({ where: { id: req.params.id, userId: req.user.id } });
  if (!pocket) return res.status(404).json({ error: 'Pòch la pa jwenn.' });
  if (pocket.balance < numericAmount) return res.status(400).json({ error: 'Pa gen ase lajan nan pòch sa a.' });

  const r = await prisma.pocket.updateMany({
    where: { id: pocket.id, balance: { gte: Math.round(numericAmount) } },
    data: { balance: { decrement: Math.round(numericAmount) } },
  });
  if (r.count === 0) return res.status(400).json({ error: 'Pa gen ase lajan nan pòch sa a.' });
  const updated = await prisma.pocket.findUnique({ where: { id: pocket.id } });

  res.json({ pocket: updated });
});

// Transfè ant de pòch, oswa soti nan yon pòch tounen nan kont prensipal la
// (lè "to" se "main").
pocketsRouter.post('/:id/transfer', async (req, res) => {
  const { amount, to } = req.body;
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Montan an pa valab.' });
  }

  const pocket = await prisma.pocket.findFirst({ where: { id: req.params.id, userId: req.user.id } });
  if (!pocket) return res.status(404).json({ error: 'Pòch la pa jwenn.' });
  if (pocket.balance < numericAmount) return res.status(400).json({ error: 'Pa gen ase lajan nan pòch sa a.' });

  const amt = Math.round(numericAmount);
  // Retire nan pòch sous la sèlman si li toujou gen ase (atomik) — anpeche 2 demann an menm tan fè l tonbe anba 0.
  const debitPocket = async (tx) => {
    const r = await tx.pocket.updateMany({ where: { id: pocket.id, userId: req.user.id, balance: { gte: amt } }, data: { balance: { decrement: amt } } });
    if (r.count === 0) throw new Error('INSUFFICIENT_POCKET');
  };
  const insufficient = () => res.status(400).json({ error: 'Pa gen ase lajan nan pòch sa a.' });

  if (to === 'main') {
    try {
      const updated = await prisma.$transaction(async (tx) => {
        await debitPocket(tx);
        await tx.user.update({ where: { id: req.user.id }, data: { balance: { increment: amt } } });
        return tx.pocket.findUnique({ where: { id: pocket.id } });
      });
      return res.json({ pocket: updated });
    } catch (e) {
      if (e.message === 'INSUFFICIENT_POCKET') return insufficient();
      throw e;
    }
  }

  const destPocket = await prisma.pocket.findFirst({ where: { id: to, userId: req.user.id } });
  if (!destPocket) return res.status(404).json({ error: 'Pòch destinasyon an pa jwenn.' });
  if (destPocket.id === pocket.id) return res.status(400).json({ error: 'Chwazi yon lòt pòch.' });

  let updatedSource;
  try {
    updatedSource = await prisma.$transaction(async (tx) => {
      await debitPocket(tx);
      await tx.pocket.update({ where: { id: destPocket.id }, data: { balance: { increment: amt } } });
      return tx.pocket.findUnique({ where: { id: pocket.id } });
    });
  } catch (e) {
    if (e.message === 'INSUFFICIENT_POCKET') return insufficient();
    throw e;
  }

  res.json({ pocket: updatedSource });
});
