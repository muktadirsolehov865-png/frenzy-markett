'use strict';
/* FRENZY-MARKET server: the site, the admin panel, the API and the Telegram bot.
   Needs Node.js 24 (Argon2id is built in) and PostgreSQL. No packages.
   Settings (Railway → Variables):
     DATABASE_URL   PostgreSQL connection (Railway: ${{Postgres.DATABASE_URL}})
     BOT_TOKEN      token from @BotFather
     ADMIN_ID       the owner's Telegram ID (send /id to the bot): may do everything in the panel and add admins; the backups go there;
                    nobody can take the owner's rights away (an admin with all rights can do everything else)
     ADMIN_DC       Telegram ID of the admin of Balance 1
     ADMIN_ALIF     Telegram ID of the admin of Balance 2
     optional:
     BACKUP_CHAT_ID a private Telegram channel (the bot is its admin) for the daily copy and for copies of pictures
     GROQ_API_KEY   turns on the AI helper in the chats (Groq); or ANTHROPIC_API_KEY for Claude.
                    AI_MODEL another model, AI_USER_LIMIT answers per person per hour (20), AI_DAILY_LIMIT per day (500)
     PORT, RAILWAY_PUBLIC_DOMAIN are set by Railway; SITE_URL only if the site has its own domain */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const db = require('./db.js');
const auth = require('./auth.js');
const tgm = require('./telegram.js');
const backup = require('./backup.js');
const i18n = require('./i18n.js');

const PORT = +process.env.PORT || 8080;
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const MIN = 6e4;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

/* ---------- pages ---------- */
const PAGES = {};
const securityHeaders = scriptHashes => ({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=15552000',
  'Content-Security-Policy': ["default-src 'self'", "script-src 'self' " + scriptHashes.map(h => "'sha256-" + h + "'").join(' '),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "img-src 'self' data: blob:", "font-src 'self' data: https://fonts.gstatic.com", "connect-src 'self'", "media-src 'self' data: blob:",
    "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'"].join('; ')
});
const API_HEAD = {'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store'};

/* the texts of all languages go into the page as data (not code), so switching language needs no reload */
const loadPage = (name, file, sections) => {
  let html = fs.readFileSync(path.join(__dirname, file), 'utf8');
  const texts = JSON.stringify(i18n.section(...sections)).replace(/</g, '\\u003c');
  html = html.replace('<script id="i18n" type="application/json"></script>', '<script id="i18n" type="application/json">' + texts + '</script>');
  const hashes = [];
  html.replace(/<script>([\s\S]*?)<\/script>/g, (m, code) => { hashes.push(crypto.createHash('sha256').update(code, 'utf8').digest('base64')); return m; });
  const body = Buffer.from(html, 'utf8');
  PAGES[name] = {body, gz: zlib.gzipSync(body, {level: 9}), tag: '"' + sha(body).slice(0, 20) + '"', head: securityHeaders(hashes)};
};
const sendPage = (req, res, name) => {
  const p = PAGES[name];
  const h = {...p.head, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: p.tag, Vary: 'Accept-Encoding'};
  if (req.headers['if-none-match'] === p.tag) { res.writeHead(304, h); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || ''), data = gz ? p.gz : p.body;
  res.writeHead(200, {...h, 'Content-Length': data.length, ...(gz ? {'Content-Encoding': 'gzip'} : {})});
  res.end(req.method === 'HEAD' ? undefined : data);
};

