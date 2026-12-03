// Pure helpers: merge fields, email building, MIME, tracking, crypto, prompts.
// No network or database access here, so everything is unit-testable.
import crypto from 'node:crypto';

export const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const safeUrl = (u) => (/^https:\/\//i.test(String(u || '').trim()) ? String(u).trim() : '');

export const slug = (s) =>
  String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'x';

export const isEmail = (e) => /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(String(e || ''));

// Strip anything that could inject extra mail headers.
export const cleanHeader = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();

export const merge = (s, r = {}) =>
  String(s || '')
    .replace(/\{\{\s*first_name\s*\}\}/gi, r.first || 'there')
    .replace(/\{\{\s*company\s*\}\}/gi, r.company || 'your team');

export const ctaOf = (t, c) => safeUrl(t?.ctaUrl) || safeUrl(c?.website);

const URL_RE = /https:\/\/[^\s<>()"']+/g;
const trimPunct = (u) => u.replace(/[.,;:!?]+$/, '');

// All https links a template will contain: the button link plus any in the body.
export function urlsIn(t, c) {
  const set = new Set();
  const cta = ctaOf(t, c);
  if (cta) set.add(cta);
  for (const m of String(t?.body || '').match(URL_RE) || []) set.add(trimPunct(m));
  return [...set];
}

// UTM tags. utm_term carries a random send id, never personal data.
export function utm(url, campaign, tpl, sendId) {
  try {
    const u = new URL(url);
    u.searchParams.set('utm_source', 'sales_agent');
    u.searchParams.set('utm_medium', 'email');
    u.searchParams.set('utm_campaign', slug(campaign));
    u.searchParams.set('utm_content', slug(tpl));
    if (sendId) u.searchParams.set('utm_term', sendId);
    return u.toString();
  } catch {
    return url;
  }
}

// Build subject, HTML and plain text for one recipient.
// map: original url -> tracked url. pixelUrl: optional open-tracking image.
export function buildEmail(t, r, map = {}, c = {}, { pixelUrl = '' } = {}) {
  const tr = (u) => map[u] || u;
  const cta = ctaOf(t, c);
  const cl = t.ctaLabel || 'Book a 15-minute call';
  const body = merge(t.body, r);
  const subject = cleanHeader(merge(t.subject, r));
  const tok = /(\{\{\s*cta\s*\}\}|https:\/\/[^\s<>()"']+)/gi;
  const para = (p) =>
    p
      .split(tok)
      .map((part, i) => {
        if (i % 2 === 0) return esc(part).replace(/\n/g, '<br>');
        if (/^\{\{/.test(part))
          return cta
            ? `<a href="${esc(tr(cta))}" style="display:inline-block;background:#ff2e7e;color:#ffffff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:bold">${esc(cl)}</a>`
            : esc(cl);
        const clean = trimPunct(part);
        return `<a href="${esc(tr(clean))}" style="color:#d8165f">${esc(clean)}</a>${esc(part.slice(clean.length))}`;
      })
      .join('');
  const paras = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const sig = [c.senderName, c.senderTitle, c.name, c.phone].filter(Boolean);
  let html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#1a1a1a">${paras
    .map((p) => `<p style="margin:0 0 12px">${para(p)}</p>`)
    .join('')}`;
  if (sig.length) html += `<p style="margin:16px 0 12px">${sig.map((s, i) => (i ? esc(s) : `<b>${esc(s)}</b>`)).join('<br>')}</p>`;
  if (c.optout) html += `<p style="margin:16px 0 0;font-size:12px;color:#6b7c83">${esc(c.optout)}</p>`;
  if (safeUrl(pixelUrl)) html += `<img src="${esc(pixelUrl)}" width="1" height="1" alt="" style="border:0;width:1px;height:1px">`;
  html += '</div>';
  let text = body
    .replace(/\{\{\s*cta\s*\}\}/gi, cta ? `${cl}: ${tr(cta)}` : cl)
    .replace(URL_RE, (m) => {
      const clean = trimPunct(m);
      return tr(clean) + m.slice(clean.length);
    });
  if (sig.length) text += '\n\n' + sig.join('\n');
  if (c.optout) text += '\n\n' + c.optout;
  return { subject, html, text };
}

// RFC 2047 encoded-word for non-ASCII headers.
export const encodeHeader = (s) => {
  const v = cleanHeader(s);
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`;
};

const b64lines = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');

// multipart/alternative message, base64url-encoded for the Gmail API "raw" field.
export function buildMime({ fromName, fromEmail, to, subject, html, text }) {
  if (!isEmail(to)) throw new Error('invalid recipient');
  const boundary = 'sa_' + crypto.randomBytes(12).toString('hex');
  const from = fromName ? `${encodeHeader(fromName.replace(/["\\]/g, ''))} <${cleanHeader(fromEmail)}>` : cleanHeader(fromEmail);
  const lines = [
    `From: ${from}`,
    `To: ${cleanHeader(to)}`,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64lines(text),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64lines(html),
    `--${boundary}--`,
    '',
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}

// Who may sign in. '*' in domains allows any verified Google account.
// Empty config lets nobody in (safe default).
export function isAllowed(email, { domains = [], emails = [] } = {}) {
  const e = String(email || '').toLowerCase();
  if (!isEmail(e)) return false;
  if (emails.includes(e)) return true;
  const d = e.split('@')[1];
  return domains.includes('*') || domains.includes(d);
}

export const csvList = (s) =>
  String(s || '')
    .split(/[,\s]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

// AES-256-GCM for stored Gmail refresh tokens.
const keyFrom = (secret) => crypto.createHash('sha256').update(String(secret) + ':gmail-tokens').digest();
export function encrypt(plain, secret) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64url')).join('.');
}
export function decrypt(blob, secret) {
  const [iv, tag, enc] = String(blob).split('.').map((s) => Buffer.from(s, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', keyFrom(secret), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

export const newId = (n = 12) => crypto.randomBytes(n).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 16) || crypto.randomUUID().slice(0, 16);

const list = (a) =>
  (Array.isArray(a) ? a : String(a || '').split('\n')).map((s) => String(s).trim()).filter(Boolean);

export function genPrompt(c = {}, o = {}) {
  const n = Math.min(5, Math.max(1, parseInt(o.n, 10) || 3));
  return `You write B2B sales emails for ${c.name || 'our company'}. Use ONLY the facts in the profile below. Never invent statistics, customer names, awards, prices or guarantees.

COMPANY PROFILE
About: ${c.about || ''}
Values:
- ${list(c.values).join('\n- ')}
Products and use cases:
- ${list(c.products).join('\n- ')}
Verified proof points:
- ${list(c.proof).join('\n- ') || '(none: do not cite any numbers)'}
House tone: ${c.tone || ''}

TASK: write ${n} distinct email templates.
Goal: ${o.goal || 'First pitch'}
Audience: ${o.audience || 'SME business owners and sales heads'}
Region: ${o.region || 'India'}  Language: ${o.language || 'English'}
Tone: ${o.tone || 'Warm and consultative'}
Extra guidance: ${o.extra || 'none'}

RULES: subject under 60 characters and may use {{first_name}} or {{company}}; body 70-140 words, plain text, short paragraphs separated by a blank line; start with "Hi {{first_name}},"; mention {{company}} naturally once; put the call to action on its own line as exactly {{cta}}; build each template around a different company value or angle; no signature, no sign-off name, no placeholders other than {{first_name}}, {{company}}, {{cta}}; respect local business etiquette for the region.

Return ONLY a JSON array, no prose: [{"name":"short template name","angle":"value or angle used","subject":"...","body":"...","cta_label":"button text, 2-5 words"}]`;
}

export function parseDrafts(text) {
  const t = String(text || '');
  const a = t.indexOf('[');
  const z = t.lastIndexOf(']');
  if (a < 0 || z <= a) return [];
  let arr;
  try {
    arr = JSON.parse(t.slice(a, z + 1));
  } catch {
    return [];
  }
  return (Array.isArray(arr) ? arr : [])
    .filter((d) => d && d.subject && d.body)
    .slice(0, 5)
    .map((d) => ({
      name: String(d.name || 'Template').slice(0, 120),
      angle: String(d.angle || '').slice(0, 120),
      subject: String(d.subject).slice(0, 200),
      body: String(d.body).slice(0, 5000),
      ctaLabel: String(d.cta_label || 'Book a 15-minute call').slice(0, 60),
    }));
}

// Sanitise template input from the browser.
export function cleanTemplate(b = {}) {
  const s = (v, n) => String(v ?? '').slice(0, n);
  return {
    name: s(b.name, 120).trim() || 'Untitled',
    goal: s(b.goal, 120),
    region: s(b.region, 60),
    language: s(b.language, 60),
    angle: s(b.angle, 120),
    subject: s(b.subject, 200),
    body: s(b.body, 5000),
    ctaLabel: s(b.ctaLabel, 60),
    ctaUrl: safeUrl(b.ctaUrl),
  };
}

export function cleanCompany(b = {}) {
  const s = (v, n) => String(v ?? '').slice(0, n).trim();
  const l = (v) => list(v).slice(0, 30).map((x) => x.slice(0, 300));
  return {
    name: s(b.name, 120),
    website: safeUrl(b.website),
    about: s(b.about, 1500),
    values: l(b.values),
    products: l(b.products),
    proof: l(b.proof),
    tone: s(b.tone, 300),
    senderName: s(b.senderName, 80),
    senderTitle: s(b.senderTitle, 80),
    phone: s(b.phone, 40),
    optout: s(b.optout, 300),
  };
}
