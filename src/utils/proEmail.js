// Verifye si yon imèl se yon imèl pwofesyonèl (domèn antrepriz), pa yon imèl gratis.
const FREE_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.fr', 'yahoo.ca', 'yahoo.co.uk', 'ymail.com', 'rocketmail.com',
  'hotmail.com', 'hotmail.fr', 'hotmail.ca', 'hotmail.co.uk', 'outlook.com', 'outlook.fr', 'live.com', 'live.fr', 'live.ca', 'msn.com', 'windowslive.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'aim.com', 'protonmail.com', 'proton.me', 'pm.me', 'tutanota.com', 'tuta.io',
  'gmx.com', 'gmx.fr', 'gmx.net', 'gmx.de', 'mail.com', 'email.com', 'zoho.com', 'zohomail.com', 'yandex.com', 'yandex.ru', 'mail.ru',
  'orange.fr', 'wanadoo.fr', 'free.fr', 'laposte.net', 'sfr.fr', 'neuf.fr', 'bbox.fr', 'web.de', 'qq.com', '163.com', '126.com',
  'hey.com', 'fastmail.com', 'inbox.com', 'mailinator.com', 'guerrillamail.com', 'tempmail.com', '10minutemail.com', 'yopmail.com', 'trashmail.com',
]);
const EMAIL_RE = /^[^\s@]+@([a-z0-9-]+\.)+[a-z]{2,}$/i;

export function emailDomain(email) {
  return String(email || '').trim().toLowerCase().split('@')[1] || '';
}

// retounen null si OK, sinon kòd erè a: 'invalid' | 'free'
export function proEmailError(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(e) || e.length > 160) return 'invalid';
  if (FREE_DOMAINS.has(emailDomain(e))) return 'free';
  return null;
}