/* ---------- API plumbing ---------- */
const json = (res, code, obj) => {
  const b = JSON.stringify(obj);
  res.writeHead(code, {...API_HEAD, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b)});
  res.end(b);
};
const readBody = (req, limit = 16384) => new Promise((ok, bad) => {
  const parts = []; let size = 0;
  req.on('data', c => { size += c.length; if (size > limit) { bad(Object.assign(new Error('too big'), {status: 413})); req.destroy(); } else parts.push(c); });
  req.on('end', () => ok(Buffer.concat(parts)));
  req.on('error', bad);
});
const readJson = async req => {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw Object.assign(new Error('json only'), {status: 415});
  const raw = await readBody(req);
  try { const v = raw.length ? JSON.parse(raw.toString('utf8')) : {}; return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
  catch (e) { throw Object.assign(e, {status: 400}); }
};
/* the last address is the one Railway's proxy saw, so a made-up header cannot dodge the limits */
const ipOf = req => String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress || '';

/* routes: 'METHOD /path' -> async (ctx) => [status, body]; ctx = {req, res, url, ip, body, user, admin} */
const userRoutes = new Map(), adminRoutes = new Map();
const route = (map, key, opts, fn) => map.set(key, {fn, ...opts});
const userRoute = (key, opts, fn) => route(userRoutes, key, opts, fn);
const adminRoute = (key, opts, fn) => route(adminRoutes, key, opts, fn);

const handleApi = async (req, res, url) => {
  const isAdmin = url.pathname.startsWith('/api/admin/');
  const r = (isAdmin ? adminRoutes : userRoutes).get(req.method + ' ' + url.pathname);
  if (!r) return json(res, 404, {error: 'not_found'});
  const ctx = {req, res, url, ip: ipOf(req)};
  if (req.method === 'POST' && !r.raw) ctx.body = await readJson(req);
  if (isAdmin && !r.open) {
    ctx.admin = await auth.sessionUser(req, 'admin');
    if (!ctx.admin) return json(res, 401, {error: 'signed_out'});
    ctx.roles = await auth.rolesOf(ctx.admin);
    if (r.role && !ctx.roles.includes(r.role) && !(r.role === 'any')) return json(res, 403, {error: 'forbidden'});
  } else if (r.auth) {
    ctx.user = await auth.sessionUser(req, 'user');
    if (!ctx.user) return json(res, 401, {error: 'signed_out'});
  }
  const out = await r.fn(ctx);
  if (out === undefined || res.headersSent) return;
  return json(res, out[0], out[1]);
};

/* ---------- user API: accounts ---------- */
userRoute('GET /api/config', {}, async () => [200, {telegram: !!tgm.state.name, bot: tgm.state.name || null}]);
userRoute('POST /api/login', {}, async c => { const r = await auth.login(c.body, c.ip); return [r.status, r.body]; });
userRoute('POST /api/auth/start', {}, async c => {
  if (!tgm.state.name) return [503, {error: 'no_bot'}];
  if (auth.tooMany('start ' + c.ip, 60)) return [429, {error: 'too_many'}];
  const r = await auth.startAuth(c.body, await auth.sessionUser(c.req, 'user'));
  return [r.status, r.body];
});
userRoute('GET /api/auth/status', {}, async c => { const r = await auth.authStatus(c.url.searchParams.get('code') || '', c.url.searchParams.get('secret') || ''); return [r.status, r.body]; });
userRoute('POST /api/auth/link', {}, async c => {
  if (auth.tooMany('link ' + c.ip, 20)) return [429, {error: 'too_many'}];
  const r = await auth.useLink(String(c.body.token || ''));
  return r ? [200, r] : [410, {error: 'expired'}];
});
userRoute('GET /api/me', {auth: true}, async c => [200, {user: {...auth.pub(c.user), admin: (await auth.rolesOf(c.user)).length > 0}}]);
userRoute('POST /api/me/lang', {auth: true}, async c => {
  if (!i18n.LANGS.includes(c.body.lang)) return [400, {error: 'bad_lang'}];
  await auth.setLang(c.user.id, c.body.lang);
  return [200, {lang: c.body.lang}];
});
userRoute('POST /api/logout', {}, async c => { await auth.closeSession(c.req); return [200, {done: true}]; });

/* the person's Telegram photo for their own cabinet: fetched through the bot, kept in memory for 6 hours */
const avatars = new Map();
const avatarOf = async u => {
  const c = avatars.get(u.id);
  if (c && Date.now() - c.at < c.ttl) return c.buf;
  let buf = null, ttl = 360 * MIN;
  try {
    const r = await tgm.call('getUserProfilePhotos', {user_id: Number(u.tg_id), limit: 1});
    const sizes = r && r.photos && r.photos[0];
    if (sizes && sizes.length) {
      const pick = sizes.find(z => z.width >= 150) || sizes[sizes.length - 1];
      buf = await tgm.download(pick.file_id, 2e6);
    }
  } catch (e) {
    if (c && c.buf) return c.buf;
    ttl = 10 * MIN;
  }
  if (avatars.size > 2000) avatars.clear();
  avatars.set(u.id, {at: Date.now(), ttl, buf});
  return buf;
};
userRoute('GET /api/avatar', {auth: true}, async c => {
  const buf = tgm.enabled ? await avatarOf(c.user) : null;
  /* no picture is not an error: an empty answer, so the page simply keeps the letter */
  if (!buf) { c.res.writeHead(204, {...API_HEAD, 'Cache-Control': 'private, max-age=600'}); c.res.end(); return; }
  c.res.writeHead(200, {...API_HEAD, 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=3600'});
  c.res.end(buf);
});

/* ---------- admin API: sign-in ---------- */
adminRoute('POST /api/admin/login', {open: true}, async c => { const r = await auth.adminLogin(c.body, c.ip); return [r.status, r.body]; });
adminRoute('POST /api/admin/verify', {open: true}, async c => { const r = await auth.adminVerify(c.body, c.ip); return [r.status, r.body]; });
adminRoute('GET /api/admin/me', {role: 'any'}, async c => [200, {admin: {id: c.admin.id, name: c.admin.name, roles: c.roles, lang: c.admin.lang}}]);
adminRoute('POST /api/admin/logout', {role: 'any'}, async c => { await auth.closeSession(c.req); auth.audit(c.admin.id, 'admin.logout', c.ip, {}); return [200, {done: true}]; });
/* a copy of the whole database to Telegram right now, e.g. before a big change */
adminRoute('POST /api/admin/backup', {role: 'any'}, async c => {
  if (auth.tooMany('backup', 6, 60 * 6e4)) return [429, {error: 'too_many'}];
  const r = await backup.sendBackup('manual');
  if (r.skipped) return [503, {error: 'no_backup_chat'}];
  auth.audit(c.admin.id, 'backup.manual', c.ip, {bytes: r.bytes});
  return [200, {done: true, bytes: r.bytes}];
});
/* ---------- admins: the owner (ADMIN_ID) and admins with all rights add and remove admins from the panel;
   nobody can remove the owner ---------- */
const PANEL_ROLES = ['full', 'dc', 'alif', 'market'];
const SITE = () => (process.env.SITE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/+$/, '');
const logAction = (x, c, action, id, details) => x.query('INSERT INTO admin_actions (admin_id, roles, action, target_type, target_id, details) VALUES ($1, $2, $3, $4, $5, $6)',
  [c.admin.id, c.roles.join(','), action, 'user', id, details]);
adminRoute('GET /api/admin/admins', {role: 'manage'}, async c => {
  const by = new Map();
  const entry = (u, tg) => {
    const k = u ? u.id : 'tg:' + tg;
    if (!by.has(k)) by.set(k, {id: u ? u.id : null, name: u ? u.name : null, tg_id: u ? String(u.tg_id) : tg, tg_username: u ? u.tg_username : null,
      owner: u ? auth.isOwner(u) : String(process.env.ADMIN_ID || '').trim() === tg, roles: []});
    return by.get(k);
  };
  for (const [role, env] of [['owner', 'ADMIN_ID'], ['dc', 'ADMIN_DC'], ['alif', 'ADMIN_ALIF']]) {
    const tg = String(process.env[env] || '').trim();
    if (tg) entry(/^-?\d{1,20}$/.test(tg) ? await auth.userByTg(tg) : null, tg).roles.push({role, from: 'settings'});
  }
  const rows = (await db.get().query(`SELECT a.user_id, a.role, a.added_at, u.name, u.tg_id, u.tg_username, b.name AS by_name
    FROM admin_roles a JOIN users u ON u.id = a.user_id LEFT JOIN users b ON b.id = a.added_by ORDER BY a.added_at`)).rows;
  for (const r of rows) entry({id: r.user_id, name: r.name, tg_id: r.tg_id, tg_username: r.tg_username}).roles.push({role: r.role, from: 'panel', by: r.by_name, at: r.added_at});
  return [200, {items: [...by.values()]}];
});
adminRoute('POST /api/admin/admins/add', {role: 'manage'}, async c => {
  let roles = [...new Set((Array.isArray(c.body.roles) ? c.body.roles : []).filter(r => PANEL_ROLES.includes(r)))];
  if (!roles.length) return [400, {error: 'no_roles'}];
  if (roles.includes('full')) roles = ['full'];   /* all rights already hold the rest */
  const who = String(c.body.who || '').trim().slice(0, 80);
  const u = /^U-\d{4,}$/i.test(who) ? await auth.userById(who.toUpperCase()) : await auth.findLogin(who);
  if (!u) return [404, {error: 'no_user'}];
  if (u.blocked) return [400, {error: 'blocked'}];
  if (auth.isOwner(u)) return [400, {error: 'is_owner'}];   /* the owner has every right already */
  await db.get().tx(async x => {
    if (roles[0] === 'full') await x.query("DELETE FROM admin_roles WHERE user_id = $1 AND role <> 'full'", [u.id]);
    for (const r of roles) await x.query('INSERT INTO admin_roles (user_id, role, added_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [u.id, r, c.admin.id]);
    await x.query('UPDATE listings SET hide_seller = true WHERE seller_id = $1 AND NOT hide_seller', [u.id]);   /* an admin sells with his name hidden */
    await logAction(x, c, 'admin.add', u.id, {roles});
  });
  auth.audit(c.admin.id, 'admin.add', c.ip, {user: u.id, roles});
  const L = u.lang, site = SITE();
  tgm.say(u.tg_id, i18n.t(L, 'notify.adminAdded', {roles: roles.map(r => i18n.t(L, 'admin.role_' + r)).join(', ')}),
    site ? {inline_keyboard: [[{text: i18n.t(L, 'notify.openPanel'), url: site + '/admin'}]]} : null).catch(() => {});
  return [200, {done: true, user: {id: u.id, name: u.name}}];
});
adminRoute('POST /api/admin/admins/remove', {role: 'manage'}, async c => {
  const uid = String(c.body.user_id || '').slice(0, 20), role = c.body.role ? String(c.body.role) : null;
  if (!c.roles.includes('owner') && auth.isOwner(await auth.userById(uid))) {   /* nobody but the owner himself touches the owner */
    auth.audit(c.admin.id, 'admin.remove_owner_refused', c.ip, {user: uid});
    return [403, {error: 'cannot_remove_owner'}];
  }
  if (role && !PANEL_ROLES.includes(role)) return [400, {error: 'from_settings'}];
  const gone = await db.get().tx(async x => {
    const rows = await x.many('DELETE FROM admin_roles WHERE user_id = $1 AND ($2::text IS NULL OR role = $2) RETURNING role', [uid, role]);
    if (rows.length) await logAction(x, c, 'admin.remove', uid, {roles: rows.map(r => r.role)});
    return rows.map(r => r.role);
  });
  if (!gone.length) return [400, {error: 'from_settings'}];   /* roles from the Railway settings are changed there */
  auth.audit(c.admin.id, 'admin.remove', c.ip, {user: uid, roles: gone});
  return [200, {done: true, removed: gone}];
});
adminRoute('GET /api/admin/audit', {role: 'any'}, async c => {
  const before = +c.url.searchParams.get('before') || null;
  const rows = (await db.get().query('SELECT id, actor, event, ip, details, created_at FROM audit_logs WHERE ($1::bigint IS NULL OR id < $1) ORDER BY id DESC LIMIT 100', [before])).rows;
  /* an admin who sells with his name hidden stays hidden here too: his own steps on his listings and deals show no one */
  const hc = await auth.hideCtx(c.admin);
  if (!hc.sees) {
    const keyOf = r => { const d = r.details || {}; return /^listing\./.test(r.event) ? d.id : /^(purchase|dispute)\./.test(r.event) ? d.purchase || d.id : null; };
    const keys = [...new Set(rows.map(keyOf).filter(Boolean).map(String))];
    const sellerOf = new Map();
    if (keys.length) {
      for (const x of (await db.get().query(`SELECT id, seller_id, hide_seller FROM listings WHERE id = ANY(string_to_array($1, ','))
        UNION ALL SELECT p.id, p.seller_id, l.hide_seller FROM purchases p JOIN listings l ON l.id = p.listing_id WHERE p.id = ANY(string_to_array($1, ','))`, [keys.join(',')])).rows) sellerOf.set(x.id, x);
    }
    for (const r of rows) {
      const x = sellerOf.get(String(keyOf(r) || ''));
      if (x && r.actor && r.actor === x.seller_id && auth.hidesSeller(hc, x.seller_id, x.hide_seller, c.admin.id)) Object.assign(r, {actor: null, ip: null});
    }
  }
  return [200, {items: rows}];
});

/* ---------- the web server ---------- */
let ready = false;
const MAINTENANCE = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FRENZY-MARKET</title>' +
  '<body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#020602;color:#e8ffe0;font:18px/1.5 system-ui,sans-serif;text-align:center">' +
  '<div><b style="color:#49fd04;font-size:26px">FRENZY-MARKET</b><p>Сайт навсозӣ мешавад. Лутфан баъдтар ворид шавед.</p><p>Сайт обновляется. Зайдите, пожалуйста, чуть позже.</p><p>The site is being updated. Please come back a little later.</p></div>';

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); return res.end(); }
  try {
    if (url.pathname === '/healthz') { res.writeHead(ready ? 200 : 503, {'Content-Type': 'text/plain'}); return res.end(ready ? 'ok' : 'starting'); }
    if (!ready) {
      if (url.pathname.startsWith('/api/')) return json(res, 503, {error: 'maintenance'});
      res.writeHead(503, {...API_HEAD, 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '60'}); return res.end(MAINTENANCE);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) return sendPage(req, res, 'site');
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/admin' || url.pathname === '/admin/')) return sendPage(req, res, 'admin');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    res.writeHead(404, {...API_HEAD, 'Content-Type': 'text/plain; charset=utf-8'}); res.end('Not found');
  } catch (e) {
    if (!e.status) console.error(req.method + ' ' + url.pathname, e);
    if (!res.headersSent) json(res, e.status || 500, {error: e.status === 413 ? 'too_big' : e.status ? 'bad_request' : 'server'});
  }
});

