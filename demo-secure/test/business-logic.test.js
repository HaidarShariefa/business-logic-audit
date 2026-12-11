const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const { createApp } = require("../app");
const { PayoutRejected } = require("../lib/errors");
const { createRateLimiter } = require("../lib/limits");
const { createDb } = require("../db");
const session = require("../lib/session");

const SESSION_SECRET = "test-session-secret-test-session-secret";
const WEBHOOK_SECRET = "test-webhook-secret-test-webhook-secret";
const START = Date.parse("2026-06-01T12:00:00Z");

// A fresh app and database for every test. The database waits a few milliseconds on every call, so
// parallel requests really do overlap, like against a networked database.
async function setup(t, { scale = 1000, smsDailyCap, failPayout = null } = {}) {
  const db = createDb({ file: ":memory:", latencyMs: 5, seed: true });
  const clock = { now: START };
  const sms = [];
  const payouts = [];
  const app = createApp({
    db,
    sms: { send: async (phone, text) => { sms.push({ phone, text }); } },
    payout: { send: async (...args) => {
      if (failPayout === "rejected") throw new PayoutRejected("refused");
      if (failPayout === "unknown") throw new Error("timeout");
      payouts.push(args);
    } },
    config: { sessionSecret: SESSION_SECRET, webhookSecret: WEBHOOK_SECRET, now: () => clock.now, rateLimitScale: scale, smsDailyCap, log: () => {} },
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, url, { token, body, headers = {}, raw } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(raw ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text };
  };
  const tokenFor = (id) => session.sign(id, SESSION_SECRET);
  const addUser = (id, { role = "user", credit = 0, cash = 0, code } = {}) => {
    db.direct.run("INSERT INTO users (id, email, role, referral_code, phone) VALUES (?, ?, ?, ?, ?)", id, `user${id}@example.com`, role, code ?? `REF-${id}`, `+1666${String(id).padStart(7, "0")}`);
    if (credit) db.direct.run("UPDATE users SET credit_cents = ? WHERE id = ?", credit, id);
    if (cash) db.direct.run("UPDATE users SET cash_cents = ? WHERE id = ?", cash, id);
    return tokenFor(id);
  };
  let keyCounter = 0;
  const key = () => `key-${++keyCounter}-${crypto.randomBytes(4).toString("hex")}`;
  const order = (token, body, k = key()) => call("POST", "/api/orders", { token, body, headers: { "idempotency-key": k } });
  const row = (sql, ...p) => db.direct.get(sql, ...p);
  const signed = (event, secret = WEBHOOK_SECRET) => {
    const body = JSON.stringify({ created: Math.floor(clock.now / 1000), livemode: true, ...event });
    return { raw: body, headers: { "content-type": "application/json", "x-signature": crypto.createHmac("sha256", secret).update(body).digest("hex") } };
  };
  const webhook = (event) => call("POST", "/api/webhooks/payment", signed(event));
  const alex = tokenFor(1);
  const admin = tokenFor(2);
  const verify = (id) => db.direct.run("UPDATE users SET phone = ? WHERE id = ?", `+1777${String(id).padStart(7, "0")}`, id); // a verified phone number
  return { db, clock, sms, payouts, call, tokenFor, addUser, order, row, key, webhook, signed, verify, alex, admin };
}

// ---------- BL-02: price, quantity, amounts ----------

test("price, total, VIP and discount fields from the client are ignored: the server prices the order", async (t) => {
  const s = await setup(t);
  const res = await s.order(s.alex, { eventId: 1, qty: 2, price: 1, unitPrice: 1, total: 1, totalCents: 1, isVip: true, discount: 99, status: "paid" });
  assert.strictEqual(res.status, 201);
  assert.strictEqual(res.json.total_cents, 5000);
  assert.strictEqual(res.json.status, "pending");
  assert.strictEqual(s.row("SELECT unit_price_cents FROM orders WHERE id = ?", res.json.id).unit_price_cents, 2500);
});

test("quantity must be a whole number from 1 to 10, and an order must carry an Idempotency-Key", async (t) => {
  const s = await setup(t);
  for (const qty of [0, -1, -100, 1.5, "2", [2], { n: 2 }, 11, 1e9, null, true]) {
    assert.strictEqual((await s.order(s.alex, { eventId: 1, qty })).status, 400, JSON.stringify(qty));
  }
  assert.strictEqual((await s.call("POST", "/api/orders", { token: s.alex, body: { eventId: 1, qty: 1 } })).status, 400);
  assert.strictEqual((await s.order(s.alex, { eventId: "1", qty: 1 })).status, 400);
  assert.strictEqual((await s.order(s.alex, { eventId: 1, qty: 1 }, "short")).status, 400);
  assert.strictEqual(s.row("SELECT COUNT(*) n FROM orders").n, 0);
  assert.strictEqual(s.row("SELECT stock FROM events WHERE id = 1").stock, 100);
});

test("a negative or zero amount can never create credit: refunds and withdrawals refuse them", async (t) => {
  const s = await setup(t);
  const o = await s.order(s.alex, { eventId: 1, qty: 1 });
  for (const amountCents of [-5000, 0, 99, 100001, "5000", 1.5, null]) {
    assert.strictEqual((await s.call("POST", "/api/wallet/withdraw", { token: s.alex, body: { amountCents }, headers: { "idempotency-key": s.key() } })).status, 400, String(amountCents));
  }
  for (const amountCents of [-5000, 0, "5000", 1.5, null]) {
    assert.strictEqual((await s.call("POST", `/api/admin/orders/${o.json.id}/refund`, { token: s.admin, body: { amountCents, reason: "test" } })).status, 400, String(amountCents));
  }
  assert.strictEqual(s.row("SELECT credit_cents + cash_cents AS t FROM users WHERE id = 1").t, 0);
});

test("the database refuses the states the rules forbid", async (t) => {
  const s = await setup(t);
  const d = s.db.direct;
  assert.throws(() => d.run("UPDATE users SET credit_cents = -1 WHERE id = 1"), /CHECK/);
  assert.throws(() => d.run("UPDATE users SET cash_cents = -1 WHERE id = 1"), /CHECK/);
  assert.throws(() => d.run("UPDATE events SET stock = -1 WHERE id = 1"), /CHECK/);
  assert.throws(() => d.run("INSERT INTO coupons (code, percent, max_uses) VALUES ('BAD', 150, 1)"), /CHECK/);
  assert.throws(() => d.run("UPDATE coupons SET used = 2 WHERE code = 'LAUNCH'"), /CHECK/);
  assert.throws(() => d.run("INSERT INTO referral_claims (referee_id, referrer_id) VALUES (1, 1)"), /CHECK/);
  await s.order(s.alex, { eventId: 1, qty: 1 });
  assert.throws(() => d.run("UPDATE orders SET refunded_cents = 5 WHERE id = 1"), /CHECK/);
  assert.throws(() => d.run("UPDATE orders SET total_cents = -1 WHERE id = 1"), /CHECK/);
});

test("quote: the price comes from the database and the quantity is bounded", async (t) => {
  const s = await setup(t);
  assert.deepStrictEqual((await s.call("GET", "/api/quote?event=1&qty=3")).json, { unit_cents: 2500, qty: 3, total_cents: 7500 });
  for (const q of ["qty=0", "qty=5", "qty=-1", "qty=1.5", "qty=abc", "qty[]=1"]) assert.strictEqual((await s.call("GET", `/api/quote?event=1&${q}`)).status, 400, q);
  assert.strictEqual((await s.call("GET", "/api/quote?event=99&qty=1")).status, 404);
});

// ---------- BL-03: coupons, referrals, trials ----------

test("coupons: expired codes are refused, and a coupon works once per person", async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.order(s.alex, { eventId: 1, qty: 1, coupon: "SPRING50" })).status, 409);
  s.db.direct.run("INSERT INTO coupons (code, percent, max_uses) VALUES ('TEN', 10, 100)");
  const first = await s.order(s.alex, { eventId: 1, qty: 2, coupon: "ten" });
  assert.strictEqual(first.status, 201);
  assert.deepStrictEqual([first.json.discount_cents, first.json.total_cents], [500, 4500]);
  const again = await s.order(s.alex, { eventId: 1, qty: 1, coupon: "TEN" });
  assert.strictEqual(again.status, 409);
  assert.strictEqual(s.row("SELECT used FROM coupons WHERE code = 'TEN'").used, 1, "the refused attempt did not use up the coupon");
  assert.strictEqual(s.row("SELECT stock FROM events WHERE id = 1").stock, 98, "the refused attempt did not take stock");
  assert.strictEqual((await s.order(s.alex, { eventId: 1, qty: 1, coupon: { $ne: 1 } })).status, 400);
  assert.strictEqual((await s.order(s.alex, { eventId: 1, qty: 1, coupon: "NOPE" })).status, 409, "same answer as an expired code: codes cannot be probed");
});

