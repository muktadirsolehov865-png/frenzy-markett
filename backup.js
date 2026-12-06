'use strict';
/* Backups in Telegram and restoring from them.
   - once a day the whole database (without picture bytes: pictures keep their own copy in Telegram) is packed
     into one .json.gz file, sent to the backup chat and pinned there
   - when the server starts on an empty database it restores the newest pinned backup by itself
   - the first start on PostgreSQL brings over the accounts of the old site (its JSON file or its pinned frenzy-db.json)
   - a restore replays the ledger entry by entry, so every balance is computed again and compared with the copy */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const db = require('./db.js');
const tgm = require('./telegram.js');
const {t} = require('./i18n.js');

const BACKUP_CHAT = () => String(process.env.BACKUP_CHAT_ID || process.env.ADMIN_ID || '').trim();
const OLD_NAME = 'frenzy-db.json';
const PREFIX = 'frenzy-backup-';
const DAY = 864e5;

/* tables in the order they can be put back (a table only points to tables above it) */
const TABLES = [
  ['settings', 'key'], ['users', 'id'], ['admin_roles', 'user_id'], ['sessions', 'token_hash'], ['wallets', 'id'], ['ledger_tx', 'id'], ['ledger_entries', 'id'],
  ['files', 'id'], ['payment_accounts', 'id'], ['deposits', 'id'], ['withdrawals', 'id'], ['notifications', 'id'],
  ['admin_actions', 'id'], ['audit_logs', 'id']
];
const SEQUENCES = {user_no: ['users', "substring(id from 3)::int"], deposit_no: ['deposits', "substring(id from 3)::int"], withdrawal_no: ['withdrawals', "substring(id from 3)::int"]};
let extraTables = [];   /* later stages add their tables here (listings, purchases, ...) */
const addTables = (list, seqs) => { extraTables = extraTables.concat(list); Object.assign(SEQUENCES, seqs || {}); };
const allTables = () => {
  const out = TABLES.slice();
  for (const tbl of extraTables) out.splice(tbl.after ? out.findIndex(x => x[0] === tbl.after) + 1 : out.length, 0, [tbl.name, tbl.key]);
  return out;
};

const enc = v => (Buffer.isBuffer(v) ? {$b64: v.toString('base64')} : v instanceof Date ? v.toISOString() : v);
const dec = v => (v && typeof v === 'object' && typeof v.$b64 === 'string' ? Buffer.from(v.$b64, 'base64') : v);

/* ---------- making a copy ---------- */
const dump = async () => {
  const p = db.get(), out = {format: 'frenzy-backup', version: 1, created_at: new Date().toISOString(), tables: {}, balances: {}};
  await p.tx(async x => {
    for (const [name, key] of allTables()) {
      const cols = name === 'files' ? 'id, key, owner_id, purpose, mime, size, sha256, tg_file_id, created_at' : '*';
      out.tables[name] = (await x.many('SELECT ' + cols + ' FROM ' + name + ' ORDER BY ' + key)).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, enc(v)])));
    }
    for (const w of await x.many('SELECT id, balance FROM wallets')) out.balances[w.id] = w.balance;
  }, {isolation: 'REPEATABLE READ'});
  return out;
};
const pack = obj => zlib.gzipSync(Buffer.from(JSON.stringify(obj)), {level: 9});
const unpack = buf => JSON.parse(zlib.gunzipSync(buf).toString('utf8'));

const sendBackup = async (reason = 'daily') => {
  const chat = BACKUP_CHAT();
  if (!tgm.enabled || !chat) return {skipped: 'no backup chat (set ADMIN_ID)'};
  const data = await dump();
  const file = pack(data);
  const date = data.created_at.slice(0, 16).replace('T', ' ');
  const fd = new FormData();
  fd.append('chat_id', chat);
  fd.append('caption', t('tg', 'bot.backupCaption', {users: data.tables.users.length, date}));
  fd.append('disable_notification', 'true');
  fd.append('document', new Blob([file], {type: 'application/gzip'}), PREFIX + data.created_at.slice(0, 10) + '.json.gz');
  const msg = await tgm.callForm('sendDocument', fd);
  await tgm.call('pinChatMessage', {chat_id: chat, message_id: msg.message_id, disable_notification: true}).catch(e => console.error('backup pin: ' + e.message));
  await db.get().query("INSERT INTO settings (key, value, updated_at) VALUES ('last_backup', $1, now()) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()",
    [{at: data.created_at, bytes: file.length, users: data.tables.users.length, reason}]);
  console.log('Backup sent to Telegram: ' + Math.round(file.length / 1024) + ' KB');
  return {bytes: file.length};
};