/* ---------- the bot: sign-in messages go to auth, the rest get a short answer ---------- */
const onUpdate = async upd => {
  const m = upd.message;
  if (m && m.from && !m.from.is_bot && m.chat && m.chat.type === 'private') {
    if (await auth.onMessage(m)) return;
    for (const h of botHandlers) if (await h(m)) return;
    const L = m.from.language_code === 'en' ? 'en' : m.from.language_code === 'tg' ? 'tg' : 'ru';
    const site = (process.env.SITE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/+$/, '');
    return tgm.say(m.chat.id, i18n.t(L, 'bot.other'), site ? {inline_keyboard: [[{text: i18n.t(L, 'bot.openBtn'), url: site}]]} : null);
  }
  if (upd.callback_query) for (const h of callbackHandlers) if (await h(upd.callback_query)) return;
};
const botHandlers = [], callbackHandlers = [];

const modules = [];   /* later stages plug in here: require('./money.js')({userRoute, adminRoute, botHandlers, ...}) */
const plug = () => {
  const api = {userRoute, adminRoute, botHandlers, callbackHandlers, readBody, json, API_HEAD};
  for (const file of ['money.js', 'market.js', 'admin.js']) {
    const p = path.join(__dirname, file);
    if (fs.existsSync(p)) modules.push(require(p)(api));
  }
};

