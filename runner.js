const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const SITE = (process.env.SITE_URL || 'https://subsgigs-alpha.vercel.app').replace(/\/+$/, '');
const HOST = new URL(SITE).hostname;
const START = `${SITE}/campaigns`;
const PROFILE = process.env.PROFILE_DIR || '/data/profile';
const USER = String(process.env.SG_USERNAME || '').trim().replace(/^@/, '');
const PASS = String(process.env.SG_PASSWORD || '');
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TG_CHAT = process.env.TELEGRAM_CHAT_ID || '';
const TG_API = (process.env.TELEGRAM_API || 'https://api.telegram.org').replace(/\/+$/, '');
const RESTART_HOURS = Number(process.env.RESTART_HOURS ?? 6);
const STATUS_EVERY_MIN = Number(process.env.STATUS_EVERY_MIN ?? 0);
const TG_VERBOSE = process.env.TELEGRAM_VERBOSE === '1';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let context = null;
let page = null;
let lastHud = '';
let startedAt = 0;
let restarting = false;
const warnedOnce = new Set();
const processStartedAt = Date.now();
const stats = { alerts: 0, lastAlert: null, restarts: 0 };

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

async function telegram(text) {
  if (!TG_TOKEN || !TG_CHAT) return;
  try {
    await fetch(`${TG_API}/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT, text }),
    });
  } catch (e) {
    log('telegram failed:', e.message);
  }
}

async function telegramPhoto(buffer, caption) {
  if (!TG_TOKEN || !TG_CHAT) return false;
  try {
    const form = new FormData();
    form.append('chat_id', TG_CHAT);
    form.append('caption', caption.slice(0, 1000));
    form.append('photo', new Blob([buffer], { type: 'image/jpeg' }), 'status.jpg');
    const res = await fetch(`${TG_API}/bot${TG_TOKEN}/sendPhoto`, { method: 'POST', body: form });
    return res.ok;
  } catch (e) {
    log('telegram photo failed:', e.message);
    return false;
  }
}

function ago(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

function healthOf(hud) {
  if (!hud) return '⚪ no badge yet (page still loading?)';
  if (/LOGIN FAILED|SET LOGIN|SIGNED OUT|REJECTED/.test(hud)) return '🔴 login problem';
  if (/PAUSED|VERCEL/.test(hud)) return '🟠 paused by Vercel rate limit';
  if (/FEED DOWN/.test(hud)) return '🟠 spot feed not responding';
  if (/SNAG|TOKEN RISK|RENEW|AUTO LOGIN/.test(hud)) return '🟡 renewing login';
  return '🟢 running';
}

async function sendStatus(reason) {
  const hud = lastHud.replace(/^SG v[\d.]+ \| /, '');
  let url = '?';
  try { url = page && !page.isClosed() ? new URL(page.url()).pathname : 'no page'; } catch (e) {}
  const caption = [
    `SubsGigs bot — ${reason}`,
    healthOf(lastHud),
    `Badge: ${hud || '—'}`,
    `Page: ${url}`,
    `Up: ${ago(Date.now() - processStartedAt)} (browser ${ago(Date.now() - startedAt)}, ${stats.restarts} refreshes)`,
    `Alerts sent: ${stats.alerts}`,
    stats.lastAlert ? `Last alert: ${ago(Date.now() - stats.lastAlert)} ago` : 'Last alert: none yet',
  ].join('\n');

  log(`[status] ${caption.replace(/\n/g, ' | ')}`);
  let shot = null;
  try {
    if (page && !page.isClosed() && !restarting) {
      shot = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 15000 });
    }
  } catch (e) {
    log('screenshot failed:', e.message);
  }
  if (!(shot && (await telegramPhoto(shot, caption)))) await telegram(caption);
}

async function listenForCommands() {
  if (!TG_TOKEN || !TG_CHAT) return;
  let offset = 0;
  try {
    const r = await (await fetch(`${TG_API}/bot${TG_TOKEN}/getUpdates?offset=-1`)).json();
    if (r.ok && r.result.length) offset = r.result[r.result.length - 1].update_id + 1;
  } catch (e) {}

  for (;;) {
    try {
      const res = await fetch(`${TG_API}/bot${TG_TOKEN}/getUpdates?timeout=50&offset=${offset}`);
      const data = await res.json();
      if (!data.ok) {
        await new Promise((r) => setTimeout(r, 10000));
        continue;
      }
      for (const u of data.result) {
        offset = u.update_id + 1;
        const msg = u.message;
        if (!msg || String(msg.chat.id) !== String(TG_CHAT)) continue;
        if (/^\/status\b/i.test(msg.text || '')) sendStatus('on request');
      }
    } catch (e) {
      await new Promise((r) => setTimeout(r, 10000));
    }
  }
}

const TELEGRAM_TITLES = [/^spot entered/i];

function onNotify(title, text) {
  log(`[notify] ${title} — ${String(text).replace(/\n/g, ' | ')}`);
  if (/^spots available/i.test(title)) {
    stats.alerts += 1;
    stats.lastAlert = Date.now();
  }
  if (TG_VERBOSE || TELEGRAM_TITLES.some((re) => re.test(title))) telegram(`${title}\n${text}`);
}

function onHud(text) {
  if (text === lastHud) return;
  lastHud = text;
  log(`[hud] ${text}`);
  for (const bad of ['LOGIN FAILED', 'SET LOGIN', 'LOGIN REJECTED']) {
    if (text.includes(bad) && !warnedOnce.has(bad)) {
      warnedOnce.add(bad);
      telegram(`SubsGigs bot: ${bad}. Check SG_USERNAME / SG_PASSWORD on Railway.`);
    }
  }
}

function buildInitScript() {
  const userscript = fs.readFileSync(path.join(__dirname, 'subgigs_script.js'), 'utf8');
  const env = JSON.stringify({ host: HOST, user: USER, pass: PASS });

  return (
    '(() => {\n' +
    '  const ENV = ' + env + ';\n' +
    '  if (location.hostname !== ENV.host || window.top !== window) return;\n' +
    '\n' +
    '  const GM_getValue = (key, fallback) => {\n' +
    '    if (key === "sg_user" && ENV.user) return ENV.user;\n' +
    '    if (key === "sg_pass" && ENV.pass) return ENV.pass;\n' +
    '    try {\n' +
    '      const raw = localStorage.getItem("__gm_" + key);\n' +
    '      return raw == null ? fallback : JSON.parse(raw);\n' +
    '    } catch (e) { return fallback; }\n' +
    '  };\n' +
    '  const GM_setValue = (key, value) => {\n' +
    '    if (key === "sg_user" || key === "sg_pass") return;\n' +
    '    try { localStorage.setItem("__gm_" + key, JSON.stringify(value)); } catch (e) {}\n' +
    '  };\n' +
    '  const GM_notification = (opts) => {\n' +
    '    try { window.__sgNotify(String(opts.title || ""), String(opts.text || "")); } catch (e) {}\n' +
    '  };\n' +
    '  const GM_registerMenuCommand = () => {};\n' +
    '  const GM_xmlhttpRequest = (o) => {\n' +
    '    const ctrl = new AbortController();\n' +
    '    const timer = o.timeout ? setTimeout(() => ctrl.abort(), o.timeout) : 0;\n' +
    '    fetch(o.url, { method: o.method || "GET", headers: o.headers, body: o.data, signal: ctrl.signal })\n' +
    '      .then(async (r) => {\n' +
    '        clearTimeout(timer);\n' +
    '        const responseText = await r.text();\n' +
    '        o.onload && o.onload({ status: r.status, responseText });\n' +
    '      })\n' +
    '      .catch((e) => {\n' +
    '        clearTimeout(timer);\n' +
    '        if (e && e.name === "AbortError") o.ontimeout && o.ontimeout();\n' +
    '        else o.onerror && o.onerror(e);\n' +
    '      });\n' +
    '  };\n' +
    '\n' +
    '  let lastHud = "";\n' +
    '  setInterval(() => {\n' +
    '    const el = document.getElementById("sg-v18-hud");\n' +
    '    const text = el ? el.textContent : "";\n' +
    '    if (text && text !== lastHud) {\n' +
    '      lastHud = text;\n' +
    '      try { window.__sgHud(text); } catch (e) {}\n' +
    '    }\n' +
    '  }, 1000);\n' +
    '\n' +
    '  const runUserscript = () => (function (unsafeWindow, GM_getValue, GM_setValue, GM_notification, GM_registerMenuCommand, GM_xmlhttpRequest) {\n' +
    userscript +
    '\n  })(window, GM_getValue, GM_setValue, GM_notification, GM_registerMenuCommand, GM_xmlhttpRequest);\n' +
    '\n' +
    '  if (document.documentElement) runUserscript();\n' +
    '  else {\n' +
    '    const wait = new MutationObserver(() => {\n' +
    '      if (!document.documentElement) return;\n' +
    '      wait.disconnect();\n' +
    '      runUserscript();\n' +
    '    });\n' +
    '    wait.observe(document, { childList: true });\n' +
    '  }\n' +
    '})();\n'
  );
}

async function launch() {
  fs.mkdirSync(PROFILE, { recursive: true });
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { fs.rmSync(path.join(PROFILE, f), { force: true }); } catch (e) {}
  }

  context = await chromium.launchPersistentContext(PROFILE, {
    headless: true,
    executablePath: process.env.CHROME_PATH || undefined,
    userAgent: UA,
    locale: 'en-US',
    viewport: { width: 1280, height: 900 },
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  await context.exposeFunction('__sgNotify', onNotify);
  await context.exposeFunction('__sgHud', onHud);
  await context.addInitScript({ content: buildInitScript() });

  page = context.pages()[0] || (await context.newPage());
  page.on('crash', () => {
    log('page crashed — restarting browser');
    restart();
  });
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  page.on('console', (msg) => {
    const t = msg.text();
    if (t.startsWith('[sg]')) log(t);
  });

  startedAt = Date.now();
  lastHud = '';
  log(`opening ${START}`);
  await page.goto(START, { waitUntil: 'domcontentloaded', timeout: 60000 });
}

async function restart() {
  if (restarting) return;
  restarting = true;
  try {
    if (context) await context.close().catch(() => {});
    context = null;
    page = null;
    stats.restarts += 1;
    await launch();
  } catch (e) {
    log('restart failed:', e.message);
    process.exit(1);
  } finally {
    restarting = false;
  }
}

function busy() {
  return /AUTO LOGIN|RENEWING/.test(lastHud);
}

async function watchdog() {
  if (restarting) return;
  try {
    if (!page || page.isClosed()) return restart();

    if (RESTART_HOURS > 0 && Date.now() - startedAt > RESTART_HOURS * 3600e3 && !busy()) {
      log('scheduled browser refresh');
      return restart();
    }

    const url = new URL(page.url());
    const onSite = url.hostname === HOST;
    const onLogin = url.pathname.startsWith('/login');
    const onCampaigns = url.pathname.startsWith('/campaigns');
    if ((!onSite || (!onLogin && !onCampaigns)) && !busy()) {
      log(`on ${url.pathname}, going back to /campaigns`);
      await page.goto(START, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }
  } catch (e) {
    log('watchdog:', e.message);
  }
}

async function main() {
  if (!USER || !PASS) {
    log('Set SG_USERNAME and SG_PASSWORD in Railway Variables first.');
    process.exit(1);
  }
  await launch();
  setInterval(watchdog, 30000);
  log('bot started');
  if (TG_VERBOSE) telegram('SubsGigs bot started on Railway. Send /status any time for a report.');
  if (STATUS_EVERY_MIN > 0) {
    setTimeout(() => sendStatus('first check'), 2 * 60 * 1000);
    setInterval(() => sendStatus('scheduled check'), STATUS_EVERY_MIN * 60 * 1000);
  }
  listenForCommands();
}

if (require.main === module) for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    log(`${sig} — shutting down`);
    if (context) await context.close().catch(() => {});
    process.exit(0);
  });
}
process.on('unhandledRejection', (e) => log('unhandled:', e && e.message));

if (require.main === module) {
  main().catch((e) => {
    log('fatal:', e.message);
    process.exit(1);
  });
}
module.exports = { buildInitScript, onNotify, onHud };