/* one copy a day; an advisory lock stops two server copies from both sending it */
const dailyBackup = async () => {
  try {
    const p = db.get();
    const got = await p.tx(async x => {
      const lock = await x.one('SELECT pg_try_advisory_xact_lock(717172) AS ok');
      if (!lock.ok) return false;
      const last = await x.one("SELECT updated_at FROM settings WHERE key = 'last_backup'");
      return !last || Date.now() - +new Date(last.updated_at) > DAY - 10 * 6e4;
    });
    if (got) await sendBackup('daily');
  } catch (e) { console.error('Backup failed: ' + e.message); }
};

/* what happened at start goes to the audit log as well */
const note = (event, details) => db.get().query('INSERT INTO audit_logs (actor, event, ip, details) VALUES (NULL, $1, NULL, $2)', [event, details]).catch(e => console.error('audit log: ' + e.message));

/* ---------- putting a copy back ---------- */
/* a 1x1 grey picture for a file whose own copy could not be fetched, so the records that point to it stay whole */
const PLACEHOLDER = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');

const restore = async (data, {fetchFile = id => tgm.download(id, 5e6)} = {}) => {
  if (!data || data.format !== 'frenzy-backup') throw new Error('not a FRENZY-MARKET backup');
  /* picture bytes are fetched first, outside the transaction */
  const blobs = new Map();
  for (const f of (data.tables && data.tables.files) || []) {
    let buf = null;
    if (f.tg_file_id) { try { buf = await fetchFile(f.tg_file_id); } catch (e) { console.error('file ' + f.id + ' not restored: ' + e.message); } }
    blobs.set(f.id, buf && buf.length ? buf : PLACEHOLDER);
  }
  const p = db.get();
  return p.tx(async x => {
    const has = await x.one('SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM ledger_tx)::int AS tx');
    if (has.users || has.tx) throw new Error('the database is not empty: restore only goes into an empty database');
    await x.query('SET CONSTRAINTS ALL DEFERRED');
    for (const [name] of allTables()) {
      let rows = data.tables[name] || [];
      if (name === 'files') rows = rows.map(r => ({...r, data: blobs.get(r.id), size: blobs.get(r.id).length}));
      if (name === 'wallets') {
        const existing = new Set((await x.many('SELECT id FROM wallets')).map(r => r.id));
        rows = rows.filter(r => !existing.has(r.id)).map(r => ({...r, balance: 0}));   /* balances come back through the ledger */
      }
      if (name === 'ledger_tx') rows = rows.slice().sort((a, b) => a.id - b.id);
      for (const r of rows) {
        const cols = Object.keys(r);
        await x.query('INSERT INTO ' + name + ' (' + cols.map(c => '"' + c + '"').join(', ') + ') VALUES (' + cols.map((c, i) => '$' + (i + 1)).join(', ') + ')',
          cols.map(c => dec(r[c])));
      }
      /* serial columns continue after the highest restored id */
      const seq = await x.one("SELECT pg_get_serial_sequence(table_name::text, 'id') AS s FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'id' AND column_default LIKE 'nextval(%'", [name]);
      if (seq && seq.s) await x.query('SELECT setval($1, greatest((SELECT coalesce(max(id), 0) FROM ' + name + '), 1))', [seq.s]);
    }
    for (const [seq, [table, expr]] of Object.entries(SEQUENCES)) {
      const m = await x.one('SELECT max(' + expr + ') AS m FROM ' + table);
      if (m && m.m) await x.query('SELECT setval($1, $2)', [seq, m.m]);
    }
    /* every balance must come out exactly as in the copy */
    for (const w of await x.many('SELECT id, balance FROM wallets')) {
      const want = data.balances[w.id] === undefined ? 0 : +data.balances[w.id];
      if (w.balance !== want) throw new Error('restore check failed: wallet ' + w.id + ' is ' + w.balance + ', copy says ' + want);
    }
    return {users: (data.tables.users || []).length, ledger: (data.tables.ledger_entries || []).length};
  });
};

