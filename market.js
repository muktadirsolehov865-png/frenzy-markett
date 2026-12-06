'use strict';
/* The market: listings (checked by an admin before they show), purchases paid from one or both wallets and held in escrow,
   the deal chat, cancelling, disputes that need two different admins, and reviews.
   Money rules for a deal:
   - the buyer chooses how much comes from Dushanbe City and how much from Alif; the parts must add up to the price,
     which the server reads itself (the page cannot change a price or a fee)
   - the money is held (reserved) at once; the same money cannot be spent twice
   - when the buyer confirms, each part goes to the seller's wallet of the same kind, less 10 %;
     the fee is taken from the seller's part, never added for the buyer, rounded down to a whole diram
   - in a dispute the money is frozen; only two different admins together can release or refund it
   - a refund goes back to the very wallets it came from */
const db = require('./db.js');
const auth = require('./auth.js');
const backup = require('./backup.js');
const m = require('./money.js');
const {ApiError, fail, PROVIDERS, post, sysWallet, userWallet, notify, tellAdmins, logAdmin, runAfter, cleanText, idemOk, feeOf} = m;

const FEE_BP = 1000;   /* 10 % */
const BINDS = ['Google', 'Facebook', 'VK', 'Apple ID', 'Huawei', 'Twitter', 'Guest'];
const PUBLIC = ['active', 'reserved', 'sold'];

backup.addTables([
  {name: 'listings', key: 'id', after: 'deposits'}, {name: 'listing_photos', key: 'listing_id, pos', after: 'listings'},
  {name: 'purchases', key: 'id', after: 'listing_photos'}, {name: 'escrow', key: 'purchase_id, provider', after: 'purchases'},
  {name: 'messages', key: 'id', after: 'escrow'}, {name: 'chat_reads', key: 'purchase_id, user_id', after: 'messages'},
  {name: 'disputes', key: 'id', after: 'chat_reads'}, {name: 'reviews', key: 'purchase_id', after: 'disputes'}
], {listing_no: ['listings', 'substring(id from 3)::int'], purchase_no: ['purchases', 'substring(id from 3)::int'], dispute_no: ['disputes', 'substring(id from 3)::int']});

const int = (v, lo, hi) => (Number.isSafeInteger(v) && v >= lo && v <= hi ? v : null);
const tagsOf = l => [l.level >= 70 ? 'vip' : null, l.evo >= 3 || l.prime >= 6 ? 'rare' : null, l.diamonds >= 10000 ? 'top' : null].filter(Boolean);
const photosOf = async ids => {
  if (!ids.length) return {};
  const rows = (await db.get().query('SELECT p.listing_id, f.key FROM listing_photos p JOIN files f ON f.id = p.file_id WHERE p.listing_id = ANY(string_to_array($1, \',\')) ORDER BY p.listing_id, p.pos', [ids.join(',')])).rows;
  const out = {};
  for (const r of rows) (out[r.listing_id] = out[r.listing_id] || []).push(r.key);
  return out;
};
const ratingsOf = async sellerIds => {
  if (!sellerIds.length) return {};
  const rows = (await db.get().query(`SELECT u.id, u.name, coalesce(r.avg, 0)::float AS rating, coalesce(r.n, 0)::int AS reviews, coalesce(s.n, 0)::int AS sales
    FROM users u LEFT JOIN (SELECT seller_id, avg(rating) AS avg, count(*) AS n FROM reviews GROUP BY seller_id) r ON r.seller_id = u.id
    LEFT JOIN (SELECT seller_id, count(*) AS n FROM purchases WHERE status = 'completed' GROUP BY seller_id) s ON s.seller_id = u.id
    WHERE u.id = ANY(string_to_array($1, ','))`, [[...new Set(sellerIds)].join(',')])).rows;
  return Object.fromEntries(rows.map(r => [r.id, {id: r.id, name: r.name, rating: Math.round(r.rating * 10) / 10, reviews: r.reviews, sales: r.sales}]));
};
const pubListing = (l, photos, sellers, me) => ({
  id: l.id, level: l.level, diamonds: l.diamonds, sets: l.sets, evo: l.evo, emotes: l.emotes, prime: l.prime, binds: l.binds.split(','),
  description: l.description, price: l.price, status: l.status, tags: tagsOf(l), photos: photos[l.id] || [], seller: sellers[l.seller_id] || {id: l.seller_id},
  created_at: l.created_at, sold_at: l.sold_at, mine: !!(me && me.id === l.seller_id),
  ...(me && me.id === l.seller_id ? {reject_reason: l.reject_reason} : {})
});
const withExtras = async (rows, me) => {
  const [photos, sellers] = await Promise.all([photosOf(rows.map(r => r.id)), ratingsOf(rows.map(r => r.seller_id))]);
  return rows.map(r => pubListing(r, photos, sellers, me));
};

