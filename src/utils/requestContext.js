// Kontèks demann lan (ki kliyan ki rele: app, web…) disponib nenpòt kote san pase req.
import { AsyncLocalStorage } from 'node:async_hooks';
export const requestContext = new AsyncLocalStorage();
export function requestContextMiddleware(req, res, next) {
  const client = String(req.headers['x-blic-client'] || '').toLowerCase().slice(0, 10);
  requestContext.run({ client }, next);
}
export const currentClient = () => requestContext.getStore()?.client || '';
