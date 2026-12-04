'use strict';
/* FRENZY-MARKET server
   - serves the site (index.html next to this file)
   - accounts are made only through the Telegram bot: the person types a password on the site, opens
     t.me/<bot>?start=<code>, taps Start and shares their phone number. The account name is their Telegram name.
   - after that they log in on the site with their Telegram phone number or @username and that password
   - keeps accounts in one JSON file; on Railway put it on a Volume so it survives redeploys
   - without a Railway volume, the database is also kept as a pinned file in the admin's chat with the bot,
     and read back from there after every redeploy
   Needs only Node.js 20 or newer, no packages. Settings come from environment variables:
     BOT_TOKEN  the token from @BotFather (Telegram sign-up stays off without it)
     ADMIN_ID   the admin's Telegram ID (send /id to the bot); the database backup goes to this chat
     PORT       set by Railway
     SITE_URL   optional: on Railway the public domain is picked up by itself */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const {promisify} = require('util');
const scrypt = promisify(crypto.scrypt);

const PORT = +process.env.PORT || 8080;
const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const TG_API = (process.env.TG_API || 'https://api.telegram.org').replace(/\/+$/, '');
const ADMIN_ID = (process.env.ADMIN_ID || '').trim();
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const SITE_URL = (process.env.SITE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/+$/, '');
const INDEX = path.join(__dirname, 'index.html');
const MIN = 6e4, DAY = 864e5;
const CODE_TTL = 10 * MIN, SESSION_TTL = 90 * DAY;
const LANGS = ['ru', 'tg', 'en'];
const now = () => Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const rnd = n => crypto.randomBytes(n).toString('base64url');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/* phone numbers are kept as digits with the country code: 992901234567 */
const normPhone = s => {
  let d = String(s || '').replace(/\D/g, '').replace(/^00/, '');
  if (d.length === 9) d = '992' + d;                                       /* 90 123 4567: a Tajik number without the code */
  else if (d.length === 10 && d[0] === '8') d = '992' + d.slice(1);         /* 8 90 123 4567 */
  else if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);           /* 8 9xx xxx xx xx: a Russian number */
  return d.length >= 10 && d.length <= 15 ? d : '';
};
const showPhone = d => d.length === 12 && d.startsWith('992') ? '+992 ' + d.slice(3, 5) + ' ' + d.slice(5, 8) + ' ' + d.slice(8) : '+' + d;
const normUser = s => String(s || '').trim().replace(/^(https?:\/\/)?t\.me\//i, '').replace(/^@/, '').toLowerCase();

/* ---------- storage: one JSON file, written whole and atomically on every change ---------- */
const DB_FILE = path.join(DATA_DIR, 'db.json');
let db = {nextUser: 100, users: {}, sessions: {}};
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); }
catch (e) { if (e.code !== 'ENOENT') { console.error('Cannot read ' + DB_FILE + ': ' + e.message); process.exit(1); } }
const hadFile = fs.existsSync(DB_FILE);
const byTg = new Map(), byPhone = new Map(), byUser = new Map();
const reindex = () => {
  byTg.clear(); byPhone.clear(); byUser.clear();
  for (const u of Object.values(db.users)) {
    if (u.tg) byTg.set(String(u.tg.id), u.id);
    if (u.phone) byPhone.set(u.phone, u.id);
    if (u.tg && u.tg.username) byUser.set(u.tg.username.toLowerCase(), u.id);
  }
};
reindex();
const writeLocal = () => {
  fs.mkdirSync(DATA_DIR, {recursive: true});
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
};
const save = () => { writeLocal(); scheduleBackup(); };

