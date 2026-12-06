'use strict';
/* A small PostgreSQL client for Node.js with no packages.
   - connects over TCP (TLS when the URL asks for it), signs in with SCRAM-SHA-256, MD5 or a plain password
   - every query with values goes through the extended protocol: the SQL text and the values travel separately,
     so a value can never change the SQL (no SQL injection)
   - a small pool of connections and a tx() helper that runs a function inside BEGIN/COMMIT and retries
     on deadlocks and serialization failures */
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

class PgError extends Error {
  constructor(f) {
    super(f.M || 'PostgreSQL error');
    this.name = 'PgError';
    this.code = f.C; this.detail = f.D; this.hint = f.H; this.constraint = f.n; this.table = f.t; this.column = f.c; this.severity = f.V || f.S;
  }
}

const parseUrl = url => {
  const u = new URL(url);
  const mode = (u.searchParams.get('sslmode') || '').toLowerCase();
  return {
    host: u.hostname, port: +u.port || 5432,
    user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres',
    ssl: mode === 'require' || mode === 'prefer' || mode === 'no-verify' ? {verify: false} : mode === 'verify-full' || mode === 'verify-ca' ? {verify: true} : null
  };
};

/* ---------- values in and out ---------- */
const toText = v => {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return '\\x' + v.toString('hex');
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new TypeError('not a finite number: ' + v); return String(v); }
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
};
const TS = /^(\d{4,}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?)([+-]\d\d)(?::?(\d\d))?$/;
const parsers = {
  16: s => s === 't',
  20: s => { const n = Number(s); if (!Number.isSafeInteger(n)) throw new RangeError('int8 out of safe range: ' + s); return n; },
  21: Number, 23: Number, 26: Number, 700: Number, 701: Number,
  114: JSON.parse, 3802: JSON.parse,
  17: s => Buffer.from(s.slice(2), 'hex'),
  1184: s => { const m = TS.exec(s); return m ? new Date(m[1] + 'T' + m[2] + m[3] + ':' + (m[4] || '00')) : s; },
  1114: s => new Date(s.replace(' ', 'T') + 'Z')
};

/* ---------- one connection ---------- */
class Connection {
  constructor(cfg) {
    this.cfg = cfg; this.sock = null; this.buf = Buffer.alloc(0); this.handler = null; this.dead = false; this.txStatus = 'I';
  }

  connect(timeoutMs = 10e3) {
    return new Promise((resolve, reject) => {
      const fail = e => { this.dead = true; if (this.sock) this.sock.destroy(); reject(e); };
      const timer = setTimeout(() => fail(new Error('PostgreSQL: connect timeout')), timeoutMs);
      const done = (e) => { clearTimeout(timer); if (e) fail(e); else resolve(this); };
      const raw = net.connect(this.cfg.port, this.cfg.host);
      raw.setNoDelay(true);
      raw.once('error', done);
      raw.once('connect', () => {
        if (!this.cfg.ssl) { this.attach(raw); return this.startup().then(() => done(), done); }
        const req = Buffer.alloc(8); req.writeInt32BE(8, 0); req.writeInt32BE(80877103, 4);
        raw.write(req);
        raw.once('data', d => {
          if (d[0] !== 0x53) return done(new Error('PostgreSQL: the server does not accept TLS'));
          const s = tls.connect({socket: raw, servername: net.isIP(this.cfg.host) ? undefined : this.cfg.host, rejectUnauthorized: this.cfg.ssl.verify});
          s.once('error', done);
          s.once('secureConnect', () => { this.attach(s); this.startup().then(() => done(), done); });
        });
      });
    });
  }

  attach(sock) {
    this.sock = sock;
    sock.on('data', d => this.onData(d));
    const gone = e => {
      if (this.dead) return;
      this.dead = true;
      const h = this.handler; this.handler = null;
      if (h) h.fail(e || new Error('PostgreSQL: connection closed'));
    };
    sock.on('error', gone);
    sock.on('close', () => gone());
  }

  onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (this.buf.length >= 5) {
      const len = this.buf.readInt32BE(1);
      if (this.buf.length < len + 1) break;
      const type = String.fromCharCode(this.buf[0]), body = this.buf.subarray(5, len + 1);
      this.buf = this.buf.subarray(len + 1);
      try { this.dispatch(type, body); }
      catch (e) { const h = this.handler; this.handler = null; this.dead = true; this.sock.destroy(); if (h) h.fail(e); }
    }
  }

  dispatch(type, body) {
    if (type === 'N' || type === 'A') return;            /* notices and notifications are not used */
    if (type === 'S') return;                            /* parameter status */
    if (type === 'K') return;                            /* backend key data */
    if (!this.handler) throw new Error('PostgreSQL: unexpected message ' + type);
    this.handler.on(type, body);
  }

  send(type, payload) {
    const len = 4 + (payload ? payload.length : 0);
    const head = Buffer.alloc(type ? 5 : 4);
    if (type) { head.write(type, 0, 'latin1'); head.writeInt32BE(len, 1); } else head.writeInt32BE(len, 0);
    this.sock.write(payload ? Buffer.concat([head, payload]) : head);
  }

  /* runs one exchange with the server: resolves when ReadyForQuery arrives */
  exchange(start, on) {
    if (this.dead) return Promise.reject(new Error('PostgreSQL: connection is closed'));
    if (this.handler) return Promise.reject(new Error('PostgreSQL: connection is busy'));
    return new Promise((resolve, reject) => {
      let error = null;
      this.handler = {
        on: (type, body) => {
          if (type === 'E') { error = error || new PgError(fields(body)); return; }
          if (type === 'Z') { this.txStatus = String.fromCharCode(body[0]); this.handler = null; return error ? reject(error) : resolve(); }
          on(type, body);
        },
        fail: e => { this.handler = null; reject(error || e); }   /* the server reports why before it hangs up */
      };
      try { start(); } catch (e) { this.handler = null; reject(e); }
    });
  }

  async startup() {
    const c = this.cfg;
    const params = {user: c.user, database: c.database, client_encoding: 'UTF8', application_name: 'frenzy-market', TimeZone: 'UTC', DateStyle: 'ISO'};
    const parts = [int32(196608)];
    for (const [k, v] of Object.entries(params)) parts.push(cstr(k), cstr(v));
    parts.push(Buffer.from([0]));
    let scram = null;
    await this.exchange(() => this.send(null, Buffer.concat(parts)), (type, body) => {
      if (type !== 'R') return;
      const kind = body.readInt32BE(0);
      if (kind === 0) return;                                                   /* signed in */
      if (kind === 3) return this.send('p', cstr(c.password));                  /* plain password */
      if (kind === 5) {                                                         /* MD5 */
        const inner = md5(c.password + c.user);
        return this.send('p', cstr('md5' + md5(Buffer.concat([Buffer.from(inner), body.subarray(4, 8)]))));
      }
      if (kind === 10) {                                                        /* SASL: SCRAM-SHA-256 */
        const mechs = body.subarray(4).toString('utf8').split('\0');
        if (!mechs.includes('SCRAM-SHA-256')) throw new Error('PostgreSQL: no supported SASL mechanism (' + mechs.join(', ') + ')');
        scram = {nonce: crypto.randomBytes(18).toString('base64')};
        scram.first = 'n=*,r=' + scram.nonce;
        const msg = Buffer.from('n,,' + scram.first);
        return this.send('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(msg.length), msg]));
      }
      if (kind === 11) {                                                        /* server-first */
        const sf = body.subarray(4).toString('utf8'), a = attrs(sf);
        if (!a.r || !a.r.startsWith(scram.nonce) || !a.s || !a.i) throw new Error('PostgreSQL: bad SCRAM server message');
        const salted = crypto.pbkdf2Sync(c.password.normalize('NFKC'), Buffer.from(a.s, 'base64'), +a.i, 32, 'sha256');
        const clientKey = hmac(salted, 'Client Key'), storedKey = sha256(clientKey);
        const finalNoProof = 'c=biws,r=' + a.r;
        const authMsg = scram.first + ',' + sf + ',' + finalNoProof;
        const proof = xor(clientKey, hmac(storedKey, authMsg));
        scram.serverSig = hmac(hmac(salted, 'Server Key'), authMsg).toString('base64');
        return this.send('p', Buffer.from(finalNoProof + ',p=' + proof.toString('base64')));
      }
      if (kind === 12) {                                                        /* server-final: check the server knows the password too */
        const a = attrs(body.subarray(4).toString('utf8'));
        if (!scram || a.v !== scram.serverSig) throw new Error('PostgreSQL: server signature does not match');
        return;
      }
      throw new Error('PostgreSQL: unsupported sign-in method ' + kind);
    });
  }

  /* a query with values: Parse, Bind, Describe, Execute, Sync */
  query(sql, values = []) {
    const vals = values.map(toText);
    let fieldsDesc = null; const rows = []; let command = '';
    return this.exchange(() => {
      const bindParts = [cstr(''), cstr(''), int16(0), int16(vals.length)];
      for (const v of vals) {
        if (v === null) bindParts.push(int32(-1));
        else { const b = Buffer.from(v, 'utf8'); bindParts.push(int32(b.length), b); }
      }
      bindParts.push(int16(0));
      const msgs = [
        frame('P', Buffer.concat([cstr(''), cstr(sql), int16(0)])),
        frame('B', Buffer.concat(bindParts)),
        frame('D', Buffer.concat([Buffer.from('P'), cstr('')])),
        frame('E', Buffer.concat([cstr(''), int32(0)])),
        frame('S', null)
      ];
      this.sock.write(Buffer.concat(msgs));
    }, (type, body) => {
      if (type === 'T') fieldsDesc = rowDescription(body);
      else if (type === 'D') rows.push(dataRow(body, fieldsDesc));
      else if (type === 'C') command = body.toString('utf8', 0, body.length - 1);
    }).then(() => result(rows, command));
  }

  /* several statements without values (schema changes) */
  simple(sql) {
    return this.exchange(() => this.send('Q', cstr(sql)), () => {});
  }

  close() {
    if (this.dead) return;
    this.dead = true;
    try { this.send('X', null); } catch (e) { /* already gone */ }
    this.sock.end();
  }
}

