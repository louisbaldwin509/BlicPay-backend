import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { prisma } from '../utils/db.js';
import { requireAuth, requireVerified, requireAdmin } from '../middleware/auth.js';
import { getUsdHtgRate } from '../utils/fxRate.js';
import { notifyUser, notifyAdmins } from '../utils/notify.js';
import {
  ReloadlyError,
  isSandbox,
  normalizeHaitiPhone,
  detectOperator,
  getOperator,
  sendTopup,
  getTopupStatus,
  findTopupByCustomId,
  getAccountBalance,
  listGiftCardProducts,
  searchGiftCardProducts,
  getGiftCardProduct,
  orderGiftCard,
  getGiftCardCodes,
  findGiftCardByCustomId,
} from '../utils/reloadly.js';
import {
  quoteAirtime,
  quoteGiftCard,
  ruleForProduct,
  GIFT_CARD_RULES,
  giftCardDenominations,
  isValidDenomination,
  setFundingPct,
} from '../utils/servicesPricing.js';

// Sèvis BLICPay: rechaj telefòn (Digicel/Natcom) + kat kado (Amazon, eBay, Netflix).
// Kliyan an peye ak balans BLICPay li (HTG). Lajan an retire ANVAN apèl
// Reloadly a; si Reloadly refize, li ranbouse otomatikman.
import { spendableUsd, canCover, consume, alertLow } from '../utils/reloadlyFloat.js';

import { seal, open as unseal } from '../utils/secretBox.js';

// ---------- Paramèt (pause + limit pa jou) ----------
let settingsCache = { at: 0, v: null };
async function serviceSettings({ fresh = false } = {}) {
  if (!fresh && settingsCache.v && Date.now() - settingsCache.at < 30_000) return settingsCache.v;
  const row = await prisma.serviceSetting.findUnique({ where: { id: 'main' } }).catch(() => null);
  const v = { enabled: row?.enabled ?? true, dailyLimitUsd: row?.dailyLimitUsd ?? 500, giftLimitUsd: row?.giftLimitUsd ?? 200, fundingPct: row?.fundingPct ?? 2 };
  setFundingPct(v.fundingPct);
  settingsCache = { at: Date.now(), v };
  return v;
}
const DAY = 24 * 60 * 60 * 1000;
// Kantite kliyan an depanse sou 24 è (kòmand ki pa ranbouse), an USD:
//   totalUsd = tout sa li peye (rechaj + kat), konvèti ak to chak kòmand
//   giftUsd  = valè kat kado li achte
async function spentLast24h(db, userId) {
  const rows = await db.serviceOrder.findMany({
    where: { userId, status: { not: 'refunded' }, createdAt: { gte: new Date(Date.now() - DAY) } },
    select: { kind: true, totalHtg: true, fxRate: true, faceValueUsd: true },
  });
  return rows.reduce((a, o) => ({
    totalUsd: a.totalUsd + (o.fxRate ? o.totalHtg / o.fxRate : 0),
    giftUsd: a.giftUsd + (o.kind === 'giftcard' ? o.faceValueUsd || 0 : 0),
  }), { totalUsd: 0, giftUsd: 0 });
}
const r2 = (n) => Math.max(0, Math.floor(n * 100) / 100);
const PAUSED = { error: 'Sèvis sa a pa disponib pou kounye a. Eseye ankò pita.', code: 'PAUSED' };

const UNAVAILABLE = { error: 'Sèvis sa a pa disponib pou montan sa a kounye a. Eseye yon montan pi piti oswa retounen pita.', code: 'UNAVAILABLE' };

export const servicesRouter = Router();
export const adminServicesRouter = Router();

servicesRouter.use(requireAuth);

// ---------- Aksè (mòd tès) ----------
// Tank SERVICES_OPEN pa "true" sou Railway, se SÈLMAN admin, ajan ak kont
// "betaAccess" ki ka wè / itilize Sèvis yo. Konsa, an mòd tès (sandbox),
// okenn vrè kliyan pa ka peye pou yon fo kat oswa yon fo rechaj.
const servicesOpen = () => String(process.env.SERVICES_OPEN || '').toLowerCase() === 'true';
async function canUseServices(userId, role) {
  if (servicesOpen()) return true;
  if (role === 'admin' || role === 'agent') return true;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, betaAccess: true } });
  return u?.role === 'admin' || u?.role === 'agent' || !!u?.betaAccess;
}
servicesRouter.get('/access', async (req, res) => {
  res.json({ allowed: await canUseServices(req.user.id, req.user.role), open: servicesOpen(), sandbox: isSandbox });
});
servicesRouter.use(async (req, res, next) => {
  try {
    if (await canUseServices(req.user.id, req.user.role)) return next();
    return res.status(403).json({ error: 'Sèvis sa a poko disponib.', code: 'SERVICES_CLOSED' });
  } catch { return res.status(500).json({ error: 'Erè. Eseye ankò.' }); }
});