test("a one-use coupon requested by ten people at the same moment is used once", async (t) => {
  const s = await setup(t);
  const tokens = Array.from({ length: 10 }, (_, i) => s.addUser(10 + i));
  const results = await Promise.all(tokens.map((tok) => s.order(tok, { eventId: 1, qty: 1, coupon: "LAUNCH" })));
  assert.strictEqual(results.filter((r) => r.status === 201).length, 1);
  assert.strictEqual(results.filter((r) => r.status === 409).length, 9);
  assert.strictEqual(s.row("SELECT used FROM coupons WHERE code = 'LAUNCH'").used, 1);
  assert.strictEqual(s.row("SELECT stock FROM events WHERE id = 1").stock, 99, "only the winning order took a ticket");
});

test("one person using the same coupon in parallel gets it once", async (t) => {
  const s = await setup(t);
  s.db.direct.run("INSERT INTO coupons (code, percent, max_uses) VALUES ('TEN', 10, 100)");
  const results = await Promise.all(Array.from({ length: 4 }, () => s.order(s.alex, { eventId: 1, qty: 1, coupon: "TEN" })));
  assert.strictEqual(results.filter((r) => r.status === 201).length, 1);
  assert.strictEqual(s.row("SELECT used FROM coupons WHERE code = 'TEN'").used, 1);
});

test("referral: no self-claim, one claim per person, and the bonus is paid after the first paid order, once", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3, { cash: 5000 });
  s.verify(1);
  assert.strictEqual((await s.call("POST", "/api/referral/claim", { token: s.alex, body: { code: "ALEX-REF" } })).status, 409, "self-referral");
  const claims = await Promise.all(Array.from({ length: 5 }, () => s.call("POST", "/api/referral/claim", { token: bob, body: { code: "ALEX-REF" } })));
  assert.strictEqual(claims.filter((r) => r.status === 202).length, 1);
  assert.strictEqual((await s.call("POST", "/api/referral/claim", { token: bob, body: { code: "ADMIN-REF" } })).status, 409, "a second referrer");
  assert.strictEqual(s.row("SELECT credit_cents c FROM users WHERE id = 1").c, 0, "nothing is paid at claim time");
  const o = await s.order(bob, { eventId: 1, qty: 1 });
  assert.strictEqual(s.row("SELECT credit_cents c FROM users WHERE id = 1").c, 0, "nothing is paid for an unpaid order");
  assert.strictEqual((await s.call("POST", `/api/orders/${o.json.id}/pay-with-credits`, { token: bob })).status, 200);
  assert.deepStrictEqual([s.row("SELECT credit_cents c FROM users WHERE id = 1").c, s.row("SELECT credit_cents c FROM users WHERE id = 3").c], [1000, 1000]);
  const o2 = await s.order(bob, { eventId: 1, qty: 1 });
  await s.call("POST", `/api/orders/${o2.json.id}/pay-with-credits`, { token: bob });
  assert.strictEqual(s.row("SELECT credit_cents c FROM users WHERE id = 1").c, 1000, "no second bonus");
  assert.strictEqual((await s.call("POST", "/api/referral/claim", { token: bob, body: { code: "ADMIN-REF" } })).status, 409, "existing customers cannot claim");
});

test("referral: a referrer's bonuses are capped", async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 20; i++) {
    s.addUser(100 + i);
    s.db.direct.run("INSERT INTO referral_claims (referee_id, referrer_id, status) VALUES (?, 1, 'paid')", 100 + i);
  }
  const late = s.addUser(200, { cash: 5000 });
  await s.call("POST", "/api/referral/claim", { token: late, body: { code: "ALEX-REF" } });
  const o = await s.order(late, { eventId: 1, qty: 1 });
  await s.call("POST", `/api/orders/${o.json.id}/pay-with-credits`, { token: late });
  assert.strictEqual(s.row("SELECT credit_cents c FROM users WHERE id = 1").c, 0);
  assert.strictEqual(s.row("SELECT status FROM referral_claims WHERE referee_id = 200").status, "capped");
});

test("trial: once per person, even in parallel, and only with a verified phone", async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.call("POST", "/api/trial/start", { token: s.alex })).status, 403, "no verified phone yet");
  s.verify(1);
  const results = await Promise.all(Array.from({ length: 5 }, () => s.call("POST", "/api/trial/start", { token: s.alex })));
  assert.strictEqual(results.filter((r) => r.status === 200).length, 1);
  assert.strictEqual((await s.call("POST", "/api/trial/start", { token: s.alex })).status, 409);
});

test("the plan limit for events is enforced on the server, in parallel, and the trial ends", async (t) => {
  const s = await setup(t);
  const carol = s.addUser(5);
  const make = (tok) => s.call("POST", "/api/events", { token: tok, body: { title: "Gig", priceCents: 1500, stock: 10, startsAt: "2026-09-01T20:00:00Z" } });
  const burst = await Promise.all(Array.from({ length: 10 }, () => make(carol)));
  assert.strictEqual(burst.filter((r) => r.status === 201).length, 3, "free plan: 3 events");
  assert.strictEqual((await make(carol)).status, 403);
  assert.strictEqual((await s.call("POST", "/api/trial/start", { token: carol })).status, 200);
  assert.strictEqual((await make(carol)).status, 201, "pro plan allows more");
  s.clock.now += 15 * 24 * 3600 * 1000;
  assert.strictEqual((await make(carol)).status, 403, "the trial ended");
  const at = "2026-09-01T20:00:00Z";
  for (const body of [{ title: "x", priceCents: -5, stock: 1, startsAt: at }, { title: "x", priceCents: 50, stock: 1, startsAt: at }, { title: "x", priceCents: 1500, stock: 0, startsAt: at }, { title: "", priceCents: 1500, stock: 1, startsAt: at },
    { title: "x", priceCents: 1500, stock: 1 }, { title: "x", priceCents: 1500, stock: 1, startsAt: "2020-01-01T00:00:00Z" }, { title: "x", priceCents: 1500, stock: 1, startsAt: "soon" }]) {
    assert.strictEqual((await s.call("POST", "/api/events", { token: s.admin, body })).status, 400);
  }
});

