'use strict';
/* Accounts: passwords (Argon2id), sessions, sign-up and sign-in through the Telegram bot, admin roles and admin 2FA.
   - an account is made only through the bot: the person types a password on the site, opens t.me/<bot>?start=<code>,
     taps Start and shares their phone number; the account name is their Telegram name
   - they log in on the site with that phone number or @username and the password
   - admins are named by Telegram ID in the server settings (ADMIN_ID is the owner, ADMIN_DC, ADMIN_ALIF) or added in the panel
     by the owner or an admin with all rights; nobody can make himself an admin from the site;
     an admin signs in to the panel with the password and a one-time code the bot sends them */
const crypto = require('crypto');
const {promisify} = require('util');
const scryptAsync = promisify(crypto.scrypt);
const db = require('./db.js');
const tgm = require('./telegram.js');
const {t, norm, LANGS} = require('./i18n.js');

const MIN = 6e4, DAY = 864e5;
const CODE_TTL = 10 * MIN, USER_TTL = 90 * DAY, ADMIN_TTL = 12 * 3600e3, ADMIN_CODE_TTL = 5 * MIN;
const now = () => Date.now();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const rnd = n => crypto.randomBytes(n).toString('base64url');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const SITE_URL = () => (process.env.SITE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/+$/, '');

/* ---------- passwords: Argon2id (built into Node.js 24.7+), checked against the RFC 9106 test vector at start ---------- */
const ARGON = {m: 19456, t: 2, p: 1, len: 32};   /* OWASP: 19 MiB, 2 passes, 1 lane */
let argon2 = typeof crypto.argon2 === 'function'
  ? params => new Promise((ok, bad) => crypto.argon2('argon2id', params, (e, k) => (e ? bad(e) : ok(k)))) : null;
let argonOk = false, DUMMY = null;
const useArgon2 = fn => { argon2 = fn; };          /* for tests on older Node.js */
const b64 = b => b.toString('base64').replace(/=+$/, '');
const unb64 = s => Buffer.from(s, 'base64');

const initPasswords = async () => {
  argonOk = false;
  if (argon2) {
    try {
      const k = await argon2({message: Buffer.alloc(32, 1), nonce: Buffer.alloc(16, 2), secret: Buffer.alloc(8, 3), associatedData: Buffer.alloc(12, 4),
        parallelism: 4, tagLength: 32, memory: 32, passes: 3});
      argonOk = k.toString('hex') === '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659';
    } catch (e) { console.error('Argon2id self-test failed: ' + e.message); }
  }
  if (!argonOk) console.warn('Argon2id is not available (needs Node.js 24.7 or newer): new passwords use scrypt until it is');
  DUMMY = await hashPassword(rnd(12));
  return argonOk;
};

const hashPassword = async pw => {
  const salt = crypto.randomBytes(16);
  if (argonOk) {
    const k = await argon2({message: Buffer.from(pw, 'utf8'), nonce: salt, parallelism: ARGON.p, tagLength: ARGON.len, memory: ARGON.m, passes: ARGON.t});
    return '$argon2id$v=19$m=' + ARGON.m + ',t=' + ARGON.t + ',p=' + ARGON.p + '$' + b64(salt) + '$' + b64(k);
  }
  const k = await scryptAsync(pw, salt, 32, {N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024});
  return '$scrypt$ln=15,r=8,p=1$' + b64(salt) + '$' + b64(k);
};

