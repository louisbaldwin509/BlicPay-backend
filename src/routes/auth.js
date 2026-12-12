import { Router } from 'express';
import { currentClient } from '../utils/requestContext.js';
import { startSecurityHold } from '../utils/securityHold.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from '../utils/db.js';
import { loginLimiter } from '../middleware/rateLimit.js';
import { requireAuth } from '../middleware/auth.js';
import { hasAppAccess, PRIVATE_BETA_MESSAGE } from '../utils/access.js';
import { parseClientProfile } from '../utils/clientProfile.js';
import { consumeCode, hashDevice, isStaff, isTrustedDevice, issueCode, maskEmail, otpApplies, resendCode, trustDevice } from '../utils/emailCodes.js';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { sendWelcome } from '../utils/email.js';
import { newTotpSecret, otpauthUrl, verifyTotp } from '../utils/totp.js';
import { seal, open as unseal } from '../utils/secretBox.js';

// Kòd imèl: pi lajè pase koneksyon an (moun ka fè erè lè l ap tape), men limite.
const codeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { error: 'Twòp tantativ — tann kèk minit epi eseye ankò.' } });
const reqLang = (req) => String(req.headers['x-blic-lang'] || 'fr').slice(0, 2);

// Jwenn kont lan ak imèl OSWA nimewo telefòn.
async function findByIdentifier(raw) {
  const id = String(raw || '').trim();
  if (!id) return null;
  if (id.includes('@')) return prisma.user.findUnique({ where: { email: id.toLowerCase() } });
  return prisma.user.findUnique({ where: { phone: id } });
}

async function finishLogin(user, res) {
  if (!user.clientId) {
    const clientId = await generateUniqueClientId();
    user = await prisma.user.update({ where: { id: user.id }, data: { clientId } });
  }
  return res.json({ token: signToken(user), user: publicUser(user) });
}

export const authRouter = Router();

// Dire sesyon: kliyan 7 jou (Face ID / anprent rekonekte yo vit), ekip
// BLICPay (admin/ajan) 12 èdtan. `tv` = tokenVersion: lè li chanje (nouvo
// modpas, nouvo PIN, "dekonekte tout aparèy"), tout ansyen token yo tonbe.
export function signToken(user) {
  const staff = user.role === 'admin' || user.role === 'agent';
  return jwt.sign({ sub: user.id, role: user.role, tv: user.tokenVersion ?? 0 }, process.env.JWT_SECRET, {
    // Sit web: 2 jou (yon navigatè pi fasil pou lòt moun itilize); app: 7 jou.
    expiresIn: staff ? '12h' : currentClient() === 'web' ? '2d' : '7d',
  });
}

export function publicUser(user) {
  return {
    id: user.id,
    clientId: user.clientId,
    fullName: user.fullName,
    phone: user.phone,
    role: user.role,
    branch: user.branch,
    balance: user.balance,
    verified: user.verified,
    accountType: user.accountType ?? 'personal',
  };
}

// Kreye yon ID kliyan tankou "BP-482913", epi eseye ankò si li deja pran
// (ra, men posib ak jenerasyon aleatwa).
export async function generateUniqueClientId() {
  for (let i = 0; i < 5; i++) {
    const candidate = 'BP-' + Math.floor(100000 + Math.random() * 900000);
    const existing = await prisma.user.findUnique({ where: { clientId: candidate } });
    if (!existing) return candidate;
  }
  throw new Error('Nou pa t ka jenere yon ID kliyan inik.');
}