test("profile: only the email can be changed, never the plan or a balance", async (t) => {
  const s = await setup(t);
  for (const body of [{ plan: "pro" }, { email: "a@b.co", plan: "pro" }, { credit_cents: 99999 }, { role: "admin" }]) {
    assert.strictEqual((await s.call("PATCH", "/api/profile", { token: s.alex, body })).status, 400, JSON.stringify(body));
  }
  assert.strictEqual((await s.call("PATCH", "/api/profile", { token: s.alex, body: { email: "new@example.com" } })).status, 200);
  assert.deepStrictEqual({ ...s.row("SELECT plan, role, credit_cents FROM users WHERE id = 1") }, { plan: "free", role: "user", credit_cents: 0 });
});

// ---------- BL-04: races ----------

test("stock: ten requests for five tickets sell exactly five", async (t) => {
  const s = await setup(t);
  s.db.direct.run("UPDATE events SET stock = 5 WHERE id = 1");
  const tokens = Array.from({ length: 10 }, (_, i) => s.addUser(10 + i));
  const results = await Promise.all(tokens.map((tok) => s.order(tok, { eventId: 1, qty: 1 })));
  assert.strictEqual(results.filter((r) => r.status === 201).length, 5);
  assert.strictEqual(results.filter((r) => r.status === 409).length, 5);
  assert.strictEqual(s.row("SELECT stock FROM events WHERE id = 1").stock, 0);
});

test("per-person ticket cap counts every order, also when they arrive together", async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.order(s.alex, { eventId: 1, qty: 2 })).status, 201);
  assert.strictEqual((await s.order(s.alex, { eventId: 1, qty: 2 })).status, 201);
  assert.strictEqual((await s.order(s.alex, { eventId: 1, qty: 1 })).status, 409);
  const bob = s.addUser(3);
  const burst = await Promise.all(Array.from({ length: 8 }, () => s.order(bob, { eventId: 1, qty: 1 })));
  assert.strictEqual(burst.filter((r) => r.status === 201).length, 4);
  assert.strictEqual(s.row("SELECT stock FROM events WHERE id = 1").stock, 100 - 4 - 4);
});

test("the same order sent five times at once (same Idempotency-Key) is created once", async (t) => {
  const s = await setup(t);
  const k = s.key();
  const results = await Promise.all(Array.from({ length: 5 }, () => s.order(s.alex, { eventId: 1, qty: 2 }, k)));
  assert.ok(results.every((r) => r.status === 201 || r.status === 200));
  assert.strictEqual(new Set(results.map((r) => r.json.id)).size, 1);
  assert.strictEqual(s.row("SELECT COUNT(*) n FROM orders").n, 1);
  assert.strictEqual(s.row("SELECT stock FROM events WHERE id = 1").stock, 98);
  assert.strictEqual((await s.order(s.alex, { eventId: 1, qty: 3 }, k)).status, 409, "same key, different order");
});

test("paying with credits: five parallel payments of one order debit once, store credit is used first", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3, { credit: 1000, cash: 5000 });
  const o = await s.order(bob, { eventId: 1, qty: 1 });
  const results = await Promise.all(Array.from({ length: 5 }, () => s.call("POST", `/api/orders/${o.json.id}/pay-with-credits`, { token: bob })));
  assert.strictEqual(results.filter((r) => r.status === 200).length, 1);
  assert.ok(results.filter((r) => r.status !== 200).every((r) => r.status === 409));
  assert.deepStrictEqual({ ...s.row("SELECT credit_cents, cash_cents FROM users WHERE id = 3") }, { credit_cents: 0, cash_cents: 3500 });
  assert.deepStrictEqual(s.db.direct.all("SELECT balance, delta_cents FROM ledger WHERE user_id = 3 ORDER BY id").map((r) => ({ ...r })), [{ balance: "credit", delta_cents: -1000 }, { balance: "cash", delta_cents: -1500 }]);
  const poor = s.addUser(4, { cash: 100 });
  const o2 = await s.order(poor, { eventId: 1, qty: 1 });
  assert.strictEqual((await s.call("POST", `/api/orders/${o2.json.id}/pay-with-credits`, { token: poor })).status, 402);
  assert.deepStrictEqual([s.row("SELECT cash_cents c FROM users WHERE id = 4").c, s.row("SELECT status FROM orders WHERE id = ?", o2.json.id).status], [100, "pending"]);
});

test("withdrawal: five parallel withdrawals of the whole balance pay out once, and only cash can be withdrawn", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3, { cash: 10000, credit: 5000 });
  const results = await Promise.all(Array.from({ length: 5 }, () => s.call("POST", "/api/wallet/withdraw", { token: bob, body: { amountCents: 10000 }, headers: { "idempotency-key": s.key() } })));
  assert.strictEqual(results.filter((r) => r.status === 201).length, 1);
  assert.ok(results.filter((r) => r.status !== 201).every((r) => r.status === 402));
  assert.strictEqual(s.payouts.length, 1);
  assert.deepStrictEqual({ ...s.row("SELECT cash_cents, credit_cents FROM users WHERE id = 3") }, { cash_cents: 0, credit_cents: 5000 });
  const noCash = await s.call("POST", "/api/wallet/withdraw", { token: bob, body: { amountCents: 100 }, headers: { "idempotency-key": s.key() } });
  assert.strictEqual(noCash.status, 402, "store credit cannot be cashed out");
});

test("withdrawal: the same request repeated (same key) pays once, and a failed payout puts the money back", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3, { cash: 10000 });
  const k = s.key();
  const a = await s.call("POST", "/api/wallet/withdraw", { token: bob, body: { amountCents: 4000 }, headers: { "idempotency-key": k } });
  const b = await s.call("POST", "/api/wallet/withdraw", { token: bob, body: { amountCents: 4000 }, headers: { "idempotency-key": k } });
  assert.deepStrictEqual([a.status, b.status, s.payouts.length, s.row("SELECT cash_cents c FROM users WHERE id = 3").c], [201, 200, 1, 6000]);
  assert.strictEqual((await s.call("POST", "/api/wallet/withdraw", { token: bob, body: { amountCents: 100 }, headers: { "idempotency-key": k } })).status, 409);

  const f = await setup(t, { failPayout: "rejected" });
  const carl = f.addUser(3, { cash: 10000 });
  const failed = await f.call("POST", "/api/wallet/withdraw", { token: carl, body: { amountCents: 4000 }, headers: { "idempotency-key": f.key() } });
  assert.strictEqual(failed.status, 502);
  assert.strictEqual(f.row("SELECT cash_cents c FROM users WHERE id = 3").c, 10000);
  assert.strictEqual(f.row("SELECT status FROM withdrawals").status, "failed");
});

test("gift card: ten parallel redemptions credit once, bad codes are refused, guessing is rate limited", async (t) => {
  const s = await setup(t);
  const results = await Promise.all(Array.from({ length: 10 }, () => s.call("POST", "/api/gift-cards/redeem", { token: s.alex, body: { code: "GIFT-9F3A7C21D4B86E05" } })));
  assert.strictEqual(results.filter((r) => r.status === 200).length, 1);
  assert.strictEqual(s.row("SELECT credit_cents c FROM users WHERE id = 1").c, 2000);
  for (const code of ["GIFT-1", "gift-9f3a7c21d4b86e05", { $ne: 1 }, "' OR 1=1 --", 123]) assert.strictEqual((await s.call("POST", "/api/gift-cards/redeem", { token: s.alex, body: { code } })).status, 400);

  const limited = await setup(t, { scale: 1 });
  const codes = Array.from({ length: 12 }, (_, i) => `GIFT-${String(i).padStart(16, "0")}`);
  const statuses = [];
  for (const code of codes) statuses.push((await limited.call("POST", "/api/gift-cards/redeem", { token: limited.alex, body: { code } })).status);
  assert.deepStrictEqual(statuses.slice(0, 10), Array(10).fill(409));
  assert.deepStrictEqual(statuses.slice(10), [429, 429]);
});

