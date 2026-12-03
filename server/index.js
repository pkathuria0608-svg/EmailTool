// Sales Agent server for Google Cloud Run.
// Google sign-in (domain-restricted), Gmail API sending, Firestore storage,
// Claude on Vertex AI for templates, and built-in click/open tracking.
import express from 'express';
import cookieSession from 'cookie-session';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { OAuth2Client } from 'google-auth-library';
import { Firestore, FieldValue } from '@google-cloud/firestore';
import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import {
  buildEmail, buildMime, urlsIn, utm, isEmail, isAllowed, csvList, encrypt, decrypt,
  genPrompt, parseDrafts, cleanTemplate, cleanCompany, newId, safeUrl, cleanHeader,
} from './lib.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const cfg = {
  port: parseInt(process.env.PORT || '8080', 10),
  baseUrl: (process.env.BASE_URL || '').replace(/\/$/, ''),
  project: process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || '',
  vertexRegion: process.env.VERTEX_REGION || 'global',
  model: process.env.CLAUDE_MODEL || 'claude-sonnet-5-5',
  clientId: process.env.OAUTH_CLIENT_ID || '',
  clientSecret: process.env.OAUTH_CLIENT_SECRET || '',
  sessionSecret: process.env.SESSION_SECRET || '',
  allow: { domains: csvList(process.env.ALLOWED_DOMAIN), emails: csvList(process.env.ALLOWED_EMAILS) },
  prod: process.env.NODE_ENV === 'production',
};
if (!cfg.sessionSecret || cfg.sessionSecret.length < 32) {
  if (cfg.prod) throw new Error('SESSION_SECRET (32+ chars) is required');
  cfg.sessionSecret = crypto.randomBytes(32).toString('hex');
  console.warn('SESSION_SECRET not set: using a random one (dev only).');
}
if (!cfg.allow.domains.length && !cfg.allow.emails.length) console.warn('ALLOWED_DOMAIN / ALLOWED_EMAILS empty: nobody can sign in.');

const SCOPES = [
  'openid', 'email', 'profile',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.metadata',
];

const db = new Firestore(cfg.project ? { projectId: cfg.project } : {});
const col = { users: db.collection('users'), templates: db.collection('templates'), sends: db.collection('sends'), links: db.collection('links') };
const companyRef = db.doc('config/company');
let vertex = null;
const getVertex = () => (vertex ||= new AnthropicVertex({ projectId: cfg.project || undefined, region: cfg.vertexRegion }));

const baseUrl = (req) => cfg.baseUrl || `${req.protocol}://${req.get('host')}`;
const oauth = (req) => new OAuth2Client(cfg.clientId, cfg.clientSecret, `${baseUrl(req)}/auth/callback`);

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '200kb' }));
app.use(cookieSession({ name: 'sa', keys: [cfg.sessionSecret], maxAge: 7 * 24 * 3600 * 1000, sameSite: 'lax', secure: cfg.prod, httpOnly: true }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ---------- Auth ---------- */
app.get('/auth/login', (req, res) => {
  if (!cfg.clientId) return res.status(500).send('OAuth is not configured (OAUTH_CLIENT_ID missing).');
  const state = crypto.randomBytes(16).toString('hex');
  req.session.state = state;
  const url = oauth(req).generateAuthUrl({
    access_type: 'offline', prompt: 'consent', scope: SCOPES, state, include_granted_scopes: true,
    ...(cfg.allow.domains.length === 1 && cfg.allow.domains[0] !== '*' ? { hd: cfg.allow.domains[0] } : {}),
  });
  res.redirect(url);
});

app.get('/auth/callback', wrap(async (req, res) => {
  const { code, state, error } = req.query;
  if (error) return res.redirect('/?signin=' + encodeURIComponent(String(error)));
  if (!code || !state || state !== req.session.state) return res.status(400).send('Sign-in expired. <a href="/auth/login">Try again</a>.');
  req.session.state = null;
  const client = oauth(req);
  const { tokens } = await client.getToken(String(code));
  const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: cfg.clientId });
  const p = ticket.getPayload();
  const email = String(p.email || '').toLowerCase();
  if (!p.email_verified || !isAllowed(email, cfg.allow)) {
    req.session = null;
    return res.status(403).send(`<p>${cleanHeader(email).replace(/[<>&"']/g, '')} isn't allowed to use this app.</p><p><a href="/">Back</a></p>`);
  }
  const granted = String(tokens.scope || '');
  const data = { email, name: p.name || '', picture: safeUrl(p.picture), lastLogin: Date.now(), scopes: granted };
  if (tokens.refresh_token) data.refreshToken = encrypt(tokens.refresh_token, cfg.sessionSecret);
  await col.users.doc(email).set(data, { merge: true });
  req.session.user = { email, name: p.name || '' };
  res.redirect('/');
}));

