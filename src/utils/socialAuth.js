import crypto from 'crypto';
import jwt from 'jsonwebtoken';

// Verifye "ID token" Google ak Apple yo bay app la. Nou PA janm fè konfyans
// sa app la di: sèvè a tcheke siyati a ak kle piblik Google/Apple, emetè a,
// odyans lan (ID kliyan BLICPay yo), dat ekspirasyon an ak nonce lan.
//
// Varyab Railway:
//   GOOGLE_CLIENT_IDS = ID kliyan OAuth Google yo, separe ak vigil (Android, iOS, Web)
//   APPLE_CLIENT_IDS  = Bundle ID iOS la (com.blicpay.app) + Services ID wèb la si genyen
const PROVIDERS = {
  google: {
    jwks: 'https://www.googleapis.com/oauth2/v3/certs',
    issuers: ['accounts.google.com', 'https://accounts.google.com'],
    audiences: () => (process.env.GOOGLE_CLIENT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
  },
  apple: {
    jwks: 'https://appleid.apple.com/auth/keys',
    issuers: ['https://appleid.apple.com'],
    audiences: () => (process.env.APPLE_CLIENT_IDS || 'com.blicpay.app').split(',').map((s) => s.trim()).filter(Boolean),
  },
};

const cache = {}; // { google: { at, keys: Map(kid → KeyObject) } }

async function keyFor(provider, kid, retry = true) {
  const c = cache[provider];
  if (!c || Date.now() - c.at > 3600_000 || (!c.keys.has(kid) && retry)) {
    const r = await fetch(PROVIDERS[provider].jwks);
    if (!r.ok) throw new Error(`jwks ${provider} ${r.status}`);
    const { keys } = await r.json();
    cache[provider] = { at: Date.now(), keys: new Map(keys.map((k) => [k.kid, crypto.createPublicKey({ key: k, format: 'jwk' })])) };
  }
  return cache[provider].keys.get(kid) || null;
}

export function socialEnabled(provider) {
  return !!PROVIDERS[provider] && PROVIDERS[provider].audiences().length > 0;
}

// Retounen { sub, email, emailVerified, name } oswa voye yon erè.
export async function verifySocialToken(provider, idToken, nonce) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('provider');
  const decoded = jwt.decode(String(idToken || ''), { complete: true });
  if (!decoded?.header?.kid) throw new Error('token');
  const key = await keyFor(provider, decoded.header.kid);
  if (!key) throw new Error('kid');
  const claims = jwt.verify(idToken, key, {
    algorithms: ['RS256'],
    issuer: p.issuers,
    audience: p.audiences(),
  });
  // Apple: nonce lan (SHA-256 nonce app la te bay) anpeche yon moun reitilize yon token.
  if (provider === 'apple' && nonce) {
    const hashed = crypto.createHash('sha256').update(String(nonce)).digest('hex');
    if (claims.nonce !== hashed && claims.nonce !== nonce) throw new Error('nonce');
  }
  if (provider === 'google' && nonce && claims.nonce && claims.nonce !== nonce) throw new Error('nonce');
  return {
    sub: String(claims.sub),
    email: claims.email ? String(claims.email).toLowerCase() : null,
    emailVerified: claims.email_verified === true || claims.email_verified === 'true',
    name: claims.name || [claims.given_name, claims.family_name].filter(Boolean).join(' ') || null,
    givenName: claims.given_name || null,
    familyName: claims.family_name || null,
  };
}