authRouter.post('/register', loginLimiter, async (req, res) => {
  const { phone, password } = req.body;

  if (!phone?.trim() || !password || password.length < 6) {
    return res.status(400).json({
      error: 'Non, nimewo telefòn, ak yon modpas (6+ karaktè) obligatwa.',
    });
  }

  // Enfòmasyon idantifikasyon kliyan (CIP) — obligatwa pou louvri yon kont.
  const profile = parseClientProfile(req.body);
  if (profile.error) return res.status(400).json({ error: profile.error });

  const existing = await prisma.user.findUnique({ where: { phone: phone.trim() } });
  if (existing) {
    return res.status(409).json({ error: 'Yon kont deja egziste ak nimewo sa a.' });
  }
  const emailTaken = await prisma.user.findUnique({ where: { email: profile.data.email } });
  if (emailTaken) {
    return res.status(409).json({ error: 'Yon kont deja itilize imèl sa a.' });
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const clientId = await generateUniqueClientId();
  const user = await prisma.user.create({
    data: { clientId, phone: phone.trim(), passwordHash, ...profile.data, preferredLang: reqLang(req) },
  });

  // Mod tès prive: kont lan kreye, men li pa ka antre jiskaske admin bay aksè.
  if (!hasAppAccess(user)) {
    sendWelcome('pending', user, reqLang(req));
    return res.status(403).json({ error: PRIVATE_BETA_MESSAGE, code: 'PRIVATE_BETA' });
  }
  // Konfime imèl la ak yon kòd anvan premye koneksyon an.
  if (otpApplies(user)) {
    try {
      const ch = await issueCode(user, 'verify_email', reqLang(req));
      return res.status(201).json({ otpRequired: true, challengeId: ch.id, email: maskEmail(user.email) });
    } catch {
      return res.status(502).json({ error: 'Nou pa t ka voye imèl la — eseye ankò nan kèk minit.' });
    }
  }
  res.status(201).json({ token: signToken(user), user: publicUser(user) });
});

// Rate-limite: pa plis pase 8 tantativ konneksyon pou menm IP la nan 15 min,
// pou anpeche yon atak fòs brit sou modpas kliyan yo.
authRouter.post('/login', loginLimiter, async (req, res) => {
  const { password, deviceId } = req.body;
  const identifier = req.body.identifier ?? req.body.phone;

  const user = await findByIdentifier(identifier);
  const valid = user && (await bcrypt.compare(String(password || ''), user.passwordHash));

  if (!valid) {
    return res.status(401).json({ error: 'Idantifyan oswa modpas la pa kòrèk.' });
  }
  if (user.blocked || user.deletedAt) {
    return res.status(403).json({ error: 'Kont sa a bloke. Kontakte sipò BLICPay.' });
  }
  if (!hasAppAccess(user)) {
    return res.status(403).json({ error: PRIVATE_BETA_MESSAGE, code: 'PRIVATE_BETA' });
  }

  // Ekip BLICPay ak doub verifikasyon aktive → kòd aplikasyon otantifikasyon an obligatwa.
  if (isStaff(user) && user.totpEnabledAt) {
    if (!req.body.totp) return res.json({ totpRequired: true });
    const step = verifyTotp(unseal(user.totpSecret), req.body.totp);
    if (step === null || (user.totpLastStep != null && step <= user.totpLastStep)) {
      return res.status(401).json({ error: 'Kòd aplikasyon otantifikasyon an pa kòrèk.', code: 'TOTP_WRONG', totpRequired: true });
    }
    await prisma.user.update({ where: { id: user.id }, data: { totpLastStep: step } });
  }

  // Nouvo aparèy → kòd pa imèl anvan nou bay aksè.
  if (otpApplies(user) && (isStaff(user) || !(await isTrustedDevice(user.id, deviceId)))) {
    try {
      const ch = await issueCode(user, user.emailVerifiedAt ? 'login' : 'verify_email', reqLang(req));
      return res.json({ otpRequired: true, challengeId: ch.id, email: maskEmail(user.email) });
    } catch {
      return res.status(502).json({ error: 'Nou pa t ka voye imèl la — eseye ankò nan kèk minit.' });
    }
  }
  return finishLogin(user, res);
});

// Kliyan an tape kòd li resevwa pa imèl → aparèy la vin "konfyans" epi li konekte.
authRouter.post('/login/verify', codeLimiter, async (req, res) => {
  const { challengeId, code, deviceId, deviceLabel } = req.body || {};
  const row = await prisma.emailCode.findUnique({ where: { id: String(challengeId || '') }, select: { purpose: true } });
  if (!row || !['login', 'verify_email'].includes(row.purpose)) return res.status(400).json({ error: 'Kòd sa a pa valab ankò — mande yon lòt.' });
  const r = await consumeCode(challengeId, code, row.purpose);
  if (r.error) return res.status(400).json({ error: r.error });
  const user = r.user;
  if (user.blocked || user.deletedAt) return res.status(403).json({ error: 'Kont sa a bloke. Kontakte sipò BLICPay.' });
  if (!hasAppAccess(user)) return res.status(403).json({ error: PRIVATE_BETA_MESSAGE, code: 'PRIVATE_BETA' });
  // Nouvo aparèy sou yon kont ki te deja gen lòt aparèy → peryòd prekosyon 24 è.
  const knownDevices = await prisma.trustedDevice.count({ where: { userId: user.id } });
  const alreadyTrusted = deviceId ? await prisma.trustedDevice.count({ where: { userId: user.id, deviceHash: hashDevice(deviceId) } }) : 0;
  await trustDevice(user.id, deviceId, deviceLabel);
  if (knownDevices > 0 && !alreadyTrusted) await startSecurityHold(user.id, 'new_device', reqLang(req));
  // Premye imèl konfime → imèl byenveni (yon sèl fwa).
  if (user.role === 'member' && !user.welcomeSentAt && (await sendWelcome('welcome', user, reqLang(req)))) {
    await prisma.user.update({ where: { id: user.id }, data: { welcomeSentAt: new Date() } }).catch(() => {});
  }
  return finishLogin(user, res);
});

authRouter.post('/code/resend', codeLimiter, async (req, res) => {
  const r = await resendCode(req.body?.challengeId, reqLang(req));
  if (r.error) return res.status(400).json({ error: r.error });
  res.json({ ok: true, challengeId: r.challengeId });
});

// MODPAS BLIYE — kòd pa imèl, answit nouvo modpas.
authRouter.post('/password/forgot', codeLimiter, async (req, res) => {
  const user = await findByIdentifier(req.body?.identifier);
  // Toujou menm repons — pa revele si yon kont egziste.
  const generic = { ok: true, challengeId: null, email: null };
  if (!user || !user.email || user.blocked || user.deletedAt) return res.json(generic);
  try {
    const ch = await issueCode(user, 'reset', reqLang(req));
    return res.json({ ok: true, challengeId: ch.id, email: maskEmail(user.email) });
  } catch {
    return res.status(502).json({ error: 'Nou pa t ka voye imèl la — eseye ankò nan kèk minit.' });
  }
});

authRouter.post('/password/reset', codeLimiter, async (req, res) => {
  const { challengeId, code, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 6) return res.status(400).json({ error: 'Nouvo modpas la dwe gen omwen 6 karaktè.' });
  const r = await consumeCode(challengeId, code, 'reset');
  if (r.error) return res.status(400).json({ error: r.error });
  const passwordHash = await bcrypt.hash(String(newPassword), 10);
  // Nouvo modpas → tout aparèy dwe konfime ankò.
  await prisma.$transaction([
    prisma.user.update({ where: { id: r.user.id }, data: { passwordHash, tokenVersion: { increment: 1 }, passwordChangedAt: new Date() } }),
    prisma.trustedDevice.deleteMany({ where: { userId: r.user.id } }),
    prisma.biometricKey.deleteMany({ where: { userId: r.user.id } }),
  ]);
  await startSecurityHold(r.user.id, 'password', reqLang(req));
  res.json({ ok: true });
});

// Nenpòt itilizatè ki konekte (kliyan, ajan, admin) chanje pwòp modpas li.
// Li dwe bay modpas AKTYÈL la kòm prèv — menm si yon moun ta jwenn yon
// telefòn ki toujou konekte, li pa ka chanje modpas la san l pa konnen l.
// Rate-limite menm jan ak koneksyon an pou anpeche divinasyon modpas aktyèl la.
authRouter.post('/change-password', loginLimiter, requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Modpas aktyèl la ak nouvo modpas la obligatwa.' });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'Nouvo modpas la dwe gen omwen 6 karaktè.' });
  }
  if (newPassword === currentPassword) {
    return res.status(400).json({ error: 'Nouvo modpas la dwe diferan de ansyen an.' });
  }

  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user) return res.status(404).json({ error: 'Kont lan pa jwenn.' });

  const valid = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!valid) {
    // 400 (pa 401) pou front-end lan pa konprann sa kòm yon sesyon ki ekspire.
    return res.status(400).json({ error: 'Modpas aktyèl la pa kòrèk.' });
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);
  // Nouvo modpas → tout LÒT sesyon yo fèmen (tokenVersion), aparèy sa a resevwa yon nouvo token.
  const updated = await prisma.user.update({ where: { id: user.id }, data: { passwordHash, tokenVersion: { increment: 1 }, passwordChangedAt: new Date() } });
  // Koneksyon biyometrik sou LÒT aparèy yo anile tou (aparèy sa a ka reaktive l).
  await prisma.biometricKey.deleteMany({ where: { userId: user.id, NOT: { deviceHash: hashDevice(req.body?.deviceId || '-') } } }).catch(() => {});
  await startSecurityHold(user.id, 'password', reqLang(req));
  res.json({ ok: true, token: signToken(updated) });
});

