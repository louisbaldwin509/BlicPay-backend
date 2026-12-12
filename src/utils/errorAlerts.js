// Alèt lè sèvè a gen erè: yon imèl bay admin yo (ALERT_EMAIL sou Railway, oswa
// imèl tout admin yo), maksimòm 1 imèl chak 15 minit — ak kantite erè ki te genyen.
import { prisma } from './db.js';
import { sendEmail, emailEnabled } from './email.js';

const WINDOW_MS = 15 * 60 * 1000;
let lastSent = 0;
let pending = [];

async function recipients() {
  if (process.env.ALERT_EMAIL) return process.env.ALERT_EMAIL.split(',').map((s) => s.trim()).filter(Boolean);
  const admins = await prisma.user.findMany({ where: { role: 'admin', email: { not: null } }, select: { email: true } }).catch(() => []);
  return admins.map((a) => a.email).filter(Boolean);
}

async function flush() {
  if (!pending.length || !emailEnabled()) return;
  const items = pending; pending = []; lastSent = Date.now();
  const to = await recipients();
  if (!to.length) return;
  const lines = items.slice(0, 15).map((e) => `• ${e.at} — ${e.where}: ${e.message}`).join('\n');
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#0B1B33"><h2 style="margin:0 0 8px">BLICPay API — ${items.length} erè</h2><p>Sèvè a rankontre erè nan dènye minit yo. Gade jounal Railway la pou detay.</p><pre style="background:#F3F6FB;padding:12px;border-radius:8px;white-space:pre-wrap">${lines.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</pre></div>`;
  for (const addr of to) await sendEmail({ to: addr, subject: `⚠️ BLICPay API: ${items.length} erè`, html, text: lines }).catch(() => {});
}

export function reportError(err, where = 'server') {
  try {
    pending.push({ at: new Date().toISOString(), where, message: String(err?.message || err).slice(0, 300) });
    if (pending.length > 100) pending = pending.slice(-100);
    const wait = Math.max(0, WINDOW_MS - (Date.now() - lastSent));
    if (wait === 0) flush();
    else if (pending.length === 1) setTimeout(flush, wait);
  } catch { /* pa janm kraze anyen */ }
}