const result = (rows, command) => {
  const n = /(\d+)$/.exec(command);
  return {rows, rowCount: n ? +n[1] : rows.length, command: command.split(' ')[0]};
};
const rowDescription = body => {
  const n = body.readInt16BE(0), out = [];
  let o = 2;
  for (let i = 0; i < n; i++) {
    const end = body.indexOf(0, o);
    const name = body.toString('utf8', o, end);
    o = end + 1;
    const typeOid = body.readInt32BE(o + 6);
    out.push({name, parse: parsers[typeOid] || null});
    o += 18;
  }
  return out;
};
const dataRow = (body, desc) => {
  const n = body.readInt16BE(0), row = {};
  let o = 2;
  for (let i = 0; i < n; i++) {
    const len = body.readInt32BE(o); o += 4;
    const f = desc[i];
    if (len < 0) { row[f.name] = null; continue; }
    const s = body.toString('utf8', o, o + len); o += len;
    row[f.name] = f.parse ? f.parse(s) : s;
  }
  return row;
};
const fields = body => {
  const out = {}; let o = 0;
  while (o < body.length && body[o] !== 0) {
    const code = String.fromCharCode(body[o]), end = body.indexOf(0, o + 1);
    out[code] = body.toString('utf8', o + 1, end); o = end + 1;
  }
  return out;
};
const attrs = s => Object.fromEntries(s.split(',').map(p => [p[0], p.slice(2)]));
const cstr = s => Buffer.from(String(s) + '\0', 'utf8');
const int16 = n => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const int32 = n => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const frame = (type, payload) => {
  const head = Buffer.alloc(5); head.write(type, 0, 'latin1'); head.writeInt32BE(4 + (payload ? payload.length : 0), 1);
  return payload ? Buffer.concat([head, payload]) : head;
};
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const sha256 = b => crypto.createHash('sha256').update(b).digest();
const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest();
const xor = (a, b) => { const o = Buffer.alloc(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] ^ b[i]; return o; };