// Dekonekte TOUT aparèy (pa egzanp telefòn pèdi oswa vòlè). Aparèy sa a
// resevwa yon nouvo token pou l rete konekte.
authRouter.post('/logout-all', requireAuth, async (req, res) => {
  const updated = await prisma.user.update({ where: { id: req.user.id }, data: { tokenVersion: { increment: 1 } } });
  await prisma.biometricKey.deleteMany({ where: { userId: req.user.id, NOT: { deviceHash: hashDevice(req.body?.deviceId || '-') } } }).catch(() => {});
  res.json({ ok: true, token: signToken(updated) });
});

// Aparèy konfyans kliyan an (kote li konekte). `?deviceId=` make aparèy aktyèl la.
authRouter.get('/devices', requireAuth, async (req, res) => {
  const here = req.query.deviceId ? hashDevice(String(req.query.deviceId)) : null;
  const [devices, bio] = await Promise.all([
    prisma.trustedDevice.findMany({ where: { userId: req.user.id }, orderBy: { lastUsedAt: 'desc' } }),
    prisma.biometricKey.findMany({ where: { userId: req.user.id }, select: { deviceHash: true } }),
  ]);
  const bioSet = new Set(bio.map((b) => b.deviceHash));
  res.json({
    devices: devices.map((d) => ({
      id: d.id, label: d.label || null, createdAt: d.createdAt, lastUsedAt: d.lastUsedAt,
      current: here === d.deviceHash, biometric: bioSet.has(d.deviceHash),
    })),
  });
});