// ---------- Itilitè ----------

async function checkPin(userId, pin) {
  if (!pin || !/^\d{4}$/.test(String(pin))) return 'Kòd PIN 4 chif la obligatwa.';
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { pinHash: true } });
  if (!user?.pinHash) return 'Ou dwe kreye yon kòd PIN anvan.';
  if (!(await bcrypt.compare(String(pin), user.pinHash))) return 'Kòd PIN la pa kòrèk.';
  return null;
}

// Retire lajan an + kreye kòmand lan nan yon sèl operasyon atomik.
async function debitAndCreateOrder(userId, data) {
  return prisma.$transaction(async (tx) => {
    const upd = await tx.user.updateMany({
      where: { id: userId, balance: { gte: data.totalHtg } },
      data: { balance: { decrement: data.totalHtg } },
    });
    if (upd.count === 0) throw new Error('INSUFFICIENT_BALANCE');
    // Limit pa jou: tcheke APRE nou bloke liy kliyan an pou de acha an menm tan pa depase l
    const { dailyLimitUsd, giftLimitUsd } = await serviceSettings();
    const used = await spentLast24h(tx, userId);
    const thisUsd = data.fxRate ? data.totalHtg / data.fxRate : 0;
    if (dailyLimitUsd > 0 && used.totalUsd + thisUsd > dailyLimitUsd + 0.01) throw new Error('DAILY_LIMIT');
    if (data.kind === 'giftcard' && giftLimitUsd > 0 && used.giftUsd + (data.faceValueUsd || 0) > giftLimitUsd + 0.001) throw new Error('GIFT_LIMIT');
    return tx.serviceOrder.create({ data: { userId, status: 'processing', ...data } });
  });
}

// Ranbouse kliyan an (yon sèl fwa — kondisyon sou estati a anpeche doub ranbousman).
async function refundOrder(order, reason) {
  return prisma.$transaction(async (tx) => {
    const upd = await tx.serviceOrder.updateMany({
      where: { id: order.id, status: 'processing' },
      data: { status: 'refunded', errorMessage: reason?.slice(0, 500) || null, refundedAt: new Date() },
    });
    if (upd.count === 0) return false;
    await tx.user.update({ where: { id: order.userId }, data: { balance: { increment: order.totalHtg } } });
    return true;
  });
}

function publicOrder(o, { withCode = false } = {}) {
  return {
    id: o.id,
    kind: o.kind,
    status: o.status,
    productName: o.productName,
    operatorName: o.operatorName,
    recipientPhone: o.recipientPhone,
    amountHtg: o.amountHtg,
    faceValueUsd: o.faceValueUsd,
    feeHtg: o.feeHtg,
    totalHtg: o.totalHtg,
    createdAt: o.createdAt,
    ...(withCode ? { cardNumber: unseal(o.cardNumber), pinCode: unseal(o.pinCode), redeemInstructions: o.redeemInstructions } : {}),
  };
}

function airtimeOptions(op) {
  const supportsLocal = Boolean(op.supportsLocalAmounts);
  const fx = Number(op.fx?.rate) || null;
  if (op.denominationType === 'FIXED') {
    const values = supportsLocal && op.localFixedAmounts?.length
      ? op.localFixedAmounts.map(Number)
      : (op.fixedAmounts || []).map((usd) => Math.round(Number(usd) * fx));
    return { type: 'FIXED', values, supportsLocal };
  }
  const min = supportsLocal && op.localMinAmount ? Number(op.localMinAmount) : Math.ceil(Number(op.minAmount) * fx);
  const max = supportsLocal && op.localMaxAmount ? Number(op.localMaxAmount) : Math.floor(Number(op.maxAmount) * fx);
  return { type: 'RANGE', min, max, supportsLocal };
}

function providerMessage(err) {
  return err instanceof ReloadlyError ? err.message : 'Erè enkoni';
}

