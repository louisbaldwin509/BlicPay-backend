import bcrypt from 'bcryptjs';
import { prisma } from './db.js';
import { notifyUser } from './notify.js';
import { raiseSecurityAlert } from './securityAlerts.js';

// GADYEN PIN — tout verifikasyon PIN pase isit la (transfè, retrè, peman,
// rechaj, kat kado, reverouye app la). Yon PIN 4 chif sèlman gen 10 000
// konbinezon: san limit, yon pwogram ta ka divinye l an kèk minit.
//
// Règ: 5 erè youn dèyè lòt → PIN lan bloke.
//   1ye blokaj: 15 minit · 2yèm: 1 èdtan · 3yèm ak plis: 24 èdtan.
// Yon PIN kòrèk remèt kontè yo a zewo.
export const PIN_MAX_TRIES = 5;
const LOCK_STEPS_MIN = [15, 60, 24 * 60];

function lockMinutes(lockCount) {
  return LOCK_STEPS_MIN[Math.min(lockCount, LOCK_STEPS_MIN.length) - 1];
}

function lockedMessage(until) {
  const mins = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60000));
  return mins >= 120
    ? `Twòp erè PIN. Pou sekirite ou, PIN lan bloke pou ${Math.ceil(mins / 60)} èdtan.`
    : `Twòp erè PIN. Pou sekirite ou, PIN lan bloke pou ${mins} minit.`;
}

// Retounen null si PIN lan bon, sinon { status, error, code, triesLeft?, lockedUntil? }.
export async function checkUserPin(userId, pin) {
  if (!pin || !/^\d{4}$/.test(String(pin))) {
    return { status: 400, error: 'Kòd PIN 4 chif la obligatwa.', code: 'PIN_REQUIRED' };
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { pinHash: true, pinFailedCount: true, pinLockedUntil: true, pinLockCount: true },
  });
  if (!user?.pinHash) return { status: 409, error: 'Ou dwe kreye yon kòd PIN anvan.', code: 'PIN_NOT_SET' };

  if (user.pinLockedUntil && user.pinLockedUntil > new Date()) {
    return { status: 423, error: lockedMessage(user.pinLockedUntil), code: 'PIN_LOCKED', lockedUntil: user.pinLockedUntil };
  }

  const ok = await bcrypt.compare(String(pin), user.pinHash);
  if (ok) {
    if (user.pinFailedCount || user.pinLockCount || user.pinLockedUntil) {
      await prisma.user.update({ where: { id: userId }, data: { pinFailedCount: 0, pinLockCount: 0, pinLockedUntil: null } });
    }
    return null;
  }

  // Ogmante kontè a atomikman (de demann an menm tan pa ka evite l).
  const upd = await prisma.user.update({
    where: { id: userId },
    data: { pinFailedCount: { increment: 1 } },
    select: { pinFailedCount: true, pinLockCount: true },
  });
  if (upd.pinFailedCount >= PIN_MAX_TRIES) {
    const lockCount = upd.pinLockCount + 1;
    const until = new Date(Date.now() + lockMinutes(lockCount) * 60000);
    await prisma.user.update({ where: { id: userId }, data: { pinFailedCount: 0, pinLockCount: lockCount, pinLockedUntil: until } });
    await notifyUser(userId, {
      title: 'PIN ou bloke',
      body: `Nou bloke PIN ou apre ${PIN_MAX_TRIES} erè. Si se pa ou ki t ap eseye, chanje modpas ou epi kontakte sipò BLICPay touswit.`,
      type: 'security',
    }).catch(() => {});
    await raiseSecurityAlert({
      key: `pin_locked:${userId}:${until.toISOString().slice(0, 13)}`,
      rule: 'pin_locked',
      severity: lockCount >= 2 ? 'high' : 'medium',
      userId,
      details: { lockCount, lockedUntil: until },
      notify: lockCount >= 2 ? { title: 'Alèt sekirite: PIN bloke plizyè fwa', body: `Yon kont gen PIN li bloke ${lockCount} fwa (divinasyon posib). Gade paj Siveyans lan.` } : undefined,
    });
    return { status: 423, error: lockedMessage(until), code: 'PIN_LOCKED', lockedUntil: until };
  }
  const triesLeft = PIN_MAX_TRIES - upd.pinFailedCount;
  // 403 (pa 401): app la pa dwe konprann sa kòm yon sesyon ki ekspire.
  return {
    status: 403,
    error: triesLeft <= 2 ? `Kòd PIN la pa kòrèk. ${triesLeft} tantativ ki rete.` : 'Kòd PIN la pa kòrèk.',
    code: 'PIN_WRONG',
    triesLeft,
  };
}

// Itilite pou wout Express: voye erè a si PIN lan pa bon. Retounen true si li bon.
export async function requirePin(req, res, pin) {
  const r = await checkUserPin(req.user.id, pin);
  if (!r) return true;
  const { status, ...body } = r;
  res.status(status).json(body);
  return false;
}
