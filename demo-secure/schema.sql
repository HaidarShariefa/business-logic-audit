-- Money is stored as whole cents (integers). The database itself refuses the states the rules forbid:
-- negative balances, negative stock, a coupon used more than its cap, a refund above the payment,
-- two claims by the same person, the same webhook event twice, edits to the ledger.

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro')),
  credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),  -- store credit: can be spent, never cashed out
  cash_cents INTEGER NOT NULL DEFAULT 0 CHECK (cash_cents >= 0),      -- money the user paid in: can be spent or withdrawn
  referral_code TEXT UNIQUE,
  trial_used INTEGER NOT NULL DEFAULT 0 CHECK (trial_used IN (0, 1)),
  trial_ends TEXT,
  phone TEXT  -- a verified phone number; one account per number
);
CREATE UNIQUE INDEX IF NOT EXISTS users_phone_unique ON users(phone) WHERE phone IS NOT NULL;

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  organizer_id INTEGER NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents BETWEEN 100 AND 1000000),
  stock INTEGER NOT NULL CHECK (stock >= 0),
  max_per_user INTEGER NOT NULL DEFAULT 4 CHECK (max_per_user BETWEEN 1 AND 10),
  starts_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  event_id INTEGER NOT NULL REFERENCES events(id),
  qty INTEGER NOT NULL CHECK (qty BETWEEN 1 AND 10),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents > 0),
  discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'cancelled', 'expired', 'refunded')),
  coupon TEXT,
  idempotency_key TEXT NOT NULL,
  paid_cents INTEGER NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  refunded_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0 AND refunded_cents <= paid_cents),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (user_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS coupons (
  code TEXT PRIMARY KEY,
  percent INTEGER NOT NULL CHECK (percent BETWEEN 1 AND 100),
  max_uses INTEGER NOT NULL CHECK (max_uses >= 1),
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0 AND used <= max_uses),
  expires_at TEXT
);

-- One use per person: the primary key makes a second use impossible, even for two requests at the same moment.
CREATE TABLE IF NOT EXISTS coupon_uses (
  code TEXT NOT NULL REFERENCES coupons(code),
  user_id INTEGER NOT NULL REFERENCES users(id),
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),
  PRIMARY KEY (code, user_id)
);

CREATE TABLE IF NOT EXISTS gift_cards (
  code TEXT PRIMARY KEY,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  redeemed INTEGER NOT NULL DEFAULT 0 CHECK (redeemed IN (0, 1)),
  redeemed_by INTEGER REFERENCES users(id)
);

-- A person can be referred once (primary key on the referee) and never by themselves.
-- The bonus is paid when the referee's first real order is paid, and taken back if that order is cancelled or refunded.
CREATE TABLE IF NOT EXISTS referral_claims (
  referee_id INTEGER PRIMARY KEY REFERENCES users(id),
  referrer_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'capped', 'revoked')),
  qualifying_order_id INTEGER REFERENCES orders(id),
  CHECK (referee_id <> referrer_id)
);

CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'failed')),
  idempotency_key TEXT NOT NULL,
  UNIQUE (user_id, idempotency_key)
);

-- Every provider event is applied once: the id is the primary key.
CREATE TABLE IF NOT EXISTS webhook_events (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  received_at TEXT NOT NULL
);

-- Payments we could not apply cleanly (wrong amount, order already expired, ...). A person looks at these.
CREATE TABLE IF NOT EXISTS payment_issues (
  id INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  at TEXT NOT NULL
);

-- Every money movement: who, when, why, and the balance afterwards. Append only.
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  balance TEXT NOT NULL CHECK (balance IN ('credit', 'cash')),
  delta_cents INTEGER NOT NULL CHECK (delta_cents <> 0),
  balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
  reason TEXT NOT NULL,
  ref TEXT,
  actor_id INTEGER,
  at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;

CREATE TABLE IF NOT EXISTS sms_log (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  phone TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS otp_codes (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  phone TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
