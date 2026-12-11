const express = require("express");
const crypto = require("crypto");
const path = require("path");
const db = require("./db");
const sms = require("./lib/sms");
const payout = require("./lib/payout");

const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
if (!WEBHOOK_SECRET) throw new Error("WEBHOOK_SECRET is required");

const app = express();
// The webhook needs the raw bytes to check the signature.
app.use("/api/webhooks", express.raw({ type: "application/json" }));
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Stand-in for real login (see auth-access-audit): the caller says who they are.
app.use(async (req, res, next) => {
  const id = Number(req.headers["x-user-id"]);
  if (id) req.user = await db.get("SELECT * FROM users WHERE id = ?", id);
  next();
});
const requireUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: "login required" }));

// ---------- catalog ----------

app.get("/api/events", async (req, res) => {
  res.json(await db.all("SELECT id, title, price, stock, max_per_user FROM events"));
});

app.get("/api/quote", async (req, res) => {
  const qty = Number(req.query.qty);
  const event = await db.get("SELECT id, price, max_per_user FROM events WHERE id = ?", Number(req.query.event));
  if (!event) return res.status(404).json({ error: "no such event" });
  if (!Number.isInteger(qty) || qty < 1 || qty > event.max_per_user) return res.status(400).json({ error: "bad quantity" });
  res.json({ unit: event.price, qty, total: Math.round(event.price * qty * 100) / 100 });
});

// ---------- orders ----------

app.post("/api/orders", requireUser, async (req, res) => {
  const { eventId, qty, price, coupon, isVip } = req.body;
  const event = await db.get("SELECT * FROM events WHERE id = ?", eventId);
  if (!event) return res.status(404).json({ error: "no such event" });
  if (event.stock < qty) return res.status(409).json({ error: "sold out" });

  const unit = price ?? event.price;
  let total = unit * qty;
  if (isVip) total = total * 0.8;

  if (coupon) {
    const c = await db.get("SELECT * FROM coupons WHERE code = ?", coupon);
    if (c && c.used < c.max_uses) {
      total = total - (total * c.percent) / 100;
      await db.run("UPDATE coupons SET used = used + 1 WHERE code = ?", coupon);
    }
  }

  await db.run("UPDATE events SET stock = ? WHERE id = ?", event.stock - qty, event.id);
  const r = await db.run(
    "INSERT INTO orders (user_id, event_id, qty, unit_price, total, status, coupon) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
    req.user.id, event.id, qty, unit, total, coupon || null
  );
  res.status(201).json({ id: Number(r.lastInsertRowid), total });
});

app.post("/api/orders/:id/pay-with-credits", requireUser, async (req, res) => {
  const order = await db.get("SELECT * FROM orders WHERE id = ? AND user_id = ? AND status = 'pending'", Number(req.params.id), req.user.id);
  if (!order) return res.status(404).json({ error: "no pending order" });
  const debit = await db.run("UPDATE users SET credits = credits - ? WHERE id = ? AND credits >= ?", order.total, req.user.id, order.total);
  if (debit.changes !== 1) return res.status(402).json({ error: "not enough credit" });
  const paid = await db.run("UPDATE orders SET status = 'paid' WHERE id = ? AND status = 'pending'", order.id);
  if (paid.changes !== 1) {
    await db.run("UPDATE users SET credits = credits + ? WHERE id = ?", order.total, req.user.id);
    return res.status(409).json({ error: "order is not pending" });
  }
  res.json({ ok: true });
});

app.post("/api/orders/:id/status", requireUser, async (req, res) => {
  await db.run("UPDATE orders SET status = ? WHERE id = ? AND user_id = ?", req.body.status, Number(req.params.id), req.user.id);
  res.json({ ok: true });
});

app.get("/checkout/success", requireUser, async (req, res) => {
  await db.run("UPDATE orders SET status = 'paid' WHERE id = ? AND user_id = ?", Number(req.query.order), req.user.id);
  res.redirect("/orders.html");
});