// Retire yon aparèy: li pa konfyans ankò (pwochen koneksyon mande kòd imèl),
// koneksyon biyometrik li anile, epi TOUT lòt sesyon yo fèmen — aparèy kote
// kliyan an ye a resevwa yon nouvo token pou l rete konekte.
authRouter.post('/devices/:id/remove', requireAuth, async (req, res) => {
  const d = await prisma.trustedDevice.findFirst({ where: { id: req.params.id, userId: req.user.id } });
  if (!d) return res.status(404).json({ error: 'Aparèy sa a pa jwenn.' });
  const here = req.body?.deviceId ? hashDevice(String(req.body.deviceId)) : null;
  if (here && here === d.deviceHash) return res.status(400).json({ error: 'Ou pa ka retire aparèy w ap itilize a.' });
  const [, , updated] = await prisma.$transaction([
    prisma.trustedDevice.delete({ where: { id: d.id } }),
    prisma.biometricKey.deleteMany({ where: { userId: req.user.id, deviceHash: d.deviceHash } }),
    prisma.user.update({ where: { id: req.user.id }, data: { tokenVersion: { increment: 1 } } }),
  ]);
  res.json({ ok: true, token: signToken(updated) });
});

// ---------------------------------------------------------------------------
// KONEKSYON BIYOMETRIK (Face ID sou iPhone, anprent / vizaj sou Android)
// ---------------------------------------------------------------------------
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const bioLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: { error: 'Twòp tantativ — tann kèk minit epi eseye ankò.' } });

