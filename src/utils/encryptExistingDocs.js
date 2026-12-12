// Yon fwa (idanpotan): chifre dokiman ki te deja nan baz la an klè.
// Chak liy ki poko gen prefiks "enc:d1:" reekri — ekstansyon Prisma a chifre l.
import { basePrisma, prisma } from './db.js';
import { ENC_PREFIX } from './fieldCrypto.js';

const TARGETS = [
  ['kycSubmission', ['docImage', 'selfieImage']],
  ['kycVerification', ['diditReport']],
  ['businessProfile', ['kybReport']],
  ['businessDocument', ['fileData']],
  ['verificationRequest', ['fileData']],
  ['deposit', ['proofImage']],
  ['withdrawal', ['proofImage']],
  ['solDocument', ['fileData']],
];

export async function encryptExistingDocs() {
  let total = 0;
  for (const [model, fields] of TARGETS) {
    let cursor;
    try {
      for (;;) {
        const select = { id: true }; for (const f of fields) select[f] = true;
        const rows = await basePrisma[model].findMany({ select, take: 25, orderBy: { id: 'asc' }, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
        if (!rows.length) break;
        for (const r of rows) {
          const data = {};
          for (const f of fields) if (typeof r[f] === 'string' && r[f] !== '' && !r[f].startsWith(ENC_PREFIX)) data[f] = r[f];
          if (Object.keys(data).length) { await prisma[model].update({ where: { id: r.id }, data }); total++; }
        }
        cursor = rows[rows.length - 1].id;
      }
    } catch (err) {
      console.error('encrypt docs', model, err.message);
    }
  }
  if (total) console.log(`Docs: ${total} liy chifre.`);
}
