'use strict';
/* Database: connection pool and schema.
   Money is kept in dirams (1 somoni = 100 dirams) as whole numbers, never as floats.
   The rules that protect money live in PostgreSQL itself, so a bug in the site code cannot break them:
   - ledger tables are append-only: UPDATE, DELETE and TRUNCATE are refused
   - every ledger transaction must sum to zero for each wallet type (Dushanbe City, Alif) at commit
   - a wallet balance changes only through a ledger entry; a direct UPDATE of a balance is refused
   - user wallets can never go below zero, so the same money cannot be spent twice even by parallel requests
   - a decided deposit or withdrawal can never be changed again */
const {Pool} = require('./pg.js');

const MIGRATIONS = [
/* 1: accounts, wallets, ledger, deposits, withdrawals, files, notifications, logs */
`
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only', TG_TABLE_NAME USING ERRCODE = 'P0001';
END $$;

CREATE SEQUENCE user_no START 100;
CREATE TABLE users (
  id TEXT PRIMARY KEY DEFAULT 'U-' || lpad(nextval('user_no')::text, 4, '0'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  pass_hash TEXT NOT NULL,
  tg_id BIGINT NOT NULL UNIQUE,
  tg_username TEXT,
  tg_username_lc TEXT UNIQUE,
  tg_first TEXT,
  tg_last TEXT,
  phone TEXT UNIQUE CHECK (phone ~ '^[0-9]{10,15}$'),
  lang TEXT NOT NULL DEFAULT 'ru' CHECK (lang IN ('tg', 'ru', 'en')),
  blocked BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

/* ---------- wallets and the ledger ---------- */
CREATE TABLE wallets (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT REFERENCES users(id),
  provider TEXT NOT NULL CHECK (provider IN ('dc', 'alif')),
  kind TEXT NOT NULL CHECK (kind IN ('user', 'clearing', 'escrow', 'fees', 'payout')),
  balance BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, provider),
  CONSTRAINT wallet_owner CHECK ((kind = 'user') = (user_id IS NOT NULL)),
  CONSTRAINT wallet_not_negative CHECK (kind = 'clearing' OR balance >= 0)
);
CREATE UNIQUE INDEX wallets_user ON wallets(user_id, provider) WHERE kind = 'user';
CREATE UNIQUE INDEX wallets_system ON wallets(kind, provider) WHERE kind <> 'user';

CREATE TABLE ledger_tx (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  ref_type TEXT,
  ref_id TEXT,
  idem_key TEXT UNIQUE,
  reverses_tx BIGINT UNIQUE REFERENCES ledger_tx(id),
  actor TEXT NOT NULL,
  memo TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ledger_tx_ref ON ledger_tx(ref_type, ref_id);

CREATE TABLE ledger_entries (
  id BIGSERIAL PRIMARY KEY,
  tx_id BIGINT NOT NULL REFERENCES ledger_tx(id),
  wallet_id BIGINT NOT NULL,
  provider TEXT NOT NULL,
  amount BIGINT NOT NULL CHECK (amount <> 0),
  balance_after BIGINT NOT NULL DEFAULT 0,
  FOREIGN KEY (wallet_id, provider) REFERENCES wallets(id, provider)
);
CREATE INDEX ledger_entries_wallet ON ledger_entries(wallet_id, id);
CREATE INDEX ledger_entries_tx ON ledger_entries(tx_id);

/* an entry moves the wallet balance; this is the only way a balance can change */
CREATE FUNCTION ledger_apply() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE nb BIGINT;
BEGIN
  UPDATE wallets SET balance = balance + NEW.amount, updated_at = now()
    WHERE id = NEW.wallet_id AND provider = NEW.provider RETURNING balance INTO nb;
  IF nb IS NULL THEN RAISE EXCEPTION 'wallet % (%) not found', NEW.wallet_id, NEW.provider; END IF;
  NEW.balance_after := nb;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_entries_apply BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION ledger_apply();

/* at commit every transaction must balance to zero within each wallet type */
CREATE FUNCTION ledger_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM ledger_entries WHERE tx_id = NEW.tx_id GROUP BY provider HAVING sum(amount) <> 0) THEN
    RAISE EXCEPTION 'ledger transaction % does not balance', NEW.tx_id USING ERRCODE = 'P0002';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_entries_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_balanced();

CREATE TRIGGER ledger_tx_ro BEFORE UPDATE OR DELETE ON ledger_tx FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER ledger_tx_ro_t BEFORE TRUNCATE ON ledger_tx FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
CREATE TRIGGER ledger_entries_ro BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER ledger_entries_ro_t BEFORE TRUNCATE ON ledger_entries FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE FUNCTION wallets_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.balance <> 0 THEN RAISE EXCEPTION 'a new wallet starts at zero'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.balance IS DISTINCT FROM OLD.balance AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'wallet balance changes only through the ledger' USING ERRCODE = 'P0003';
  END IF;
  IF NEW.id <> OLD.id OR NEW.provider <> OLD.provider OR NEW.kind <> OLD.kind OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'a wallet cannot be moved to another owner';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER wallets_guard BEFORE INSERT OR UPDATE ON wallets FOR EACH ROW EXECUTE FUNCTION wallets_guard();
CREATE TRIGGER wallets_no_delete BEFORE DELETE ON wallets FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER wallets_no_truncate BEFORE TRUNCATE ON wallets FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

INSERT INTO wallets (provider, kind) VALUES
  ('dc', 'clearing'), ('dc', 'escrow'), ('dc', 'fees'), ('dc', 'payout'),
  ('alif', 'clearing'), ('alif', 'escrow'), ('alif', 'fees'), ('alif', 'payout');

/* ---------- files (receipts, listing photos, chat photos) ---------- */
CREATE TABLE files (
  id BIGSERIAL PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  owner_id TEXT REFERENCES users(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('receipt', 'listing', 'chat')),
  mime TEXT NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
  size INT NOT NULL CHECK (size BETWEEN 1 AND 3000000),
  sha256 TEXT NOT NULL,
  data BYTEA NOT NULL,
  tg_file_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX files_owner ON files(owner_id, created_at);

/* ---------- where money is sent: the site's receiving accounts and people's payout cards ---------- */
CREATE TABLE payment_accounts (
  id BIGSERIAL PRIMARY KEY,
  owner TEXT NOT NULL CHECK (owner IN ('site', 'user')),
  user_id TEXT REFERENCES users(id),
  provider TEXT NOT NULL CHECK (provider IN ('dc', 'alif')),
  number TEXT NOT NULL CHECK (number ~ '^[0-9]{9,19}$'),
  holder TEXT NOT NULL CHECK (length(holder) BETWEEN 2 AND 80),
  note TEXT CHECK (length(note) <= 200),
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((owner = 'user') = (user_id IS NOT NULL))
);
CREATE INDEX payment_accounts_site ON payment_accounts(provider) WHERE owner = 'site' AND active;
CREATE INDEX payment_accounts_user ON payment_accounts(user_id) WHERE owner = 'user';

/* ---------- deposits: money comes in only after the admin of that wallet confirms it really arrived ---------- */
CREATE SEQUENCE deposit_no;
CREATE TABLE deposits (
  id TEXT PRIMARY KEY DEFAULT 'D-' || lpad(nextval('deposit_no')::text, 6, '0'),
  user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL CHECK (provider IN ('dc', 'alif')),
  amount BIGINT NOT NULL CHECK (amount > 0 AND amount <= 100000000),
  credited BIGINT CHECK (credited > 0 AND credited <= 100000000),
  account_id BIGINT REFERENCES payment_accounts(id),
  payer_ref TEXT CHECK (length(payer_ref) <= 120),
  receipt_file BIGINT REFERENCES files(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  idem_key TEXT NOT NULL CHECK (length(idem_key) BETWEEN 8 AND 80),
  reject_reason TEXT CHECK (length(reject_reason) <= 300),
  decided_by TEXT REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  ledger_tx BIGINT UNIQUE REFERENCES ledger_tx(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, idem_key),
  CHECK ((status = 'approved') = (ledger_tx IS NOT NULL AND credited IS NOT NULL)),
  CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE INDEX deposits_pending ON deposits(provider, created_at) WHERE status = 'pending';
CREATE INDEX deposits_user ON deposits(user_id, created_at DESC);

/* ---------- withdrawals: the money is held at once; the admin marks it paid only after a real transfer ---------- */
CREATE SEQUENCE withdrawal_no;
CREATE TABLE withdrawals (
  id TEXT PRIMARY KEY DEFAULT 'W-' || lpad(nextval('withdrawal_no')::text, 6, '0'),
  user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL CHECK (provider IN ('dc', 'alif')),
  amount BIGINT NOT NULL CHECK (amount > 0 AND amount <= 100000000),
  card_number TEXT NOT NULL CHECK (card_number ~ '^[0-9]{9,19}$'),
  card_holder TEXT NOT NULL CHECK (length(card_holder) BETWEEN 2 AND 80),
  sale_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'rejected', 'cancelled')),
  idem_key TEXT NOT NULL CHECK (length(idem_key) BETWEEN 8 AND 80),
  hold_tx BIGINT NOT NULL UNIQUE REFERENCES ledger_tx(id),
  final_tx BIGINT UNIQUE REFERENCES ledger_tx(id),
  paid_ref TEXT CHECK (length(paid_ref) <= 120),
  reject_reason TEXT CHECK (length(reject_reason) <= 300),
  decided_by TEXT REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  late_notified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, idem_key),
  CHECK ((status = 'pending') = (final_tx IS NULL)),
  CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE INDEX withdrawals_pending ON withdrawals(provider, created_at) WHERE status = 'pending';
CREATE INDEX withdrawals_user ON withdrawals(user_id, created_at DESC);

/* a decided request is final: nothing about it may change again */
CREATE FUNCTION decided_is_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'pending' THEN RAISE EXCEPTION '% % is already decided', TG_TABLE_NAME, OLD.id USING ERRCODE = 'P0004'; END IF;
  IF NEW.user_id <> OLD.user_id OR NEW.provider <> OLD.provider OR NEW.amount <> OLD.amount OR NEW.idem_key <> OLD.idem_key THEN
    RAISE EXCEPTION '% % cannot be rewritten', TG_TABLE_NAME, OLD.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deposits_final BEFORE UPDATE ON deposits FOR EACH ROW EXECUTE FUNCTION decided_is_final();
CREATE TRIGGER withdrawals_final BEFORE UPDATE ON withdrawals FOR EACH ROW EXECUTE FUNCTION decided_is_final();
CREATE TRIGGER deposits_no_delete BEFORE DELETE ON deposits FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER withdrawals_no_delete BEFORE DELETE ON withdrawals FOR EACH ROW EXECUTE FUNCTION forbid_change();

/* ---------- notifications shown on the site (texts come from the language files) ---------- */
CREATE TABLE notifications (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  params JSONB NOT NULL DEFAULT '{}',
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user ON notifications(user_id, id DESC);

/* ---------- logs: append-only ---------- */
CREATE TABLE admin_actions (
  id BIGSERIAL PRIMARY KEY,
  admin_id TEXT NOT NULL REFERENCES users(id),
  roles TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX admin_actions_target ON admin_actions(target_type, target_id);
CREATE TABLE audit_logs (
  id BIGSERIAL PRIMARY KEY,
  actor TEXT,
  event TEXT NOT NULL,
  ip TEXT,
  details JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_time ON audit_logs(created_at DESC);
CREATE TRIGGER admin_actions_ro BEFORE UPDATE OR DELETE ON admin_actions FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER admin_actions_ro_t BEFORE TRUNCATE ON admin_actions FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
CREATE TRIGGER audit_logs_ro BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER audit_logs_ro_t BEFORE TRUNCATE ON audit_logs FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
`,
/* 2: listings with admin review, purchases with escrow, deal chats, disputes needing both admins, reviews */
`
CREATE SEQUENCE listing_no;
CREATE TABLE listings (
  id TEXT PRIMARY KEY DEFAULT 'L-' || lpad(nextval('listing_no')::text, 6, '0'),
  seller_id TEXT NOT NULL REFERENCES users(id),
  level INT NOT NULL CHECK (level BETWEEN 1 AND 100),
  diamonds INT NOT NULL DEFAULT 0 CHECK (diamonds BETWEEN 0 AND 10000000),
  sets INT NOT NULL DEFAULT 0 CHECK (sets BETWEEN 0 AND 100000),
  evo INT NOT NULL DEFAULT 0 CHECK (evo BETWEEN 0 AND 1000),
  emotes INT NOT NULL DEFAULT 0 CHECK (emotes BETWEEN 0 AND 100000),
  prime INT NOT NULL DEFAULT 0 CHECK (prime BETWEEN 0 AND 100),
  binds TEXT NOT NULL CHECK (length(binds) BETWEEN 1 AND 200),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  price BIGINT NOT NULL CHECK (price >= 100 AND price <= 5000000),
  status TEXT NOT NULL DEFAULT 'moderation' CHECK (status IN ('moderation', 'active', 'rejected', 'reserved', 'sold', 'removed')),
  reject_reason TEXT CHECK (length(reject_reason) <= 300),
  idem_key TEXT NOT NULL CHECK (length(idem_key) BETWEEN 8 AND 80),
  moderated_by TEXT REFERENCES users(id),
  moderated_at TIMESTAMPTZ,
  sold_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (seller_id, idem_key)
);
CREATE INDEX listings_public ON listings(status, created_at DESC);
CREATE INDEX listings_seller ON listings(seller_id, created_at DESC);
CREATE TABLE listing_photos (
  listing_id TEXT NOT NULL REFERENCES listings(id),
  pos INT NOT NULL CHECK (pos BETWEEN 0 AND 9),
  file_id BIGINT NOT NULL REFERENCES files(id),
  PRIMARY KEY (listing_id, pos)
);

CREATE SEQUENCE purchase_no;
CREATE TABLE purchases (
  id TEXT PRIMARY KEY DEFAULT 'P-' || lpad(nextval('purchase_no')::text, 6, '0'),
  listing_id TEXT NOT NULL REFERENCES listings(id),
  buyer_id TEXT NOT NULL REFERENCES users(id),
  seller_id TEXT NOT NULL REFERENCES users(id),
  price BIGINT NOT NULL CHECK (price > 0),
  fee_bp INT NOT NULL CHECK (fee_bp BETWEEN 0 AND 5000),
  status TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'delivered', 'completed', 'cancelled', 'disputed', 'refunded')),
  idem_key TEXT NOT NULL CHECK (length(idem_key) BETWEEN 8 AND 80),
  reserve_tx BIGINT NOT NULL UNIQUE REFERENCES ledger_tx(id),
  settle_tx BIGINT UNIQUE REFERENCES ledger_tx(id),
  cancel_asked BOOLEAN NOT NULL DEFAULT false,
  delivered_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (buyer_id, idem_key),
  CHECK (buyer_id <> seller_id)
);
/* one listing can have only one open deal, whatever happens at the same moment */
CREATE UNIQUE INDEX purchases_one_open ON purchases(listing_id) WHERE status IN ('paid', 'delivered', 'disputed');
CREATE INDEX purchases_buyer ON purchases(buyer_id, created_at DESC);
CREATE INDEX purchases_seller ON purchases(seller_id, created_at DESC);
ALTER TABLE withdrawals ADD CONSTRAINT withdrawals_sale FOREIGN KEY (sale_id) REFERENCES purchases(id);

/* each part of the price keeps its source wallet; the 10 % fee is taken from the seller's part, never added for the buyer */
CREATE TABLE escrow (
  purchase_id TEXT NOT NULL REFERENCES purchases(id),
  provider TEXT NOT NULL CHECK (provider IN ('dc', 'alif')),
  amount BIGINT NOT NULL CHECK (amount > 0),
  fee BIGINT NOT NULL CHECK (fee >= 0),
  seller_amount BIGINT NOT NULL CHECK (seller_amount >= 0),
  status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'frozen', 'released', 'refunded')),
  PRIMARY KEY (purchase_id, provider),
  CHECK (fee + seller_amount = amount)
);
CREATE FUNCTION escrow_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('released', 'refunded') THEN RAISE EXCEPTION 'escrow % % is already settled', OLD.purchase_id, OLD.provider USING ERRCODE = 'P0005'; END IF;
  IF NEW.amount <> OLD.amount OR NEW.fee <> OLD.fee OR NEW.seller_amount <> OLD.seller_amount OR NEW.provider <> OLD.provider OR NEW.purchase_id <> OLD.purchase_id THEN
    RAISE EXCEPTION 'escrow amounts cannot be changed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER escrow_guard BEFORE UPDATE ON escrow FOR EACH ROW EXECUTE FUNCTION escrow_guard();
CREATE TRIGGER escrow_no_delete BEFORE DELETE ON escrow FOR EACH ROW EXECUTE FUNCTION forbid_change();

/* deal chat: kept as it was written (it is the evidence in a dispute) */
CREATE TABLE messages (
  id BIGSERIAL PRIMARY KEY,
  purchase_id TEXT NOT NULL REFERENCES purchases(id),
  sender_id TEXT REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('buyer', 'seller', 'admin', 'system')),
  body TEXT CHECK (length(body) <= 2000),
  file_id BIGINT REFERENCES files(id),
  sys JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (body IS NOT NULL OR file_id IS NOT NULL OR sys IS NOT NULL)
);
CREATE INDEX messages_purchase ON messages(purchase_id, id);
CREATE TRIGGER messages_ro BEFORE UPDATE OR DELETE ON messages FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TABLE chat_reads (
  purchase_id TEXT NOT NULL REFERENCES purchases(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  last_id BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (purchase_id, user_id)
);

CREATE SEQUENCE dispute_no;
CREATE TABLE disputes (
  id TEXT PRIMARY KEY DEFAULT 'B-' || lpad(nextval('dispute_no')::text, 6, '0'),
  purchase_id TEXT NOT NULL REFERENCES purchases(id),
  opened_by TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 3 AND 1000),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'proposed', 'resolved')),
  proposal TEXT CHECK (proposal IN ('release', 'refund')),
  proposal_note TEXT CHECK (length(proposal_note) <= 1000),
  proposed_by TEXT REFERENCES users(id),
  proposed_at TIMESTAMPTZ,
  resolution TEXT CHECK (resolution IN ('release', 'refund')),
  approved_by TEXT REFERENCES users(id),
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  /* two different admins: one proposes, the other approves */
  CHECK (approved_by IS NULL OR approved_by <> proposed_by),
  CHECK ((status = 'resolved') = (resolution IS NOT NULL AND approved_by IS NOT NULL))
);
CREATE UNIQUE INDEX disputes_one_open ON disputes(purchase_id) WHERE status <> 'resolved';
CREATE TRIGGER disputes_no_delete BEFORE DELETE ON disputes FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE reviews (
  purchase_id TEXT PRIMARY KEY REFERENCES purchases(id),
  seller_id TEXT NOT NULL REFERENCES users(id),
  buyer_id TEXT NOT NULL REFERENCES users(id),
  rating INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body TEXT NOT NULL DEFAULT '' CHECK (length(body) <= 600),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX reviews_seller ON reviews(seller_id, created_at DESC);
CREATE INDEX reviews_time ON reviews(created_at DESC);
`,
/* 3: each balance has one receiving number (Balance 1: a Dushanbe City card, Balance 2: Alif); if there were several,
   the newest stays. A top-up can carry the customer's question; a withdrawal names the bank of the card.
   Admins the owner adds in the panel. */
`
UPDATE payment_accounts p SET active = false WHERE owner = 'site' AND active AND id < (SELECT max(q.id) FROM payment_accounts q WHERE q.owner = 'site' AND q.active AND q.provider = p.provider);
CREATE UNIQUE INDEX payment_accounts_one_site ON payment_accounts(provider) WHERE owner = 'site' AND active;
ALTER TABLE deposits ADD COLUMN comment TEXT CHECK (length(comment) <= 500);
ALTER TABLE payment_accounts ADD COLUMN bank TEXT CHECK (length(bank) <= 40);
ALTER TABLE withdrawals ADD COLUMN card_bank TEXT CHECK (length(card_bank) <= 40);
CREATE TABLE admin_roles (
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('full', 'dc', 'alif', 'market')),
  added_by TEXT NOT NULL REFERENCES users(id),
  added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role)
);
`,
/* 4: the support chat inside the site: one conversation per person, answered by the AI helper (when it is switched on)
   and by the admins from the panel. Messages are never changed or deleted. Small site settings (the AI switch) live in app_settings.
   The AI also answers in deal chats when asked ("@AI"): its messages there have the role 'ai'. */
`
CREATE TABLE support_threads (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'answered', 'ai')),
  last_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_read BIGINT NOT NULL DEFAULT 0,
  told_admins_at TIMESTAMPTZ,
  told_user_at TIMESTAMPTZ,
  ai_quiet_until TIMESTAMPTZ,
  ai_from BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX support_threads_list ON support_threads(status, last_at);
CREATE TABLE support_messages (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES support_threads(user_id),
  sender_id TEXT REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('user', 'admin', 'ai')),
  body TEXT CHECK (length(body) <= 4000),
  file_id BIGINT REFERENCES files(id),
  handoff BOOLEAN NOT NULL DEFAULT false,
  reply_to BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (body IS NOT NULL OR file_id IS NOT NULL),
  CHECK ((role = 'ai') = (sender_id IS NULL)),
  CHECK (reply_to IS NULL OR role = 'ai')
);
CREATE INDEX support_messages_user ON support_messages(user_id, id);
CREATE INDEX support_messages_ai ON support_messages(created_at) WHERE role = 'ai';
CREATE TABLE app_settings (
  key TEXT PRIMARY KEY CHECK (length(key) <= 40),
  value TEXT NOT NULL CHECK (length(value) <= 200),
  updated_by TEXT REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER support_messages_ro BEFORE UPDATE OR DELETE ON support_messages FOR EACH ROW EXECUTE FUNCTION forbid_change();
ALTER TABLE messages DROP CONSTRAINT messages_role_check;
ALTER TABLE messages ADD CONSTRAINT messages_role_check CHECK (role IN ('buyer', 'seller', 'admin', 'system', 'ai'));
CREATE INDEX messages_ai ON messages(created_at) WHERE role = 'ai';
`,
/* 5: a deal starts as a chat. "Buy" opens a chat with the seller and no money moves ('talk'); they agree, the seller may lower
   the price for this buyer, then the buyer pays in the chat ('paid', paid_at): from then on it is the deal as before, and its
   24-hour clocks count from the payment. A chat that was never paid closes when the account is sold or taken off ('closed').
   Listings of admins other than the owner hide the seller's name from everyone but the owner (hide_seller). */
`
ALTER TABLE purchases DROP CONSTRAINT purchases_status_check;
ALTER TABLE purchases ADD CONSTRAINT purchases_status_check CHECK (status IN ('talk', 'closed', 'paid', 'delivered', 'completed', 'cancelled', 'disputed', 'refunded'));
ALTER TABLE purchases ALTER COLUMN status SET DEFAULT 'talk';
ALTER TABLE purchases ALTER COLUMN reserve_tx DROP NOT NULL;
ALTER TABLE purchases ADD COLUMN paid_at TIMESTAMPTZ;
ALTER TABLE purchases ADD COLUMN pay_idem TEXT CHECK (length(pay_idem) BETWEEN 8 AND 80);
UPDATE purchases SET paid_at = created_at;
/* a copy made before this change has no paid_at: a paid deal from it was paid when it was made */
CREATE FUNCTION purchases_paid_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.paid_at IS NULL AND NEW.status NOT IN ('talk', 'closed') THEN NEW.paid_at := NEW.created_at; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER purchases_paid_at BEFORE INSERT ON purchases FOR EACH ROW EXECUTE FUNCTION purchases_paid_at();
ALTER TABLE purchases ADD CONSTRAINT purchases_paid_tx CHECK ((status IN ('talk', 'closed')) = (reserve_tx IS NULL));
ALTER TABLE purchases ADD CONSTRAINT purchases_paid_time CHECK ((status IN ('talk', 'closed')) = (paid_at IS NULL));
/* one open chat per buyer and account */
CREATE UNIQUE INDEX purchases_one_talk ON purchases(listing_id, buyer_id) WHERE status = 'talk';
ALTER TABLE listings ADD COLUMN hide_seller BOOLEAN NOT NULL DEFAULT false;
UPDATE listings SET hide_seller = true WHERE seller_id IN (SELECT user_id FROM admin_roles);
`,
/* 6: a top-up an admin rejects as a fake receipt is marked so (fake). After two of them the account is blocked by itself
   (blocked_at, blocked_reason). The owner or an admin with all rights can unblock it; the count starts again from then
   (unblocked_at). Whose name is hidden goes by who is an admin now, so the listings' hide_seller mark is no longer used */
`
ALTER TABLE deposits ADD COLUMN fake BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE deposits ADD CONSTRAINT deposits_fake_rejected CHECK (NOT fake OR status = 'rejected');
CREATE INDEX deposits_fake ON deposits(user_id, decided_at) WHERE fake;
ALTER TABLE users ADD COLUMN blocked_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN blocked_reason TEXT CHECK (length(blocked_reason) <= 40);
ALTER TABLE users ADD COLUMN unblocked_at TIMESTAMPTZ;
UPDATE listings SET hide_seller = false WHERE hide_seller;
`
];