// Aktive: kliyan an deja konekte (epi li fèk pase Face ID / anprent sou telefòn nan).
authRouter.post('/biometric/enroll', bioLimiter, requireAuth, async (req, res) => {
  const deviceId = String(req.body?.deviceId || '');
  if (deviceId.length < 8) return res.status(400).json({ error: 'Aparèy la pa idantifye.' });
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user) return res.status(404).json({ error: 'Kont lan pa jwenn.' });
  if (isStaff(user)) return res.status(403).json({ error: 'Kont ekip BLICPay yo dwe konekte ak modpas + kòd imèl.' });
  const secret = crypto.randomBytes(32).toString('base64url');
  const deviceHash = hashDevice(deviceId);
  const label = req.body?.label ? String(req.body.label).slice(0, 80) : null;
  const key = await prisma.biometricKey.upsert({
    where: { userId_deviceHash: { userId: user.id, deviceHash } },
    create: { userId: user.id, deviceHash, secretHash: sha(secret), label },
    update: { secretHash: sha(secret), label, lastUsedAt: new Date() },
  });
  await trustDevice(user.id, deviceId, label).catch(() => {});
  res.json({ keyId: key.id, secret });
});

// Konekte: telefòn nan voye kle a (li jwenn li sèlman apre Face ID / anprent).
authRouter.post('/biometric/login', bioLimiter, async (req, res) => {
  const { keyId, secret, deviceId } = req.body || {};
  const key = keyId ? await prisma.biometricKey.findUnique({ where: { id: String(keyId) }, include: { user: true } }) : null;
  const ok = key && deviceId && key.deviceHash === hashDevice(deviceId)
    && crypto.timingSafeEqual(Buffer.from(key.secretHash), Buffer.from(sha(secret || '')));
  if (!ok) return res.status(401).json({ error: 'Koneksyon biyometrik la pa valab ankò — konekte ak modpas ou.', code: 'BIO_INVALID' });
  const user = key.user;
  if (user.blocked || user.deletedAt) return res.status(403).json({ error: 'Kont sa a bloke. Kontakte sipò BLICPay.' });
  if (isStaff(user)) return res.status(403).json({ error: 'Kont ekip BLICPay yo dwe konekte ak modpas + kòd imèl.' });
  if (!hasAppAccess(user)) return res.status(403).json({ error: PRIVATE_BETA_MESSAGE, code: 'PRIVATE_BETA' });
  await prisma.biometricKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
  return finishLogin(user, res);
});

// Dezaktive sou aparèy sa a.
authRouter.post('/biometric/disable', requireAuth, async (req, res) => {
  const deviceId = String(req.body?.deviceId || '');
  await prisma.biometricKey.deleteMany({ where: { userId: req.user.id, deviceHash: hashDevice(deviceId) } });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// SEKIRITE KONT — imèl (pou kòd koneksyon yo). Itil sitou pou admin/ajan yo.
// ---------------------------------------------------------------------------
authRouter.get('/me/security', requireAuth, async (req, res) => {
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { email: true, emailVerifiedAt: true, role: true, totpEnabledAt: true } });
  res.json({ email: u?.email ?? null, emailVerified: !!u?.emailVerifiedAt, otpActive: otpApplies(u), everyLogin: isStaff(u), totpEnabled: !!u?.totpEnabledAt });
});