/* ---------- listings ---------- */
const createListing = async (u, b) => {
  if (!idemOk(b.idem)) fail(400, 'bad_idem');
  const level = int(b.level, 1, 100), diamonds = int(b.diamonds ?? 0, 0, 10000000), sets = int(b.sets ?? 0, 0, 100000), evo = int(b.evo ?? 0, 0, 1000),
    emotes = int(b.emotes ?? 0, 0, 100000), prime = int(b.prime ?? 0, 0, 100), price = int(b.price, 100, 5000000);
  if (level === null) fail(400, 'bad_level');
  if ([diamonds, sets, evo, emotes, prime].includes(null)) fail(400, 'bad_number');
  if (price === null) fail(400, 'bad_price');
  const binds = Array.isArray(b.binds) ? [...new Set(b.binds.filter(x => BINDS.includes(x)))] : [];
  if (!binds.length) fail(400, 'bad_binds');
  const keys = Array.isArray(b.photos) ? b.photos.filter(k => typeof k === 'string').slice(0, 10) : [];
  if (!keys.length) fail(400, 'need_photo');
  const p = db.get();
  const old = (await p.query('SELECT * FROM listings WHERE seller_id = $1 AND idem_key = $2', [u.id, b.idem])).rows[0];
  if (old) return {listing: (await withExtras([old], u))[0], repeated: true};
  const files = (await p.query("SELECT id, key FROM files WHERE key = ANY(string_to_array($1, ',')) AND owner_id = $2 AND purpose = 'listing'", [keys.join(','), u.id])).rows;
  if (files.length !== keys.length) fail(400, 'bad_photo');
  const open = (await p.query("SELECT count(*)::int AS n FROM listings WHERE seller_id = $1 AND status = 'moderation'", [u.id])).rows[0].n;
  if (open >= 10) fail(429, 'too_many_pending');
  let l;
  try {
    l = await p.tx(async x => {
      const r = await x.one('INSERT INTO listings (seller_id, level, diamonds, sets, evo, emotes, prime, binds, description, price, idem_key) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *',
        [u.id, level, diamonds, sets, evo, emotes, prime, binds.join(','), cleanText(b.description, 1000), price, b.idem]);
      for (let i = 0; i < keys.length; i++) await x.query('INSERT INTO listing_photos (listing_id, pos, file_id) VALUES ($1, $2, $3)', [r.id, i, files.find(f => f.key === keys[i]).id]);
      return r;
    });
  } catch (e) {
    if (e.code !== '23505') throw e;
    l = (await p.query('SELECT * FROM listings WHERE seller_id = $1 AND idem_key = $2', [u.id, b.idem])).rows[0];
    return {listing: (await withExtras([l], u))[0], repeated: true};
  }
  auth.audit(u.id, 'listing.create', null, {id: l.id, price});
  tellAdmins(null, 'adminListing', {id: l.id, price, user: u.name + ' (' + u.id + ')'}, 'listing/' + l.id).catch(e => console.error('admin notice: ' + e.message));
  return {listing: (await withExtras([l], u))[0]};
};

const moderate = async (admin, roles, b, approve) => {
  const reason = cleanText(b.reason, 300);
  if (!approve && reason.length < 3) fail(400, 'need_reason');
  const after = [];
  const out = await db.get().tx(async x => {
    const l = await x.one('SELECT * FROM listings WHERE id = $1 FOR UPDATE', [String(b.id || '')]);
    if (!l) fail(404, 'not_found');
    if (l.status !== 'moderation' && !(b.takeDown && l.status === 'active')) fail(409, 'already_decided', {status: l.status});
    const status = approve ? 'active' : b.takeDown ? 'removed' : 'rejected';
    const r = await x.one('UPDATE listings SET status = $2, reject_reason = $3, moderated_by = $4, moderated_at = now(), updated_at = now() WHERE id = $1 RETURNING *',
      [l.id, status, approve ? null : reason, admin.id]);
    await logAdmin(x, admin, roles, approve ? 'listing.approve' : b.takeDown ? 'listing.take_down' : 'listing.reject', 'listing', l.id, approve ? {} : {reason});
    after.push(await notify(x, l.seller_id, approve ? 'listingOk' : 'listingNo', {id: l.id, reason}));
    return r;
  });
  await runAfter(after);
  return {listing: out};
};

/* ---------- purchases ---------- */
const pubPurchase = (p, me, extra = {}) => ({
  id: p.id, listing_id: p.listing_id, price: p.price, status: p.status, role: me === p.buyer_id ? 'buyer' : me === p.seller_id ? 'seller' : 'admin',
  buyer_id: p.buyer_id, seller_id: p.seller_id, cancel_asked: p.cancel_asked, created_at: p.created_at, delivered_at: p.delivered_at, completed_at: p.completed_at, closed_at: p.closed_at, ...extra
});
const loadPurchase = async (x, id, lock) => x.one('SELECT * FROM purchases WHERE id = $1' + (lock ? ' FOR UPDATE' : ''), [String(id || '')]);
const sysMsg = (x, pid, kind, params = {}) => x.query("INSERT INTO messages (purchase_id, role, sys) VALUES ($1, 'system', $2)", [pid, {kind, params}]);

