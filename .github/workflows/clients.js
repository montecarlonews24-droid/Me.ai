// Me.ai Client Scout — بيلاقي شركات عندها موقع بس ما عندها تطبيق، وبيبعتلها إيميل قصير من moe.apps.studio
//  find : كل ليلة: قطاع + مدينة بالخليج وقطاع + مدينة بالغرب → شركات → فحص الموقع → إيميل الشركة → رسالة شخصية
//  send : كل ساعة: بيقرأ الردود (STOP بيوقف، الرد بيوصل Push)، وبيبعت إيميل واحد إذا الساعة دوام عند الزبون
// الإرسال: OUTREACH_GMAIL_USER + OUTREACH_GMAIL_PASS (App Password). بدونهم: بيجهّز الرسائل بس.
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

const MODE = process.argv[2] || 'send';
const FILE = path.join(process.cwd(), 'reports', 'clients.json');
const USER = (process.env.OUTREACH_GMAIL_USER || 'moe.apps.studio@gmail.com').trim();
const PASS = (process.env.OUTREACH_GMAIL_PASS || '').replace(/\s+/g, '');
const KEYS = (process.env.GEMINI_API_KEY || '').split(',').map(s => s.trim()).filter(Boolean);
const MODELS = ['gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const PLAY = 'https://play.google.com/store/search?q=MonteCarlo%20News24&c=apps';
const log = (...a) => console.log('[clients]', ...a);

// الأسواق: الخليج بالعربي، والغرب بالإنجليزي (ألمانيا والنمسا لا: قانونهم بيمنع الإيميل البارد حتى للشركات)
const GULF = [
  ['Riyadh', 'SA', 'Asia/Riyadh'], ['Jeddah', 'SA', 'Asia/Riyadh'], ['Dammam', 'SA', 'Asia/Riyadh'],
  ['Dubai', 'AE', 'Asia/Dubai'], ['Abu Dhabi', 'AE', 'Asia/Dubai'], ['Sharjah', 'AE', 'Asia/Dubai'],
  ['Kuwait City', 'KW', 'Asia/Kuwait'], ['Doha', 'QA', 'Asia/Qatar'], ['Manama', 'BH', 'Asia/Bahrain'], ['Muscat', 'OM', 'Asia/Muscat']
];
const WEST = [
  ['New York', 'US', 'America/New_York'], ['Miami', 'US', 'America/New_York'], ['Chicago', 'US', 'America/Chicago'],
  ['Houston', 'US', 'America/Chicago'], ['Dallas', 'US', 'America/Chicago'], ['Los Angeles', 'US', 'America/Los_Angeles'],
  ['San Diego', 'US', 'America/Los_Angeles'], ['London', 'GB', 'Europe/London'], ['Manchester', 'GB', 'Europe/London'],
  ['Dublin', 'IE', 'Europe/Dublin'], ['Toronto', 'CA', 'America/Toronto'], ['Sydney', 'AU', 'Australia/Sydney'], ['Melbourne', 'AU', 'Australia/Melbourne']
];
const SECTORS = ['restaurants', 'cafes and coffee shops', 'dental clinics', 'beauty salons and spas', 'gyms and fitness studios', 'boutiques and fashion stores', 'bakeries and dessert shops', 'medical and physiotherapy clinics'];

const load = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return { startedAt: new Date().toISOString(), daily: {}, items: [], seen: [] }; } };
const save = s => {
  s.items = s.items.slice(-400); s.seen = (s.seen || []).slice(-500);
  s.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(s, null, 2));
};
const ammanDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Amman' });
const localHour = tz => Number(new Date().toLocaleString('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }));
const localDow = tz => new Date().toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' });
const domainOf = u => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };

// ---------- Gemini ----------
function json(text) {
  text = String(text).replace(/```json|```/g, '');
  const a = Math.min(...['{', '['].map(c => { const i = text.indexOf(c); return i < 0 ? 1e9 : i; }));
  const b = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  return JSON.parse(text.slice(a, b + 1));
}
async function ask(prompt, search = false) {
  let err = '';
  const start = KEYS.length ? 2 % KEYS.length : 0; // مفتاح ثالث عشان ما ياكل من حصة باقي السكريبتات
  for (const model of MODELS) for (let k = 0; k < KEYS.length; k++) {
    const key = KEYS[(k + start) % KEYS.length];
    try {
      const body = { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: search ? 0.7 : 0.4 } };
      if (search) body.tools = [{ google_search: {} }]; else body.generationConfig.responseMimeType = 'application/json';
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000)
      });
      const d = await r.json();
      if (!r.ok) { err = d.error?.message || r.status; continue; }
      return json((d.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join(''));
    } catch (e) { err = e.message; }
  }
  throw new Error('Gemini failed: ' + err);
}