// ---------- BL-05: workflow ----------

test("an order cannot be marked paid by the client: no status route, and the success page only shows the state", async (t) => {
  const s = await setup(t);
  const o = await s.order(s.alex, { eventId: 1, qty: 1 });
  assert.strictEqual((await s.call("POST", `/api/orders/${o.json.id}/status`, { token: s.alex, body: { status: "paid" } })).status, 404);
  assert.strictEqual((await s.call("PATCH", `/api/orders/${o.json.id}`, { token: s.alex, body: { status: "paid" } })).status, 404);
  const success = await s.call("GET", `/checkout/success?order=${o.json.id}`, { token: s.alex });
  assert.deepStrictEqual(success.json, { status: "pending" });
  assert.strictEqual(s.row("SELECT status FROM orders WHERE id = ?", o.json.id).status, "pending");
  assert.strictEqual((await s.call("GET", `/api/orders/${o.json.id}`)).status, 401);
  assert.strictEqual((await s.call("GET", `/api/orders/${o.json.id}`, { token: s.addUser(3) })).status, 404, "someone else's order");
});

test("cancel: a pending order gives tickets and coupon back and refunds nothing; a paid order is refunded once", async (t) => {
  const s = await setup(t);
  s.db.direct.run("INSERT INTO coupons (code, percent, max_uses) VALUES ('TEN', 10, 100)");
  const o = await s.order(s.alex, { eventId: 1, qty: 2, coupon: "TEN" });
  const c = await s.call("POST", `/api/orders/${o.json.id}/cancel`, { token: s.alex });
  assert.deepStrictEqual(c.json, { status: "cancelled", refunded_cents: 0 });
  assert.deepStrictEqual([s.row("SELECT stock FROM events WHERE id = 1").stock, s.row("SELECT used FROM coupons WHERE code = 'TEN'").used, s.row("SELECT credit_cents c FROM users WHERE id = 1").c], [100, 0, 0]);
  assert.strictEqual((await s.call("POST", `/api/orders/${o.json.id}/cancel`, { token: s.alex })).status, 409);
  assert.strictEqual((await s.order(s.alex, { eventId: 1, qty: 1, coupon: "TEN" })).status, 201, "the coupon can be used again after the cancelled order");

  const bob = s.addUser(3, { cash: 10000 });
  const paid = await s.order(bob, { eventId: 1, qty: 2 });
  await s.call("POST", `/api/orders/${paid.json.id}/pay-with-credits`, { token: bob });
  const results = await Promise.all(Array.from({ length: 5 }, () => s.call("POST", `/api/orders/${paid.json.id}/cancel`, { token: bob })));
  assert.strictEqual(results.filter((r) => r.status === 200).length, 1);
  assert.deepStrictEqual({ ...s.row("SELECT credit_cents, cash_cents FROM users WHERE id = 3") }, { credit_cents: 5000, cash_cents: 5000 });
  assert.strictEqual(s.row("SELECT stock FROM events WHERE id = 1").stock, 99, "bob's tickets are back (alex still holds 1)");
});

test("unpaid orders expire and give their tickets back; an expired order cannot be paid", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3, { cash: 10000 });
  const o = await s.order(bob, { eventId: 1, qty: 3 });
  assert.strictEqual(s.row("SELECT stock FROM events WHERE id = 1").stock, 97);
  s.clock.now += 16 * 60 * 1000;
  const pay = await s.call("POST", `/api/orders/${o.json.id}/pay-with-credits`, { token: bob });
  assert.strictEqual(pay.status, 409);
  assert.deepStrictEqual([s.row("SELECT status FROM orders WHERE id = ?", o.json.id).status, s.row("SELECT stock FROM events WHERE id = 1").stock, s.row("SELECT cash_cents c FROM users WHERE id = 3").c], ["expired", 100, 10000]);
});

test("support refunds: admin only, never above what was paid, recorded with who and why", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3, { cash: 10000 });
  const pending = await s.order(bob, { eventId: 1, qty: 1 });
  const refund = (id, amountCents, tok = s.admin, reason = "customer asked") => s.call("POST", `/api/admin/orders/${id}/refund`, { token: tok, body: { amountCents, reason } });
  assert.strictEqual((await refund(pending.json.id, 100)).status, 409, "not paid yet");
  const o = await s.order(bob, { eventId: 1, qty: 2 });
  await s.call("POST", `/api/orders/${o.json.id}/pay-with-credits`, { token: bob });
  assert.strictEqual((await refund(o.json.id, 100, bob)).status, 403);
  assert.strictEqual((await refund(o.json.id, 100, null)).status, 401);
  assert.strictEqual((await refund(o.json.id, 5001)).status, 409, "more than paid");
  assert.strictEqual((await refund(o.json.id, 2000)).status, 200);
  assert.strictEqual((await s.call("POST", `/api/admin/orders/${o.json.id}/refund`, { token: s.admin, body: { amountCents: 100 } })).status, 400, "a reason is required");
  const burst = await Promise.all(Array.from({ length: 3 }, () => refund(o.json.id, 3000)));
  assert.strictEqual(burst.filter((r) => r.status === 200).length, 1, "only one of three full-remainder refunds fits");
  assert.strictEqual(s.row("SELECT refunded_cents FROM orders WHERE id = ?", o.json.id).refunded_cents, 5000);
  assert.strictEqual(s.row("SELECT status FROM orders WHERE id = ?", o.json.id).status, "refunded");
  assert.strictEqual(s.row("SELECT credit_cents c FROM users WHERE id = 3").c, 5000);
  const line = s.row("SELECT actor_id, reason FROM ledger WHERE user_id = 3 AND balance = 'credit' ORDER BY id LIMIT 1");
  assert.deepStrictEqual([line.actor_id, line.reason], [2, "refund: customer asked"]);
});

// ---------- BL-06: payments ----------