// Tcheke limit yo deja nan etap pri a pou kliyan an pa rive jis nan PIN pou l refize
async function limitProblem(userId, { totalHtg, fxRate, giftUsd = 0 }) {
  const { dailyLimitUsd, giftLimitUsd } = await serviceSettings();
  const used = await spentLast24h(prisma, userId);
  if (giftUsd && giftLimitUsd > 0 && used.giftUsd + giftUsd > giftLimitUsd + 0.001) return dailyLimitError(userId, 'GIFT_LIMIT');
  if (dailyLimitUsd > 0 && fxRate && used.totalUsd + totalHtg / fxRate > dailyLimitUsd + 0.01) return dailyLimitError(userId, 'DAILY_LIMIT');
  return null;
}

async function dailyLimitError(userId, code) {
  const { dailyLimitUsd, giftLimitUsd } = await serviceSettings();
  const used = await spentLast24h(prisma, userId);
  if (code === 'GIFT_LIMIT') {
    const left = r2(giftLimitUsd - used.giftUsd);
    return { error: `Limit kat kado a se $${giftLimitUsd} pa 24 è. Ou ka achte ankò pou $${left} kounye a.`, code, remainingUsd: left };
  }
  const left = r2(dailyLimitUsd - used.totalUsd);
  return { error: `Limit rechaj ak kat kado a se $${dailyLimitUsd} pa 24 è. Ou ka depanse ankò anviwon $${left} kounye a.`, code: 'DAILY_LIMIT', remainingUsd: left };
}

// GET /services/limits → limit kliyan an (pou app la ka montre l)
servicesRouter.get('/limits', async (req, res) => {
  const st = await serviceSettings();
  const used = await spentLast24h(prisma, req.user.id);
  res.json({ enabled: st.enabled, dailyLimitUsd: st.dailyLimitUsd, giftLimitUsd: st.giftLimitUsd, usedUsd: r2(used.totalUsd), giftUsedUsd: r2(used.giftUsd), remainingUsd: r2(st.dailyLimitUsd - used.totalUsd), giftRemainingUsd: r2(Math.min(st.giftLimitUsd - used.giftUsd, st.dailyLimitUsd - used.totalUsd)) });
});

// ---------- Rechaj telefòn ----------

// GET /services/airtime/detect?phone=3712xxxx → operatè + montan posib.
servicesRouter.get('/airtime/detect', async (req, res) => {
  const phone = normalizeHaitiPhone(req.query.phone);
  if (!phone) return res.status(400).json({ error: 'Antre yon nimewo Ayiti 8 chif.' });
  try {
    const paused = !(await serviceSettings()).enabled;
    const op = await detectOperator(phone);
    const { rate } = await getUsdHtgRate();
    const opts = airtimeOptions(op);
    const spend = await spendableUsd();
    const costOf = (htg) => quoteAirtime({ operator: op, amountHtg: htg, usdHtg: rate }).costUsd;
    if (opts.type === 'FIXED') {
      opts.unavailable = opts.values.filter((v) => !canCover(spend, costOf(v)));
    } else if (spend == null) {
      opts.maxAvailable = 0;
    } else {
      // pi gwo montan kont lan ka kouvri (pa depase max operatè a)
      const perHtg = costOf(1000) / 1000;
      opts.maxAvailable = Math.min(opts.max, Math.floor(spend / 1.02 / perHtg));
    }
    const available = !paused && (opts.type === 'FIXED' ? opts.unavailable.length < opts.values.length : opts.maxAvailable >= opts.min);
    if (!available && !paused) alertLow('Yon kliyan pa t ka fè yon rechaj paske kont Reloadly la pa gen ase lajan.');
    const sample = opts.type === 'FIXED' ? opts.values[0] : Math.max(opts.min, 100);
    res.json({
      phone,
      available,
      operator: { id: op.operatorId ?? op.id, name: op.name, logo: op.logoUrls?.[0] || null },
      options: opts,
      exampleQuote: sample ? quoteAirtime({ operator: op, amountHtg: sample, usdHtg: rate }) : null,
    });
  } catch (err) {
    console.error('airtime detect', err.message);
    res.status(400).json({ error: 'Nou pa rive idantifye operatè nimewo sa a.' });
  }
});

