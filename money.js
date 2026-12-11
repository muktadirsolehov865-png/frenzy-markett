'use strict';
/* Money: two wallets per person (Dushanbe City and Alif), top-ups, withdrawals, the site's receiving accounts,
   notifications, files (receipts) and the daily ledger check.
   Rules:
   - all amounts are whole dirams; the client never sends a balance or a fee, only what it asks for
   - every movement is one ledger transaction in one database transaction, with an idempotency key,
     so a repeated request (double tap, lost connection) can never move money twice
   - a top-up is credited only when the admin of that wallet confirms the money arrived
   - a withdrawal holds the money at once; the admin of that wallet marks it paid only after a real transfer */
const crypto = require('crypto');
const db = require('./db.js');
const auth = require('./auth.js');
const tgm = require('./telegram.js');
const {t} = require('./i18n.js');

const PROVIDERS = ['dc', 'alif'];
const MIN_AMOUNT = 100, MAX_AMOUNT = 5000000;   /* 1 to 50 000 somoni per request */
const LATE_MS = 24 * 3600e3;
const SITE_URL = () => (process.env.SITE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/+$/, '');

class ApiError extends Error { constructor(status, code, extra) { super(code); this.status = status; this.code = code; this.extra = extra; } }
const fail = (status, code, extra) => { throw new ApiError(status, code, extra); };

/* ---------- amounts ---------- */
const isAmount = v => Number.isSafeInteger(v) && v >= MIN_AMOUNT && v <= MAX_AMOUNT;
const money = (dirams, lang) => {
  const s = Math.abs(dirams) % 100 ? (dirams / 100).toFixed(2) : String(dirams / 100);
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ' + t(lang, 'site.cur');
};
/* 10 % of a part, rounded down to a whole diram: the seller never gets less than 90 % */
const feeOf = (part, bp = 1000) => Math.floor(part * bp / 10000);

