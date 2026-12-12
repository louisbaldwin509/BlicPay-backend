// Telechaje rapò PDF Didit la epi kenbe l chifre nan baz BLICPay la (achiv 10 an).
import { prisma } from './db.js';

const DIDIT = 'https://verification.didit.me';
const FINAL = new Set(['Approved', 'Declined', 'In Review']);

export async function archiveDiditPdf({ kind, refId, userId, sessionId, status }) {
  if (!sessionId || !process.env.DIDIT_API_KEY) return false;
  if (status && !FINAL.has(status)) return false;
  try {
    const exists = await prisma.complianceArchive.findFirst({ where: { kind, sessionId, status: status || null }, select: { id: true } });
    if (exists) return true;
    const r = await fetch(`${DIDIT}/v3/session/${sessionId}/generate-pdf/`, { headers: { 'x-api-key': process.env.DIDIT_API_KEY } });
    if (!r.ok) { console.error('didit pdf', sessionId, r.status); return false; }
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length || buf.subarray(0, 4).toString() !== '%PDF') { console.error('didit pdf: pa yon PDF'); return false; }
    await prisma.complianceArchive.create({ data: { kind, refId, userId, sessionId, status: status || null, pdfData: buf.toString('base64') } });
    return true;
  } catch (err) {
    if (err.code !== 'P2002') console.error('didit pdf archive', err.message);
    return false;
  }
}