/* {ok, rehash}: rehash is true when the stored hash is older or weaker than what new passwords get */
const verifyPassword = async (pw, stored) => {
  const real = !!stored;
  stored = stored || DUMMY;   /* unknown login: same work, so the time taken tells nothing */
  let got, want, current = false;
  try {
    let m;
    if ((m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(stored))) {
      if (!argon2) { console.error('An Argon2id password cannot be checked: this Node.js has no crypto.argon2'); return {ok: false}; }
      want = unb64(m[5]);
      got = await argon2({message: Buffer.from(pw, 'utf8'), nonce: unb64(m[4]), parallelism: +m[3], tagLength: want.length, memory: +m[1], passes: +m[2]});
      current = argonOk && +m[1] === ARGON.m && +m[2] === ARGON.t && +m[3] === ARGON.p;
    } else if ((m = /^\$scrypt\$ln=(\d+),r=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(stored))) {
      want = unb64(m[5]);
      got = await scryptAsync(pw, unb64(m[4]), want.length, {N: 2 ** +m[1], r: +m[2], p: +m[3], maxmem: 256 * 1024 * 1024});
      current = !argonOk;
    } else if ((m = /^scrypt\$([0-9a-f]+)\$([0-9a-f]+)$/.exec(stored))) {   /* accounts made before the move to PostgreSQL */
      want = Buffer.from(m[2], 'hex');
      got = await scryptAsync(pw, Buffer.from(m[1], 'hex'), want.length);
    } else return {ok: false};
  } catch (e) { console.error('password check failed: ' + e.message); return {ok: false}; }
  const ok = real && got.length === want.length && crypto.timingSafeEqual(got, want);
  return {ok, rehash: ok && !current};
};