// POST /services/airtime/quote { operatorId, amountHtg }
servicesRouter.post('/airtime/quote', async (req, res) => {
  if (!(await serviceSettings()).enabled) return res.status(503).json(PAUSED);
  const amountHtg = Math.round(Number(req.body.amountHtg));
  if (!Number.isFinite(amountHtg) || amountHtg <= 0) return res.status(400).json({ error: 'Montan an pa valab.' });
  try {
    const op = await getOperator(req.body.operatorId);
    const opts = airtimeOptions(op);
    if (opts.type === 'RANGE' && (amountHtg < opts.min || amountHtg > opts.max)) {
      return res.status(400).json({ error: `Montan an dwe ant ${opts.min} ak ${opts.max} HTG.` });
    }
    if (opts.type === 'FIXED' && !opts.values.includes(amountHtg)) {
      return res.status(400).json({ error: 'Chwazi youn nan montan yo pwopoze yo.' });
    }
    const { rate } = await getUsdHtgRate();
    const q = quoteAirtime({ operator: op, amountHtg, usdHtg: rate });
    if (!canCover(await spendableUsd(), q.costUsd)) return res.status(409).json(UNAVAILABLE);
    const lim = await limitProblem(req.user.id, { totalHtg: q.totalHtg, fxRate: rate });
    if (lim) return res.status(400).json(lim);
    res.json({ quote: q });
  } catch (err) {
    console.error('airtime quote', err.message);
    res.status(502).json({ error: 'Sèvis rechaj la pa disponib kounye a.' });
  }
});

// POST /services/airtime { phone, operatorId, amountHtg, pin }
servicesRouter.post('/airtime', requireVerified, async (req, res) => {
  if (!(await serviceSettings({ fresh: true })).enabled) return res.status(503).json(PAUSED);
  const phone = normalizeHaitiPhone(req.body.phone);
  const amountHtg = Math.round(Number(req.body.amountHtg));
  if (!phone) return res.status(400).json({ error: 'Antre yon nimewo Ayiti 8 chif.' });
  if (!Number.isFinite(amountHtg) || amountHtg <= 0) return res.status(400).json({ error: 'Montan an pa valab.' });
  const pinError = await checkPin(req.user.id, req.body.pin);
  if (pinError) return res.status(401).json({ error: pinError });

  let op;
  let quote;
  try {
    op = await getOperator(req.body.operatorId);
    const opts = airtimeOptions(op);
    if (opts.type === 'RANGE' && (amountHtg < opts.min || amountHtg > opts.max)) {
      return res.status(400).json({ error: `Montan an dwe ant ${opts.min} ak ${opts.max} HTG.` });
    }
    if (opts.type === 'FIXED' && !opts.values.includes(amountHtg)) {
      return res.status(400).json({ error: 'Chwazi youn nan montan yo pwopoze yo.' });
    }
    const { rate } = await getUsdHtgRate();
    quote = { ...quoteAirtime({ operator: op, amountHtg, usdHtg: rate }), rate, supportsLocal: opts.supportsLocal };
    if (!canCover(await spendableUsd({ fresh: true }), quote.costUsd)) {
      alertLow(`Yon rechaj ${amountHtg} HTG bloke: kont Reloadly la pa gen ase lajan.`);
      return res.status(409).json(UNAVAILABLE);
    }
  } catch (err) {
    console.error('airtime prepare', err.message);
    return res.status(502).json({ error: 'Sèvis rechaj la pa disponib kounye a.' });
  }

  let order;
  try {
    order = await debitAndCreateOrder(req.user.id, {
      kind: 'airtime',
      productId: Number(op.operatorId ?? op.id),
      productName: `Rechaj ${op.name}`,
      operatorName: op.name,
      recipientPhone: phone,
      amountHtg,
      feeHtg: quote.feeHtg,
      totalHtg: quote.totalHtg,
      costUsd: quote.costUsd,
      fxRate: quote.rate,
    });
    consume(quote.costUsd);
  } catch (err) {
    if (err.message === 'INSUFFICIENT_BALANCE') return res.status(400).json({ error: 'Ou pa gen ase lajan sou balans ou.' });
    if (err.message === 'DAILY_LIMIT' || err.message === 'GIFT_LIMIT') return res.status(400).json(await dailyLimitError(req.user.id, err.message));
    console.error('service debit', err.message);
    return res.status(500).json({ error: 'Operasyon an pa pase. Eseye ankò.' }); // Express 4 pa trape erè async — pa kite demann lan kwoke
  }

  try {
    const fx = Number(op.fx.rate);
    const result = await sendTopup({
      operatorId: order.productId,
      amount: quote.supportsLocal ? amountHtg : Number((amountHtg / fx).toFixed(2)),
      useLocalAmount: quote.supportsLocal,
      phone,
      customIdentifier: order.id,
    });
    const ok = result.status === 'SUCCESSFUL' || (!result.status && result.transactionId);
    const updated = await prisma.serviceOrder.update({
      where: { id: order.id },
      data: {
        status: ok ? 'success' : 'processing',
        providerTxId: result.transactionId ? String(result.transactionId) : null,
        costUsd: result.balanceInfo?.cost != null ? Number(result.balanceInfo.cost) : order.costUsd,
        completedAt: ok ? new Date() : null,
      },
    });
    if (ok) {
      await notifyUser(req.user.id, { title: 'Rechaj reyisi', body: `${amountHtg} HTG voye sou ${phone.slice(3)} (${op.name}).`, type: 'service' });
    }
    return res.status(201).json({ order: publicOrder(updated) });
  } catch (err) {
    console.error('airtime send', providerMessage(err), err.body || '');
    if (err instanceof ReloadlyError && err.definitive) {
      await refundOrder(order, providerMessage(err));
      return res.status(400).json({ error: 'Rechaj la pa pase. Lajan an remèt sou balans ou.' });
    }
    await notifyAdmins({ title: 'Rechaj pou verifye', body: `Kòmand ${order.id}: Reloadly pa t reponn klè. Verifye l nan admin.`, type: 'service' });
    return res.status(202).json({ order: publicOrder(order), message: 'Rechaj la ap trete. N ap konfime w byento.' });
  }
});

