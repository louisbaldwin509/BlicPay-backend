import { PrismaClient } from '@prisma/client';
import { sealDeep, openDeep } from './fieldCrypto.js';

// A single shared Prisma client for the whole app — avoids exhausting
// database connections when this module is imported in multiple routes.
export const basePrisma = new PrismaClient();

// Dokiman sansib yo (pyès idantite, selfi, rapò KYC, resi…) chifre otomatikman
// lè yo ekri, epi dechifre lè yo li — wout yo pa bezwen chanje anyen.
const WRITE_OPS = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert']);
export const prisma = basePrisma.$extends({
  query: {
    $allModels: {
      async $allOperations({ operation, args, query }) {
        if (WRITE_OPS.has(operation) && args) {
          if (args.data) sealDeep(args.data);
          if (args.create) sealDeep(args.create);
          if (args.update) sealDeep(args.update);
        }
        const result = await query(args);
        return openDeep(result);
      },
    },
  },
});
