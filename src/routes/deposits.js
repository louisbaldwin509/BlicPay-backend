import { Router } from 'express';
import { prisma } from '../utils/db.js';
import { requireAuth } from '../middleware/auth.js';
import { generateReference } from '../utils/reference.js';
import { notifyAdmins } from '../utils/notify.js';
import { withFloatHold, FloatBlocked, publicAvailability } from '../utils/cardFloat.js';

export const depositsRouter = Router();

const VALID_METHODS = ['moncash', 'natcash', 'usdt', 'zelle', 'biwo'];
const MIN_DEPOSIT_AMOUNT = 100; // montan minimòm pou yon depo, an HTG

// Create a deposit request. Every deposit starts as "pending" — nothing
// here touches the user's balance. A deposit only becomes "confirmed"
// (and the balance only increases) through:
//   - an admin manually confirming it (used for "biwo" cash deposits), or
//   - a verified webhook from the payment provider (see README — this is
//     the part that needs real MonCash/NatCash/USDT/Zelle integration
//     before this can go live).
depositsRouter.post('/', requireAuth, async (req, res) => {
  const { amount, method, branch } = req.body;
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Montan an pa valab.' });
  }
  if (numericAmount < MIN_DEPOSIT_AMOUNT) {
    return res.status(400).json({ error: `Montan minimòm pou yon depo se ${MIN_DEPOSIT_AMOUNT} HTG.` });
  }
  if (!VALID_METHODS.includes(method)) {
    return res.status(400).json({ error: 'Metòd depo a pa rekonèt.' });
  }
  if (method === 'biwo' && !branch?.trim()) {
    return res.status(400).json({ error: 'Chwazi yon siikisal.' });
  }
  let deposit;
  try {
    deposit = await withFloatHold(Math.round(numericAmount), null, (db) => db.deposit.create({
      data: {
        userId: req.user.id,
        amount: Math.round(numericAmount),
        method,
        branch: method === 'biwo' ? branch.trim() : null,
        reference: generateReference('DEP-'),
      },
    }));
  } catch (err) {
    if (err instanceof FloatBlocked) return res.status(err.status).json(err.body);
    throw err;
  }
  res.status(201).json({ deposit });

  // MonCash konfime otomatikman pa yon webhook — pa gen rezon deranje admin
  // yo pou sa. Tout lòt metòd yo mande yon konfimasyon manyèl.
  if (method !== 'moncash') {
    const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { fullName: true } });
    await notifyAdmins({
      title: 'Nouvo depo ap tann konfimasyon',
      body: `${user.fullName} fè yon depo ${Math.round(numericAmount).toLocaleString('fr-FR')} HTG (${method}).`,
      type: 'deposit',
    });
  }
});

// Eske kliyan yo ka rechaje kounye a? (rezèv kat la) — app + sit la itilize sa
// pou grize bouton rechaj yo epi montre montan maksimòm lan.
depositsRouter.get('/availability', requireAuth, async (req, res) => {
  res.json(await publicAvailability());
});

// Used by the app's "refresh" button to poll whether a specific deposit
// has been confirmed yet.
depositsRouter.get('/:id', requireAuth, async (req, res) => {
  const deposit = await prisma.deposit.findFirst({
    where: { id: req.params.id, userId: req.user.id },
  });
  if (!deposit) return res.status(404).json({ error: 'Depo a pa jwenn.' });
  res.json({ deposit });
});