const buy = async (u, b) => {
  if (!idemOk(b.idem)) fail(400, 'bad_idem');
  const split = b.split || {}, dc = split.dc ?? 0, alif = split.alif ?? 0;
  if (!Number.isSafeInteger(dc) || !Number.isSafeInteger(alif) || dc < 0 || alif < 0 || dc + alif <= 0) fail(400, 'bad_split');
  const p = db.get();
  const old = (await p.query('SELECT * FROM purchases WHERE buyer_id = $1 AND idem_key = $2', [u.id, b.idem])).rows[0];
  if (old) return {purchase: pubPurchase(old, u.id), repeated: true};
  const after = [];
  let out;
  try {
    out = await p.tx(async x => {
      const l = await x.one('SELECT * FROM listings WHERE id = $1 FOR UPDATE', [String(b.listing_id || '')]);
      if (!l || l.status !== 'active') fail(409, 'not_available');
      if (l.seller_id === u.id) fail(400, 'own_listing');
      if (dc + alif !== l.price) fail(409, 'price_changed', {price: l.price});
      const id = (await x.one("SELECT 'P-' || lpad(nextval('purchase_no')::text, 6, '0') AS id")).id;
      const entries = [];
      for (const [prov, amt] of [['dc', dc], ['alif', alif]]) {
        if (!amt) continue;
        entries.push({wallet: (await userWallet(x, u.id, prov)).id, provider: prov, amount: -amt}, {wallet: await sysWallet(x, 'escrow', prov), provider: prov, amount: amt});
      }
      const txId = await post(x, {kind: 'purchase_reserve', refType: 'purchase', refId: id, idem: 'purchase:' + u.id + ':' + b.idem, actor: u.id, entries});
      const r = await x.one('INSERT INTO purchases (id, listing_id, buyer_id, seller_id, price, fee_bp, idem_key, reserve_tx) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *',
        [id, l.id, u.id, l.seller_id, l.price, FEE_BP, b.idem, txId]);
      for (const [prov, amt] of [['dc', dc], ['alif', alif]]) {
        if (!amt) continue;
        const fee = feeOf(amt, FEE_BP);
        await x.query('INSERT INTO escrow (purchase_id, provider, amount, fee, seller_amount) VALUES ($1, $2, $3, $4, $5)', [id, prov, amt, fee, amt - fee]);
      }
      await x.query("UPDATE listings SET status = 'reserved', updated_at = now() WHERE id = $1", [l.id]);
      await sysMsg(x, id, 'created', {listing: l.id, price: l.price, dc, alif});
      after.push(await notify(x, l.seller_id, 'saleNew', {id, listing: l.id, price: l.price}));
      return r;
    });
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e.code === '23505') {   /* the same request twice at once, or another buyer got there first */
      const again = (await p.query('SELECT * FROM purchases WHERE buyer_id = $1 AND idem_key = $2', [u.id, b.idem])).rows[0];
      if (again) return {purchase: pubPurchase(again, u.id), repeated: true};
      fail(409, 'not_available');
    }
    throw e;
  }
  await runAfter(after);
  auth.audit(u.id, 'purchase.create', null, {id: out.id, listing: out.listing_id, dc, alif});
  return {purchase: pubPurchase(out, u.id)};
};

/* money out of escrow: to the seller (less the fee) or back to the buyer, part by part, each to its own kind of wallet */
const settle = async (x, pur, how, actor) => {
  const parts = await x.many("SELECT * FROM escrow WHERE purchase_id = $1 AND status IN ('held', 'frozen') ORDER BY provider", [pur.id]);
  if (!parts.length) throw new Error('nothing held for ' + pur.id);
  const entries = [];
  for (const e of parts) {
    entries.push({wallet: await sysWallet(x, 'escrow', e.provider), provider: e.provider, amount: -e.amount});
    if (how === 'release') {
      entries.push({wallet: (await userWallet(x, pur.seller_id, e.provider)).id, provider: e.provider, amount: e.seller_amount});
      if (e.fee) entries.push({wallet: await sysWallet(x, 'fees', e.provider), provider: e.provider, amount: e.fee});
    } else entries.push({wallet: (await userWallet(x, pur.buyer_id, e.provider)).id, provider: e.provider, amount: e.amount});
  }
  const txId = await post(x, {kind: how === 'release' ? 'escrow_release' : 'escrow_refund', refType: 'purchase', refId: pur.id, idem: 'settle:' + pur.id, actor, entries});
  await x.query("UPDATE escrow SET status = $2 WHERE purchase_id = $1 AND status IN ('held', 'frozen')", [pur.id, how === 'release' ? 'released' : 'refunded']);
  return {txId, parts};
};
const partsText = parts => Object.fromEntries(parts.map(e => [e.provider, e]));

const delivered = async (u, b) => {
  const after = [];
  const out = await db.get().tx(async x => {
    const pur = await loadPurchase(x, b.id, true);
    if (!pur || pur.seller_id !== u.id) fail(404, 'not_found');
    if (pur.status !== 'paid') fail(409, 'wrong_state', {status: pur.status});
    const r = await x.one("UPDATE purchases SET status = 'delivered', delivered_at = now() WHERE id = $1 RETURNING *", [pur.id]);
    await sysMsg(x, pur.id, 'delivered');
    after.push(await notify(x, pur.buyer_id, 'dealDelivered', {id: pur.id}));
    return r;
  });
  await runAfter(after);
  return {purchase: pubPurchase(out, u.id)};
};