/* ---------- accounts and sessions ---------- */
const pub = u => ({id: u.id, name: u.name, tg: u.tg && u.tg.username ? '@' + u.tg.username : null, phone: u.phone ? showPhone(u.phone) : null});
const tgName = f => ([f.first_name, f.last_name].filter(Boolean).join(' ').trim() || (f.username ? '@' + f.username : '') || 'user' + f.id).slice(0, 40);
/* keep the name and @username in step with Telegram; a @username moves with whoever owns it now */
const syncTg = (u, f) => {
  const old = u.tg && u.tg.username ? u.tg.username.toLowerCase() : null, now_ = f.username ? f.username.toLowerCase() : null;
  if (old && old !== now_ && byUser.get(old) === u.id) byUser.delete(old);
  if (now_) {
    const other = byUser.get(now_);
    if (other && other !== u.id && db.users[other] && db.users[other].tg) db.users[other].tg.username = null;
    byUser.set(now_, u.id);
  }
  u.name = tgName(f);
  u.tg = {id: f.id, username: f.username || null, first: f.first_name || '', last: f.last_name || null};
};
const setPhone = (u, phone) => {
  if (u.phone && byPhone.get(u.phone) === u.id) byPhone.delete(u.phone);
  const other = byPhone.get(phone);
  if (other && other !== u.id && db.users[other]) db.users[other].phone = null;   /* the number now belongs to this Telegram */
  u.phone = phone; byPhone.set(phone, u.id);
};
const hashPass = async p => { const salt = crypto.randomBytes(16); return 'scrypt$' + salt.toString('hex') + '$' + (await scrypt(p, salt, 32)).toString('hex'); };
const DUMMY = 'scrypt$' + '0'.repeat(32) + '$' + '0'.repeat(64);
const checkPass = async (p, stored) => {
  const [, salt, hash] = (stored || DUMMY).split('$');
  const got = await scrypt(p, Buffer.from(salt, 'hex'), 32);   /* same work for unknown logins, so timing tells nothing */
  return crypto.timingSafeEqual(got, Buffer.from(hash, 'hex')) && !!stored;
};
const openSession = uid => { const token = rnd(32); db.sessions[sha(token)] = {uid, at: now()}; return token; };
const tokenOf = req => { const m = /^Bearer ([\w-]{20,100})$/.exec(req.headers.authorization || ''); return m ? m[1] : null; };
const userOf = req => {
  const t = tokenOf(req), s = t && db.sessions[sha(t)];
  if (!s || now() - s.at > SESSION_TTL || !db.users[s.uid]) return null;
  if (now() - s.at > DAY) { s.at = now(); save(); }   /* people who keep coming back stay signed in */
  return db.users[s.uid];
};
const findLogin = s => {
  const raw = String(s || '').trim();
  if (/^[+\d\s().-]+$/.test(raw)) { const ph = normPhone(raw); return ph ? byPhone.get(ph) : null; }
  const un = normUser(raw);
  return /^[a-z][a-z0-9_]{3,31}$/.test(un) ? byUser.get(un) : null;
};
const pending = new Map();   /* code -> one sign-up or confirmation waiting in the bot (memory only, 10 minutes) */
const shorts = new Map();    /* K7Q29XMP -> code: for when the Telegram link does not open, the code is sent to the bot by hand */
const SHORT_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const shortCode = () => { let c = ''; for (const x of crypto.randomBytes(8)) c += SHORT_ABC[x % 32]; return c; };
const askingPhone = new Map(); /* Telegram id -> code that waits for "Share phone number" */
const links = new Map();     /* one-time sign-in link sent in the bot's reply */
const hits = new Map();      /* per-address and per-account limits against password guessing */
const tooMany = (key, max, windowMs = 10 * MIN, count = true) => {
  const list = (hits.get(key) || []).filter(t => now() - t < windowMs);
  if (count) list.push(now());
  hits.set(key, list);
  return list.length > max;
};
const sweep = () => {
  let dropped = 0;
  for (const [k, s] of Object.entries(db.sessions)) if (now() - s.at > SESSION_TTL) { delete db.sessions[k]; dropped++; }
  if (dropped) save();
  for (const [k, p] of pending) if (now() - p.at > CODE_TTL + 5 * MIN) pending.delete(k);
  for (const [k, c] of askingPhone) if (!pending.has(c)) askingPhone.delete(k);
  for (const [k, c] of shorts) if (!pending.has(c)) shorts.delete(k);
  for (const [k, l] of links) if (now() - l.at > CODE_TTL) links.delete(k);
  for (const [k, list] of hits) if (!list.some(t => now() - t < 60 * MIN)) hits.delete(k);
};

