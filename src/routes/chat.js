import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { Router } from 'express';
import { prisma } from '../utils/db.js';
import { requireAuth, requireAdminOrAgent } from '../middleware/auth.js';
import { chatStartLimiter, chatMsgLimiter } from '../middleware/rateLimit.js';
import { notifyAdmins, notifyUser } from '../utils/notify.js';
import { sendEmail, renderEmail, emailEnabled } from '../utils/email.js';

// ---------------------------------------------------------------------------
// CHAT AN DIRÈK (bul mesaj sou sit la, stil Zendesk)
//   Piblik (vizitè): POST /chat/conversations, GET /chat/conversations/:id?key=,
//                    POST /chat/conversations/:id/messages
//   Ekip (admin + ajan): GET /admin/chat, GET /admin/chat/:id,
//                    POST /admin/chat/:id/messages, POST /admin/chat/:id/status
// Vizitè a idantifye ak yon kle sekrè (visitorKey) sèvè a ba li — pa gen kont obligatwa.
// ---------------------------------------------------------------------------
export const chatRouter = Router();
export const adminChatRouter = Router();
adminChatRouter.use(requireAuth);

const MAX = 2000;
const clean = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '') || null;
const LANGS = ['fr', 'ht', 'en'];
const WELCOME = {
  fr: 'Bonjour 👋 Merci de nous avoir écrit. Un membre de l’équipe BLICPay vous répond ici dès que possible.',
  ht: 'Bonjou 👋 Mèsi paske ou ekri nou. Yon manm ekip BLICPay ap reponn ou isit la pi vit posib.',
  en: 'Hi 👋 Thanks for reaching out. A member of the BLICPay team will reply here as soon as possible.',
};

// Si moun nan voye yon token, nou atache konvèsasyon an ak kont li (opsyonèl).
function optionalUserId(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  try { return jwt.verify(h.slice(7), process.env.JWT_SECRET).sub || null; } catch { return null; }
}

async function loadForVisitor(req) {
  const key = String(req.query.key || req.body?.key || '');
  if (!key) return null;
  const c = await prisma.chatConversation.findUnique({ where: { id: req.params.id } });
  if (!c) return null;
  const a = Buffer.from(c.visitorKey); const b = Buffer.from(key);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? c : null;
}

// Depatman yo (tankou "groups" Zendesk)
export const DEPARTMENTS = {
  general: ['Sipò jeneral', 'Support général', 'General support'],
  deposits: ['Depo ak retrè', 'Dépôts et retraits', 'Deposits & withdrawals'],
  cards: ['Kat ak rechaj', 'Cartes et recharges', 'Cards & top-ups'],
  business: ['Kont Pwo ak Antrepriz', 'Comptes Pro et Entreprise', 'Pro & Business accounts'],
  compliance: ['Verifikasyon (KYC)', 'Vérification (KYC)', 'Verification (KYC)'],
  tech: ['Pwoblèm teknik', 'Problème technique', 'Technical issue'],
};
const LI = { ht: 0, fr: 1, en: 2 };
const transferText = (lang, dep) => {
  const d = DEPARTMENTS[dep][LI[lang] ?? 1];
  return { ht: `Nou transfere konvèsasyon ou an bay sèvis « ${d} ». Yon ajan ap reponn ou isit la.`, fr: `Votre conversation a été transmise au service « ${d} ». Un agent va vous répondre ici.`, en: `Your conversation was transferred to “${d}”. An agent will reply here.` }[lang] || '';
};

const pubMsg = (m) => ({ id: m.id, sender: m.sender, agentName: m.agentName, body: m.body, createdAt: m.createdAt });