/* ---------- people ---------- */
const normPhone = s => {
  let d = String(s || '').replace(/\D/g, '').replace(/^00/, '');
  if (d.length === 9) d = '992' + d;                                       /* 90 123 4567: a Tajik number without the code */
  else if (d.length === 10 && d[0] === '8') d = '992' + d.slice(1);         /* 8 90 123 4567 */
  else if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);           /* 8 9xx xxx xx xx: a Russian number */
  return d.length >= 10 && d.length <= 15 ? d : '';
};
const showPhone = d => (d.length === 12 && d.startsWith('992') ? '+992 ' + d.slice(3, 5) + ' ' + d.slice(5, 8) + ' ' + d.slice(8) : '+' + d);
const normUser = s => String(s || '').trim().replace(/^(https?:\/\/)?t\.me\//i, '').replace(/^@/, '').toLowerCase();
const tgName = f => ([f.first_name, f.last_name].filter(Boolean).join(' ').trim() || (f.username ? '@' + f.username : '') || 'user' + f.id).slice(0, 40);

const ADMIN_DC = () => String(process.env.ADMIN_DC || '').trim();
const ADMIN_ALIF = () => String(process.env.ADMIN_ALIF || '').trim();
const OWNER = () => String(process.env.ADMIN_ID || '').trim();
const ROLE_ORDER = ['owner', 'full', 'manage', 'dc', 'alif', 'market'];
const EVERYTHING = ['manage', 'dc', 'alif', 'market'];
/* roles come from the server settings (ADMIN_DC, ADMIN_ALIF; ADMIN_ID is the owner) and from the panel (admin_roles).
   The owner and an admin with all rights ('full') may do everything, adding and removing admins too ('manage', never stored);
   the only difference: nobody can take the owner's rights away, because they come from the settings.
   Roles are read on every request, so taking a role away works at once */
const isOwner = u => !!(u && OWNER() && String(u.tg_id) === OWNER());
const rolesOf = async u => {
  if (!u) return [];
  const r = new Set(), tg = String(u.tg_id);
  if (ADMIN_DC() && tg === ADMIN_DC()) r.add('dc');
  if (ADMIN_ALIF() && tg === ADMIN_ALIF()) r.add('alif');
  if (isOwner(u)) r.add('owner');
  for (const row of (await q().query('SELECT role FROM admin_roles WHERE user_id = $1', [u.id])).rows) r.add(row.role);
  if (r.has('owner') || r.has('full')) EVERYTHING.forEach(x => r.add(x));
  return ROLE_ORDER.filter(x => r.has(x));
};

/* the names of the admins (not the owner) are hidden: on their listings and deals, from users and from the other admins.
   Only the owner (and the admin himself) sees them. It goes by who is an admin now (the settings' admins too), read on
   every request like the roles: someone who stops being an admin is an ordinary user again, with his name shown */
const hideCtx = async viewer => {
  const env = [ADMIN_DC(), ADMIN_ALIF()].filter(x => /^-?\d{1,20}$/.test(x));
  const rows = (await q().query("SELECT user_id AS id FROM admin_roles UNION SELECT id FROM users WHERE tg_id::text = ANY(string_to_array($1, ','))", [env.join(',')])).rows;
  const own = OWNER(), owner = /^-?\d{1,20}$/.test(own) ? ((await q().query('SELECT id FROM users WHERE tg_id::text = $1', [own])).rows[0] || {}).id || null : null;
  const admins = new Set(rows.map(r => r.id));
  if (owner) admins.delete(owner);
  return {admins, owner, sees: isOwner(viewer)};
};
/* is this person's name hidden from this viewer? */
const hidesName = (ctx, userId, viewerId) => !ctx.sees && !!userId && viewerId !== userId && userId !== ctx.owner && ctx.admins.has(userId);

const pub = u => ({id: u.id, name: u.name, tg: u.tg_username ? '@' + u.tg_username : null, phone: u.phone ? showPhone(u.phone) : null,
  created: u.created_at ? +new Date(u.created_at) : null, photo: true, lang: u.lang});

const q = () => db.get();
const userById = async id => (await q().query('SELECT * FROM users WHERE id = $1', [id])).rows[0] || null;
const userByTg = async tgId => (await q().query('SELECT * FROM users WHERE tg_id = $1', [tgId])).rows[0] || null;
const findLogin = async s => {
  const raw = String(s || '').trim();
  if (/^[+\d\s().-]+$/.test(raw)) {
    const ph = normPhone(raw);
    return ph ? (await q().query('SELECT * FROM users WHERE phone = $1', [ph])).rows[0] || null : null;
  }
  const un = normUser(raw);
  return /^[a-z][a-z0-9_]{3,31}$/.test(un) ? (await q().query('SELECT * FROM users WHERE tg_username_lc = $1', [un])).rows[0] || null : null;
};

/* the name and @username follow Telegram; a @username or phone number moves to whoever owns it now */
const syncTelegram = (u, f, phone) => q().tx(async x => {
  const lc = f.username ? f.username.toLowerCase() : null;
  if (lc) await x.query('UPDATE users SET tg_username = NULL, tg_username_lc = NULL WHERE tg_username_lc = $1 AND id <> $2', [lc, u.id]);
  if (phone) await x.query('UPDATE users SET phone = NULL WHERE phone = $1 AND id <> $2', [phone, u.id]);
  return x.one('UPDATE users SET name = $2, tg_username = $3, tg_username_lc = $4, tg_first = $5, tg_last = $6, phone = coalesce($7, phone) WHERE id = $1 RETURNING *',
    [u.id, tgName(f), f.username || null, lc, f.first_name || '', f.last_name || null, phone || null]);
});

/* a new account and its two wallets, in one transaction */
const createUser = (f, phone, passHash, lang) => q().tx(async x => {
  const lc = f.username ? f.username.toLowerCase() : null;
  if (lc) await x.query('UPDATE users SET tg_username = NULL, tg_username_lc = NULL WHERE tg_username_lc = $1', [lc]);
  await x.query('UPDATE users SET phone = NULL WHERE phone = $1', [phone]);
  const u = await x.one('INSERT INTO users (name, pass_hash, tg_id, tg_username, tg_username_lc, tg_first, tg_last, phone, lang) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *',
    [tgName(f), passHash, f.id, f.username || null, lc, f.first_name || '', f.last_name || null, phone, norm(lang)]);
  await x.query("INSERT INTO wallets (user_id, provider, kind) VALUES ($1, 'dc', 'user'), ($1, 'alif', 'user')", [u.id]);
  return u;
});

const setPassword = (uid, hash) => q().query('UPDATE users SET pass_hash = $2 WHERE id = $1', [uid, hash]);
const setLang = (uid, lang) => q().query('UPDATE users SET lang = $2 WHERE id = $1', [uid, norm(lang)]);

/* ---------- sessions: only a hash of the token is stored, so a copy of the database cannot be used to sign in ---------- */
const openSession = async (uid, kind = 'user') => {
  const token = rnd(32);
  await q().query("INSERT INTO sessions (token_hash, user_id, kind, expires_at) VALUES ($1, $2, $3, now() + ($4 || ' milliseconds')::interval)",
    [sha(token), uid, kind, String(kind === 'admin' ? ADMIN_TTL : USER_TTL)]);
  return token;
};
const tokenOf = req => { const m = /^Bearer ([\w-]{20,100})$/.exec(req.headers.authorization || ''); return m ? m[1] : null; };
const sessionUser = async (req, kind = 'user') => {
  const tk = tokenOf(req);
  if (!tk) return null;
  const u = (await q().query('SELECT u.*, s.seen_at AS s_seen FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.kind = $2 AND s.expires_at > now()',
    [sha(tk), kind])).rows[0];
  if (!u || u.blocked) return null;
  if (kind === 'admin' && !(await rolesOf(u)).length) return null;   /* the role was taken away: the session ends */
  /* people who keep coming back stay signed in */
  if (kind === 'user' && now() - +new Date(u.s_seen) > DAY)
    await q().query("UPDATE sessions SET seen_at = now(), expires_at = now() + interval '90 days' WHERE token_hash = $1", [sha(tk)]);
  return u;
};
const closeSession = async req => { const tk = tokenOf(req); if (tk) await q().query('DELETE FROM sessions WHERE token_hash = $1', [sha(tk)]); };
const sweepSessions = () => q().query('DELETE FROM sessions WHERE expires_at < now()').catch(e => console.error('session sweep: ' + e.message));

/* ---------- logs ---------- */
const audit = (actor, event, ip, details) => q().query('INSERT INTO audit_logs (actor, event, ip, details) VALUES ($1, $2, $3, $4)', [actor || null, event, ip || null, details || {}])
  .catch(e => console.error('audit log: ' + e.message));

/* ---------- limits against password guessing (per server copy, in memory) ---------- */
const hits = new Map();
const tooMany = (key, max, windowMs = 10 * MIN, count = true) => {
  const list = (hits.get(key) || []).filter(x => now() - x < windowMs);
  if (count) list.push(now());
  hits.set(key, list);
  return list.length > max;
};

/* ---------- sign-up and sign-in through the bot ---------- */
const pending = new Map();      /* code -> one sign-up or confirmation waiting in the bot (memory only, 10 minutes) */
const shorts = new Map();       /* K7Q29XMP -> code, for typing the code into the bot by hand */
const askingPhone = new Map();  /* Telegram id -> code that waits for "Share phone number" */
const links = new Map();        /* one-time sign-in link sent in the bot's reply */
const SHORT_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const shortCode = () => { let c = ''; for (const x of crypto.randomBytes(8)) c += SHORT_ABC[x % 32]; return c; };

const sweep = () => {
  for (const [k, p] of pending) if (now() - p.at > CODE_TTL + 5 * MIN) pending.delete(k);
  for (const [k, c] of askingPhone) if (!pending.has(c)) askingPhone.delete(k);
  for (const [k, c] of shorts) if (!pending.has(c)) shorts.delete(k);
  for (const [k, l] of links) if (now() - l.at > CODE_TTL) links.delete(k);
  for (const [k, c] of adminCodes) if (now() - c.at > ADMIN_CODE_TTL) adminCodes.delete(k);
  for (const [k, list] of hits) if (!list.some(x => now() - x < 60 * MIN)) hits.delete(k);
  sweepSessions();
};

const startAuth = async (b, me) => {
  const pw = String(b.pass || '');
  if (pw.length < 6 || pw.length > 64) return {status: 400, body: {error: 'short_pass'}};
  const p = {intent: ['register', 'login', 'reset'].includes(b.intent) ? b.intent : 'tg', lang: norm(b.lang), pick: b.pick === true, at: now(), state: 'wait', secret: rnd(24), pw};
  if (p.intent === 'reset') p.uid0 = me ? me.id : null;   /* signed in: only their own Telegram may confirm */
  const code = rnd(12);
  let sc;
  do sc = shortCode(); while (shorts.has(sc));
  pending.set(code, p); shorts.set(sc, code);
  return {status: 200, body: {code, secret: p.secret, bot: tgm.state.name, link: 'https://t.me/' + tgm.state.name + '?start=' + code,
    short: sc.slice(0, 4) + '-' + sc.slice(4), ttl: CODE_TTL}};
};

const authStatus = async (code, secret) => {
  const p = pending.get(code);
  if (!p || !same(p.secret, secret || '')) return {status: 404, body: {state: 'gone'}};
  if (p.state === 'wait' || p.state === 'checking' || p.state === 'phone') {
    if (now() - p.at > CODE_TTL + MIN) { pending.delete(code); return {status: 200, body: {state: 'expired'}}; }
    return {status: 200, body: {state: 'wait', step: p.state === 'phone' ? 'phone' : 'start'}};
  }
  pending.delete(code);
  if (p.state === 'ok') return {status: 200, body: {state: 'ok', token: p.token, user: pub(await userById(p.uid)), kind: p.kind}};
  return {status: 200, body: {state: 'error', error: p.err}};
};

const useLink = async key => {
  const l = links.get(key);
  if (!l || now() - l.at > CODE_TTL) return null;
  links.delete(key);
  const u = await userById(l.uid);
  if (!u || u.blocked) return null;
  return {token: await openSession(u.id), user: pub(u)};
};

const inline = button => (button ? {inline_keyboard: [[button]]} : null);
const siteBtn = L => (SITE_URL() ? inline({text: t(L, 'bot.openBtn'), url: SITE_URL()}) : null);
const phoneKeys = L => ({keyboard: [[{text: t(L, 'bot.phoneBtn'), request_contact: true}]], resize_keyboard: true, one_time_keyboard: true, is_persistent: true});

/* the account is ready: open a session for the waiting site and send the sign-in button */
const finish = async (chat, p, u, kind, extraFirst) => {
  const L = p.lang;
  p.uid = u.id; p.kind = kind; p.token = await openSession(u.id);
  p.state = 'ok';
  audit(u.id, kind === 'new' ? 'auth.register' : kind === 'reset' ? 'auth.password_reset' : 'auth.login_bot', null, {});
  /* a new account takes the site's language; later only a language picked on purpose replaces the one in the profile */
  if ((kind === 'new' || p.pick) && L !== u.lang) { await setLang(u.id, L); u.lang = L; }
  if (extraFirst) await tgm.say(chat, extraFirst, {remove_keyboard: true});
  let text = t(L, 'bot.' + kind, {id: u.id, name: u.name});
  if (kind !== 'login') {
    const logins = [u.phone ? showPhone(u.phone) : null, u.tg_username ? '@' + u.tg_username : null].filter(Boolean).join(t(L, 'bot.or'));
    text += '\n' + t(L, 'bot.howIn', {logins});
  }
  let button = null;
  if (SITE_URL()) { const lt = rnd(18); links.set(lt, {uid: u.id, at: now()}); button = {text: t(L, 'bot.backBtn'), url: SITE_URL() + '/#login=' + lt}; }
  return tgm.say(chat, text + '\n\n' + t(L, 'bot.back'), inline(button));
};

/* a message to the bot; returns true when it was about signing in */
const onMessage = async m => {
  const f = m.from, L0 = f.language_code === 'en' ? 'en' : f.language_code === 'tg' ? 'tg' : 'ru';
  const waitCode = askingPhone.get(String(f.id)), wp = waitCode && pending.get(waitCode);

  /* the phone number for a new account, shared with the button */
  if (m.contact) {
    if (!wp || wp.state !== 'phone' || now() - wp.at > CODE_TTL) { await tgm.say(m.chat.id, t(L0, 'bot.expired'), {remove_keyboard: true}); return true; }
    const L = wp.lang;
    if (m.contact.user_id !== f.id) { await tgm.say(m.chat.id, t(L, 'bot.notYours'), phoneKeys(L)); return true; }
    const phone = normPhone(m.contact.phone_number);
    if (!phone) { await tgm.say(m.chat.id, t(L, 'bot.notYours'), phoneKeys(L)); return true; }
    askingPhone.delete(String(f.id));
    wp.state = 'checking';
    let u = await userByTg(f.id), kind = 'login';   /* made meanwhile from another tab: just sign in */
    if (!u) {
      try { u = await createUser(f, phone, wp.hash, wp.lang); kind = 'new'; }
      catch (e) { if (e.code !== '23505') throw e; u = await userByTg(f.id); }
    }
    if (!u) throw new Error('account was not created');
    u = await syncTelegram(u, f, phone);
    await finish(m.chat.id, wp, u, kind, t(L, 'bot.phoneOk'));
    return true;
  }

  const text = typeof m.text === 'string' ? m.text.trim() : '';
  if (/^\/id(@\w+)?$/i.test(text)) { await tgm.say(m.chat.id, 'Telegram ID: ' + f.id); return true; }
  const typed = text.toUpperCase().replace(/[\s-]/g, '');
  const start = shorts.has(typed) ? [text, shorts.get(typed)] : /^\/start(?:@\w+)?(?:\s+([\w-]{1,64}))?$/.exec(text);
  if (!start) {
    if (wp && wp.state === 'phone') { await tgm.say(m.chat.id, t(wp.lang, 'bot.askPhone'), phoneKeys(wp.lang)); return true; }
    return false;
  }
  if (!start[1]) { await tgm.say(m.chat.id, t(L0, 'bot.welcome'), siteBtn(L0)); return true; }
  const p = pending.get(start[1]);
  if (p && p.state === 'phone' && now() - p.at <= CODE_TTL) { await tgm.say(m.chat.id, t(p.lang, 'bot.askPhone'), phoneKeys(p.lang)); return true; }
  if (!p || p.state !== 'wait' || now() - p.at > CODE_TTL) { await tgm.say(m.chat.id, t(L0, 'bot.expired'), siteBtn(L0)); return true; }
  p.state = 'checking';
  const L = p.lang, pw = p.pw;
  p.pw = null;
  const fail = async (err, key) => { p.state = 'error'; p.err = err; await tgm.say(m.chat.id, t(L, 'bot.' + key), siteBtn(L)); return true; };
  let u = await userByTg(f.id);
  if (u && u.blocked) return fail('blocked', u.blocked_reason === 'fake_receipts' ? 'blockedFake' : 'blocked');
  /* login: the password must match. register: a new account, which then needs the phone number
     (an existing account just signs in with its own password). reset: this Telegram proves the account is theirs */
  const intent = p.intent === 'tg' ? (u ? 'login' : 'register') : p.intent;
  if (intent === 'login') {
    if (!u) return fail('no_account', 'noAccount');
    const v = await verifyPassword(pw, u.pass_hash);
    if (!v.ok) { audit(u.id, 'auth.login_failed', null, {via: 'bot'}); return fail('wrong_pass', 'wrongPass'); }
    if (v.rehash) await setPassword(u.id, await hashPassword(pw));
    u = await syncTelegram(u, f);
    await finish(m.chat.id, p, u, 'login');
    return true;
  }
  if (intent === 'reset') {
    if (p.uid0 && (!u || u.id !== p.uid0)) return fail('other_tg', 'otherTg');
    if (!u) return fail('no_account', 'noAccount');
    await setPassword(u.id, await hashPassword(pw));
    await q().query("DELETE FROM sessions WHERE user_id = $1 AND kind = 'user'", [u.id]);   /* a new password ends every old session */
    u = await syncTelegram(u, f);
    await finish(m.chat.id, p, u, 'reset');
    return true;
  }
  if (u) {
    const v = await verifyPassword(pw, u.pass_hash);
    if (!v.ok) return fail('exists', 'exists');
    u = await syncTelegram(u, f);
    await finish(m.chat.id, p, u, 'login');
    return true;
  }
  p.hash = await hashPassword(pw); p.state = 'phone'; p.at = now();
  askingPhone.set(String(f.id), start[1]);
  await tgm.say(m.chat.id, t(L, 'bot.askPhone'), phoneKeys(L));
  return true;
};

/* ---------- sign-in with phone/@username and password on the site ---------- */
const login = async (b, ip) => {
  /* many phones share one address on mobile networks, so only failed tries count: 30 per address, 10 per account */
  if (tooMany('login ' + ip, 30, 10 * MIN, false)) return {status: 429, body: {error: 'too_many'}};
  const u = await findLogin(b.login);
  if (u && tooMany('acct ' + u.id, 10, 30 * MIN, false)) return {status: 429, body: {error: 'too_many'}};
  const pw = String(b.pass || '').slice(0, 200);
  const v = await verifyPassword(pw, u && u.pass_hash);
  if (!v.ok || u.blocked) {
    tooMany('login ' + ip, 30);
    if (u) { tooMany('acct ' + u.id, 10, 30 * MIN); audit(u.id, 'auth.login_failed', ip, {via: 'site'}); }
    /* only with the right password is it said that the account is blocked, and why */
    return {status: 401, body: v.ok && u.blocked ? {error: 'blocked', reason: u.blocked_reason || null} : {error: 'bad_login'}};
  }
  hits.delete('acct ' + u.id);
  if (v.rehash) await setPassword(u.id, await hashPassword(pw));
  if (b.lang && LANGS.includes(b.lang) && b.lang !== u.lang) await setLang(u.id, b.lang);
  audit(u.id, 'auth.login', ip, {});
  return {status: 200, body: {token: await openSession(u.id), user: pub(await userById(u.id))}};
};

/* ---------- admin panel sign-in: password, then a one-time code sent by the bot ---------- */
const adminCodes = new Map();   /* challenge -> {uid, hash, at, tries} */
const adminLogin = async (b, ip) => {
  if (tooMany('alogin ' + ip, 20, 10 * MIN, false)) return {status: 429, body: {error: 'too_many'}};
  const u = await findLogin(b.login);
  const v = await verifyPassword(String(b.pass || '').slice(0, 200), u && u.pass_hash);
  const roles = u ? await rolesOf(u) : [];
  if (!v.ok || u.blocked || !roles.length) {
    tooMany('alogin ' + ip, 20);
    audit(u ? u.id : null, 'admin.login_failed', ip, {admin: roles.length > 0});
    return {status: 401, body: {error: 'bad_login'}};
  }
  if (!tgm.state.name) return {status: 503, body: {error: 'no_bot'}};
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0'), challenge = rnd(18);
  adminCodes.set(challenge, {uid: u.id, hash: sha(challenge + code), at: now(), tries: 0});
  const sent = await tgm.say(u.tg_id, t(u.lang, 'bot.adminCode', {code}));
  if (!sent) { adminCodes.delete(challenge); return {status: 503, body: {error: 'no_bot'}}; }
  audit(u.id, 'admin.code_sent', ip, {});
  return {status: 200, body: {challenge}};
};
const adminVerify = async (b, ip) => {
  const c = adminCodes.get(String(b.challenge || ''));
  if (!c || now() - c.at > ADMIN_CODE_TTL) return {status: 410, body: {error: 'expired'}};
  if (!same(c.hash, sha(String(b.challenge) + String(b.code || '').trim()))) {
    c.tries++;
    if (c.tries >= 5) adminCodes.delete(String(b.challenge));
    audit(c.uid, 'admin.code_wrong', ip, {tries: c.tries});
    return {status: 401, body: {error: c.tries >= 5 ? 'expired' : 'bad_code'}};
  }
  adminCodes.delete(String(b.challenge));
  const u = await userById(c.uid);
  const roles = u ? await rolesOf(u) : [];
  if (!u || u.blocked || !roles.length) return {status: 401, body: {error: 'bad_login'}};
  audit(u.id, 'admin.login', ip, {roles});
  return {status: 200, body: {token: await openSession(u.id, 'admin'), admin: {id: u.id, name: u.name, roles, lang: u.lang}}};
};

module.exports = {
  initPasswords, hashPassword, verifyPassword, useArgon2, argonOk: () => argonOk,
  normPhone, showPhone, pub, rolesOf, isOwner, hideCtx, hidesName, userById, userByTg, findLogin, createUser, setLang, setPassword,
  openSession, sessionUser, closeSession, tokenOf, audit, tooMany, sweep,
  startAuth, authStatus, useLink, onMessage, login, adminLogin, adminVerify, sha, rnd
};