/* ---------- Telegram bot (long polling: no webhook to set up) ---------- */
let botName = '';
const tg = async (method, params) => {
  const r = await fetch(TG_API + '/bot' + BOT_TOKEN + '/' + method, {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(params || {}), signal: AbortSignal.timeout(75e3)});
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw Object.assign(new Error(method + ': ' + (j.description || 'HTTP ' + r.status)), {code: j.error_code || r.status});
  return j.result;
};
const BACK = {ru: 'Вернитесь в браузер — вход выполнится сам. Или нажмите кнопку ниже.', tg: 'Ба браузер баргардед — воридшавӣ худкор мешавад. Ё тугмаи поёнро пахш кунед.',
  en: 'Go back to your browser and you will be signed in automatically, or tap the button below.'};
const howIn = {ru: (ph, un) => 'Вход на сайт: ' + [ph, un].filter(Boolean).join(' или ') + ' и ваш пароль.',
  tg: (ph, un) => 'Воридшавӣ ба сайт: ' + [ph, un].filter(Boolean).join(' ё ') + ' ва рамзи шумо.',
  en: (ph, un) => 'Log in on the site with ' + [ph, un].filter(Boolean).join(' or ') + ' and your password.'};
const BOT = {
  ru: {
    welcome: '👋 Добро пожаловать в FRENZY-MARKET — магазин аккаунтов Free Fire.\nЧтобы зарегистрироваться, откройте сайт, придумайте пароль и нажмите «Регистрация».',
    other: 'Это бот FRENZY-MARKET. Чтобы зарегистрироваться, откройте сайт, придумайте пароль и нажмите «Регистрация».',
    open: '🛒 Открыть FRENZY-MARKET', back: '↩️ Войти на сайт', phoneBtn: '📱 Отправить номер',
    askPhone: '📱 Последний шаг: нажмите кнопку «Отправить номер» внизу. По этому номеру (или по @username) и паролю вы будете входить на сайт.',
    notYours: 'Отправьте, пожалуйста, свой номер кнопкой «📱 Отправить номер» внизу.',
    phoneOk: '👍 Номер получен.',
    new: (id, n) => '✅ Готово! Аккаунт создан.\nИмя: ' + n + '\nВаш ID: ' + id,
    login: (id, n) => '✅ Вы вошли в FRENZY-MARKET.\nИмя: ' + n + '\nВаш ID: ' + id,
    reset: (id, n) => '🔑 Новый пароль сохранён, вы вошли в FRENZY-MARKET.\nИмя: ' + n + '\nВаш ID: ' + id,
    noAccount: '⚠️ У этого Telegram ещё нет аккаунта. Вернитесь на сайт, придумайте пароль и нажмите «Регистрация».',
    wrongPass: '⚠️ Неверный пароль. Вернитесь на сайт и попробуйте ещё раз.\nЗабыли пароль? Нажмите на сайте «Забыли пароль?».',
    exists: '⚠️ У этого Telegram уже есть аккаунт. Вернитесь на сайт и нажмите «Войти».\nЗабыли пароль? Нажмите «Забыли пароль?».',
    otherTg: '⚠️ Этот Telegram не привязан к вашему аккаунту на сайте. Подтвердите с того Telegram, через который вы регистрировались.',
    expired: '⌛ Эта ссылка устарела. Вернитесь на сайт и нажмите кнопку ещё раз.'},
  tg: {
    welcome: '👋 Хуш омадед ба FRENZY-MARKET — мағозаи аккаунтҳои Free Fire.\nБарои сабти ном сайтро кушоед, рамз гузоред ва «Бақайдгирӣ»-ро пахш кунед.',
    other: 'Ин боти FRENZY-MARKET аст. Барои сабти ном сайтро кушоед, рамз гузоред ва «Бақайдгирӣ»-ро пахш кунед.',
    open: '🛒 FRENZY-MARKET-ро кушодан', back: '↩️ Ба сайт ворид шудан', phoneBtn: '📱 Фиристодани рақам',
    askPhone: '📱 Қадами охирин: тугмаи «Фиристодани рақам»-ро дар поён пахш кунед. Бо ҳамин рақам (ё @username) ва рамз шумо ба сайт ворид мешавед.',
    notYours: 'Лутфан рақами худро бо тугмаи «📱 Фиристодани рақам» дар поён фиристед.',
    phoneOk: '👍 Рақам қабул шуд.',
    new: (id, n) => '✅ Тайёр! Аккаунт сохта шуд.\nНом: ' + n + '\nID-и шумо: ' + id,
    login: (id, n) => '✅ Шумо ба FRENZY-MARKET ворид шудед.\nНом: ' + n + '\nID-и шумо: ' + id,
    reset: (id, n) => '🔑 Рамзи нав сабт шуд, шумо ба FRENZY-MARKET ворид шудед.\nНом: ' + n + '\nID-и шумо: ' + id,
    noAccount: '⚠️ Ин Telegram ҳоло аккаунт надорад. Ба сайт баргардед, рамз гузоред ва «Бақайдгирӣ»-ро пахш кунед.',
    wrongPass: '⚠️ Рамз нодуруст аст. Ба сайт баргардед ва боз кӯшиш кунед.\nРамзро фаромӯш кардед? Дар сайт «Рамзро фаромӯш кардед?»-ро пахш кунед.',
    exists: '⚠️ Ин Telegram аллакай аккаунт дорад. Ба сайт баргардед ва «Ворид шудан»-ро пахш кунед.\nРамзро фаромӯш кардед? «Рамзро фаромӯш кардед?»-ро пахш кунед.',
    otherTg: '⚠️ Ин Telegram ба аккаунти шумо дар сайт пайваст нест. Аз ҳамон Telegram тасдиқ кунед, ки бо он сабт шуда будед.',
    expired: '⌛ Мӯҳлати ин пайванд гузаштааст. Ба сайт баргардед ва тугмаро боз пахш кунед.'},
  en: {
    welcome: '👋 Welcome to FRENZY-MARKET, the Free Fire account store.\nTo sign up, open the site, choose a password and tap “Sign up”.',
    other: 'This is the FRENZY-MARKET bot. To sign up, open the site, choose a password and tap “Sign up”.',
    open: '🛒 Open FRENZY-MARKET', back: '↩️ Sign in on the site', phoneBtn: '📱 Share phone number',
    askPhone: '📱 Last step: tap “Share phone number” below. You will log in to the site with this number (or your @username) and your password.',
    notYours: 'Please share your own number with the “📱 Share phone number” button below.',
    phoneOk: '👍 Number received.',
    new: (id, n) => '✅ Done! Your account is created.\nName: ' + n + '\nYour ID: ' + id,
    login: (id, n) => '✅ You are signed in to FRENZY-MARKET.\nName: ' + n + '\nYour ID: ' + id,
    reset: (id, n) => '🔑 Your new password is saved and you are signed in to FRENZY-MARKET.\nName: ' + n + '\nYour ID: ' + id,
    noAccount: '⚠️ This Telegram has no account yet. Go back to the site, choose a password and tap “Sign up”.',
    wrongPass: '⚠️ Wrong password. Go back to the site and try again.\nForgot it? Tap “Forgot password?” on the site.',
    exists: '⚠️ This Telegram already has an account. Go back to the site and tap “Log in”.\nForgot your password? Tap “Forgot password?”.',
    otherTg: '⚠️ This Telegram is not linked to your account on the site. Please confirm from the Telegram you signed up with.',
    expired: '⌛ This link has expired. Go back to the site and tap the button again.'}
};
const say = (chat, text, markup) => tg('sendMessage', {chat_id: chat, text, link_preview_options: {is_disabled: true}, ...(markup ? {reply_markup: markup} : {})})
  .catch(e => console.error('sendMessage failed: ' + e.message));