// ---------- الموقع ----------
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
async function page(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en,ar;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout(15000) });
    if (!r.ok) return '';
    return (await r.text()).slice(0, 600000);
  } catch { return ''; }
}
const BAD_MAIL = /\.(png|jpe?g|gif|webp|svg)$|example\.|sentry|wixpress|godaddy|domain\.com|yourdomain|email\.com|@(?:2x|3x)/i;
// إيميل شكله غلط: كلمة معروفة ولازق فيها حرف أو حرفين (managementl@, infoo@): غالباً النص بالموقع التصق ببعضه
const ROLE_WORDS = 'info|contact|hello|enquiries|enquiry|inquiries|sales|bookings?|reservations?|admin|office|team|support|care|orders|marketing|management|reception|accounts|hr|mail';
const GLUED = new RegExp(`^(?:${ROLE_WORDS})[a-z]{1,2}@`, 'i');
function suspicious(e) {
  const local = String(e || '').split('@')[0].toLowerCase();
  return GLUED.test(e) || /^\d|\.\.|^[._-]|[._-]$/.test(local) || local.length > 40;
}
function emails(html, domain) {
  // أول إشي: روابط mailto، لأنها مكتوبة كاملة ومضبوطة. النص العادي آخر حل
  const links = new Set();
  for (const m of String(html || '').matchAll(/mailto:([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/gi)) {
    const e = decodeURIComponent(m[1]).toLowerCase();
    if (!BAD_MAIL.test(e) && !suspicious(e)) links.add(e);
  }
  const found = new Set(links);
  const decoded = html.replace(/&#64;|\[at\]|\(at\)/gi, '@').replace(/%40/g, '@');
  for (const m of decoded.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
    const e = m[0].toLowerCase().replace(/^mailto:/, '');
    if (!links.size && !BAD_MAIL.test(e) && !suspicious(e) && e.length < 80) found.add(e);
  }
  const list = [...found];
  const role = /^(info|contact|hello|hi|enquir|inquir|sales|booking|bookings|reservations|admin|office|team|support|care|orders|marketing)/;
  return list.sort((a, b) => {
    const sa = (a.endsWith('@' + domain) ? 0 : 2) + (role.test(a) ? 0 : 1);
    const sb = (b.endsWith('@' + domain) ? 0 : 2) + (role.test(b) ? 0 : 1);
    return sa - sb;
  });
}
const plain = h => h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&amp;/g, ' ').replace(/\s+/g, ' ').trim();

async function check(c) {
  const home = await page(c.website);
  if (!home) return { skip: 'site not reachable' };
  if (/play\.google\.com\/store\/apps|apps\.apple\.com|itunes\.apple\.com\/[a-z]{2}\/app/i.test(home)) return { skip: 'already has an app' };
  const domain = domainOf(c.website);
  let mails = emails(home, domain);
  if (!mails.length) {
    const base = c.website.replace(/\/+$/, '');
    for (const p of ['/contact', '/contact-us', '/pages/contact', '/contactus', '/en/contact', '/ar/contact', '/about']) {
      const h = await page(base + p);
      if (h && /play\.google\.com\/store\/apps|apps\.apple\.com/i.test(h)) return { skip: 'already has an app' };
      mails = emails(h, domain);
      if (mails.length) break;
    }
  }
  if (!mails.length) return { skip: 'no public business email' };
  const title = (home.match(/<title[^>]*>([^<]{2,120})/i) || [])[1] || '';
  const desc = (home.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']{2,300})/i) || [])[1] || '';
  return { email: mails[0], domain, about: `${title} | ${desc} | ${plain(home).slice(0, 400)}`.slice(0, 700) };
}

// ---------- find ----------
async function find() {
  const s = load();
  const known = new Set(s.items.map(x => x.domain));
  const day = Math.floor(Date.now() / 86400000);
  const combos = [
    { place: GULF[day % GULF.length], sector: SECTORS[day % SECTORS.length], lang: 'ar' },
    { place: WEST[day % WEST.length], sector: SECTORS[(day + 3) % SECTORS.length], lang: 'en' }
  ];
  for (const cb of combos) {
    const [city, country, tz] = cb.place;
    let list = [];
    try {
      list = await ask(`Use Google Search. Find 15 independent, small or medium ${cb.sector} in ${city} (${country}) that have their OWN official website (not just Instagram, Google Maps, Talabat, Deliveroo, Yelp or a directory). Skip big chains and franchises. Return ONLY JSON: [{"name":"...","website":"https://..."}]`, true);
    } catch (e) { log('search failed', city, e.message); continue; }
    if (!Array.isArray(list)) list = list.items || list.results || [];
    const ok = [];
    for (const c of list.slice(0, 15)) {
      if (!c?.website || !/^https?:\/\//.test(c.website)) continue;
      const d = domainOf(c.website);
      if (!d || known.has(d) || /instagram|facebook|google|talabat|deliveroo|yelp|tripadvisor|zomato|ubereats|linktr/.test(d)) continue;
      known.add(d);
      const r = await check(c);
      if (r.skip) { log('skip', d, r.skip); continue; }
      ok.push({ ...c, ...r, city, country, tz, lang: cb.lang, sector: cb.sector });
      if (ok.length >= 7) break;
    }
    log(`${city} ${cb.sector}: ${list.length} found, ${ok.length} without app and with email`);
    if (!ok.length) continue;

    let drafts = [];
    try {
      drafts = await ask(`You write short, warm, honest cold emails for Moe, an independent Android app developer (Monte-Carlo24, Amman) who turns business websites into Android apps (and iOS with a partner). He has 5 published apps on Google Play.
Write ONE email per business below, in ${cb.lang === 'ar' ? 'Arabic (clear, polite Gulf-friendly Modern Standard Arabic)' : 'English'}.
Rules: max 90 words body; mention their business name and one concrete thing from their website; suggest 2 app features that fit a ${cb.sector} (e.g. online orders, bookings, push offers, loyalty points); NO price; NO fake claims (do not say you visited or are a customer); end with one simple question like asking if they want a free mockup. His name must be written exactly as "Moe" in Latin letters, in every language (never translate or transliterate it, e.g. never معاذ or مو). No signature, no links (added later). Subject: short, personal, no spam words.
Businesses: ${JSON.stringify(ok.map(x => ({ name: x.name, website: x.website, about: x.about })))}
Return ONLY JSON: [{"website":"...","subject":"...","body":"...","why":"one short line in Arabic: why this business fits"}]`);
    } catch (e) { log('draft failed', e.message); continue; }
    for (const d of Array.isArray(drafts) ? drafts : []) {
      const c = ok.find(x => domainOf(x.website) === domainOf(d.website));
      if (!c || !d.subject || !d.body) continue;
      s.items.push({
        id: c.domain, name: c.name, website: c.website, domain: c.domain, email: c.email, city: c.city, country: c.country, tz: c.tz,
        lang: c.lang, sector: c.sector, why: d.why || '', subject: String(d.subject).slice(0, 120), body: String(d.body).slice(0, 1200),
        status: 'queued', foundAt: new Date().toISOString()
      });
    }
  }
  save(s);
  log('queue:', s.items.filter(x => x.status === 'queued').length);
}

// ---------- replies + send ----------
const footer = lang => lang === 'ar'
  ? `\n\nمع التحية،\nMoe Saeb\nMonte-Carlo24 · تطوير تطبيقات أندرويد · عمّان، الأردن\nتطبيقاتنا على Google Play: ${PLAY}\n\nإذا ما بدك رسائل مني، رد بكلمة STOP وما رح أراسلك مرة ثانية.`
  : `\n\nBest,\nMoe Saeb\nMonte-Carlo24 · Android app studio · Amman, Jordan\nOur apps on Google Play: ${PLAY}\n\nIf you'd rather not hear from me, just reply STOP and I won't email again.`;

async function replies(s) {
  const { ImapFlow } = require('imapflow');
  const im = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: USER, pass: PASS }, logger: false });
  await im.connect();
  const byMail = new Map(s.items.filter(x => x.sentAt).map(x => [x.email, x]));
  const seen = new Set(s.seen || []);
  const fresh = [];
  const lock = await im.getMailboxLock('INBOX');
  try {
    const since = new Date(Date.now() - 20 * 86400000);
    for await (const m of im.fetch({ since }, { envelope: true, source: true, uid: true })) {
      const idKey = m.envelope.messageId || String(m.uid);
      if (seen.has(idKey)) continue;
      seen.add(idKey);
      const from = (m.envelope.from?.[0]?.address || '').toLowerCase();
      const text = m.source.toString('utf8').replace(/=\r?\n/g, '');
      if (/mailer-daemon|postmaster/.test(from)) {
        for (const [mail, it] of byMail) if (text.toLowerCase().includes(mail) && it.status === 'sent') { it.status = 'bounced'; log('bounced', mail); }
        continue;
      }
      const it = byMail.get(from);
      if (!it) continue;
      const body = text.split(/\r?\n\r?\n/).slice(1).join('\n');
      if (/\bstop\b|unsubscribe|remove me|not interested|لا ترسل|توقف|الغاء الاشتراك|إلغاء الاشتراك|لا شكرا|غير مهتم/i.test(body.slice(0, 1500))) {
        it.status = 'stopped'; log('stop', from);
      } else {
        it.status = 'replied'; it.replyAt = new Date().toISOString();
        it.reply = plain(body).slice(0, 400);
        fresh.push(it);
      }
    }
  } finally { lock.release(); await im.logout().catch(() => {}); }
  s.seen = [...seen];
  if (fresh.length && process.env.FCM_SERVICE_ACCOUNT) {
    const push = require('./push.cjs');
    for (const it of fresh) await push.lead({ title: `${it.name} (${it.city}) رد على إيميلك`, url: 'https://mail.google.com/mail/u/?authuser=' + USER, platform: 'Client', head: '📩 زبون رد عليك!' }).catch(e => log('push', e.message));
  }
  log('replies:', fresh.length);
}

async function send() {
  const s = load();
  if (!PASS) { log('OUTREACH_GMAIL_PASS missing: drafts only, nothing sent'); save(s); return; }
  try { await replies(s); } catch (e) { log('imap failed:', e.message); }
  const days = (Date.now() - new Date(s.startedAt).getTime()) / 86400000;
  const cap = days < 14 ? 5 : 10;
  const today = ammanDay();
  s.daily = Object.fromEntries(Object.entries(s.daily || {}).filter(([d]) => d >= today.slice(0, 7)));
  if ((s.daily[today] || 0) >= cap) { log(`cap ${cap} reached today`); save(s); return; }
  // قبل ما نبعت: منتأكد إنه دومين الإيميل موجود وإله سيرفر إيميل (MX). الإيميل الغلط بيرجع، وكثرة المرتجع بتضر الحساب
  const dns = require('dns').promises;
  async function mailOk(email) {
    const dom = String(email || '').split('@')[1];
    if (!dom) return false;
    try { const mx = await dns.resolveMx(dom); return mx.length > 0; } catch { return false; }
  }
  // 🛑 حماية الحساب: إذا الإيميلات المرتجعة صارت أكثر من 10% (من آخر 10 وطالع)، منوقف الإرسال ومنبعت تنبيه لنفس الإيميل
  if (!s.guardSince) s.guardSince = new Date().toISOString();
  const recent = s.items.filter(x => x.sentAt && x.sentAt >= s.guardSince);
  const bounced = recent.filter(x => x.status === 'bounced').length;
  if (recent.length >= 10 && bounced / recent.length > 0.10) {
    if (!s.paused) {
      s.paused = new Date().toISOString();
      try {
        const nm = require('nodemailer');
        await nm.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: USER, pass: PASS } }).sendMail({
          from: `"Me.ai Client Scout" <${USER}>`, to: USER,
          subject: '🛑 كشّاف الزباين وقف الإرسال',
          text: `انبعت ${recent.length} إيميل ورجع منهم ${bounced} (${Math.round(bounced / recent.length * 100)}%). وقفت الإرسال عشان ما يتضرر الحساب.\nاحكي مع Claude عشان يراجع الإيميلات ويرجّع الإرسال.`
        });
      } catch (e) { log('alert mail failed', e.message); }
      log(`PAUSED: ${bounced}/${recent.length} bounced`);
    }
    save(s); return;
  }
  if (s.paused) { log('paused'); save(s); return; }
  let it = null;
  for (const x of s.items) {
    if (x.status !== 'queued') continue;
    const h = localHour(x.tz), dow = localDow(x.tz);
    const weekend = x.lang === 'ar' ? ['Fri', 'Sat'] : ['Sat', 'Sun'];
    if (!(h >= 9 && h < 17 && !weekend.includes(dow))) continue;
    if (suspicious(x.email)) { x.status = 'invalid'; log('suspicious address, skipped', x.email); continue; }
    if (!(await mailOk(x.email))) { x.status = 'invalid'; log('no mail server, skipped', x.email); continue; }
    it = x; break;
  }
  if (!it) { log('nothing to send now (outside business hours or empty queue)'); save(s); return; }
  const nodemailer = require('nodemailer');
  const t = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: USER, pass: PASS } });
  try {
    await t.sendMail({ from: `"Moe Saeb · Monte-Carlo24" <${USER}>`, to: it.email, subject: it.subject, text: it.body + footer(it.lang) });
    it.status = 'sent'; it.sentAt = new Date().toISOString();
    s.daily[today] = (s.daily[today] || 0) + 1;
    log('sent', it.email, it.city);
  } catch (e) { it.status = 'error'; it.error = e.message.slice(0, 200); log('send failed', e.message); }
  save(s);
}

(MODE === 'find' ? find() : send()).catch(e => { console.error(e.message); process.exit(1); });
