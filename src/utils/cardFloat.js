// Rezèv kat la (USDC pre-depoze pa BLICPAY LLC). Chak depo kliyan pran sou li.
//
//   🟢 vèt   : disponib >= orangeBelow  → depo nòmal (men janm plis pase sa ki disponib)
//   🟠 oranj : redBelow <= disponib < orangeBelow → maks orangeMax pa depo + alèt admin
//   🔴 wouj  : disponib < redBelow, oswa poz manyèl → TOUT depo koupe
//
// "Disponib" = balans rezèv − montan ki BLOKE pa depo k ap tann (pending).
// Yon depo bloke montan l depi l kreye: MonCash pandan holdMinutes, depo manyèl
// (NatCash, biwo…) jiskaske admin konfime/refize — kliyan an deja peye.
// Lè yon depo konfime, montan an (an USD, tal BRH) soti nan rezèv la.
// Depo "kyb_fee" (frè BLICPay) pa konte: se pa lajan ki ale sou kat.
import { prisma } from './db.js';
import { getUsdHtgRate } from './fxRate.js';
import { notifyAdmins } from './notify.js';
import { sendEmail, renderEmail } from './email.js';

const ID = 'main';
const LOCK_KEY = 48213377; // pg_advisory_xact_lock — yon sèl depo verifye alafwa
const MANUAL_HOLD_DAYS = 7;

export async function getFloat(db = prisma) {
  return db.cardFloat.upsert({ where: { id: ID }, update: {}, create: { id: ID } });
}

export function htgToCents(htg, rate) {
  return Math.ceil((Number(htg) / Number(rate)) * 100);
}

async function heldCents(db, cfg, rate) {
  const now = Date.now();
  const pending = await db.deposit.findMany({
    where: {
      status: 'pending',
      OR: [{ purpose: null }, { purpose: { not: 'kyb_fee' } }],
      createdAt: { gte: new Date(now - MANUAL_HOLD_DAYS * 86400000) },
    },
    select: { amount: true, method: true, createdAt: true },
  });
  let total = 0;
  for (const d of pending) {
    if (d.method === 'moncash' && d.createdAt.getTime() < now - cfg.holdMinutes * 60000) continue;
    total += htgToCents(d.amount, rate);
  }
  return total;
}

function levelOf(cfg, availableCents) {
  if (!cfg.enabled) return 'off';
  if (cfg.manualPause) return 'red';
  if (availableCents < cfg.redBelowCents) return 'red';
  if (availableCents < cfg.orangeBelowCents) return 'orange';
  return 'green';
}

// Konbyen santim yon depo ka pran pou l pa fè rezèv la desann anba liy wouj la.
function maxCentsFor(cfg, level, availableCents) {
  if (level === 'off') return null;
  if (level === 'red') return 0;
  const room = Math.max(0, availableCents - cfg.redBelowCents);
  return level === 'orange' ? Math.min(room, cfg.orangeMaxCents) : room;
}

export async function floatStatus(db = prisma) {
  const cfg = await getFloat(db);
  const { rate } = await getUsdHtgRate();
  const held = cfg.enabled ? await heldCents(db, cfg, rate) : 0;
  const availableCents = cfg.balanceCents - held;
  const level = levelOf(cfg, availableCents);
  const maxCents = maxCentsFor(cfg, level, availableCents);
  return {
    cfg, rate, heldCents: held, availableCents, level,
    maxCents,
    maxHtg: maxCents == null ? null : Math.floor((maxCents / 100) * rate),
  };
}

// Sa kliyan an wè (san balans rezèv la).
export async function publicAvailability() {
  const st = await floatStatus();
  return {
    open: st.level !== 'red',
    level: st.level === 'off' ? 'green' : st.level,
    maxHtg: st.maxHtg,
    reason: st.level === 'red' ? (st.cfg.manualPause ? 'paused' : 'low') : null,
  };
}

export class FloatBlocked extends Error {
  constructor(status, body) { super(body.error); this.status = status; this.body = body; }
}