const inline = button => button ? {inline_keyboard: [[button]]} : null;
const siteBtn = L => SITE_URL ? inline({text: L.open, url: SITE_URL}) : null;
const phoneKeys = L => ({keyboard: [[{text: L.phoneBtn, request_contact: true}]], resize_keyboard: true, one_time_keyboard: true, is_persistent: true});

/* the account is ready: open a session for the waiting site and send the sign-in button */
const finish = async (chat, p, u, kind, extraFirst) => {
  const L = BOT[p.lang];
  p.state = 'ok'; p.uid = u.id; p.kind = kind; p.token = openSession(u.id);
  save();
  if (extraFirst) await say(chat, extraFirst, {remove_keyboard: true});
  let text = L[kind](u.id, u.name);
  if (kind !== 'login') text += '\n' + howIn[p.lang](u.phone ? showPhone(u.phone) : null, u.tg.username ? '@' + u.tg.username : null);
  let button = null;
  if (SITE_URL) { const lt = rnd(18); links.set(lt, {uid: u.id, at: now()}); button = {text: L.back, url: SITE_URL + '/#login=' + lt}; }
  return say(chat, text + '\n\n' + BACK[p.lang], inline(button));
};
const onUpdate = async upd => {
  const m = upd.message;
  if (!m || !m.from || m.from.is_bot || !m.chat || m.chat.type !== 'private') return;
  const f = m.from, L0 = BOT[f.language_code === 'en' ? 'en' : 'ru'];

  /* the phone number for a new account, shared with the button */
  const waitCode = askingPhone.get(String(f.id)), wp = waitCode && pending.get(waitCode);
  if (m.contact) {
    if (!wp || wp.state !== 'phone' || now() - wp.at > CODE_TTL) return say(m.chat.id, L0.expired, {remove_keyboard: true});
    const L = BOT[wp.lang];
    if (m.contact.user_id !== f.id) return say(m.chat.id, L.notYours, phoneKeys(L));
    const phone = normPhone(m.contact.phone_number);
    if (!phone) return say(m.chat.id, L.notYours, phoneKeys(L));
    askingPhone.delete(String(f.id));
    let u = db.users[byTg.get(String(f.id))], kind = 'login';   /* made meanwhile from another tab: just sign in */
    if (!u) { u = {id: 'U-' + String(db.nextUser++).padStart(4, '0'), pass: wp.hash, lang: wp.lang, created: now()}; db.users[u.id] = u; byTg.set(String(f.id), u.id); kind = 'new'; }
    syncTg(u, f); setPhone(u, phone);
    return finish(m.chat.id, wp, u, kind, L.phoneOk);
  }

  const text = typeof m.text === 'string' ? m.text.trim() : '';
  if (/^\/id(@\w+)?$/i.test(text)) return say(m.chat.id, 'Telegram ID: ' + f.id);
  const typed = text.toUpperCase().replace(/[\s-]/g, '');
  const start = shorts.has(typed) ? [text, shorts.get(typed)] : /^\/start(?:@\w+)?(?:\s+([\w-]{1,64}))?$/.exec(text);
  if (!start) {
    if (wp && wp.state === 'phone') return say(m.chat.id, BOT[wp.lang].askPhone, phoneKeys(BOT[wp.lang]));
    return say(m.chat.id, L0.other, siteBtn(L0));
  }
  if (!start[1]) return say(m.chat.id, L0.welcome, siteBtn(L0));
  const p = pending.get(start[1]);
  if (p && p.state === 'phone' && now() - p.at <= CODE_TTL) return say(m.chat.id, BOT[p.lang].askPhone, phoneKeys(BOT[p.lang]));
  if (!p || p.state !== 'wait' || now() - p.at > CODE_TTL) return say(m.chat.id, L0.expired, siteBtn(L0));
  p.state = 'checking';
  const L = BOT[p.lang], pw = p.pw;
  p.pw = null;
  const fail = (err, text) => { p.state = 'error'; p.err = err; return say(m.chat.id, text, siteBtn(L)); };
  let u = db.users[byTg.get(String(f.id))];
  /* login: the password must match. register: a new account, which then needs the phone number
     (an existing account just signs in with its own password). reset: this Telegram proves the account is theirs */
  const intent = p.intent === 'tg' ? (u ? 'login' : 'register') : p.intent;
  if (intent === 'login') {
    if (!u) return fail('no_account', L.noAccount);
    if (!(await checkPass(pw, u.pass))) return fail('wrong_pass', L.wrongPass);
    syncTg(u, f);
    return finish(m.chat.id, p, u, 'login');
  }
  if (intent === 'reset') {
    if (p.uid0 && (!u || u.id !== p.uid0)) return fail('other_tg', L.otherTg);
    if (!u) return fail('no_account', L.noAccount);
    u.pass = await hashPass(pw); syncTg(u, f);
    return finish(m.chat.id, p, u, 'reset');
  }
  if (u) {
    if (!(await checkPass(pw, u.pass))) return fail('exists', L.exists);
    syncTg(u, f);
    return finish(m.chat.id, p, u, 'login');
  }
  p.hash = await hashPass(pw); p.state = 'phone'; p.at = now();
  askingPhone.set(String(f.id), start[1]);
  return say(m.chat.id, L.askPhone, phoneKeys(L));
};
/* ---------- backup in Telegram: without a Railway volume the database lives as a pinned file
   in the admin's chat with the bot. It is replaced in place (one message) a few seconds after each change ---------- */
