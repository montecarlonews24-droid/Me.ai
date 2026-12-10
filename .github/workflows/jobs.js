// Me.ai Job Scout — Agent بيدوّر على شغل فريلانس لـ Moe كل يوم
// الخطوة 1: بحث بـ 3 أسواق (عربي، أمريكا/أوروبا، الشرق الأقصى/أستراليا)
// الخطوة 2: بيتأكد إنه الروابط حقيقية (من نتائج البحث نفسها)
// الخطوة 3: حكم صارم + عرض جاهز لكل فرصة
import fs from 'fs';
import path from 'path';

const KEYS = (process.env.GEMINI_API_KEY || '').split(',').map(s => s.trim()).filter(Boolean);
// كل سكريبت بيبلّش بمفتاح مختلف، عشان ما يخلّصوا حصة نفس المشروع مع بعض (Job Scout يبلّش بأول مفتاح)
const START = Math.max(0, 0) % Math.max(1, KEYS.length);
const ORDERED = KEYS.map((k, i) => [ (i + START) % KEYS.length + 1, KEYS[(i + START) % KEYS.length] ]);
const MODELS = ['gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-4-hydrogen'];
const DIR = path.join(process.cwd(), 'reports');
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Amman' });
const trace = [];

if (!KEYS.length) { console.error('GEMINI_API_KEY missing'); process.exit(1); }
if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });

function log(step, msg) {
  console.log(`[${step}] ${msg}`);
  trace.push({ step, msg });
}

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function extractJSON(text) {
  text = text.replace(/```json|```/g, '');
  const s = text.indexOf('{');
  if (s < 0) throw new Error('no JSON in reply');
  const body = text.slice(s, text.lastIndexOf('}') + 1);
  try { return JSON.parse(body); } catch (err) {
    // تصليح: فواصل زيادة قبل } أو ]
    const fixed = body.replace(/,\s*([}\]])/g, '$1');
    try { return JSON.parse(fixed); } catch {}
    // إنقاذ: إذا الرد انقطع بالنص، منخلي العناصر الكاملة ومنسكّر القائمة
    const raw = text.slice(s);
    for (let i = raw.lastIndexOf('}'); i > 0; i = raw.lastIndexOf('}', i - 1)) {
      for (const tail of [']}', ']}]}', '}']) {
        try {
          const o = JSON.parse(raw.slice(0, i + 1) + tail);
          if (o && typeof o === 'object') return o;
        } catch {}
      }
    }
    throw err;
  }
}

// يسأل Gemini، ويلف على الموديلات والمفاتيح لحد ما ينجح
async function ask(prompt, { search = false } = {}) {
  let lastErr = '';
  for (const model of MODELS) {
    for (const [num, key] of ORDERED) {
      try {
        const body = {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: search ? 0.9 : 0.4 }
        };
        if (!search) body.generationConfig.responseMimeType = 'application/json';
        if (search) body.tools = [{ google_search: {} }];
        let r, data;
        for (let attempt = 0; attempt < 3; attempt++) {
          r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify(body)
          }
        );
          data = await r.json();
          const busy = r.status === 503 || /high demand|overloaded|try again later/i.test(data.error?.message || '');
          if (!busy || attempt === 2) break;
          console.log(`  ~ ${model} busy, waiting ${20 * (attempt + 1)}s then retrying`);
          await new Promise(res => setTimeout(res, 20000 * (attempt + 1)));
        }
        if (!r.ok) { lastErr = data.error?.message || r.status; console.log(`  x ${model} key${num}: ${lastErr}`); continue; }
        const cand = data.candidates?.[0];
        const text = (cand?.content?.parts || []).map(p => p.text || '').join('');
        const sources = (cand?.groundingMetadata?.groundingChunks || [])
          .map(c => c.web).filter(Boolean)
          .map(w => ({ title: w.title, url: w.uri }));
        let json;
        try {
          json = extractJSON(text);
        } catch {
          // الرد طلع كلام بدل JSON: منطلب من نفس الموديل يرتبه كـ JSON بدون بحث
          if (!text.trim()) throw new Error('empty reply');
          console.log(`  ~ ${model}: reply was not JSON, asking to reformat`);
          const fix = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
              body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: `Convert the answer below into ONLY a valid JSON object that follows the format requested in the original task. No markdown, no prose.\n\nORIGINAL TASK:\n${prompt}\n\nANSWER TO CONVERT:\n${text}` }] }],
                generationConfig: { temperature: 0, responseMimeType: 'application/json' }
              })
            }
          );
          const fd = await fix.json();
          if (!fix.ok) throw new Error(fd.error?.message || fix.status);
          json = extractJSON((fd.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join(''));
        }
        return { json, sources, model };
      } catch (e) {
        lastErr = e.message;
        console.log(`  x ${model} key${num}: ${e.message}`);
      }
    }
  }
  throw new Error('All models failed: ' + lastErr);
}

// روابط البحث من Google بتيجي مخفية ورا redirect: منفتحها عشان ناخد الرابط الحقيقي
async function realUrl(u) {
  if (!/grounding-api-redirect|vertexaisearch/.test(u)) return u;
  try {
    const r = await fetch(u, { redirect: 'manual' });
    return r.headers.get('location') || u;
  } catch {
    return u;
  }
}

// بيفتح الرابط فعلياً: بيرجع رقم الحالة ونص الصفحة (0 إذا ما فتح)
async function page(u) {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 12000);
    const r = await fetch(u, { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36', 'Accept-Language': 'en,ar' } });
    clearTimeout(t);
    let text = '';
    if (r.ok) {
      const html = (await r.text()).slice(0, 400000);
      text = html
        .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
        .replace(/\s+/g, ' ').trim().slice(0, 1800);
    }
    return { st: r.status, text };
  } catch {
    return { st: 0, text: '' };
  }
}

// صفحات قوائم وبحث (مش مشروع واحد): بترمى فوراً
const LISTING = /(\/job-search\/|\/jobs?\/?$|\/search|[?&](q|query|keywords?)=|\/freelance-jobs\/?$|\/category\/|\/tags?\/|\/careers?\/?$|\/courses?\/|\/sessions?\/|\/blog\/)/i;