/* ---------- the old site's data (one JSON file) ---------- */
const importOld = async (old, source) => {
  const users = Object.values((old && old.users) || {});
  const p = db.get();
  return p.tx(async x => {
    let n = 0;
    for (const u of users) {
      if (!u || !/^U-\d{4,}$/.test(u.id) || !u.tg || !u.tg.id || !u.pass) continue;
      const lc = u.tg.username ? String(u.tg.username).toLowerCase() : null;
      const phone = u.phone && /^\d{10,15}$/.test(u.phone) ? u.phone : null;
      const dupe = await x.one('SELECT 1 AS x FROM users WHERE tg_id = $1 OR ($2::text IS NOT NULL AND tg_username_lc = $2) OR ($3::text IS NOT NULL AND phone = $3)', [u.tg.id, lc, phone]);
      if (dupe) continue;
      await x.query('INSERT INTO users (id, name, pass_hash, tg_id, tg_username, tg_username_lc, tg_first, tg_last, phone, lang, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
        [u.id, String(u.name || 'user').slice(0, 80), u.pass, u.tg.id, u.tg.username || null, lc, u.tg.first || '', u.tg.last || null, phone,
          ['tg', 'ru', 'en'].includes(u.lang) ? u.lang : 'ru', new Date(u.created || Date.now())]);
      await x.query("INSERT INTO wallets (user_id, provider, kind) VALUES ($1, 'dc', 'user'), ($1, 'alif', 'user')", [u.id]);
      n++;
    }
    for (const [hash, s] of Object.entries((old && old.sessions) || {})) {
      if (!/^[0-9a-f]{64}$/.test(hash) || !s || !s.uid) continue;
      const until = new Date((+s.at || Date.now()) + 90 * DAY);
      if (until < new Date()) continue;
      await x.query("INSERT INTO sessions (token_hash, user_id, kind, seen_at, expires_at) SELECT $1, $2, 'user', $3, $4 WHERE EXISTS (SELECT 1 FROM users WHERE id = $2) ON CONFLICT DO NOTHING",
        [hash, s.uid, new Date(+s.at || Date.now()), until]);
    }
    const m = await x.one('SELECT max(substring(id from 3)::int) AS m FROM users');
    const next = Math.max(m && m.m ? m.m + 1 : 100, +old.nextUser || 100);
    await x.query('SELECT setval($1, $2, false)', ['user_no', next]);
    await x.query("INSERT INTO settings (key, value) VALUES ('imported_old', $1) ON CONFLICT (key) DO NOTHING", [{source, users: n, at: new Date().toISOString()}]);
    return n;
  });
};

/* ---------- at start: an empty database is filled from the newest copy ---------- */
const startup = async () => {
  const p = db.get();
  const has = (await p.query('SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM ledger_tx)::int AS tx')).rows[0];
  if (has.users || has.tx) return {state: 'has data'};
  /* 1) the old site's file on this disk */
  const dataDir = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH;
  if (dataDir && fs.existsSync(path.join(dataDir, 'db.json'))) {
    const n = await importOld(JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8')), 'file');
    console.log('Accounts brought over from the old site file: ' + n);
    await note('backup.imported', {from: 'file', users: n});
    return {state: 'imported file', users: n};
  }
  /* 2) the pinned copy in Telegram: a new backup, or the old site's frenzy-db.json */
  const chat = BACKUP_CHAT();
  if (!tgm.enabled || !chat) return {state: 'empty'};
  for (let i = 1; i <= 5; i++) {
    try {
      const pm = (await tgm.call('getChat', {chat_id: chat})).pinned_message;
      const doc = pm && pm.document;
      if (!doc) return {state: 'empty'};
      if (doc.file_name && doc.file_name.startsWith(PREFIX)) {
        const r = await restore(unpack(await tgm.download(doc.file_id)));
        console.log('Database restored from the Telegram backup: ' + r.users + ' accounts, ' + r.ledger + ' ledger entries');
        await note('backup.restored', {file: doc.file_name, users: r.users, ledger: r.ledger});
        return {state: 'restored', ...r};
      }
      if (doc.file_name === OLD_NAME) {
        const n = await importOld(JSON.parse((await tgm.download(doc.file_id)).toString('utf8')), 'telegram');
        console.log('Accounts brought over from the old site backup in Telegram: ' + n);
        await note('backup.imported', {from: 'telegram', users: n});
        return {state: 'imported telegram', users: n};
      }
      return {state: 'empty'};
    } catch (e) {
      if (e.code === 400 && /chat not found/i.test(e.message)) return {state: 'empty'};
      console.error('Reading the Telegram backup failed (' + e.message + '), try ' + i + ' of 5');
      await new Promise(r => setTimeout(r, 2000 * i));
    }
  }
  throw new Error('could not read the backup in Telegram: not starting on an empty database, so the saved copy stays safe');
};

module.exports = {dump, pack, unpack, restore, importOld, sendBackup, dailyBackup, startup, addTables, allTables};
