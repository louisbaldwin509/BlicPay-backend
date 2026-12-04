// Blokaj otomatik lè kont Reloadly la ba.
// Si sa ki rete sou kont Reloadly la pa kouvri pri yon rechaj / kat kado,
// pwodui sa a parèt "pa disponib" epi acha a refize AVAN nou debite kliyan an.
//
// Varyab Railway (opsyonèl):
//   RELOADLY_RESERVE_USD      → kantite dola pou toujou kite sou kont lan (default 0)
//   RELOADLY_LOW_BALANCE_USD  → anba montan sa a, admin yo resevwa yon alèt (default 50)

import { getAccountBalance } from './reloadly.js';
import { notifyAdmins } from './notify.js';

const RESERVE = Number(process.env.RELOADLY_RESERVE_USD || 0);
const LOW = Number(process.env.RELOADLY_LOW_BALANCE_USD || 50);
const MARGIN = 1.02; // 2 % marj pou frè / chanjman pri
const TTL = 60 * 1000;

let cache = { at: 0, usd: null };
let lastAlert = 0;

// Sa ki rete sou kont lan (USD). null = nou pa konnen (Reloadly pa reponn).
export async function reloadlyBalanceUsd({ fresh = false } = {}) {
  if (!fresh && cache.usd != null && Date.now() - cache.at < TTL) return cache.usd;
  try {
    const r = await getAccountBalance();
    const usd = Number(r?.balance);
    cache = { at: Date.now(), usd: Number.isFinite(usd) ? usd : null };
  } catch (err) {
    console.error('[reloadly] balance', err.message);
    cache = { at: Date.now() - TTL + 15000, usd: null }; // re-eseye nan 15 s
  }
  if (cache.usd != null && cache.usd < LOW) alertLow(`Kont Reloadly la ba: $${cache.usd.toFixed(2)} ki rete. Kèk rechaj / kat kado ka parèt pa disponib pou kliyan yo.`);
  return cache.usd;
}

// Lajan ki disponib pou vann (apre rezèv la).
export async function spendableUsd(opts) {
  const b = await reloadlyBalanceUsd(opts);
  return b == null ? null : Math.max(0, b - RESERVE);
}

// Èske kont lan ka kouvri yon pri (USD)? Si nou pa konnen balans lan → non (pi an sekirite).
export const canCover = (spendable, costUsd) => spendable != null && Number(costUsd) * MARGIN <= spendable;

// Apre yon acha: retire pri a nan cache la touswit pou de acha youn dèyè lòt pa depase.
export function consume(costUsd) {
  if (cache.usd != null) cache.usd -= Number(costUsd) || 0;
}

export function alertLow(body) {
  if (Date.now() - lastAlert < 6 * 60 * 60 * 1000) return; // yon alèt chak 6 è maksimòm
  lastAlert = Date.now();
  notifyAdmins({ title: 'Kont Reloadly la ba', body, type: 'service' }).catch(() => {});
}