// لكل منصة: شكل رابط المشروع الحقيقي
const PROJECT_SHAPE = [
  [/freelancer\./, /\/projects\/[^/]+\/[^/]+/],
  [/upwork\.com/, /\/(freelance-jobs\/apply|jobs)\/[^/]*~/],
  [/mostaql\.com/, /\/project\/\d+/],
  [/khamsat\.com/, /\/community\/requests\/\d+/],
  [/reddit\.com/, /\/comments\/\w+/],
  [/linkedin\.com/, /\/(posts|feed\/update|jobs\/view)\//]
];
function badShape(u) {
  const raw = String(u);
  if (LISTING.test(raw)) return 'listing/search page';
  const h = host(raw);
  for (const [site, shape] of PROJECT_SHAPE) if (site.test(h) && !shape.test(raw)) return `not a project page on ${h}`;
  return '';
}

const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

// مواقع بتسكّر صفحاتها على البوتات: منقبل الرابط إذا شكله صفحة مشروع، والبحث وصل لنفس الموقع
const PROJECT_PAGE = /(upwork\.com\/(freelance-jobs\/apply|jobs)\/|linkedin\.com\/(posts|feed\/update|jobs\/view)\/|freelancer\.com\/projects\/|reddit\.com\/r\/\w+\/comments\/|mostaql\.com\/project\/|khamsat\.com\/community\/requests\/|contra\.com\/|wellfound\.com\/|news\.ycombinator\.com\/item\?id=)/;

// الرابط بدون domain فاضي (لازم يكون صفحة، مش موقع كامل)
const deep = u => { try { return new URL(u).pathname.replace(/\/+$/, '').length > 1; } catch { return false; } };

// (روابط Hacker News كلها item?id=، فمنخلّي الرقم عشان ما يصيروا كلهم نفس الرابط)
// (مستقل وخمسات: نفس المشروع بييجي مرة "project/1293982" ومرة "project/1293982-بناء-بوت..."، فمنخلّي الرقم بس)
const clean = u => {
  const x = String(u || '').trim();
  const hn = x.match(/news\.ycombinator\.com\/item\?id=(\d+)/i);
  if (hn) return `https://news.ycombinator.com/item?id=${hn[1]}`;
  const ar = x.match(/(mostaql\.com\/projects?|khamsat\.com\/community\/requests)\/(\d+)/i);
  if (ar) return `https://${ar[1].toLowerCase()}/${ar[2]}`;
  return x.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
};

const ABOUT = `Moe (Mohammad) is an independent app maker in Amman, Jordan (brand: Monte-Carlo24). He builds AI-powered Android apps with AI-assisted development: he designs, plans, directs, tests and publishes; AI tools help write the code. He works from a phone, alone.
Proven, live work:
- 4 apps live on Google Play: Peace & Conflict 24 (news dashboard with live chat; in-app billing is built but not switched on yet, so never cite billing as proof), Islam Rising (worship tracker used in 177 countries), SCANIQ (AI image recognition with Gemini Vision), STACK! Tower Rush (casual game)
- Flicker: native Kotlin NFC & tracker scanner (Bluetooth/Wi-Fi/NFC), in closed testing
- Me.ai: his own daily AI research agent (Gemini + web search on GitHub Actions, no server) with a native Android app
What he CAN deliver: Android apps (native Kotlin or hybrid WebView), website-to-app, Firebase backend for his apps (login, database, push), AdMob, Gemini AI features inside apps (vision, chat, smart search), NFC/Wi-Fi/Bluetooth features, Google Play publishing and rejection fixes, Arabic + English apps with full RTL.
What he TAKES (remote only, he works from home): freelance projects, contract jobs and remote jobs (full-time or part-time) in: Android apps, Google Play publishing, Android apps with AI inside, and AI agents / agentic AI (an agent that searches, reads, decides and reports or acts on a schedule, like his own Me.ai built with Gemini + web search on GitHub Actions, with an Android app to view results).
iOS: he delivers the iOS version through a trusted iOS partner (a vetted Fiverr developer). He builds the Android app and the web/Firebase side and manages the whole project; the partner builds and publishes the iOS app to the App Store on the client's Apple Developer account. Typical extra price for the iOS version: about 150-200 USD for a WebView app, about 300-400 USD for a simple native app (4-5 screens). The Apple Developer account (99 USD/year) is paid by the client.
Price guide (use it when the project budget is open or when suggesting a price; adapt to the scope):
- Android only: website-to-app 100-200 USD; app from an idea 100-250 USD.
- Android + iOS bundle (WebView/hybrid): website-to-app 250-380 USD; app from an idea 280-450 USD.
- Android + iOS bundle (simple native, 4-5 screens): 600-900 USD.
- If the client's budget is below the bundle price, offer Android first and iOS as a second phase.
What he CANNOT do: iOS-only work inside an existing Swift codebase, Flutter/React Native codebases, on-site or hybrid jobs, relocation, live coding tests, large backends, blockchain, games beyond simple casual.
Languages: Arabic (native) and English.
Portfolio link (all his live apps on Google Play): https://play.google.com/store/apps/developer?id=MonteCarlo+News24`;

const RULES = `REJECT a lead if ANY of these is true:
- It is a job board or a list of vacancies (not one real job or project).
- It needs on-site or hybrid work, office days, or relocation. Remote jobs are OK whether freelance, contract, part-time or full-time. Still reject senior/staff/lead/principal titles and roles that ask for 3 or more years of professional experience.
- It requires Flutter, React Native, or working inside an existing large codebase (including an existing Swift/iOS codebase). New Android + iOS apps are OK: the iOS side goes to his iOS partner.
- It is closed, expired, or older than 14 days. Exception: Hacker News leads (platform HackerNews) come from a monthly thread, so accept them up to 35 days old.
- The scope is clearly much bigger than the budget (example: Android + iOS + web admin + chat + maps for $250-750).
- It is not a real request from a client hiring for a project (courses, training sessions, tutorials, articles, ads, product pages, job boards, careers pages, freelancers advertising themselves).
- For LinkedIn leads (platform LinkedIn): the "title" field may actually be the company or the location. Read pageText and work out the real job title, company and location; if you cannot find a real job title, REJECT it. Return the real job title in "title" for kept LinkedIn leads. Keep them only if the title clearly fits Moe (Android / mobile app / AI-powered mobile app) and is NOT senior/staff/lead/principal level; give fit 7 at most and say in watch_ar/watch_en to open the post and check it is fully remote.
- The project text is not in English or Arabic (for example Indonesian, Spanish, Hindi, Portuguese, Chinese). Arabic projects are welcome (Gulf clients); write those proposals in Arabic.
- It is outside what Moe can deliver (see profile). This includes: SQL/MySQL/PHP/WordPress work, database migration or data extraction, web scraping, data entry, DevOps/servers, and anything that collects or exports people's personal data (phone numbers, emails, contacts).
- The client needs a specialist in a technology Moe does not use (e.g. Laravel, .NET, Unity, Flutter, React Native).
- It is automation or bot work that is not an app: n8n, Make, Zapier, ManyChat, WhatsApp Business API / Telegram / Instagram / Meta bots, CRM or e-commerce store automation (Salla, Shopify, WooCommerce), email bots. Moe builds apps, not automation pipelines.
- It is a plain FAQ chatbot or customer-service chatbot for a website (not an agent). AI agents and agentic AI ARE welcome (see below).
- It is UI/UX design, logo or branding only, marketing, app promotion, app testers, reviews or installs, content or video work.
- It needs AI engineering tools Moe does not use: LangChain, LangGraph, LangSmith, RAG pipelines, vector databases, training or fine-tuning models, Python/ML, trading or stock-analysis bots (TradingView, options flow).
- The client wants a mentor, trainer, consultant or teacher, not a delivered product.
- It is not remote: anything on-site, hybrid or requiring relocation.
STRONG FIT: requests to build an app WITH AI tools ("صناعة تطبيق بالذكاء الاصطناعي", "تطبيق عبر كلود", ChatGPT, Claude, Cursor, vibe coding, AI-assisted app building). That is exactly how Moe works, so give these fit 8-9 when the scope fits.
Moe ONLY wants remote work (freelance, contract or remote job) in exactly these four areas: (1) Android apps (new app from an idea, website-to-app, native Kotlin or WebView; Android + iOS is OK, iOS goes to his partner), (2) Google Play publishing, upload, and rejection/policy fixes, (3) Android apps with AI features inside them (Gemini chat, vision, smart search), (4) AI agents / agentic AI built with an LLM API (Gemini/OpenAI) and web search, running on a schedule or on request, optionally with an Android app on top. Agents that need LangChain/RAG/vector DBs, n8n/Make/Zapier, WhatsApp/Telegram/Instagram bots or trading are still rejected (see above). If a lead is not clearly one of these, REJECT it.
PREFER: Android-only apps, website-to-app, AI features inside an Android app, AI agents / agentic AI, Google Play publishing or rejection fixes, NFC/Bluetooth apps, Arabic/RTL apps.
IMPORTANT: an Android app, website-to-app, Google Play publishing job, or an Android app with an AI chatbot/agent inside it, with a budget of about 250 USD or more and fewer than 30 bids is usually a GOOD fit for Moe (fit 7-9), even with some competition. Do not reject a project only because there is competition or because Moe is new on the platform. Reject only for the reasons listed above.\nMoe works remotely with clients in any country in the world. Prefer projects with few proposals, and prefer budgets of 100 USD or more.`;

const MARKETS = `1) ARAB market (label "arab"): mostaql.com projects (تطوير تطبيق أندرويد، برمجة تطبيق جوال، ذكاء اصطناعي، تحويل موقع إلى تطبيق)، khamsat.com requests، Arabic projects on freelancer.com، public LinkedIn posts "مطلوب مطور تطبيقات". Clients in Saudi Arabia, UAE, Qatar, Kuwait, Jordan, Egypt.
2) USA & EUROPE remote (label "west"): Upwork jobs, freelancer.com projects, Reddit r/forhire "[Hiring]" posts, Hacker News "SEEKING FREELANCER" posts (startups; contact is usually an email in the post), public LinkedIn posts "looking for an Android developer" / "need an app developer" / "build an AI agent".
3) FAR EAST & AUSTRALIA remote (label "east"): clients in Singapore, Japan, Hong Kong, South Korea, Malaysia, Australia on freelancer.com, Upwork, LinkedIn.
Topics for all: Android app, website to Android app, AI features inside an Android app, AI agent / agentic AI, Google Play publishing or rejection fix.`;

// ---------- Freelancer.com: مشاريع مفتوحة هلا من الـ API العام (بدون مفتاح) ----------
const FL_QUERIES = ['android app', 'android ios app', 'android', 'mobile app', 'android ai app', 'ai mobile app', 'chatbot app', 'ai agent', 'vibe coding', 'build app with ai', 'claude', 'chatgpt app', 'agentic ai', 'ai agent developer', 'website to app', 'webview app', 'google play', 'play store', 'publish app', 'apk', 'kotlin'];
const ago = sec => {
  const h = Math.max(0, Math.round((Date.now() / 1000 - sec) / 3600));
  return h < 1 ? 'less than an hour ago' : h < 48 ? `${h} hours ago` : `${Math.round(h / 24)} days ago`;
};
const WEST = ['United States', 'Canada', 'United Kingdom', 'Ireland', 'Germany', 'France', 'Netherlands', 'Belgium', 'Luxembourg', 'Switzerland', 'Austria', 'Italy', 'Spain', 'Portugal', 'Sweden', 'Norway', 'Denmark', 'Finland', 'Iceland', 'Poland', 'Czech Republic', 'Czechia', 'Estonia', 'Lithuania', 'Latvia', 'Slovenia', 'Malta', 'Cyprus', 'Greece'];
const EAST = ['Singapore', 'Japan', 'Hong Kong', 'South Korea', 'Korea, Republic of', 'Taiwan', 'Malaysia', 'Australia', 'New Zealand'];
const GULF = ['Saudi Arabia', 'United Arab Emirates', 'Qatar', 'Kuwait', 'Bahrain', 'Oman'];
// السوق النشط حسب ساعة عمّان: 4 الفجر-12 الظهر الخليج وآسيا، 12-5 العصر أوروبا، 5 العصر-4 الفجر أمريكا وكندا
const AMMAN_HOUR = Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Amman', hour: 'numeric', hourCycle: 'h23' }));
const ACTIVE_MARKET = AMMAN_HOUR >= 4 && AMMAN_HOUR < 12 ? 'arab-east' : AMMAN_HOUR >= 12 && AMMAN_HOUR < 17 ? 'europe' : 'americas';
const AMERICAS = /united states|\busa?\b|canada|mexico|brazil|argentina|chile|colombia|, [A-Z]{2}\b|\b(new york|california|texas|florida|seattle|boston|chicago|toronto)\b/i;
function inActiveMarket(l) {
  const place = `${l.country || ''} ${l.budget || ''}`;
  if (ACTIVE_MARKET === 'arab-east') return l.market === 'arab' || l.market === 'east';
  if (l.market !== 'west') return false;
  const us = AMERICAS.test(place) || /\bCAD\b/.test(place);
  return ACTIVE_MARKET === 'americas' ? us : !us;
}
const regionOf = c => WEST.includes(c) ? 'west' : EAST.includes(c) ? 'east' : GULF.includes(c) ? 'arab' : '';
const MIN_ANY_USD = 100; // كل دول العالم: بس إذا أعلى الميزانية 100 دولار وفوق (أو 10 دولار بالساعة)
// عملة المشروع بتدل على بلد الزبون: هاي العملات بس منقبلها
const CUR_REGION = { USD: '', EUR: 'west', GBP: 'west', CHF: 'west', SEK: 'west', NOK: 'west', DKK: 'west', PLN: 'west', CAD: 'west', AUD: 'east', NZD: 'east', SGD: 'east', HKD: 'east', JPY: 'east', SAR: 'arab', AED: 'arab', QAR: 'arab', KWD: 'arab', BHD: 'arab', OMR: 'arab' };
const BLOCK_COUNTRIES = ['India', 'Pakistan', 'Bangladesh'];
const BLOCK_CURRENCIES = ['INR', 'PKR', 'BDT'];
const BLOCK_PLACE = /\b(india|pakistan|bangladesh|bengaluru|bangalore|mumbai|delhi|hyderabad|chennai|pune|kolkata|noida|gurgaon|gurugram|ahmedabad|karachi|lahore|islamabad|rawalpindi|dhaka|chittagong)\b|₹|\b(inr|pkr|bdt)\b|\.in\b/i;
const blockedPlace = l => BLOCK_PLACE.test(`${l.country || ''} ${l.budget || ''} ${l.title || ''} ${l.summary || ''}`);
const BLOCK_MIN_USD = 150; // من الهند/باكستان/بنغلادش منقبل بس المشاريع اللي ميزانيتها 150 دولار وفوق (كانت 250)
let skippedBlocked = 0;
let skippedRegion = 0;
let skippedSkill = 0;
let skippedLang = 0;
const RELEVANT = /android|\bios\b|iphone|mobile app|app develop|kotlin|play store|google play|apk|webview|website to app|web to app|\bapps?\b/i;
const OFF_TOPIC = /\b(logo|seo|content writ|copywrit|video edit|editor needed|marketing plan|social media|wordpress|shopify|data entry|translation|voice ?over|thumbnail|illustrat|branding|name creation)\b/i;

const MAX_BIDS = 30; // فوق هيك الفرصة زحمة وما بتستاهل عرض

/** عدد العروض الحالي لمشاريع Freelancer (العدد بيكبر بسرعة: ممكن من 0 لـ 100 بساعة) */
async function freelancerBids(ids) {
  const map = {};
  for (let i = 0; i < ids.length; i += 20) {
    const part = ids.slice(i, i + 20);
    try {
      const u = 'https://www.freelancer.com/api/projects/0.1/projects/?' + part.map(id => `projects[]=${id}`).join('&');
      const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36', Accept: 'application/json' } });
      if (!r.ok) { log('freelancer', `bids refresh: HTTP ${r.status}`); continue; }
      const d = await r.json();
      for (const p of d?.result?.projects || []) map[p.id] = { bids: p.bid_stats?.bid_count ?? 0, open: !p.status || p.status === 'active' };
    } catch (e) { log('freelancer', `bids refresh: ${e.message}`); }
  }
  return map;
}

/** رقم المشروع من رابطه القديم (للفرص اللي انحفظت قبل ما نخزّن الرقم) */
async function freelancerIdFromUrl(url) {
  const seo = String(url).split('/projects/')[1];
  if (!seo) return 0;
  try {
    const r = await fetch('https://www.freelancer.com/api/projects/0.1/projects/?seo_urls[]=' + encodeURIComponent(seo.replace(/\/$/, '')), { headers: { Accept: 'application/json' } });
    const d = r.ok ? await r.json() : null;
    return d?.result?.projects?.[0]?.id || 0;
  } catch (e) { return 0; }
}

async function freelancerFeed() {
  const out = new Map();
  for (const q of FL_QUERIES) {
    try {
      const u = `https://www.freelancer.com/api/projects/0.1/projects/active/?query=${encodeURIComponent(q)}&limit=40&full_description=true&job_details=true&user_details=true&user_country_details=true`;
      const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36', Accept: 'application/json' } });
      if (!r.ok) { log('freelancer', `${q}: HTTP ${r.status}`); continue; }
      const d = await r.json();
      const users = d?.result?.users || {};
      for (const p of d?.result?.projects || []) {
        if (!p?.seo_url || out.has(p.id)) continue;
        // مشاريع محلية (لازم تكون قريب من صاحب المشروع 150 كم): Moe بالأردن، ما بيقدر يقدّم عليها
        if (p.local) continue;
        // مشاريع بلغة غير الإنجليزي أو العربي (إندونيسي، إسباني...): Freelancer ما بيسمح لـ Moe يقدّم عليها
        if (p.language && !['en', 'ar'].includes(String(p.language).toLowerCase())) { skippedLang++; continue; }
        // بلد صاحب المشروع: بنخلّي بس أمريكا وأوروبا والشرق الأقصى وأستراليا
        const owner = users[p.owner_id] || users[String(p.owner_id)] || {};
        const country = owner?.location?.country?.name || '';
        const region = regionOf(country);
        const curCode = p.currency?.code || 'USD';
        // الميزانية بالدولار (Freelancer بيعطي سعر الصرف مع كل مشروع)
        const rate = Number(p.currency?.exchange_rate) || (curCode === 'USD' ? 1 : 0);
        const usdMin = (Number(p.budget?.minimum) || 0) * rate;
        const usdMax = (Number(p.budget?.maximum) || Number(p.budget?.minimum) || 0) * rate;
        const richBudget = p.type === 'hourly' ? usdMax >= 10 : usdMax >= MIN_ANY_USD;
        // الهند وباكستان وبنغلادش: ميزانيات صغيرة ومنافسة عالية، منشيلهم دايماً
        // إلا إذا الميزانية كبيرة (150 دولار وفوق، أو 15 دولار بالساعة): ساعتها بتستاهل
        const bigBudget = p.type === 'hourly' ? usdMax >= 15 : usdMax >= BLOCK_MIN_USD;
        // Moe ما بده مشاريع من الهند وباكستان وبنغلادش أبداً، حتى لو الميزانية كبيرة
        if (BLOCK_COUNTRIES.includes(country) || BLOCK_CURRENCIES.includes(curCode)) { skippedBlocked++; continue; }
        const okPlace = country ? !!region : (curCode in CUR_REGION);
        if (!okPlace && !richBudget) { skippedRegion++; continue; }   // INR, IDR, PKR بميزانيات صغيرة
        const guessedRegion = region || CUR_REGION[curCode] || '';
        const age = Date.now() / 1000 - (p.time_submitted || 0);
        if (age > 5 * 86400) continue;                       // آخر 5 أيام بس
        const bids = p.bid_stats?.bid_count ?? 0;
        if (bids > MAX_BIDS) continue;                        // زحمة: أكثر من 30 عرض
        const cur = p.currency?.code || 'USD';
        const b = p.budget || {};
        const budget = b.minimum ? `${b.minimum}${b.maximum ? '-' + b.maximum : '+'} ${cur}${p.type === 'hourly' ? '/hr' : ''}` : '';
        const text = String(p.description || p.preview_description || '').replace(/\s+/g, ' ').trim();
        // فلتر المهارات: بس مشاريع تطبيقات وAI، مش كتابة وتسويق ومونتاج
        const skills = (p.jobs || []).map(j => j.name).join(', ');
        if (!RELEVANT.test(`${p.title} ${skills}`) || OFF_TOPIC.test(p.title || '')) { skippedSkill++; continue; }
        out.set(p.id, {
          title: p.title || '',
          url: `https://www.freelancer.com/projects/${p.seo_url}`,
          market: guessedRegion,
          platform: 'Freelancer',
          country,
          budget,
          posted: ago(p.time_submitted || 0),
          proposals: String(bids),
          flId: p.id,
          postedAt: p.time_submitted || 0,
          bidsAt: new Date().toISOString(),
          language: /[؀-ۿ]/.test(p.title + text) ? 'ar' : 'en',
          summary: text.slice(0, 220),
          pageText: `${(p.jobs || []).map(j => j.name).join(', ')} | ${text}`.slice(0, 1000),
          _bids: bids,
          _t: p.time_submitted || 0
        });
      }
    } catch (e) {
      log('freelancer', `${q}: ${e.message}`);
    }
  }
  const list = [...out.values()].sort((a, b) => (a._bids - b._bids) || (b._t - a._t));
  log('freelancer', `${list.length} open projects from the last 5 days worldwide with budget 100+ USD (${skippedBlocked} skipped: India/Pakistan/Bangladesh under ${BLOCK_MIN_USD} USD, ${skippedRegion} skipped: budget under 100 USD, ${skippedSkill} skipped: not app/AI work, ${skippedLang} skipped: not English/Arabic)`);
  return list;
}

// ---------- Reddit r/forhire: بيوصل من موبايل Moe عن طريق Firebase ----------
// Reddit بيسكّر على سيرفرات GitHub، فتطبيق Me.ai على الموبايل بيقرأ الـ RSS وبيرفع بوستات [Hiring] لـ /reddit
const FIREBASE = (process.env.FIREBASE_DB || 'https://meai-agent-ee448-default-rtdb.europe-west1.firebasedatabase.app').replace(/\/$/, '');
// ---------- مستقل وخمسات: مشاريع عربية (عملاء الخليج وغيرهم) ----------
// القراءة المباشرة من سيرفر GitHub انشالت: الموقعين بيرجّعوا صفحة فاضية (HTTP 202) لسيرفرات GitHub.
// الاثنين بيوصلوا هلّق من موبايل Moe عن طريق Firebase (/mostaql و /khamsat).
const AR_RELEVANT = /تطبيق|أندرويد|اندرويد|android|موبايل|جوال|\bapps?\b|apk|play|متجر جوجل|قوقل بلاي|جوجل بلاي|webview|kotlin/i;
const AR_OFF = /flutter|فلاتر|react native|ios فقط|ووردبريس|wordpress|شوبيفاي|سلة|زد|تصميم شعار|لوجو|مونتاج|كتابة|ترجمة|تسويق|إعلانات ممولة/i;

// ---------- مستقل وخمسات من موبايل Moe: تطبيق Me.ai بيقرأ المشاريع وبيرفعها لـ /mostaql و /khamsat ----------
async function relayFeed(name, node, { filter = false } = {}) {
  const tag = name.toLowerCase();
  const list = [];
  try {
    const st = await fetch(`${FIREBASE}/${node}Status.json`).then(r => r.ok ? r.json() : null).catch(() => null);
    if (st?.at) log(tag, `phone relay last read ${ago(st.at)}: ${st.found} projects on the lists, ${st.sent} sent (${String(st.lists || '').slice(0, 160)})`);
    else log(tag, 'phone relay has not run yet (open the jobs screen in the Me.ai app)');
    const r = await fetch(`${FIREBASE}/${node}.json`);
    if (!r.ok) { log(tag, `firebase HTTP ${r.status}`); return list; }
    const d = (await r.json()) || {};
    const now = Date.now() / 1000;
    let crowded = 0, off = 0;
    for (const [id, p] of Object.entries(d)) {
      if (!p?.url || !p?.title) continue;
      const age = now - (Number(p.created) || now);
      if (age > 7 * 86400) {
        fetch(`${FIREBASE}/${node}/${encodeURIComponent(id)}.json`, { method: 'DELETE' }).catch(() => {});
        continue;
      }
      if (age > 4 * 86400) continue;
      const offers = Number(p.offers);
      if (offers > MAX_BIDS) { crowded++; continue; }
      let text = String(p.text || '');
      // إذا الصفحة رجّعت رسالة "فعّل JavaScript" بدل الوصف: منحكم من العنوان بدل ما نرفض
      if (/javascript|جافا ?سكريبت/i.test(text) && text.length < 400) text = '';
      // خمسات: طلبات المجتمع فيها كل إشي (تصميم، كتابة...)، فمنخلّي بس التطبيقات والـ AI
      if (filter && (!AR_RELEVANT.test(`${p.title} ${text.slice(0, 300)}`) || AR_OFF.test(String(p.title)))) { off++; continue; }
      list.push({
        title: String(p.title), url: p.url,
        market: 'arab', platform: name, country: '', budget: String(p.budget || ''),
        posted: '', proposals: offers >= 0 ? String(offers) : '',   // created = وقت ما شافه الموبايل، مش وقت النشر، فما منعرضه
        language: 'ar', summary: text.slice(0, 220), pageText: text.slice(0, 1800)
      });
    }
    log(tag, `${list.length} projects from the phone relay (last 4 days, ${crowded} skipped: over ${MAX_BIDS} offers${filter ? `, ${off} skipped: not app/AI work` : ''})`);
  } catch (e) {
    log(tag, e.message);
  }
  return list;
}
// سجل نبض تطبيق Me.ai: كل فحص على الموبايل بيسجّل وقته ومصدره (alarm = بالخلفية، open = فتح التطبيق)
async function keeperReport() {
  try {
    const d = (await fetch(`${FIREBASE}/mostaqlStatus/keeper.json`).then(r => r.ok ? r.json() : null)) || [];
    const now = Date.now() / 1000;
    const rows = Object.values(d).filter(v => v && v.at).sort((a, b) => a.at - b.at);
    const recent = rows.filter(v => now - v.at < 12 * 3600);
    if (!recent.length) { log('keeper', 'no phone checks in the last 12 hours'); return; }
    const by = {};
    for (const v of recent) by[v.src] = (by[v.src] || 0) + 1;
    let gap = 0;
    for (let i = 1; i < recent.length; i++) gap = Math.max(gap, recent[i].at - recent[i - 1].at);
    const last = recent[recent.length - 1];
    const amman = t => new Date(t * 1000).toLocaleTimeString('en-GB', { timeZone: 'Asia/Amman', hour: '2-digit', minute: '2-digit' });
    log('keeper', `phone checks in last 12h: ${recent.length} (${Object.entries(by).map(([k, n]) => `${k} ${n}`).join(', ')}), longest gap ${Math.round(gap / 60)} min, last ${ago(last.at)} (${last.src}, v${last.v || '?'})`);
    log('keeper', 'times (Amman): ' + recent.slice(-24).map(v => `${amman(v.at)}${v.src === 'alarm' ? '' : '*' + v.src}${v.idle ? 'z' : ''}${v.posted ? '!' : ''}`).join(' '));
    const alerts = recent.filter(v => v.posted).slice(-5);
    if (alerts.length) log('keeper', 'alerts posted: ' + alerts.map(v => `${amman(v.at)} ${v.posted}`).join(' || ').slice(0, 400));
  } catch (e) { log('keeper', e.message); }
}
const mostaqlRelayFeed = () => relayFeed('Mostaql', 'mostaql');
// ---------- كفيل (kafiil.com): منصة عربية، بتفتح لسيرفرات GitHub مباشرة، ومنافستها أقل من مستقل ----------
function arAgeHours(t) {
  t = String(t || '');
  const n = Number((t.match(/\d+/) || [])[0]) || 1;
  if (/ثاني|لحظ|الآن/.test(t)) return 0;
  if (/دقيق/.test(t)) return n / 60;
  if (/ساعتين/.test(t)) return 2;
  if (/ساع/.test(t)) return n;
  if (/يومين/.test(t)) return 48;
  if (/يوم|أيام/.test(t)) return 24 * n;
  return 999;
}
async function kafiilFeed() {
  const list = [];
  const seenIds = new Set();
  let off = 0, crowded = 0, old = 0;
  for (const pg of [1, 2, 3]) {
    try {
      const r = await fetch(`https://kafiil.com/projects?page=${pg}`, { headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36', 'Accept-Language': 'ar' } });
      if (!r.ok) { log('kafiil', `page ${pg}: HTTP ${r.status}`); break; }
      const h = await r.text();
      for (const box of h.split('class="project-box').slice(1)) {
        const m = box.match(/href="(https:\/\/kafiil\.com\/project\/(\d+)-[^"]*)"[^>]*class="name[^"]*"[^>]*>([\s\S]*?)<\/a>/);
        if (!m || seenIds.has(m[2])) continue;
        seenIds.add(m[2]);
        const head = m[3];
        if (!/مفتوح/.test(head)) continue;                       // مكتمل أو مغلق
        const title = head.replace(/<span[\s\S]*?<\/span>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        const when = (box.match(/fa-clock"><\/i>\s*([^<]+)/) || [])[1] || '';
        const offers = Number((box.match(/fa-hand-holding-usd"><\/i>\s*(\d+)/) || [])[1] || 0);
        const price = ((box.match(/class="price"[^>]*>\s*([^<]+)/) || [])[1] || '').trim();
        const text = ((box.match(/class="info-content">\s*([\s\S]*?)<\/p>/) || [])[1] || '').replace(/<[^>]+>/g, ' ').replace(/&amp;[a-z]+;|&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
        const tags = [...box.matchAll(/class="hashtag">\s*<i[^>]*><\/i>\s*([^<]+)/g)].map(x => x[1].trim()).join(', ');
        const hours = arAgeHours(when);
        if (hours > 72) { old++; continue; }
        if (offers > 15) { crowded++; continue; }
        if (!AR_RELEVANT.test(`${title} ${tags} ${text.slice(0, 300)}`) || AR_OFF.test(title)) { off++; continue; }
        list.push({
          title, url: m[1], market: 'arab', platform: 'Kafiil', country: '', budget: price,
          posted: when.trim(), proposals: String(offers), postedAt: Math.round(Date.now() / 1000 - hours * 3600),
          language: 'ar', summary: text.slice(0, 220), pageText: `${tags} | ${text}`.slice(0, 1800)
        });
      }
    } catch (e) { log('kafiil', e.message); break; }
  }
  log('kafiil', `${list.length} open app projects (last 3 days; ${off} skipped: not app/AI, ${crowded} skipped: over 15 offers, ${old} skipped: older)`);
  return list;
}
const khamsatRelayFeed = () => relayFeed('Khamsat', 'khamsat', { filter: true });

// ---------- Hacker News ----------
// 1) خيط "Freelancer? Seeking freelancer?" الشهري. HN وقّف ينشره من حساب whoishiring بعد أكتوبر 2025،
//    وصار ينزل من مستخدمين عاديين، فمندوّر عليه بالعنوان مش بالكاتب.
// 2) خيط "Who is hiring?" الرسمي (لسا من whoishiring): الشركات اللي بدها فريلانسر صارت تكتب هناك،
//    فمنوخذ بس المنشورات اللي أول سطر فيها Contract / Freelance / Part-time.
const HN_RELEVANT = /android|kotlin|mobile app|\bapp\b|apps\b|play store|google play|webview|ai agents?\b|agentic/i;
const HN_FREELANCE_HEAD = /contract|freelanc|part[- ]?time|consult|remote/i;
async function hnThreads(query, titleRe, n) {
  const r = await fetch(`https://hn.algolia.com/api/v1/search_by_date?tags=story&query=${encodeURIComponent(query)}&hitsPerPage=30`);
  if (!r.ok) { log('hn', `search "${query}" HTTP ${r.status}`); return []; }
  const hits = ((await r.json())?.hits || []).filter(h => titleRe.test(h.title || '') && (h.num_comments || 0) > 0);
  const official = hits.filter(h => h.author === 'whoishiring');
  return (official.length && /hiring/i.test(query) ? official : hits)
    .sort((a, b) => b.created_at_i - a.created_at_i).slice(0, n);
}
const hnText = h => strip(String(h || '').replace(/<p>/gi, '\n').replace(/&#x([0-9a-f]+);/gi, (_, x) => String.fromCharCode(parseInt(x, 16))))
  // Algolia أحياناً بيلزّق عنوان الخيط بأول الرد ("... on: Ask HN: ... (November 2026)")
  .replace(/^[\s\S]{0,250}?\bon:\s*Ask HN:[^)]*\)\s*/i, '')
  .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
async function hnFeed() {
  const list = [];
  try {
    const now = Date.now() / 1000;
    const fThreads = await hnThreads('Freelancer? Seeking freelancer?', /freelancer\?\s*seeking freelancer/i, 2);
    const hThreads = await hnThreads('Ask HN: Who is hiring?', /^ask hn: who is hiring\?/i, 1);
    if (!fThreads.length && !hThreads.length) { log('hn', 'no threads found'); return list; }
    const stats = [];
    for (const [kind, th] of [...fThreads.map(t => ['freelancer', t]), ...hThreads.map(t => ['hiring', t])]) {
      if (now - th.created_at_i > 40 * 86400) { stats.push(`${kind}: "${th.title}" too old`); continue; }
      const r = await fetch(`https://hn.algolia.com/api/v1/items/${th.objectID}`);
      if (!r.ok) { log('hn', `thread ${th.objectID} HTTP ${r.status}`); continue; }
      const kids = (await r.json())?.children || [];
      let match = 0, kept = 0;
      for (const c of kids) {
        const text = hnText(c.text);
        if (!text) continue;
        const head = text.slice(0, 200);
        if (kind === 'freelancer') {
          if (/^\s*seeking\s+work/i.test(text) || !/seeking\s+freelancer/i.test(head)) continue;   // SEEKING WORK = ناس بيعرضوا حالهم
        } else if (/^\s*seeking\s+(work|freelance\b)/i.test(text) || !HN_FREELANCE_HEAD.test(text.split('\n')[0].slice(0, 250))) continue;   // ناس بيعرضوا حالهم
        match++;
        if (now - (c.created_at_i || now) > 35 * 86400) continue;
        if (!HN_RELEVANT.test(text)) continue;
        kept++;
        const body = text.replace(/^\s*seeking\s+freelancers?\s*[|:\-–—]*\s*/i, '');
        const lines = body.split('\n').map(x => x.trim()).filter(Boolean);
        const title = (lines[0] || body) + (lines[1] ? ' — ' + lines[1].slice(0, 90) : '');
        list.push({
          title: title.replace(/\s+/g, ' ').slice(0, 160),
          url: `https://news.ycombinator.com/item?id=${c.id}`,
          market: 'west', platform: 'HackerNews', country: /\bremote\b/i.test(text) ? 'Remote' : '', budget: '',
          posted: ago(c.created_at_i || now), proposals: '',
          language: 'en', summary: body.slice(0, 220), pageText: body.slice(0, 1800),
          _t: c.created_at_i || 0, _k: kind
        });
      }
      stats.push(`${kind}: "${th.title}" ${kids.length} replies, ${match} want a freelancer, ${kept} app/AI`);
    }
    list.sort((a, b) => (a._k === b._k ? b._t - a._t : a._k === 'freelancer' ? -1 : 1));
    list.forEach(l => { delete l._t; delete l._k; });
    log('hn', `${list.length} relevant posts | ${stats.join(' | ')}`);
  } catch (e) {
    log('hn', e.message);
  }
  return list;
}

async function redditFeed() {
  const list = [];
  try {
    const r = await fetch(`${FIREBASE}/reddit.json`);
    if (!r.ok) { log('reddit', `firebase HTTP ${r.status}`); return list; }
    const d = (await r.json()) || {};
    const now = Date.now() / 1000;
    for (const [id, p] of Object.entries(d)) {
      if (!p?.url || !p?.title) continue;
      const age = now - (Number(p.created) || now);
      if (age > 7 * 86400) {
        // قديم: منشيله من Firebase عشان ما تكبر
        fetch(`${FIREBASE}/reddit/${encodeURIComponent(id)}.json`, { method: 'DELETE' }).catch(() => {});
        continue;
      }
      if (age > 5 * 86400) continue;
      const text = String(p.text || '');
      list.push({
        title: String(p.title).replace(/^\s*\[hiring\]\s*/i, ''),
        url: p.url,
        market: 'west', platform: 'Reddit', country: '', budget: '',
        posted: ago(Number(p.created) || now), proposals: '',
        language: 'en', summary: text.slice(0, 220), pageText: text.slice(0, 1800),
        _t: Number(p.created) || 0
      });
    }
    list.sort((a, b) => b._t - a._t);
    list.forEach(l => delete l._t);
    log('reddit', `${list.length} [Hiring] posts from the phone relay (last 5 days)`);
  } catch (e) {
    log('reddit', e.message);
  }
  return list;
}

// ---------- LinkedIn Job Alerts: بتوصل من Gmail تبع Moe عن طريق Firebase ----------
// سكريبت Google Apps Script جوا Gmail بيقرأ إيميلات التنبيهات وبيرفع الوظائف لـ /linkedin
const regionFromPlace = p => {
  const t = String(p || '');
  if (/united states|\b(usa|us)\b|, [A-Z]{2}\b|canada/i.test(t)) return 'west';
  if (/united kingdom|\buk\b|england|london|european|germany|france|netherlands|ireland|spain|italy|portugal|sweden|norway|denmark|finland|poland|switzerland|austria|belgium|europe/i.test(t)) return 'west';
  if (/singapore|australia|japan|hong kong|korea|taiwan|malaysia|new zealand/i.test(t)) return 'east';
  return '';
};
async function linkedinFeed() {
  const list = [];
  try {
    const r = await fetch(`${FIREBASE}/linkedin.json`);
    if (!r.ok) { log('linkedin', `firebase HTTP ${r.status}`); return list; }
    const d = (await r.json()) || {};
    const now = Date.now() / 1000;
    for (const [id, p] of Object.entries(d)) {
      if (!p?.url || !p?.title) continue;
      const age = now - (Number(p.created) || now);
      if (age > 7 * 86400) {
        fetch(`${FIREBASE}/linkedin/${encodeURIComponent(id)}.json`, { method: 'DELETE' }).catch(() => {});
        continue;
      }
      if (age > 5 * 86400) continue;
      const info = p.raw ? String(p.raw) : [p.title, p.company, p.location].filter(Boolean).join(' | ');
      list.push({
        title: String(p.title), url: p.url,
        market: regionFromPlace(p.location), platform: 'LinkedIn',
        country: String(p.location || ''), budget: '',
        posted: ago(Number(p.created) || now), proposals: '',
        language: 'en',
        summary: [p.company, p.location].filter(Boolean).join(' · '),
        pageText: `LinkedIn job alert. The full post is behind LinkedIn login; this is the text from the alert email, in no fixed order (job title, company, location): ${info}`,
        _t: Number(p.created) || 0
      });
    }
    list.sort((a, b) => b._t - a._t);
    list.forEach(l => delete l._t);
    log('linkedin', `${list.length} jobs from Gmail alerts (last 5 days)`);
  } catch (e) {
    log('linkedin', e.message);
  }
  return list;
}

// ---------- فلتر ثابت: فريلانس تطبيقات أندرويد / نشر Google Play / تطبيقات فيها AI بس ----------
// بيشتغل قبل الحكم (ما منصرف على Gemini عالفاضي) وعلى فرص الجولات القديمة كمان،
// فأي قاعدة جديدة بتنطبق فوراً على كل إشي معروض بالتطبيق.
const F_APP = /android|أندرويد|اندرويد|\bapk\b|\baab\b|kotlin|كوتلن|google play|play store|play console|جوجل بلاي|قوقل بلاي|غوغل بلاي|متجر (جوجل|قوقل|غوغل)|mobile app|phone app|\bapps?\b|webview|تطبيق|تطبيقات|ابلكيشن|أبلكيشن|موبايل|جوال/i;
const F_APP_TITLE = /android|أندرويد|اندرويد|\bapk\b|kotlin|google play|play store|جوجل بلاي|قوقل بلاي|mobile app|\bapps?\b|تطبيق|تطبيقات|ابلكيشن|أبلكيشن/i;
const F_ANDROID = /android|أندرويد|اندرويد|\bapk\b|\baab\b|kotlin|كوتلن|google play|play store|play console|جوجل بلاي|قوقل بلاي|غوغل بلاي|متجر (جوجل|قوقل|غوغل)|mobile|موبايل|جوال|هاتف|webview|(to|into) (an? )?(android |mobile )?app\b|تحويل.{0,25}(إلى|الى|ل)\s*تطبيق/i;
const F_DEV = /برمجة|تطوير|بناء|إنشاء|انشاء|عمل|صناعة|develop|build|create|make|program|code|publish|نشر|رفع/i;
// HARD: بترفض حتى لو العنوان فيه "تطبيق"
const F_BAN = [
  [/n8n|make\.com|zapier|manychat|integromat|أتمتة|اتمتة|automat/i, 'automation (not an app)'],
  [/langchain|langgraph|langsmith|\brag\b|vector (db|database)|fine-?tun|train(ing)? (an? |the )?(ai |ml )?model|تدريب (نموذج|موديل|نماذج)|machine learning|تعلم الآلة|yolo|computer vision|data scien/i, 'AI engineering (not an app)'],
  [/in-office|on-?site|\bhybrid\b|حضوري|دوام في المكتب|من المكتب|relocat/i, 'on-site or hybrid work (Moe works from home only)'],
  [/flutter|فلاتر|react native|xamarin|unity|يونيتي/i, 'Flutter/React Native/Unity'],
  [/\btesters?\b|qa test|مختبرين|تقييمات|\breviews\b|\binstalls\b/i, 'testers/reviews (not development)'],
  [/mentor|tutor|teach me|يوجهني|يعلمني|مدرب خاص|مدرس خصوصي/i, 'mentoring (not a delivered app)'],
  [/buy approved|buy verified|\bbuy (a |an )?(facebook|tiktok|google|apple|developer)|aged account|account for sale|organic traffic|promoter/i, 'buying accounts / promotion (not development)'],
  [/project manager|program manager|product manager|scrum master|مدير مشاريع|مدير مشروع|مدير منتج|lead gen|client acquisition|business development|\bb2b\b|استقطاب|مسؤول تشغيل|operations manager/i, 'sales/project-management/operations (not development)']
];
// SOFT: بترفض بس إذا العنوان ما فيه تطبيق/أندرويد صراحة ("تطبيق تسويق عقاري" أو "تطبيق دورات" = تطبيق، منقبله)
const F_SOFT = [
  [/whats ?app|واتس ?اب|واتساب|telegram|تيليجرام|تلغرام|تليجرام|discord|instagram|انستجرام|انستغرام|إنستغرام|messenger|ماسنجر|\bcrm\b|e-?mail|ايميل|إيميل/i, 'messaging/social/email bot (not an app)'],
  [/coach|trainer|course|lesson|مدرب|دروس|كورس|دورة|استشار|consult/i, 'training/consulting (not a delivered app)'],
  [/marketing|تسويق|ماركيتنج|\bads\b|إعلانات|حملات|seo|social media|سوشيال|influencer|ugc|content|محتوى|copywrit|translation|ترجمة|مونتاج|video edit|voice ?over|lead generation|\bsales\b|مبيعات/i, 'marketing/sales/content (not development)'],
  [/wordpress|ووردبريس|shopify|شوبيفاي|woocommerce|متجر سلة|منصة سلة|منصة زد|متجر زد|\bsalla\b|laravel|\.net\b|\bphp\b|scrap|سحب بيانات|data entry|excel|اكسل|إكسل/i, 'web/other stack (not Android)']
];
const F_DESIGN = /تصميم|مصمم|design|figma|فيجما|ui\/ux|\bux\b|wireframe|mockup|موك ?اب|شعار|لوجو|logo|هوية|illustrat|thumbnail/i;
const F_BOT = /chat ?bot|شات ?بوت|بوت|\bbot\b/i;
// AI Agent / Agentic AI: بتنقبل حتى لو مش تطبيق (متل Me.ai)
// صناعة تطبيق بالذكاء الاصطناعي (vibe coding، كلود، ChatGPT...): بالزبط شغل Moe
const F_AIBUILD = /vibe ?cod|claude|كلود|chat ?gpt|شات ?جي ?بي ?تي|cursor|(تطبيق|app).{0,25}(بالذكاء الاصطناعي|بالذكاء الإصطناعي|عبر الذكاء|بواسطة الذكاء|باستخدام الذكاء|with ai|using ai)|ai[- ]?(assisted|built) app|build (an? )?app with ai/i;
const F_AGENT = /\bagents?\b|agentic|وكيل|وكلاء|ai assistant|مساعد (ذكي|ذكاء|بالذكاء)/i;
const F_IOS_ONLY = /\bios\b|iphone|ipad|آيفون|ايفون|swift|app store|ابل ستور/i;
const F_WEB_ONLY = /web ?app|website|web site|landing page|تطبيق ويب|موقع|متجر إلكتروني|متجر الكتروني|dashboard|لوحة تحكم|saas|extension|إضافة/i;

/** بيرجع سبب الرفض، أو '' إذا الفرصة فريلانس تطبيقات أندرويد / نشر / تطبيق فيه AI */
// عربي أو إنجليزي وبس: أي لغة ثانية (ألماني، فرنسي، إندونيسي، صيني...) مرفوضة، بدون ما نعدّد اللغات
// حرف مش إنجليزي ومش عربي (é ü ß ç ñ، روسي، صيني...) = لغة ثانية. والنص الطويل بالحروف اللاتينية لازم يكون فيه كلمات إنجليزية
const FOREIGN_LETTER = /[^\P{L}A-Za-z\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/u;
const EN_WORDS = /\b(the|and|to|of|for|with|you|we|our|is|are|will|in|on|a|an|be|this|that|your|app|have|need|looking)\b/gi;
function notEnglishOrArabic(title, text = '') {
  const t = String(title || ''), b = String(text || '').slice(0, 1500);
  if (FOREIGN_LETTER.test(t)) return true;
  if ((b.match(new RegExp(FOREIGN_LETTER.source, 'gu')) || []).length > 15) return true;
  if (/[\u0600-\u06FF]/.test(t + b)) return false;               // عربي
  const words = (t + ' ' + b).match(/[A-Za-z]{2,}/g) || [];
  if (words.length < 25) return false;                              // نص قصير: ما منحكم
  return (`${t} ${b}`.match(EN_WORDS) || []).length / words.length < 0.06;
}

// تقنية مش تبعت Moe مخفية بالوصف، أو مشروع ضخم (سائق + عميل + لوحة تحكم...) بميزانية تحت 500 دولار
const STACK_OFF = /flutter|فلاتر|فلتر|\bdart\b|react ?native|رياكت ?نيتف|\bexpo\b|laravel|لارافيل|\bphp\b|unity|يونيتي|xamarin|swift ?ui/i;
const BIG = [/تطبيق (ال)?سائق|driver app/i, /تطبيق (ال)?(عميل|عملاء|ركاب)|customer app|rider app/i, /لوحة (ال)?تحكم|داشبورد|admin panel|dashboard/i,
  /اوبر|أوبر|uber|bolt|بولت|careem|كريم|talabat|clone|نسخة مطابقة|مطابق لتطبيق/i, /متعدد البائعين|multi.?vendor|marketplace|منصة متكاملة|نظام متكامل/i,
  /تتبع (ال)?رحلات|live tracking|real.?time tracking|بث مباشر|غرف صوتية|live stream/i, /بوابة دفع|payment gateway|محفظة إلكترونية|wallet/i];
function budgetMax(b) { return Math.max(0, ...String(b || '').replace(/,/g, '').split(/[^\d.]+/).map(Number).filter(n => n > 0)); }
function fitReject(l) {
  const all = `${l.title || ''} ${String(l.pageText || l.summary || '').slice(0, 2500)}`;
  if (STACK_OFF.test(all)) return 'needs Flutter/React Native/PHP/Unity (not Moe\'s stack)';
  const hits = BIG.filter(r => r.test(all)).length;
  let max = budgetMax(l.budget);
  if (/\/hr/.test(String(l.budget || ''))) max *= 40;
  if (hits >= 2 && max < 500) return 'full platform (driver/customer apps, dashboard...) with a budget under 500 USD';
  return '';
}

function appOnly(l) {
  { const why = fitReject(l); if (why) return why; }
  const title = String(l.title || '');
  const body = String(l.pageText || l.summary || '').slice(0, 700);
  const all = `${title} ${body}`;
  if (notEnglishOrArabic(title, l.pageText || l.summary || l.text || '')) return 'not in English or Arabic';
  const appTitle = F_APP_TITLE.test(title);
  for (const [re, why] of F_BAN) if (re.test(title)) return why;
  if (!appTitle) for (const [re, why] of F_SOFT) if (re.test(title)) return why;
  // دوام كامل من الوصف (LinkedIn له linkedinBlock اللي بيقرأ نوع الوظيفة)
  if (/دوام حضوري|العمل من المكتب|on-?site (role|position|only)|this (is an? )?(on-?site|hybrid)|\bhybrid (role|position|work)|must relocate|relocation required/i.test(body)) return 'on-site or hybrid work (Moe works from home only)';
  // تصميم بدون برمجة ("تصميم تطبيق" = واجهات بس؛ "تصميم وبرمجة تطبيق" = تطوير، منقبله)
  if (F_DESIGN.test(title) && !F_DEV.test(title.replace(/تصميم|مصمم|design(er)?/gi, ''))) return 'design only (not development)';
  const agent = F_AGENT.test(title);
  const aiBuild = F_AIBUILD.test(title);
  if (!agent && !aiBuild && !F_APP.test(all)) return 'not an app or AI agent project';
  // Agent أو بوت لحاله (لموقع أو شركة)، مش جوا تطبيق أندرويد
  if (!agent && F_BOT.test(title) && !appTitle && !F_ANDROID.test(all)) return 'plain chatbot/bot (not an app or agent)';
  if (F_IOS_ONLY.test(title) && !F_ANDROID.test(all)) return 'iOS-only';
  if (!agent && F_WEB_ONLY.test(title) && !F_ANDROID.test(all)) return 'web-only (not Android)';
  return '';
}

// أي جملة بالعرض فيها مبالغة عن مهاراته بتنشال، حتى لو الموديل تجاهل التعليمات
const BRAG = /\b(adept|expert|expertise|specializ\w*|specialis\w*|specialist|focus(?:ed|es)? on|skilled|seasoned|proficient|extensive experience|years of experience)\b/i;
// نفس الفكرة لخانة "ليش بتناسبك": بنشيل جمل المبالغة
const BRAG_WHY = /تخصص|خبير|خبرة واسعة|متمرس|محترف|يتناسب تمام|specializ|expert/i;
function honestWhy(t) {
  const kept = String(t || '').split(/(?<=[.!؟?])\s+/).filter(s => !BRAG_WHY.test(s)).join(' ').trim();
  return kept || '';
}
// مستقل وخمسات بيرفضوا أي عرض فيه رابط: منشيل الروابط ومنحط جملة معرض الأعمال بدالها
const NO_LINK_PLATFORMS = /^(mostaql|khamsat)$|kafiil/i;
function noLinks(p, platform) {
  if (!NO_LINK_PLATFORMS.test(String(platform || ''))) return p;
  let t = String(p || '');
  const had = /https?:\/\/|www\.|play\.google/i.test(t);
  t = t.split('\n')
    .filter(line => !/https?:\/\/|www\.|play\.google\.com/i.test(line))
    .filter(line => !/(تقدر|يمكنك|بتقدر)\s+(تجرب|تشوف|تجربة|مشاهدة).*(من هون|من هنا|هنا)\s*:?\s*$/.test(line.trim()))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (had && !/معرض أعمالي/.test(t)) {
    const q = t.lastIndexOf('\n');
    const line = 'تطبيقاتي المنشورة على Google Play موجودة بمعرض أعمالي على ملفي الشخصي.';
    t = q > 0 ? t.slice(0, q) + '\n\n' + line + t.slice(q) : t + '\n\n' + line;
  }
  return t;
}
function honest(p) {
  const lines = String(p).replace(/,?\s*(and\s+)?in-app billing/gi, '').split(/\n/).map(line =>
    line.split(/(?<=[.!?])\s+/).filter(s => !BRAG.test(s)).join(' ')
  );
  // إذا انشالت الجملة اللي بتحكي إنه بيشتغل بمساعدة AI، منرجّعها
  if (/AI-assisted/i.test(p) && !lines.some(l => /AI-assisted/i.test(l))) {
    lines[0] = (lines[0] + ' I build with AI-assisted development: I design, plan and test, and AI tools help write the code.').trim();
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// صفحة LinkedIn العامة (بدون تسجيل دخول) لإعلان وظيفة
const strip = h => String(h || '').replace(/<(br|\/p|\/li|\/div|\/h\d)[^>]*>/gi, '\n').replace(/<li[^>]*>/gi, '- ').replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
// بحث LinkedIn العام (بدون تسجيل دخول): الـ Agent بيدوّر لحاله، Remote + Contract، آخر 24 ساعة
const LI_KEYWORDS = ['Freelance Android Developer', 'Android Developer', 'Android iOS Developer', 'Mobile App Developer', 'AI App Developer', 'Kotlin Developer', 'AI Agent Developer'];
const LI_PLACES = ['United States', 'EMEA', 'Middle East', 'Canada', 'Australia'];
async function linkedinSearch() {
  const out = new Map();
  // كل جولة بتعمل 5 بحثات بس، وبتلف على باقي الكلمات والمناطق بالجولات الجاية (مش 30 ورا بعض)
  const combos = LI_KEYWORDS.flatMap(kw => LI_PLACES.map(loc => [kw, loc]));
  const slot = Math.floor(Date.now() / (2 * 3600 * 1000));
  const pick = Array.from({ length: 5 }, (_, i) => combos[(slot * 5 + i) % combos.length]);
  for (const [kw, loc] of pick) {
    {
      const u = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(kw)}&location=${encodeURIComponent(loc)}&f_WT=2&f_JT=F%2CC%2CP%2CT&f_TPR=r86400&start=0`;
      try {
        const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(15000) });
        if (r.status === 429) { log('linkedin-search', `${kw} / ${loc}: busy (429), stopping search this run`); return [...out.values()]; }
        if (!r.ok) { log('linkedin-search', `${kw} / ${loc}: HTTP ${r.status}`); continue; }
        const h = await r.text();
        for (const card of h.split(/<li[ >]/).slice(1)) {
          const id = (card.match(/jobPosting:(\d+)/) || card.match(/jobs\/view\/[^"]*?-(\d{6,})/) || [])[1];
          if (!id || out.has(id)) continue;
          const title = strip((card.match(/base-search-card__title[^>]*>([\s\S]*?)<\/h3>/) || [])[1]);
          const company = strip((card.match(/base-search-card__subtitle[^>]*>([\s\S]*?)<\/h4>/) || [])[1]);
          const place = strip((card.match(/job-search-card__location[^>]*>([\s\S]*?)<\/span>/) || [])[1]);
          if (!title) continue;
          out.set(id, {
            title, url: `https://www.linkedin.com/jobs/view/${id}/`,
            market: regionFromPlace(place) || 'west', platform: 'LinkedIn',
            country: place, budget: '', posted: 'last 24 hours', proposals: '', language: 'en',
            summary: [company, place].filter(Boolean).join(' · '),
            pageText: `LinkedIn job (search result): ${title} | ${company} | ${place}`
          });
        }
      } catch (e) {
        log('linkedin-search', `${kw} / ${loc}: ${e.message}`);
      }
      await new Promise(res => setTimeout(res, 12000 + Math.random() * 13000));
    }
  }
  const list = [...out.values()];
  log('linkedin-search', `${list.length} Remote jobs (contract, part-time or full-time) found by searching LinkedIn directly`);
  return list;
}

async function linkedinPost(url) {
  const id = (String(url).match(/jobs\/view\/(\d+)/) || [])[1];
  if (!id) return null;
  try {
    let r;
    for (let attempt = 0; attempt < 3; attempt++) {
      r = await fetch(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${id}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' },
        signal: AbortSignal.timeout(15000)
      });
      if (r.status !== 429) break;
      // LinkedIn بيقول "استنى شوي": منستنى أكثر كل مرة ومنرجع نجرّب
      await new Promise(res => setTimeout(res, 8000 * (attempt + 1)));
    }
    if (!r.ok) { log('linkedin', `post ${id}: HTTP ${r.status}`); return null; }
    const h = await r.text();
    const desc = (h.match(/show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/) || [])[1];
    if (!desc) return null;
    const crit = {};
    for (const m of h.matchAll(/description__job-criteria-subheader[^>]*>([\s\S]*?)<\/h3>[\s\S]*?description__job-criteria-text[^>]*>([\s\S]*?)<\/span>/g)) {
      crit[strip(m[1]).toLowerCase()] = strip(m[2]);
    }
    return {
      title: strip((h.match(/top-card-layout__title[^>]*>([\s\S]*?)<\/h2>/) || [])[1]),
      company: strip((h.match(/topcard__org-name-link[^>]*>([\s\S]*?)<\/a>/) || [])[1]),
      type: crit['employment type'] || '',
      level: crit['seniority level'] || '',
      closed: /no longer accepting applications|closed-job/i.test(h),
      text: strip(desc).slice(0, 3500)
    };
  } catch (e) {
    log('linkedin', `post ${id}: ${e.message}`);
    return null;
  }
}
// أسباب واضحة نشيل فيها الإعلان بدون ما نصرف على الحكم
// مكاتب توظيف ومواقع بتعيد نشر الوظائف: بدهم موظف وCV ومقابلات، مش فريلانسر
const AGGREGATOR = /hiredbuddy|jobgether|jobot|lensa|talent\.com|jooble|dice\b|crossover|braintrust|toptal|turing/i;
const AGENCY = /recruit|staffing|talent|consultan|\bhr\b|personnel|resourcing|search partners|oliver james|thornton gregory|emagine|hays|randstad|adecco|robert half|michael page|harnham/i;
// إذا العنوان نفسه بيقول فريلانس أو عقد أو بالساعة: منصدّق العنوان، مش خانة "نوع الوظيفة" (الشركات بتعبيها غلط)
const FREELANCE_TITLE = /freelanc|contract|contractor|hourly|part[- ]time|\bgig\b|project[- ]based/i;
function linkedinBlock(p) {
  if (p.closed) return 'closed';
  const freelance = FREELANCE_TITLE.test(p.title || '');
  if (AGGREGATOR.test(p.company || '')) return `job board (${p.company})`;
  if (AGENCY.test(p.company || '') && !freelance && !/contract|freelance|temporary/i.test(p.type || '')) return `recruitment agency (${p.company})`;
  if (/\bhybrid\b|on-?site (role|position|only)|this (is an? )?(on-?site|hybrid)|in-office|must relocate|relocation required/i.test(`${p.place || ''} ${String(p.text || '').slice(0, 1500)}`)) return 'on-site/hybrid';
  // دوام بالمكتب مكتوب بجمل تانية: "5 days a week in office"، "within the vicinity of Durham"
  if (/\bin[- ]office\b|days? (a|per) week in (the )?office|general vicinity|commut(e|ing) distance|must (be|live|reside) (with)?in .{0,40}(vicinity|area|miles)/i.test(String(p.text || '').slice(0, 3000))) return 'office days / must live nearby';
  // بدهم تصريح عمل أمريكي أو جنسية: Moe ما بيقدر
  if (/authori[sz](ation|ed) to work in the (us|u\.s\.|united states)|(does not|doesn't|cannot|unable to) (offer|provide|sponsor)[^.]{0,30}(visa|sponsorship)|no (visa )?sponsorship|without (requiring )?(visa )?sponsorship|us citizens? only|green card holders?|security clearance/i.test(String(p.text || ''))) return 'needs US work authorization';
  // "Onsite" مكتوبة لحالها بالوصف (متل Deloitte) = دوام بالمكتب
  if (/(^|\n|\s)on-?site\s*(\n|$)|\bonsite\b(?! (visits?|meetings?))/i.test(String(p.text || '').slice(0, 1500))) return 'on-site';
  // وظيفة دوام كامل بأمريكا (حتى لو Remote): بتطلب إقامة أو تصريح عمل أمريكي، إلا إذا فريلانس/عقد أو مفتوحة لكل العالم
  const usPlace = /united states|\busa?\b/i.test(String(p.place || '')) || /, [A-Z]{2}\b/.test(String(p.place || ''));
  const openWorld = /worldwide|anywhere|global(ly)?|any country|international/i.test(`${p.place || ''} ${String(p.text || '').slice(0, 2000)}`);
  if (usPlace && !freelance && !/contract|freelance|temporary|part/i.test(p.type || '') && !openWorld) return 'US-based full-time (needs US residence)';
  if (/director|executive/i.test(p.level)) return p.level;
  const yrs = [...p.text.matchAll(/(\d{1,2})\s*\+?\s*(?:-\s*\d{1,2}\s*)?years?/gi)].map(m => Number(m[1])).filter(n => n >= 3 && n <= 20);
  if (yrs.length) return `${Math.max(...yrs)}+ years required`;
  if (/\bsenior\b|\bstaff engineer\b|\blead\b/i.test(p.title)) return 'senior title';
  return '';
}

(async () => {
  const index = readJSON(path.join(DIR, 'jobs-index.json'), { dates: [], seen: [] });
  const seen = new Set(index.seen.map(clean));
  log('memory', `${seen.size} leads seen before`);

  // ---------- Step 1: Google search, جولتين: عربي وعالمي ----------
  let found = [];
  const urls = new Map(); // رابط حقيقي -> عنوان
  // بحث Google انشال: ما كان يجيب روابط حقيقية، وكان يصرف من الـ quota

  // ---------- Step 2: Keep only real, new links ----------
  const known = [...urls.keys()];
  const hosts = new Set(known.map(host));
  const checked = [];
  const dupes = new Set();
  for (const l of found) {
    const u = clean(l.url);
    if (!u || dupes.has(u) || seen.has(u)) continue;
    if (!/^https?:\/\//.test(u) || !deep(u)) { log('verify', `dropped (no page link): ${l.title}`); continue; }
    const bad = badShape(l.url);
    if (bad) { log('verify', `dropped (${bad}): ${l.title}`); continue; }
    // 1) الرابط طالع بنتائج البحث نفسها
    let ok = urls.has(u) || known.some(k => deep(k) && (k.startsWith(u) || u.startsWith(k)));
    let why = 'in search';
    // 2) أو الصفحة بتفتح فعلاً
    // منقرأ الصفحة نفسها، عشان الحكم يشوف إذا هي فعلاً طلب شغل (مش كورس أو مقال)
    const pg = await page(l.url);
    const st = pg.st;
    l.pageText = pg.text;
    if (!ok) { ok = st >= 200 && st < 300; why = `opens (${st})`; }
    // 3) أو موقع بيسكّر على البوتات، بس شكل الرابط صفحة مشروع والبحث وصل لنفس الموقع
    if (!ok && st !== 404 && st !== 410 && PROJECT_PAGE.test(u) && hosts.has(host(u))) { ok = true; why = `project page on ${host(u)} (${st})`; }
    if (!ok) { log('verify', `dropped (${st || 'no response'}): ${l.title}`); continue; }
    log('verify', `kept [${why}]: ${l.title}`);
    dupes.add(u);
    checked.push(l);
  }
  log('verify', `${found.length} found, ${checked.length} real and new`);

  // مشاريع Freelancer جاية من المنصة نفسها، فهي حقيقية ومفتوحة
  const fl = (await freelancerFeed()).filter(l => {
    const u = clean(l.url);
    if (seen.has(u) || dupes.has(u)) return false;
    dupes.add(u);
    return true;
  }).slice(0, 40);
  fl.forEach(l => { delete l._t; delete l._bids; checked.push(l); });
  const rd = (await redditFeed()).filter(l => {
    const u = clean(l.url);
    if (seen.has(u) || dupes.has(u)) return false;
    dupes.add(u);
    return true;
  }).slice(0, 12);
  rd.forEach(l => checked.push(l));
  const hn = (await hnFeed()).filter(l => {
    const u = clean(l.url);
    if (seen.has(u) || dupes.has(u)) return false;
    dupes.add(u);
    return true;
  }).slice(0, 10);
  hn.forEach(l => checked.push(l));
  log('verify', `${hn.length} new Hacker News posts added`);
  // مستقل وخمسات: منقرأ صفحة كل مشروع (الوصف والميزانية) قبل الحكم
  // مستقل وخمسات من الموبايل (عندهم الوصف جاهز)
  const mq = (await mostaqlRelayFeed()).filter(l => {
    const u = clean(l.url);
    if (seen.has(u) || dupes.has(u)) return false;
    dupes.add(u);
    return true;
  }).slice(0, 12);
  mq.forEach(l => checked.push(l));
  log('verify', `${mq.length} new Mostaql projects added from the phone`);
  await keeperReport();
  const kh = (await khamsatRelayFeed()).filter(l => {
    const u = clean(l.url);
    if (seen.has(u) || dupes.has(u)) return false;
    dupes.add(u);
    return true;
  }).slice(0, 10);
  kh.forEach(l => checked.push(l));
  log('verify', `${kh.length} new Khamsat requests added from the phone`);
  const kf = (await kafiilFeed()).filter(l => {
    const u = clean(l.url);
    if (seen.has(u) || dupes.has(u)) return false;
    dupes.add(u);
    return true;
  }).slice(0, 10);
  kf.forEach(l => checked.push(l));
  log('verify', `${kf.length} new Kafiil projects added`);
  const li = [...(await linkedinFeed()), ...(await linkedinSearch())].filter(l => {
    const u = clean(l.url);
    if (seen.has(u) || dupes.has(u)) return false;
    dupes.add(u);
    return true;
  }).slice(0, 25);
  // منقرأ الإعلان الكامل من صفحة LinkedIn العامة، ومنشيل الدوام الكامل والخبرة الطويلة قبل الحكم
  let liKept = 0;
  const skipped = [];
  for (const l of li) {
    // عنوان واضح إنه senior أو مدير: منشيله بدون ما نفتح الصفحة (طلبات أقل = LinkedIn ما بيسكّر)
    if (/\b(senior|sr\.?|staff|lead|principal|head of|director|manager|architect)\b/i.test(l.title)) {
      log('linkedin', `skipped (title): ${l.title}`); skipped.push(clean(l.url)); continue;
    }
    const full = await linkedinPost(l.url);
    if (full) {
      const why = linkedinBlock({ ...full, place: l.country });
      if (why) { log('linkedin', `skipped (${why}): ${full.title || l.title}`); skipped.push(clean(l.url)); continue; }
      if (full.title) l.title = full.title;
      if (full.company) l.summary = [full.company, l.country].filter(Boolean).join(' · ');
      l.liChecked = true;
      l.pageText = `LinkedIn job post. Employment type: ${full.type || 'unknown'}. Seniority: ${full.level || 'unknown'}.\n${full.text}`;
    }
    checked.push(l);
    liKept++;
    await new Promise(r => setTimeout(r, 2000 + Math.random() * 2000));
  }
  log('verify', `${liKept} of ${li.length} new LinkedIn jobs added`);
  log('verify', `${rd.length} new Reddit posts added`);
  // الفلتر الثابت: فريلانس تطبيقات أندرويد / نشر Google Play / تطبيق فيه AI بس
  const before = checked.length;
  for (let i = checked.length - 1; i >= 0; i--) {
    const why = appOnly(checked[i]);
    if (!why) continue;
    log('filter', `skipped (${why}): ${String(checked[i].title).slice(0, 80)}`);
    skipped.push(clean(checked[i].url));
    checked.splice(i, 1);
  }
  log('filter', `${before - checked.length} skipped by the app-only filter`);
  log('verify', `${fl.length} new Freelancer projects added, ${checked.length} to judge`);

  // ---------- Step 3: Judge + write proposals ----------
  let leads = [], rejected = [], summary = { ar: '', en: '' }, judgeModel = '';
  if (checked.length) {
    const s3 = await ask(`
${ABOUT}

You are Moe's strict job agent. Below are remote work leads (freelance, contract or remote jobs) found today. Judge each one for Moe.
${RULES}

Leads:
${JSON.stringify(checked.map((l, i) => ({ id: i, ...l, flId: undefined, postedAt: undefined, bidsAt: undefined, pageText: l.pageText || '(page blocked, judge from title and summary only)' })))}

IMPORTANT: "pageText" is the real text of the page. Use it as the truth. If it shows the page is NOT a client hiring a freelancer for a project (for example a course, a training session, a tutorial, an article, a product or SaaS page, a job board or list of vacancies, a company careers page, or a freelancer's own service), REJECT it, whatever its title says. If the page shows the project is closed or expired, REJECT it. Prefer budget, posted date and proposals count from pageText when present.

In why_ar / why_en, say plainly which of his live apps or skills matches. Never call anything his specialty, never claim years of experience, never say it "fits him perfectly". He does build native Kotlin apps now (Flicker, Me.ai app).

For every KEPT lead (max 10, best first), write a ready-to-send proposal:
- In Arabic (Modern Standard, simple and warm) if the lead language is "ar", otherwise in English.
- 80-130 words. Start with the client's actual need, not with "Hi I am". Mention ONE live app of Moe's as proof, the one closest to the client's need (AI vision or camera -> SCANIQ; AI agents, agentic AI, or an AI assistant -> Me.ai; NFC, Bluetooth or native Kotlin -> Flicker, saying it is in testing; Arabic, RTL or big audience -> Islam Rising; news, chat or dashboards -> Peace & Conflict 24; STACK! only for games).
- Be honest: say he builds with AI-assisted development. Never promise approval by Google or Apple.
- If the client needs iOS too, say plainly: "I build the Android app myself, and the iOS version is built and published by my trusted iOS partner, so you get both from one point of contact." Never claim Moe codes the iOS app himself. When it fits, give one clear bundle price from the price guide (Android + iOS together) instead of two separate prices, and say the Apple Developer account fee is paid by the client.
- Never write "I specialize in", "I focus on", "specialist", "expert", "expertise" or "my experience in". Describe what he has built, not what he is. His newer apps are native Kotlin (Flicker, in testing on Google Play, and the Me.ai Android app); his 4 older live apps are hybrid (WebView + Firebase). He can say "I build native Kotlin Android apps with AI-assisted development" and give Flicker as the Kotlin example, saying it is in testing. Never claim years of Kotlin experience.
- Only mention skills from the "CAN deliver" list. Never write that he is skilled, adept, experienced or an expert in anything outside it. Never stretch an app as proof of a skill it does not show.
- If you cannot write an honest proposal without claiming a skill he does not have, REJECT the lead instead.
- Include the portfolio link once, on its own line, introduced naturally (e.g. "You can try my live apps here:" or "تقدر تجرب تطبيقاتي المنشورة من هون:").
- EXCEPTION: for Mostaql, Khamsat and Kafiil leads (platform Mostaql, Khamsat or Kafiil) do NOT write any link or URL at all, because these sites block proposals that contain links. Instead write one sentence like "تطبيقاتي المنشورة على Google Play موجودة بمعرض أعمالي على ملفي الشخصي."
- End with one specific question about their project.

Respond with ONLY JSON:
{
  "summary_ar": "ملخص اليوم بجملة أو جملتين",
  "summary_en": "Today's summary in 1-2 sentences",
  "kept": [
    { "id": 0, "title": "real job title (LinkedIn only, else omit)", "fit": 8, "why_ar": "ليش بتناسب Moe", "why_en": "why it fits Moe", "watch_ar": "شو ينتبه له", "watch_en": "what to watch out for", "proposal": "..." }
  ],
  "rejected": [ { "id": 1, "reason_ar": "سبب الرفض", "reason_en": "reason" } ]
}
"fit" is 1-10. Use Western digits only.`);
    judgeModel = s3.model;
    const num = v => Number(String(v ?? '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))) || 0;
    leads = (s3.json.kept || [])
      .filter(k => checked[k.id])
      .map(k => {
        const l = checked[k.id];
        return {
          title: (l.platform === 'LinkedIn' && k.title && !/real job title/i.test(k.title)) ? String(k.title).slice(0, 200) : l.title, url: l.url, platform: l.platform || '', market: l.market,
          country: l.country || '', budget: l.budget || '', posted: l.posted || '',
          proposals: l.proposals || '',
          ...(l.flId ? { flId: l.flId, postedAt: l.postedAt, bidsAt: l.bidsAt } : {}),
          language: l.language === 'ar' ? 'ar' : 'en',
          summary: l.summary || '',
          fit: Math.max(0, Math.min(10, num(k.fit))),
          why: { ar: honestWhy(k.why_ar), en: honestWhy(k.why_en) },
          watch: { ar: k.watch_ar || '', en: k.watch_en || '' },
          proposal: noLinks(honest(k.proposal || ''), l.platform),
          ...(l.liChecked ? { liChecked: true } : {})
        };
      })
      .sort((a, b) => b.fit - a.fit);
    // بس الفرص القوية (7 وفوق) بتطلع لـ Moe، الباقي بيروح للمرفوضة مع السبب
    const weak = leads.filter(l => l.fit < 7);
    // فرص السوق النشط هلّق بتطلع أول (بنفس ترتيب التقييم جوا كل مجموعة)
    leads = leads.filter(l => l.fit >= 7 && !blockedPlace(l))
      .map(l => ({ ...l, prime: inActiveMarket(l) }))
      .sort((a, b) => (b.prime - a.prime) || (b.fit - a.fit))
      .slice(0, 10);
    log('market', `Amman hour ${AMMAN_HOUR}: active market ${ACTIVE_MARKET}, ${leads.filter(l => l.prime).length} prime leads`);
    rejected = (s3.json.rejected || []).filter(r => checked[r.id]).map(r => ({
      title: checked[r.id].title, url: checked[r.id].url,
      reason: { ar: r.reason_ar || '', en: r.reason_en || '' }
    }));
    rejected.push(...weak.map(l => ({
      title: l.title, url: l.url,
      reason: { ar: `تقييمها ${l.fit} من 10، أقل من الحد (7). ${l.watch.ar}`.trim(), en: `Fit ${l.fit}/10, below the 7 threshold. ${l.watch.en}`.trim() }
    })));
    summary = { ar: s3.json.summary_ar || '', en: s3.json.summary_en || '' };
    log('judge', `kept ${leads.length}, rejected ${rejected.length} via ${judgeModel}`);
    rejected.slice(0, 10).forEach(r => console.log(`  - rejected: ${r.title.slice(0, 60)} => ${(r.reason.en || '').slice(0, 140)}`));
  }

  // منحفظ كل اللي شفناه (المقبول والمرفوض) عشان ما يرجع يطلع
  index.dates = [today, ...index.dates.filter(d => d !== today)].slice(0, 120);
  index.seen = [...checked.map(l => clean(l.url)), ...skipped, ...index.seen].filter((v, i, a) => a.indexOf(v) === i).slice(0, 1500);
  fs.writeFileSync(path.join(DIR, 'jobs-index.json'), JSON.stringify(index, null, 2));

  // الجولة التانية بنفس اليوم: إذا ما في إشي جديد، منخلي تقرير الصبح زي ما هو (وما في إشعار)
  // أول جولة بيوم جديد: ما في ملف لليوم، فمنكمّل من آخر تقرير (jobs-latest) عشان فرص امبارح ما تختفي
  const prev = readJSON(path.join(DIR, `jobs-${today}.json`), null);
  const KEEP_DAYS = 3; // الفرصة بتضل معروضة 3 أيام من يوم ما لقيناها
  // منجمع فرص آخر 3 أيام (مش بس اليوم)، عشان أول جولة بعد نص الليل ما تمسح فرص امبارح
  const pastLeads = [];
  for (const d of index.dates.slice(0, KEEP_DAYS + 1)) {
    const r = readJSON(path.join(DIR, `jobs-${d}.json`), null);
    for (const l of r?.leads || []) pastLeads.push({ ...l, foundAt: l.foundAt || r.generatedAt });
  }
  // ما في فرص جديدة؟ منكمّل ومنحفظ أسباب الرفض، بس fresh = 0 فما في إشعار
  if (!leads.length && prev) console.log('No new leads this run; keeping earlier leads and saving rejection reasons.');

  if (!leads.length && !summary.en) {
    summary = {
      ar: 'ما لقيت فرص جديدة بتناسبك هالجولة. رح أدوّر مرة تانية.',
      en: 'No new leads that fit you this run. I will search again.'
    };
  }

  // الجديد فوق، وفرص الجولة اللي قبل تحته
  const now = new Date().toISOString();
  const fresh = leads.map(l => ({ ...l, foundAt: now, fresh: true }));
  const older = [];
  const pastSeen = new Set();
  for (const l0 of pastLeads) {
    const key = clean(l0.url);
    if (pastSeen.has(key)) continue;
    pastSeen.add(key);
    const l = { ...l0, foundAt: l0.foundAt || now };
    // القواعد الجديدة بتنطبق على الفرص القديمة كمان (أتمتة، Agents، تدريب... بتنشال)
    const offWhy = appOnly(l);
    if (offWhy) { log('filter', `removed old lead (${offWhy}): ${String(l.title).slice(0, 80)}`); continue; }
    if (Date.now() - new Date(l.foundAt).getTime() > KEEP_DAYS * 86400000) continue; // قديمة كثير
    // فرص قديمة من قبل فلتر الهند/باكستان/بنغلادش: منشيلها كمان
    // (الفرص الجديدة اللي فيها flId عدّت فلتر الميزانية وقت البحث، فما منشيلها)
    if (blockedPlace(l)) { log('filter', `removed old lead (India/Pakistan/Bangladesh): ${String(l.title).slice(0, 80)}`); continue; }

    // فرص LinkedIn من جولات قبل الفلتر: منفحصها مرة كمان (دوام كامل، خبرة طويلة، مسكّرة)
    // مكاتب التوظيف ومواقع الوظائف: منشيلها دايماً من اسم الشركة، حتى لو انفحصت قبل
    if (l.platform === 'LinkedIn') {
      const co = String(l.summary || '').split(' · ')[0];
      const why0 = linkedinBlock({ company: co, type: '', level: '', title: l.title || '', text: '', place: l.country || '' });
      if (why0) { log('linkedin', `removed old lead (${why0}): ${l.title}`); continue; }
    }
    if (l.platform === 'LinkedIn' && !l.liChecked) {
      const full = await linkedinPost(l.url);
      const company = (full && full.company) || String(l.summary || '').split(' · ')[0];
      const why = full ? linkedinBlock({ ...full, company }) : linkedinBlock({ company, type: '', level: '', title: l.title || '', text: '' });
      if (why) { log('linkedin', `removed old lead (${why}): ${l.title}`); continue; }
      if (full) l.liChecked = true;
      await new Promise(r => setTimeout(r, 2000 + Math.random() * 2000));
    }
    older.push({ ...l, ...(/^mostaql$/i.test(l.platform || '') ? { posted: '' } : {}), proposal: noLinks(honest(l.proposal || ''), l.platform), why: { ar: honestWhy(l.why?.ar), en: honestWhy(l.why?.en) }, fresh: false });
  }
  // Freelancer: منحدّث عدد العروض للفرص القديمة. العدد بيكبر بسرعة، فاللي صار فوق 30 منعلّمه "زحمة"
  // (التطبيق بيخفيه، إلا إذا Moe قدّم عليه). والمسكّر منشيله.
  const flOld = older.filter(l => l.platform === 'Freelancer');
  for (const l of flOld) if (!l.flId) l.flId = await freelancerIdFromUrl(l.url);
  const live = await freelancerBids(flOld.map(l => l.flId).filter(Boolean));
  const closed = new Set();
  for (const l of flOld) {
    const v = live[l.flId];
    if (!v) continue;
    if (!v.open) { closed.add(l); log('freelancer', `closed, removed: ${l.title}`); continue; }
    l.proposals = String(v.bids);
    l.bidsAt = new Date().toISOString();
    l.crowded = v.bids > MAX_BIDS;
    if (l.crowded) log('freelancer', `crowded now (${v.bids} bids): ${l.title}`);
  }
  if (closed.size) older.splice(0, older.length, ...older.filter(l => !closed.has(l)));

  // ما في جديد بس في فرص من الجولات اللي قبل: الملخص بيحكي هيك بدل "كل الفرص انرفضت"
  if (!fresh.length && older.length) {
    summary = {
      ar: `ما في فرص جديدة بهالجولة. هاي ${older.length} فرص من آخر ${KEEP_DAYS} أيام لسا مفتوحة.`,
      en: `No new leads this run. Here are ${older.length} open leads from the last ${KEEP_DAYS} days.`
    };
  }
  const urlsNew = new Set(fresh.map(l => clean(l.url)));
  const allLeads = [...fresh, ...older.filter(l => !urlsNew.has(clean(l.url)))].slice(0, 14);
  const allRejected = [...rejected, ...(prev?.date === today ? prev.rejected || [] : [])].slice(0, 30);

  // ---------- Save ----------
  const report = {
    date: today,
    generatedAt: new Date().toISOString(),
    model: judgeModel,
    summary,
    fresh: fresh.length,
    leads: allLeads,
    rejected: allRejected,
    agent: { version: 2, found: found.length, verified: checked.length, steps: trace }
  };
  fs.writeFileSync(path.join(DIR, `jobs-${today}.json`), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(DIR, 'jobs-latest.json'), JSON.stringify(report, null, 2));

  // Push من Google لتطبيق Me.ai: إشعار لكل فرصة جديدة (لحد 3)، وبيصحّي التطبيق ليفحص مستقل وخمسات
  let pushed = false;
  if ((process.env.FCM_SERVICE_ACCOUNT || '').trim()) {
    try {
      const push = (await import('./push.cjs')).default;
      for (const l of fresh.slice(0, 3)) {
        await push.lead({ title: `${l.title} (${l.fit}/10)`, url: l.url, platform: l.platform, head: `💼 ${l.platform}: فرصة جديدة` });
      }
      await push.wake();
      pushed = true;
      log('notify', `push: ${Math.min(3, fresh.length)} leads + wake`);
    } catch (e) {
      log('notify', 'push failed: ' + e.message);
    }
  }

  // ntfy: احتياط بس إذا الـ Push ما اشتغل
  const topic = (process.env.NTFY_TOPIC || '').trim();
  if (!pushed && topic && fresh.length) {
    const top = fresh[0];
    try {
      const r = await fetch('https://ntfy.sh/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic,
          title: `💼 ${fresh.length} فرص شغل جديدة`,
          message: fresh.slice(0, 3).map(l => `• ${l.title} (${l.fit}/10) · ${l.platform}${l.budget ? ' · ' + l.budget : ''}`).join('\n'),
          // الكبسة على الإشعار بتفتح شاشة الشغل بتطبيق Me.ai، وزر جانبي بيفتح رابط الفرصة مباشرة
          click: 'meai://jobs',
          actions: [{ action: 'view', label: 'فتح الفرصة', url: top.url, clear: true }],
          priority: 4
        }),
        signal: AbortSignal.timeout(15000)
      });
      log('notify', `ntfy ${r.status}`);
    } catch (e) {
      log('notify', e.message);
    }
  }

  console.log(`OK ${today}: ${leads.map(l => `${l.title.slice(0, 40)}(${l.fit})`).join(' | ') || 'no leads'}`);
})().catch(e => { console.error(e.message); process.exit(1); });
