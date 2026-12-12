import { Router } from 'express';
import { startSecurityHold } from '../utils/securityHold.js';
import bcrypt from 'bcryptjs';
import { prisma } from '../utils/db.js';
import { requireAuth } from '../middleware/auth.js';
import { loginLimiter } from '../middleware/rateLimit.js';
import { checkUserPin } from '../utils/pinGuard.js';
import { signToken } from './auth.js';

export const pinRouter = Router();

pinRouter.use(requireAuth);

// Kliyan kreye oswa chanje kòd PIN 4 chif li a. Nou mande modpas kont li a
// (pa PIN aktyèl la) kòm konfimasyon — menm jan ak nenpòt chanjman sansib.
pinRouter.post('/set', loginLimiter, async (req, res) => {
  const { password, pin } = req.body;
  if (!pin || !/^\d{4}$/.test(pin)) {
    return res.status(400).json({ error: 'Kòd PIN la dwe gen egzakteman 4 chif.' });
  }
  if (!password) {
    return res.status(400).json({ error: 'Modpas kont ou obligatwa pou konfime.' });
  }

  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  const passwordValid = await bcrypt.compare(password, user.passwordHash);
  if (!passwordValid) {
    return res.status(401).json({ error: 'Modpas la pa kòrèk.' });
  }

  const pinHash = await bcrypt.hash(pin, 10);
  // Nouvo PIN → tout LÒT sesyon yo fèmen; aparèy sa a resevwa yon nouvo token.
  const updated = await prisma.user.update({
    where: { id: req.user.id },
    data: { pinHash, pinFailedCount: 0, pinLockCount: 0, pinLockedUntil: null, ...(user.pinHash ? { tokenVersion: { increment: 1 } } : {}) },
  });
  // Chanje yon PIN ki te egziste (pa premye kreyasyon) → peryòd prekosyon.
  if (user.pinHash) await startSecurityHold(user.id, 'pin', String(req.headers['x-blic-lang'] || 'fr').slice(0, 2));

  res.json({ ok: true, token: signToken(updated) });
});

// Konfime si kliyan an gen yon PIN deja kreye (pou app la deside si l dwe
// ofri ekran "kreye PIN" oswa "antre PIN" lè l ap reverouye).
pinRouter.get('/status', async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { pinHash: true } });
  res.json({ hasPin: !!user?.pinHash });
});

// Verifye kòd PIN la — itilize pou reverouye app la rapidman (san ale nan
// tout paj koneksyon an ak modpas) e pou konfime yon retrè.
pinRouter.post('/verify', async (req, res) => {
  const { pin } = req.body;
  if (!pin || !/^\d{4}$/.test(pin)) {
    return res.status(400).json({ error: 'Kòd PIN la dwe gen egzakteman 4 chif.' });
  }

  const r = await checkUserPin(req.user.id, pin);
  if (r) {
    const { status, ...body } = r;
    return res.status(status).json(body);
  }

  res.json({ ok: true });
});