test("webhook: signature, timestamp and shape are all checked, and bad input never crashes the server", async (t) => {
  const s = await setup(t);
  const body = JSON.stringify({ id: "evt_1", type: "wallet.topup", created: Math.floor(s.clock.now / 1000), livemode: true, user_id: 1, amount_cents: 1000, currency: "usd" });
  const sig = crypto.createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
  assert.strictEqual((await s.call("POST", "/api/webhooks/payment", { raw: body, headers: { "content-type": "application/json" } })).status, 400, "no signature");
  const withSig = (x, rawBody = body) => s.call("POST", "/api/webhooks/payment", { raw: rawBody, headers: { "content-type": "application/json", "x-signature": x } });
  assert.strictEqual((await withSig("00".repeat(32))).status, 400, "wrong signature");
  assert.strictEqual((await withSig("é".repeat(32))).status, 400, "non-ASCII header");
  assert.strictEqual((await withSig(sig.toUpperCase())).status, 400, "upper case hex");
  assert.strictEqual((await withSig(sig, body + " ")).status, 400, "body changed after signing");
  assert.strictEqual((await withSig(crypto.createHmac("sha256", "other").update(body).digest("hex"))).status, 400, "other secret");
  const old = JSON.stringify({ id: "evt_old", type: "wallet.topup", created: Math.floor(s.clock.now / 1000) - 3600, livemode: true, user_id: 1, amount_cents: 1000, currency: "usd" });
  assert.strictEqual((await withSig(crypto.createHmac("sha256", WEBHOOK_SECRET).update(old).digest("hex"), old)).status, 400, "too old");
  assert.strictEqual(s.row("SELECT cash_cents c FROM users WHERE id = 1").c, 0);
  assert.strictEqual((await withSig(sig)).json.outcome, "applied");
  assert.strictEqual((await s.webhook({ id: "evt_x", type: "wallet.topup", user_id: 1, amount_cents: -5, currency: "usd" })).status, 400);
  assert.strictEqual((await s.webhook({ id: "evt_y", type: "wallet.topup", user_id: 1, amount_cents: 1000, currency: "eur" })).status, 400);
  assert.strictEqual((await s.webhook({ id: "evt_z", type: "something.else" })).json.outcome, "ignored");
  assert.strictEqual((await s.call("GET", "/api/events")).status, 200, "the server is still up");
});

test("webhook: the same event five times at once (replay or provider retries) is applied once", async (t) => {
  const s = await setup(t);
  const results = await Promise.all(Array.from({ length: 5 }, () => s.webhook({ id: "evt_topup", type: "wallet.topup", user_id: 1, amount_cents: 5000, currency: "usd" })));
  assert.deepStrictEqual(results.map((r) => r.json.outcome).sort(), ["applied", "duplicate", "duplicate", "duplicate", "duplicate"]);
  assert.strictEqual(s.row("SELECT cash_cents c FROM users WHERE id = 1").c, 5000);
  assert.strictEqual(s.row("SELECT COUNT(*) n FROM ledger").n, 1);
});

test("webhook: an order is paid only by a matching event, amounts and states are compared", async (t) => {
  const s = await setup(t);
  const o = await s.order(s.alex, { eventId: 1, qty: 2 });
  const pay = (id, amount, extra = {}) => s.webhook({ id, type: "payment.succeeded", order_id: o.json.id, amount_cents: amount, currency: "usd", ...extra });
  assert.strictEqual((await pay("evt_cheap", 50)).json.outcome, "needs-review");
  assert.strictEqual(s.row("SELECT status FROM orders WHERE id = ?", o.json.id).status, "pending");
  assert.strictEqual((await pay("evt_eur", 5000, { currency: "eur" })).status, 400);
  assert.strictEqual((await s.webhook({ id: "evt_none", type: "payment.succeeded", order_id: 999, amount_cents: 5000, currency: "usd" })).json.outcome, "needs-review");
  assert.strictEqual((await pay("evt_ok", 5000)).json.outcome, "applied");
  assert.strictEqual(s.row("SELECT status FROM orders WHERE id = ?", o.json.id).status, "paid");
  assert.strictEqual((await pay("evt_again", 5000)).json.outcome, "needs-review", "a second payment for a paid order is flagged, not applied");
  assert.strictEqual(s.row("SELECT COUNT(*) n FROM payment_issues").n, 3);

  // A payment that arrives after the hold time but before the expiry has run: the tickets are still reserved, so it is accepted.
  const held = await s.order(s.addUser(3), { eventId: 1, qty: 1 });
  s.clock.now += 20 * 60 * 1000;
  assert.strictEqual((await s.webhook({ id: "evt_held", type: "payment.succeeded", order_id: held.json.id, amount_cents: 2500, currency: "usd" })).json.outcome, "applied");

  // Once the order has really expired (tickets given back), a late payment is not applied: a person decides what to do with the money.
  const gone = await s.order(s.addUser(4), { eventId: 1, qty: 1 });
  s.clock.now += 20 * 60 * 1000;
  await s.order(s.addUser(5), { eventId: 1, qty: 1 }); // any new order runs the expiry
  assert.strictEqual(s.row("SELECT status FROM orders WHERE id = ?", gone.json.id).status, "expired");
  const expired = await s.webhook({ id: "evt_late", type: "payment.succeeded", order_id: gone.json.id, amount_cents: 2500, currency: "usd" });
  assert.strictEqual(expired.json.outcome, "needs-review", "money for an expired order goes to a person");
  assert.strictEqual(s.row("SELECT status FROM orders WHERE id = ?", gone.json.id).status, "expired", "the late payment did not revive it");
});

test("webhook: a provider refund cancels the order and returns the tickets", async (t) => {
  const s = await setup(t);
  const o = await s.order(s.alex, { eventId: 1, qty: 2 });
  await s.webhook({ id: "evt_pay", type: "payment.succeeded", order_id: o.json.id, amount_cents: 5000, currency: "usd" });
  const refunded = await s.webhook({ id: "evt_ref", type: "payment.refunded", order_id: o.json.id, amount_cents: 5000 });
  assert.strictEqual(refunded.json.outcome, "applied");
  assert.deepStrictEqual([s.row("SELECT status FROM orders WHERE id = ?", o.json.id).status, s.row("SELECT stock FROM events WHERE id = 1").stock], ["refunded", 100]);
  assert.strictEqual((await s.webhook({ id: "evt_ref2", type: "payment.refunded", order_id: o.json.id, amount_cents: 5000 })).json.outcome, "needs-review");
});

// ---------- BL-07: limits and costly actions ----------

test("one-time codes: login required, limits per user, per number and per day", async (t) => {
  const s = await setup(t);
  const send = (tok, phone) => s.call("POST", "/api/otp/send", { token: tok, body: { phone } });
  assert.strictEqual((await send(null, "+15550001111")).status, 401);
  for (const phone of ["123", "+0123456789", "15550001111", "+1555000111122223333", "+1 555 000 1111", { $ne: 1 }]) assert.strictEqual((await send(s.alex, phone)).status, 400);
  assert.strictEqual(s.sms.length, 0);
  for (let i = 0; i < 3; i++) assert.strictEqual((await send(s.alex, `+1555000111${i}`)).status, 200);
  assert.strictEqual((await send(s.alex, "+15550001119")).status, 429, "per user");
  assert.strictEqual(s.sms.length, 3);
  const tokens = Array.from({ length: 6 }, (_, i) => s.addUser(50 + i));
  const burst = await Promise.all(tokens.map((tok) => send(tok, "+15559998888")));
  assert.strictEqual(burst.filter((r) => r.status === 200).length, 3, "per phone number, even in parallel");

  const capped = await setup(t, { smsDailyCap: 2 });
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await capped.call("POST", "/api/otp/send", { token: capped.addUser(60 + i), body: { phone: `+1555111000${i}` } })).status);
  assert.deepStrictEqual(statuses, [200, 200, 503, 503], "daily cap for the whole app");
});

