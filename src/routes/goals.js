import { Router } from 'express';
import { claimStatus, isAlreadyProcessed } from '../utils/claim.js';
import { prisma } from '../utils/db.js';
import { requireAuth } from '../middleware/auth.js';

export const goalsRouter = Router();

goalsRouter.use(requireAuth);

goalsRouter.get('/', async (req, res) => {
  const goals = await prisma.savingsGoal.findMany({ where: { userId: req.user.id }, orderBy: { createdAt: 'desc' } });
  res.json({ goals });
});

goalsRouter.post('/', async (req, res) => {
  const { title, target } = req.body;
  const numericTarget = Number(target);

  if (!title?.trim()) return res.status(400).json({ error: 'Yon tit obligatwa.' });
  if (!Number.isFinite(numericTarget) || numericTarget <= 0) {
    return res.status(400).json({ error: 'Sib la pa valab.' });
  }

  const goal = await prisma.savingsGoal.create({
    data: { userId: req.user.id, title: title.trim(), target: Math.round(numericTarget) },
  });
  res.status(201).json({ goal });
});

// Mete lajan nan yon objektif — soti nan balans prensipal la, antre nan objektif la.
goalsRouter.post('/:id/deposit', async (req, res) => {
  const { amount } = req.body;
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Montan an pa valab.' });
  }

  const goal = await prisma.savingsGoal.findFirst({ where: { id: req.params.id, userId: req.user.id } });
  if (!goal) return res.status(404).json({ error: 'Objektif la pa jwenn.' });
  if (goal.status !== 'active') return res.status(409).json({ error: 'Objektif sa a pa aktif ankò.' });

  const amt = Math.round(numericAmount);
  let updatedGoal;
  try {
    updatedGoal = await prisma.$transaction(async (tx) => {
      const debit = await tx.user.updateMany({ where: { id: req.user.id, balance: { gte: amt } }, data: { balance: { decrement: amt } } });
      if (debit.count === 0) throw new Error('INSUFFICIENT_BALANCE');
      const credit = await tx.savingsGoal.updateMany({ where: { id: goal.id, status: 'active' }, data: { saved: { increment: amt } } });
      if (credit.count === 0) throw new Error('GOAL_INACTIVE');
      const g = await tx.savingsGoal.findUnique({ where: { id: goal.id } });
      return g.saved >= g.target ? tx.savingsGoal.update({ where: { id: g.id }, data: { status: 'completed' } }) : g;
    });
  } catch (e) {
    if (e.message === 'INSUFFICIENT_BALANCE') return res.status(400).json({ error: 'Ou pa gen ase lajan.' });
    if (e.message === 'GOAL_INACTIVE') return res.status(409).json({ error: 'Objektif sa a pa aktif ankò.' });
    throw e;
  }

  res.json({ goal: updatedGoal });
});

// Retire tout lajan ki nan yon objektif, remèt li nan balans prensipal la.
// Si `emergency` true, aplike yon frè 4.5% (retrè anvan objektif la atenn).
const EMERGENCY_FEE_RATE = 0.045;

goalsRouter.post('/:id/withdraw', async (req, res) => {
  const { emergency } = req.body;
  const goal = await prisma.savingsGoal.findFirst({ where: { id: req.params.id, userId: req.user.id } });
  if (!goal) return res.status(404).json({ error: 'Objektif la pa jwenn.' });
  if (goal.status === 'withdrawn') return res.status(409).json({ error: 'Objektif sa a deja retire.' });
  if (!emergency && goal.status !== 'completed') {
    return res.status(409).json({ error: 'Objektif sa a poko atenn — sèvi ak retrè ijans si ou vle retire l kanmenm.' });
  }

  let fee = 0; let net = 0; let updatedGoal;
  try {
    updatedGoal = await prisma.$transaction(async (tx) => {
      // Reklame objektif la AN PREMYE (estati + montan an menm moman) — yon 2yèm demann jwenn 0.
      await claimStatus(tx.savingsGoal, goal.id, emergency ? ['active', 'completed'] : 'completed', { status: 'withdrawn' });
      const g = await tx.savingsGoal.findUnique({ where: { id: goal.id } });
      fee = emergency ? Math.round(g.saved * EMERGENCY_FEE_RATE) : 0;
      net = g.saved - fee;
      if (net > 0) await tx.user.update({ where: { id: req.user.id }, data: { balance: { increment: net } } });
      return g;
    });
  } catch (e) {
    if (isAlreadyProcessed(e)) return res.status(409).json({ error: 'Objektif sa a deja retire.' });
    throw e;
  }

  res.json({ goal: updatedGoal, fee, net });
});
