import { Router } from 'express';
import { prisma } from '../utils/db.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { leadLimiter } from '../middleware/rateLimit.js';
import { notifyAdmins } from '../utils/notify.js';
import { sendEmail, renderEmail, emailEnabled } from '../utils/email.js';
import { proEmailError } from '../utils/proEmail.js';

// ---------------------------------------------------------------------------
// DEMANN KONT ANTREPRIZ — fòmilè piblik "Pale ak ekip la"
//   Piblik: POST /business-leads
//   Admin:  GET /admin/business-leads, PATCH /admin/business-leads/:id
// Kont Antrepriz pa ouvri dirèkteman ankò: ekip la kontakte sosyete a.
// ---------------------------------------------------------------------------
export const businessLeadsRouter = Router();
export const adminBusinessLeadsRouter = Router();
adminBusinessLeadsRouter.use(requireAuth);

const STATUSES = ['nouveau', 'contacte', 'converti', 'rejete'];
const LIMITS = { companyName: 160, legalForm: 60, sector: 80, city: 80, country: 60, website: 200, employeesRange: 30, monthlyVolume: 40, contactName: 120, jobTitle: 100, email: 160, phone: 40, message: 1500 };
const ERR = {
  fr: { required: 'Veuillez remplir tous les champs obligatoires.', invalid: 'Adresse e-mail invalide.', free: 'Veuillez utiliser une adresse e-mail professionnelle (pas Gmail, Yahoo, Hotmail…).', phone: 'Numéro de téléphone invalide.', server: 'Une erreur est survenue. Réessayez.' },
  ht: { required: 'Tanpri ranpli tout chan obligatwa yo.', invalid: 'Adrès imèl la pa valab.', free: 'Tanpri sèvi ak yon imèl pwofesyonèl (pa Gmail, Yahoo, Hotmail…).', phone: 'Nimewo telefòn nan pa valab.', server: 'Gen yon erè. Eseye ankò.' },
  en: { required: 'Please fill in all required fields.', invalid: 'Invalid email address.', free: 'Please use a professional email address (not Gmail, Yahoo, Hotmail…).', phone: 'Invalid phone number.', server: 'Something went wrong. Please try again.' },
};

function clean(body) {
  const d = {};
  for (const [k, max] of Object.entries(LIMITS)) {
    const v = typeof body?.[k] === 'string' ? body[k].trim().slice(0, max) : '';
    d[k] = v || null;
  }
  if (d.email) d.email = d.email.toLowerCase();
  return d;
}

businessLeadsRouter.post('/', leadLimiter, async (req, res) => {
  const lang = ['fr', 'ht', 'en'].includes(req.body?.lang) ? req.body.lang : 'fr';
  const E = ERR[lang];
  try {
    if (req.body?.company_site) return res.status(201).json({ ok: true }); // pyèj pou robo (chan kache)
    const d = clean(req.body);
    if (!d.companyName || !d.contactName || !d.email || !d.phone || !d.legalForm || !d.sector || !d.monthlyVolume) return res.status(400).json({ error: E.required, field: 'required' });
    const emErr = proEmailError(d.email);
    if (emErr) return res.status(400).json({ error: E[emErr], field: 'email' });
    if (d.phone.replace(/\D/g, '').length < 8) return res.status(400).json({ error: E.phone, field: 'phone' });

    const lead = await prisma.businessLead.create({ data: { ...d, lang, ip: String(req.ip || '').slice(0, 60) } });

    notifyAdmins({ title: 'Nouvelle demande Entreprise', body: `${d.companyName} — ${d.contactName} (${d.email})`, type: 'business' }).catch(() => {});
    if (emailEnabled()) {
      const rows = [['Société', d.companyName], ['Forme', d.legalForm], ['Secteur', d.sector], ['Ville', [d.city, d.country].filter(Boolean).join(', ')], ['Site web', d.website], ['Employés', d.employeesRange], ['Volume mensuel', d.monthlyVolume], ['Contact', d.contactName], ['Fonction', d.jobTitle], ['E-mail', d.email], ['Téléphone', d.phone]];
      if (process.env.SALES_EMAIL) {
        sendEmail({ to: process.env.SALES_EMAIL, subject: `Demande Entreprise — ${d.companyName}`, html: renderEmail({ lang: 'fr', badge: 'Entreprise', tone: 'blue', title: 'Nouvelle demande de compte Entreprise', intro: d.message || 'Aucun message.', rows }), text: rows.map(([k, v]) => `${k}: ${v || '-'}`).join('\n') }).catch((e) => console.error('[lead] sales email', e.message));
      }
      const C = {
        fr: { badge: 'Demande reçue', title: 'Merci, nous avons bien reçu votre demande', hello: `Bonjour ${d.contactName},`, intro: `Merci de l’intérêt de ${d.companyName} pour BLICPay Entreprise. Un membre de notre équipe vous contactera prochainement pour la suite de l’ouverture.`, subject: 'BLICPay Entreprise — demande reçue' },
        ht: { badge: 'Demann resevwa', title: 'Mèsi, nou resevwa demann ou an', hello: `Bonjou ${d.contactName},`, intro: `Mèsi paske ${d.companyName} enterese nan BLICPay Antrepriz. Yon manm ekip nou an ap kontakte w byento pou kontinye ouvèti a.`, subject: 'BLICPay Antrepriz — demann resevwa' },
        en: { badge: 'Request received', title: 'Thanks, we’ve received your request', hello: `Hello ${d.contactName},`, intro: `Thank you for ${d.companyName}’s interest in BLICPay Business. A member of our team will contact you shortly about next steps.`, subject: 'BLICPay Business — request received' },
      }[lang];
      sendEmail({ to: d.email, subject: C.subject, html: renderEmail({ lang, badge: C.badge, tone: 'green', title: C.title, hello: C.hello, intro: C.intro }), text: `${C.hello}\n\n${C.intro}` }).catch((e) => console.error('[lead] confirm email', e.message));
    }
    res.status(201).json({ ok: true, id: lead.id });
  } catch (err) {
    console.error('Business lead error:', err);
    res.status(500).json({ error: E.server });
  }
});

adminBusinessLeadsRouter.get('/business-leads', requireAdmin, async (req, res) => {
  try {
    const status = STATUSES.includes(req.query.status) ? req.query.status : undefined;
    const leads = await prisma.businessLead.findMany({ where: status ? { status } : {}, orderBy: { createdAt: 'desc' }, take: 300 });
    const counts = await prisma.businessLead.groupBy({ by: ['status'], _count: true });
    res.json({ leads, counts: Object.fromEntries(counts.map((c) => [c.status, c._count])) });
  } catch (err) {
    console.error('Admin list leads error:', err);
    res.status(500).json({ error: 'Nou pa t ka jwenn demann yo.' });
  }
});

adminBusinessLeadsRouter.patch('/business-leads/:id', requireAdmin, async (req, res) => {
  try {
    const data = {};
    if (req.body?.status !== undefined) {
      if (!STATUSES.includes(req.body.status)) return res.status(400).json({ error: 'Estati pa valab.' });
      data.status = req.body.status;
    }
    if (typeof req.body?.adminNote === 'string') data.adminNote = req.body.adminNote.trim().slice(0, 1000) || null;
    const lead = await prisma.businessLead.update({ where: { id: req.params.id }, data });
    res.json({ lead });
  } catch (err) {
    console.error('Admin update lead error:', err);
    res.status(404).json({ error: 'Demann nan pa jwenn.' });
  }
});
