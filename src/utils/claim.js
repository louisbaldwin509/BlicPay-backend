// "Reklame" yon chanjman estati yon fason atomik: UPDATE ... WHERE id = ? AND
// status = ?. Si de demann rive an menm tan (doub klik, rezo ki repete
// demann lan), se yon sèl ki jwenn count = 1 — lòt la jwenn 0 epi li sispann
// anvan li manyen okenn balans. Se sa ki anpeche yon depo kredite 2 fwa.
export class AlreadyProcessedError extends Error {
  constructor() { super('ALREADY_PROCESSED'); this.code = 'ALREADY_PROCESSED'; }
}

export async function claimStatus(delegate, id, fromStatus, data) {
  const where = { id, status: Array.isArray(fromStatus) ? { in: fromStatus } : fromStatus };
  const r = await delegate.updateMany({ where, data });
  if (r.count !== 1) throw new AlreadyProcessedError();
}

export const isAlreadyProcessed = (e) => e?.code === 'ALREADY_PROCESSED';

// Kadna: kouri `fn` sèlman si pèsonn lòt pa ap kouri menm kle a. Yon kadna ki
// rete plis pase `staleMs` (sèvè a te kraze) konsidere kòm abandone.
export class BusyError extends Error {
  constructor() { super('BUSY'); this.code = 'BUSY'; }
}
export async function withLock(prisma, key, fn, staleMs = 5 * 60 * 1000) {
  await prisma.opLock.deleteMany({ where: { key, createdAt: { lt: new Date(Date.now() - staleMs) } } });
  try {
    await prisma.opLock.create({ data: { key } });
  } catch (e) {
    if (e.code === 'P2002') throw new BusyError();
    throw e;
  }
  try {
    return await fn();
  } finally {
    await prisma.opLock.delete({ where: { key } }).catch(() => {});
  }
}
export const isBusy = (e) => e?.code === 'BUSY';