/* ---------- pool ---------- */
const RETRY = new Set(['40001', '40P01']);   /* serialization failure, deadlock: safe to run the whole transaction again */

class Pool {
  constructor(url, {max = 6, setup = []} = {}) {
    this.cfg = parseUrl(url); this.max = max; this.setup = setup;
    this.idle = []; this.count = 0; this.waiting = []; this.closed = false;
  }

  async acquire() {
    if (this.closed) throw new Error('PostgreSQL pool is closed');
    while (this.idle.length) { const c = this.idle.pop(); if (!c.dead) return c; this.count--; }
    if (this.count < this.max) {
      this.count++;
      try {
        const c = await new Connection(this.cfg).connect();
        for (const s of this.setup) await c.simple(s);
        return c;
      } catch (e) { this.count--; throw e; }
    }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiting = this.waiting.filter(w => w.resolve !== resolve); reject(new Error('PostgreSQL: no free connection')); }, 15e3);
      this.waiting.push({resolve: c => { clearTimeout(t); resolve(c); }});
    });
  }

  release(c) {
    if (c.dead || this.closed || c.txStatus !== 'I') { if (!c.dead) c.close(); this.count--; this.spawnForWaiter(); return; }
    const w = this.waiting.shift();
    if (w) w.resolve(c); else this.idle.push(c);
  }

  spawnForWaiter() {
    if (!this.waiting.length || this.count >= this.max) return;
    const w = this.waiting.shift();
    this.count++;
    new Connection(this.cfg).connect().then(async c => { for (const s of this.setup) await c.simple(s); w.resolve(c); },
      () => { this.count--; this.waiting.unshift(w); setTimeout(() => this.spawnForWaiter(), 1000); });
  }

  async query(sql, values) {
    const c = await this.acquire();
    try { return await c.query(sql, values); } finally { this.release(c); }
  }

  async simple(sql) {
    const c = await this.acquire();
    try { return await c.simple(sql); } finally { this.release(c); }
  }

  /* fn gets {query, one, many}; everything inside commits together or not at all */
  async tx(fn, {retries = 4, isolation = ''} = {}) {
    for (let attempt = 0; ; attempt++) {
      const c = await this.acquire();
      try {
        await c.query(isolation ? 'BEGIN ISOLATION LEVEL ' + isolation : 'BEGIN');
        const out = await fn(wrap(c));
        await c.query('COMMIT');
        return out;
      } catch (e) {
        if (!c.dead && c.txStatus !== 'I') { try { await c.query('ROLLBACK'); } catch (x) { c.close(); } }
        if (e instanceof PgError && RETRY.has(e.code) && attempt < retries) { await new Promise(r => setTimeout(r, 20 + Math.random() * 80 * (attempt + 1))); continue; }
        throw e;
      } finally { this.release(c); }
    }
  }

  async end() {
    this.closed = true;
    for (const c of this.idle) c.close();
    this.idle = [];
  }
}
const wrap = c => ({
  query: (sql, values) => c.query(sql, values),
  one: async (sql, values) => (await c.query(sql, values)).rows[0] || null,
  many: async (sql, values) => (await c.query(sql, values)).rows
});

module.exports = {Pool, PgError, parseUrl};
