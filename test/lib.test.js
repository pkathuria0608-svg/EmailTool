import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEmail, buildMime, urlsIn, utm, isAllowed, csvList, encrypt, decrypt,
  parseDrafts, cleanTemplate, cleanCompany, merge, encodeHeader,
} from '../server/lib.js';

const company = { name: 'Knowlarity', website: 'https://www.knowlarity.com', senderName: 'Pankaj', senderTitle: 'Delivery Head', optout: 'Reply "no thanks" to opt out.' };
const tpl = { name: 'Intro', subject: 'Hi {{first_name}} at {{company}}', body: 'Hi {{first_name}},\n\nSee https://example.com/demo.\n\n{{cta}}', ctaLabel: 'Book', ctaUrl: '' };

test('merge fills fields with fallbacks', () => {
  assert.equal(merge('Hi {{first_name}} / {{ company }}', { first: 'Priya', company: 'Acme' }), 'Hi Priya / Acme');
  assert.equal(merge('Hi {{first_name}}', {}), 'Hi there');
});

test('urlsIn collects CTA and body links without trailing punctuation', () => {
  assert.deepEqual(urlsIn(tpl, company), ['https://www.knowlarity.com', 'https://example.com/demo']);
});

test('utm adds tags and no personal data', () => {
  const u = new URL(utm('https://x.com/a?b=1', 'Voice AI Dec', 'Intro', 'abc123'));
  assert.equal(u.searchParams.get('utm_campaign'), 'voice-ai-dec');
  assert.equal(u.searchParams.get('utm_term'), 'abc123');
  assert.equal(u.searchParams.get('b'), '1');
});

test('buildEmail rewrites links, escapes input and adds pixel', () => {
  const map = { 'https://www.knowlarity.com': 'https://app/r/L1', 'https://example.com/demo': 'https://app/r/L2' };
  const m = buildEmail(tpl, { first: '<b>Priya</b>', company: 'Acme' }, map, company, { pixelUrl: 'https://app/o/S1.gif' });
  assert.equal(m.subject, 'Hi <b>Priya</b> at Acme');
  assert.match(m.html, /&lt;b&gt;Priya&lt;\/b&gt;/);
  assert.match(m.html, /href="https:\/\/app\/r\/L1"/);
  assert.match(m.html, /href="https:\/\/app\/r\/L2"/);
  assert.match(m.html, /src="https:\/\/app\/o\/S1.gif"/);
  assert.match(m.text, /Book: https:\/\/app\/r\/L1/);
  assert.match(m.text, /See https:\/\/app\/r\/L2\./);
  assert.match(m.text, /Pankaj\nDelivery Head\nKnowlarity/);
});

test('subject cannot inject headers', () => {
  const m = buildEmail({ ...tpl, subject: 'Hi\r\nBcc: evil@x.com' }, {}, {}, {});
  assert.ok(!/[\r\n]/.test(m.subject));
});

test('buildMime produces decodable multipart with UTF-8 subject', () => {
  const raw = buildMime({ fromName: 'Pankaj', fromEmail: 'p@knowlarity.com', to: 'a@b.com', subject: 'नमस्ते', html: '<p>hi</p>', text: 'hi' });
  const mime = Buffer.from(raw, 'base64url').toString('utf8');
  assert.match(mime, /^From: Pankaj <p@knowlarity.com>\r\nTo: a@b.com\r\nSubject: =\?UTF-8\?B\?/);
  assert.match(mime, /multipart\/alternative/);
  assert.equal(encodeHeader('plain'), 'plain');
  assert.throws(() => buildMime({ fromEmail: 'p@k.com', to: 'bad', subject: '', html: '', text: '' }));
});

test('isAllowed respects domain and email lists', () => {
  const cfg = { domains: csvList('knowlarity.com'), emails: csvList('Partner@Gmail.com, x@y.com') };
  assert.ok(isAllowed('Pankaj@knowlarity.com', cfg));
  assert.ok(isAllowed('partner@gmail.com', cfg));
  assert.ok(!isAllowed('someone@evil-knowlarity.com', cfg));
  assert.ok(!isAllowed('a@knowlarity.com', { domains: [], emails: [] }));
  assert.ok(isAllowed('anyone@gmail.com', { domains: ['*'], emails: [] }));
  assert.ok(!isAllowed('not-an-email', { domains: ['*'], emails: [] }));
});

test('token encryption round-trips and rejects wrong key', () => {
  const blob = encrypt('1//refresh-token', 's'.repeat(40));
  assert.equal(decrypt(blob, 's'.repeat(40)), '1//refresh-token');
  assert.throws(() => decrypt(blob, 't'.repeat(40)));
});

test('parseDrafts tolerates prose around JSON and caps count', () => {
  const d = parseDrafts('Here you go:\n[{"name":"A","subject":"S","body":"B","cta_label":"Go"},{"name":"bad"}]\nThanks');
  assert.equal(d.length, 1);
  assert.equal(d[0].ctaLabel, 'Go');
  assert.deepEqual(parseDrafts('no json'), []);
});

test('cleaners drop unsafe links and split lists', () => {
  assert.equal(cleanTemplate({ ctaUrl: 'javascript:alert(1)' }).ctaUrl, '');
  const c = cleanCompany({ website: 'http://x.com', values: 'A\n\nB' });
  assert.equal(c.website, '');
  assert.deepEqual(c.values, ['A', 'B']);
});