const BACKUP_NAME = 'frenzy-db.json';
const backup = {on: false, msgId: 0, timer: 0, busy: null, dirty: false};
const tgForm = async (method, form) => {
  const r = await fetch(TG_API + '/bot' + BOT_TOKEN + '/' + method, {method: 'POST', body: form, signal: AbortSignal.timeout(60e3)});
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw Object.assign(new Error(method + ': ' + (j.description || 'HTTP ' + r.status)), {code: j.error_code || r.status});
  return j.result;
};
const pinnedBackup = async () => {
  const pm = (await tg('getChat', {chat_id: ADMIN_ID})).pinned_message;
  return pm && pm.document && pm.document.file_name === BACKUP_NAME ? pm : null;
};
const readBackup = async pm => {
  const f = await tg('getFile', {file_id: pm.document.file_id});
  const r = await fetch(TG_API + '/file/bot' + BOT_TOKEN + '/' + f.file_path, {signal: AbortSignal.timeout(60e3)});
  if (!r.ok) throw new Error('backup download: HTTP ' + r.status);
  return JSON.parse(await r.text());
};
function scheduleBackup() {
  if (!backup.on) return;
  backup.dirty = true;
  clearTimeout(backup.timer);
  backup.timer = setTimeout(pushBackup, 4000);
}
const pushBackup = () => {
  if (backup.busy) { clearTimeout(backup.timer); backup.timer = setTimeout(pushBackup, 2000); return backup.busy; }
  backup.dirty = false;
  backup.busy = (async () => {
    const caption = '🗄 Базаи FRENZY-MARKET: ' + Object.keys(db.users).length + ' аккаунт (' + new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC).\nИн паёмро нест накунед ва «Открепить» накунед — сайт пас аз ҳар навсозӣ маълумотро аз ҳамин ҷо мегирад.';
    const file = () => new Blob([JSON.stringify(db)], {type: 'application/json'});
    if (backup.msgId) {
      const fd = new FormData();
      fd.append('chat_id', ADMIN_ID); fd.append('message_id', String(backup.msgId));
      fd.append('media', JSON.stringify({type: 'document', media: 'attach://db', caption}));
      fd.append('db', file(), BACKUP_NAME);
      try { await tgForm('editMessageMedia', fd); return; }
      catch (e) { if (/not modified/i.test(e.message)) return; if (e.code !== 400) throw e; backup.msgId = 0; }
    }
    const fd = new FormData();
    fd.append('chat_id', ADMIN_ID); fd.append('caption', caption); fd.append('disable_notification', 'true');
    fd.append('document', file(), BACKUP_NAME);
    backup.msgId = (await tgForm('sendDocument', fd)).message_id;
    await tg('pinChatMessage', {chat_id: ADMIN_ID, message_id: backup.msgId, disable_notification: true}).catch(e => console.error('Backup pin failed: ' + e.message));
  })().catch(e => {
    console.error('Backup to Telegram failed (' + e.message + '), trying again in 30 s');
    backup.dirty = true; clearTimeout(backup.timer); backup.timer = setTimeout(pushBackup, 30e3);
  }).finally(() => { backup.busy = null; });
  return backup.busy;
};
/* at start: a fresh container has no file, so the data comes back from the pinned backup */
const restoreOnStart = async () => {
  if (!BOT_TOKEN || !ADMIN_ID) return;
  for (let i = 1; i <= 5; i++) {
    try {
      const pm = await pinnedBackup();
      if (pm) backup.msgId = pm.message_id;
      if (!hadFile && pm) {
        db = Object.assign({nextUser: 100, users: {}, sessions: {}}, await readBackup(pm));
        reindex(); writeLocal();
        console.log('Database restored from Telegram: ' + Object.keys(db.users).length + ' accounts');
      } else if (!hadFile) console.log('No backup in Telegram yet: starting with an empty database');
      backup.on = true;
      return;
    } catch (e) {
      if (e.code === 400 && /chat not found/i.test(e.message)) {   /* the admin has not opened the bot yet, so there is no backup */
        console.log('The admin has not started the bot yet: backups begin after they do'); backup.on = true; return;
      }
      console.error('Reading the Telegram backup failed (' + e.message + '), try ' + i + ' of 5'); await sleep(2000 * i);
    }
  }
  /* better no backups than an empty database written over the good copy */
  console.error('Could not read the Telegram backup: backups are paused until the next restart, so the saved copy stays safe');
};
const runBot = async () => {
  if (!BOT_TOKEN) { console.warn('BOT_TOKEN is not set: Telegram sign-up is off'); return; }
  for (let wait = 5e3; ; wait = Math.min(wait * 2, 5 * MIN)) {
    try { botName = (await tg('getMe')).username; break; }
    catch (e) { console.error('Telegram bot is not ready (' + e.message + '), trying again'); await sleep(wait); }
  }
  await tg('deleteWebhook').catch(() => {});
  tg('setMyCommands', {commands: [{command: 'start', description: 'FRENZY-MARKET'}]}).catch(() => {});
  console.log('Telegram bot @' + botName + ' is ready');
  let offset = 0;
  for (;;) {
    try {
      const ups = await tg('getUpdates', {offset, timeout: 50, allowed_updates: ['message']});
      for (const u of ups) { offset = u.update_id + 1; await onUpdate(u).catch(e => console.error('update failed:', e)); }
    } catch (e) { console.error('getUpdates: ' + e.message); await sleep(e.code === 409 ? 15e3 : 3e3); }
  }
};

