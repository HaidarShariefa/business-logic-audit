-- Demo data for local runs and tests ONLY. Never loaded in production (see server.js).
INSERT OR IGNORE INTO users (id, email, role, referral_code) VALUES (1, 'alex@example.com', 'user', 'ALEX-REF');
INSERT OR IGNORE INTO users (id, email, role, referral_code) VALUES (2, 'admin@example.com', 'admin', 'ADMIN-REF');
INSERT OR IGNORE INTO events (id, organizer_id, title, price_cents, stock, max_per_user, starts_at) VALUES (1, 1, 'Jazz night', 2500, 100, 4, '2026-12-31T20:00:00.000Z');
INSERT OR IGNORE INTO coupons (code, percent, max_uses, used, expires_at) VALUES ('SPRING50', 50, 100, 0, '2025-04-30T00:00:00.000Z');
INSERT OR IGNORE INTO coupons (code, percent, max_uses, used, expires_at) VALUES ('LAUNCH', 100, 1, 0, NULL);
INSERT OR IGNORE INTO gift_cards (code, amount_cents) VALUES ('GIFT-9F3A7C21D4B86E05', 2000);