const confirm = async (u, b) => {
  const after = [];
  const out = await db.get().tx(async x => {
    const pur = await loadPurchase(x, b.id, true);
    if (!pur || pur.buyer_id !== u.id) fail(404, 'not_found');
    if (pur.status !== 'paid' && pur.status !== 'delivered') fail(409, 'wrong_state', {status: pur.status});
    const {txId, parts} = await settle(x, pur, 'release', u.id);
    const r = await x.one("UPDATE purchases SET status = 'completed', settle_tx = $2, completed_at = now(), closed_at = now() WHERE id = $1 RETURNING *", [pur.id, txId]);
    await x.query("UPDATE listings SET status = 'sold', sold_at = now(), updated_at = now() WHERE id = $1", [pur.listing_id]);
    const got = partsText(parts);
    await sysMsg(x, pur.id, 'completed', {dc: got.dc ? got.dc.seller_amount : 0, alif: got.alif ? got.alif.seller_amount : 0});
    after.push(await notify(x, pur.seller_id, 'dealPaid', {id: pur.id, total: parts.reduce((s, e) => s + e.seller_amount, 0)}));
    return r;
  });
  await runAfter(after);
  auth.audit(u.id, 'purchase.complete', null, {id: out.id});
  return {purchase: pubPurchase(out, u.id)};
};

/* before the account is handed over: the seller can cancel; the buyer asks, and the seller agrees */
const cancel = async (u, b) => {
  const after = [];
  const out = await db.get().tx(async x => {
    const pur = await loadPurchase(x, b.id, true);
    if (!pur || (pur.buyer_id !== u.id && pur.seller_id !== u.id)) fail(404, 'not_found');
    if (pur.status !== 'paid') fail(409, 'wrong_state', {status: pur.status});
    if (pur.buyer_id === u.id) {
      if (pur.cancel_asked) return pur;
      const r = await x.one('UPDATE purchases SET cancel_asked = true WHERE id = $1 RETURNING *', [pur.id]);
      await sysMsg(x, pur.id, 'cancelAsked');
      after.push(await notify(x, pur.seller_id, 'dealCancelAsk', {id: pur.id}));
      return r;
    }
    const {txId} = await settle(x, pur, 'refund', u.id);
    const r = await x.one("UPDATE purchases SET status = 'cancelled', settle_tx = $2, closed_at = now() WHERE id = $1 RETURNING *", [pur.id, txId]);
    await x.query("UPDATE listings SET status = 'active', updated_at = now() WHERE id = $1 AND status = 'reserved'", [pur.listing_id]);
    await sysMsg(x, pur.id, 'cancelled', {price: pur.price});
    after.push(await notify(x, pur.buyer_id, 'dealCancelled', {id: pur.id, price: pur.price}));
    return r;
  });
  await runAfter(after);
  auth.audit(u.id, 'purchase.cancel', null, {id: out.id, status: out.status});
  return {purchase: pubPurchase(out, u.id)};
};

const openDispute = async (u, b) => {
  const reason = cleanText(b.reason, 1000);
  if (reason.length < 3) fail(400, 'need_reason');
  const after = [];
  const out = await db.get().tx(async x => {
    const pur = await loadPurchase(x, b.id, true);
    if (!pur || (pur.buyer_id !== u.id && pur.seller_id !== u.id)) fail(404, 'not_found');
    if (pur.status !== 'paid' && pur.status !== 'delivered') fail(409, 'wrong_state', {status: pur.status});
    const d = await x.one('INSERT INTO disputes (purchase_id, opened_by, reason) VALUES ($1, $2, $3) RETURNING *', [pur.id, u.id, reason]);
    await x.query("UPDATE purchases SET status = 'disputed' WHERE id = $1", [pur.id]);
    await x.query("UPDATE escrow SET status = 'frozen' WHERE purchase_id = $1 AND status = 'held'", [pur.id]);
    await sysMsg(x, pur.id, 'disputed', {dispute: d.id, by: u.id === pur.buyer_id ? 'buyer' : 'seller'});
    after.push(await notify(x, u.id === pur.buyer_id ? pur.seller_id : pur.buyer_id, 'dealDisputed', {id: pur.id, dispute: d.id}));
    return d;
  });
  await runAfter(after);
  auth.audit(u.id, 'dispute.open', null, {id: out.id, purchase: out.purchase_id});
  tellAdmins(null, 'adminDispute', {id: out.id, deal: out.purchase_id}, 'dispute/' + out.id).catch(e => console.error('admin notice: ' + e.message));
  return {dispute: out};
};