app.post('/auth/logout', (req, res) => { req.session = null; res.json({ ok: true }); });

/* ---------- Public tracking endpoints ---------- */
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
app.get('/r/:id', wrap(async (req, res) => {
  const id = String(req.params.id).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
  const ref = col.links.doc(id || 'none');
  const snap = await ref.get();
  const url = snap.exists ? safeUrl(snap.get('url')) : '';
  if (!url) return res.status(404).send('This link is no longer available.');
  const now = Date.now();
  ref.update({ clicks: FieldValue.increment(1), lastClickAt: now, ...(snap.get('firstClickAt') ? {} : { firstClickAt: now }) }).catch(() => {});
  const sid = snap.get('sendId');
  if (sid) col.sends.doc(sid).update({ clicks: FieldValue.increment(1), lastClickAt: now }).catch(() => {});
  res.set('Cache-Control', 'no-store').redirect(302, url);
}));
app.get('/o/:id.gif', (req, res) => {
  const id = String(req.params.id).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
  if (id) {
    const now = Date.now();
    col.sends.doc(id).get().then((s) => {
      if (s.exists) return s.ref.update({ opens: FieldValue.increment(1), lastOpenAt: now, ...(s.get('firstOpenAt') ? {} : { firstOpenAt: now }) });
    }).catch(() => {});
  }
  res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, max-age=0' }).send(GIF);
});
app.get('/healthz', (req, res) => res.json({ ok: true }));

/* ---------- API (signed-in users only) ---------- */
const api = express.Router();
api.use((req, res, next) => {
  if (!req.session?.user) return res.status(401).json({ error: 'signin_required' });
  if (req.method !== 'GET' && req.get('x-requested-with') !== 'sales-agent') return res.status(403).json({ error: 'bad_origin' });
  next();
});

const listDocs = async (q) => (await q.get()).docs.map((d) => ({ ...d.data(), id: d.id }));

api.get('/me', (req, res) => res.json({ ...req.session.user, baseUrl: baseUrl(req) }));

api.get('/company', wrap(async (req, res) => { const s = await companyRef.get(); res.json(s.exists ? s.data() : null); }));
api.put('/company', wrap(async (req, res) => {
  const d = { ...cleanCompany(req.body), updatedAt: Date.now(), updatedBy: req.session.user.email };
  await companyRef.set(d);
  res.json(d);
}));

api.get('/templates', wrap(async (req, res) => res.json(await listDocs(col.templates.orderBy('createdAt', 'desc').limit(500)))));
api.post('/templates', wrap(async (req, res) => {
  const d = { ...cleanTemplate(req.body), createdAt: Date.now(), createdBy: req.session.user.email };
  const ref = await col.templates.add(d);
  res.json({ ...d, id: ref.id });
}));
api.put('/templates/:id', wrap(async (req, res) => {
  const ref = col.templates.doc(String(req.params.id));
  if (!(await ref.get()).exists) return res.status(404).json({ error: 'not_found' });
  const d = { ...cleanTemplate(req.body), updatedAt: Date.now(), updatedBy: req.session.user.email };
  await ref.set(d, { merge: true });
  res.json({ ...d, id: ref.id });
}));
api.delete('/templates/:id', wrap(async (req, res) => { await col.templates.doc(String(req.params.id)).delete(); res.json({ ok: true }); }));