/* ---------- web server ---------- */
const HEAD = {'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN'};
const json = (res, code, obj) => {
  const b = JSON.stringify(obj);
  res.writeHead(code, {...HEAD, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(b)});
  res.end(b);
};
const readBody = req => new Promise((ok, bad) => {
  const parts = []; let size = 0;
  req.on('data', c => { size += c.length; if (size > 16384) { bad(Object.assign(new Error('too big'), {status: 413})); req.destroy(); } else parts.push(c); });
  req.on('end', () => { try { const v = parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}; ok(v && typeof v === 'object' ? v : {}); } catch (e) { bad(Object.assign(e, {status: 400})); } });
  req.on('error', bad);
});
let page, pageGz, pageTag;
const loadPage = () => { page = fs.readFileSync(INDEX); pageGz = zlib.gzipSync(page, {level: 9}); pageTag = '"' + sha(page).slice(0, 20) + '"'; };
const sendPage = (req, res) => {
  const h = {...HEAD, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: pageTag, Vary: 'Accept-Encoding'};
  if (req.headers['if-none-match'] === pageTag) { res.writeHead(304, h); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || ''), data = gz ? pageGz : page;
  res.writeHead(200, {...h, 'Content-Length': data.length, ...(gz ? {'Content-Encoding': 'gzip'} : {})});
  res.end(req.method === 'HEAD' ? undefined : data);
};