test("one-time codes: stored hashed, a few guesses only, they expire", async (t) => {
  const s = await setup(t);
  const sendCode = async () => { await s.call("POST", "/api/otp/send", { token: s.alex, body: { phone: "+15550001111" } }); return /(\d{6})/.exec(s.sms.at(-1).text)[1]; };
  const code = await sendCode();
  assert.notStrictEqual(s.row("SELECT code_hash FROM otp_codes WHERE user_id = 1").code_hash, code);
  const wrong = code === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) assert.strictEqual((await s.call("POST", "/api/otp/verify", { token: s.alex, body: { code: wrong } })).status, 400);
  assert.strictEqual((await s.call("POST", "/api/otp/verify", { token: s.alex, body: { code } })).status, 429, "even the right code is refused after 5 wrong tries");
  s.clock.now += 61 * 60 * 1000; // past the hourly send limit, so a new code can be requested
  const fresh = await sendCode();
  assert.strictEqual((await s.call("POST", "/api/otp/verify", { token: s.alex, body: { code: fresh } })).status, 200);
  assert.strictEqual(s.row("SELECT phone FROM users WHERE id = 1").phone, "+15550001111");
  const another = await sendCode();
  s.clock.now += 11 * 60 * 1000;
  assert.strictEqual((await s.call("POST", "/api/otp/verify", { token: s.alex, body: { code: another } })).status, 410);
  for (const bad of ["12345", "1234567", 123456, null, "abcdef"]) assert.strictEqual((await s.call("POST", "/api/otp/verify", { token: s.alex, body: { code: bad } })).status, 400);
});

test("order creation is rate limited per person", async (t) => {
  const s = await setup(t, { scale: 1 });
  s.db.direct.run("UPDATE events SET max_per_user = 10 WHERE id = 1");
  const statuses = [];
  for (let i = 0; i < 32; i++) statuses.push((await s.order(s.alex, { eventId: 1, qty: 1 })).status);
  assert.ok(statuses.slice(30).every((c) => c === 429), statuses.join());
});

// ---------- BL-08, BL-09: trust, integrity ----------

test("identity: missing, forged and unknown tokens are refused, and admin routes need the admin role", async (t) => {
  const s = await setup(t);
  const forged = `1.${"a".repeat(64)}`;
  const other = session.sign(1, "another-secret-another-secret-another-secret");
  for (const token of [null, "1", "1.zz", forged, other, `99.${crypto.createHmac("sha256", SESSION_SECRET).update("99").digest("hex")}`]) {
    assert.strictEqual((await s.call("GET", "/api/orders/1", { token })).status, 401, String(token));
  }
  assert.strictEqual((await s.call("GET", "/api/orders/1", { headers: { "x-user-id": "1" } })).status, 401, "a typed user id means nothing");
  assert.strictEqual((await s.call("POST", "/api/admin/orders/1/refund", { token: s.alex, body: { amountCents: 100, reason: "x y z" } })).status, 403);
});

test("every money movement is in the ledger, the ledger cannot be edited, and balances always equal the ledger", async (t) => {
  const s = await setup(t);
  const people = [3, 4, 5].map((id) => ({ id, token: s.addUser(id) }));
  for (const p of people) await s.webhook({ id: `top-${p.id}`, type: "wallet.topup", user_id: p.id, amount_cents: 20000, currency: "usd" });
  await s.call("POST", "/api/gift-cards/redeem", { token: people[0].token, body: { code: "GIFT-9F3A7C21D4B86E05" } });
  s.clock.now += 73 * 3600 * 1000; // top-ups are on hold for 72 hours
  await Promise.all(people.flatMap((p) => [
    s.order(p.token, { eventId: 1, qty: 2 }).then((o) => Promise.all([
      s.call("POST", `/api/orders/${o.json.id}/pay-with-credits`, { token: p.token }),
      s.call("POST", `/api/orders/${o.json.id}/pay-with-credits`, { token: p.token }),
      s.call("POST", `/api/orders/${o.json.id}/cancel`, { token: p.token }),
    ])),
    s.call("POST", "/api/wallet/withdraw", { token: p.token, body: { amountCents: 7000 }, headers: { "idempotency-key": s.key() } }),
    s.call("POST", "/api/wallet/withdraw", { token: p.token, body: { amountCents: 7000 }, headers: { "idempotency-key": s.key() } }),
  ]));
  for (const p of people) {
    const credit = s.row("SELECT COALESCE(SUM(delta_cents), 0) AS s FROM ledger WHERE user_id = ? AND balance = 'credit'", p.id).s;
    const cash = s.row("SELECT COALESCE(SUM(delta_cents), 0) AS s FROM ledger WHERE user_id = ? AND balance = 'cash'", p.id).s;
    const now = s.row("SELECT credit_cents, cash_cents FROM users WHERE id = ?", p.id);
    assert.deepStrictEqual([credit, cash], [now.credit_cents, now.cash_cents], `balances of user ${p.id}`);
  }
  assert.throws(() => s.db.direct.run("UPDATE ledger SET delta_cents = 1 WHERE id = 1"), /append-only/);
  assert.throws(() => s.db.direct.run("DELETE FROM ledger"), /append-only/);
});

test("bad input never crashes the server: odd bodies get a clean 400 and the app keeps serving", async (t) => {
  const s = await setup(t);
  s.verify(1);
  assert.strictEqual((await s.call("POST", "/api/orders", { token: s.alex, raw: "{not json", headers: { "content-type": "application/json", "idempotency-key": s.key() } })).status, 400);
  assert.strictEqual((await s.call("POST", "/api/orders", { token: s.alex, raw: "[1,2,3]", headers: { "content-type": "application/json", "idempotency-key": s.key() } })).status, 400);
  assert.strictEqual((await s.call("POST", "/api/referral/claim", { token: s.alex, body: {} })).status, 400);
  assert.strictEqual((await s.call("POST", "/api/referral/claim", { token: s.alex, body: { code: { a: 1 } } })).status, 400);
  assert.strictEqual((await s.call("POST", "/api/gift-cards/redeem", { token: s.alex })).status, 400);
  assert.strictEqual((await s.call("POST", "/api/orders", { token: s.alex, raw: JSON.stringify({ eventId: 1, qty: 1, pad: "x".repeat(40000) }), headers: { "content-type": "application/json", "idempotency-key": s.key() } })).status, 413);
  assert.strictEqual((await s.call("GET", "/api/events")).status, 200);
});

test("the browser code sends only what the person wants, never a price, total, status or plan", () => {
  const code = fs.readFileSync(path.join(__dirname, "../public/checkout.js"), "utf8");
  const stripped = code.replace(/\/\/.*$/gm, "").replace(/priceCents/g, "");
  assert.ok(!/price|total|status|isVip|plan|credit/i.test(stripped), "no money or state fields are sent by the client");
  assert.ok(/Idempotency-Key/.test(code));
  assert.ok(!/x-user-id/i.test(code));
});

// ---------- fixes found by the first audit of this version ----------

test("referral: no bonus for a free order, and the bonus is taken back when the qualifying order is cancelled", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3, { cash: 5000 });
  s.verify(1);
  await s.call("POST", "/api/referral/claim", { token: bob, body: { code: "ALEX-REF" } });
  const free = await s.order(bob, { eventId: 1, qty: 1, coupon: "LAUNCH" });
  assert.strictEqual(free.json.total_cents, 0);
  assert.strictEqual((await s.call("POST", `/api/orders/${free.json.id}/pay-with-credits`, { token: bob })).status, 200);
  assert.strictEqual(s.row("SELECT status FROM referral_claims WHERE referee_id = 3").status, "pending", "a free order does not qualify");
  assert.strictEqual(s.row("SELECT credit_cents c FROM users WHERE id = 1").c, 0);

  const real = await s.order(bob, { eventId: 1, qty: 1 });
  await s.call("POST", `/api/orders/${real.json.id}/pay-with-credits`, { token: bob });
  assert.deepStrictEqual([s.row("SELECT credit_cents c FROM users WHERE id = 1").c, s.row("SELECT credit_cents c FROM users WHERE id = 3").c], [1000, 1000]);
  assert.strictEqual((await s.call("POST", `/api/orders/${real.json.id}/cancel`, { token: bob })).status, 200);
  assert.strictEqual(s.row("SELECT status FROM referral_claims WHERE referee_id = 3").status, "revoked");
  assert.strictEqual(s.row("SELECT credit_cents c FROM users WHERE id = 1").c, 0, "the referrer's bonus is gone");
  assert.strictEqual(s.row("SELECT credit_cents c FROM users WHERE id = 3").c, 2500, "bob has his refund and no bonus");
});