app.post("/api/orders/:id/cancel", requireUser, async (req, res) => {
  const order = await db.get("SELECT * FROM orders WHERE id = ? AND user_id = ?", Number(req.params.id), req.user.id);
  if (!order) return res.status(404).json({ error: "not found" });
  if (order.status === "cancelled") return res.status(409).json({ error: "already cancelled" });
  await db.run("UPDATE orders SET status = 'cancelled' WHERE id = ?", order.id);
  await db.run("UPDATE users SET credits = credits + ? WHERE id = ?", order.total, req.user.id);
  res.json({ refunded: order.total });
});

app.post("/api/orders/:id/refund", requireUser, async (req, res) => {
  const order = await db.get("SELECT * FROM orders WHERE id = ? AND user_id = ?", Number(req.params.id), req.user.id);
  if (!order) return res.status(404).json({ error: "not found" });
  await db.run("UPDATE users SET credits = credits + ? WHERE id = ?", req.body.amount, req.user.id);
  res.json({ refunded: req.body.amount });
});

// ---------- credits, gifts and bonuses ----------

app.post("/api/gift-cards/redeem", requireUser, async (req, res) => {
  const claimed = await db.run("UPDATE gift_cards SET redeemed = 1, redeemed_by = ? WHERE code = ? AND redeemed = 0", req.user.id, String(req.body.code));
  if (claimed.changes !== 1) return res.status(409).json({ error: "invalid or already used" });
  const card = await db.get("SELECT amount FROM gift_cards WHERE code = ?", String(req.body.code));
  await db.run("UPDATE users SET credits = credits + ? WHERE id = ?", card.amount, req.user.id);
  res.json({ added: card.amount });
});

app.post("/api/referral/claim", requireUser, async (req, res) => {
  const referrer = await db.get("SELECT id FROM users WHERE referral_code = ?", req.body.code);
  if (!referrer) return res.status(404).json({ error: "unknown code" });
  await db.run("UPDATE users SET credits = credits + 10 WHERE id IN (?, ?)", referrer.id, req.user.id);
  await db.run("UPDATE users SET referred_by = ? WHERE id = ?", referrer.id, req.user.id);
  res.json({ bonus: 10 });
});

app.post("/api/trial/start", requireUser, async (req, res) => {
  const ends = new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString();
  await db.run("UPDATE users SET plan = 'pro', trial_used = 1, trial_ends = ? WHERE id = ?", ends, req.user.id);
  res.json({ plan: "pro", ends });
});

app.post("/api/wallet/withdraw", requireUser, async (req, res) => {
  const amount = Number(req.body.amount);
  const { credits } = await db.get("SELECT credits FROM users WHERE id = ?", req.user.id);
  if (credits < amount) return res.status(402).json({ error: "not enough credit" });
  await payout.send(req.user.id, amount);
  await db.run("UPDATE users SET credits = ? WHERE id = ?", credits - amount, req.user.id);
  res.json({ paidOut: amount });
});

// ---------- payments ----------

app.post("/api/webhooks/payment", async (req, res) => {
  const expected = crypto.createHmac("sha256", WEBHOOK_SECRET).update(req.body).digest("hex");
  const given = String(req.headers["x-signature"] || "");
  if (given.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
    return res.status(400).json({ error: "bad signature" });
  }
  const event = JSON.parse(req.body.toString("utf8"));
  if (event.type === "wallet.topup") {
    await db.run("UPDATE users SET credits = credits + ? WHERE id = ?", event.amount, event.user_id);
  } else if (event.type === "payment.succeeded") {
    await db.run("UPDATE orders SET status = 'paid' WHERE id = ?", event.order_id);
  }
  res.json({ received: true });
});

// ---------- accounts and organizers ----------

app.patch("/api/profile", requireUser, async (req, res) => {
  const { email, plan } = req.body;
  await db.run("UPDATE users SET email = COALESCE(?, email), plan = COALESCE(?, plan) WHERE id = ?", email ?? null, plan ?? null, req.user.id);
  res.json({ ok: true });
});

app.post("/api/events", requireUser, async (req, res) => {
  const { title, price, stock } = req.body;
  const r = await db.run("INSERT INTO events (organizer_id, title, price, stock) VALUES (?, ?, ?, ?)", req.user.id, title, price, stock);
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

app.post("/api/otp/send", async (req, res) => {
  const code = String(Math.floor(100000 + Math.random() * 900000));
  await sms.send(req.body.phone, `Your ticket shop code is ${code}`);
  res.json({ sent: true });
});

app.listen(3000);