const api = async (req, res, url) => {
  const route = req.method + ' ' + url.pathname;
  /* the last address is the one Railway's proxy saw, so a made-up header cannot dodge the limits */
  const ip = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress || '';
  const b = req.method === 'POST' ? await readBody(req) : {};

  if (route === 'GET /api/config') return json(res, 200, {telegram: !!botName, bot: botName || null});

  if (route === 'POST /api/login') {
    /* many phones share one address on mobile networks, so only failed tries count: 30 per address, 10 per account */
    if (tooMany('login ' + ip, 30, 10 * MIN, false)) return json(res, 429, {error: 'too_many'});
    const uid = findLogin(b.login), u = uid && db.users[uid];
    if (u && tooMany('acct ' + u.id, 10, 30 * MIN, false)) return json(res, 429, {error: 'too_many'});
    if (!(await checkPass(String(b.pass || ''), u && u.pass))) {
      tooMany('login ' + ip, 30);
      if (u) tooMany('acct ' + u.id, 10, 30 * MIN);
      return json(res, 401, {error: 'bad_login'});
    }
    hits.delete('acct ' + u.id);
    const token = openSession(u.id); save();
    return json(res, 200, {token, user: pub(u)});
  }

  if (route === 'POST /api/auth/start') {
    if (!botName) return json(res, 503, {error: 'no_bot'});
    if (tooMany('start ' + ip, 60)) return json(res, 429, {error: 'too_many'});
    const pw = String(b.pass || '');
    if (pw.length < 6 || pw.length > 64) return json(res, 400, {error: 'short_pass'});
    const p = {intent: ['register', 'login', 'reset'].includes(b.intent) ? b.intent : 'tg', lang: LANGS.includes(b.lang) ? b.lang : 'ru', at: now(), state: 'wait', secret: rnd(24), pw};
    if (p.intent === 'reset') { const me = userOf(req); p.uid0 = me ? me.id : null; }   /* signed in: only their own Telegram may confirm */
    const code = rnd(12);
    let sc;
    do sc = shortCode(); while (shorts.has(sc));
    pending.set(code, p); shorts.set(sc, code);
    return json(res, 200, {code, secret: p.secret, bot: botName, link: 'https://t.me/' + botName + '?start=' + code,
      short: sc.slice(0, 4) + '-' + sc.slice(4), ttl: CODE_TTL});
  }

  if (route === 'GET /api/auth/status') {
    const code = url.searchParams.get('code') || '', p = pending.get(code);
    if (!p || !same(p.secret, url.searchParams.get('secret') || '')) return json(res, 404, {state: 'gone'});
    if (p.state === 'wait' || p.state === 'checking' || p.state === 'phone') {
      if (now() - p.at > CODE_TTL + MIN) { pending.delete(code); return json(res, 200, {state: 'expired'}); }
      return json(res, 200, {state: 'wait', step: p.state === 'phone' ? 'phone' : 'start'});
    }
    pending.delete(code);
    if (p.state === 'ok') return json(res, 200, {state: 'ok', token: p.token, user: pub(db.users[p.uid]), kind: p.kind});
    return json(res, 200, {state: 'error', error: p.err});
  }

  if (route === 'POST /api/auth/link') {
    if (tooMany('link ' + ip, 20)) return json(res, 429, {error: 'too_many'});
    const key = String(b.token || ''), l = links.get(key);
    if (!l || now() - l.at > CODE_TTL || !db.users[l.uid]) return json(res, 410, {error: 'expired'});
    links.delete(key);
    const token = openSession(l.uid); save();
    return json(res, 200, {token, user: pub(db.users[l.uid])});
  }

  if (route === 'GET /api/me') { const u = userOf(req); return u ? json(res, 200, {user: pub(u)}) : json(res, 401, {error: 'signed_out'}); }

  if (route === 'POST /api/logout') {
    const t = tokenOf(req);
    if (t && db.sessions[sha(t)]) { delete db.sessions[sha(t)]; save(); }
    return json(res, 200, {done: true});
  }
  return json(res, 404, {error: 'not_found'});
};

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); return res.end(); }
  try {
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) return sendPage(req, res);
    if (url.pathname === '/healthz') { res.writeHead(200, {'Content-Type': 'text/plain'}); return res.end('ok'); }
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    res.writeHead(404, {...HEAD, 'Content-Type': 'text/plain; charset=utf-8'}); res.end('Not found');
  } catch (e) {
    if (!e.status) console.error(req.method + ' ' + url.pathname, e);
    if (!res.headersSent) json(res, e.status || 500, {error: e.status ? 'bad_request' : 'server'});
  }
});

loadPage();
(async () => {
  await restoreOnStart();
  server.listen(PORT, '0.0.0.0', () => console.log('FRENZY-MARKET is running on port ' + PORT + (SITE_URL ? ' for ' + SITE_URL : '')));
  if (Object.keys(process.env).some(k => k.startsWith('RAILWAY_')) && !process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.DATA_DIR && !backup.on)
    console.warn('No volume and no ADMIN_ID: accounts will be lost on the next deploy. Set ADMIN_ID (send /id to the bot) or add a Volume at /data.');
  setInterval(sweep, 10 * MIN).unref();
  runBot();
})();
/* Railway stops the old copy on every deploy: send the last changes to Telegram first */
process.on('SIGTERM', async () => {
  if (backup.on && (backup.dirty || backup.busy)) {
    clearTimeout(backup.timer);
    await Promise.race([(backup.busy || Promise.resolve()).then(() => backup.dirty ? pushBackup() : null), sleep(8000)]);
  }
  process.exit(0);
});
