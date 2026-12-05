// Règ pri BLICPay pou rechaj telefòn ak kat kado (Reloadly).
// Tout montan kliyan an peye yo an GOUD (balans BLICPay = HTG antye).

// Pwofi minimòm sou chak vant (HTG). Si frè fiks la pa kouvri kou a, frè a
// monte otomatikman — BLICPay pa janm vann anba pri li achte.
const MIN_MARGIN_HTG = () => Number(process.env.SERVICES_MIN_MARGIN_HTG ?? 5);

// Kou pou mete lajan sou kont Reloadly la (frè kat bank la + diferans chanj), an %.
// Li ajoute sou kou chak vant pou BLICPay pa janm vann anba sa li vrèman peye.
// Chanje l nan panèl admin lan (Rechaj & kat kado).
let FUNDING_PCT = 2;
export const setFundingPct = (v) => { if (Number.isFinite(Number(v)) && Number(v) >= 0) FUNDING_PCT = Number(v); };
const withFunding = (htg) => htg * (1 + FUNDING_PCT / 100);

// ---------- Rechaj ----------
// Frè fiks pa operatè (varyab Railway pou chanje yo san deplwaye kòd).
function airtimeBaseFee(operatorName = '') {
  const n = operatorName.toLowerCase();
  if (n.includes('digicel')) return Number(process.env.AIRTIME_FEE_DIGICEL_HTG ?? 30);
  if (n.includes('natcom')) return Number(process.env.AIRTIME_FEE_NATCOM_HTG ?? 15);
  return Number(process.env.AIRTIME_FEE_OTHER_HTG ?? 30);
}

// Kalkile sa kliyan an peye pou yon rechaj `amountHtg` (goud ki rive sou telefòn nan).
//   operator.fx.rate = konbyen goud operatè a bay pou 1 USD Reloadly
//   usdHtg           = tal nou (BRH) — sa 1 USD koute BLICPay an goud
export function quoteAirtime({ operator, amountHtg, usdHtg }) {
  const fxRate = Number(operator?.fx?.rate);
  if (!fxRate) throw new Error('NO_FX');
  const discountPct = Number(operator.internationalDiscount ?? operator.commission ?? 0);
  const costUsd = (amountHtg / fxRate) * (1 - discountPct / 100);
  const costHtg = withFunding(costUsd * usdHtg);
  const baseFee = airtimeBaseFee(operator.name);
  const minFee = Math.ceil(costHtg + MIN_MARGIN_HTG() - amountHtg);
  const feeHtg = Math.max(baseFee, minFee, 0);
  return {
    amountHtg,
    feeHtg,
    totalHtg: amountHtg + feeHtg,
    costUsd: Number(costUsd.toFixed(4)),
  };
}

// ---------- Kat kado ----------
// Sèlman pwodwi ki nan lis sa a parèt nan app la.
//   pct      = frè an % sou valè kat la
//   minFee   = frè minimòm (HTG)
//   fixedFee = frè fiks anplis (HTG)
//   notice   = avètisman pou kliyan an
export const GIFT_CARD_RULES = [
  {
    key: 'amazon_us',
    search: 'amazon',
    match: /amazon/i,
    pct: 6,
    minFee: 100,
    fixedFee: 0,
    notice: 'Kat Amazon US — sèvi sou amazon.com sèlman.',
  },
  {
    key: 'ebay_us',
    search: 'ebay',
    match: /ebay/i,
    pct: 6,
    minFee: 0,
    fixedFee: 150,
    notice: 'Kat eBay US — sèvi sou ebay.com sèlman.',
  },
  {
    key: 'netflix_usd',
    search: 'netflix',
    match: /netflix/i,
    pct: 10,
    minFee: 100,
    fixedFee: 0,
    notice: 'Kont Netflix ou dwe fakire an dola ameriken (USD) pou kat la mache.',
  },
];

export function ruleForProduct(product) {
  if (!product) return null;
  if (product.recipientCurrencyCode && product.recipientCurrencyCode !== 'USD') return null;
  const name = `${product.productName || ''} ${product.brand?.brandName || ''}`;
  return GIFT_CARD_RULES.find((r) => r.match.test(name)) || null;
}

// Kou BLICPay an USD pou yon kat valè `unitPrice` (USD).
function giftCardCostUsd(product, unitPrice) {
  const discount = Number(product.discountPercentage || 0);
  const feePct = Number(product.senderFeePercentage || 0);
  const feeFixed = Number(product.senderFee || 0);
  return unitPrice * (1 - discount / 100) + unitPrice * (feePct / 100) + feeFixed;
}

export function quoteGiftCard({ product, rule, unitPrice, usdHtg }) {
  const faceHtg = unitPrice * usdHtg;
  const costHtg = withFunding(giftCardCostUsd(product, unitPrice) * usdHtg);
  const ruleFee = Math.max(faceHtg * (rule.pct / 100), rule.minFee) + rule.fixedFee;
  const totalHtg = Math.ceil(Math.max(faceHtg + ruleFee, costHtg + MIN_MARGIN_HTG()));
  return {
    unitPrice,
    faceHtg: Math.round(faceHtg),
    feeHtg: totalHtg - Math.round(faceHtg),
    totalHtg,
    costUsd: Number(giftCardCostUsd(product, unitPrice).toFixed(4)),
  };
}

// Valè (USD) kliyan an ka chwazi pou yon pwodwi.
export function giftCardDenominations(product) {
  if (product.denominationType === 'FIXED') {
    return { type: 'FIXED', values: (product.fixedRecipientDenominations || []).map(Number) };
  }
  return {
    type: 'RANGE',
    min: Number(product.minRecipientDenomination),
    max: Number(product.maxRecipientDenomination),
  };
}

export function isValidDenomination(product, unitPrice) {
  const d = giftCardDenominations(product);
  if (d.type === 'FIXED') return d.values.some((v) => Math.abs(v - unitPrice) < 0.001);
  return unitPrice >= d.min && unitPrice <= d.max;
}
