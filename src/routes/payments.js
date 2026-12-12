import { Router } from 'express';
import { notifyUser } from '../utils/notify.js';
import { assertOutgoing, isOutgoingBlocked } from '../utils/securityHold.js';
import { requirePin } from '../utils/pinGuard.js';
import { isSafeWebhookUrl } from '../utils/safeUrl.js';
import { prisma } from '../utils/db.js';
import { requireAuth, requireMerchantSecretKey } from '../middleware/auth.js';

export const paymentsRouter = Router();

// --- Called from the MERCHANT's own server, using their secret key ---
// This is step 1 of a checkout: the merchant's backend asks BLICPay to
// create a payment request for the amount the customer needs to pay, and
// gets back a checkoutUrl to redirect/open for the customer.
paymentsRouter.post('/', requireMerchantSecretKey, async (req, res) => {
  const merchant = await prisma.merchant.findUnique({ where: { secretKey: req.providedSecretKey } });
  if (!merchant) {
    return res.status(401).json({ error: 'Kle sekrè a pa valab.' });
  }

  const { amount, reference, description } = req.body;
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Montan an pa valab.' });
  }
  if (!reference?.trim()) {
    return res.status(400).json({ error: 'Yon referans obligatwa.' });
  }

  const payment = await prisma.paymentRequest.create({
    data: {
      merchantId: merchant.id,
      amount: Math.round(numericAmount),
      reference: reference.trim(),
      description: description?.trim(),
    },
  });

  // CHECKOUT_BASE_URL should point at wherever blicpay-checkout is hosted
  // once deployed (see README) — falls back to a placeholder for local dev.
  const checkoutBase = process.env.CHECKOUT_BASE_URL || 'https://checkout.blicpay.example.com';

  res.status(201).json({
    paymentId: payment.id,
    checkoutUrl: `${checkoutBase}/${payment.id}`,
    status: payment.status,
  });
});

// --- Called by the CHECKOUT PAGE (public — no secret key) to display
// what the customer is paying for. Only exposes non-sensitive fields. ---
paymentsRouter.get('/:id', async (req, res) => {
  const payment = await prisma.paymentRequest.findUnique({
    where: { id: req.params.id },
    include: { merchant: { select: { businessName: true } } },
  });
  if (!payment) return res.status(404).json({ error: 'Peman sa a pa jwenn.' });

  res.json({
    id: payment.id,
    amount: payment.amount,
    currency: payment.currency,
    description: payment.description,
    status: payment.status,
    businessName: payment.merchant.businessName,
  });
});

// --- Called from the BLICPay CLIENT APP once a logged-in user confirms
// the payment on the checkout page. Deducts their balance, credits the
// merchant, and (best-effort) pings the merchant's webhook. ---
paymentsRouter.post('/:id/pay', requireAuth, async (req, res) => {
  const payment = await prisma.paymentRequest.findUnique({
    where: { id: req.params.id },
    include: { merchant: true },
  });
  if (!payment) return res.status(404).json({ error: 'Peman sa a pa jwenn.' });
  if (payment.status !== 'pending') {
    return res.status(409).json({ error: 'Peman sa a deja trete.' });
  }

  // PIN lan verifye pa sèvè a.
  if (!(await requirePin(req, res, req.body?.pin))) return;

  // Tout operasyon an atomik: peman an pa ka peye de fwa (de demann an menm
  // tan), e balans kliyan an pa ka desann anba 0.
  let updatedPayment;
  try {
    updatedPayment = await prisma.$transaction(async (tx) => {
      const claimed = await tx.paymentRequest.updateMany({
        where: { id: payment.id, status: 'pending' },
        data: { status: 'paid', paidAt: new Date(), payerUserId: req.user.id },
      });
      if (claimed.count !== 1) throw Object.assign(new Error('Peman sa a deja trete.'), { http: 409 });
      const debited = await tx.user.updateMany({
        where: { id: req.user.id, balance: { gte: payment.amount } },
        data: { balance: { decrement: payment.amount } },
      });
      if (debited.count !== 1) throw Object.assign(new Error('Ou pa gen ase lajan pou peman sa a.'), { http: 400 });
      // Peman sa a deja konte nan total la (paidAt mete pi wo) → montan 0 isit la.
      await assertOutgoing(req.user.id, 0, { db: tx });
      await tx.merchant.update({ where: { id: payment.merchantId }, data: { balance: { increment: payment.amount } } });
      return tx.paymentRequest.findUnique({ where: { id: payment.id } });
    });
  } catch (err) {
    if (isOutgoingBlocked(err)) return res.status(err.http).json(err.payload);
    if (err.http) return res.status(err.http).json({ error: err.message });
    console.error('payment pay', err.message);
    return res.status(500).json({ error: 'Peman an pa t pase — eseye ankò.' });
  }

  // Best-effort webhook — a slow or dead merchant endpoint should never
  // block the payment itself, so this never throws back to the client.
  if (payment.merchant.webhookUrl && isSafeWebhookUrl(payment.merchant.webhookUrl)) {
    fetch(payment.merchant.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'payment.paid',
        paymentId: payment.id,
        reference: payment.reference,
        amount: payment.amount,
        currency: payment.currency,
      }),
    }).catch(() => {});
  }

  notifyUser(req.user.id, { title: 'Peman fèt', body: `Ou peye ${payment.amount.toLocaleString('fr-FR')} HTG bay ${payment.merchant.businessName || 'yon machann'}.`, type: 'general' }).catch(() => {});
  res.json({ ok: true, status: updatedPayment.status });
});