// ---------- Kat kado ----------

let productsCache = { at: 0, items: [] };

async function allowedProducts() {
  if (Date.now() - productsCache.at < 60 * 60 * 1000 && productsCache.items.length) return productsCache.items;
  const list = await listGiftCardProducts('US');
  const items = (Array.isArray(list) ? list : list.content || [])
    .map((p) => ({ p, rule: ruleForProduct(p) }))
    .filter((x) => x.rule);
  // Si yon mak (eg. eBay) pa t nan lis peyi a, chèche l pa non.
  for (const rule of GIFT_CARD_RULES) {
    if (items.some((x) => x.rule.key === rule.key)) continue;
    try {
      const found = await searchGiftCardProducts(rule.search);
      for (const p of Array.isArray(found) ? found : found.content || []) {
        if (ruleForProduct(p)?.key === rule.key && !items.some((x) => x.p.productId === p.productId)) items.push({ p, rule });
      }
    } catch (e) {
      console.error('giftcards search', rule.search, e.message);
    }
  }
  const missing = GIFT_CARD_RULES.filter((r) => !items.some((x) => x.rule.key === r.key)).map((r) => r.key);
  if (missing.length) console.warn('giftcards: pa jwenn nan katalòg Reloadly:', missing.join(', '));
  productsCache = { at: Date.now(), items };
  return items;
}

// GET /services/giftcards → kat yo disponib ak pri an goud.
servicesRouter.get('/giftcards', async (req, res) => {
  try {
    const [items, { rate }, spend, st] = await Promise.all([allowedProducts(), getUsdHtgRate(), spendableUsd(), serviceSettings()]);
    res.json({
      products: items.map(({ p, rule }) => {
        const denoms = giftCardDenominations(p);
        const sampleValue = denoms.type === 'FIXED' ? denoms.values : [denoms.min, 25, 50, 100].filter((v) => v >= denoms.min && v <= denoms.max);
        const prices = [...new Set(sampleValue)].map((v) => {
          const q = quoteGiftCard({ product: p, rule, unitPrice: v, usdHtg: rate });
          return { ...q, available: st.enabled && canCover(spend, q.costUsd) };
        });
        return {
          available: prices.some((x) => x.available),
          productId: p.productId,
          name: p.productName,
          brand: p.brand?.brandName || null,
          logo: p.logoUrls?.[0] || null,
          currency: 'USD',
          denominations: denoms,
          notice: rule.notice,
          prices,
        };
      }),
    });
  } catch (err) {
    console.error('giftcards list', err.message);
    res.status(502).json({ error: 'Kat kado yo pa disponib kounye a.' });
  }
});

async function loadGiftCard(productId) {
  const p = await getGiftCardProduct(productId);
  const rule = ruleForProduct(p);
  return { p, rule };
}

