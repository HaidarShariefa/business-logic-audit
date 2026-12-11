CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT,
  plan TEXT DEFAULT 'free',
  credits REAL DEFAULT 0,
  referral_code TEXT,
  referred_by INTEGER,
  trial_used INTEGER DEFAULT 0,
  trial_ends TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  organizer_id INTEGER,
  title TEXT,
  price REAL,
  stock INTEGER,
  max_per_user INTEGER DEFAULT 4
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  user_id INTEGER,
  event_id INTEGER,
  qty INTEGER,
  unit_price REAL,
  total REAL,
  status TEXT,
  coupon TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS coupons (
  code TEXT,
  percent INTEGER,
  max_uses INTEGER,
  used INTEGER DEFAULT 0,
  expires_at TEXT
);

CREATE TABLE IF NOT EXISTS gift_cards (
  code TEXT PRIMARY KEY,
  amount REAL,
  redeemed INTEGER DEFAULT 0,
  redeemed_by INTEGER
);

INSERT OR IGNORE INTO users (id, email, plan, credits, referral_code) VALUES (1, 'alex@example.com', 'free', 0, 'ALEX-REF');
INSERT OR IGNORE INTO events (id, organizer_id, title, price, stock, max_per_user) VALUES (1, 1, 'Jazz night', 25.00, 100, 4);
INSERT OR IGNORE INTO coupons (code, percent, max_uses, used, expires_at) VALUES ('SPRING50', 50, 100, 0, '2025-04-30');
INSERT OR IGNORE INTO coupons (code, percent, max_uses, used, expires_at) VALUES ('LAUNCH', 100, 1, 0, NULL);
INSERT OR IGNORE INTO gift_cards (code, amount) VALUES ('GIFT-DEMO-0001', 20.00);