/* admins: one proposes, a different admin approves; only then does money move */
const propose = async (admin, roles, b) => {
  if (!['release', 'refund'].includes(b.resolution)) fail(400, 'bad_resolution');
  const note = cleanText(b.note, 1000);
  if (note.length < 3) fail(400, 'need_reason');
  const out = await db.get().tx(async x => {
    const d = await x.one('SELECT * FROM disputes WHERE id = $1 FOR UPDATE', [String(b.id || '')]);
    if (!d) fail(404, 'not_found');
    if (d.status !== 'open') fail(409, 'already_decided', {status: d.status});
    const r = await x.one("UPDATE disputes SET status = 'proposed', proposal = $2, proposal_note = $3, proposed_by = $4, proposed_at = now() WHERE id = $1 RETURNING *", [d.id, b.resolution, note, admin.id]);
    await logAdmin(x, admin, roles, 'dispute.propose', 'dispute', d.id, {resolution: b.resolution, note});
    return r;
  });
  tellAdmins(null, 'adminDisputeVote', {id: out.id, resolution: out.proposal, admin: admin.name}, 'dispute/' + out.id).catch(e => console.error('admin notice: ' + e.message));
  return {dispute: out};
};
const decideProposal = async (admin, roles, b, agree) => {
  const after = [];
  const out = await db.get().tx(async x => {
    const d = await x.one('SELECT * FROM disputes WHERE id = $1 FOR UPDATE', [String(b.id || '')]);
    if (!d) fail(404, 'not_found');
    if (d.status !== 'proposed') fail(409, 'wrong_state', {status: d.status});
    if (d.proposed_by === admin.id) fail(403, 'second_admin');
    if (!agree) {
      const note = cleanText(b.note, 1000);
      if (note.length < 3) fail(400, 'need_reason');
      const r = await x.one("UPDATE disputes SET status = 'open', proposal = NULL, proposal_note = NULL, proposed_by = NULL, proposed_at = NULL WHERE id = $1 RETURNING *", [d.id]);
      await logAdmin(x, admin, roles, 'dispute.disagree', 'dispute', d.id, {was: d.proposal, note});
      return r;
    }
    const pur = await loadPurchase(x, d.purchase_id, true);
    if (pur.status !== 'disputed') fail(409, 'wrong_state', {status: pur.status});
    const {txId, parts} = await settle(x, pur, d.proposal, admin.id);
    const status = d.proposal === 'release' ? 'completed' : 'refunded';
    await x.query('UPDATE purchases SET status = $2, settle_tx = $3, closed_at = now(), completed_at = CASE WHEN $2 = \'completed\' THEN now() ELSE completed_at END WHERE id = $1', [pur.id, status, txId]);
    /* after a refund the listing does not come back by itself: the seller can put it up again */
    await x.query('UPDATE listings SET status = $2, sold_at = CASE WHEN $2 = \'sold\' THEN now() ELSE sold_at END, updated_at = now() WHERE id = $1', [pur.listing_id, d.proposal === 'release' ? 'sold' : 'removed']);
    const r = await x.one("UPDATE disputes SET status = 'resolved', resolution = proposal, approved_by = $2, resolved_at = now() WHERE id = $1 RETURNING *", [d.id, admin.id]);
    await logAdmin(x, admin, roles, 'dispute.approve', 'dispute', d.id, {resolution: d.proposal, proposed_by: d.proposed_by});
    await sysMsg(x, pur.id, d.proposal === 'release' ? 'resolvedRelease' : 'resolvedRefund', {dispute: d.id});
    const total = parts.reduce((s, e) => s + (d.proposal === 'release' ? e.seller_amount : e.amount), 0);
    after.push(await notify(x, pur.buyer_id, d.proposal === 'release' ? 'disputeLostBuyer' : 'disputeRefund', {id: pur.id, dispute: d.id, total}));
    after.push(await notify(x, pur.seller_id, d.proposal === 'release' ? 'dealPaid' : 'disputeLostSeller', {id: pur.id, dispute: d.id, total}));
    return r;
  });
  await runAfter(after);
  return {dispute: out};
};

/* ---------- chat ---------- */
const canRead = (pur, u, admin) => admin || (u && (u.id === pur.buyer_id || u.id === pur.seller_id));
const messagesOf = async (pid, after = 0) => (await db.get().query(`SELECT m.id, m.sender_id, m.role, m.body, m.sys, m.created_at, f.key AS photo
  FROM messages m LEFT JOIN files f ON f.id = m.file_id WHERE m.purchase_id = $1 AND m.id > $2 ORDER BY m.id LIMIT 300`, [pid, after])).rows;
const say = async (u, b, role) => {
  const body = cleanText(b.body, 2000);
  const p = db.get();
  const pur = (await p.query('SELECT * FROM purchases WHERE id = $1', [String(b.id || '')])).rows[0];
  if (!pur || (role !== 'admin' && !canRead(pur, u))) fail(404, 'not_found');
  let fileId = null;
  if (b.photo) {
    const f = await m.fileOf(String(b.photo));
    if (!f || f.owner_id !== u.id || f.purpose !== 'chat') fail(400, 'bad_photo');
    fileId = f.id;
  }
  if (!body && !fileId) fail(400, 'empty');
  const r = role === 'admin' ? 'admin' : u.id === pur.buyer_id ? 'buyer' : 'seller';
  const msg = (await p.query('INSERT INTO messages (purchase_id, sender_id, role, body, file_id) VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at', [pur.id, u.id, r, body || null, fileId])).rows[0];
  /* the other side hears about it in Telegram at most once every 10 minutes per deal */
  const other = r === 'buyer' ? pur.seller_id : r === 'seller' ? pur.buyer_id : null;
  if (other) pingChat(pur.id, other);
  if (r === 'admin') { pingChat(pur.id, pur.buyer_id); pingChat(pur.id, pur.seller_id); }
  return {message: {id: msg.id, created_at: msg.created_at}};
};
const pinged = new Map();
const pingChat = (pid, uid) => {
  const k = pid + ':' + uid;
  if (Date.now() - (pinged.get(k) || 0) < 10 * 6e4) return;
  pinged.set(k, Date.now());
  db.get().query('SELECT tg_id, lang FROM users WHERE id = $1', [uid]).then(r => r.rows[0] && m.tellUser(r.rows[0], 'chatNew', {id: pid})).catch(() => {});
};