// POST /services/giftcards/quote { productId, unitPrice }
servicesRouter.post('/giftcards/quote', async (req, res) => {
  if (!(await serviceSettings()).enabled) return res.status(503).json(PAUSED);
  const unitPrice = Number(req.body.unitPrice);
  try {
    const { p, rule } = await loadGiftCard(req.body.productId);
    if (!rule) return res.status(404).json({ error: 'Kat sa a pa disponib.' });
    if (!isValidDenomination(p, unitPrice)) return res.status(400).json({ error: 'Valè sa a pa disponib pou kat sa a.' });
    const { rate } = await getUsdHtgRate();
    const q = quoteGiftCard({ product: p, rule, unitPrice, usdHtg: rate });
    if (!canCover(await spendableUsd(), q.costUsd)) return res.status(409).json(UNAVAILABLE);
    const lim = await limitProblem(req.user.id, { totalHtg: q.totalHtg, fxRate: rate, giftUsd: unitPrice });
    if (lim) return res.status(400).json(lim);
    res.json({ quote: q, notice: rule.notice });
  } catch (err) {
    console.error('giftcard quote', err.message);
    res.status(502).json({ error: 'Kat kado yo pa disponib kounye a.' });
  }
});

async function attachCodes(orderId, transactionId) {
  try {
    const cards = await getGiftCardCodes(transactionId);
    const c = Array.isArray(cards) ? cards[0] : null;
    if (!c) return null;
    return prisma.serviceOrder.update({
      where: { id: orderId },
      data: { cardNumber: c.cardNumber ? seal(String(c.cardNumber)) : null, pinCode: c.pinCode ? seal(String(c.pinCode)) : null },
    });
  } catch (err) {
    console.error('giftcard codes', err.message);
    return null;
  }
}

// POST /services/giftcards { productId, unitPrice, pin }
servicesRouter.post('/giftcards', requireVerified, async (req, res) => {
  if (!(await serviceSettings({ fresh: true })).enabled) return res.status(503).json(PAUSED);
  const unitPrice = Number(req.body.unitPrice);
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) return res.status(400).json({ error: 'Valè a pa valab.' });
  const pinError = await checkPin(req.user.id, req.body.pin);
  if (pinError) return res.status(401).json({ error: pinError });

  let p;
  let rule;
  let quote;
  let rate;
  try {
    ({ p, rule } = await loadGiftCard(req.body.productId));
    if (!rule) return res.status(404).json({ error: 'Kat sa a pa disponib.' });
    if (!isValidDenomination(p, unitPrice)) return res.status(400).json({ error: 'Valè sa a pa disponib pou kat sa a.' });
    ({ rate } = await getUsdHtgRate());
    quote = quoteGiftCard({ product: p, rule, unitPrice, usdHtg: rate });
    if (!canCover(await spendableUsd({ fresh: true }), quote.costUsd)) {
      alertLow(`Yon kat kado ${p.productName} $${unitPrice} bloke: kont Reloadly la pa gen ase lajan.`);
      return res.status(409).json(UNAVAILABLE);
    }
  } catch (err) {
    console.error('giftcard prepare', err.message);
    return res.status(502).json({ error: 'Kat kado yo pa disponib kounye a.' });
  }

  let order;
  try {
    order = await debitAndCreateOrder(req.user.id, {
      kind: 'giftcard',
      productId: Number(p.productId),
      productName: p.productName,
      faceValueUsd: unitPrice,
      amountHtg: quote.faceHtg,
      feeHtg: quote.feeHtg,
      totalHtg: quote.totalHtg,
      costUsd: quote.costUsd,
      fxRate: rate,
      redeemInstructions: p.redeemInstruction?.concise || null,
    });
    consume(quote.costUsd);
  } catch (err) {
    if (err.message === 'INSUFFICIENT_BALANCE') return res.status(400).json({ error: 'Ou pa gen ase lajan sou balans ou.' });
    if (err.message === 'DAILY_LIMIT' || err.message === 'GIFT_LIMIT') return res.status(400).json(await dailyLimitError(req.user.id, err.message));
    console.error('service debit', err.message);
    return res.status(500).json({ error: 'Operasyon an pa pase. Eseye ankò.' }); // Express 4 pa trape erè async — pa kite demann lan kwoke
  }

  try {
    const result = await orderGiftCard({ productId: p.productId, unitPrice, customIdentifier: order.id });
    const ok = result.status === 'SUCCESSFUL';
    let updated = await prisma.serviceOrder.update({
      where: { id: order.id },
      data: {
        status: ok ? 'success' : 'processing',
        providerTxId: result.transactionId ? String(result.transactionId) : null,
        costUsd: result.balanceInfo?.cost != null ? Number(result.balanceInfo.cost) : order.costUsd,
        completedAt: ok ? new Date() : null,
      },
    });
    if (ok && result.transactionId) updated = (await attachCodes(order.id, result.transactionId)) || updated;
    if (ok) {
      await notifyUser(req.user.id, { title: 'Kat kado ou pare', body: `${p.productName} $${unitPrice} — wè kòd la nan istorik ou.`, type: 'service' });
    }
    return res.status(201).json({ order: publicOrder(updated, { withCode: true }) });
  } catch (err) {
    console.error('giftcard order', providerMessage(err), err.body || '');
    if (err instanceof ReloadlyError && err.definitive) {
      await refundOrder(order, providerMessage(err));
      return res.status(400).json({ error: 'Acha a pa pase. Lajan an remèt sou balans ou.' });
    }
    await notifyAdmins({ title: 'Kat kado pou verifye', body: `Kòmand ${order.id}: Reloadly pa t reponn klè. Verifye l nan admin.`, type: 'service' });
    return res.status(202).json({ order: publicOrder(order), message: 'Acha a ap trete. N ap konfime w byento.' });
  }
});