test("referral: a bonus that was already spent is flagged for a person when it cannot be taken back", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3, { cash: 5000 });
  s.verify(1);
  await s.call("POST", "/api/referral/claim", { token: bob, body: { code: "ALEX-REF" } });
  const o = await s.order(bob, { eventId: 1, qty: 1 });
  await s.call("POST", `/api/orders/${o.json.id}/pay-with-credits`, { token: bob });
  s.db.direct.run("UPDATE users SET credit_cents = 0 WHERE id = 1"); // alex spent his bonus
  await s.call("POST", `/api/orders/${o.json.id}/cancel`, { token: bob });
  assert.strictEqual(s.row("SELECT COUNT(*) n FROM payment_issues WHERE event_id = 'referral:3'").n, 1);
});

test("withdrawals: recent card top-ups are on hold, and a charged-back top-up is taken back", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3);
  await s.webhook({ id: "top-a", type: "wallet.topup", user_id: 3, amount_cents: 10000, currency: "usd" });
  const withdraw = (cents) => s.call("POST", "/api/wallet/withdraw", { token: bob, body: { amountCents: cents }, headers: { "idempotency-key": s.key() } });
  assert.strictEqual((await withdraw(5000)).status, 402, "on hold");
  s.clock.now += 73 * 3600 * 1000;
  assert.strictEqual((await withdraw(5000)).status, 201, "hold over");

  const reversed = await s.webhook({ id: "rev-a", type: "wallet.topup_reversed", topup_event_id: "top-a" });
  assert.strictEqual(reversed.json.outcome, "needs-review", "half was already withdrawn: a person is told");
  assert.strictEqual(s.row("SELECT cash_cents c FROM users WHERE id = 3").c, 0);
  assert.strictEqual(s.row("SELECT COUNT(*) n FROM payment_issues").n, 1);
  assert.strictEqual((await s.webhook({ id: "rev-a2", type: "wallet.topup_reversed", topup_event_id: "top-a" })).json.outcome, "needs-review", "not reversed twice");
  assert.strictEqual((await s.webhook({ id: "rev-x", type: "wallet.topup_reversed", topup_event_id: "nope" })).json.outcome, "needs-review");

  await s.webhook({ id: "top-b", type: "wallet.topup", user_id: 3, amount_cents: 3000, currency: "usd" });
  assert.strictEqual((await s.webhook({ id: "rev-b", type: "wallet.topup_reversed", topup_event_id: "top-b" })).json.outcome, "applied");
  assert.strictEqual(s.row("SELECT cash_cents c FROM users WHERE id = 3").c, 0);
});

test("payouts: an unknown outcome is never put back by itself; a person settles it", async (t) => {
  const s = await setup(t, { failPayout: "unknown" });
  const bob = s.addUser(3, { cash: 10000 });
  const res = await s.call("POST", "/api/wallet/withdraw", { token: bob, body: { amountCents: 4000 }, headers: { "idempotency-key": s.key() } });
  assert.strictEqual(res.status, 202);
  assert.deepStrictEqual([s.row("SELECT cash_cents c FROM users WHERE id = 3").c, s.row("SELECT status FROM withdrawals").status], [6000, "pending"]);
  assert.strictEqual((await s.call("GET", "/api/admin/withdrawals/pending", { token: bob })).status, 403);
  assert.strictEqual((await s.call("GET", "/api/admin/withdrawals/pending", { token: s.admin })).json.length, 1);
  assert.strictEqual((await s.call("POST", `/api/admin/withdrawals/${res.json.id}/resolve`, { token: s.admin, body: { outcome: "maybe" } })).status, 400);
  const failed = await s.call("POST", `/api/admin/withdrawals/${res.json.id}/resolve`, { token: s.admin, body: { outcome: "failed" } });
  assert.strictEqual(failed.json.status, "failed");
  assert.strictEqual(s.row("SELECT actor_id FROM ledger WHERE reason = 'withdrawal_reversed'").actor_id, 2, "the ledger says which admin settled it");
  await s.call("POST", `/api/admin/withdrawals/${res.json.id}/resolve`, { token: s.admin, body: { outcome: "failed" } });
  assert.strictEqual(s.row("SELECT cash_cents c FROM users WHERE id = 3").c, 10000, "money returned once");

  const p = await setup(t, { failPayout: "unknown" });
  const carl = p.addUser(3, { cash: 10000 });
  const w = await p.call("POST", "/api/wallet/withdraw", { token: carl, body: { amountCents: 4000 }, headers: { "idempotency-key": p.key() } });
  const paid = await p.call("POST", `/api/admin/withdrawals/${w.json.id}/resolve`, { token: p.admin, body: { outcome: "paid" } });
  assert.strictEqual(paid.json.status, "paid");
  assert.strictEqual(p.row("SELECT cash_cents c FROM users WHERE id = 3").c, 6000, "the money stays gone");
});

test("a provider refund cannot be paid on top of a refund already given as store credit", async (t) => {
  const s = await setup(t);
  const o = await s.order(s.alex, { eventId: 1, qty: 2 });
  await s.webhook({ id: "evt_pay", type: "payment.succeeded", order_id: o.json.id, amount_cents: 5000, currency: "usd" });
  await s.call("POST", `/api/admin/orders/${o.json.id}/refund`, { token: s.admin, body: { amountCents: 2000, reason: "late arrival" } });
  assert.strictEqual((await s.webhook({ id: "evt_ref", type: "payment.refunded", order_id: o.json.id, amount_cents: 5000 })).json.outcome, "needs-review");
  assert.deepStrictEqual({ ...s.row("SELECT status, refunded_cents FROM orders WHERE id = ?", o.json.id) }, { status: "paid", refunded_cents: 2000 });
  assert.strictEqual((await s.webhook({ id: "evt_ref3", type: "payment.refunded", order_id: o.json.id, amount_cents: 1 })).json.outcome, "needs-review", "an amount that does not match is flagged");
});

test("a chargeback on an order cancels it and returns the tickets", async (t) => {
  const s = await setup(t);
  const o = await s.order(s.alex, { eventId: 1, qty: 2 });
  await s.webhook({ id: "evt_pay", type: "payment.succeeded", order_id: o.json.id, amount_cents: 5000, currency: "usd" });
  assert.strictEqual((await s.webhook({ id: "evt_disp", type: "payment.disputed", order_id: o.json.id })).json.outcome, "applied");
  assert.deepStrictEqual([s.row("SELECT status FROM orders WHERE id = ?", o.json.id).status, s.row("SELECT stock FROM events WHERE id = 1").stock], ["refunded", 100]);
});