/* ---------- plug into the server ---------- */
module.exports = function plug({userRoute, adminRoute, API_HEAD}) {
  const wrap = fn => async c => {
    try { return await fn(c); }
    catch (e) { if (e instanceof ApiError) return [e.status, {error: e.code, ...(e.extra || {})}]; throw e; }
  };
  m.setHeldOf(async uid => {
    const rows = (await db.get().query("SELECT e.provider, sum(e.amount)::bigint AS s FROM escrow e JOIN purchases p ON p.id = e.purchase_id WHERE p.buyer_id = $1 AND e.status IN ('held', 'frozen') GROUP BY e.provider", [uid])).rows;
    return Object.fromEntries(rows.map(r => [r.provider, +r.s]));
  });
  m.setSaleCheck(async (uid, saleId, provider) => (await db.get().query(
    "SELECT p.id, p.completed_at FROM purchases p JOIN escrow e ON e.purchase_id = p.id AND e.provider = $3 WHERE p.id = $1 AND p.seller_id = $2 AND p.status = 'completed'", [saleId, uid, provider])).rows[0] || null);
  m.setSaleDates(async ids => {
    if (!ids.length) return {};
    const rows = (await db.get().query("SELECT id, completed_at FROM purchases WHERE id = ANY(string_to_array($1, ','))", [ids.join(',')])).rows;
    return Object.fromEntries(rows.map(r => [r.id, r.completed_at]));
  });
  m.setCanSee(async (u, f) => {
    if (f.owner_id === u.id) return true;
    if (f.purpose === 'chat') return !!(await db.get().query('SELECT 1 FROM messages ms JOIN purchases p ON p.id = ms.purchase_id WHERE ms.file_id = $1 AND (p.buyer_id = $2 OR p.seller_id = $2)', [f.id, u.id])).rows[0];
    return false;
  });
  m.setOverviewExtra(async () => (await db.get().query(`SELECT (SELECT count(*) FROM listings WHERE status = 'moderation')::int AS listings,
    (SELECT count(*) FROM disputes WHERE status <> 'resolved')::int AS disputes, (SELECT count(*) FROM purchases WHERE status IN ('paid', 'delivered'))::int AS deals`)).rows[0]);

  /* public catalog */
  userRoute('GET /api/listings', {}, wrap(async c => {
    const rows = (await db.get().query("SELECT * FROM listings WHERE status IN ('active', 'reserved') OR (status = 'sold' AND sold_at > now() - interval '24 hours') ORDER BY (status = 'sold'), created_at DESC LIMIT 200")).rows;
    const me = await auth.sessionUser(c.req, 'user');
    return [200, {items: await withExtras(rows, me)}];
  }));
  userRoute('GET /api/listing', {}, wrap(async c => {
    const l = (await db.get().query('SELECT * FROM listings WHERE id = $1', [c.url.searchParams.get('id') || ''])).rows[0];
    const me = await auth.sessionUser(c.req, 'user');
    if (!l || (!PUBLIC.includes(l.status) && !(me && me.id === l.seller_id))) fail(404, 'not_found');
    return [200, {listing: (await withExtras([l], me))[0]}];
  }));
  /* listing photos are public once the listing is; before that only through /api/file (owner) or the admin panel */
  userRoute('GET /api/photo', {}, wrap(async c => {
    const key = c.url.searchParams.get('key') || '';
    /* a listing that went through a deal keeps its photos visible, so the deal chats still show them */
    const ok = (await db.get().query("SELECT 1 FROM files f JOIN listing_photos p ON p.file_id = f.id JOIN listings l ON l.id = p.listing_id WHERE f.key = $1 AND (l.status IN ('active', 'reserved', 'sold') OR EXISTS (SELECT 1 FROM purchases pu WHERE pu.listing_id = l.id))", [key])).rows[0];
    if (!ok) fail(404, 'not_found');
    await m.sendFile(c.res, key, {...API_HEAD, 'Cache-Control': 'public, max-age=86400'});
  }));
  userRoute('POST /api/listings', {auth: true}, wrap(async c => {
    if (auth.tooMany('listing ' + c.user.id, 20, 60 * 6e4)) fail(429, 'too_many');
    return [200, await createListing(c.user, c.body)];
  }));
  userRoute('GET /api/my/listings', {auth: true}, wrap(async c => {
    const rows = (await db.get().query('SELECT * FROM listings WHERE seller_id = $1 ORDER BY created_at DESC LIMIT 100', [c.user.id])).rows;
    return [200, {items: await withExtras(rows, c.user)}];
  }));
  userRoute('POST /api/listings/remove', {auth: true}, wrap(async c => {
    const r = (await db.get().query("UPDATE listings SET status = 'removed', updated_at = now() WHERE id = $1 AND seller_id = $2 AND status IN ('moderation', 'active', 'rejected') RETURNING id", [String(c.body.id || ''), c.user.id])).rows[0];
    if (!r) fail(409, 'wrong_state');
    auth.audit(c.user.id, 'listing.remove', null, {id: r.id});
    return [200, {done: true}];
  }));

  /* deals */
  userRoute('POST /api/purchases', {auth: true}, wrap(async c => {
    if (auth.tooMany('buy ' + c.user.id, 30, 60 * 6e4)) fail(429, 'too_many');
    return [200, await buy(c.user, c.body)];
  }));
  userRoute('GET /api/purchases', {auth: true}, wrap(async c => {
    const rows = (await db.get().query(`SELECT p.*, l.level, l.diamonds, (SELECT f.key FROM listing_photos lp JOIN files f ON f.id = lp.file_id WHERE lp.listing_id = l.id ORDER BY lp.pos LIMIT 1) AS photo,
      ub.name AS buyer_name, us.name AS seller_name, (SELECT max(id) FROM messages WHERE purchase_id = p.id) AS last_msg, coalesce(cr.last_id, 0) AS read_id,
      (SELECT count(*) FROM messages mm WHERE mm.purchase_id = p.id AND mm.id > coalesce(cr.last_id, 0) AND (mm.sender_id IS NULL OR mm.sender_id <> $1))::int AS unread,
      (SELECT row_to_json(r) FROM reviews r WHERE r.purchase_id = p.id) AS review
      FROM purchases p JOIN listings l ON l.id = p.listing_id JOIN users ub ON ub.id = p.buyer_id JOIN users us ON us.id = p.seller_id
      LEFT JOIN chat_reads cr ON cr.purchase_id = p.id AND cr.user_id = $1
      WHERE p.buyer_id = $1 OR p.seller_id = $1 ORDER BY coalesce((SELECT max(created_at) FROM messages WHERE purchase_id = p.id), p.created_at) DESC LIMIT 100`, [c.user.id])).rows;
    const parts = rows.length ? (await db.get().query("SELECT * FROM escrow WHERE purchase_id = ANY(string_to_array($1, ','))", [rows.map(r => r.id).join(',')])).rows : [];
    return [200, {items: rows.map(r => pubPurchase(r, c.user.id, {level: r.level, diamonds: r.diamonds, photo: r.photo, buyer_name: r.buyer_name, seller_name: r.seller_name,
      unread: r.unread, review: r.review, parts: parts.filter(e => e.purchase_id === r.id).map(e => ({provider: e.provider, amount: e.amount, fee: e.fee, seller_amount: e.seller_amount, status: e.status}))}))}];
  }));
  userRoute('GET /api/purchases/messages', {auth: true}, wrap(async c => {
    const p = db.get(), id = c.url.searchParams.get('id') || '';
    const pur = (await p.query('SELECT * FROM purchases WHERE id = $1', [id])).rows[0];
    if (!pur || !canRead(pur, c.user)) fail(404, 'not_found');
    const items = await messagesOf(id, +c.url.searchParams.get('after') || 0);
    if (items.length) await p.query('INSERT INTO chat_reads (purchase_id, user_id, last_id) VALUES ($1, $2, $3) ON CONFLICT (purchase_id, user_id) DO UPDATE SET last_id = greatest(chat_reads.last_id, $3)',
      [id, c.user.id, items[items.length - 1].id]);
    const dispute = (await p.query('SELECT id, status, reason, opened_by, resolution FROM disputes WHERE purchase_id = $1 ORDER BY created_at DESC LIMIT 1', [id])).rows[0] || null;
    return [200, {purchase: pubPurchase(pur, c.user.id), items, dispute}];
  }));
  userRoute('POST /api/purchases/message', {auth: true}, wrap(async c => {
    if (auth.tooMany('chat ' + c.user.id, 120, 10 * 6e4)) fail(429, 'too_many');
    return [200, await say(c.user, c.body, 'user')];
  }));
  userRoute('POST /api/purchases/delivered', {auth: true}, wrap(async c => [200, await delivered(c.user, c.body)]));
  userRoute('POST /api/purchases/confirm', {auth: true}, wrap(async c => [200, await confirm(c.user, c.body)]));
  userRoute('POST /api/purchases/cancel', {auth: true}, wrap(async c => [200, await cancel(c.user, c.body)]));
  userRoute('POST /api/purchases/dispute', {auth: true}, wrap(async c => [200, await openDispute(c.user, c.body)]));

  /* reviews: the buyer, once, after a completed deal */
  userRoute('POST /api/reviews', {auth: true}, wrap(async c => {
    const rating = int(c.body.rating, 1, 5);
    if (rating === null) fail(400, 'bad_rating');
    const pur = (await db.get().query('SELECT * FROM purchases WHERE id = $1', [String(c.body.purchase_id || '')])).rows[0];
    if (!pur || pur.buyer_id !== c.user.id) fail(404, 'not_found');
    if (pur.status !== 'completed') fail(409, 'wrong_state');
    try {
      await db.get().query('INSERT INTO reviews (purchase_id, seller_id, buyer_id, rating, body) VALUES ($1, $2, $3, $4, $5)', [pur.id, pur.seller_id, pur.buyer_id, rating, cleanText(c.body.body, 600)]);
    } catch (e) { if (e.code === '23505') fail(409, 'already_reviewed'); throw e; }
    return [200, {done: true}];
  }));
  userRoute('GET /api/reviews', {}, wrap(async c => {
    const rows = (await db.get().query(`SELECT r.purchase_id, r.rating, r.body, r.created_at, ub.name AS buyer_name, us.name AS seller_name, us.id AS seller_id, p.listing_id
      FROM reviews r JOIN users ub ON ub.id = r.buyer_id JOIN users us ON us.id = r.seller_id JOIN purchases p ON p.id = r.purchase_id ORDER BY r.created_at DESC LIMIT 100`)).rows;
    const avg = (await db.get().query('SELECT coalesce(avg(rating), 0)::float AS a, count(*)::int AS n FROM reviews')).rows[0];
    return [200, {items: rows, average: Math.round(avg.a * 10) / 10, count: avg.n}];
  }));

  /* ---------- admin: review listings, look into deals, resolve disputes together ---------- */
  adminRoute('GET /api/admin/listings', {role: 'any'}, wrap(async c => {
    const status = c.url.searchParams.get('status') || 'moderation';
    const rows = (await db.get().query("SELECT l.*, u.name AS seller_name, u.tg_username FROM listings l JOIN users u ON u.id = l.seller_id WHERE ($1 = 'all' OR l.status = $1) ORDER BY l.created_at " + (status === 'moderation' ? 'ASC' : 'DESC') + ' LIMIT 100', [status])).rows;
    const photos = await photosOf(rows.map(r => r.id));
    return [200, {items: rows.map(l => ({...pubListing(l, photos, {[l.seller_id]: {id: l.seller_id, name: l.seller_name, tg: l.tg_username}}, null), reject_reason: l.reject_reason}))}];
  }));
  adminRoute('POST /api/admin/listings/approve', {role: 'any'}, wrap(async c => [200, await moderate(c.admin, c.roles, c.body, true)]));
  adminRoute('POST /api/admin/listings/reject', {role: 'any'}, wrap(async c => [200, await moderate(c.admin, c.roles, c.body, false)]));
  adminRoute('POST /api/admin/listings/take-down', {role: 'any'}, wrap(async c => [200, await moderate(c.admin, c.roles, {...c.body, takeDown: true}, false)]));
  adminRoute('GET /api/admin/disputes', {role: 'any'}, wrap(async c => {
    const status = c.url.searchParams.get('status') || 'open';
    const rows = (await db.get().query(`SELECT d.*, p.price, p.listing_id, p.buyer_id, p.seller_id, ub.name AS buyer_name, us.name AS seller_name, uo.name AS opened_name,
      pp.name AS proposed_name, ua.name AS approved_name FROM disputes d JOIN purchases p ON p.id = d.purchase_id JOIN users ub ON ub.id = p.buyer_id JOIN users us ON us.id = p.seller_id
      JOIN users uo ON uo.id = d.opened_by LEFT JOIN users pp ON pp.id = d.proposed_by LEFT JOIN users ua ON ua.id = d.approved_by
      WHERE ($1 = 'all' OR ($1 = 'open' AND d.status <> 'resolved')) ORDER BY d.created_at DESC LIMIT 100`, [status])).rows;
    const parts = rows.length ? (await db.get().query("SELECT * FROM escrow WHERE purchase_id = ANY(string_to_array($1, ','))", [rows.map(r => r.purchase_id).join(',')])).rows : [];
    return [200, {items: rows.map(d => ({...d, parts: parts.filter(e => e.purchase_id === d.purchase_id), mine: d.proposed_by === c.admin.id}))}];
  }));
  adminRoute('GET /api/admin/chat', {role: 'any'}, wrap(async c => {
    const id = c.url.searchParams.get('id') || '';
    const pur = (await db.get().query('SELECT * FROM purchases WHERE id = $1', [id])).rows[0];
    if (!pur) fail(404, 'not_found');
    auth.audit(c.admin.id, 'admin.read_chat', c.ip, {purchase: id});
    return [200, {purchase: pubPurchase(pur, null), items: await messagesOf(id)}];
  }));
  adminRoute('POST /api/admin/chat', {role: 'any'}, wrap(async c => {
    const pur = (await db.get().query("SELECT status FROM purchases WHERE id = $1", [String(c.body.id || '')])).rows[0];
    if (!pur) fail(404, 'not_found');
    if (pur.status !== 'disputed') fail(409, 'wrong_state');
    return [200, await say(c.admin, c.body, 'admin')];
  }));
  adminRoute('POST /api/admin/disputes/propose', {role: 'any'}, wrap(async c => [200, await propose(c.admin, c.roles, c.body)]));
  adminRoute('POST /api/admin/disputes/approve', {role: 'any'}, wrap(async c => [200, await decideProposal(c.admin, c.roles, c.body, true)]));
  adminRoute('POST /api/admin/disputes/disagree', {role: 'any'}, wrap(async c => [200, await decideProposal(c.admin, c.roles, c.body, false)]));
  adminRoute('GET /api/admin/purchases', {role: 'any'}, wrap(async c => {
    const rows = (await db.get().query(`SELECT p.*, ub.name AS buyer_name, us.name AS seller_name FROM purchases p JOIN users ub ON ub.id = p.buyer_id JOIN users us ON us.id = p.seller_id
      ORDER BY p.created_at DESC LIMIT 100`)).rows;
    return [200, {items: rows}];
  }));
  return {};
};
