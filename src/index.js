import { chatRouter, adminChatRouter } from './routes/chat.js';
import { businessLeadsRouter, adminBusinessLeadsRouter } from './routes/businessLeads.js';
import 'dotenv/config';
import express from 'express';
// Fè erè nan wout async yo ale nan handler erè a olye yo kraze tout sèvè a.
import 'express-async-errors';
import helmet from 'helmet';
import cors from 'cors';
import { authRouter } from './routes/auth.js';
import { walletRouter } from './routes/wallet.js';
import { depositsRouter } from './routes/deposits.js';
import { moncashRouter } from './routes/moncashDeposits.js';
import { natcashManualRouter } from './routes/natcashManualDeposit.js';
import { branchesRouter } from './routes/branches.js';
import { withdrawalsRouter } from './routes/withdrawals.js';
import { transfersRouter } from './routes/transfers.js';
import { kycRouter } from './routes/kyc.js';
import { kycDiditRouter } from './routes/kycDidit.js';
import { verificationRequestsRouter } from './routes/verificationRequests.js';
import { adminVerificationRequestsRouter } from './routes/adminVerificationRequests.js';
import { supportRouter } from './routes/support.js';
import { adminSupportRouter } from './routes/adminSupport.js';
import { notificationsRouter } from './routes/notifications.js';
import { adminRouter } from './routes/admin.js';
import { pinRouter } from './routes/pin.js';
import { merchantAuthRouter } from './routes/merchantAuth.js';
import { merchantRouter } from './routes/merchant.js';
import { paymentsRouter } from './routes/payments.js';
import { translateResponses } from './utils/i18n.js';
import { profileRouter } from './routes/profile.js';
import { businessRouter, adminBusinessRouter } from './routes/business.js';
import { complianceRouter } from './routes/compliance.js';
import { servicesRouter, adminServicesRouter } from './routes/services.js';
import { auditMiddleware, loginAuditMiddleware } from './utils/audit.js';
import { refundLegacySavings } from './utils/legacySavings.js';
import { freezeMiddleware } from './utils/opsFreeze.js';
import { requestContextMiddleware } from './utils/requestContext.js';
import { reportError } from './utils/errorAlerts.js';
import { prisma } from './utils/db.js';
import { encryptExistingDocs } from './utils/encryptExistingDocs.js';
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Railway mete app la dèyè yon pwoksi — san sa, express-rate-limit plante
// Headers sekirite estanda (HSTS, nosniff, frame-deny, elatriye). Imaj/dokiman
// yo ka chaje sou lòt domèn BLICPay yo (admin, sit la) → cross-origin.
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: (process.env.CORS_ORIGIN || '').split(',') }));
app.use(express.json({ limit: '10mb' })); // 10mb pou akomode foto dokiman KYC yo
// Tradui erè + notifikasyon yo an Fransè/Anglè selon header X-BLIC-Lang (default Kreyòl).
app.use(translateResponses);
app.get('/health', (req, res) => res.json({ ok: true }));
// Pou siveyans (UptimeRobot, Better Stack…): verifye baz done a reponn tou.
app.get('/health/deep', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ ok: true, db: true });
  } catch {
    res.status(503).json({ ok: false, db: false });
  }
});
// Jounal odit: chak aksyon admin/ajan + koneksyon admin/ajan yo.
app.use('/auth/login', loginAuditMiddleware);
app.use('/admin', auditMiddleware);
// Bouton "tout jele": bloke operasyon lajan yo lè admin aktive l.
app.use(freezeMiddleware);
app.use(requestContextMiddleware);
// Sòl, objektif (BLIC Depo), prè ak pòch yo RETIRE nan BLICPay — wout yo fèmen nèt
// (kliyan + admin). Done yo rete nan baz la (pa efase), pou yon sit apa pita.
const RETIRED = ['/goals', '/loans', '/pockets', '/sol', '/admin/sol', '/admin/loans', '/admin/goals', '/admin/pockets'];
app.use(RETIRED, (req, res) => res.status(410).json({ error: 'Sèvis sa a pa disponib sou BLICPay ankò.', code: 'SERVICE_RETIRED' }));
app.use('/auth', authRouter);
app.use('/wallet', walletRouter);
app.use('/deposits', depositsRouter);
app.use('/deposits/moncash', moncashRouter);
app.use('/deposits/natcash', natcashManualRouter);
app.use('/branches', branchesRouter);
app.use('/withdrawals', withdrawalsRouter);
app.use('/transfers', transfersRouter);
app.use('/kyc', kycRouter);
app.use('/kyc/didit', kycDiditRouter);
app.use('/verification-requests', verificationRequestsRouter);
app.use('/admin', adminVerificationRequestsRouter);
app.use('/support', supportRouter);
app.use('/admin', adminSupportRouter);
app.use('/business-leads', businessLeadsRouter);
app.use('/chat', chatRouter);
app.use('/admin', adminChatRouter);
app.use('/admin', adminBusinessLeadsRouter);
app.use('/notifications', notificationsRouter);
app.use('/pin', pinRouter);
app.use('/admin', complianceRouter);
app.use('/admin', adminServicesRouter);
app.use('/admin', adminBusinessRouter);
app.use('/admin', adminRouter);
app.use('/merchant/auth', merchantAuthRouter);
app.use('/merchant', merchantRouter);
app.use('/payments', paymentsRouter);
app.use('/profile', profileRouter);
app.use('/business', businessRouter);
app.use('/services', servicesRouter);
// Catch-all error handler — keeps unexpected errors from leaking stack
// traces to clients while still logging them for you to debug.
app.use((err, req, res, next) => {
  console.error(err);
  reportError(err, `${req.method} ${req.path}`);
  res.status(500).json({ error: 'Yon bagay pa mache — eseye ankò pita.' });
});
// Pa janm kite yon erè ki pa kenbe fèmen API a pou tout moun.
process.on('unhandledRejection', (e) => { console.error('unhandledRejection', e); reportError(e, 'unhandledRejection'); });
const port = process.env.PORT || 4000;
app.listen(port, () => {
  console.log(`BLICPay API ap kouri sou pò ${port}`);
  // Remèt nan balans prensipal la nenpòt lajan ki ta rete nan yon pòch/objektif (sèvis retire).
  setTimeout(() => refundLegacySavings(), 5000);
  // Chifre dokiman ki te deja nan baz la an klè (yon fwa, idanpotan).
  setTimeout(() => encryptExistingDocs(), 15000);
});