let pool = null;
const open = url => { pool = new Pool(url, {max: +process.env.PG_POOL || 8, setup: ["SET statement_timeout = '20s'", "SET idle_in_transaction_session_timeout = '60s'"]}); return pool; };
const get = () => { if (!pool) throw new Error('database is not open'); return pool; };

/* applies the migrations that are not in the database yet; an advisory lock keeps two servers
   (old and new copy during a deploy) from doing it at the same time */
const migrate = async () => {
  const p = get();
  return p.tx(async t => {
    await t.query('SELECT pg_advisory_xact_lock(717171)');
    await t.query('CREATE TABLE IF NOT EXISTS schema_migrations (version INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const done = new Set((await t.many('SELECT version FROM schema_migrations')).map(r => r.version));
    const applied = [];
    for (let i = 0; i < MIGRATIONS.length; i++) {
      const v = i + 1;
      if (done.has(v)) continue;
      for (const stmt of splitSql(MIGRATIONS[i])) await t.query(stmt);
      await t.query('INSERT INTO schema_migrations (version) VALUES ($1)', [v]);
      applied.push(v);
    }
    return applied;
  });
};

/* splits a migration into statements; $$ ... $$ function bodies stay whole */
const splitSql = sql => {
  const out = []; let cur = '', inBody = false;
  for (const line of sql.split('\n')) {
    const trimmed = line.trim();
    if (!inBody && (trimmed === '' || trimmed.startsWith('/*') && trimmed.endsWith('*/'))) { if (cur.trim()) cur += '\n'; continue; }
    cur += line + '\n';
    const marks = (line.match(/\$\$/g) || []).length;
    if (marks % 2) inBody = !inBody;
    if (!inBody && trimmed.endsWith(';')) { out.push(cur.trim().replace(/;$/, '')); cur = ''; }
  }
  if (cur.trim()) out.push(cur.trim().replace(/;$/, ''));
  return out;
};

module.exports = {open, get, migrate, splitSql, MIGRATIONS};
