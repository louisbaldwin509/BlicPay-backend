// Kliyan API Reloadly (rechaj telefòn + kat kado). Kle yo rete SÈLMAN sou
// sèvè a (varyab Railway) — pa janm voye yo bay app la.
//
// Varyab Railway:
//   RELOADLY_CLIENT_ID, RELOADLY_CLIENT_SECRET
//   RELOADLY_SANDBOX=true   → tès (pa gen vrè lajan). Mete "false" pou live.

const SANDBOX = String(process.env.RELOADLY_SANDBOX ?? 'true').toLowerCase() !== 'false';

const SERVICES = {
  topups: {
    base: SANDBOX ? 'https://topups-sandbox.reloadly.com' : 'https://topups.reloadly.com',
    accept: 'application/com.reloadly.topups-v1+json',
  },
  giftcards: {
    base: SANDBOX ? 'https://giftcards-sandbox.reloadly.com' : 'https://giftcards.reloadly.com',
    accept: 'application/com.reloadly.giftcards-v1+json',
  },
};

export const isSandbox = SANDBOX;

// Erè ki vini ak yon repons Reloadly (4xx/5xx). `definitive` = Reloadly
// reponn klèman ke li refize (4xx) → nou ka ranbouse kliyan an san danje.
export class ReloadlyError extends Error {
  constructor(message, { status, body, definitive } = {}) {
    super(message);
    this.status = status;
    this.body = body;
    this.definitive = Boolean(definitive);
  }
}

const tokens = {}; // { topups: { token, exp }, giftcards: {...} }

async function getToken(service, force = false) {
  const cached = tokens[service];
  if (!force && cached && cached.exp > Date.now() + 60_000) return cached.token;
  if (!process.env.RELOADLY_CLIENT_ID || !process.env.RELOADLY_CLIENT_SECRET) {
    throw new ReloadlyError('Kle Reloadly yo pa konfigire sou sèvè a.', { definitive: true });
  }
  const r = await fetch('https://auth.reloadly.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_id: process.env.RELOADLY_CLIENT_ID,
      client_secret: process.env.RELOADLY_CLIENT_SECRET,
      grant_type: 'client_credentials',
      audience: SERVICES[service].base,
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.access_token) {
    throw new ReloadlyError(`Reloadly auth ${r.status}: ${data.message || data.error || 'echèk'}`, { status: r.status, body: data, definitive: true });
  }
  tokens[service] = { token: data.access_token, exp: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
  return data.access_token;
}

async function call(service, path, { method = 'GET', body, timeoutMs = 45_000 } = {}, retried = false) {
  const token = await getToken(service, retried);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let r;
  try {
    r = await fetch(SERVICES[service].base + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: SERVICES[service].accept,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (err) {
    // Pa gen repons (rezo / timeout) → nou PA konnen si operasyon an pase.
    throw new ReloadlyError(`Reloadly pa reponn: ${err.message}`, { definitive: false });
  } finally {
    clearTimeout(timer);
  }
  if (r.status === 401 && !retried) return call(service, path, { method, body, timeoutMs }, true);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new ReloadlyError(data.message || `Reloadly ${r.status}`, {
      status: r.status,
      body: data,
      definitive: r.status >= 400 && r.status < 500,
    });
  }
  return data;
}

// ---------- Rechaj telefòn (Airtime) ----------

// Nimewo Ayiti: 8 chif (ak oswa san +509) → "509XXXXXXXX".
export function normalizeHaitiPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('509') && d.length === 11) d = d.slice(3);
  if (d.length !== 8) return null;
  return `509${d}`;
}

export const detectOperator = (phone) =>
  call('topups', `/operators/auto-detect/phone/${phone}/countries/HT?suggestedAmountsMap=true&includeBundles=false`);

export const getOperator = (operatorId) => call('topups', `/operators/${operatorId}?suggestedAmountsMap=true`);

export const sendTopup = ({ operatorId, amount, useLocalAmount, phone, customIdentifier }) =>
  call('topups', '/topups', {
    method: 'POST',
    body: {
      operatorId: Number(operatorId),
      amount,
      useLocalAmount,
      customIdentifier,
      recipientPhone: { countryCode: 'HT', number: phone },
    },
    timeoutMs: 60_000,
  });

export const getTopupStatus = (transactionId) => call('topups', `/topups/${transactionId}/status`);

export const findTopupByCustomId = (customIdentifier) =>
  call('topups', `/topups/reports/transactions?customIdentifier=${encodeURIComponent(customIdentifier)}&size=1`);

export const getAccountBalance = () => call('topups', '/accounts/balance');

// ---------- Kat kado (Gift cards) ----------

export const listGiftCardProducts = (countryCode = 'US') =>
  call('giftcards', `/countries/${countryCode}/products`);

// Rechèch pa non (paj) — sèvi kòm sekou si yon mak pa parèt nan lis peyi a.
export const searchGiftCardProducts = (productName, countryCode = 'US') =>
  call('giftcards', `/products?size=50&page=1&productName=${encodeURIComponent(productName)}&countryCode=${countryCode}`);

export const getGiftCardProduct = (productId) => call('giftcards', `/products/${productId}`);

export const orderGiftCard = ({ productId, unitPrice, customIdentifier }) =>
  call('giftcards', '/orders', {
    method: 'POST',
    body: {
      productId: Number(productId),
      quantity: 1,
      unitPrice,
      customIdentifier,
      senderName: 'BLICPay',
      preOrder: false,
    },
    timeoutMs: 60_000,
  });

export const getGiftCardCodes = (transactionId) => call('giftcards', `/orders/transactions/${transactionId}/cards`);

export const findGiftCardByCustomId = (customIdentifier) =>
  call('giftcards', `/reports/transactions?customIdentifier=${encodeURIComponent(customIdentifier)}&size=1`);