api.post('/templates/generate', wrap(async (req, res) => {
  const s = await companyRef.get();
  if (!s.exists) return res.status(400).json({ error: 'company_profile_missing' });
  const b = req.body || {};
  const opts = { n: b.n, goal: String(b.goal || '').slice(0, 200), audience: String(b.audience || '').slice(0, 300), region: String(b.region || '').slice(0, 40), language: String(b.language || '').slice(0, 40), tone: String(b.tone || '').slice(0, 60), extra: String(b.extra || '').slice(0, 300) };
  try {
    const msg = await getVertex().messages.create({ model: cfg.model, max_tokens: 4000, messages: [{ role: 'user', content: genPrompt(s.data(), opts) }] });
    const text = (msg.content || []).filter((x) => x.type === 'text').map((x) => x.text).join('');
    const drafts = parseDrafts(text).map((d) => ({ ...d, goal: opts.goal, region: opts.region, language: opts.language }));
    if (!drafts.length) return res.status(502).json({ error: 'no_drafts' });
    res.json({ drafts });
  } catch (e) {
    console.error('vertex error', e?.status, e?.message);
    res.status(502).json({ error: 'ai_unavailable', detail: e?.status === 404 ? 'Model not enabled in Vertex AI Model Garden for this project/region.' : e?.status === 403 ? 'Service account lacks Vertex AI access.' : 'Template generation failed.' });
  }
}));

// Gmail client for the signed-in user (refreshes access tokens automatically).
async function gmailFor(email) {
  const u = await col.users.doc(email).get();
  const enc = u.exists && u.get('refreshToken');
  if (!enc) { const e = new Error('gmail_not_connected'); e.code = 'gmail_not_connected'; throw e; }
  const c = new OAuth2Client(cfg.clientId, cfg.clientSecret);
  c.setCredentials({ refresh_token: decrypt(enc, cfg.sessionSecret) });
  return { client: c, name: u.get('name') || '' };
}
const gmailErr = (e) => {
  const status = e?.response?.status || e?.status;
  const reason = e?.response?.data?.error?.message || e?.message || 'error';
  if (e?.code === 'gmail_not_connected' || /invalid_grant/i.test(reason)) return { code: 'reauth', status: 401, message: 'Gmail access expired. Sign out and sign in again.' };
  if (status === 403 && /insufficient/i.test(reason)) return { code: 'scope', status: 403, message: 'Gmail permission missing. Sign out and sign in again, allowing Gmail access.' };
  if (status === 429 || /rate|quota|limit/i.test(reason)) return { code: 'limit', status: 429, message: 'Gmail sending limit reached. Try again later.' };
  if (status === 400) return { code: 'rejected', status: 400, message: 'Gmail rejected this email: ' + reason.slice(0, 200) };
  return { code: 'unknown', status: 502, message: 'Gmail did not confirm the send: ' + reason.slice(0, 200) };
};