chatRouter.post('/conversations', chatStartLimiter, async (req, res) => {
  try {
    const body = clean(req.body?.message, MAX);
    if (!body) return res.status(400).json({ error: 'Message vide.' });
    const lang = LANGS.includes(req.body?.lang) ? req.body.lang : 'fr';
    const email = clean(req.body?.email, 160);
    const name = clean(req.body?.name, 80);
    const ERR = { fr: ['Veuillez indiquer votre nom.', 'Veuillez indiquer une adresse e-mail valide.'], ht: ['Tanpri mete non ou.', 'Tanpri mete yon adrès imèl valab.'], en: ['Please enter your name.', 'Please enter a valid email address.'] }[lang];
    if (!name || name.length < 2) return res.status(400).json({ error: ERR[0], field: 'name' });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: ERR[1], field: 'email' });
    const visitorKey = crypto.randomBytes(24).toString('hex');
    const userId = optionalUserId(req);
    const conv = await prisma.chatConversation.create({
      data: {
        visitorKey, userId, lang, name, email: email.toLowerCase(),
        page: clean(req.body?.page, 120), ip: String(req.ip || '').slice(0, 60), unreadAgent: 1,
        messages: { create: [{ sender: 'visitor', body }, { sender: 'system', body: WELCOME[lang] }] },
      },
      include: { messages: { orderBy: { createdAt: 'asc' } } },
    });
    notifyAdmins({ title: 'Nouveau message (chat)', body: `${conv.name || 'Visiteur'}: ${body.slice(0, 120)}`, type: 'support' }).catch(() => {});
    res.status(201).json({ id: conv.id, key: visitorKey, status: conv.status, messages: conv.messages.map(pubMsg) });
  } catch (err) {
    console.error('chat start', err);
    res.status(500).json({ error: 'Le message n’a pas pu être envoyé. Réessayez.' });
  }
});

chatRouter.get('/conversations/:id', async (req, res) => {
  try {
    const c = await loadForVisitor(req);
    if (!c) return res.status(404).json({ error: 'Conversation introuvable.' });
    const messages = await prisma.chatMessage.findMany({ where: { conversationId: c.id, sender: { not: 'note' } }, orderBy: { createdAt: 'asc' }, take: 300 });
    if (c.unreadVisitor && req.query.read === '1') await prisma.chatConversation.update({ where: { id: c.id }, data: { unreadVisitor: 0 } });
    res.json({ id: c.id, status: c.status, unread: req.query.read === '1' ? 0 : c.unreadVisitor, messages: messages.map(pubMsg) });
  } catch (err) {
    console.error('chat get', err);
    res.status(500).json({ error: 'Erreur.' });
  }
});

chatRouter.post('/conversations/:id/messages', chatMsgLimiter, async (req, res) => {
  try {
    const c = await loadForVisitor(req);
    if (!c) return res.status(404).json({ error: 'Conversation introuvable.' });
    const body = clean(req.body?.message, MAX);
    if (!body) return res.status(400).json({ error: 'Message vide.' });
    const m = await prisma.chatMessage.create({ data: { conversationId: c.id, sender: 'visitor', body } });
    await prisma.chatConversation.update({ where: { id: c.id }, data: { status: 'open', lastMessageAt: new Date(), unreadAgent: { increment: 1 } } });
    if (c.status === 'closed' || c.unreadAgent === 0) notifyAdmins({ title: 'Nouveau message (chat)', body: `${c.name || 'Visiteur'}: ${body.slice(0, 120)}`, type: 'support' }).catch(() => {});
    res.status(201).json({ message: pubMsg(m) });
  } catch (err) {
    console.error('chat msg', err);
    res.status(500).json({ error: 'Le message n’a pas pu être envoyé.' });
  }
});