const start = async () => {
  server.listen(PORT, '0.0.0.0', () => console.log('FRENZY-MARKET is listening on port ' + PORT));
  if (!DATABASE_URL) { console.error('DATABASE_URL is not set: add PostgreSQL in Railway and the variable DATABASE_URL = ${{Postgres.DATABASE_URL}}. The site shows a maintenance page until then.'); return; }
  const missing = i18n.missing();
  if (missing.length) console.warn('Texts missing in the language files: ' + missing.slice(0, 20).join(', ') + (missing.length > 20 ? ' …' : ''));
  db.open(DATABASE_URL);
  for (let i = 1; ; i++) {
    try { const v = await db.migrate(); if (v.length) console.log('Database updated to version ' + v[v.length - 1]); break; }
    catch (e) { console.error('Database is not ready (' + e.message + '), try ' + i); if (i >= 30) throw e; await new Promise(r => setTimeout(r, 3000)); }
  }
  await auth.initPasswords();
  plug();
  await backup.startup();
  loadPage('site', 'index.html', ['site', 'notify']);
  loadPage('admin', 'admin.html', ['admin', 'site']);
  ready = true;
  console.log('FRENZY-MARKET is ready' + (process.env.SITE_URL ? ' at ' + process.env.SITE_URL : ''));
  setInterval(auth.sweep, 10 * MIN).unref();
  setInterval(backup.dailyBackup, 60 * MIN).unref();
  setTimeout(backup.dailyBackup, 2 * MIN).unref();
  for (const m of modules) if (m && m.start) m.start();
  tgm.run(onUpdate);
};
start().catch(e => { console.error('Start failed:', e); process.exit(1); });

process.on('SIGTERM', async () => {
  server.close();
  try { await db.get().end(); } catch (e) { /* not open */ }
  process.exit(0);
});

module.exports = {server};