/* ---------- the ledger ---------- */
const sysIds = {};
const sysWallet = async (x, kind, provider) => {
  const k = kind + ':' + provider;
  if (!sysIds[k]) sysIds[k] = (await x.one('SELECT id FROM wallets WHERE kind = $1 AND provider = $2', [kind, provider])).id;
  return sysIds[k];
};
const userWallet = async (x, uid, provider, lock = false) => {
  let w = await x.one("SELECT id, balance FROM wallets WHERE user_id = $1 AND provider = $2 AND kind = 'user'" + (lock ? ' FOR UPDATE' : ''), [uid, provider]);
  if (!w) {   /* accounts brought over from elsewhere get their wallets on first use */
    await x.query("INSERT INTO wallets (user_id, provider, kind) VALUES ($1, $2, 'user') ON CONFLICT DO NOTHING", [uid, provider]);
    w = await x.one("SELECT id, balance FROM wallets WHERE user_id = $1 AND provider = $2 AND kind = 'user'", [uid, provider]);
  }
  return w;
};
/* one ledger transaction; entries go in wallet-id order so parallel transactions lock wallets in the same order */
const post = async (x, {kind, refType = null, refId = null, idem = null, actor, memo = null, entries}) => {
  const list = entries.filter(e => e.amount !== 0).sort((a, b) => a.wallet - b.wallet);
  const tx = await x.one('INSERT INTO ledger_tx (kind, ref_type, ref_id, idem_key, actor, memo) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    [kind, refType, refId, idem, actor, memo]);
  try {
    for (const e of list) await x.query('INSERT INTO ledger_entries (tx_id, wallet_id, provider, amount) VALUES ($1, $2, $3, $4)', [tx.id, e.wallet, e.provider, e.amount]);
  } catch (e) {
    if (e.code === '23514' && e.constraint === 'wallet_not_negative') fail(409, 'insufficient_funds');
    throw e;
  }
  return tx.id;
};

/* ---------- notifications: a row on the site and a message from the bot, in the person's language ---------- */
const notify = async (x, uid, kind, params = {}, hash) => {
  await x.query('INSERT INTO notifications (user_id, kind, params) VALUES ($1, $2, $3)', [uid, kind, params]);
  const u = await x.one('SELECT tg_id, lang FROM users WHERE id = $1', [uid]);
  return () => tellUser(u, kind, params, hash);   /* sent after the commit */
};
/* people see "Balance 1 / Balance 2"; admins see the bank behind each, as they handle the real money */
const fill = (lang, params, forAdmin) => {
  const out = {...params};
  for (const k of ['amount', 'credited', 'price', 'total']) if (typeof params[k] === 'number') out[k] = money(params[k], lang);
  if (params.provider) out.wallet = t(lang, (forAdmin ? 'admin.w_' : 'site.w_') + params.provider);
  if (params.bank) out.bank = BANK_CODES.includes(params.bank) ? t(lang, 'site.bk_' + params.bank) : params.bank;
  if (params.userHidden) out.user = t(lang, 'admin.nameHidden');   /* an admin selling: only the owner sees who */
  if (params.fake) out.reason = t(lang, 'notify.fakeReceipt') + (params.reason ? ': ' + params.reason : '');
  return out;
};
/* the button opens the site, or a place in it (#support) */
const tellUser = (u, kind, params, hash) => {
  if (!u || !tgm.enabled) return;
  const text = t(u.lang, 'notify.' + kind, fill(u.lang, params));
  const site = SITE_URL();
  return tgm.say(u.tg_id, text, site ? {inline_keyboard: [[{text: t(u.lang, 'bot.openBtn'), url: site + (hash ? '/#' + hash : '')}]]} : null);
};
const adminIdsEnv = provider => {
  const ids = [];
  if ((!provider || provider === 'dc') && process.env.ADMIN_DC) ids.push(String(process.env.ADMIN_DC).trim());
  if ((!provider || provider === 'alif') && process.env.ADMIN_ALIF) ids.push(String(process.env.ADMIN_ALIF).trim());
  return [...new Set(ids)].filter(x => /^-?\d+$/.test(x)).map(Number);
};
/* everyone who looks after this balance: from the settings, the owner (who sees everything), and those added in the panel
   (admins with all rights are told about everything) */
const adminIds = async provider => {
  const ids = new Set(adminIdsEnv(provider));   /* Telegram IDs as numbers, so nobody is told twice */
  const own = String(process.env.ADMIN_ID || '').trim();
  if (/^-?\d+$/.test(own)) ids.add(Number(own));
  const roles = provider ? [provider, 'full'] : ['full', 'dc', 'alif', 'market'];
  for (const r of (await db.get().query("SELECT DISTINCT u.tg_id FROM admin_roles a JOIN users u ON u.id = a.user_id WHERE a.role = ANY(string_to_array($1, ',')) AND NOT u.blocked", [roles.join(',')])).rows) ids.add(Number(r.tg_id));
  return [...ids];
};
/* admins are told in their own language, with a button to the panel; forOwner: what the owner alone is told instead */
const tellAdmins = async (provider, kind, params, hash, forOwner) => {
  if (!tgm.enabled) return;
  const own = String(process.env.ADMIN_ID || '').trim();
  for (const tgId of await adminIds(provider)) {
    const a = (await db.get().query('SELECT lang FROM users WHERE tg_id = $1', [tgId])).rows[0];
    const L = a ? a.lang : 'tg';
    const site = SITE_URL();
    const p = forOwner && String(tgId) === own ? forOwner : params;
    await tgm.say(tgId, t(L, 'notify.' + kind, fill(L, p, true)), site ? {inline_keyboard: [[{text: t(L, 'notify.openPanel'), url: site + '/admin' + (hash ? '#' + hash : '')}]]} : null);
  }
};
const logAdmin = (x, admin, roles, action, type, id, details = {}) =>
  x.query('INSERT INTO admin_actions (admin_id, roles, action, target_type, target_id, details) VALUES ($1, $2, $3, $4, $5, $6)', [admin.id, roles.join(','), action, type, id, details]);
const runAfter = async list => { for (const f of list) { try { await f(); } catch (e) { console.error('after-commit: ' + e.message); } } };

/* ---------- files: pictures only, checked by their first bytes, at most 2.5 MB ---------- */
const MAGIC = [['image/jpeg', b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff], ['image/png', b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['image/webp', b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP']];
const sniff = b => { for (const [mime, test] of MAGIC) if (b.length > 12 && test(b)) return mime; return null; };
const FILE_BACKUP_CHAT = () => String(process.env.BACKUP_CHAT_ID || '').trim();
const saveFile = async (owner, purpose, buf) => {
  const mime = sniff(buf);
  if (!mime) fail(415, 'not_image');
  const key = crypto.randomBytes(18).toString('base64url');
  const f = (await db.get().query('INSERT INTO files (key, owner_id, purpose, mime, size, sha256, data) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, key',
    [key, owner, purpose, mime, buf.length, crypto.createHash('sha256').update(buf).digest('hex'), buf])).rows[0];
  /* its own copy in the backup channel, so a restore brings the picture back too */
  if (tgm.enabled && FILE_BACKUP_CHAT()) {
    const fd = new FormData();
    fd.append('chat_id', FILE_BACKUP_CHAT()); fd.append('disable_notification', 'true'); fd.append('caption', 'file ' + f.id + ' · ' + purpose);
    fd.append('document', new Blob([buf], {type: mime}), key + '.' + mime.split('/')[1]);
    tgm.callForm('sendDocument', fd).then(m => db.get().query('UPDATE files SET tg_file_id = $2 WHERE id = $1', [f.id, m.document.file_id]))
      .catch(e => console.error('file copy to Telegram: ' + e.message));
  }
  return f;
};
const fileOf = async (key, cols = 'id, key, owner_id, purpose, mime, size') => (await db.get().query('SELECT ' + cols + ' FROM files WHERE key = $1', [key])).rows[0] || null;
const sendFile = async (res, key, head) => {
  const f = await fileOf(key, 'mime, data');
  res.writeHead(200, {...head, 'Content-Type': f.mime, 'Content-Length': f.data.length, 'Cache-Control': 'private, max-age=86400'});
  res.end(f.data);
};

/* ---------- reading wallets ---------- */
const walletsOf = async uid => {
  const p = db.get();
  const rows = (await p.query("SELECT provider, balance FROM wallets WHERE user_id = $1 AND kind = 'user'", [uid])).rows;
  const pend = (await p.query("SELECT provider, sum(amount)::bigint AS s, count(*)::int AS n FROM withdrawals WHERE user_id = $1 AND status = 'pending' GROUP BY provider", [uid])).rows;
  const dep = (await p.query("SELECT provider, sum(amount)::bigint AS s, count(*)::int AS n FROM deposits WHERE user_id = $1 AND status = 'pending' GROUP BY provider", [uid])).rows;
  const held = await heldOf(uid);
  return PROVIDERS.map(pr => ({
    provider: pr,
    balance: (rows.find(r => r.provider === pr) || {balance: 0}).balance,
    withdrawing: +((pend.find(r => r.provider === pr) || {}).s || 0),
    depositing: +((dep.find(r => r.provider === pr) || {}).s || 0),
    held: held[pr] || 0
  }));
};
let heldOf = async () => ({});   /* the market stage tells how much is held in deals */
const setHeldOf = fn => { heldOf = fn; };

const pubDeposit = d => ({id: d.id, provider: d.provider, amount: d.amount, credited: d.credited, status: d.status, payer_ref: d.payer_ref, comment: d.comment || '',
  reject_reason: d.reject_reason, fake: !!d.fake, created_at: d.created_at, decided_at: d.decided_at, receipt: d.receipt_key || null});
const pubWithdrawal = w => ({id: w.id, provider: w.provider, amount: w.amount, status: w.status, card: '•••• ' + w.card_number.slice(-4), card_holder: w.card_holder, card_bank: w.card_bank || null,
  sale_id: w.sale_id, paid_ref: w.paid_ref, reject_reason: w.reject_reason, created_at: w.created_at, decided_at: w.decided_at});
const idemOk = s => typeof s === 'string' && /^[\w-]{8,80}$/.test(s);
const cleanText = (s, max) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
/* the banks of Tajikistan whose cards people get money on (anything else is typed in by hand) */
const BANK_CODES = ['dc', 'alif', 'amonat', 'eskhata', 'orien', 'spitamen', 'humo', 'imon', 'arvand', 'ibt', 'commerce', 'aktiv', 'vasl', 'freedom', 'rushd', 'icb', 'tijorat'];
/* "•••• 5678": which number the money was sent to */
const cardLabel = a => '•••• ' + String(a.number).slice(-4);

/* ---------- top-ups ---------- */
const createDeposit = async (u, b) => {
  const provider = b.provider, amount = b.amount;
  if (!PROVIDERS.includes(provider)) fail(400, 'bad_provider');
  if (!isAmount(amount)) fail(400, 'bad_amount', {min: MIN_AMOUNT, max: MAX_AMOUNT});
  if (!idemOk(b.idem)) fail(400, 'bad_idem');
  const p = db.get();
  const old = (await p.query('SELECT d.*, f.key AS receipt_key FROM deposits d LEFT JOIN files f ON f.id = d.receipt_file WHERE d.user_id = $1 AND d.idem_key = $2', [u.id, b.idem])).rows[0];
  if (old) return {deposit: pubDeposit(old), repeated: true};
  /* the number may have just been replaced by the admin while the person was paying to it: the money still went
     to the admin's card, and the admin checks it in the bank anyway, so the request is taken */
  const acc = (await p.query("SELECT id, number FROM payment_accounts WHERE id = $1 AND owner = 'site' AND provider = $2", [+b.account_id || 0, provider])).rows[0];
  if (!acc) fail(400, 'bad_account');
  const file = b.receipt ? await fileOf(String(b.receipt)) : null;
  if (!file || file.owner_id !== u.id || file.purpose !== 'receipt') fail(400, 'need_receipt');
  const open = (await p.query("SELECT count(*)::int AS n FROM deposits WHERE user_id = $1 AND status = 'pending'", [u.id])).rows[0].n;
  if (open >= 5) fail(429, 'too_many_pending');
  let d;
  try {
    d = (await p.query('INSERT INTO deposits (user_id, provider, amount, account_id, payer_ref, receipt_file, idem_key, comment) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *',
      [u.id, provider, amount, acc.id, cleanText(b.payer_ref, 120) || null, file.id, b.idem, cleanText(b.comment, 500) || null])).rows[0];
  } catch (e) {
    if (e.code !== '23505') throw e;   /* the same request twice at the same moment */
    d = (await p.query('SELECT * FROM deposits WHERE user_id = $1 AND idem_key = $2', [u.id, b.idem])).rows[0];
    return {deposit: pubDeposit({...d, receipt_key: file.key}), repeated: true};
  }
  auth.audit(u.id, 'deposit.request', null, {id: d.id, provider, amount});
  tellAdmins(provider, 'adminDeposit', {id: d.id, amount, provider, user: u.name + ' (' + u.id + ')', code: u.id, card: cardLabel(acc), note: d.comment ? '\n💬 ' + d.comment : ''}, 'deposit/' + d.id).catch(e => console.error('admin notice: ' + e.message));
  return {deposit: pubDeposit({...d, receipt_key: file.key})};
};

/* the money in a wallet before a withdrawal, newest first, until it covers the amount: sales, top-ups, refunds */
/* hc (who is hidden from this viewer): the deals of an admin (not the owner) stay with the owner; another admin sees only
   that the money came from a sale or a refund, and no admin's name on the other side */
const sourcesOf = async (w, hc, viewerId) => {
  const p = db.get();
  const rows = (await p.query(`SELECT e.amount, t.kind, t.ref_id, t.created_at FROM ledger_entries e
      JOIN wallets wl ON wl.id = e.wallet_id JOIN ledger_tx t ON t.id = e.tx_id
      WHERE wl.user_id = $1 AND wl.provider = $2 AND wl.kind = 'user' AND e.amount > 0 AND t.id < $3
      ORDER BY t.id DESC LIMIT 40`, [w.user_id, w.provider, w.hold_tx])).rows;
  const out = []; let sum = 0;
  for (const r of rows) { out.push({kind: r.kind, ref: r.ref_id, amount: r.amount, at: r.created_at}); sum += r.amount; if (sum >= w.amount) break; }
  const deals = out.filter(s => s.kind === 'escrow_release' || s.kind === 'escrow_refund').map(s => s.ref);
  if (deals.length) {
    const info = new Map((await p.query(`SELECT pu.id, pu.listing_id, pu.seller_id, pu.buyer_id, b.name AS buyer, s.name AS seller FROM purchases pu
      JOIN users b ON b.id = pu.buyer_id JOIN users s ON s.id = pu.seller_id WHERE pu.id = ANY(string_to_array($1, ','))`, [deals.join(',')])).rows.map(r => [r.id, r]));
    const hides = id => !!hc && auth.hidesName(hc, id, viewerId);
    for (const s of out) {
      const i = info.get(s.ref);
      if (!i) continue;
      if (hides(w.user_id)) { s.ref = null; s.hidden = true; continue; }   /* an admin's own deal: which one, only the owner sees */
      s.listing_id = i.listing_id;
      const other = s.kind === 'escrow_release' ? i.buyer_id : i.seller_id;
      if (hides(other)) Object.assign(s, {other: null, other_hidden: true});
      else s.other = s.kind === 'escrow_release' ? i.buyer : i.seller;
    }
  }
  return out;
};

const approveDeposit = async (admin, roles, b) => {
  const after = [];
  const out = await db.get().tx(async x => {
    const d = await x.one('SELECT * FROM deposits WHERE id = $1 FOR UPDATE', [String(b.id || '')]);
    if (!d) fail(404, 'not_found');
    if (!roles.includes(d.provider)) fail(403, 'not_your_wallet');
    if (d.status !== 'pending') fail(409, 'already_decided', {status: d.status});
    const credited = b.credited === undefined ? d.amount : b.credited;
    if (!isAmount(credited)) fail(400, 'bad_amount');
    const w = await userWallet(x, d.user_id, d.provider);
    const txId = await post(x, {kind: 'deposit', refType: 'deposit', refId: d.id, idem: 'deposit:' + d.id, actor: admin.id,
      entries: [{wallet: await sysWallet(x, 'clearing', d.provider), provider: d.provider, amount: -credited}, {wallet: w.id, provider: d.provider, amount: credited}]});
    const r = await x.one("UPDATE deposits SET status = 'approved', credited = $2, decided_by = $3, decided_at = now(), ledger_tx = $4 WHERE id = $1 RETURNING *", [d.id, credited, admin.id, txId]);
    await logAdmin(x, admin, roles, 'deposit.approve', 'deposit', d.id, {amount: d.amount, credited, note: cleanText(b.note, 200) || undefined});
    after.push(await notify(x, d.user_id, credited === d.amount ? 'depositOk' : 'depositPartial', {id: d.id, amount: d.amount, credited, provider: d.provider}));
    return r;
  });
  await runAfter(after);
  return {deposit: pubDeposit(out)};
};

/* a top-up rejected as a fake receipt (fake): the first time the person is warned; the second time (counted since the last
   unblock) the account is blocked by itself. The owner is never blocked this way */
const FAKE_LIMIT = 2;
let onBlock = async () => {};   /* the market stage: the blocked seller's unpaid chats close */
const fakesOf = async (x, u) => (await x.one("SELECT count(*)::int AS n FROM deposits WHERE user_id = $1 AND fake AND decided_at > coalesce($2::timestamptz, '-infinity')", [u.id, u.unblocked_at])).n;
const rejectDeposit = async (admin, roles, b) => {
  const fake = b.fake === true;
  const reason = cleanText(b.reason, 300);
  if (!fake && reason.length < 3) fail(400, 'need_reason');   /* "fake receipt" is the reason itself */
  const after = [];
  let blocked = false, fakes = 0;
  const out = await db.get().tx(async x => {
    const d = await x.one('SELECT * FROM deposits WHERE id = $1 FOR UPDATE', [String(b.id || '')]);
    if (!d) fail(404, 'not_found');
    if (!roles.includes(d.provider)) fail(403, 'not_your_wallet');
    if (d.status !== 'pending') fail(409, 'already_decided', {status: d.status});
    const r = await x.one("UPDATE deposits SET status = 'rejected', reject_reason = $2, decided_by = $3, decided_at = now(), fake = $4 WHERE id = $1 RETURNING *", [d.id, reason || null, admin.id, fake]);
    await logAdmin(x, admin, roles, 'deposit.reject', 'deposit', d.id, fake ? {reason, fake} : {reason});
    after.push(await notify(x, d.user_id, 'depositNo', {id: d.id, amount: d.amount, provider: d.provider, reason, fake}));
    if (fake) {
      const u = await x.one('SELECT * FROM users WHERE id = $1 FOR UPDATE', [d.user_id]);
      fakes = await fakesOf(x, u);
      if (fakes >= FAKE_LIMIT && !u.blocked && !auth.isOwner(u)) {
        await x.query("UPDATE users SET blocked = true, blocked_at = now(), blocked_reason = 'fake_receipts' WHERE id = $1", [u.id]);
        await x.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);   /* signed out everywhere at once */
        await logAdmin(x, admin, roles, 'user.block', 'user', u.id, {auto: true, fakes, deposit: d.id});
        await onBlock(x, u.id, after);
        after.push(await notify(x, u.id, 'blockedFake', {n: fakes}));
        blocked = true;
      } else if (!u.blocked && !auth.isOwner(u)) after.push(await notify(x, u.id, 'fakeWarn', {n: fakes, max: FAKE_LIMIT}));
    }
    return r;
  });
  await runAfter(after);
  if (blocked) {
    const u = (await db.get().query('SELECT id, name FROM users WHERE id = $1', [out.user_id])).rows[0];
    tellAdmins(null, 'adminBlocked', {user: u.name + ' (' + u.id + ')', n: fakes}, 'user/' + u.id).catch(e => console.error('admin notice: ' + e.message));
  }
  return {deposit: pubDeposit(out), fakes, blocked};
};
/* the owner or an admin with all rights lifts a block; fake receipts are counted again from now */
const unblockUser = async (admin, roles, b) => {
  const after = [];
  const u = await db.get().tx(async x => {
    const r = await x.one('UPDATE users SET blocked = false, unblocked_at = now() WHERE id = $1 AND blocked RETURNING *', [String(b.id || '')]);
    if (!r) fail(409, 'not_blocked');
    await logAdmin(x, admin, roles, 'user.unblock', 'user', r.id, {was: r.blocked_reason || null});
    after.push(await notify(x, r.id, 'unblocked', {}));
    return r;
  });
  await runAfter(after);
  return {user: {id: u.id, blocked: false}};
};

/* ---------- withdrawals ---------- */
let saleCheck = async () => null;   /* the market stage checks a sale the withdrawal points to */
const setSaleCheck = fn => { saleCheck = fn; };
const createWithdrawal = async (u, b) => {
  const provider = b.provider, amount = b.amount;
  if (!PROVIDERS.includes(provider)) fail(400, 'bad_provider');
  if (!isAmount(amount)) fail(400, 'bad_amount', {min: MIN_AMOUNT, max: MAX_AMOUNT});
  if (!idemOk(b.idem)) fail(400, 'bad_idem');
  const card = String(b.card_number || '').replace(/\D/g, ''), holder = cleanText(b.card_holder, 80), bank = cleanText(b.card_bank, 40);
  if (bank.length < 2) fail(400, 'bad_bank');
  if (!/^\d{9,19}$/.test(card)) fail(400, 'bad_card');
  if (holder.length < 2) fail(400, 'bad_holder');
  const sale = b.sale_id ? await saleCheck(u.id, String(b.sale_id), provider) : null;
  if (b.sale_id && !sale) fail(400, 'bad_sale');
  const p = db.get();
  const old = (await p.query('SELECT * FROM withdrawals WHERE user_id = $1 AND idem_key = $2', [u.id, b.idem])).rows[0];
  if (old) return {withdrawal: pubWithdrawal(old), repeated: true};
  let w;
  try {
    w = await p.tx(async x => {
      const uw = await userWallet(x, u.id, provider);
      const id = (await x.one("SELECT 'W-' || lpad(nextval('withdrawal_no')::text, 6, '0') AS id")).id;
      const txId = await post(x, {kind: 'withdrawal_hold', refType: 'withdrawal', refId: id, idem: 'withdrawal:' + u.id + ':' + b.idem, actor: u.id,
        entries: [{wallet: uw.id, provider, amount: -amount}, {wallet: await sysWallet(x, 'payout', provider), provider, amount}]});
      const r = await x.one('INSERT INTO withdrawals (id, user_id, provider, amount, card_number, card_holder, card_bank, sale_id, idem_key, hold_tx) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *',
        [id, u.id, provider, amount, card, holder, bank, sale ? sale.id : null, b.idem, txId]);
      if (b.remember) {
        await x.query("UPDATE payment_accounts SET holder = $4, bank = $5 WHERE owner = 'user' AND user_id = $1 AND provider = $2 AND number = $3 AND active", [u.id, provider, card, holder, bank]);
        await x.query("INSERT INTO payment_accounts (owner, user_id, provider, number, holder, bank, created_by) SELECT 'user', $1, $2, $3, $4, $5, $1 WHERE NOT EXISTS (SELECT 1 FROM payment_accounts WHERE owner = 'user' AND user_id = $1 AND provider = $2 AND number = $3 AND active)",
          [u.id, provider, card, holder, bank]);
      }
      return r;
    });
  } catch (e) {
    if (e.code !== '23505') throw e;   /* the same request twice at the same moment: the first one stands */
    const r = (await p.query('SELECT * FROM withdrawals WHERE user_id = $1 AND idem_key = $2', [u.id, b.idem])).rows[0];
    if (!r) throw e;
    return {withdrawal: pubWithdrawal(r), repeated: true};
  }
  auth.audit(u.id, 'withdrawal.request', null, {id: w.id, provider, amount});
  tellAdmins(provider, 'adminWithdrawal', {id: w.id, amount, provider, bank, card: '•••• ' + card.slice(-4), user: u.name + ' (' + u.id + ')'}, 'withdrawal/' + w.id).catch(e => console.error('admin notice: ' + e.message));
  return {withdrawal: pubWithdrawal(w)};
};

/* back to the person's wallet: their own cancel, or the admin's refusal */
const releaseWithdrawal = async (x, w, status, actor, reason) => {
  const uw = await userWallet(x, w.user_id, w.provider);
  const txId = await post(x, {kind: 'withdrawal_return', refType: 'withdrawal', refId: w.id, idem: 'withdrawal-end:' + w.id, actor,
    entries: [{wallet: await sysWallet(x, 'payout', w.provider), provider: w.provider, amount: -w.amount}, {wallet: uw.id, provider: w.provider, amount: w.amount}]});
  return x.one('UPDATE withdrawals SET status = $2, final_tx = $3, reject_reason = $4, decided_by = $5, decided_at = now() WHERE id = $1 RETURNING *',
    [w.id, status, txId, reason || null, actor === w.user_id ? null : actor]);
};
const cancelWithdrawal = async (u, b) => {
  const out = await db.get().tx(async x => {
    const w = await x.one('SELECT * FROM withdrawals WHERE id = $1 AND user_id = $2 FOR UPDATE', [String(b.id || ''), u.id]);
    if (!w) fail(404, 'not_found');
    if (w.status !== 'pending') fail(409, 'already_decided', {status: w.status});
    return releaseWithdrawal(x, w, 'cancelled', u.id, null);
  });
  auth.audit(u.id, 'withdrawal.cancel', null, {id: out.id});
  return {withdrawal: pubWithdrawal(out)};
};
const paidWithdrawal = async (admin, roles, b) => {
  const ref = cleanText(b.paid_ref, 120);
  if (ref.length < 3) fail(400, 'need_paid_ref');
  const after = [];
  const out = await db.get().tx(async x => {
    const w = await x.one('SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE', [String(b.id || '')]);
    if (!w) fail(404, 'not_found');
    if (!roles.includes(w.provider)) fail(403, 'not_your_wallet');
    if (w.status !== 'pending') fail(409, 'already_decided', {status: w.status});
    const txId = await post(x, {kind: 'withdrawal_paid', refType: 'withdrawal', refId: w.id, idem: 'withdrawal-end:' + w.id, actor: admin.id,
      entries: [{wallet: await sysWallet(x, 'payout', w.provider), provider: w.provider, amount: -w.amount}, {wallet: await sysWallet(x, 'clearing', w.provider), provider: w.provider, amount: w.amount}]});
    const r = await x.one("UPDATE withdrawals SET status = 'paid', final_tx = $2, paid_ref = $3, decided_by = $4, decided_at = now() WHERE id = $1 RETURNING *", [w.id, txId, ref, admin.id]);
    await logAdmin(x, admin, roles, 'withdrawal.paid', 'withdrawal', w.id, {amount: w.amount, card: '•••• ' + w.card_number.slice(-4), paid_ref: ref});
    after.push(await notify(x, w.user_id, 'withdrawalPaid', {id: w.id, amount: w.amount, provider: w.provider, card: w.card_number.slice(-4)}));
    return r;
  });
  await runAfter(after);
  return {withdrawal: pubWithdrawal(out)};
};
const rejectWithdrawal = async (admin, roles, b) => {
  const reason = cleanText(b.reason, 300);
  if (reason.length < 3) fail(400, 'need_reason');
  const after = [];
  const out = await db.get().tx(async x => {
    const w = await x.one('SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE', [String(b.id || '')]);
    if (!w) fail(404, 'not_found');
    if (!roles.includes(w.provider)) fail(403, 'not_your_wallet');
    if (w.status !== 'pending') fail(409, 'already_decided', {status: w.status});
    const r = await releaseWithdrawal(x, w, 'rejected', admin.id, reason);
    await logAdmin(x, admin, roles, 'withdrawal.reject', 'withdrawal', w.id, {amount: w.amount, reason});
    after.push(await notify(x, w.user_id, 'withdrawalNo', {id: w.id, amount: w.amount, provider: w.provider, reason}));
    return r;
  });
  await runAfter(after);
  return {withdrawal: pubWithdrawal(out)};
};

/* withdrawals still waiting after 24 hours: the person is told once, and the admin is reminded */
const lateWithdrawals = async () => {
  try {
    const list = (await db.get().query("UPDATE withdrawals SET late_notified_at = now() WHERE status = 'pending' AND late_notified_at IS NULL AND created_at < now() - ($1 || ' milliseconds')::interval RETURNING *",
      [String(LATE_MS)])).rows;
    for (const w of list) {
      const after = [];
      await db.get().tx(async x => { after.push(await notify(x, w.user_id, 'withdrawalLate', {id: w.id, amount: w.amount, provider: w.provider})); });
      await runAfter(after);
      await tellAdmins(w.provider, 'adminWithdrawalLate', {id: w.id, amount: w.amount, provider: w.provider}, 'withdrawal/' + w.id);
    }
  } catch (e) { console.error('late withdrawals: ' + e.message); }
};

/* ---------- the daily check: every balance equals its ledger, and each wallet type sums to zero ---------- */
const reconcile = async () => {
  const p = db.get();
  const off = (await p.query('SELECT w.id, w.kind, w.provider, w.user_id, w.balance, coalesce(sum(e.amount), 0)::bigint AS ledger FROM wallets w LEFT JOIN ledger_entries e ON e.wallet_id = w.id GROUP BY w.id HAVING w.balance <> coalesce(sum(e.amount), 0)')).rows;
  const sums = (await p.query('SELECT provider, sum(balance)::bigint AS total FROM wallets GROUP BY provider')).rows;
  const ok = !off.length && sums.every(r => +r.total === 0);
  return {ok, off, sums, at: new Date().toISOString()};
};
const dailyReconcile = async () => {
  try {
    const r = await reconcile();
    await db.get().query("INSERT INTO settings (key, value, updated_at) VALUES ('last_reconcile', $1, now()) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()", [r]);
    if (!r.ok) {
      console.error('LEDGER CHECK FAILED', JSON.stringify(r));
      auth.audit(null, 'ledger.mismatch', null, r);
      await tellAdmins(null, 'adminLedgerBad', {});
    }
  } catch (e) { console.error('ledger check: ' + e.message); }
};

/* totals for the admin panel: how much real money each admin should hold */
const totals = async () => {
  const rows = (await db.get().query("SELECT provider, kind, sum(balance)::bigint AS s FROM wallets GROUP BY provider, kind")).rows;
  const out = {};
  for (const pr of PROVIDERS) {
    const g = k => +((rows.find(r => r.provider === pr && r.kind === k) || {}).s || 0);
    out[pr] = {bank: -g('clearing'), users: g('user'), escrow: g('escrow'), fees: g('fees'), payout: g('payout')};
  }
  return out;
};

/* ---------- routes ---------- */
module.exports = function plug({userRoute, adminRoute, readBody, API_HEAD}) {
  const wrap = fn => async c => {
    try { return await fn(c); }
    catch (e) { if (e instanceof ApiError) return [e.status, {error: e.code, ...(e.extra || {})}]; throw e; }
  };
  const pick = (roles, want) => (want && PROVIDERS.includes(want) ? [want].filter(p => roles.includes(p)) : roles.filter(p => PROVIDERS.includes(p)));

  /* pictures: raw bytes in, a key out */
  userRoute('POST /api/files', {auth: true, raw: true}, wrap(async c => {
    const purpose = c.url.searchParams.get('purpose');
    if (!['receipt', 'listing', 'chat'].includes(purpose)) fail(400, 'bad_purpose');
    if (auth.tooMany('upload ' + c.user.id, 60, 60 * 6e4)) fail(429, 'too_many');
    const buf = await readBody(c.req, 2600000);
    if (!buf.length) fail(400, 'empty');
    const f = await saveFile(c.user.id, purpose, buf);
    return [200, {key: f.key}];
  }));
  userRoute('GET /api/file', {auth: true}, wrap(async c => {
    const key = c.url.searchParams.get('key') || '', f = await fileOf(key);
    if (!f || !(await canSee(c.user, f))) fail(404, 'not_found');
    await sendFile(c.res, key, API_HEAD);
  }));
  adminRoute('GET /api/admin/file', {role: 'any'}, wrap(async c => {
    const key = c.url.searchParams.get('key') || '', f = await fileOf(key);
    if (!f) fail(404, 'not_found');
    await sendFile(c.res, key, API_HEAD);
  }));

  userRoute('GET /api/wallets', {auth: true}, wrap(async c => {
    const p = db.get();
    const accounts = (await p.query("SELECT id, provider, number, holder, note FROM payment_accounts WHERE owner = 'site' AND active ORDER BY id")).rows;
    const cards = (await p.query("SELECT id, provider, number, holder, bank FROM payment_accounts WHERE owner = 'user' AND user_id = $1 AND active ORDER BY id DESC", [c.user.id])).rows;
    return [200, {wallets: await walletsOf(c.user.id), accounts, cards, limits: {min: MIN_AMOUNT, max: MAX_AMOUNT}}];
  }));
  userRoute('GET /api/wallets/history', {auth: true}, wrap(async c => {
    const before = +c.url.searchParams.get('before') || null;
    const rows = (await db.get().query(`SELECT e.id, w.provider, e.amount, e.balance_after, t.kind, t.ref_type, t.ref_id, t.created_at
      FROM ledger_entries e JOIN wallets w ON w.id = e.wallet_id JOIN ledger_tx t ON t.id = e.tx_id
      WHERE w.user_id = $1 AND w.kind = 'user' AND ($2::bigint IS NULL OR e.id < $2) ORDER BY e.id DESC LIMIT 50`, [c.user.id, before])).rows;
    return [200, {items: rows}];
  }));
  userRoute('GET /api/deposits', {auth: true}, wrap(async c => {
    const rows = (await db.get().query('SELECT d.*, f.key AS receipt_key FROM deposits d LEFT JOIN files f ON f.id = d.receipt_file WHERE d.user_id = $1 ORDER BY d.created_at DESC LIMIT 50', [c.user.id])).rows;
    return [200, {items: rows.map(pubDeposit)}];
  }));
  userRoute('POST /api/deposits', {auth: true}, wrap(async c => {
    if (auth.tooMany('deposit ' + c.user.id, 20, 60 * 6e4)) fail(429, 'too_many');
    return [200, await createDeposit(c.user, c.body)];
  }));
  userRoute('GET /api/withdrawals', {auth: true}, wrap(async c => {
    const rows = (await db.get().query('SELECT * FROM withdrawals WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [c.user.id])).rows;
    return [200, {items: rows.map(pubWithdrawal)}];
  }));
  userRoute('POST /api/withdrawals', {auth: true}, wrap(async c => {
    if (auth.tooMany('withdraw ' + c.user.id, 20, 60 * 6e4)) fail(429, 'too_many');
    return [200, await createWithdrawal(c.user, c.body)];
  }));
  userRoute('POST /api/withdrawals/cancel', {auth: true}, wrap(async c => [200, await cancelWithdrawal(c.user, c.body)]));
  userRoute('POST /api/cards/delete', {auth: true}, wrap(async c => {
    await db.get().query("UPDATE payment_accounts SET active = false WHERE id = $1 AND owner = 'user' AND user_id = $2", [+c.body.id || 0, c.user.id]);
    return [200, {done: true}];
  }));
  userRoute('GET /api/notifications', {auth: true}, wrap(async c => {
    const p = db.get();
    const items = (await p.query('SELECT id, kind, params, read_at, created_at FROM notifications WHERE user_id = $1 ORDER BY id DESC LIMIT 50', [c.user.id])).rows;
    const unread = (await p.query('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL', [c.user.id])).rows[0].n;
    return [200, {items, unread}];
  }));
  userRoute('POST /api/notifications/read', {auth: true}, wrap(async c => {
    await db.get().query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL AND id <= $2', [c.user.id, +c.body.upTo || 0]);
    return [200, {done: true}];
  }));

  /* ---------- admin ---------- */
  adminRoute('GET /api/admin/deposits', {role: 'any'}, wrap(async c => {
    const provs = pick(c.roles, c.url.searchParams.get('provider')), status = c.url.searchParams.get('status') || 'pending';
    const rows = (await db.get().query(`SELECT d.*, f.key AS receipt_key, u.name AS user_name, u.tg_username, u.blocked AS user_blocked, a.number AS account_number, a.holder AS account_holder, dd.name AS decided_name,
      (SELECT count(*)::int FROM deposits z WHERE z.user_id = d.user_id AND z.fake AND z.decided_at > coalesce(u.unblocked_at, '-infinity')) AS user_fakes
      FROM deposits d JOIN users u ON u.id = d.user_id LEFT JOIN files f ON f.id = d.receipt_file LEFT JOIN payment_accounts a ON a.id = d.account_id LEFT JOIN users dd ON dd.id = d.decided_by
      WHERE d.provider = ANY(string_to_array($1, ',')) AND ($2 = 'all' OR d.status = $2) ORDER BY d.created_at ${status === 'pending' ? 'ASC' : 'DESC'} LIMIT 100`, [provs.join(','), status])).rows;
    return [200, {items: rows.map(d => ({...pubDeposit(d), user_id: d.user_id, user_name: d.user_name, user_tg: d.tg_username, account: d.account_number, account_holder: d.account_holder, decided_by: d.decided_name,
      user_fakes: d.user_fakes, user_blocked: d.user_blocked, fake_limit: FAKE_LIMIT}))}];
  }));
  adminRoute('POST /api/admin/deposits/approve', {role: 'any'}, wrap(async c => [200, await approveDeposit(c.admin, c.roles, c.body)]));
  adminRoute('POST /api/admin/deposits/reject', {role: 'any'}, wrap(async c => [200, await rejectDeposit(c.admin, c.roles, c.body)]));
  adminRoute('POST /api/admin/users/unblock', {role: 'manage'}, wrap(async c => [200, await unblockUser(c.admin, c.roles, c.body)]));
  adminRoute('GET /api/admin/withdrawals', {role: 'any'}, wrap(async c => {
    const provs = pick(c.roles, c.url.searchParams.get('provider')), status = c.url.searchParams.get('status') || 'pending';
    const rows = (await db.get().query(`SELECT w.*, u.name AS user_name, u.tg_username, dd.name AS decided_name
      FROM withdrawals w JOIN users u ON u.id = w.user_id LEFT JOIN users dd ON dd.id = w.decided_by
      WHERE w.provider = ANY(string_to_array($1, ',')) AND ($2 = 'all' OR w.status = $2) ORDER BY w.created_at ${status === 'pending' ? 'ASC' : 'DESC'} LIMIT 100`, [provs.join(','), status])).rows;
    const saleDates = await saleDatesOf(rows.map(r => r.sale_id).filter(Boolean));
    /* the admin sees the full card number: they need it to send the money; and where the money came from,
       with the deal chats of the sales, so they can check the sale went well before paying */
    const hc = await auth.hideCtx(c.admin);
    const items = [];
    for (const w of rows) {
      const x = {...pubWithdrawal(w), card: w.card_number, user_id: w.user_id, user_name: w.user_name, user_tg: w.tg_username, decided_by: w.decided_name,
        sale_date: saleDates[w.sale_id] || null, late: w.status === 'pending' && Date.now() - +new Date(w.created_at) > LATE_MS, sources: await sourcesOf(w, hc, c.admin.id)};
      if (w.sale_id && auth.hidesName(hc, w.user_id, c.admin.id)) Object.assign(x, {sale_id: null, sale_date: null, sale_hidden: true});
      items.push(x);
    }
    return [200, {items}];
  }));
  adminRoute('POST /api/admin/withdrawals/paid', {role: 'any'}, wrap(async c => [200, await paidWithdrawal(c.admin, c.roles, c.body)]));
  adminRoute('POST /api/admin/withdrawals/reject', {role: 'any'}, wrap(async c => [200, await rejectWithdrawal(c.admin, c.roles, c.body)]));

  adminRoute('GET /api/admin/accounts', {role: 'any'}, wrap(async c => {
    const rows = (await db.get().query("SELECT id, provider, number, holder, note, active, created_at FROM payment_accounts WHERE owner = 'site' ORDER BY active DESC, id DESC")).rows;
    return [200, {items: rows.map(r => ({...r, mine: c.roles.includes(r.provider)}))}];
  }));
  adminRoute('POST /api/admin/accounts', {role: 'any'}, wrap(async c => {
    const b = c.body, number = String(b.number || '').replace(/\D/g, ''), holder = cleanText(b.holder, 80);
    if (!PROVIDERS.includes(b.provider) || !c.roles.includes(b.provider)) fail(403, 'not_your_wallet');
    if (!/^\d{9,19}$/.test(number)) fail(400, 'bad_card');
    if (holder.length < 2) fail(400, 'bad_holder');
    const r = await db.get().tx(async x => {
      /* one number per balance: the new one takes the place of the old */
      const old = await x.many("UPDATE payment_accounts SET active = false WHERE owner = 'site' AND provider = $1 AND active RETURNING id", [b.provider]);
      const a = await x.one("INSERT INTO payment_accounts (owner, provider, number, holder, note, created_by) VALUES ('site', $1, $2, $3, $4, $5) RETURNING *",
        [b.provider, number, holder, cleanText(b.note, 200) || null, c.admin.id]);
      await logAdmin(x, c.admin, c.roles, 'account.add', 'payment_account', String(a.id), {provider: b.provider, number: '•••• ' + number.slice(-4), replaced: old.map(r => String(r.id))});
      return a;
    });
    return [200, {account: r}];
  }));
  adminRoute('POST /api/admin/accounts/disable', {role: 'any'}, wrap(async c => {
    const r = await db.get().tx(async x => {
      const a = await x.one("SELECT * FROM payment_accounts WHERE id = $1 AND owner = 'site' FOR UPDATE", [+c.body.id || 0]);
      if (!a) fail(404, 'not_found');
      if (!c.roles.includes(a.provider)) fail(403, 'not_your_wallet');
      await x.query('UPDATE payment_accounts SET active = false WHERE id = $1', [a.id]);
      await logAdmin(x, c.admin, c.roles, 'account.disable', 'payment_account', String(a.id), {provider: a.provider});
      return {done: true};
    });
    return [200, r];
  }));
  adminRoute('GET /api/admin/overview', {role: 'any'}, wrap(async c => {
    const p = db.get();
    const counts = (await p.query(`SELECT (SELECT count(*) FROM deposits WHERE status = 'pending' AND provider = ANY(string_to_array($1, ',')))::int AS deposits,
      (SELECT count(*) FROM withdrawals WHERE status = 'pending' AND provider = ANY(string_to_array($1, ',')))::int AS withdrawals,
      (SELECT count(*) FROM withdrawals WHERE status = 'pending' AND provider = ANY(string_to_array($1, ',')) AND created_at < now() - interval '24 hours')::int AS late,
      (SELECT count(*) FROM users)::int AS users`, [c.roles.join(',')])).rows[0];
    const s = (await p.query("SELECT key, value, updated_at FROM settings WHERE key IN ('last_backup', 'last_reconcile')")).rows;
    const extra = await overviewExtra(c);
    return [200, {counts: {...counts, ...extra}, totals: await totals(), backup: (s.find(r => r.key === 'last_backup') || {}).value || null,
      ledger: (s.find(r => r.key === 'last_reconcile') || {}).value || null}];
  }));
  adminRoute('POST /api/admin/check-ledger', {role: 'any'}, wrap(async c => {
    const r = await reconcile();
    await db.get().query("INSERT INTO settings (key, value, updated_at) VALUES ('last_reconcile', $1, now()) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()", [r]);
    auth.audit(c.admin.id, 'ledger.check', c.ip, {ok: r.ok});
    return [200, r];
  }));
  adminRoute('GET /api/admin/actions', {role: 'any'}, wrap(async c => {
    const before = +c.url.searchParams.get('before') || null;
    const rows = (await db.get().query('SELECT a.*, u.name AS admin_name FROM admin_actions a JOIN users u ON u.id = a.admin_id WHERE ($1::bigint IS NULL OR a.id < $1) ORDER BY a.id DESC LIMIT 100', [before])).rows;
    return [200, {items: rows}];
  }));
  adminRoute('GET /api/admin/user', {role: 'any'}, wrap(async c => {
    const id = String(c.url.searchParams.get('id') || '').toUpperCase();
    const u = (await db.get().query(`SELECT id, name, tg_username, phone, lang, blocked, blocked_at, blocked_reason, created_at,
      (SELECT count(*)::int FROM deposits z WHERE z.user_id = users.id AND z.fake AND z.decided_at > coalesce(users.unblocked_at, '-infinity')) AS fakes FROM users WHERE id = $1`, [id])).rows[0];
    if (!u) fail(404, 'not_found');
    let ledger = (await db.get().query(`SELECT e.id, w.provider, e.amount, e.balance_after, t.kind, t.ref_id, t.created_at FROM ledger_entries e JOIN wallets w ON w.id = e.wallet_id
      JOIN ledger_tx t ON t.id = e.tx_id WHERE w.user_id = $1 ORDER BY e.id DESC LIMIT 100`, [u.id])).rows;
    /* an admin's (not the owner's) deals: which ones they were, only the owner sees */
    if (auth.hidesName(await auth.hideCtx(c.admin), u.id, c.admin.id)) ledger = ledger.map(e => (/^P-/.test(e.ref_id || '') ? {...e, ref_id: null, hidden: true} : e));
    return [200, {user: {...u, phone: u.phone ? auth.showPhone(u.phone) : null}, wallets: await walletsOf(u.id), ledger}];
  }));

  return {start: () => {
    setInterval(lateWithdrawals, +process.env.LATE_CHECK_MS || 10 * 6e4).unref();
    setTimeout(lateWithdrawals, Math.min(30e3, +process.env.LATE_CHECK_MS || 30e3)).unref();
    setInterval(dailyReconcile, 24 * 3600e3).unref();
    setTimeout(dailyReconcile, 60e3).unref();
  }};
};

/* the market stage plugs in here */
let canSee = async (u, f) => f.owner_id === u.id;
let saleDatesOf = async () => ({});
let overviewExtra = async () => ({});
Object.assign(module.exports, {
  ApiError, fail, PROVIDERS, MIN_AMOUNT, MAX_AMOUNT, isAmount, money, feeOf, post, sysWallet, userWallet, notify, tellAdmins, tellUser, logAdmin, runAfter,
  saveFile, fileOf, sendFile, walletsOf, reconcile, totals, cleanText, idemOk, lateWithdrawals,
  setHeldOf, setSaleCheck, setOnBlock: fn => { onBlock = fn; }, FAKE_LIMIT,
  setCanSee: fn => { canSee = fn; }, setSaleDates: fn => { saleDatesOf = fn; }, setOverviewExtra: fn => { overviewExtra = fn; }
});