// ---------------- Ekip la ----------------
adminChatRouter.get('/chat', requireAdminOrAgent, async (req, res) => {
  try {
    const status = ['open', 'closed'].includes(req.query.status) ? req.query.status : 'open';
    const where = { status };
    if (req.query.view === 'mine') where.assignedToId = req.user.id;
    if (req.query.view === 'unassigned') where.assignedToId = null;
    if (DEPARTMENTS[req.query.department]) where.department = req.query.department;
    const convs = await prisma.chatConversation.findMany({
      where, orderBy: { lastMessageAt: 'desc' }, take: 200,
      include: { messages: { where: { sender: { not: 'note' } }, orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    const unreadTotal = await prisma.chatConversation.aggregate({ _sum: { unreadAgent: true }, where: { status: 'open' } });
    res.json({
      unreadTotal: unreadTotal._sum.unreadAgent || 0,
      conversations: convs.map((c) => ({ id: c.id, name: c.name, email: c.email, userId: c.userId, lang: c.lang, page: c.page, status: c.status, department: c.department, assignedToId: c.assignedToId, assignedToName: c.assignedToName, lastMessageAt: c.lastMessageAt, unread: c.unreadAgent, createdAt: c.createdAt, last: c.messages[0] ? pubMsg(c.messages[0]) : null })),
    });
  } catch (err) {
    console.error('admin chat list', err);
    res.status(500).json({ error: 'Erreur.' });
  }
});

adminChatRouter.get('/chat/:id', requireAdminOrAgent, async (req, res) => {
  try {
    const c = await prisma.chatConversation.findUnique({ where: { id: req.params.id }, include: { messages: { orderBy: { createdAt: 'asc' }, take: 500 } } });
    if (!c) return res.status(404).json({ error: 'Introuvable.' });
    if (c.unreadAgent) await prisma.chatConversation.update({ where: { id: c.id }, data: { unreadAgent: 0 } });
    let user = null;
    if (c.userId) user = await prisma.user.findUnique({ where: { id: c.userId }, select: { id: true, fullName: true, clientId: true, phone: true, email: true } }).catch(() => null);
    res.json({ conversation: { id: c.id, name: c.name, email: c.email, lang: c.lang, page: c.page, status: c.status, department: c.department, assignedToId: c.assignedToId, assignedToName: c.assignedToName, createdAt: c.createdAt, user }, messages: c.messages.map(pubMsg) });
  } catch (err) {
    console.error('admin chat get', err);
    res.status(500).json({ error: 'Erreur.' });
  }
});

adminChatRouter.post('/chat/:id/messages', requireAdminOrAgent, async (req, res) => {
  try {
    const body = clean(req.body?.message, MAX);
    if (!body) return res.status(400).json({ error: 'Message vide.' });
    const c = await prisma.chatConversation.findUnique({ where: { id: req.params.id } });
    if (!c) return res.status(404).json({ error: 'Introuvable.' });
    const agent = await prisma.user.findUnique({ where: { id: req.user.id }, select: { fullName: true } });
    const agentName = (agent?.fullName || 'BLICPay').split(' ')[0];
    const m = await prisma.chatMessage.create({ data: { conversationId: c.id, sender: 'agent', agentName, body } });
    await prisma.chatConversation.update({ where: { id: c.id }, data: { status: 'open', lastMessageAt: new Date(), unreadVisitor: { increment: 1 }, unreadAgent: 0, ...(c.assignedToId ? {} : { assignedToId: req.user.id, assignedToName: agent?.fullName || null }) } });
    // Si vizitè a te kite yon imèl, nou voye repons lan ba li tou.
    if (c.email && emailEnabled()) {
      const T = {
        fr: { subject: 'Réponse de l’équipe BLICPay', title: 'Vous avez une nouvelle réponse', hello: c.name ? `Bonjour ${c.name},` : 'Bonjour,' },
        ht: { subject: 'Repons ekip BLICPay', title: 'Ou gen yon nouvo repons', hello: c.name ? `Bonjou ${c.name},` : 'Bonjou,' },
        en: { subject: 'Reply from the BLICPay team', title: 'You have a new reply', hello: c.name ? `Hello ${c.name},` : 'Hello,' },
      }[c.lang] || null;
      if (T) sendEmail({ to: c.email, subject: T.subject, html: renderEmail({ lang: c.lang, badge: 'Support', tone: 'blue', title: T.title, hello: T.hello, intro: body }), text: `${T.hello}\n\n${body}` }).catch((e) => console.error('[chat] email', e.message));
    }
    res.status(201).json({ message: pubMsg(m) });
  } catch (err) {
    console.error('admin chat reply', err);
    res.status(500).json({ error: 'Erreur.' });
  }
});

adminChatRouter.post('/chat/:id/status', requireAdminOrAgent, async (req, res) => {
  try {
    const status = req.body?.status === 'closed' ? 'closed' : 'open';
    const c = await prisma.chatConversation.update({ where: { id: req.params.id }, data: { status, unreadAgent: 0 } });
    res.json({ id: c.id, status: c.status });
  } catch {
    res.status(404).json({ error: 'Introuvable.' });
  }
});

// Lis ekip la (pou transfere bay yon ajan)
adminChatRouter.get('/chat-team', requireAdminOrAgent, async (req, res) => {
  try {
    const team = await prisma.user.findMany({ where: { role: { in: ['admin', 'agent'] }, blocked: false, deletedAt: null }, select: { id: true, fullName: true, role: true }, orderBy: { fullName: 'asc' } });
    res.json({ team, departments: Object.fromEntries(Object.entries(DEPARTMENTS).map(([k, v]) => [k, v[1]])) });
  } catch (err) {
    console.error('chat team', err);
    res.status(500).json({ error: 'Erreur.' });
  }
});

// Pran konvèsasyon an an chaj
adminChatRouter.post('/chat/:id/assign', requireAdminOrAgent, async (req, res) => {
  try {
    const me = await prisma.user.findUnique({ where: { id: req.user.id }, select: { fullName: true } });
    const c = await prisma.chatConversation.update({ where: { id: req.params.id }, data: { assignedToId: req.user.id, assignedToName: me?.fullName || null } });
    res.json({ id: c.id, assignedToId: c.assignedToId, assignedToName: c.assignedToName });
  } catch {
    res.status(404).json({ error: 'Introuvable.' });
  }
});

// Transfere bay yon lòt depatman ak/oswa yon lòt ajan (tankou Zendesk)
adminChatRouter.post('/chat/:id/transfer', requireAdminOrAgent, async (req, res) => {
  try {
    const c = await prisma.chatConversation.findUnique({ where: { id: req.params.id } });
    if (!c) return res.status(404).json({ error: 'Introuvable.' });
    const department = DEPARTMENTS[req.body?.department] ? req.body.department : c.department;
    let assignedToId = null; let assignedToName = null;
    if (req.body?.assignedToId) {
      const a = await prisma.user.findFirst({ where: { id: req.body.assignedToId, role: { in: ['admin', 'agent'] }, blocked: false, deletedAt: null }, select: { id: true, fullName: true } });
      if (!a) return res.status(400).json({ error: 'Agent introuvable.' });
      assignedToId = a.id; assignedToName = a.fullName;
    }
    const me = await prisma.user.findUnique({ where: { id: req.user.id }, select: { fullName: true } });
    const note = clean(req.body?.note, MAX);
    const depChanged = department !== c.department;
    const ops = [];
    // Nòt entèn pou ekip la (vizitè a pa wè l)
    const who = [depChanged ? `→ ${DEPARTMENTS[department][1]}` : null, assignedToName ? `→ ${assignedToName}` : null].filter(Boolean).join(' ');
    ops.push(prisma.chatMessage.create({ data: { conversationId: c.id, sender: 'note', agentName: (me?.fullName || '').split(' ')[0] || null, body: `Transfert ${who || ''}${note ? `\n${note}` : ''}`.trim() } }));
    // Mesaj sistèm pou vizitè a si depatman an chanje
    if (depChanged) ops.push(prisma.chatMessage.create({ data: { conversationId: c.id, sender: 'system', body: transferText(c.lang, department) } }));
    ops.push(prisma.chatConversation.update({ where: { id: c.id }, data: { department, assignedToId, assignedToName, status: 'open', unreadAgent: 1, ...(depChanged ? { unreadVisitor: { increment: 1 } } : {}) } }));
    await prisma.$transaction(ops);
    const label = `${c.name || 'Visiteur'} — ${DEPARTMENTS[department][1]}`;
    if (assignedToId && assignedToId !== req.user.id) notifyUser(assignedToId, { title: 'Chat transféré vers vous', body: label, type: 'support' }).catch(() => {});
    else notifyAdmins({ title: 'Chat transféré', body: label, type: 'support' }).catch(() => {});
    res.json({ ok: true, department, assignedToId, assignedToName });
  } catch (err) {
    console.error('chat transfer', err);
    res.status(500).json({ error: 'Erreur.' });
  }
});

// Nòt entèn (vizib pou ekip la sèlman)
adminChatRouter.post('/chat/:id/notes', requireAdminOrAgent, async (req, res) => {
  try {
    const body = clean(req.body?.message, MAX);
    if (!body) return res.status(400).json({ error: 'Note vide.' });
    const me = await prisma.user.findUnique({ where: { id: req.user.id }, select: { fullName: true } });
    const m = await prisma.chatMessage.create({ data: { conversationId: req.params.id, sender: 'note', agentName: (me?.fullName || '').split(' ')[0] || null, body } });
    res.status(201).json({ message: pubMsg(m) });
  } catch {
    res.status(404).json({ error: 'Introuvable.' });
  }
});