api.post('/send', wrap(async (req, res) => {
  const me = req.session.user.email;
  const b = req.body || {};
  const r = b.recipient || {};
  const to = String(r.email || '').trim().toLowerCase();
  if (!isEmail(to)) return res.status(400).json({ error: 'invalid_email' });
  const tSnap = await col.templates.doc(String(b.templateId || 'none')).get();
  if (!tSnap.exists) return res.status(404).json({ error: 'template_not_found' });
  const t = tSnap.data();
  const c = (await companyRef.get()).data() || {};
  const test = !!b.test;
  const campaign = String(b.campaign || t.name).slice(0, 120);
  const recipient = { email: to, first: String(r.first || '').slice(0, 80), company: String(r.company || '').slice(0, 120) };
  const sendRef = col.sends.doc(newId());
  const sid = sendRef.id;
  const base = baseUrl(req);

  // Tracked links: one redirect per link per recipient (skipped for tests).
  const map = {}, links = [], linkDocs = [];
  for (const u of urlsIn(t, c)) {
    const dest = utm(u, campaign, t.name, test ? '' : sid);
    if (test) { map[u] = dest; continue; }
    const lid = newId();
    map[u] = `${base}/r/${lid}`;
    links.push({ id: lid, url: u });
    linkDocs.push([lid, { url: dest, original: u, sendId: sid, email: to, campaign, template: t.name, templateId: tSnap.id, sender: me, clicks: 0, createdAt: Date.now() }]);
  }
  const pixelUrl = !test && b.trackOpens ? `${base}/o/${sid}.gif` : '';
  const m = buildEmail(t, recipient, map, c, { pixelUrl });

  let g;
  try { g = await gmailFor(me); } catch (e) { const x = gmailErr(e); return res.status(x.status).json({ error: x.code, message: x.message }); }
  // Write the tracked links first so the redirects work as soon as the email lands.
  if (linkDocs.length) { const batch = db.batch(); for (const [id, d] of linkDocs) batch.set(col.links.doc(id), d); await batch.commit(); }

  const raw = buildMime({ fromName: c.senderName || g.name, fromEmail: me, to, subject: test ? `[Test] ${m.subject}` : m.subject, html: m.html, text: m.text });
  const doc = { ...recipient, templateId: tSnap.id, template: t.name, campaign, subject: m.subject, sender: me, sentAt: Date.now(), links, replied: false, clicks: 0, opens: 0, trackOpens: !!pixelUrl };
  try {
    const r2 = await g.client.request({ url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send', method: 'POST', data: { raw } });
    const id = String(r2.data?.id || ''), threadId = String(r2.data?.threadId || '');
    const viewUrl = id ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(me)}#all/${encodeURIComponent(id)}` : '';
    if (!test) await sendRef.set({ ...doc, status: 'sent', gmailId: id, threadId, viewUrl });
    res.json({ ok: true, status: 'sent', sendId: test ? null : sid });
  } catch (e) {
    const x = gmailErr(e);
    const status = x.code === 'unknown' ? 'unknown' : 'failed';
    if (!test) await sendRef.set({ ...doc, status, error: x.message.slice(0, 300) }).catch(() => {});
    res.status(x.status).json({ error: x.code, status, message: x.message });
  }
}));

api.get('/sends', wrap(async (req, res) => res.json(await listDocs(col.sends.orderBy('sentAt', 'desc').limit(1000)))));
api.get('/links', wrap(async (req, res) => res.json(await listDocs(col.links.orderBy('createdAt', 'desc').limit(2000)))));

// Replies can only be checked in the signed-in user's own mailbox.
api.post('/replies/check', wrap(async (req, res) => {
  const me = req.session.user.email;
  const open = (await listDocs(col.sends.where('sender', '==', me).limit(1000)))
    .filter((s) => s.status === 'sent' && !s.replied && s.threadId)
    .sort((a, b) => (a.repliedCheckedAt || 0) - (b.repliedCheckedAt || 0))
    .slice(0, 60);
  let g;
  try { g = await gmailFor(me); } catch (e) { const x = gmailErr(e); return res.status(x.status).json({ error: x.code, message: x.message }); }
  let found = 0, checked = 0;
  for (const s of open) {
    try {
      const r = await g.client.request({ url: `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(s.threadId)}`, params: { format: 'metadata', metadataHeaders: ['From', 'Date'] } });
      checked++;
      const hit = (r.data?.messages || []).find((m) => (m.payload?.headers || []).some((h) => /^from$/i.test(h.name) && String(h.value).toLowerCase().includes(s.email)));
      if (hit) { found++; await col.sends.doc(s.id).update({ replied: true, repliedAt: parseInt(hit.internalDate, 10) || Date.now(), repliedCheckedAt: Date.now() }); }
      else await col.sends.doc(s.id).update({ repliedCheckedAt: Date.now() });
    } catch (e) {
      const x = gmailErr(e);
      if (x.code === 'reauth' || x.code === 'scope') return res.status(x.status).json({ error: x.code, message: x.message, checked, found });
    }
  }
  res.json({ checked, found });
}));

app.use('/api', api);
app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html', maxAge: '5m' }));
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'server_error' });
});

// Seed the company profile and starter templates on first start.
async function seed() {
  try {
    if (!(await companyRef.get()).exists) {
      const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed/company.json'), 'utf8'));
      await companyRef.set({ ...cleanCompany(c), updatedAt: Date.now() });
      const ts = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed/templates.json'), 'utf8'));
      let n = 0;
      for (const t of ts) await col.templates.doc(t.id).set({ ...cleanTemplate(t), createdAt: Date.now() - n++ });
      console.log('Seeded company profile and starter templates.');
    }
  } catch (e) { console.warn('Seed skipped:', e.message); }
}

if (process.env.SKIP_SEED !== '1') seed();
app.listen(cfg.port, () => console.log(`Sales Agent listening on ${cfg.port}`));
export default app;