// ---------------------------------------------------------------------------
// DOUB VERIFIKASYON (aplikasyon otantifikasyon) — ekip BLICPay (admin/ajan).
// ---------------------------------------------------------------------------
// 1) Kòmanse: modpas obligatwa → sekrè + lyen otpauth (pou QR kòd la).
authRouter.post('/totp/setup', loginLimiter, requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user || !isStaff(user)) return res.status(403).json({ error: 'Aksè refize — sa se pou admin oswa ajan sèlman.' });
  if (!(await bcrypt.compare(String(req.body?.password || ''), user.passwordHash))) return res.status(400).json({ error: 'Modpas aktyèl la pa kòrèk.' });
  const secret = newTotpSecret();
  await prisma.user.update({ where: { id: user.id }, data: { totpPendingSecret: seal(secret) } });
  res.json({ secret, otpauth: otpauthUrl(secret, user.email || user.phone) });
});

// 2) Konfime ak premye kòd 6 chif la → doub verifikasyon aktive.
authRouter.post('/totp/enable', loginLimiter, requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  const secret = user?.totpPendingSecret ? unseal(user.totpPendingSecret) : null;
  const step = secret ? verifyTotp(secret, req.body?.code) : null;
  if (step === null) return res.status(400).json({ error: 'Kòd aplikasyon otantifikasyon an pa kòrèk.' });
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { totpSecret: seal(secret), totpPendingSecret: null, totpEnabledAt: new Date(), totpLastStep: step, tokenVersion: { increment: 1 } },
  });
  res.json({ ok: true, token: signToken(updated) });
});

// 3) Dezaktive: modpas + kòd aktyèl la.
authRouter.post('/totp/disable', loginLimiter, requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user?.totpEnabledAt) return res.json({ ok: true });
  if (!(await bcrypt.compare(String(req.body?.password || ''), user.passwordHash))) return res.status(400).json({ error: 'Modpas aktyèl la pa kòrèk.' });
  if (verifyTotp(unseal(user.totpSecret), req.body?.code) === null) return res.status(400).json({ error: 'Kòd aplikasyon otantifikasyon an pa kòrèk.' });
  await prisma.user.update({ where: { id: user.id }, data: { totpSecret: null, totpPendingSecret: null, totpEnabledAt: null, totpLastStep: null } });
  res.json({ ok: true });
});

authRouter.post('/me/email', codeLimiter, requireAuth, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'Imèl la pa valab.' });
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user || !(await bcrypt.compare(String(req.body?.password || ''), user.passwordHash))) {
    return res.status(400).json({ error: 'Modpas aktyèl la pa kòrèk.' });
  }
  const taken = await prisma.user.findUnique({ where: { email } });
  if (taken && taken.id !== user.id) return res.status(409).json({ error: 'Yon kont deja itilize imèl sa a.' });
  const updated = await prisma.user.update({ where: { id: user.id }, data: { pendingEmail: email } });
  try {
    const ch = await issueCode(updated, 'change_email', reqLang(req), email);
    res.json({ ok: true, challengeId: ch.id, email: maskEmail(email) });
  } catch {
    res.status(502).json({ error: 'Nou pa t ka voye imèl la — eseye ankò nan kèk minit.' });
  }
});

authRouter.post('/me/email/verify', codeLimiter, requireAuth, async (req, res) => {
  const r = await consumeCode(req.body?.challengeId, req.body?.code, 'change_email');
  if (r.error) return res.status(400).json({ error: r.error });
  if (r.user.id !== req.user.id || !r.user.pendingEmail) return res.status(400).json({ error: 'Kòd sa a pa valab ankò — mande yon lòt.' });
  const taken = await prisma.user.findUnique({ where: { email: r.user.pendingEmail } });
  if (taken && taken.id !== r.user.id) return res.status(409).json({ error: 'Yon kont deja itilize imèl sa a.' });
  const u = await prisma.user.update({ where: { id: r.user.id }, data: { email: r.user.pendingEmail, pendingEmail: null, emailVerifiedAt: new Date() } });
  await startSecurityHold(u.id, 'email', reqLang(req));
  res.json({ ok: true, email: u.email });
});