// ---------- Istorik kliyan ----------

servicesRouter.get('/orders', async (req, res) => {
  const orders = await prisma.serviceOrder.findMany({ where: { userId: req.user.id }, orderBy: { createdAt: 'desc' }, take: 50 });
  res.json({ orders: orders.map((o) => publicOrder(o)) });
});

// Detay yon kòmand (ak kòd kat kado a — se sèlman pwopriyetè a ki ka wè l).
servicesRouter.get('/orders/:id', async (req, res) => {
  let o = await prisma.serviceOrder.findFirst({ where: { id: req.params.id, userId: req.user.id } });
  if (!o) return res.status(404).json({ error: 'Kòmand pa jwenn.' });
  if (o.kind === 'giftcard' && o.status === 'success' && !o.cardNumber && !o.pinCode && o.providerTxId) {
    o = (await attachCodes(o.id, o.providerTxId)) || o;
  }
  res.json({ order: publicOrder(o, { withCode: true }) });
});

// ---------- Admin ----------

// ATANSYON: sèlman requireAuth nan .use() — PA requireAdmin. Wout sa a monte sou '/admin'
// AVAN adminRouter prensipal la; yon requireAdmin global ta bloke ajan yo sou TOUT /admin/*.
adminServicesRouter.use(requireAuth);

adminServicesRouter.get('/services/balance', requireAdmin, async (req, res) => {
  try {
    res.json({ sandbox: isSandbox, balance: await getAccountBalance(), spendableUsd: await spendableUsd({ fresh: true }) });
  } catch (err) {
    res.status(502).json({ error: `Reloadly: ${providerMessage(err)}` });
  }
});