test("webhook: events from the other mode (test versus live) are ignored and never recorded", async (t) => {
  const s = await setup(t);
  const other = await s.webhook({ id: "evt_test", type: "wallet.topup", user_id: 1, amount_cents: 5000, currency: "usd", livemode: false });
  assert.strictEqual(other.json.outcome, "ignored");
  assert.strictEqual(s.row("SELECT cash_cents c FROM users WHERE id = 1").c, 0);
  assert.strictEqual(s.row("SELECT COUNT(*) n FROM webhook_events").n, 0);
  assert.strictEqual((await s.webhook({ id: "evt_nomode", type: "wallet.topup", user_id: 1, amount_cents: 5000, currency: "usd", livemode: "yes" })).status, 400);
});

test("demo rows are not part of the schema: a fresh database has no users, gift cards or coupons", async () => {
  const db = createDb({ file: ":memory:", latencyMs: 0 });
  for (const table of ["users", "events", "coupons", "gift_cards"]) assert.strictEqual(db.direct.get(`SELECT COUNT(*) n FROM ${table}`).n, 0, table);
});

test("one phone number, one account; trial and referral need a verified phone", async (t) => {
  const s = await setup(t);
  const a = s.addUser(3);
  const b = s.addUser(4);
  s.db.direct.run("UPDATE users SET phone = NULL WHERE id IN (3, 4)");
  const verify = async (tok, phone) => {
    await s.call("POST", "/api/otp/send", { token: tok, body: { phone } });
    return s.call("POST", "/api/otp/verify", { token: tok, body: { code: /(\d{6})/.exec(s.sms.at(-1).text)[1] } });
  };
  assert.strictEqual((await verify(a, "+15550007777")).status, 200);
  const second = await verify(b, "+15550007777");
  assert.strictEqual(second.status, 409, "the same number cannot verify a second account");
  assert.strictEqual((await s.call("POST", "/api/trial/start", { token: b })).status, 403);
  assert.strictEqual((await s.call("POST", "/api/referral/claim", { token: b, body: { code: "ALEX-REF" } })).status, 403);
});

test("one-time codes only go to the countries we serve", async (t) => {
  const s = await setup(t);
  for (const phone of ["+201001234567", "+8613800138000", "+2348012345678"]) assert.strictEqual((await s.call("POST", "/api/otp/send", { token: s.alex, body: { phone } })).status, 400, phone);
  assert.strictEqual((await s.call("POST", "/api/otp/send", { token: s.alex, body: { phone: "+447911123456" } })).status, 200);
  assert.strictEqual(s.sms.length, 1);
});

test("a person can hold only a few unpaid orders at once, so stock cannot be locked up for free", async (t) => {
  const s = await setup(t);
  for (let id = 11; id <= 17; id++) s.db.direct.run("INSERT INTO events (id, organizer_id, title, price_cents, stock, max_per_user, starts_at) VALUES (?, 1, 'Gig', 1500, 50, 4, '2026-12-31T20:00:00.000Z')", id);
  const statuses = [];
  for (let id = 11; id <= 17; id++) statuses.push((await s.order(s.alex, { eventId: id, qty: 1 })).status);
  assert.deepStrictEqual(statuses, [201, 201, 201, 201, 201, 409, 409]);
});

test("refund window: a paid ticket can be cancelled until 24 hours before the event, and sales stop when it starts", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3, { cash: 20000 });
  const paid = async () => { const o = await s.order(bob, { eventId: 1, qty: 1 }); await s.call("POST", `/api/orders/${o.json.id}/pay-with-credits`, { token: bob }); return o.json.id; };
  const early = await paid();
  const late = await paid();
  s.clock.now = Date.parse("2026-12-30T19:00:00Z"); // 25 hours before the start
  assert.strictEqual((await s.call("POST", `/api/orders/${early}/cancel`, { token: bob })).status, 200);
  s.clock.now = Date.parse("2026-12-30T21:00:00Z"); // 23 hours before the start
  assert.strictEqual((await s.call("POST", `/api/orders/${late}/cancel`, { token: bob })).status, 409);
  assert.strictEqual((await s.order(bob, { eventId: 1, qty: 1 })).status, 201, "still on sale");
  s.clock.now = Date.parse("2027-01-01T00:00:00Z");
  assert.strictEqual((await s.order(bob, { eventId: 1, qty: 1 })).status, 409, "the event has started");
  assert.strictEqual((await s.call("GET", "/api/events")).json.length, 0, "started events are not listed");
});

test("the rate limiter never wipes everyone's counters, and refuses new keys when it is full", () => {
  const limit = createRateLimiter({ max: 2, windowMs: 60000, maxKeys: 2, keyOf: (req) => req.k });
  const hit = (k) => { let code = 200; limit({ k }, { status: (c) => ({ json: () => { code = c; } }) }, () => {}); return code; };
  assert.deepStrictEqual([hit("a"), hit("a"), hit("a")], [200, 200, 429]);
  assert.strictEqual(hit("b"), 200);
  assert.strictEqual(hit("c"), 429, "full: a new key is refused");
  assert.strictEqual(hit("a"), 429, "a's counter was kept");
});

test("referral: cancelling a paid order does not make an existing customer new again", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3, { cash: 5000 });
  const first = await s.order(bob, { eventId: 1, qty: 1 });
  await s.call("POST", `/api/orders/${first.json.id}/pay-with-credits`, { token: bob });
  await s.call("POST", `/api/orders/${first.json.id}/cancel`, { token: bob });
  assert.strictEqual(s.row("SELECT status FROM orders WHERE id = ?", first.json.id).status, "cancelled");
  const claim = await s.call("POST", "/api/referral/claim", { token: bob, body: { code: "ALEX-REF" } });
  assert.strictEqual(claim.status, 409);
});

test("chargeback: cash that was turned into store credit (pay, then cancel) is taken back, and a repeat is not applied twice", async (t) => {
  const s = await setup(t);
  const bob = s.addUser(3);
  await s.webhook({ id: "top-c", type: "wallet.topup", user_id: 3, amount_cents: 5000, currency: "usd" });
  const o = await s.order(bob, { eventId: 1, qty: 1 });
  await s.call("POST", `/api/orders/${o.json.id}/pay-with-credits`, { token: bob });
  await s.call("POST", `/api/orders/${o.json.id}/cancel`, { token: bob });
  assert.deepStrictEqual({ ...s.row("SELECT credit_cents, cash_cents FROM users WHERE id = 3") }, { credit_cents: 2500, cash_cents: 2500 });
  const reversed = await s.webhook({ id: "rev-c", type: "wallet.topup_reversed", topup_event_id: "top-c" });
  assert.strictEqual(reversed.json.outcome, "applied");
  assert.deepStrictEqual({ ...s.row("SELECT credit_cents, cash_cents FROM users WHERE id = 3") }, { credit_cents: 0, cash_cents: 0 });

  // Nothing left to take: a person is told once, and a repeated reversal with a new event id does nothing more.
  const carl = s.addUser(4);
  await s.webhook({ id: "top-d", type: "wallet.topup", user_id: 4, amount_cents: 4000, currency: "usd" });
  s.db.direct.run("UPDATE users SET cash_cents = 0 WHERE id = 4");
  await s.webhook({ id: "rev-d", type: "wallet.topup_reversed", topup_event_id: "top-d" });
  await s.webhook({ id: "top-e", type: "wallet.topup", user_id: 4, amount_cents: 3000, currency: "usd" });
  await s.webhook({ id: "rev-d2", type: "wallet.topup_reversed", topup_event_id: "top-d" });
  assert.strictEqual(s.row("SELECT cash_cents c FROM users WHERE id = 4").c, 3000, "a duplicate reversal does not eat a later top-up");
  void carl;
});