// Verifye epi kreye depo a nan YON tranzaksyon ak yon kadna — de kliyan pa ka
// pran menm dènye dola yo. `create(tx)` kreye depo a; si rezèv la pa ase, li
// voye FloatBlocked epi anyen pa kreye.
export async function withFloatHold(amountHtg, purpose, create) {
  if (purpose === 'kyb_fee') return create(prisma);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
    const st = await floatStatus(tx);
    if (st.level !== 'off') {
      if (st.level === 'red') {
        throw new FloatBlocked(503, { error: 'Rechaj yo pa disponib pou kounye a. Eseye ankò pita.', code: 'DEPOSITS_PAUSED' });
      }
      const need = htgToCents(amountHtg, st.rate);
      if (need > st.maxCents) {
        throw new FloatBlocked(409, {
          error: `Pou kounye a, ou ka rechaje maksimòm ${st.maxHtg.toLocaleString('fr-FR')} HTG alafwa.`,
          code: 'DEPOSIT_TOO_LARGE', maxHtg: st.maxHtg,
        });
      }
    }
    return create(tx);
  }, { timeout: 15000 });
}

// Apre yon depo konfime: retire montan an sou rezèv la, epi alète si nivo a desann.
export async function drawFloat(deposit) {
  try {
    if (!deposit || deposit.purpose === 'kyb_fee') return;
    const cfg = await getFloat();
    if (!cfg.enabled) return;
    const { rate } = await getUsdHtgRate();
    await prisma.cardFloat.update({ where: { id: ID }, data: { balanceCents: { decrement: htgToCents(deposit.amount, rate) } } });
    await checkLevelAlert();
  } catch (e) {
    console.error('card float draw', e);
  }
}

const RANK = { off: 0, green: 0, orange: 1, red: 2 };
const LEVEL_TEXT = {
  orange: { title: 'Rezèv kat la ba — depo yo limite', fr: 'Réserve basse — dépôts limités', tone: 'amber' },
  red: { title: 'Rezèv kat la twò ba — depo yo KOUPE', fr: 'Réserve trop basse — dépôts COUPÉS', tone: 'red' },
  green: { title: 'Rezèv kat la nòmal ankò — depo yo louvri', fr: 'Réserve normale — dépôts rouverts', tone: 'green' },
};

// Voye yon alèt (notifikasyon + imèl admin) chak fwa nivo a chanje.
export async function checkLevelAlert() {
  const st = await floatStatus();
  const level = st.level === 'off' ? 'green' : st.level;
  const prev = st.cfg.lastLevel || 'green';
  if (level === prev) return st;
  await prisma.cardFloat.update({ where: { id: ID }, data: { lastLevel: level } });
  const usd = (c) => `${(c / 100).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;
  const t = LEVEL_TEXT[level];
  const body = `Disponib: ${usd(st.availableCents)} (balans ${usd(st.cfg.balanceCents)}, bloke ${usd(st.heldCents)}).`
    + (RANK[level] > RANK[prev] ? ' Ajoute USDC nan rezèv la.' : '');
  await notifyAdmins({ title: t.title, body, type: 'reserve' }).catch(() => {});
  const admins = await prisma.user.findMany({ where: { role: 'admin', email: { not: null } }, select: { email: true, fullName: true } });
  const rows = [['Disponible', usd(st.availableCents)], ['Solde réserve', usd(st.cfg.balanceCents)], ['Bloqué (dépôts en attente)', usd(st.heldCents)]];
  const intro = level === 'green' ? 'Les recharges clients sont de nouveau ouvertes.'
    : level === 'orange' ? `Les recharges sont limitées à ${usd(st.maxCents ?? 0)} maximum. Ajoutez des USDC à la réserve.`
    : 'Toutes les recharges clients sont coupées. Ajoutez des USDC à la réserve pour les rouvrir.';
  for (const a of admins) {
    sendEmail({
      to: a.email,
      subject: `BLICPay — ${t.fr}`,
      text: `${t.fr}\n${intro}\n${rows.map((r) => r.join(': ')).join('\n')}`,
      html: renderEmail({ lang: 'fr', badge: 'Réserve', tone: t.tone, title: t.fr, hello: a.fullName ? `Bonjour ${a.fullName},` : null, intro, rows }),
    }).catch(() => {});
  }
  return st;
}