// Lis kòmand yo — SAN kòd kat kado yo (se kliyan an sèlman ki wè yo).
// Dyagnostik: ki kat kado Reloadly genyen (US) ak kiyès nou kenbe.
adminServicesRouter.get('/services/giftcard-catalog', requireAdmin, async (req, res) => {
  try {
    const list = await listGiftCardProducts('US');
    const all = (Array.isArray(list) ? list : list.content || []).map((p) => ({ id: p.productId, name: p.productName, brand: p.brand?.brandName || null, currency: p.recipientCurrencyCode, kept: ruleForProduct(p)?.key || null }));
    productsCache = { at: 0, items: [] };
    const kept = await allowedProducts();
    res.json({ sandbox: isSandbox, total: all.length, kept: kept.map(({ p, rule }) => ({ id: p.productId, name: p.productName, rule: rule.key })), all });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

adminServicesRouter.get('/services/orders', requireAdmin, async (req, res) => {
  const where = {};
  if (req.query.status) where.status = String(req.query.status);
  if (req.query.kind) where.kind = String(req.query.kind);
  const q = String(req.query.q || '').trim();
  if (q) where.OR = [{ id: q }, { recipientPhone: { contains: q.replace(/\D/g, '') || q } }, { productName: { contains: q, mode: 'insensitive' } }, { user: { OR: [{ fullName: { contains: q, mode: 'insensitive' } }, { clientId: { contains: q, mode: 'insensitive' } }, { phone: { contains: q } }] } }];
  const since = new Date(Date.now() - DAY);
  const [orders, day, processing] = await Promise.all([
    prisma.serviceOrder.findMany({ where, orderBy: { createdAt: 'desc' }, take: 200, include: { user: { select: { fullName: true, phone: true, clientId: true } } } }),
    prisma.serviceOrder.findMany({ where: { status: 'success', createdAt: { gte: since } }, select: { totalHtg: true, costUsd: true, fxRate: true } }),
    prisma.serviceOrder.count({ where: { status: 'processing' } }),
  ]);
  const salesHtg = day.reduce((a, o) => a + o.totalHtg, 0);
  const costHtg = day.reduce((a, o) => a + (o.costUsd || 0) * (o.fxRate || 0), 0);
  res.json({
    orders: orders.map(({ cardNumber, pinCode, ...o }) => ({ ...o, hasCode: Boolean(cardNumber || pinCode) })),
    stats: { count24h: day.length, salesHtg24h: salesHtg, marginHtg24h: Math.round(salesHtg - costHtg), processing },
  });
});

adminServicesRouter.get('/services/settings', requireAdmin, async (req, res) => {
  res.json({ settings: await serviceSettings({ fresh: true }) });
});
adminServicesRouter.put('/services/settings', requireAdmin, async (req, res) => {
  const data = {};
  if (typeof req.body?.enabled === 'boolean') data.enabled = req.body.enabled;
  for (const k of ['dailyLimitUsd', 'giftLimitUsd']) {
    if (req.body?.[k] == null) continue;
    const n = Math.round(Number(req.body[k]) * 100) / 100;
    if (!Number.isFinite(n) || n < 0 || n > 100_000) return res.status(400).json({ error: 'Limit la pa valab.' });
    data[k] = n;
  }
  if (req.body?.fundingPct != null) {
    const f = Number(req.body.fundingPct);
    if (!Number.isFinite(f) || f < 0 || f > 20) return res.status(400).json({ error: 'Pousantaj la dwe ant 0 ak 20.' });
    data.fundingPct = Math.round(f * 100) / 100;
  }
  await prisma.serviceSetting.upsert({ where: { id: 'main' }, create: { id: 'main', ...data, updatedBy: req.user.id }, update: { ...data, updatedBy: req.user.id } });
  res.json({ settings: await serviceSettings({ fresh: true }) });
});

// Verifye yon kòmand "processing" kote Reloadly: konfime l oswa ranbouse l.
adminServicesRouter.post('/services/orders/:id/check', requireAdmin, async (req, res) => {
  const o = await prisma.serviceOrder.findUnique({ where: { id: req.params.id } });
  if (!o) return res.status(404).json({ error: 'Kòmand pa jwenn.' });
  if (o.status !== 'processing') return res.json({ order: o, message: 'Kòmand sa a deja fini.' });
  try {
    let status = null;
    let txId = o.providerTxId;
    if (o.kind === 'airtime') {
      if (txId) {
        const s = await getTopupStatus(txId);
        status = s.status;
      } else {
        const r = await findTopupByCustomId(o.id);
        const t = (r.content || [])[0];
        if (t) { txId = String(t.transactionId); status = t.status || 'SUCCESSFUL'; }
      }
    } else {
      const r = await findGiftCardByCustomId(o.id);
      const t = (r.content || [])[0];
      if (t) { txId = String(t.transactionId); status = t.status; }
    }

    if (status === 'SUCCESSFUL') {
      let updated = await prisma.serviceOrder.update({ where: { id: o.id }, data: { status: 'success', providerTxId: txId, completedAt: new Date() } });
      if (o.kind === 'giftcard') updated = (await attachCodes(o.id, txId)) || updated;
      await notifyUser(o.userId, { title: 'Kòmand ou reyisi', body: `${o.productName} — fini.`, type: 'service' });
      return res.json({ order: { ...updated, cardNumber: undefined, pinCode: undefined }, message: 'Konfime: siksè.' });
    }
    if (!txId || status === 'FAILED' || status === 'REFUNDED') {
      if (!txId && !req.body?.forceRefund) {
        return res.json({ order: o, message: 'Reloadly pa jwenn kòmand sa a. Rele /check ankò ak { forceRefund: true } pou ranbouse kliyan an.' });
      }
      await refundOrder(o, `Admin check: ${status || 'pa jwenn kote Reloadly'}`);
      await notifyUser(o.userId, { title: 'Kòmand ranbouse', body: `${o.productName} pa t pase. ${o.totalHtg} HTG remèt sou balans ou.`, type: 'service' });
      return res.json({ message: 'Ranbouse.' });
    }
    return res.json({ order: o, message: `Toujou ap trete kote Reloadly (${status}).` });
  } catch (err) {
    res.status(502).json({ error: `Reloadly: ${providerMessage(err)}` });
  }
});
